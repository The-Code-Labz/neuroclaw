import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ToolContext } from '../src/tools/context';

const tmpDb = path.join(os.tmpdir(), `nb-source-text-${Date.now()}-${process.pid}.db`);
process.env.DB_PATH = tmpDb;
process.env.DOC_NOTEBOOKS_ENABLED = 'true';

const DURABLE_SESSION = 'dashboard-notebooks';

function b64(text: string) {
  return Buffer.from(text).toString('base64');
}

function ctx(sessionId?: string | null): ToolContext {
  return { sessionId: sessionId ?? null };
}

function contentHash(base64: string) {
  return createHash('sha256').update(base64.replace(/\s+/g, '')).digest('hex');
}

async function main() {
  const { registry } = await import('../src/tools/registry');
  const { registerAttachment, getAttachment } = await import('../src/system/attachment-registry');
  const { getSupabase } = await import('../src/db/supabase');
  const { updateChatAttachmentParse, updateChatAttachmentStorage } = await import('../src/db');
  const { getNotebookSourceText } = await import('../src/system/doc-text');

  const createdNotebookIds: string[] = [];

  function findTool(name: string) {
    const t = registry.find(x => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t;
  }

  async function cleanup() {
    const sb = getSupabase();
    for (const nbId of createdNotebookIds) {
      try {
        await sb.from('doc_notebook_sources').delete().eq('notebook_id', nbId);
        await sb.from('doc_notebooks').delete().eq('id', nbId);
      } catch { /* best-effort */ }
    }
  }

  try {
    // ── Setup ────────────────────────────────────────────────────────────────
    const tool = findTool('notebook_get_source_text');
    assert.strictEqual(tool.name, 'notebook_get_source_text', 'tool registered');

    const createNb = findTool('notebook_create');
    const fullText = 'ABCDEFGHIJ'.repeat(1000); // 10,000 chars
    const parsedMarkdown = `# Doc\n\n${fullText}`;
    const exactMarkdown = `# Doc (exact)\n\n${fullText}`;

    // Notebook + source for the happy-path tests.
    const nb = await createNb.handler({ title: 'verbatim test notebook' }, ctx('sess-caller'));
    assert.strictEqual(nb.ok, true, 'notebook_create ok');
    const nbId = (nb as { notebook: { id: string } }).notebook.id;
    createdNotebookIds.push(nbId);

    const source = registerAttachment({
      sessionId: 'sess-caller',
      name: 'source.txt',
      data: b64('source bytes'),
    });
    assert.strictEqual(source.ok, true, 'registerAttachment ok');
    const attachmentId = source.descriptor.id;

    // Seed the durable parsed_markdown (T1 path).
    updateChatAttachmentParse(attachmentId, {
      parsedTitle: 'source',
      parsedMarkdown,
      parsedStats: '',
      parsedAt: Date.now(),
      parseError: null,
    });
    updateChatAttachmentStorage(attachmentId, { parseStatus: 'done' });

    await getSupabase().from('doc_notebook_sources').insert({
      notebook_id: nbId,
      attachment_id: attachmentId,
      source_title: 'source',
      source_kind: 'file',
      source_hash: contentHash(b64('source bytes')),
      added_at: new Date().toISOString(),
    });

    // ── T1 read returns fidelity:'parsed' ────────────────────────────────────
    const t1 = await tool.handler(
      { notebook_id: nbId, attachment_id: attachmentId, char_offset: 0, char_limit: 50 },
      ctx('sess-caller'),
    );
    assert.strictEqual(t1.ok, true, 'T1 ok');
    assert.strictEqual((t1 as { tier: number }).tier, 1, 'T1 tier');
    assert.strictEqual((t1 as { fidelity: string }).fidelity, 'parsed', 'T1 fidelity');
    assert.strictEqual((t1 as { text: string }).text, parsedMarkdown.slice(0, 50), 'T1 text');

    // ── Ranged retrieval returns only the requested range ────────────────────
    const range = await tool.handler(
      { notebook_id: nbId, attachment_id: attachmentId, char_offset: 7, char_limit: 5 },
      ctx('sess-caller'),
    );
    assert.strictEqual(range.ok, true, 'range ok');
    assert.strictEqual((range as { text: string }).text, parsedMarkdown.slice(7, 12), 'range text');
    assert.strictEqual((range as { truncated: boolean }).truncated, false, 'range not truncated');
    assert.strictEqual((range as { total_chars: number }).total_chars, parsedMarkdown.length, 'total_chars');

    // ── T3 read returns fidelity:'exact' ─────────────────────────────────────
    // Create a source with NO parsed_markdown but raw storage present, and stub
    // the signed-URL mint + DocuFlow parse to return the exact text.
    const t3Source = registerAttachment({
      sessionId: 'sess-caller',
      name: 'exact.txt',
      data: b64('exact source bytes'),
    });
    assert.strictEqual(t3Source.ok, true, 'T3 registerAttachment ok');
    const t3AttachmentId = t3Source.descriptor.id;

    updateChatAttachmentStorage(t3AttachmentId, {
      storageBucket: 'chat-docs',
      storagePath: 'sess-caller/exact.txt',
      parseStatus: 'pending',
    });

    await getSupabase().from('doc_notebook_sources').insert({
      notebook_id: nbId,
      attachment_id: t3AttachmentId,
      source_title: 'exact',
      source_kind: 'file',
      source_hash: contentHash(b64('exact source bytes')),
      added_at: new Date().toISOString(),
    });

    const t3 = await getNotebookSourceText(
      { notebook_id: nbId, attachment_id: t3AttachmentId, char_offset: 0, char_limit: 30 },
      ctx('sess-caller'),
      {
        mintDocSignedUrl: async () => 'https://signed.example/doc',
        parseDocViaUrl: async () => ({ ok: true, markdown: exactMarkdown, stats: '' }),
      },
    );
    assert.strictEqual(t3.ok, true, 'T3 ok');
    assert.strictEqual((t3 as { tier: number }).tier, 3, 'T3 tier');
    assert.strictEqual((t3 as { fidelity: string }).fidelity, 'exact', 'T3 fidelity');
    assert.strictEqual((t3 as { text: string }).text, exactMarkdown.slice(0, 30), 'T3 text');

    // ── Unauthorized caller denied via authorizeAttachmentAccess ─────────────
    // Source belongs to sess-owner, notebook belongs to sess-caller, membership
    // row exists. The membership check passes; canonical authorizeAttachmentAccess
    // must still deny because the caller does not own the attachment.
    const ownerSource = registerAttachment({
      sessionId: 'sess-owner',
      name: 'owner.txt',
      data: b64('owner bytes'),
    });
    assert.strictEqual(ownerSource.ok, true, 'owner registerAttachment ok');
    const ownerAttachmentId = ownerSource.descriptor.id;

    updateChatAttachmentParse(ownerAttachmentId, {
      parsedTitle: 'owner',
      parsedMarkdown: 'owner text',
      parsedStats: '',
      parsedAt: Date.now(),
      parseError: null,
    });
    updateChatAttachmentStorage(ownerAttachmentId, { parseStatus: 'done' });

    await getSupabase().from('doc_notebook_sources').insert({
      notebook_id: nbId,
      attachment_id: ownerAttachmentId,
      source_title: 'owner',
      source_kind: 'file',
      source_hash: contentHash(b64('owner bytes')),
      added_at: new Date().toISOString(),
    });

    const denied = await tool.handler(
      { notebook_id: nbId, attachment_id: ownerAttachmentId },
      ctx('sess-caller'),
    );
    assert.strictEqual(denied.ok, false, 'unauthorized denied');
    assert.match((denied as { error?: string }).error ?? '', /attachment belongs to a different session/, 'authz error');

    // Durable session bypass: dashboard-notebooks-owned source is readable.
    const durable = registerAttachment({
      sessionId: DURABLE_SESSION,
      name: 'durable.txt',
      data: b64('durable bytes'),
    });
    assert.strictEqual(durable.ok, true, 'durable registerAttachment ok');
    const durableId = durable.descriptor.id;
    updateChatAttachmentParse(durableId, {
      parsedTitle: 'durable',
      parsedMarkdown: 'durable text',
      parsedStats: '',
      parsedAt: Date.now(),
      parseError: null,
    });
    updateChatAttachmentStorage(durableId, { parseStatus: 'done' });
    await getSupabase().from('doc_notebook_sources').insert({
      notebook_id: nbId,
      attachment_id: durableId,
      source_title: 'durable',
      source_kind: 'file',
      source_hash: contentHash(b64('durable bytes')),
      added_at: new Date().toISOString(),
    });

    const durableRead = await tool.handler(
      { notebook_id: nbId, attachment_id: durableId },
      ctx('sess-caller'),
    );
    assert.strictEqual(durableRead.ok, true, 'durable read ok');

    console.log('✅ notebook_get_source_text tests passed');
  } finally {
    await cleanup();
    try { fs.unlinkSync(tmpDb); } catch { /* best-effort */ }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

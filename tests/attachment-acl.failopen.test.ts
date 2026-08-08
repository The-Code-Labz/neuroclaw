import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolContext } from '../src/tools/context';

const tmpDb = path.join(os.tmpdir(), `acl-failopen-${Date.now()}-${process.pid}.db`);
process.env.DB_PATH = tmpDb;
process.env.DOC_NOTEBOOKS_ENABLED = 'true';

const DURABLE_SESSION = 'dashboard-notebooks';

async function main() {
  const { registry } = await import('../src/tools/registry');
  const { registerAttachment, getAttachment } = await import('../src/system/attachment-registry');
  const { getSupabase } = await import('../src/db/supabase');

  const createdNotebookIds: string[] = [];

  function findTool(name: string) {
    const t = registry.find(x => x.name === name);
    if (!t) throw new Error(`missing tool ${name}`);
    return t;
  }

  function b64(text: string) {
    return Buffer.from(text).toString('base64');
  }

  function ctx(sessionId?: string | null): ToolContext {
    return { sessionId: sessionId ?? null };
  }

  function assertAuthDenied(result: { ok: boolean; error?: string }, label: string) {
    assert.strictEqual(result.ok, false, `${label}: expected denial`);
    assert.match(result.error ?? '', /attachment belongs to a different session/, `${label}: expected auth error`);
  }

  function primeParsed(attachmentId: string) {
    // Skip the DocuFlow parse service in unit tests by pre-seeding parsed content.
    const rec = getAttachment(attachmentId);
    if (rec && !rec.parsedContent) {
      rec.parsedContent = {
        title: rec.name,
        markdown: '', // empty markdown lets chunkAndEmbed return ok without Supabase calls
        stats: '',
        parsedAt: Date.now(),
      };
    }
  }

  async function cleanupNotebooks() {
    const sb = getSupabase();
    for (const nbId of createdNotebookIds) {
      try {
        await sb.from('doc_notebook_sources').delete().eq('notebook_id', nbId);
        await sb.from('doc_notebooks').delete().eq('id', nbId);
      } catch {
        // best-effort cleanup
      }
    }
  }

  try {
    const get = findTool('get_attachment');
    const getParsed = findTool('get_attachment_parsed');
    const search = findTool('search_document');
    const createNb = findTool('notebook_create');
    const addSource = findTool('notebook_add_source');

    const foreign = registerAttachment({
      sessionId: 'sess-foreign',
      name: 'foreign.txt',
      data: b64('hello foreign'),
    });
    assert.strictEqual(foreign.ok, true);

    const durable = registerAttachment({
      sessionId: DURABLE_SESSION,
      name: 'durable.txt',
      data: b64('hello durable'),
    });
    assert.strictEqual(durable.ok, true);

    // D6.1 — P0 fail-open proof: absent sessionId on a foreign attachment must DENY.
    const absentForeignGet = await get.handler({ id: foreign.descriptor.id }, ctx());
    assertAuthDenied(absentForeignGet, 'absent-session foreign get_attachment');

    const realForeignGet = await get.handler({ id: foreign.descriptor.id }, ctx('sess-caller'));
    assertAuthDenied(realForeignGet, 'real-session foreign get_attachment');

    const realForeignParsed = await getParsed.handler({ id: foreign.descriptor.id }, ctx('sess-caller'));
    assertAuthDenied(realForeignParsed, 'real-session foreign get_attachment_parsed');

    const realForeignSearch = await search.handler({ id: foreign.descriptor.id, query: 'test' }, ctx('sess-caller'));
    assertAuthDenied(realForeignSearch, 'real-session foreign search_document');

    // Widening: real sessionId + dashboard-notebooks-owned attachment → ALLOW.
    const realDurableGet = await get.handler({ id: durable.descriptor.id }, ctx('sess-caller'));
    assert.strictEqual(realDurableGet.ok, true, 'real-session durable get_attachment should be allowed');

    const realDurableParsed = await getParsed.handler({ id: durable.descriptor.id }, ctx('sess-caller'));
    if (!realDurableParsed.ok) {
      assert.doesNotMatch(
        (realDurableParsed as { error?: string }).error ?? '',
        /attachment belongs to a different session/,
        'real-session durable get_attachment_parsed should not be auth-denied',
      );
    }

    const realDurableSearch = await search.handler({ id: durable.descriptor.id, query: 'test' }, ctx('sess-caller'));
    if (!realDurableSearch.ok) {
      assert.doesNotMatch(
        (realDurableSearch as { error?: string }).error ?? '',
        /attachment belongs to a different session/,
        'real-session durable search_document should not be auth-denied',
      );
    }

    const absentDurableGet = await get.handler({ id: durable.descriptor.id }, ctx());
    assert.strictEqual(absentDurableGet.ok, true, 'absent-session durable get_attachment should be allowed');

    // C-b regression: notebook_add_source side door.
    const nb = await createNb.handler({ title: 'ACL unit #2 regression notebook' }, ctx('sess-caller'));
    assert.strictEqual(nb.ok, true, 'notebook_create should succeed');
    const nbId = (nb as { notebook?: { id: string } }).notebook!.id;
    createdNotebookIds.push(nbId);

    // Prime both attachments so ingestion reaches the ACL check without needing
    // DocuFlow or real embedding services.
    primeParsed(foreign.descriptor.id);
    primeParsed(durable.descriptor.id);

    // Nightwing's traced exploit: guessed attachment_id, no sessionId.
    // Baseline c0fda72d admits this through the leading `input.sessionId &&` short-circuit.
    const sideDoor = await addSource.handler(
      { notebook_id: nbId, source: foreign.descriptor.id },
      ctx(),
    );
    assertAuthDenied(sideDoor, 'absent-session foreign notebook_add_source');

    // Tightening: real sessionId + foreign non-durable attachment → DENY.
    const realForeignAdd = await addSource.handler(
      { notebook_id: nbId, source: foreign.descriptor.id },
      ctx('sess-caller'),
    );
    assertAuthDenied(realForeignAdd, 'real-session foreign notebook_add_source');

    // Widening: durable attachment is reachable from any session and from no session.
    const durableAddReal = await addSource.handler(
      { notebook_id: nbId, source: durable.descriptor.id },
      ctx('sess-caller'),
    );
    assert.strictEqual(durableAddReal.ok, true, 'real-session durable notebook_add_source should be allowed');

    const durableAddAbsent = await addSource.handler(
      { notebook_id: nbId, source: durable.descriptor.id },
      ctx(),
    );
    assert.strictEqual(durableAddAbsent.ok, true, 'absent-session durable notebook_add_source should be allowed');

    console.log('✅ all attachment ACL checks passed');
  } finally {
    await cleanupNotebooks();
    try { fs.unlinkSync(tmpDb); } catch { /* best-effort */ }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ToolContext } from '../src/tools/context';

const tmpDb = path.join(os.tmpdir(), `acl-failopen-${Date.now()}-${process.pid}.db`);
process.env.DB_PATH = tmpDb;
process.env.DOC_NOTEBOOKS_ENABLED = 'true';
// Force the sync path for the primary regression so the data-layer ACL is exercised.
process.env.NOTEBOOK_ASYNC_INGEST_ENABLED = 'false';
// Make async-job failures permanent after one run in the defense-in-depth case.
process.env.NOTEBOOK_INGEST_MAX_RETRIES = '0';

const DURABLE_SESSION = 'dashboard-notebooks';

async function main() {
  const { registry } = await import('../src/tools/registry');
  const { registerAttachment, getAttachment } = await import('../src/system/attachment-registry');
  const { setSupabaseClient } = await import('../src/db/supabase');

  const createdNotebookIds: string[] = [];
  let sourceUpserts = 0;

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

  // Stub Supabase so this unit test never writes to the production KB.
  const notebooks = new Map<string, Record<string, unknown>>();
  const sources = new Map<string, Record<string, unknown>>();

  function nbKey(row: Record<string, unknown>) {
    return `${row.notebook_id}:${row.attachment_id}`;
  }

  const stubSupabase = {
    from: (table: string) => {
      if (table === 'doc_notebooks') {
        return {
          insert: async (rowOrRows: unknown | unknown[]) => {
            for (const row of Array.isArray(rowOrRows) ? rowOrRows : [rowOrRows]) {
              const r = row as Record<string, unknown>;
              notebooks.set(String(r.id), r);
            }
            return { error: null };
          },
          update: (patch: Record<string, unknown>) => ({
            eq: async (col: string, val: unknown) => {
              const row = notebooks.get(String(val));
              if (row) Object.assign(row, patch);
              return { error: null };
            },
          }),
          delete: () => ({
            eq: async (_col: string, val: unknown) => {
              notebooks.delete(String(val));
              return { error: null };
            },
          }),
          select: (cols?: string) => ({
            eq: (col: string, val: unknown) => ({
              maybeSingle: async () => ({ data: notebooks.get(String(val)) ?? null, error: null }),
              order: () => ({ data: [notebooks.get(String(val))].filter(Boolean), error: null }),
              limit: () => ({ data: [notebooks.get(String(val))].filter(Boolean), error: null }),
            }),
            order: () => ({ data: Array.from(notebooks.values()), error: null }),
            in: async (_col: string, vals: unknown[]) => ({
              data: vals.map(v => notebooks.get(String(v))).filter(Boolean),
              error: null,
            }),
          }),
        };
      }
      if (table === 'doc_notebook_sources') {
        return {
          upsert: async (rowOrRows: unknown | unknown[]) => {
            for (const row of Array.isArray(rowOrRows) ? rowOrRows : [rowOrRows]) {
              const r = row as Record<string, unknown>;
              sources.set(nbKey(r), r);
              sourceUpserts++;
            }
            return { error: null };
          },
          delete: () => ({
            eq: async (col: string, val: unknown) => {
              const prefix = col === 'notebook_id' ? `${String(val)}:` : `:${String(val)}`;
              for (const key of sources.keys()) {
                if (key.startsWith(prefix) || key.endsWith(prefix)) sources.delete(key);
              }
              return { error: null };
            },
          }),
          select: (cols?: string) => {
            const all = Array.from(sources.values());
            const filters: Array<(r: Record<string, unknown>) => boolean> = [];
            const builder = {
              eq: (col: string, val: unknown) => {
                filters.push(r => r[col] === val);
                return builder;
              },
              in: (_col: string, vals: unknown[]) => ({
                data: all.filter(r => vals.includes(r.notebook_id)),
                error: null,
              }),
              maybeSingle: async () => ({
                data: all.filter(r => filters.every(f => f(r))).at(0) ?? null,
                error: null,
              }),
              data: all.filter(r => filters.every(f => f(r))),
              error: null,
            };
            return builder;
          },
        };
      }
      // Fallback for any other KB tables.
      return {
        insert: async () => ({ error: null }),
        upsert: async () => ({ error: null }),
        update: () => ({ eq: async () => ({ error: null }) }),
        delete: () => ({ eq: async () => ({ error: null }) }),
        select: () => ({
          eq: () => ({ data: [], error: null, count: 0 }),
          order: () => ({ data: [], error: null }),
          limit: () => ({
            data: [],
            error: null,
            maybeSingle: () => ({ data: null, error: null }),
          }),
          maybeSingle: () => ({ data: null, error: null }),
        }),
      };
    },
    rpc: async () => ({ data: [], error: null }),
  } as unknown as SupabaseClient;
  setSupabaseClient(stubSupabase);

  async function cleanupNotebooks() {
    const sb = stubSupabase;
    for (const nbId of createdNotebookIds) {
      const { error: srcErr } = await sb.from('doc_notebook_sources').delete().eq('notebook_id', nbId);
      if (srcErr) throw new Error(`cleanup doc_notebook_sources failed for ${nbId}: ${srcErr.message}`);
      const { error: nbErr } = await sb.from('doc_notebooks').delete().eq('id', nbId);
      if (nbErr) throw new Error(`cleanup doc_notebooks failed for ${nbId}: ${nbErr.message}`);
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
    assert.strictEqual(durableAddReal.ok, true, `real-session durable notebook_add_source should be allowed: ${(durableAddReal as { error?: string }).error ?? 'no error'}`);

    // Use a fresh notebook for the absent-session durable add so the duplicate-source
    // guard does not conflate the two durable-add cases.
    const nb2 = await createNb.handler({ title: 'ACL unit #2 durable-absent notebook' }, ctx('sess-caller'));
    assert.strictEqual(nb2.ok, true, 'second notebook_create should succeed');
    const nb2Id = (nb2 as { notebook?: { id: string } }).notebook!.id;
    createdNotebookIds.push(nb2Id);

    const durableAddAbsent = await addSource.handler(
      { notebook_id: nb2Id, source: durable.descriptor.id },
      ctx(),
    );
    assert.strictEqual(durableAddAbsent.ok, true, `absent-session durable notebook_add_source should be allowed: ${(durableAddAbsent as { error?: string }).error ?? 'no error'}`);

    // Async defense-in-depth: even if a job is enqueued directly (bypassing the
    // registry-level ACL gate added in R1), the worker/data layer must still deny
    // an absent-session foreign attachment and must not create a source row.
    const {
      enqueueNotebookIngest,
      notebookAsyncIngestEnabled,
      addNotebookSource,
    } = await import('../src/system/doc-notebooks');
    const { claimNextIngestJob, getIngestJob, updateIngestJob } = await import('../src/db');

    assert.strictEqual(notebookAsyncIngestEnabled(), false, 'async ingest should be disabled for sync tests');

    const upsertsBeforeAsync = sourceUpserts;

    // Directly enqueue (simulating an attacker who bypassed registry.ts).
    const enqueued = enqueueNotebookIngest({
      notebookId: nbId,
      source: foreign.descriptor.id,
      sessionId: null,
      agentId: undefined,
    });
    assert.strictEqual(enqueued.ok, true, 'direct enqueue should succeed');

    const job = claimNextIngestJob();
    assert.ok(job, 'enqueued job should be claimable');

    const ingestResult = await addNotebookSource({
      notebookId: job.notebook_id,
      source: job.source,
      sessionId: job.session_id,
      agentId: job.agent_id,
    });

    if (ingestResult.ok && ingestResult.data) {
      updateIngestJob(job.id, { status: 'done', progress: 100, attachment_id: ingestResult.data.attachment_id, error: null });
    } else {
      updateIngestJob(job.id, { status: 'failed', error: ingestResult.error ?? 'ingestion failed' });
    }

    const finalJob = getIngestJob(job.id);
    assert.strictEqual(finalJob?.status, 'failed', 'async absent-session foreign job should fail at data-layer ACL');
    assert.strictEqual(
      sourceUpserts,
      upsertsBeforeAsync,
      'async absent-session foreign job should not create a source row',
    );

    console.log('✅ all attachment ACL checks passed');
  } finally {
    await cleanupNotebooks();
    setSupabaseClient(null);
    try { fs.unlinkSync(tmpDb); } catch { /* best-effort */ }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

// Unit 3 regression: destructive notebook operations had NO principal.
//
// deleteNotebook(notebookId) took an id and nothing else, and nbDelete's handler
// signature was `(args, _ctx)` — it had a session principal available and threw
// it away. Any agent in any session could delete any notebook, cascading its
// doc_chunks (recoverable only by a full re-parse + re-embed).
//
// These tests assert DENIAL, so they must be discriminating: against pre-fix
// code every "expected denial" case returns ok:true.

import assert from 'node:assert';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import type { ToolContext } from '../src/tools/context';

process.env.DB_PATH = path.join(os.tmpdir(), `nb-authz-${Date.now()}-${process.pid}.db`);
process.env.DOC_NOTEBOOKS_ENABLED = 'true';

const OWNER  = 'session-owner-aaa';
const OTHER  = 'session-other-bbb';
// The operator/durable session. 2 of the 3 live notebooks are owned by this
// (measured 2026-09-28), which is exactly why the read-side DURABLE_SESSIONS
// carve-out must NOT be reused for destructive ops.
const DURABLE = 'dashboard-notebooks';

const notebooks = new Map<string, Record<string, unknown>>();
let deletedNotebookIds: string[] = [];
let sourceDeletes = 0;

function seed(id: string, sessionId: string) {
  notebooks.set(id, { id, session_id: sessionId, title: `nb-${id}`, description: null });
}

const stubSupabase = {
  from: (table: string) => {
    if (table === 'doc_notebooks') {
      return {
        update: (patch: Record<string, unknown>) => ({
          eq: (_col: string, val: unknown) => ({
            select: () => ({
              maybeSingle: async () => {
                const row = notebooks.get(String(val));
                if (row) Object.assign(row, patch);
                return { data: row ?? null, error: null };
              },
            }),
          }),
        }),
        delete: () => ({
          eq: async (_col: string, val: unknown) => {
            deletedNotebookIds.push(String(val));
            notebooks.delete(String(val));
            return { error: null };
          },
        }),
        select: (_cols?: string) => ({
          eq: (_col: string, val: unknown) => ({
            maybeSingle: async () => ({ data: notebooks.get(String(val)) ?? null, error: null }),
          }),
        }),
      };
    }
    // doc_notebook_sources and anything else.
    //
    // NOTE: .eq() must be BOTH awaitable and chainable. deleteNotebookSource
    // chains .delete().eq('notebook_id',..).eq('attachment_id',..); an eq() that
    // only returned a Promise made the second .eq() a TypeError, so the call
    // failed with ok:false for a STUB reason and the authz test passed against
    // an unguarded tree. That is the "test never demonstrated the bug" trap.
    const chainable = (result: Record<string, unknown>) => {
      const node: any = Promise.resolve(result);
      node.eq = () => chainable(result);
      node.select = () => chainable(result);
      node.maybeSingle = async () => result;
      return node;
    };
    return {
      select: (_c?: string) => chainable({ data: [], error: null }),
      delete: () => { sourceDeletes++; return chainable({ error: null }); },
      update: (_p: Record<string, unknown>) => chainable({ error: null }),
    };
  },
} as unknown as import('@supabase/supabase-js').SupabaseClient;

function ctx(sessionId: string | null): ToolContext {
  return { sessionId } as ToolContext;
}

function findTool(registry: Array<{ name: string; handler: Function }>, name: string) {
  const t = registry.find(x => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
}

test('notebook mutation authz', async (t) => {
  const { setSupabaseClient } = await import('../src/db/supabase');
  setSupabaseClient(stubSupabase);
  const { registry } = await import('../src/tools/registry');
  const { deleteNotebook, authorizeNotebookMutation } = await import('../src/system/doc-notebooks');

  const nbDelete = findTool(registry as any, 'notebook_delete');

  await t.test('1. foreign session CANNOT delete another session\'s notebook', async () => {
    notebooks.clear(); deletedNotebookIds = [];
    seed('nb-owned', OWNER);
    const r: any = await nbDelete.handler({ notebook_id: 'nb-owned' }, ctx(OTHER));
    assert.strictEqual(r.ok, false, 'expected denial for foreign session');
    assert.strictEqual(deletedNotebookIds.length, 0, 'no delete statement may run');
    assert.ok(notebooks.has('nb-owned'), 'notebook must survive');
  });

  await t.test('2. foreign session CANNOT delete an OPERATOR-owned notebook', async () => {
    // The critical case. authorizeAttachmentAccess would ALLOW this via the
    // DURABLE_SESSIONS carve-out — which is correct for read and catastrophic
    // for delete, since most real notebooks are operator-owned.
    notebooks.clear(); deletedNotebookIds = [];
    seed('nb-operator', DURABLE);
    const r: any = await nbDelete.handler({ notebook_id: 'nb-operator' }, ctx(OTHER));
    assert.strictEqual(r.ok, false, 'expected denial for operator-owned notebook');
    assert.strictEqual(deletedNotebookIds.length, 0, 'no delete statement may run');
    assert.ok(notebooks.has('nb-operator'), 'operator notebook must survive');
  });

  await t.test('3. absent principal is DENIED (fail-closed)', async () => {
    notebooks.clear(); deletedNotebookIds = [];
    seed('nb-owned', OWNER);
    const r: any = await nbDelete.handler({ notebook_id: 'nb-owned' }, ctx(null));
    assert.strictEqual(r.ok, false, 'a caller that cannot name itself must be denied');
    assert.strictEqual(deletedNotebookIds.length, 0, 'no delete statement may run');
  });

  await t.test('4. owner CAN delete its own notebook (no false positive)', async () => {
    notebooks.clear(); deletedNotebookIds = [];
    seed('nb-owned', OWNER);
    const r: any = await nbDelete.handler({ notebook_id: 'nb-owned' }, ctx(OWNER));
    assert.strictEqual(r.ok, true, `owner must still be able to delete: ${r.error}`);
    assert.ok(deletedNotebookIds.includes('nb-owned'), 'delete must actually run');
  });

  await t.test('5. operator principal CAN delete (HTTP route path preserved)', async () => {
    notebooks.clear(); deletedNotebookIds = [];
    seed('nb-operator', DURABLE);
    const r = await deleteNotebook('nb-operator', { operator: true });
    assert.strictEqual(r.ok, true, `token-gated HTTP route must still work: ${(r as any).error}`);
    assert.ok(deletedNotebookIds.includes('nb-operator'), 'delete must actually run');
  });

  await t.test('6. deleteNotebookSource is ALSO gated (the missed 3rd door)', async () => {
    // Found by A.S.A.G.I at the unit-3 gate. deleteNotebookSource cascades into
    // deleteDocChunks() exactly like deleteNotebook, and is exercised far more
    // often. Guarding delete/update but not this is "1 of 3 doors" = 0 doors.
    const nbRemove = findTool(registry as any, 'notebook_delete_source');
    notebooks.clear(); deletedNotebookIds = []; sourceDeletes = 0;
    seed('nb-operator', DURABLE);
    const r: any = await nbRemove.handler(
      { notebook_id: 'nb-operator', attachment_id: 'att-1' }, ctx(OTHER));
    assert.strictEqual(r.ok, false, 'foreign session must not remove a source from an operator notebook');
    // Assert on the AUTHZ error specifically. ok:false alone is not proof — an
    // unrelated stub/runtime failure also yields ok:false.
    assert.match(String(r.error), /different session/,
      `expected an authz denial, got: ${r.error}`);
    assert.strictEqual(sourceDeletes, 0, 'no source delete statement may run');
  });

  await t.test('7. authorize helper has no DURABLE carve-out', async () => {
    // Pinned explicitly: a future refactor that "unifies" this with
    // authorizeAttachmentAccess would silently re-open case 2.
    const denied = authorizeNotebookMutation(DURABLE, { callerSessionId: OTHER });
    assert.strictEqual(denied.ok, false, 'durable ownership must NOT grant foreign delete');
    const allowed = authorizeNotebookMutation(DURABLE, { operator: true });
    assert.strictEqual(allowed.ok, true, 'operator must be allowed');
  });
});

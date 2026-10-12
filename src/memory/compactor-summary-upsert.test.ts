/**
 * Compactor session_summary: one row per session, rewritten in place.
 *
 * Run with:  npx tsx --test --experimental-test-module-mocks \
 *              src/memory/compactor-summary-upsert.test.ts
 *
 * Pins two defects found 2026-10-12 on the live store (364 session_summary
 * rows, 90 of them legitimate dream-cycle daily logs):
 *
 *   D1  every compaction INSERTED a fresh row under a timestamped title, so a
 *       long session accumulated one row per pass — 66 for the worst live
 *       session, 127 redundant rows across 14 sessions, and 364 of 364 titles
 *       unique by construction, so title-based dedup could never merge one.
 *       Replacing is sound because pass N's summariser input contains pass
 *       N-1's summary (block splices in at history index 1; the next cold
 *       range starts at index 1) — each summary already supersedes the last.
 *
 *   D2  store.updateMemory() rewrote title/summary WITHOUT re-enqueuing the
 *       embedding job (indexMemory does). Any content rewrite left the vector
 *       pointing at the superseded text, so vector recall matched a row by
 *       words it no longer contained. Pre-existing — it also affected
 *       broker/memoryDecorrupt.ts, which rewrites title+summary in place.
 */
import { test, mock, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.COMPACT_ENABLED = 'true';

type Row = { id: string; type: string; title: string; summary: string; tags: unknown; session_id: string | null };

/** Calls the stubbed store/tool received, in order. */
const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
const inserts: Array<{ title: string; session_id: string | null; tags: string[] }> = [];
/** Rows listMemoryIndex() hands back. Mutated per test. */
let stubRows: Row[] = [];
/** Set to throw from the lookup, simulating a store outage. */
let lookupThrows = false;
let lastListOpts: Record<string, unknown> | null = null;

mock.module('./memory-store', {
  namedExports: {
    getMemoryStore: async () => ({
      listMemoryIndex: async (opts: Record<string, unknown>) => {
        lastListOpts = opts;
        if (lookupThrows) throw new Error('store outage');
        return stubRows;
      },
      updateMemory: async (id: string, patch: Record<string, unknown>) => { updates.push({ id, patch }); },
    }),
  },
});

mock.module('./memory-tools', {
  namedExports: {
    saveSessionSummaryTool: async (input: { title: string; session_id: string | null; tags: string[] }) => {
      inserts.push({ title: input.title, session_id: input.session_id, tags: input.tags });
      return { ok: true, memory_id: 'new-row-id' };
    },
  },
});

let compactionSummaryTitle: (s: string | null) => string;
let upsertCompactionSummary: (o: {
  summary: string; agentId: string | null; agentName: string | null; sessionId: string | null;
}) => Promise<{ memory_id?: string }>;

before(async () => {
  const mod = await import('./context-compactor');
  compactionSummaryTitle   = mod.compactionSummaryTitle;
  upsertCompactionSummary  = mod.upsertCompactionSummary;
});

function reset() {
  updates.length = 0; inserts.length = 0;
  stubRows = []; lookupThrows = false; lastListOpts = null;
}

const SESSION = '060f5512-aaaa-bbbb-cccc-ddddeeeeffff';

function autoCompactRow(id: string, tags: unknown = ['auto_compact', 'session_summary']): Row {
  return { id, type: 'session_summary', title: 'Compacted context — session 060f5512', summary: 'pass 1', tags, session_id: SESSION };
}

// ── D1: the upsert key ──────────────────────────────────────────────────────

test('title is stable per session — this is what makes the row findable', () => {
  const a = compactionSummaryTitle(SESSION);
  const b = compactionSummaryTitle(SESSION);
  assert.equal(a, b, 'same session must yield the same title across passes');
  assert.match(a, /^Compacted context — session 060f5512$/);
  assert.notEqual(compactionSummaryTitle('99999999-xxxx'), a, 'different sessions stay distinct');
});

test('null sessionId falls back to a timestamped title (no upsert key available)', () => {
  const t = compactionSummaryTitle(null);
  assert.match(t, /^Compacted context — \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('second pass UPDATES the existing row instead of inserting a second one', async () => {
  reset();
  stubRows = [autoCompactRow('row-1')];
  const res = await upsertCompactionSummary({ summary: 'pass 2 — supersedes pass 1', agentId: 'a', agentName: 'A', sessionId: SESSION });

  assert.equal(res.memory_id, 'row-1', 'must report the adopted row, not a new id');
  assert.equal(inserts.length, 0, 'no new row may be inserted');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 'row-1');
  assert.equal(updates[0].patch.summary, 'pass 2 — supersedes pass 1');
  assert.equal(updates[0].patch.title, compactionSummaryTitle(SESSION));
});

test('first pass inserts — with the stable title and both tags', async () => {
  reset();
  stubRows = [];                                   // nothing to adopt yet
  const res = await upsertCompactionSummary({ summary: 'pass 1', agentId: 'a', agentName: 'A', sessionId: SESSION });

  assert.equal(res.memory_id, 'new-row-id');
  assert.equal(updates.length, 0);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].title, compactionSummaryTitle(SESSION));
  assert.deepEqual(inserts[0].tags, ['auto_compact', 'session_summary']);
});

test('lookup is scoped to this session and to session_summary', async () => {
  reset();
  stubRows = [];
  await upsertCompactionSummary({ summary: 's', agentId: null, agentName: null, sessionId: SESSION });
  assert.equal(lastListOpts?.sessionId, SESSION, 'must not scan other sessions');
  assert.equal(lastListOpts?.type, 'session_summary');
  assert.equal(lastListOpts?.order, 'asc', 'oldest-first keeps the adopted row deterministic across passes');
});

// ── D1 sensitivity: the assertions above must not pass vacuously ────────────

test('a MANUAL session_summary is never adopted — replacing it would lose content', async () => {
  reset();
  // Same type, same session, but written by an agent calling save_session_summary.
  stubRows = [{ id: 'manual-1', type: 'session_summary', title: 'Session summary — 2026-10-12', summary: 'agent wrote this', tags: ['session', 'summary'], session_id: SESSION }];
  const res = await upsertCompactionSummary({ summary: 'compactor pass', agentId: null, agentName: null, sessionId: SESSION });

  assert.equal(updates.length, 0, 'must not overwrite a manual summary');
  assert.equal(inserts.length, 1, 'must insert its own row instead');
  assert.equal(res.memory_id, 'new-row-id');
});

test('tags arriving as a JSON string still match (sqlite stores them serialized)', async () => {
  reset();
  stubRows = [autoCompactRow('row-json', JSON.stringify(['auto_compact', 'session_summary']))];
  await upsertCompactionSummary({ summary: 'pass 2', agentId: null, agentName: null, sessionId: SESSION });
  assert.equal(updates.length, 1, 'string-encoded tags must not fall through to an insert');
  assert.equal(updates[0].id, 'row-json');
});

test('malformed tags do not throw — they just fail to match', async () => {
  reset();
  stubRows = [autoCompactRow('row-bad', '{not json')];
  await upsertCompactionSummary({ summary: 'pass 2', agentId: null, agentName: null, sessionId: SESSION });
  assert.equal(updates.length, 0);
  assert.equal(inserts.length, 1, 'unparseable tags degrade to the insert path, not an exception');
});

// ── Degradation ─────────────────────────────────────────────────────────────

test('store outage during lookup inserts rather than dropping the summary', async () => {
  reset();
  lookupThrows = true;
  const res = await upsertCompactionSummary({ summary: 'pass 2', agentId: null, agentName: null, sessionId: SESSION });
  assert.equal(updates.length, 0);
  assert.equal(inserts.length, 1, 'an extra row beats losing the summary this pass produced');
  assert.equal(res.memory_id, 'new-row-id');
});

test('null sessionId skips the lookup entirely — there is no key to look up by', async () => {
  reset();
  stubRows = [autoCompactRow('row-1')];            // would be adopted if consulted
  await upsertCompactionSummary({ summary: 'pass 1', agentId: null, agentName: null, sessionId: null });
  assert.equal(lastListOpts, null, 'no lookup should be issued without a session key');
  assert.equal(updates.length, 0);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].session_id, null);
});

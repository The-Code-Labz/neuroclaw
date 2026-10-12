/**
 * Compactor memory re-injection: relevance gating.
 *
 * Run with:  npx tsx --test --experimental-test-module-mocks \
 *              src/memory/compactor-relevance.test.ts
 * (mock.module needs that flag; the pre-existing
 *  src/agent/compaction-model-thread.test.ts has the same requirement.)
 *
 * Pins three defects found 2026-10-12, all on the compactor's re-injected
 * "[Relevant memories]" block:
 *
 *   D1  buildRelevantMemoryBlock() injected retrieve()'s raw rows with NO
 *       score filter. Raising MEMORY_PREINJECT_MIN_SCORE to 0.58 fixed only
 *       the per-turn injector in memory-tools.ts; this second injector kept
 *       admitting anything above the store's raw 0.30 cosine. Measured: 14 of
 *       30 rows across 10 real short user turns scored under the floor, one at
 *       0.198.
 *
 *   D2  the retrieval query was `newUserText` ALONE — a bare acknowledgement
 *       ("go", "status check", "anything else") is not a query, and a thin
 *       query lets the 0.4*baseline half of the composite carry an unrelated
 *       but popular row over any threshold. Unfixable by a floor; fixed by
 *       composing the query from the working state + warm tail.
 *
 *   D3  the block was spliced into history at index 1, which the NEXT
 *       compaction's cold range also starts at — so retrieved rows were
 *       re-summarised into summary prose, out of reach of any floor, and
 *       compounded for the life of the session.
 */
import { test, mock, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Sandbox the SQLite path BEFORE anything can call getDb(). maybeCompactHistory
// calls logHive() on a successful pass, and logHive has no stub seam — it writes
// directly to getDb(). Unsandboxed, this suite appends `memory_extracted` rows
// to the PRODUCTION hive_mind table, which is the only record of whether real
// compaction fires. See the same guard in src/agent/compaction-model-thread.test.ts.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nclaw-compact-rel-')), 'test.db');

process.env.MEMORY_PREINJECT_MIN_SCORE  = '0.58';
process.env.COMPACT_REINJECT_MEMORIES   = '3';
process.env.COMPACT_EXTRACT_WORKING_STATE = 'true';
process.env.COMPACT_ENABLED             = 'true';

/** Every query retrieve() is called with, in order. */
const seenQueries: string[] = [];
/** Rows the stubbed retrieve() hands back. Mutated per test. */
let stubRows: Array<{ type: string; title: string; summary: string; score: number; memory_id: string }> = [];

mock.module('../agent/openai-client', {
  namedExports: {
    bgChatCompletion: async () => ({
      choices: [{ message: { content:
        'Task: migrate the paper-pal schema. Last completed: wrote the migration. ' +
        'Next action: run it against a copy. Blockers: none. ' + 'y'.repeat(200),
      } }],
    }),
  },
});
mock.module('../memory/memory-tools', {
  namedExports: {
    saveSessionSummaryTool: async () => ({ memory_id: 'test-mem', vault_path: '/tmp/t.md' }),
  },
});
mock.module('../memory/memory-retriever', {
  namedExports: {
    retrieve: async (opts: { query: string }) => {
      seenQueries.push(opts.query);
      return { total: stubRows.length, raw: stubRows, memory: [], procedures: [], insights: [], preferences: [] };
    },
  },
});

let mod: typeof import('./context-compactor');
before(async () => { mod = await import('./context-compactor'); });

const ABOVE = { type: 'procedural', title: 'ABOVE_FLOOR_ROW', summary: 'relevant',   score: 0.91, memory_id: 'm1' };
const BELOW = { type: 'insight',    title: 'BELOW_FLOOR_ROW', summary: 'irrelevant', score: 0.19, memory_id: 'm2' };

/** A history big enough to trip the 200k-window trigger (200k * 0.70 = 140k). */
function bigHistory(lastUserText: string): import('./context-compactor').HistoryTurn[] {
  const h: import('./context-compactor').HistoryTurn[] = [{ role: 'system', text: 'system prompt' }];
  for (let i = 0; i < 60; i++) {
    h.push({ role: i % 2 === 0 ? 'user' : 'assistant', text: `turn-${i} `.padEnd(20_000, 'x') });
  }
  h.push({ role: 'user', text: lastUserText });
  return h;
}

// ── D1: the floor ───────────────────────────────────────────────────────────

test('D1 below-floor rows are not injected', async () => {
  stubRows = [BELOW];
  const plan = await mod.maybeCompactHistory({ history: bigHistory('go'), newUserText: 'go' });
  assert.ok(plan, 'expected compaction to trigger');
  assert.ok(!plan!.replacement.text.includes('BELOW_FLOOR_ROW'),
    'a 0.19 row is below the 0.58 floor — injecting it is the bug');
  assert.ok(!plan!.replacement.text.includes('[Relevant memories]'),
    'with every row filtered, emit no header rather than an empty section');
});

test('D1 above-floor rows ARE still injected (the filter is not a mute button)', async () => {
  stubRows = [ABOVE];
  const plan = await mod.maybeCompactHistory({ history: bigHistory('go'), newUserText: 'go' });
  assert.ok(plan);
  assert.ok(plan!.replacement.text.includes('ABOVE_FLOOR_ROW'), 'a 0.91 row must survive the floor');
  assert.ok(plan!.replacement.text.includes('[Relevant memories]'));
});

test('D1 mixed set keeps only what clears the floor', async () => {
  stubRows = [ABOVE, BELOW];
  const plan = await mod.maybeCompactHistory({ history: bigHistory('go'), newUserText: 'go' });
  assert.ok(plan);
  assert.ok(plan!.replacement.text.includes('ABOVE_FLOOR_ROW'));
  assert.ok(!plan!.replacement.text.includes('BELOW_FLOOR_ROW'));
});

// ── D2: the query ───────────────────────────────────────────────────────────

test('D2 the retrieval query is NOT the bare last user message', async () => {
  stubRows = [ABOVE];
  seenQueries.length = 0;
  await mod.maybeCompactHistory({ history: bigHistory('anything else'), newUserText: 'anything else' });
  assert.equal(seenQueries.length, 1, 'expected exactly one retrieval');
  const q = seenQueries[0];
  // Sensitivity: this is what the OLD code queried with. 13 chars of no signal.
  assert.notEqual(q, 'anything else', 'querying the bare acknowledgement IS the defect');
  assert.ok(q.length > 100, `query should carry conversational context, got ${q.length} chars`);
  assert.ok(/paper-pal schema/.test(q), 'the distilled working state must be part of the query');
  assert.ok(/turn-/.test(q), 'the warm tail must be part of the query');
});

test('D2 buildRetrievalQuery puts working state first so a cap cannot drop it', () => {
  const ws = '[Active Task — resumption state]\nTask: THE_TASK_MARKER\nContext: A summary of all prior work in this session is in [Prior context] immediately below — review it before continuing.';
  const history: import('./context-compactor').HistoryTurn[] = [{ role: 'system', text: 'sys' }];
  for (let i = 0; i < 8; i++) history.push({ role: 'user', text: 'z'.repeat(5000) });
  const q = mod.buildRetrievalQuery(ws, history, 6, 'go');
  assert.ok(q.startsWith('Task: THE_TASK_MARKER'), `working state must lead the query, got: ${q.slice(0, 60)}`);
  assert.ok(!/review it before continuing/.test(q), 'display chrome is instruction text, not retrieval signal');
  assert.ok(q.length <= 2000, 'query must stay capped');
});

test('D2 one long turn cannot dominate the query', () => {
  const history: import('./context-compactor').HistoryTurn[] = [
    { role: 'system', text: 'sys' },
    { role: 'assistant', text: 'A'.repeat(50_000) },
    { role: 'user', text: 'DISTINCTIVE_TAIL_TOKEN' },
  ];
  const q = mod.buildRetrievalQuery('', history, 4, undefined);
  assert.ok(q.includes('DISTINCTIVE_TAIL_TOKEN'), 'per-turn cap must leave room for later turns');
  assert.ok((q.match(/A/g) ?? []).length <= 520, 'a single turn must be capped at ~500 chars');
});

// ── D3: no laundering into summary prose ────────────────────────────────────

test('D3 stripReinjectedMemories drops the memory list and keeps the summary', () => {
  const prior =
    '[Prior context (auto-compacted 12 turns)]\nKEEP_THIS_SUMMARY\n\n\n[Relevant memories]\n- [insight] JUNK_ROW — nonsense';
  // Sensitivity: unstripped, the junk row is present — so the assertion below
  // is testing the strip, not an input that never had it.
  assert.ok(prior.includes('JUNK_ROW'));
  const out = mod.stripReinjectedMemories(prior);
  assert.ok(out.includes('KEEP_THIS_SUMMARY'), 'chaining summaries IS how compaction works');
  assert.ok(!out.includes('JUNK_ROW'), 'a retrieved row must never reach the summariser');
  assert.ok(!out.includes('[Relevant memories]'));
});

test('D3 text without a memory block is returned untouched', () => {
  const plain = '[user] what is the status of the migration?';
  assert.equal(mod.stripReinjectedMemories(plain), plain);
});

test('D3 a prior compaction block in the cold range is not re-summarised with its memories', async () => {
  stubRows = [ABOVE];
  const history = bigHistory('go');
  // Simulate the real shape: index 1 is a previous compaction's replacement.
  history[1] = {
    role: 'user',
    text: '[Prior context (auto-compacted 9 turns)]\nearlier work\n\n\n[Relevant memories]\n- [insight] STALE_JUNK_ROW — nonsense'
      .padEnd(20_000, ' '),
  };
  const plan = await mod.maybeCompactHistory({ history, newUserText: 'go' });
  assert.ok(plan);
  assert.ok(!plan!.replacement.text.includes('STALE_JUNK_ROW'),
    'a previous pass\'s retrieved row must not be laundered into the new summary');
});

/**
 * Compactor convergence regression suite.
 *
 * Run with:  node --experimental-test-module-mocks --import tsx --test \
 *              src/memory/compactor-convergence.test.ts
 *
 * Pins the defects found 2026-10-27 (A.S.A.G.I gate: "Claude CLI error:
 * invalid_request" on a 62-message / 2.14M-char session):
 *
 *   C1  maybeCompactHistory() capped a single pass at maxCompactTurns (60)
 *       turns and relied on "the next turn triggering again" to catch up.
 *       But isCompactionSafe() permits exactly ONE compaction per registered
 *       turn, so there was no second bite: any backlog wider than 60 turns
 *       never converged. Production evidence: zero "history compacted" lines
 *       in a 158k-line log window, while the memory-check diagnostic PASSed
 *       a pass that left 1,067,653 tokens against a 140K trigger.
 *       Fix: the pass extends its cut in bounded sub-passes (each ≤56K chars
 *       of turn text) inside the single gate until remaining ≤ target.
 *
 *   C2  keepRecentMin protected the N most-recent messages BY COUNT. A few
 *       pathologically large recent messages (119K-274K chars in the
 *       triggering session) could alone exceed the target budget, leaving no
 *       legal cut. Fix: when the protected tail alone exceeds target, deepen
 *       the cut to keep only the last turn raw.
 *
 *   C3  A history already at/below target but over trigger used to be
 *       compacted anyway, summarizing needlessly.
 *       Fix: the cut only extends as far as the overage demands.
 *
 * THRESHOLDS MOVED, AND THE HYSTERESIS FLIPPED DIRECTION.
 * This file was authored against `trigger = cw*0.70, target = cw*0.75` — i.e.
 * target ABOVE trigger — and against a `config.compaction.windowMargin` that
 * was never added to config.ts in any branch. So it referenced a key that
 * does not exist: a compile error plus three runtime failures, a spec with no
 * implementation behind it.
 *
 * The trigger now derives from historyBudgetChars() — the same number the byte
 * cap enforces — so compaction is reachable at all (it previously sat 5.8x
 * above the cap and so never fired), and target derives from the trigger, so
 * `target < trigger` is arithmetic rather than convention. Hysteresis runs the
 * useful way round: fire at the trigger, cut well under, stay quiet until it
 * climbs back. C3's "over trigger but under target" window no longer exists by
 * construction, so that case is now pinned as the no-op it became.
 *
 * Thresholds are READ from the implementation here rather than hard-coded, so
 * a future budget change cannot silently turn these into vacuous passes.
 */
import { test, mock, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Keep the second/third LLM calls out: the subject is the cut logic.
process.env.COMPACT_EXTRACT_WORKING_STATE = 'false';
process.env.COMPACT_REINJECT_MEMORIES = '0';
// Sandbox SQLite: logHive() writes to getDb() on every successful pass.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nclaw-compact-conv-')), 'test.db');

// Mutable summarizer response — tests flip it to simulate LLM failure.
const probe = globalThis as Record<string, unknown>;
probe.__compactSummarizeResponse =
  'Open question: none. Decision: ship the fix. TODO: none. Constraint: x'.padEnd(160, 'x');

probe.__compactSummarizeCalls = 0;
mock.module('../agent/openai-client', {
  namedExports: {
    bgChatCompletion: async () => {
      probe.__compactSummarizeCalls = (probe.__compactSummarizeCalls as number) + 1;
      return { choices: [{ message: { content: String(probe.__compactSummarizeResponse ?? '') } }] };
    },
  },
});
mock.module('../memory/memory-tools', {
  namedExports: {
    saveSessionSummaryTool: async () => ({ memory_id: 'test-mem', vault_path: '/tmp/test-summary.md' }),
  },
});

let maybeCompactHistory: typeof import('../memory/context-compactor').maybeCompactHistory;
let estimateTokens: typeof import('../system/langfuse').estimateTokens;
let estimateHistoryTokens: typeof import('../memory/context-compactor').estimateHistoryTokens;
let turnTokens: typeof import('../memory/context-compactor').turnTokens;
let config: typeof import('../config').config;
let compactionTriggerTokens: typeof import('../utils/token-guard').compactionTriggerTokens;
let historyBudgetChars: typeof import('../utils/token-guard').historyBudgetChars;
before(async () => {
  ({ maybeCompactHistory, estimateHistoryTokens, turnTokens } = await import('../memory/context-compactor'));
  ({ estimateTokens } = await import('../system/langfuse'));
  ({ config } = await import('../config'));
  ({ compactionTriggerTokens, historyBudgetChars } = await import('../utils/token-guard'));
});

/** system + turnCount turns of charsPerTurn chars each (user/assistant alternating). */
function buildHistory(turnCount: number, charsPerTurn: number): import('../memory/context-compactor').HistoryTurn[] {
  const history: import('../memory/context-compactor').HistoryTurn[] =
    [{ role: 'system', text: 'You are a test agent. '.repeat(5) }];
  for (let i = 0; i < turnCount; i++) {
    history.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `turn-${i} `.padEnd(charsPerTurn, 'x'),
    });
  }
  return history;
}

function impliedRemaining(plan: NonNullable<Awaited<ReturnType<typeof maybeCompactHistory>>>): number {
  // What the history actually weighs after the splice: tokensRemaining excludes
  // the spliced-in replacement text.
  return plan.tokensRemaining + estimateTokens(plan.replacement.text);
}

/** Trigger/target exactly as maybeCompactHistory derives them, in chars/4 units. */
function thresholds(): { trigger: number; target: number } {
  const cw = config.compaction.contextWindow;          // no model passed in these tests
  const trigger = compactionTriggerTokens(cw);
  const targetOfTrigger = Math.min(0.95, Math.max(0.3, config.compaction.targetRatio));
  return { trigger, target: Math.floor(trigger * targetOfTrigger) };
}

test('ordering invariant: trigger sits below the byte cap AND above the target', () => {
  const cw = config.compaction.contextWindow;
  const { trigger, target } = thresholds();
  const capTokens = Math.floor(historyBudgetChars(cw) / 4);
  // The bug this whole file now guards: the compactor's input is capped to
  // capTokens before it is ever seen, so a trigger at or above that is dead.
  assert.ok(trigger < capTokens, `trigger ${trigger} must sit below the cap ${capTokens}`);
  assert.ok(target < trigger, `target ${target} must sit below trigger ${trigger}`);
});

test('C1: backlog wider than maxCompactTurns converges in a single call', async () => {
  probe.__compactSummarizeResponse =
    'Open question: none. Decision: ship the fix. TODO: none. Constraint: x'.padEnd(160, 'x');
  // 400 turns × 2K chars ≈ 500 est tokens/turn ≈ 200K est total — needs
  // ~125K est reclaimed to reach target, i.e. ~250 turns: far past the old
  // 60-turn cap, which used to leave this session permanently over threshold.
  const history = buildHistory(400, 2_000);
  const plan = await maybeCompactHistory({ history });
  assert.notEqual(plan, null);
  const turnsCut = plan!.to - plan!.from + 1;
  assert.ok(
    turnsCut > config.compaction.maxCompactTurns,
    `cut only ${turnsCut} turns — the old cap would have truncated at ${config.compaction.maxCompactTurns}`,
  );
  const { target } = thresholds();
  assert.ok(
    impliedRemaining(plan!) <= target,
    `did not converge: ~${impliedRemaining(plan!)} remain vs target ${target}`,
  );
});

test('C2: pathologically large keep-recent tail is cut below the count floor', async () => {
  probe.__compactSummarizeResponse =
    'Open question: none. Decision: ship the fix. TODO: none. Constraint: x'.padEnd(160, 'x');
  // 60 small turns (≈30K est) + 4 huge turns (100K chars ≈25K est each ≈100K
  // est floor). The protected 4-message tail alone exceeds the 75K target.
  const history = buildHistory(60, 2_000);
  for (let i = 0; i < 4; i++) {
    history.push({ role: i % 2 === 0 ? 'user' : 'assistant', text: `huge-${i} `.padEnd(100_000, 'y') });
  }
  const plan = await maybeCompactHistory({ history });
  assert.notEqual(plan, null);
  const { target } = thresholds();
  assert.ok(
    impliedRemaining(plan!) <= target,
    `did not converge: ~${impliedRemaining(plan!)} remain vs target ${target}`,
  );
  assert.ok(
    plan!.to > history.length - 1 - config.compaction.keepRecentMin,
    'cut never went below the count floor despite the tail alone exceeding target',
  );
});

// C3 ORIGINALLY read: "history already at/below target is left untouched",
// built on `trigger < target` so a history could sit between the two. Target
// now derives FROM the trigger and is strictly below it, so that window cannot
// exist — over trigger always implies over target. The property C3 actually
// protected (don't sweep the whole droppable range on a small overage) is
// pinned below as C3b, and the genuine no-op guarantee as C3a.
test('C3a: history under the trigger is left untouched, with no summarizer call', async () => {
  probe.__compactSummarizeResponse =
    'Open question: none. Decision: ship the fix. TODO: none. Constraint: x'.padEnd(160, 'x');
  const { trigger } = thresholds();
  // Deliberately ~60% of trigger: comfortably under, no rounding ambiguity.
  const charsPerTurn = 2_000;
  const turns = Math.floor((trigger * 4 * 0.6) / charsPerTurn);
  const history = buildHistory(turns, charsPerTurn);
  assert.ok(estimateHistoryTokens(history) < trigger, 'fixture must sit under trigger');

  probe.__compactSummarizeCalls = 0;
  const plan = await maybeCompactHistory({ history });
  assert.equal(plan, null, 'under trigger — no compaction should run');
  // Asserting the call count, not just the null: a null plan could also come
  // from a summarizer failure, which would satisfy the line above for the
  // wrong reason. Zero calls proves we never entered the cut loop at all.
  assert.equal(probe.__compactSummarizeCalls, 0, 'summarizer must not be invoked under trigger');
});

test('C3b: a small overage yields a narrow cut, not a full sweep', async () => {
  probe.__compactSummarizeResponse =
    'Open question: none. Decision: ship the fix. TODO: none. Constraint: x'.padEnd(160, 'x');
  const { trigger, target } = thresholds();
  const charsPerTurn = 2_000;
  // Land just past the trigger so the overage is small relative to the history.
  const turns = Math.ceil((trigger * 4 * 1.05) / charsPerTurn);
  const history = buildHistory(turns, charsPerTurn);
  assert.ok(estimateHistoryTokens(history) > trigger, 'fixture must sit over trigger');

  const plan = await maybeCompactHistory({ history });
  assert.notEqual(plan, null);
  const turnsCut = plan!.to - plan!.from + 1;
  const fullSweep = history.length - 1 - config.compaction.keepRecentMin;
  assert.ok(
    turnsCut < fullSweep,
    `cut ${turnsCut} of a possible ${fullSweep} — the overage did not bound the cut`,
  );
  assert.ok(impliedRemaining(plan!) <= target, 'small cut must still reach target');
});

test('C1: summarizer failure on the first sub-pass yields no plan', async () => {
  probe.__compactSummarizeResponse = '';   // summarizeRange treats as failure
  const history = buildHistory(200, 2_000);
  const plan = await maybeCompactHistory({ history });
  assert.equal(plan, null);
});

// ── Tool-block weight (HistoryTurn.chars) ───────────────────────────────────

test('W1: a turn is charged its serialized weight, not its rendered text', () => {
  // This is the shape anthropicHistoryToTurns() produces for a tool_result:
  // a short descriptor in `text`, the real wire cost in `chars`. Before
  // `chars` existed the descriptor was '' and the turn cost ZERO tokens, so a
  // tool-heavy session read as nearly empty to the compactor.
  const toolTurn = { role: 'user' as const, text: '[tool result: 4000 chars]', chars: 4_065 };
  assert.equal(turnTokens(toolTurn), Math.ceil(4_065 / 4));
  assert.ok(
    turnTokens(toolTurn) > turnTokens({ role: 'user', text: toolTurn.text }),
    'weight must exceed the descriptor it is rendered as',
  );
});

test('W2: `chars` can only ever raise a turn cost, never lower it', () => {
  // A converter that under-reports `chars` (or omits it) must not be able to
  // make a large message look small — text length is the floor.
  const big = 'z'.repeat(10_000);
  assert.equal(turnTokens({ role: 'user', text: big, chars: 0 }), Math.ceil(10_000 / 4));
  assert.equal(turnTokens({ role: 'user', text: big, chars: 5 }), Math.ceil(10_000 / 4));
  assert.equal(turnTokens({ role: 'user', text: big }), Math.ceil(10_000 / 4));
});

test('W3: tool weight counts toward the compaction trigger', async () => {
  probe.__compactSummarizeResponse =
    'Open question: none. Decision: ship the fix. TODO: none. Constraint: x'.padEnd(160, 'x');
  const { trigger } = thresholds();
  // Turns whose TEXT is trivial but whose wire weight is large — i.e. pure
  // tool traffic. Under the old accounting these summed to ~0 tokens and
  // compaction never fired however many of them accumulated.
  const history: import('../memory/context-compactor').HistoryTurn[] =
    [{ role: 'system', text: 'You are a test agent.' }];
  const perTurnChars = 8_000;
  const needed = Math.ceil((trigger * 4 * 1.3) / perTurnChars);
  for (let i = 0; i < needed; i++) {
    history.push({ role: i % 2 === 0 ? 'user' : 'assistant', text: '[tool result: 8000 chars]', chars: perTurnChars });
  }
  // Sanity: the rendered text alone is nowhere near the trigger, so a pass
  // here cannot come from the descriptors adding up.
  const textOnlyTokens = history.reduce((n, t) => n + Math.ceil(t.text.length / 4), 0);
  assert.ok(textOnlyTokens < trigger / 10, `text alone is ${textOnlyTokens} — fixture is not tool-dominated`);

  const plan = await maybeCompactHistory({ history });
  assert.notEqual(plan, null, 'tool-weighted history must trigger compaction');
});

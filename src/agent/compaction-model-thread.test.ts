/**
 * Guard: the agent's model must actually reach the compaction trigger.
 *
 * Why this exists — `MaybeCompactInput.model` was added to
 * src/memory/context-compactor.ts so `resolveContextWindow()` can look up the
 * per-model window in MODEL_CTX_WINDOWS (1M for claude-sonnet-5, 500k for
 * grok-4.6, ...). But NO caller in src/agent/alfred.ts passed it:
 *
 *     maybeCompactHistory({ history, newUserText, agentId, agentName, sessionId })
 *
 * `resolveContextWindow(undefined, fallback)` short-circuits to
 * config.compaction.contextWindow (200k), so every agent on this box —
 * including the 41 claude-sonnet-5 agents whose real window is 1M — compacted
 * at 200k * triggerRatio = 140k, i.e. ~14% of capacity. Operator symptom:
 * "the auto compactor comes in at random times and the agent loses
 * conversation history." (A.S.A.G.I gate, 2026-09-25.)
 *
 * This is a silent-underspecification bug: `model` is OPTIONAL on
 * MaybeCompactInput, so TypeScript never complained, and a test that only
 * asserted "compaction works" passed in the broken state. Every assertion
 * below is therefore written against the SPECIFIC broken behaviour — a history
 * sized between the two windows' triggers must NOT compact under the 1M window
 * but MUST compact under the 200k fallback — and against the call sites
 * actually threading `agentRecord?.model` through.
 *
 * FIXTURE SIZING MOVED (2026-11-01), AND IS NOW DERIVED.
 * The original fixture was hard-coded at ~300k estimated tokens, chosen to sit
 * between `200k * 0.70 = 140k` and `1M * 0.70 = 700k`. Both triggers moved when
 * the trigger started deriving from historyBudgetChars() — the same budget the
 * byte cap enforces — because the old 700k trigger sat 5.8x ABOVE that cap and
 * so could never be reached (the cap runs in getOrCreate*History(), which every
 * compaction call site reads on the line immediately before compacting). The
 * property under test is unchanged and still load-bearing: passing the model
 * must change the decision. Only the window between the two triggers moved, so
 * the fixture is now COMPUTED from the live triggers rather than hard-coded —
 * a future budget change resizes it instead of silently breaking it.
 *
 * Run with:
 *   node --experimental-test-module-mocks --import tsx --test \
 *     src/agent/compaction-model-thread.test.ts
 */
import { test, mock, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Keep the working-state extractor out of the picture: it is a second LLM
// call, and this test's subject is the trigger window, not the summary body.
process.env.COMPACT_EXTRACT_WORKING_STATE = 'false';

// Sandbox the SQLite path. saveSessionSummaryTool is stubbed below (see the
// mock.module comment) so no memory row is written — but maybeCompactHistory
// ALSO calls logHive() on success, and logHive goes straight to getDb() with no
// stub. Unsandboxed, every run of this suite appended a real `memory_extracted`
// row to the PRODUCTION hive_mind table, carrying this file's own fixtures
// (memory_id "test-mem", tokens_before 300005): 16 rows on 2026-09-25, 27 more
// on 2026-10-12. Not cosmetic — hive_mind is the only record of whether
// production compaction actually fires, and the test rows outnumbered the real
// ones 45 to 1, so reading it answered the wrong question entirely.
// getDb() is lazy and config.db.path is a getter, so setting this before the
// first getDb() call is sufficient.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nclaw-compact-model-')), 'test.db');

// ── Behavioural half: does passing `model` change the compaction outcome? ────
//
// Stub the summarizer transport BEFORE the compactor is imported. Without
// this, a triggered compaction's summarizer fails against missing API keys
// and returns '' — maybeCompactHistory then returns null, making "triggered"
// and "not triggered" indistinguishable. saveSessionSummaryTool is stubbed so
// the test never writes to a real memory DB.
mock.module('../agent/openai-client', {
  namedExports: {
    bgChatCompletion: async () => ({
      choices: [{ message: { content:
        'Open question: none. Decision: ship the fix. TODO: none. ' +
        'Constraint: do not touch context-compactor.ts. ' + 'x'.repeat(120),
      } }],
    }),
  },
});
mock.module('../memory/memory-tools', {
  namedExports: {
    saveSessionSummaryTool: async () => ({ memory_id: 'test-mem', vault_path: '/tmp/test-summary.md' }),
  },
});

// Deferred imports: the package is CJS (no top-level await), and the dynamic
// imports MUST run after mock.module() above so the stubs are in place.
let maybeCompactHistory: typeof import('../memory/context-compactor').maybeCompactHistory;
let estimateHistoryTokens: typeof import('../memory/context-compactor').estimateHistoryTokens;
let compactionTriggerTokens: typeof import('../utils/token-guard').compactionTriggerTokens;
let config: typeof import('../config').config;
before(async () => {
  ({ maybeCompactHistory, estimateHistoryTokens } = await import('../memory/context-compactor'));
  ({ compactionTriggerTokens } = await import('../utils/token-guard'));
  ({ config } = await import('../config'));
  // Size the fixture midway between the two triggers. Computed in `before`
  // because the triggers come from the implementation, not from constants here.
  const lo = compactionTriggerTokens(config.compaction.contextWindow);  // 200k fallback
  const hi = compactionTriggerTokens(1_000_000);                        // claude-sonnet-5
  assert.ok(hi > lo, `derivation broken: 1M trigger ${hi} must exceed fallback trigger ${lo}`);
  const midTokens  = Math.floor((lo + hi) / 2);
  const charsPerTurn = 20_000;
  HISTORY = buildHistory(Math.ceil((midTokens * 4) / charsPerTurn), charsPerTurn);
});

/** Build a history whose estimated size sits strictly between the two triggers. */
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

/** Sized in `before()` to sit strictly between the fallback and 1M triggers. */
let HISTORY: import('../memory/context-compactor').HistoryTurn[];

test('history size sits between the two trigger points (sanity)', () => {
  assert.ok(config.compaction.contextWindow === 200_000, 'test assumes the 200k fallback');
  const lo = compactionTriggerTokens(config.compaction.contextWindow);
  const hi = compactionTriggerTokens(1_000_000);
  const size = estimateHistoryTokens(HISTORY);
  // Without this the two behavioural tests below could both pass for the wrong
  // reason — e.g. a fixture under BOTH triggers never compacts either way.
  assert.ok(size > lo, `fixture ${size} must exceed the fallback trigger ${lo}`);
  assert.ok(size < hi, `fixture ${size} must sit below the 1M trigger ${hi}`);
});

test('model-derived window: claude-sonnet-5 (1M) does NOT compact a mid-sized history', async () => {
  const plan = await maybeCompactHistory({ history: HISTORY, model: 'claude-sonnet-5' });
  assert.equal(plan, null, '300k tokens is far below the 1M window\'s 700k trigger — compacting here is the bug');
});

test('fallback window: no model DOES compact the same history', async () => {
  const plan = await maybeCompactHistory({ history: HISTORY });
  assert.notEqual(plan, null, 'without a model the narrower fallback budget must trigger — if this is null the window table is not being consulted at all');
  assert.equal(plan!.from, 1, 'system prompt at index 0 is never compacted');
  assert.ok(plan!.tokensReclaimed > 0);
});

test('passing the model changes the outcome: same history, opposite decisions', async () => {
  const withModel = await maybeCompactHistory({ history: HISTORY, model: 'claude-sonnet-5' });
  const without = await maybeCompactHistory({ history: HISTORY });
  assert.equal(withModel, null);
  assert.notEqual(without, null);
});

// ── Wiring half: do the alfred.ts call sites actually pass the model? ────────
//
// compactOpenAi / compactAnthropic are module-private and alfred.ts cannot be
// imported into a unit test (DB, providers, heartbeat at import time), so —
// following the repo's own precedent in drift-wiring.test.ts — these are
// source-structure assertions. They are brittle to refactors BY DESIGN: a
// refactor of the compaction call path should have to look at this file.
const ALFRED = readFileSync('src/agent/alfred.ts', 'utf8');

const CALL_SITE_RE = /await compact(?:OpenAi|Anthropic)\(([^)]*)\)/g;

test('every compaction call site threads the agent record\'s model', () => {
  const calls = [...ALFRED.matchAll(CALL_SITE_RE)].map(m => m[0]);
  // 1 × compactOpenAi + 4 × compactAnthropic chat-stream lanes.
  assert.equal(calls.length, 5, `expected 5 compaction call sites, found ${calls.length} — refactor moved them; update this guard`);
  const missing = calls.filter(c => !c.includes('?.model'));
  assert.deepEqual(missing, [],
    `these call sites drop agentRecord.model, so the compactor always sees the 200k fallback: ${missing.join(' | ')}`);
});

test('both wrappers accept and forward a model parameter', () => {
  for (const name of ['compactOpenAi', 'compactAnthropic']) {
    const def = ALFRED.match(new RegExp(`async function ${name}\\(([\\s\\S]*?)\\): Promise<void>`));
    assert.ok(def, `${name} definition not found — refactor renamed it; update this guard`);
    assert.ok(def![1].includes('model?: string'), `${name} does not declare a model parameter`);
  }
  // Each wrapper must hand `model` to maybeCompactHistory — otherwise the
  // parameter is decorative and the table stays inert.
  const forwards = countWrappersForwardingModel();
  assert.equal(forwards, 2, `expected both wrappers to forward model to maybeCompactHistory, found ${forwards}`);
});

/** Count wrappers whose maybeCompactHistory call carries `model`. */
function countWrappersForwardingModel(): number {
  let count = 0;
  for (const name of ['compactOpenAi', 'compactAnthropic']) {
    const def = ALFRED.match(new RegExp(`async function ${name}\\(([\\s\\S]*?)\\n}`));
    assert.ok(def, `${name} body not found`);
    if (/maybeCompactHistory\(\{[^}]*\bmodel\b/.test(def![0])) count++;
  }
  return count;
}

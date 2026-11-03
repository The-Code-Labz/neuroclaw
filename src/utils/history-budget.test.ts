/**
 * The shared history budget, and the ordering invariant between the two
 * mechanisms that bound conversation history.
 *
 * WHAT WENT WRONG, so these assertions are not mistaken for decoration
 * ────────────────────────────────────────────────────────────────────
 * `capHistoryByBytes()` (clip + drop, no LLM, AMNESIC) and
 * `maybeCompactHistory()` (LLM summary, MEANING-PRESERVING) both bound history,
 * and they shared no number. The cap held 480 000 chars = 120k est tokens; the
 * compaction trigger was `contextWindow * 0.70` = 700k tokens on a 1M-window
 * model. 5.8x apart, with the cap winning — and not by luck: the cap runs
 * inside getOrCreate*History(), which every compaction call site reads on the
 * line immediately before compacting, so the array handed to the compactor was
 * already capped. Its input could not reach its own trigger.
 *
 * Measured: last compaction 2026-10-28 08:11, first cap event 10:47, then zero
 * compactions in four days while the cap fired 21 times in three. One live
 * session logged 683 478 -> 477 248 chars (dropped=153), then dropped=1 again
 * at 10:50 and again at 11:09 — a treadmill, shedding the oldest message every
 * turn with no summary of what fell off.
 *
 * So the trigger is DERIVED from the cap now, and these tests pin the
 * derivation. The first one is the whole point of the change.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  historyBudgetChars,
  compactionTriggerTokens,
  contentCharCost,
} from './token-guard';

/** Env keys these tests mutate; cleared around each case. */
const KEYS = [
  'MAX_HISTORY_CHARS',
  'HISTORY_WINDOW_SHARE',
  'COMPACTION_TRIGGER_FRACTION',
] as const;

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const k of KEYS) saved.set(k, process.env[k]);
  try {
    for (const k of KEYS) delete process.env[k];
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    for (const k of KEYS) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ── The invariant ───────────────────────────────────────────────────────────

test('trigger stays below the cap across every window in the fleet', () => {
  withEnv({}, () => {
    // 0 / undefined exercise the "no catalog entry" fallback path.
    for (const cw of [0, 8_000, 32_000, 128_000, 200_000, 1_000_000, 2_000_000]) {
      const capTokens = Math.floor(historyBudgetChars(cw) / 4);
      const trigger   = compactionTriggerTokens(cw);
      assert.ok(
        trigger < capTokens,
        `cw=${cw}: trigger ${trigger} must sit below cap ${capTokens}`,
      );
    }
    const capTokens = Math.floor(historyBudgetChars(undefined) / 4);
    assert.ok(compactionTriggerTokens(undefined) < capTokens, 'undefined window');
  });
});

test('an absurd COMPACTION_TRIGGER_FRACTION cannot re-invert the ordering', () => {
  // This is the reason the clamp exists rather than a comment asking nicely.
  // A deploy that sets this to 5 (or 0, or garbage) must not be able to put the
  // trigger back above the cap and silently kill compaction again.
  for (const bad of ['5', '1', '1.0', '0.999', '0', '-2', 'banana', '']) {
    withEnv({ COMPACTION_TRIGGER_FRACTION: bad }, () => {
      const capTokens = Math.floor(historyBudgetChars(1_000_000) / 4);
      const trigger   = compactionTriggerTokens(1_000_000);
      assert.ok(
        trigger < capTokens,
        `fraction="${bad}": trigger ${trigger} escaped the cap ${capTokens}`,
      );
      assert.ok(trigger > 0, `fraction="${bad}": trigger collapsed to ${trigger}`);
    });
  }
});

// ── Budget shape ────────────────────────────────────────────────────────────

test('budget scales with the window but never exceeds the hard ceiling', () => {
  withEnv({}, () => {
    const small = historyBudgetChars(32_000);
    const mid   = historyBudgetChars(200_000);
    const huge  = historyBudgetChars(2_000_000);
    assert.ok(small < mid, `expected ${small} < ${mid} — budget must scale with window`);
    // A 1M-window model would otherwise be handed 1.4M chars of history, all of
    // it re-billed every turn (history sits after the cached stable tier).
    assert.equal(mid, 280_000, '200k window: 200000 * 0.35 * 4');
    assert.equal(huge, historyBudgetChars(1_000_000), 'both clamp to the same ceiling');
    assert.equal(huge, 480_000, 'ceiling is MAX_HISTORY_CHARS');
  });
});

test('a tiny window still gets a usable floor, not a budget of ~0', () => {
  withEnv({}, () => {
    // 4k window * 0.35 * 4 = 5 600 chars, which would leave no room for a real
    // exchange. The floor keeps a misconfigured or exotic model usable.
    assert.equal(historyBudgetChars(4_000), 40_000, 'MIN_HISTORY_CHARS floor applies');
    assert.ok(compactionTriggerTokens(4_000) < 10_000, 'trigger still under the floor/4');
  });
});

test('MAX_HISTORY_CHARS lowers the ceiling AND drags the trigger down with it', () => {
  withEnv({ MAX_HISTORY_CHARS: '100000' }, () => {
    assert.equal(historyBudgetChars(1_000_000), 100_000);
    // The trigger must follow the operator's ceiling — if it did not, lowering
    // the cap would re-open the exact gap this change closed.
    assert.ok(compactionTriggerTokens(1_000_000) < 25_000, 'trigger tracked the new ceiling');
  });
});

// ── Tool-block weight ───────────────────────────────────────────────────────

test('contentCharCost charges tool blocks that text rendering drops', () => {
  const textOnly = [{ type: 'text', text: 'Let me check that.' }];
  assert.ok(contentCharCost(textOnly) >= 18, 'text block counted');

  // The measured regression: a tool_result turn renders to text: '' and so was
  // charged ZERO tokens, while weighing ~4k chars on the wire.
  const toolResult = [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'x'.repeat(4_000) }];
  const cost = contentCharCost(toolResult);
  assert.ok(cost > 4_000, `tool_result must be charged its real weight, got ${cost}`);

  // tool_use arguments are billed too, and live in content for Anthropic.
  const toolUse = [{ type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'y'.repeat(2_000) } }];
  assert.ok(contentCharCost(toolUse) > 2_000, 'tool_use input counted');
});

test('contentCharCost is total on the inputs that reach it', () => {
  assert.equal(contentCharCost(null), 0);
  assert.equal(contentCharCost(undefined), 0);
  assert.equal(contentCharCost(''), 0);
  assert.equal(contentCharCost('abc'), 3);
  assert.equal(contentCharCost([]), 2, 'JSON "[]"');
  // A string is measured directly, NOT via JSON.stringify — otherwise every
  // plain DB-restored message would be over-charged by two quote characters
  // plus escaping, inflating every history in the fleet.
  assert.equal(contentCharCost('a"b'), 3, 'no JSON quoting overhead on strings');
});

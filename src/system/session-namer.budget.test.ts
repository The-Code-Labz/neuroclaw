/**
 * Structural guards for the session-namer's reasoning-lane budget.
 *
 * Deliberately source-level: the behaviour these protect is only observable
 * through a live LLM call, and the regression is SILENT — the titler no-ops and
 * the session keeps its `Chat <timestamp>` fallback. Nothing throws, nothing is
 * logged as an error by the caller, so a wrong number here is invisible in
 * review and invisible in production until someone reads the titles.
 *
 * MEASURED 2026-09-25 (MiniMax-M3, 8 samples, 4 distinct prompts):
 *   max_tokens=20  → 2/8 usable (25%)
 *   max_tokens=256 → 8/8 usable (100%)
 * The 25% is not noise: MiniMax-M3 is a HYBRID reasoner that sometimes skips
 * thinking entirely, so a too-small budget succeeds occasionally. That partial
 * success is exactly what let this survive — it looked like a flaky model.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { REASONING_LANE_MIN_TOKENS } from '../utils/reasoning-strip';

const SRC = fs.readFileSync(path.join(__dirname, 'session-namer.ts'), 'utf8');

test('the shared reasoning-lane floor stays above the measured p90 preamble', () => {
  // p90 completion_tokens = 112 (measured, 2026-09-25). Do not tune toward it:
  // the preamble length is non-deterministic, so a threshold near p90 fails
  // intermittently — the hardest shape to diagnose.
  assert.ok(
    REASONING_LANE_MIN_TOKENS >= 256,
    `REASONING_LANE_MIN_TOKENS=${REASONING_LANE_MIN_TOKENS} — measured p90 preamble is 112; 256 is the ~2.3x floor`,
  );
});

test('session-namer uses the shared constant, not a hand-picked literal', () => {
  assert.match(
    SRC,
    /max_tokens:\s*REASONING_LANE_MIN_TOKENS/,
    'session-namer must import the measured floor — three call sites have already shipped a hand-picked budget that was too small (decomposer retry 32, evaluateSpawn 100, session-namer 20)',
  );
});

test('session-namer declares no small numeric max_tokens literal', () => {
  const m = SRC.match(/max_tokens:\s*(\d+)/);
  assert.equal(
    m,
    null,
    `session-namer has a numeric max_tokens literal (${m?.[1]}) — it is on the preferMinimax reasoning lane and must use REASONING_LANE_MIN_TOKENS`,
  );
});

test('session-namer is still on the reasoning lane (guard stays relevant)', () => {
  // If this ever moves off `preferMinimax`, the budget guard above is no longer
  // load-bearing and this file should be revisited rather than silently kept.
  assert.match(
    SRC,
    /preferMinimax:\s*true/,
    'session-namer no longer uses preferMinimax — re-evaluate whether the reasoning-lane floor still applies',
  );
});

test('the empty-result guard that made the failure silent is still present', () => {
  // stripReasoningTags yields '' for a budget-exhausted (all-preamble) response.
  // This guard is correct — but it is why the outage was invisible. If it is
  // ever removed, the budget guard becomes the ONLY thing preventing a garbage
  // chain-of-thought fragment from being written as a session title.
  assert.match(
    SRC,
    /if\s*\(!generated\)\s*return;/,
    'the `!generated` early-return is gone — a truncated preamble could now be written as a title',
  );
});

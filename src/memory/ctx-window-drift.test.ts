/**
 * Guard: the runtime fleet-drift detector behind resolveContextWindow().
 *
 * Why this exists — resolveContextWindow() longest-prefix matches over a
 * STATIC table while the live agents table drifts (grok-4.6 → grok-4.7 x5
 * re-point took 3 days to notice; fleet-ctx-window.test.ts's hardcoded FLEET
 * snapshot kept PASSing because the grok-4.6 row it pinned still existed).
 * The detector records WEAK resolutions at lookup time, in two distinct
 * classes that must never be conflated:
 *
 *   (a) TRUE FALLBACK — no key matched at all; the caller's fallback returns.
 *   (b) CATCH-ALL     — matched only a generic family key ('grok-4.7' →
 *                       'grok-4'). This returns a REAL number, so it is
 *                       invisible to any assertion that only checks "did it
 *                       avoid the fallback?" — which is exactly how grok-4.7
 *                       shipped on the 256k catch-all instead of its 500k.
 *
 * The counter/getter pair here is consumed (WARN against the live agents
 * table) in src/diagnostics/memory-check.ts — same commit, by policy:
 * unresolvedAgeCount in memory-scorer.ts originally shipped with no reader,
 * and a getter without a consumer is dead telemetry.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyContextWindow,
  resolveContextWindow,
  getWeakCtxResolutionCount,
  getWeakCtxResolutions,
  resetWeakCtxResolutions,
} from './context-compactor';

const FALLBACK = 200_000;

/**
 * Catch-all fixture. DELIBERATELY FICTIONAL: it matches the real 'mistral'
 * family key by extension, but no such model exists, so no future table edit
 * can ever give it a specific row and flip its expected classification.
 *
 * The first draft of this test pinned 'grok-4.7' — a REAL id genuinely sitting
 * on the 'grok-4' catch-all at the time. Two days later main added a specific
 * 'grok-4.7': 500_000 row, and this test began asserting the BUG as expected
 * behaviour: it demanded catch-all/256k from an id that now correctly resolves
 * specific/500k, turning 4 of 6 tests red on merge. A guard pinned to a live
 * model id decays into a guard against its own fix.
 */
const CATCH_ALL_FIXTURE = 'mistral-drift-fixture';
const CATCH_ALL_KEY     = 'mistral';
const CATCH_ALL_WINDOW  = 32_000;

beforeEach(() => resetWeakCtxResolutions());

test('classifier distinguishes specific / catch-all / fallback', () => {
  assert.deepEqual(classifyContextWindow('grok-4.6', 0), { kind: 'specific', key: 'grok-4.6', window: 500_000 });
  // The shape this detector exists for: a longer id matching only a generic
  // family key. Returns a REAL number, so "did it avoid the fallback?" passes.
  assert.deepEqual(classifyContextWindow(CATCH_ALL_FIXTURE, 0),
    { kind: 'catch-all', key: CATCH_ALL_KEY, window: CATCH_ALL_WINDOW });
  assert.deepEqual(classifyContextWindow('never-heard-of-it', 0), { kind: 'fallback', key: null, window: 0 });
});

test('grok-4.7 resolves SPECIFIC — the original drift is closed', () => {
  // Historical regression pin, not a fixture: grok-4.7 (5 live agents) silently
  // ran on the 256k 'grok-4' catch-all for 3 days instead of its real 500k.
  // main@37f0ed8f added the specific row. If this ever reverts to catch-all,
  // those agents are compacting at 179k instead of 350k again.
  assert.deepEqual(classifyContextWindow('grok-4.7', 0),
    { kind: 'specific', key: 'grok-4.7', window: 500_000 });
});

test('gemma-3 is a catch-all ON PURPOSE, accepting a known false positive', () => {
  // Every gemma-3 variant publishes 131,072, so the inherited window here is
  // CORRECT and this warning is noise. Listed anyway: a false positive costs
  // one verification, a false negative costs days of silent wrong-window
  // compaction. Do not "fix" this by removing 'gemma-3' from the set.
  assert.deepEqual(classifyContextWindow('gemma-3-4b', 0),
    { kind: 'catch-all', key: 'gemma-3', window: 131_072 });
  // Exact match on the family key is still not drift.
  assert.deepEqual(classifyContextWindow('gemma-3', 0),
    { kind: 'specific', key: 'gemma-3', window: 131_072 });
});

test('exact match on a catch-all key is NOT weak — it is the best row available', () => {
  assert.deepEqual(classifyContextWindow('grok-4', 0), { kind: 'specific', key: 'grok-4', window: 256_000 });
  assert.deepEqual(classifyContextWindow('kimi', 0), { kind: 'specific', key: 'kimi', window: 262_144 });
});

test('provider-prefixed ids classify by their bare id', () => {
  assert.deepEqual(classifyContextWindow(`mistralai/${CATCH_ALL_FIXTURE}`, 0),
    { kind: 'catch-all', key: CATCH_ALL_KEY, window: CATCH_ALL_WINDOW });
  assert.deepEqual(classifyContextWindow('anthropic/claude-sonnet-5', 0), { kind: 'specific', key: 'claude-sonnet-5', window: 1_000_000 });
});

test('resolveContextWindow records catch-all and fallback, but not specific', () => {
  assert.equal(resolveContextWindow(CATCH_ALL_FIXTURE, FALLBACK), CATCH_ALL_WINDOW); // catch-all
  assert.equal(resolveContextWindow('totally-unknown', FALLBACK), FALLBACK); // fallback
  assert.equal(resolveContextWindow('claude-sonnet-5', FALLBACK), 1_000_000); // specific — not recorded
  assert.equal(resolveContextWindow(undefined, FALLBACK), FALLBACK);         // nothing to name — not recorded

  assert.equal(getWeakCtxResolutionCount(), 2);
  const ids = getWeakCtxResolutions().map(r => r.model).sort();
  assert.deepEqual(ids, [CATCH_ALL_FIXTURE, 'totally-unknown'].sort());
  const weak = getWeakCtxResolutions().find(r => r.model === CATCH_ALL_FIXTURE)!;
  assert.equal(weak.kind, 'catch-all');
  assert.equal(weak.key, CATCH_ALL_KEY);
  const unknown = getWeakCtxResolutions().find(r => r.model === 'totally-unknown')!;
  assert.equal(unknown.kind, 'fallback');
  assert.equal(unknown.key, null);
});

test('counter dedupes by bare id and counts repeats', () => {
  resolveContextWindow(CATCH_ALL_FIXTURE, FALLBACK);
  resolveContextWindow(CATCH_ALL_FIXTURE, FALLBACK);
  resolveContextWindow(`mistralai/${CATCH_ALL_FIXTURE}`, FALLBACK); // provider prefix strips to the same id

  assert.equal(getWeakCtxResolutions().length, 1);
  assert.equal(getWeakCtxResolutionCount(), 3);
  assert.equal(getWeakCtxResolutions()[0].count, 3);
});

test('window VALUES are unchanged by the detector (detection only)', () => {
  // Spot-check the rows the fleet test pins; the classifier must not alter
  // any resolved numbers.
  assert.equal(resolveContextWindow('claude-sonnet-5', FALLBACK), 1_000_000);
  assert.equal(resolveContextWindow('claude-opus-5', FALLBACK), 1_000_000);
  assert.equal(resolveContextWindow('claude-fable-5', FALLBACK), 1_000_000);
  assert.equal(resolveContextWindow('grok-4.5', FALLBACK), 500_000);
  assert.equal(resolveContextWindow('grok-4.6', FALLBACK), 500_000);
  assert.equal(resolveContextWindow('gpt-5.6-sol', FALLBACK), 1_050_000);
  assert.equal(resolveContextWindow('gpt-5.4-mini', FALLBACK), 400_000);
  assert.equal(resolveContextWindow('grok-4', FALLBACK), 256_000);
  assert.equal(resolveContextWindow('gpt-5', FALLBACK), 200_000);
  assert.equal(resolveContextWindow('kimi-for-coding', FALLBACK), 1_048_576);
  assert.equal(resolveContextWindow('minimax-m3', FALLBACK), 512_000);
  // Unknown ids still fall back rather than throwing (fleet test contract).
  assert.equal(resolveContextWindow('some-model-we-never-heard-of', FALLBACK), FALLBACK);
});

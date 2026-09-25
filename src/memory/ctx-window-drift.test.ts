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

beforeEach(() => resetWeakCtxResolutions());

test('classifier distinguishes specific / catch-all / fallback', () => {
  assert.deepEqual(classifyContextWindow('grok-4.6', 0), { kind: 'specific', key: 'grok-4.6', window: 500_000 });
  // The regression this detector exists for:
  assert.deepEqual(classifyContextWindow('grok-4.7', 0), { kind: 'catch-all', key: 'grok-4', window: 256_000 });
  assert.deepEqual(classifyContextWindow('never-heard-of-it', 0), { kind: 'fallback', key: null, window: 0 });
});

test('exact match on a catch-all key is NOT weak — it is the best row available', () => {
  assert.deepEqual(classifyContextWindow('grok-4', 0), { kind: 'specific', key: 'grok-4', window: 256_000 });
  assert.deepEqual(classifyContextWindow('kimi', 0), { kind: 'specific', key: 'kimi', window: 262_144 });
});

test('provider-prefixed ids classify by their bare id', () => {
  assert.deepEqual(classifyContextWindow('x-ai/grok-4.7', 0), { kind: 'catch-all', key: 'grok-4', window: 256_000 });
  assert.deepEqual(classifyContextWindow('anthropic/claude-sonnet-5', 0), { kind: 'specific', key: 'claude-sonnet-5', window: 1_000_000 });
});

test('resolveContextWindow records catch-all and fallback, but not specific', () => {
  assert.equal(resolveContextWindow('grok-4.7', FALLBACK), 256_000);      // catch-all
  assert.equal(resolveContextWindow('totally-unknown', FALLBACK), FALLBACK); // fallback
  assert.equal(resolveContextWindow('claude-sonnet-5', FALLBACK), 1_000_000); // specific — not recorded
  assert.equal(resolveContextWindow(undefined, FALLBACK), FALLBACK);         // nothing to name — not recorded

  assert.equal(getWeakCtxResolutionCount(), 2);
  const ids = getWeakCtxResolutions().map(r => r.model).sort();
  assert.deepEqual(ids, ['grok-4.7', 'totally-unknown']);
  const grok = getWeakCtxResolutions().find(r => r.model === 'grok-4.7')!;
  assert.equal(grok.kind, 'catch-all');
  assert.equal(grok.key, 'grok-4');
  const unknown = getWeakCtxResolutions().find(r => r.model === 'totally-unknown')!;
  assert.equal(unknown.kind, 'fallback');
  assert.equal(unknown.key, null);
});

test('counter dedupes by bare id and counts repeats', () => {
  resolveContextWindow('grok-4.7', FALLBACK);
  resolveContextWindow('grok-4.7', FALLBACK);
  resolveContextWindow('x-ai/grok-4.7', FALLBACK); // provider prefix strips to the same id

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

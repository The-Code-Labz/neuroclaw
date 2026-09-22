/**
 * Guard: every model this box actually runs must resolve to a REAL context
 * window, never the generic `fallback`.
 *
 * Why this exists — resolveContextWindow() does longest-PREFIX matching over
 * MODEL_CTX_WINDOWS. A new model generation therefore does not "inherit" the
 * previous one: 'claude-sonnet-5' does not start with 'claude-sonnet-4', so it
 * silently fell through to the caller's fallback (200_000) instead of its real
 * 1M window. Nothing errored. The only symptom was the compactor firing at
 * 200k*0.70 = 140k — roughly 14% of capacity — so long sessions kept losing
 * conversation history to summarisation that was never needed.
 *
 * That hit 48 of 75 agents (claude-sonnet-5 x41, claude-opus-5 x7,
 * claude-fable-5 x1) plus grok-4.6 (x5, taking the grok-4 256k catch-all when
 * it carries 500k) and gpt-5.6-sol (x2, taking the gpt-5 200k catch-all when it
 * carries 1.05M).
 *
 * This is a silent-underspecification bug, so a test that merely asserts
 * "lookup returns a number" would pass in the broken state. Every assertion
 * below is therefore written against the FALLBACK: it fails when a model is
 * missing from the table, which is exactly the regression we care about.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveContextWindow } from './context-compactor';

/** Same value config.compaction.contextWindow defaults to (COMPACT_CONTEXT_WINDOW). */
const FALLBACK = 200_000;

/**
 * Model ids in live use, read from the agents table 2026-09-22, with the window
 * the provider publishes. Windows verified live against OpenRouter
 * /api/v1/models (context_length) on the same date.
 *
 * Gateway-lane ids (kimi/minimax) are covered by gateway-ctx-window.test.ts and
 * are intentionally not duplicated here.
 */
const FLEET: Array<{ model: string; expected: number; agents: number }> = [
  { model: 'claude-sonnet-5', expected: 1_000_000, agents: 41 },
  { model: 'claude-opus-5',   expected: 1_000_000, agents: 7  },
  { model: 'claude-fable-5',  expected: 1_000_000, agents: 1  },
  { model: 'grok-4.6',        expected:   500_000, agents: 5  },
  { model: 'grok-4.5',        expected:   500_000, agents: 3  },
  { model: 'gpt-5.6-sol',     expected: 1_050_000, agents: 2  },
  { model: 'gpt-5.4-mini',    expected:   400_000, agents: 2  },
];

test('every live-fleet model resolves off the fallback', () => {
  const missing: string[] = [];
  for (const { model, agents } of FLEET) {
    if (resolveContextWindow(model, FALLBACK) === FALLBACK) {
      missing.push(`${model} (${agents} agents)`);
    }
  }
  assert.deepEqual(
    missing, [],
    `these models are absent from MODEL_CTX_WINDOWS and silently take the ` +
    `${FALLBACK}-token fallback, compacting far earlier than necessary: ${missing.join(', ')}`,
  );
});

test('every live-fleet model resolves to its published window', () => {
  for (const { model, expected } of FLEET) {
    assert.equal(
      resolveContextWindow(model, FALLBACK), expected,
      `${model} should resolve to its published ${expected}-token window`,
    );
  }
});

test('the 5-generation does not inherit the 4-generation window', () => {
  // The specific regression: prefix matching makes generation bumps silent.
  // claude-sonnet-4 legitimately stays at 200k; claude-sonnet-5 must not.
  assert.equal(resolveContextWindow('claude-sonnet-4', FALLBACK), 200_000);
  assert.ok(
    resolveContextWindow('claude-sonnet-5', FALLBACK) > 200_000,
    'claude-sonnet-5 must not be capped at the 4-generation 200k window',
  );
});

test('longest-prefix still wins over the generic catch-alls', () => {
  // grok-4.6 must beat the 'grok-4' 256k catch-all, and gpt-5.6-* must beat
  // the 'gpt-5' 200k catch-all. If a future edit reorders or removes the
  // specific rows, these silently regress to the catch-all instead of erroring.
  assert.equal(resolveContextWindow('grok-4', FALLBACK), 256_000);
  assert.equal(resolveContextWindow('grok-4.6', FALLBACK), 500_000);
  assert.equal(resolveContextWindow('gpt-5', FALLBACK), 200_000);
  assert.equal(resolveContextWindow('gpt-5.6-sol', FALLBACK), 1_050_000);
});

test('unknown models still fall back rather than throwing', () => {
  // The fallback path is correct behaviour for genuinely unknown ids — this
  // test exists so a future "fail loudly on unknown" change is a deliberate
  // decision and not an accident.
  assert.equal(resolveContextWindow('some-model-we-never-heard-of', FALLBACK), FALLBACK);
  assert.equal(resolveContextWindow(undefined, FALLBACK), FALLBACK);
});

test('OpenRouter-style provider/ prefixes are stripped before lookup', () => {
  assert.equal(resolveContextWindow('anthropic/claude-sonnet-5', FALLBACK), 1_000_000);
  assert.equal(resolveContextWindow('x-ai/grok-4.6', FALLBACK), 500_000);
});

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
 * Model ids in live use, re-read from the agents table 2026-09-25, with the
 * window the provider publishes. Windows verified live against OpenRouter
 * /api/v1/models (context_length) on the same date.
 *
 * Gateway-lane ids (kimi/minimax) are covered by gateway-ctx-window.test.ts and
 * are intentionally not duplicated here.
 *
 * DRIFT WARNING — this list is a point-in-time snapshot and the fleet moves
 * faster than it. Between 09-22 and 09-25 the Hermes agents were re-pointed
 * grok-4.6 -> grok-4.7: the old row kept passing (grok-4.6 is still in the
 * table) while guarding a model with ZERO live agents, and the five agents that
 * actually moved were unguarded. Re-read the agents table when touching this.
 */
const FLEET: Array<{ model: string; expected: number; agents: number }> = [
  { model: 'claude-sonnet-5',     expected: 1_000_000, agents: 41 },
  { model: 'claude-opus-5',       expected: 1_000_000, agents: 7  },
  { model: 'claude-fable-5',      expected: 1_000_000, agents: 1  },
  { model: 'grok-4.7',            expected:   500_000, agents: 5  },
  { model: 'grok-4.5',            expected:   500_000, agents: 3  },
  { model: 'gpt-5.6-sol',         expected: 1_050_000, agents: 2  },
  { model: 'gpt-5.4-mini',        expected:   400_000, agents: 2  },
  { model: 'bumblebee/gemma-3-4b', expected:  131_072, agents: 1  },
];

/**
 * Live models whose id is a strict extension of a generic catch-all key. These
 * are the ones a "did it avoid the fallback?" assertion CANNOT protect: the
 * catch-all returns a real number, so the lookup looks healthy while silently
 * under-declaring the window. grok-4.7 shipped in exactly this state.
 */
const CATCH_ALL_SHADOWED: Array<{ model: string; catchAll: string }> = [
  { model: 'grok-4.7',    catchAll: 'grok-4' },
  { model: 'grok-4.5',    catchAll: 'grok-4' },
  { model: 'gpt-5.6-sol', catchAll: 'gpt-5'  },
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
  // grok-4.7 must beat the 'grok-4' 256k catch-all, and gpt-5.6-* must beat
  // the 'gpt-5' 200k catch-all. If a future edit reorders or removes the
  // specific rows, these silently regress to the catch-all instead of erroring.
  assert.equal(resolveContextWindow('grok-4', FALLBACK), 256_000);
  assert.equal(resolveContextWindow('grok-4.7', FALLBACK), 500_000);
  assert.equal(resolveContextWindow('gpt-5', FALLBACK), 200_000);
  assert.equal(resolveContextWindow('gpt-5.6-sol', FALLBACK), 1_050_000);
});

test('no live model silently inherits a generic catch-all window', () => {
  // The blind spot in "every live-fleet model resolves off the fallback": a
  // catch-all match is NOT the fallback, so that assertion passes while the
  // window is wrong. grok-4.7 resolved to the grok-4 256k catch-all for three
  // days — compacting at 179k on a model that carries 500k — and every existing
  // test stayed green. Asserting inequality against the catch-all is what makes
  // that state fail.
  const shadowed: string[] = [];
  for (const { model, catchAll } of CATCH_ALL_SHADOWED) {
    const own      = resolveContextWindow(model, FALLBACK);
    const generic  = resolveContextWindow(catchAll, FALLBACK);
    if (own === generic) shadowed.push(`${model} took the '${catchAll}' catch-all (${generic})`);
  }
  assert.deepEqual(
    shadowed, [],
    `these live models have no row of their own and silently inherit a generic ` +
    `catch-all window: ${shadowed.join(', ')}`,
  );
});

test('the gemma key is narrow enough not to overshoot older generations', () => {
  // gemma-3-* carry 131,072 but gemma-1/gemma-2 carry 8,192. A bare 'gemma' key
  // would hand the older generations a 131k window — an OVERSHOOT, the exact
  // failure mode the gemma row exists to remove. Keep the key generation-scoped.
  assert.equal(resolveContextWindow('bumblebee/gemma-3-4b', FALLBACK), 131_072);
  assert.equal(resolveContextWindow('gemma-3-27b-it', FALLBACK), 131_072);
  assert.notEqual(
    resolveContextWindow('gemma-2-9b', FALLBACK), 131_072,
    'gemma-2 must not inherit the gemma-3 window — it publishes 8,192',
  );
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

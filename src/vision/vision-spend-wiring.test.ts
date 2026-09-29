// Vision metering + usage plausibility guard. Run with:
//   npx tsx --test src/vision/vision-spend-wiring.test.ts
//
// WHY THIS EXISTS — two distinct defects, same root cause (metering treated as
// optional decoration rather than a contract):
//
//   1. vision-service.ts never called logSpend. The Gemini-3.5-Flash line on the
//      OpenRouter invoice ($6.29 in the 30d window) had ZERO corresponding rows
//      in model_spend — the most recent row for that model was three months old.
//      Identical shape to the background-lane blind spot: ~20 interactive paths
//      instrumented, the expensive one missed.
//
//   2. openai-agents-backbone.ts trusted the SDK run-state usage verbatim. One
//      litellm turn logged 62,738,640 input tokens against a 49,152-context
//      model. Proof of mechanism: logged output 1,854,908 vs sum(1..1925) =
//      1,853,775 (0.06% apart) — a cumulative per-chunk counter being summed.
//
// Source-level assertions dominate on purpose. Both defects were invisible to
// behavioural testing: the vision path worked perfectly and simply logged
// nothing, and the inflated row inserted successfully. Only the absence of a
// call, and the absence of a check, distinguish broken from correct here.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { classifyContextWindow } from '../memory/context-compactor';

const VISION   = readFileSync(join(__dirname, 'vision-service.ts'), 'utf8');
const BACKBONE = readFileSync(join(__dirname, '../agent/openai-agents-backbone.ts'), 'utf8');

/** describeImage's body — the only paid call site in the service. */
function describeImageBody(): string {
  const start = VISION.indexOf('export async function describeImage(');
  assert.ok(start > 0, 'describeImage not found — this test is pinned to the wrong symbol');
  const after = VISION.slice(start);
  const end   = after.indexOf('\n}\n');
  return after.slice(0, end > 0 ? end : after.length);
}

describe('vision metering (source invariants)', () => {
  it('describeImage writes a model_spend row', () => {
    assert.ok(
      describeImageBody().includes('logSpend('),
      'the vision preprocessor makes a billed LLM call with no ledger row — ' +
      'this is the exact defect this test exists to prevent regressing',
    );
  });

  it('metering sits AFTER the triage-fallback retry, so a reroute cannot bypass it', () => {
    const body = describeImageBody();
    // The fallback reassigns provider/model then re-calls. If logSpend were
    // placed inside the primary try, a rerouted call would bill the local VLM's
    // identity — or miss entirely when the primary threw.
    const fallbackAt = body.indexOf('resp     = await call(provider, model)');
    const spendAt    = body.indexOf('logSpend(');
    assert.ok(fallbackAt > 0, 'triage fallback re-call not found — has the retry shape changed?');
    assert.ok(spendAt > fallbackAt,
      'logSpend runs before the triage fallback re-call, so a rerouted image is billed ' +
      'against the wrong model (or not at all)');
  });

  it('logs the provider/model actually used, not the configured default', () => {
    const body = describeImageBody();
    const spend = body.slice(body.indexOf('logSpend('));
    // Both are `let` and reassigned by triage — the cost join is on
    // (provider, model_id), so a stale value silently zeroes est_cost_usd.
    assert.ok(/provider,/.test(spend),        'provider must be the reassignable local, not config.vision.provider');
    assert.ok(/model_id:\s*model\b/.test(spend), 'model_id must be the reassignable local `model`');
  });

  it('metering cannot break the vision path', () => {
    const body  = describeImageBody();
    const spend = body.slice(body.indexOf('// ── Metering'));
    const upTo  = spend.slice(0, spend.indexOf('logHive('));
    assert.ok(/try\s*\{/.test(upTo) && /catch/.test(upTo),
      'metering is not wrapped in try/catch — a ledger failure would break image description, ' +
      'which the rest of this file is careful never to do');
  });

  it('does not set agent_id (would charge vision against an agent budget cap)', () => {
    const body  = describeImageBody();
    const spend = body.slice(body.indexOf('logSpend('));
    const call  = spend.slice(0, spend.indexOf('});') + 3);
    assert.ok(!/agent_id/.test(call),
      'agent_id feeds spendForAgentWindow (the per-agent hard-stop). Setting it here turns ' +
      'instrumentation into a behaviour change that can pause agents.');
  });

  it('is attributable via the caller column', () => {
    const spend = describeImageBody().slice(describeImageBody().indexOf('logSpend('));
    assert.ok(/caller:\s*'vision:describe'/.test(spend),
      "vision rows must carry caller:'vision:describe' or they are indistinguishable from " +
      'interactive agent spend in spendByCaller()');
  });
});

describe('usage plausibility guard (source invariants)', () => {
  it('backbone validates SDK usage before returning it', () => {
    assert.ok(/classifyContextWindow\(opts\.model/.test(BACKBONE),
      'no plausibility ceiling derived from the model context window');
  });

  it('discards rather than clamps — a clamped token count is a fabricated measurement', () => {
    const guard = BACKBONE.slice(BACKBONE.indexOf('// ── Plausibility guard'));
    const block = guard.slice(0, guard.indexOf('await bridgeBackendEvent'));
    assert.ok(/usage\s*=\s*undefined/.test(block),
      'guard must set usage=undefined so the caller falls back to estimateTokens() on real text; ' +
      'clamping to the ceiling would invent a number that looks measured');
    assert.ok(!/Math\.min\(/.test(block), 'guard clamps instead of discarding');
  });

  it('logs loudly so the underlying SDK/provider defect stays visible', () => {
    const guard = BACKBONE.slice(BACKBONE.indexOf('// ── Plausibility guard'));
    const block = guard.slice(0, guard.indexOf('await bridgeBackendEvent'));
    assert.ok(/logger\.error\(/.test(block),
      'a silently-dropped usage payload turns a metering bug into a reporting mystery');
    assert.ok(/inputTokens:\s*rawUsage\.inputTokens/.test(block),
      'the raw (rejected) values must be logged — they are the only evidence of the defect');
  });

  it('uses classifyContextWindow, not resolveContextWindow', () => {
    // Call sites only — the import comment legitimately names the rejected function.
    assert.ok(!/resolveContextWindow\(/.test(BACKBONE),
      'resolveContextWindow records weak resolutions into the ctx-window drift detector; ' +
      'a metering check must not skew that signal');
  });
});

describe('usage plausibility guard (ceiling arithmetic vs the real ledger)', () => {
  // Mirrors the inline guard. Kept in step by the source assertions above.
  const ceilingFor = (model: string, steps = 200) =>
    classifyContextWindow(model, 200_000).window * steps;

  // TWO REGIMES, both real. _catalogWindows is populated by
  // hydrateContextWindows() after a catalog refresh, and is deliberately EMPTY
  // under test (see context-compactor's injection rationale). So the SAME model
  // resolves 49,152 in a warm process and 128,000 from the static 'qwen'
  // catch-all in a cold one. The guard has to hold in both — a bug that only
  // surfaces before the first catalog refresh is still a bug.
  const HYDRATED_CEILING = 49_152 * 200;   // 9,830,400  — warm process
  const COLD_CEILING     = ceilingFor('bumblebee/qwen-abliterated');  // 25,600,000

  it('rejects the observed 62.7M anomaly in BOTH the cold and hydrated regime', () => {
    // Live row, bumblebee/qwen-abliterated, 2026-09-28 18:47:42.
    assert.ok(62_738_640 > COLD_CEILING,     'anomaly slips through before catalog hydration');
    assert.ok(62_738_640 > HYDRATED_CEILING, 'anomaly slips through in a warm process');
  });

  it('accepts every legitimate row ever observed on that model', () => {
    // Next-highest input on the same model across its whole history: 43,310.
    // 227x under the tighter (hydrated) ceiling — not a close call.
    assert.ok(43_310 < HYDRATED_CEILING,
      'guard would reject real traffic on the model it was tuned against');
  });

  it('accepts the largest legitimate row in the ledger (6.15M, hermes/grok-4.5)', () => {
    assert.ok(6_154_234 < ceilingFor('grok-4.5'),
      'the biggest genuine multi-step run in 74 days of ledger would be discarded — ' +
      'a false positive here silently degrades real usage reporting to estimates');
  });

  it('KNOWN GAP: the ceiling is loose on large-context models', () => {
    // grok-4.5 declares 500k, so its ceiling is 100M. A smaller instance of the
    // same per-chunk accumulation defect on that model would pass unnoticed.
    // Pinned deliberately rather than hidden: the ceiling is a physical bound
    // (steps x window), and tightening it below what the provider could legally
    // send would mean rejecting possible traffic — a false positive silently
    // degrades real reporting to estimates, which is worse than a missed
    // anomaly on a free local model. If paid large-context spend ever needs
    // covering, the right lever is the SDK's per-request detail count as the
    // step multiplier, NOT a smaller arbitrary ceiling.
    assert.ok(ceilingFor('grok-4.5') > 60_000_000,
      'if this now catches a 62.7M-scale anomaly on a 500k model, the gap has closed — ' +
      'update this test rather than deleting it');
  });

  it('an unknown model still gets a finite ceiling (no unbounded pass-through)', () => {
    const c = ceilingFor('some-model-nobody-has-catalogued');
    assert.ok(Number.isFinite(c) && c > 0, 'unknown models must not disable the guard');
    assert.ok(62_738_640 > c, 'the anomaly must be caught even with only the fallback window');
  });

  it('the quadratic signature is what the guard is catching (mechanism check)', () => {
    // If a cumulative counter is summed over n chunks, the total is sum(1..n).
    const n = 1925;                       // completion_tokens implied by the row
    const quadratic = (n * (n + 1)) / 2;  // 1,853,775
    const observed  = 1_854_908;
    assert.ok(Math.abs(observed - quadratic) / quadratic < 0.001,
      'the 0.06% match is the evidence that this is per-chunk accumulation and not a ' +
      'genuinely enormous reply — if this drifts, re-diagnose before trusting the guard');
  });
});

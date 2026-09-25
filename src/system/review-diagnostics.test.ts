/**
 * Guards for the review fail-open DIAGNOSTIC SPLIT.
 *
 * Context: tier-1 review spent weeks silently fail-opening (rubber-stamping)
 * because reasoning preambles made every response unparseable. The central
 * <think> strip fixed the cause, but the first production fail-open afterwards
 * was UNDIAGNOSABLE — `assertGradable` threw one identical string whether the
 * response failed to parse (a residual gap in OUR pipeline) or parsed fine and
 * merely omitted the verdict field (ordinary model non-compliance). Those are
 * opposite problems with opposite fixes.
 *
 * These tests protect three things that all fail SILENTLY in production:
 *
 *  1. The causes stay distinguishable. If they re-collapse, a soak week yields a
 *     count with no attached reason — you learn how OFTEN the safety gate
 *     degraded but never WHY, which is the exact position that hid the original
 *     outage.
 *  2. `UngradableError` survives `instanceof` across the module boundary.
 *     failOpen() extracts the diagnosis via `err instanceof UngradableError`. If
 *     the class is ever duplicated across module instances that check returns
 *     false, every row silently loses its diagnosis while still being counted —
 *     the counter keeps working, so nothing looks broken.
 *  3. The `review.fail_open.<tier>` metric KEY is unchanged. It is the removal
 *     gate for the decomposer's compensating fallbacks; renaming it would make
 *     the gate read zero forever and green-light deleting a safety net on no
 *     evidence.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Scratch DB — must be set before the module graph pulls in db.ts.
process.env.DB_PATH = path.join(os.tmpdir(), `review-diag-test-${process.pid}.db`);

const SRC = fs.readFileSync(path.join(__dirname, 'review-service.ts'), 'utf8');

// Imported lazily inside tests so DB_PATH above is already in effect.
async function mod() {
  return import('./review-service');
}

/** Run gradable() and return the structured diagnosis, or null if it graded. */
async function diagOf(raw: string, tier: 'tier1' | 'tier2' = 'tier1') {
  const { gradable, UngradableError } = await mod();
  try {
    gradable(raw, tier);
    return null;
  } catch (e) {
    assert.ok(e instanceof UngradableError, `expected UngradableError, got ${String(e)}`);
    return (e as InstanceType<typeof UngradableError>).diag;
  }
}

// ── 1. causes stay distinguishable ──────────────────────────────────────────

test('unparseable and missing_field are DISTINGUISHABLE (the whole point)', async () => {
  // Pre-split, BOTH of these produced the identical string:
  //   'tier1: ungradable response (no boolean "passed" field)'
  const unparseable = await diagOf('<think>\nreasoning\n</think>\n{"passed":true}');
  const missing     = await diagOf('{"severity":"low","summary":"ok"}');

  assert.equal(unparseable?.cause, 'unparseable');
  assert.equal(missing?.cause, 'missing_field');
  assert.notEqual(unparseable?.cause, missing?.cause);
});

test('reasoningLeak flags a RESIDUAL STRIP GAP, and only that', async () => {
  // Reasoning markers reaching a reviewer payload mean the central strip leaked
  // — a bug in our pipeline. Prose that merely fails to be JSON is the model's
  // problem. Conflating them sends the fix to the wrong layer.
  const leaked = await diagOf('<think>\nThe diff adds a constant.\n</think>\n{"passed":true}');
  const prose  = await diagOf('Here is my review: the code looks fine.');

  assert.equal(leaked?.reasoningLeak, true);
  assert.equal(prose?.reasoningLeak, false);
});

test('empty content is its own cause, not "unparseable"', async () => {
  // Empty means the model produced NOTHING gradable (e.g. reasoning consumed the
  // whole token budget — the measured failure mode at low max_tokens). That is a
  // budget problem, not a formatting problem.
  assert.equal((await diagOf(''))?.cause, 'empty');
  assert.equal((await diagOf('   \n  '))?.cause, 'empty');
});

test('a JSON ARRAY is not_object, not missing_field', async () => {
  // Regression guard: `typeof [] === 'object'`, so the previous check accepted an
  // array as a verdict, which then failed the `passed` test and was reported as
  // the model omitting a field rather than returning the wrong shape entirely.
  assert.equal((await diagOf('[{"passed":true}]'))?.cause, 'not_object');
  assert.equal((await diagOf('"a string"'))?.cause, 'not_object');
});

test('valid verdicts still grade (fenced and bare)', async () => {
  const { gradable } = await mod();
  assert.equal(gradable('{"passed":true,"severity":"low"}', 'tier1').passed, true);
  assert.equal(gradable('```json\n{"passed":false}\n```', 'tier1').passed, false);
});

// ── 2. the instanceof boundary failOpen() depends on ────────────────────────

test('UngradableError survives instanceof across the module boundary', async () => {
  // failOpen() does `err instanceof UngradableError ? err.diag : undefined`.
  // If that ever returns false the diagnosis is dropped SILENTLY — the counter
  // still increments, so the gate looks healthy while the rows go blank again.
  const { gradable, UngradableError } = await mod();
  let caught: unknown;
  try { gradable('<think>x', 'tier2'); } catch (e) { caught = e; }

  assert.ok(caught instanceof UngradableError, 'instanceof failed — diagnosis would be dropped');
  assert.ok(caught instanceof Error, 'must remain a real Error for the catch sites');
  const diag = (caught as InstanceType<typeof UngradableError>).diag;
  assert.equal(diag.tier, 'tier2');
  assert.equal(typeof diag.cause, 'string');
  assert.equal(typeof diag.reasoningLeak, 'boolean');
  assert.equal(typeof diag.snippet, 'string');
});

test('snippet is bounded — a reviewer quoting the diff cannot spill it', async () => {
  const diag = await diagOf('x'.repeat(10_000));
  assert.ok((diag?.snippet.length ?? 0) <= 201, `snippet was ${diag?.snippet.length} chars`);
});

// ── 3. structural invariants (silent-failure guards) ────────────────────────

test('C3 GATE: the review.fail_open.<tier> metric key is unchanged', () => {
  // This key is the removal gate for the decomposer's compensating fallbacks.
  // Renaming it makes the gate read zero forever and green-lights deleting a
  // safety net on no evidence whatsoever.
  assert.match(SRC, /'review\.fail_open\.disabled'\s*:\s*`review\.fail_open\.\$\{reviewer\}`/);
});

test('failOpen threads the real error into the persistent row', () => {
  // The catch sites previously passed a CONSTANT ('tier1 error'), so err.message
  // reached logger.warn and nothing durable. A soak week then produced a count
  // with no cause attached.
  assert.match(SRC, /const diag = err instanceof UngradableError/);
  assert.match(SRC, /error:\s*\(err as Error\)\?\.message/);
  // Every non-disabled failOpen call site must forward its error.
  const callSites = SRC.match(/return failOpen\((?!'tier1', 'review disabled')[^\n]*\)/g) ?? [];
  assert.ok(callSites.length >= 4, `expected ≥4 error call sites, found ${callSites.length}`);
  for (const site of callSites) {
    assert.match(site, /,\s*err\)/, `failOpen call site drops its error: ${site}`);
  }
});

test('a reasoning leak gets its own queryable counter', () => {
  // "Is the central strip still leaking?" must be ONE query, not a week of
  // eyeballing snippets.
  assert.match(SRC, /if \(diag\?\.reasoningLeak\)/);
  assert.match(SRC, /review\.reasoning_leak\.\$\{reviewer\}/);
});

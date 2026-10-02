/**
 * Dual-provenance merge tests for searchStore()'s two-pass recall.
 *
 * WHY THIS FILE EXISTS
 * The lexical loop opened with `if (merged.has(r.id)) continue;` —
 * first-writer-wins. The vector pass always writes first, so any memory found
 * by BOTH passes was pinned to its vector blend and its (often higher) lexical
 * blend was discarded.
 *
 * That was INERT for as long as the vector pass was dead: the query path
 * inherited the write-side embedding floor (MEMORY_EMBEDDING_MIN_CHARS=30), so
 * `merged` was empty by the time this loop ran and the branch never fired.
 * Fixing the vector pass (6ace468a) ACTIVATED it, and it demoted precisely the
 * hits with the most evidence behind them. Live, 27 ground-truth probes:
 *   recall@1  first-writer-wins, vector pass dead   0.407
 *   recall@1  first-writer-wins, vector pass live   0.259   <- regression
 *   recall@1  max-blend                             0.556
 *
 * WHY THESE ARE SOURCE-LEVEL ASSERTIONS
 * Same reason memory-lexical-rank.test.ts pins the 0.6/0.4 blend shape at
 * source: the defect is WHICH BRANCH RUNS, not what any function returns.
 * Either way retrieval hands back a plausible, well-ordered, non-empty list —
 * there is no observable failure to assert on, which is exactly how this
 * survived with every test green. searchStore is module-private and reaches a
 * live store through getMemoryStore(); mock.module is unavailable on this
 * Node, so a behavioural test here would assert against a reimplementation of
 * the merge rather than the merge itself.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync('src/memory/memory-retriever.ts', 'utf8');
// Strip comments: prose describing the rule must never satisfy a guard.
const CODE = SRC.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

const lexicalLoop = (): string => {
  const start = CODE.indexOf('for (const r of lexical)');
  assert.ok(start > 0, 'lexical merge loop not found — this file needs rewriting, not deleting');
  const end = CODE.indexOf('return Array.from(merged.values())', start);
  assert.ok(end > start, 'end of lexical loop not found');
  return CODE.slice(start, end);
};

test('lexical pass does NOT skip memories already found by the vector pass', () => {
  // The exact regression. `continue` on mere presence throws away the lexical
  // blend of every dual-provenance hit.
  assert.ok(
    !/if\s*\(\s*merged\.has\([^)]*\)\s*\)\s*continue/.test(lexicalLoop()),
    'first-writer-wins is back: a memory found by BOTH passes is pinned to its ' +
    'vector blend and its lexical blend is discarded (measured recall@1 0.259 vs 0.556)',
  );
});

test('a dual-provenance hit keeps the STRONGER of the two blends', () => {
  const loop = lexicalLoop();
  assert.match(
    loop,
    /scored\s*>\s*existing\.score/,
    'the max-blend comparison is gone — dual-provenance hits are no longer ' +
    'promoted to their stronger blend',
  );
  // Direction matters. `<` would pin every dual-provenance hit to its WEAKER
  // blend, which is worse than the original bug and equally invisible.
  assert.ok(
    !/scored\s*<\s*existing\.score/.test(loop),
    'comparison is inverted: dual-provenance hits would be demoted to the weaker blend',
  );
});

test('the lexical score is computed BEFORE the dual-provenance check', () => {
  // Ordering is load-bearing: `scored` cannot be compared against the existing
  // hit if the early-exit still sits above its assignment.
  const loop = lexicalLoop();
  const scoredAt   = loop.indexOf('const scored');
  const existingAt = loop.indexOf('const existing');
  assert.ok(scoredAt >= 0 && existingAt >= 0, 'expected both `scored` and `existing` bindings in the loop');
  assert.ok(
    scoredAt < existingAt,
    'the dual-provenance check runs before the lexical blend is computed — ' +
    'nothing is available to compare, so the stronger score cannot win',
  );
});

test('the surviving hit is the existing one with a raised score, not a rebuild', () => {
  // Only the SCORE is wrong for a dual-provenance hit. The vector row carries
  // `similarity`; the lexical row does not. Rebuilding via rowToHit(r, ...)
  // would silently drop vector provenance — a second, quieter regression.
  assert.match(
    lexicalLoop(),
    /merged\.set\(\s*r\.id\s*,\s*\{\s*\.\.\.existing\s*,\s*score:/,
    'dual-provenance hit is no longer spread from the existing hit — vector ' +
    'provenance (similarity) may be being discarded',
  );
});

test('both passes still blend on the same scale (max is only valid if they do)', () => {
  // max() across the two passes is meaningful ONLY because both are
  // 0.6*relevance + 0.4*baseline over the same baseline. If either side's
  // weights are "tuned" in isolation, max() starts comparing incommensurable
  // numbers and silently prefers whichever pass got the larger coefficient.
  assert.ok(
    /0\.6\s*\*\s*row\.similarity\s*\+\s*0\.4\s*\*\s*baseline/.test(CODE),
    'vector blend shape changed — max() across passes is no longer scale-safe',
  );
  assert.ok(
    /0\.6\s*\*\s*lexicalRelevanceFor\([^)]*\)\s*\+\s*0\.4\s*\*\s*base/.test(CODE),
    'lexical blend shape changed — max() across passes is no longer scale-safe',
  );
});

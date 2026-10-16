/* D7 — retrieval diversity (MMR).
 *
 * WHY SOURCE GUARDS SIT ALONGSIDE BEHAVIOURAL TESTS HERE
 * -----------------------------------------------------
 * The failure mode this feature prevents is INVISIBLE: a crowded result set is
 * well-formed, correctly ordered, non-empty, and plausible — it just wastes the
 * agent's context on one fact repeated. There is no exception, no empty result,
 * no error code to assert on. So a behavioural test alone cannot tell "MMR ran"
 * from "MMR was silently bypassed"; the wiring itself has to be pinned.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  mmrSelect, jaccard, diversityTokens, distinctFactCount,
  SAME_FACT_JACCARD, DEFAULT_MMR_LAMBDA,
} from './memory-diversity';

const RETRIEVER = readFileSync(join(__dirname, 'memory-retriever.ts'), 'utf8');
const CONFIG    = readFileSync(join(__dirname, '..', 'config.ts'), 'utf8');

/** Four restatements of one fact + four genuinely distinct facts. Scores are
 *  deliberately near-identical and the restatements rank HIGHEST — that is the
 *  real shape: restatements of a relevant fact all score alike, so a plain slice
 *  returns the clones and drops everything else. */
function crowdedPool() {
  return [
    { id: 'a1', score: 0.90, title: 'OpenRouter BYOK pricing explained',        summary: 'openrouter byok pricing credits explained billing' },
    { id: 'a2', score: 0.89, title: 'OpenRouter BYOK pricing explained again',  summary: 'openrouter byok pricing credits explained billing' },
    { id: 'a3', score: 0.88, title: 'Explained: OpenRouter BYOK pricing',       summary: 'openrouter byok pricing credits explained billing' },
    { id: 'a4', score: 0.87, title: 'OpenRouter BYOK credits pricing explained',summary: 'openrouter byok pricing credits explained billing' },
    { id: 'b1', score: 0.86, title: 'Bumblebee carries a GTX 1060 6GB',         summary: 'bumblebee gpu hardware pascal sixteen gigabytes ddr4' },
    { id: 'c1', score: 0.85, title: 'Dream cycle prune matched zero rows',      summary: 'dream nightly prune predicate importance salience floor' },
    { id: 'd1', score: 0.84, title: 'Audio cache hit rate was zero percent',    summary: 'audio cache discord tts keying text hash never repeats' },
    { id: 'e1', score: 0.83, title: 'MiniMax routing holds with no fallbacks',  summary: 'minimax provider extractor lane fallback openrouter zero' },
  ];
}

test('crowded pool: plain slice returns clones, MMR returns distinct facts', () => {
  const pool = crowdedPool();
  const plain = pool.slice(0, 4);
  const mmr   = mmrSelect(pool, 4, DEFAULT_MMR_LAMBDA);
  assert.equal(distinctFactCount(plain), 1, 'fixture invalid: top-4 should be ONE fact restated');
  assert.ok(distinctFactCount(mmr) >= 3, `MMR should surface >=3 distinct facts, got ${distinctFactCount(mmr)}`);
});

test('rank 1 is always preserved — diversity never costs the best answer', () => {
  const pool = crowdedPool();
  for (const lambda of [0.5, 0.7, 0.9, 1]) {
    for (const limit of [1, 3, 5, 8]) {
      const out = mmrSelect(pool, limit, lambda);
      assert.equal(out[0].id, 'a1', `rank1 lost at lambda=${lambda} limit=${limit}`);
    }
  }
});

test('lambda >= 1 is provably identical to the pre-D7 plain slice', () => {
  const pool = crowdedPool();
  for (const limit of [1, 4, 8, 50]) {
    assert.deepEqual(
      mmrSelect(pool, limit, 1).map(x => x.id),
      pool.slice(0, limit).map(x => x.id),
      `lambda=1 diverged from plain slice at limit=${limit}`,
    );
  }
});

test('never invents, duplicates, or drops below available supply', () => {
  const pool = crowdedPool();
  const out = mmrSelect(pool, 100, DEFAULT_MMR_LAMBDA);
  assert.equal(out.length, pool.length, 'must return everything when limit exceeds supply');
  assert.equal(new Set(out.map(o => o.id)).size, pool.length, 'emitted a duplicate');
  for (const o of out) assert.ok(pool.some(p => p.id === o.id), 'emitted an item not in the pool');
});

test('input is not mutated (caller still owns its array and its order)', () => {
  const pool = crowdedPool();
  const before = pool.map(p => p.id);
  mmrSelect(pool, 4, DEFAULT_MMR_LAMBDA);
  assert.deepEqual(pool.map(p => p.id), before, 'mmrSelect mutated the caller array');
});

test('degenerate inputs do not throw and do not over-return', () => {
  assert.deepEqual(mmrSelect([], 5, 0.9), []);
  assert.deepEqual(mmrSelect(crowdedPool(), 0, 0.9), []);
  assert.deepEqual(mmrSelect(crowdedPool(), -3, 0.9), []);
  const one = [{ id: 'x', score: 1, title: 'only', summary: '' }];
  assert.equal(mmrSelect(one, 5, 0.9).length, 1);
});

test('empty-token memories count as MAXIMALLY similar, so they cannot flood', () => {
  // Two memories with no usable tokens carry no distinguishing information.
  // Scoring them as diverse (0) would let a run of them fill the result — the
  // exact crowd-out this module exists to stop. They must score 1.
  assert.equal(jaccard(new Set(), new Set()), 1);
  assert.equal(jaccard(new Set(['a']), new Set()), 0);
  //
  // Scores are deliberately within the lambda=0.9 penalty ceiling of each other
  // (see LAMBDA CEILING in memory-diversity.ts): the maximum diversity penalty is
  // (1 - lambda) = 0.1, so MMR can only reorder candidates whose relevance is
  // within 0.1. A wider gap means relevance wins outright — by design. Using a
  // wide gap here would make the test pass for the wrong reason.
  const blanks = [
    { id: 'z1', score: 0.90, title: '', summary: '' },
    { id: 'z2', score: 0.89, title: '', summary: '' },
    { id: 'z3', score: 0.88, title: '', summary: '' },
    { id: 'r1', score: 0.85, title: 'Bumblebee carries a GTX 1060', summary: 'gpu pascal hardware' },
  ];
  const out = mmrSelect(blanks, 2, 0.9);
  assert.equal(out[0].id, 'z1', 'rank1 still pinned');
  // z2 scores HIGHER than r1 on raw relevance (0.89 > 0.85). It loses only
  // because jaccard(empty, empty) === 1 charges it the full penalty. If that
  // rule regressed to 0, z2 would be scored "diverse" and win this slot.
  assert.equal(out[1].id, 'r1', 'a second blank should lose to a real, distinguishable memory');
});

test('tokenisation keeps identifiers intact (they are the discriminating signal)', () => {
  const t = diversityTokens('gpt-oss-20b reasoning_effort', 'BG_MODEL v1.5');
  for (const want of ['gpt-oss-20b', 'reasoning_effort', 'bg_model', 'v1.5']) {
    assert.ok(t.has(want), `lost identifier token: ${want}`);
  }
});

test('distinctFactCount clusters restatements and separates real facts', () => {
  assert.equal(distinctFactCount([]), 0);
  assert.equal(distinctFactCount(crowdedPool().slice(0, 4)), 1);
  assert.equal(distinctFactCount(crowdedPool().slice(4)), 4);
});

// ── Source guards: prove the wiring, which behaviour cannot see ──────────────

test('WIRED: searchStore over-fetches a pool, or MMR is a guaranteed no-op', () => {
  // MMR can only reorder what it is handed. If both passes still fetch `limit`,
  // the pool equals the output and selection changes nothing — the feature would
  // be present, correct, and completely inert.
  assert.match(RETRIEVER, /const\s+poolSize\s*=/, 'poolSize not computed in searchStore');
  // [\s\S]{0,80}? not [^)]* — the argument itself contains a ')' (Array.from(...)),
  // which a negated-paren class cannot cross. That bug made this guard silently
  // unable to see a correctly-wired call.
  assert.match(RETRIEVER, /matchByVector\([\s\S]{0,80}?poolSize\)/, 'vector pass still fetches `limit`, not poolSize');
  assert.match(RETRIEVER, /searchMemoryIndex\(query,\s*poolSize\)/, 'lexical pass still fetches `limit`, not poolSize');
  assert.ok(!/mmrPoolFactor[^\n]*\b0\b/.test(CONFIG), 'pool factor must never clamp to 0');
});

test('WIRED: the fused list is passed through mmrSelect, not plain-sliced', () => {
  const tail = RETRIEVER.slice(RETRIEVER.indexOf('const ranked = Array.from(merged.values())'));
  assert.ok(tail.length > 0, 'fusion tail not found — searchStore shape changed');
  assert.match(tail, /return\s+mmrSelect\(ranked,\s*limit,/, 'searchStore does not return mmrSelect(...)');
  // The pre-D7 line must be gone, not merely shadowed.
  assert.ok(
    !/sort\(\(a, b\) => b\.score - a\.score\)\.slice\(0, limit\)/.test(RETRIEVER),
    'the old sort().slice(0, limit) is still present — MMR may be bypassed',
  );
});

test('WIRED: MMR is reachable — not gated behind a constant-false condition', () => {
  // A source guard can see that a call EXISTS but not that it RUNS. An earlier
  // mutation (`if (false)`) left every shape assertion green while the pass was
  // dead, so pin that the call is unconditional.
  const tail = RETRIEVER.slice(RETRIEVER.indexOf('const ranked = Array.from(merged.values())'));
  const callLine = tail.split('\n').find(l => l.includes('mmrSelect(ranked')) ?? '';
  assert.ok(!/\bif\s*\(/.test(callLine), 'mmrSelect call became conditional');
  assert.ok(!/\bfalse\b/.test(callLine), 'mmrSelect call gated on a false literal');
});

test('CALIBRATION: lambda default and cluster threshold match what was measured', () => {
  // These two numbers are load-bearing and were measured, not chosen. Changing
  // one silently re-tunes production ranking, so pin them with their provenance.
  assert.equal(DEFAULT_MMR_LAMBDA, 0.9, 'lambda default changed — re-run the sweep before editing');
  assert.equal(SAME_FACT_JACCARD, 0.65, 'same-fact threshold changed — re-run the pair audit');
  assert.match(CONFIG, /MEMORY_MMR_LAMBDA\s*\?\?\s*'0\.9'/, 'config default drifted from the measured lambda');
});

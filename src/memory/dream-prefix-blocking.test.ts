/**
 * Tests for the dedupe BLOCKING KEY defect — duplicates whose titles drifted
 * were structurally unreachable.
 *
 * Before this: pass 1 blocked on exact normalised title (so drifted titles
 * landed in singleton blocks and were never compared) and pass 2 all-paired
 * only the newest `pairWindow` rows of each type (so duplicates written weeks
 * apart were never co-resident). Measured on the live corpus 2026-10-06
 * (81,689 rows) against brute-forced ground truth, of the pairs at/above the
 * 0.65 merge threshold within a sample:
 *
 *   procedural  46 of 47  unreachable by passes 1+2   (98%)
 *   insight     35 of 54  unreachable                 (65%)
 *   semantic   264 of 620 unreachable                 (43%)
 *   episodic   325 of 701 unreachable                 (46%)
 *
 * The observed consequence was an agent asking memory how to operate a skill
 * and getting 13 of 15 slots filled by duplicates of 3 facts.
 *
 * The replacement claims COMPLETENESS, not sampled recall: a lossless
 * rare-token prefix filter. That claim is the entire reason the pass is
 * trustworthy, and it is not observable in production — a blocker that drops
 * true pairs produces no error, no log and no failing counter, just duplicates
 * that quietly survive. So it is pinned here by brute force: random corpora,
 * every pair at/above threshold enumerated exhaustively, and an assertion that
 * each one is co-resident in at least one block.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEDUP_JACCARD,
  dedupPrefixLength,
  buildPrefixBlocks,
  type DedupCandidate,
} from './dream-cycle.js';

// ── helpers ────────────────────────────────────────────────────────────────

const cand = (id: string, tokens: string[]): DedupCandidate =>
  ({ row: { id, type: 'semantic', title: id } as DedupCandidate['row'], tokens: new Set(tokens) });

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Deterministic PRNG so a failure is reproducible from the seed alone. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

/** Every pair at/above `t`, by exhaustive comparison. The ground truth. */
function brutePairs(cands: DedupCandidate[], t: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < cands.length; i++) {
    for (let j = i + 1; j < cands.length; j++) {
      if (jaccard(cands[i].tokens, cands[j].tokens) >= t) out.add(`${cands[i].row.id}|${cands[j].row.id}`);
    }
  }
  return out;
}

/** Every pair the blocker makes comparable. */
function blockedPairs(blocks: DedupCandidate[][]): Set<string> {
  const out = new Set<string>();
  for (const b of blocks) {
    for (let i = 0; i < b.length; i++) {
      for (let j = i + 1; j < b.length; j++) {
        const [x, y] = b[i].row.id < b[j].row.id ? [b[i], b[j]] : [b[j], b[i]];
        out.add(`${x.row.id}|${y.row.id}`);
      }
    }
  }
  return out;
}

// ── 1. prefix length formula ───────────────────────────────────────────────

test('dedupPrefixLength matches the prefix-filter bound n - ceil(t*n) + 1', () => {
  // At t=0.65: alpha=ceil(0.65n), prefix = n - alpha + 1.
  assert.equal(dedupPrefixLength(10, 0.65), 10 - 7 + 1);   // 4
  assert.equal(dedupPrefixLength(25, 0.65), 25 - 17 + 1);  // 9
  assert.equal(dedupPrefixLength(60, 0.65), 60 - 39 + 1);  // 22
  // Monotonic in n — a larger set can never need a shorter prefix.
  for (let n = 1; n < 60; n++) {
    assert.ok(dedupPrefixLength(n + 1) >= dedupPrefixLength(n), `non-monotonic at n=${n}`);
  }
});

test('dedupPrefixLength is >=1 for any non-empty set, and 0 only for empty', () => {
  assert.equal(dedupPrefixLength(0), 0);
  assert.equal(dedupPrefixLength(-5), 0);
  for (let n = 1; n <= 60; n++) assert.ok(dedupPrefixLength(n) >= 1, `n=${n} produced a zero-length prefix`);
});

test('a HIGHER threshold yields a SHORTER prefix (less work for a stricter join)', () => {
  assert.ok(dedupPrefixLength(30, 0.9) < dedupPrefixLength(30, 0.65));
  assert.ok(dedupPrefixLength(30, 0.65) < dedupPrefixLength(30, 0.3));
});

// ── 2. the completeness guarantee, by brute force ──────────────────────────

/**
 * Builds a corpus the way duplicates actually arise: a base "fact" restated
 * with small drift, not independent random draws. Purely random sets almost
 * never reach Jaccard 0.65 — the first version of this test generated ZERO
 * true pairs and was caught only by its own vacuity guard.
 *
 * Perturbing k of n tokens gives Jaccard (n-k)/(n+k), so k is swept across the
 * threshold (above AND below) to exercise the filter in both directions. A
 * large vocabulary of noise rows supplies the common/rare frequency spread
 * that the prefix ordering depends on.
 */
function syntheticCorpus(seed: number, clusters = 24, noise = 90): DedupCandidate[] {
  const rand = rng(seed);
  const vocab = Array.from({ length: 300 }, (_, i) => `t${i}`);
  const pick = () => vocab[Math.floor(rand() * vocab.length)];
  const out: DedupCandidate[] = [];
  for (let c = 0; c < clusters; c++) {
    const n = 12 + Math.floor(rand() * 18);
    const base = new Set<string>();
    while (base.size < n) base.add(pick());
    const baseArr = [...base];
    const members = 2 + Math.floor(rand() * 3);
    for (let m = 0; m < members; m++) {
      const k = Math.floor(rand() * 6);           // 0..5 substitutions: straddles the threshold
      const toks = new Set(baseArr);
      for (let x = 0; x < k; x++) {
        toks.delete(baseArr[Math.floor(rand() * baseArr.length)]);
        toks.add(pick());
      }
      out.push(cand(`c${c}m${m}`, [...toks]));
    }
  }
  for (let i = 0; i < noise; i++) {
    const toks = new Set<string>();
    while (toks.size < 5 + Math.floor(rand() * 25)) toks.add(pick());
    out.push(cand(`n${i}`, [...toks]));
  }
  return out;
}

test('COMPLETENESS: every pair >= threshold is co-blocked (random corpora)', () => {
  for (const seed of [1, 7, 42, 1337, 90210]) {
    const cands = syntheticCorpus(seed);
    const truth = brutePairs(cands, DEDUP_JACCARD);
    assert.ok(truth.size > 0, `seed ${seed}: generated no true pairs — test would pass vacuously`);
    const reachable = blockedPairs(buildPrefixBlocks(cands).blocks);
    const missed = [...truth].filter(p => !reachable.has(p));
    assert.deepEqual(missed, [], `seed ${seed}: ${missed.length}/${truth.size} true pairs unreachable`);
    // The filter must still be filtering, not blocking everything.
    const allPairs = (cands.length * (cands.length - 1)) / 2;
    assert.ok(reachable.size < allPairs * 0.5, `seed ${seed}: ${reachable.size}/${allPairs} candidate pairs — blocker is degenerate`);
  }
});

test('COMPLETENESS holds for near-duplicates that share NO title (the real defect)', () => {
  // The exact-title pass files these in 5 singleton blocks; the window pass
  // only sees them if co-resident in the newest slice. This is the live
  // Maria-cluster shape: same facts, drifted titles, written weeks apart.
  const base = ['manga', 'hub', 'chapters', 'ingest', 'mangadex', 'pages', 'upsert', 'storage'];
  const cands = [
    cand('a', [...base, 'mgeko']),
    cand('b', [...base, 'button']),
    cand('c', [...base, 'fetch']),
    cand('d', [...base, 'verify']),
    cand('e', [...base, 'reader']),
  ];
  const truth = brutePairs(cands, DEDUP_JACCARD);
  assert.equal(truth.size, 10, 'all 5 should be mutually similar — fixture is wrong otherwise');
  const reachable = blockedPairs(buildPrefixBlocks(cands).blocks);
  for (const p of truth) assert.ok(reachable.has(p), `drifted-title pair ${p} not co-blocked`);
});

test('COMPLETENESS: identical token sets are always co-blocked', () => {
  const toks = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  const reachable = blockedPairs(buildPrefixBlocks([cand('x', toks), cand('y', toks), cand('z', toks)]).blocks);
  assert.ok(reachable.has('x|y') && reachable.has('x|z') && reachable.has('y|z'));
});

test('a pair BELOW threshold is not required to be blocked (filter actually filters)', () => {
  // Guards against a degenerate "block everything" implementation, which would
  // pass every completeness assertion above while reverting to all-pairs cost.
  const cands = Array.from({ length: 40 }, (_, i) =>
    cand(`r${i}`, [`u${i}`, `v${i}`, `w${i}`, `x${i}`, `y${i}`, `z${i}`]));  // pairwise disjoint
  const { blocks } = buildPrefixBlocks(cands);
  assert.equal(blockedPairs(blocks).size, 0, 'disjoint sets must produce no candidate pairs');
});

// ── 3. determinism — the one way the guarantee CAN be lost ─────────────────

test('tied-frequency tokens are ordered TOTALLY, not by token insertion order', () => {
  // The adversarial case, and the reason the tie-break is load-bearing rather
  // than tidiness. `tokenize` builds a Set from a regex match, so a set's
  // iteration order is the order its tokens first appeared in the TEXT — two
  // restatements of one fact in different word order iterate differently.
  //
  // Array.sort is stable (ES2019), so a df-only comparator PRESERVES that
  // differing order for tied tokens. Below, every shared token has df=2, so a
  // df-only sort leaves A reading forward and B reading backward; their
  // 4-token prefixes then share nothing and the pair is missed outright —
  // despite Jaccard 0.818. Breaking ties on the token itself makes the order
  // identical for both, which is what the guarantee actually requires (it
  // holds for any FIXED global order, and "fixed" is the operative word).
  const shared = ['bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
  const a = cand('fwd', ['alpha', ...shared]);
  const b = cand('rev', [...[...shared].reverse(), 'kilo']);
  assert.ok(jaccard(a.tokens, b.tokens) >= DEDUP_JACCARD, 'fixture must be a true pair');
  assert.equal(dedupPrefixLength(10), 4, 'fixture is sized for a 4-token prefix');

  const reachable = blockedPairs(buildPrefixBlocks([a, b]).blocks);
  assert.ok(reachable.has('fwd|rev'), 'tied-df pair missed — tie-break is not a total order');
});

test('block membership is independent of input order (total tie-break order)', () => {
  // Document frequency ties are common in a small corpus. If ties broke on
  // insertion order, two rows of a pair could sort their shared tokens
  // differently, select disjoint prefixes, and silently miss. Same corpus,
  // reversed, must make the same pairs comparable.
  const cands = syntheticCorpus(99, 20, 60);
  const fwd = blockedPairs(buildPrefixBlocks(cands).blocks);
  const rev = blockedPairs(buildPrefixBlocks([...cands].reverse()).blocks);
  const truth = brutePairs(cands, DEDUP_JACCARD);
  assert.ok(truth.size > 0, 'fixture generated no true pairs — would pass vacuously');
  for (const p of truth) {
    assert.ok(fwd.has(p), `forward order missed ${p}`);
    assert.ok(rev.has(p), `reversed order missed ${p}`);
  }
});

// ── 4. bounds, reporting, and empty input ──────────────────────────────────

test('oversized blocks are DROPPED and REPORTED, never silently', () => {
  // 30 identical rows on one rare token -> a single block of 30.
  const toks = ['shared', 'token', 'set', 'here'];
  const cands = Array.from({ length: 30 }, (_, i) => cand(`r${i}`, toks));
  const big = buildPrefixBlocks(cands, 2000);
  assert.equal(big.blocksDropped, 0);
  assert.ok(big.blocks.length > 0);

  const capped = buildPrefixBlocks(cands, 10);   // every block exceeds 10
  assert.ok(capped.blocksDropped > 0, 'cap did not fire');
  assert.equal(capped.blocks.length, 0, 'over-cap blocks must not be returned');
});

test('singleton and empty-token candidates produce no blocks', () => {
  assert.deepEqual(buildPrefixBlocks([]).blocks, []);
  assert.deepEqual(buildPrefixBlocks([cand('solo', ['a', 'b', 'c'])]).blocks, []);
  const empties = buildPrefixBlocks([cand('e1', []), cand('e2', [])]);
  assert.deepEqual(empties.blocks, []);
  assert.equal(empties.indexed, 0, 'empty-token rows must not be counted as indexed');
});

test('blocks are returned smallest-first', () => {
  // Small blocks are where exact duplicates concentrate, and the shared skip
  // set means early merges shrink later blocks. Ordering is load-bearing for
  // throughput under the maxMerges cap, not cosmetic.
  const cands = [
    cand('a', ['rare1', 'c1', 'c2', 'c3']),
    cand('b', ['rare1', 'c1', 'c2', 'c3']),
    cand('c', ['common', 'c1', 'c2', 'c3']),
    cand('d', ['common', 'c1', 'c2', 'c3']),
    cand('e', ['common', 'c1', 'c2', 'c3']),
  ];
  const sizes = buildPrefixBlocks(cands).blocks.map(b => b.length);
  assert.deepEqual([...sizes].sort((x, y) => x - y), sizes, `blocks not ascending: ${sizes}`);
});

// ── 5. source guards — coupling that cannot be caught behaviourally ────────

const SRC = readFileSync(join(__dirname, 'dream-cycle.ts'), 'utf8');

test('the merge threshold is a SHARED constant, not a second literal', () => {
  // dedupPrefixLength() derives its completeness guarantee from this exact
  // value. A second 0.65 in dedupePairs() could be raised independently, and
  // the prefix pass would start dropping true pairs with no symptom at all.
  const compare = SRC.match(/jaccard\([^)]*\)\s*<\s*([^)\s]+)/);
  assert.ok(compare, 'could not locate the jaccard threshold comparison');
  assert.equal(compare![1], 'DEDUP_JACCARD', `threshold compared against ${compare![1]}, not the shared constant`);
  assert.equal(DEDUP_JACCARD, 0.65);
});

// The slice spans the whole Step 4 region rather than dedupe()'s body alone:
// the three passes were factored into dedupeType() so the fair-share lap and
// the spillover lap share one implementation, which moved them ABOVE dedupe()
// in the file. These guards fired on that refactor — correctly, the structure
// they pin did move — so they are retargeted at the step, not relaxed.
const STEP4 = SRC.slice(SRC.indexOf('// ── Step 4: semantic dedupe'), SRC.indexOf('// ── Step 5: prune'));

test('the prefix pass is actually WIRED into the sweep, not merely exported', () => {
  // A complete blocker nobody calls is the original bug with extra steps.
  assert.ok(STEP4.includes('buildPrefixBlocks('), 'the sweep never builds prefix blocks');
  assert.ok(/buildPrefixBlocks\([\s\S]{0,120}?prefixMaxBlock/.test(STEP4), 'prefix pass ignores the configured maxBlock');
  assert.ok(/for\s*\(const block of pBlocks\)[\s\S]{0,300}?dedupePairs\(/.test(STEP4), 'prefix blocks are never fed to dedupePairs');
  // ...and the per-type sweep that owns it must itself be reached from dedupe().
  const dedupeBody = SRC.slice(SRC.indexOf('async function dedupe('), SRC.indexOf('// ── Step 5: prune'));
  assert.ok(/await dedupeType\(/.test(dedupeBody), 'dedupe() never calls the per-type sweep');
  // The gate must be a real condition on config AND remaining budget. A text
  // guard cannot see reachability, so mutating the gate to `if (false)` left
  // every assertion above green — the pass was present, correctly shaped, and
  // dead. Pinning the gate's actual predicate is what closes that.
  assert.match(STEP4, /if \(cfg\.prefixBlocking && merged < budget\) \{/,
    'pass 3 is not gated on both the config flag and the remaining budget');
});

test('the prefix pass respects the maxMerges deletion cap', () => {
  // Reach widened ~10x; the cap is what keeps per-night blast radius flat.
  // Pass 3 is now gated on this invocation's `budget`, which the caller min's
  // against the remaining global cap — so the chain budget -> cfg.maxMerges is
  // asserted in BOTH halves, not just locally.
  const pass3 = STEP4.slice(STEP4.indexOf('if (cfg.prefixBlocking'));
  assert.ok(pass3.includes('merged < budget'), 'pass 3 entered without checking the budget');
  assert.ok(/if \(merged >= budget\)[\s\S]{0,60}break/.test(pass3), 'per-block loop does not break on the budget');
  assert.ok(/budget - merged/.test(pass3), 'pass 3 does not pass a remaining budget to dedupePairs');
  // The budget must trace back to the global cap at every dedupeType call site.
  // The two sites clamp in DIFFERENT shapes, so both are pinned explicitly
  // rather than with one loose "mentions maxMerges somewhere" pattern — a
  // single permissive regex would pass an unclamped third call site.
  //   lap 1 (fair share): clamped into a local on the preceding line.
  //   lap 2 (spillover):  clamped inline, since there is no share to min with.
  const sites = SRC.match(/await dedupeType\([^)]*\)/g) ?? [];
  assert.strictEqual(sites.length, 2, `expected 2 dedupeType call sites, found ${sites.length}`);
  assert.match(SRC, /const budget = Math\.min\(share, cfg\.maxMerges - merged\);\s*\n\s*const got\s*= await dedupeType\(store, type, rows, budget, skip, cfg\);/,
    'lap 1 does not clamp its share against the remaining global cap');
  assert.ok(sites.some(s => /rows, cfg\.maxMerges - merged, skip, cfg\)$/.test(s)),
    'lap 2 does not clamp against the remaining global cap');
});

test('a dropped block is logged (the one lossy element stays visible)', () => {
  const body = STEP4.slice(STEP4.indexOf('if (cfg.prefixBlocking'));
  assert.ok(/blocksDropped > 0[\s\S]{0,200}?logger\.warn/.test(body), 'blocksDropped is computed but never reported');
});

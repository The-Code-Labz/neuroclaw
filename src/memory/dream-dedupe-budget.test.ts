// Guards the nightly dedupe merge-budget allocation against type starvation.
//
// THE FAILURE THIS PREVENTS. The budget used to be one global counter consumed
// in descending type order, so the largest type took all of it and the loop
// then broke. Measured from the delete archive, nine consecutive nights
// (2026-10-01..09) each merged exactly 500 rows and 4,500 of 4,500 were
// `procedural` (one night: 444 `insight`). `semantic` (10,074 rows),
// `episodic` (8,809), `user_model` (2,804) and `preference` (2,078) had never
// had a single memory merged.
//
// WHY A BEHAVIOURAL TEST CANNOT CATCH IT ALONE. Starvation emits no error. The
// run reports `memoriesMerged: 500`, which is indistinguishable from healthy
// convergence — that is exactly why it survived nine nights with every test
// green. So this file pins the ALLOCATION arithmetic directly (it is pure and
// exported for that reason) and adds source guards on the two-lap structure
// that the arithmetic depends on.
//
// Run with:  npx tsx --test src/memory/dream-dedupe-budget.test.ts
// node:test + node:assert, matching this repo's convention (vitest is not a
// dependency here — importing it breaks `tsc --noEmit` project-wide).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateMergeBudget } from './dream-cycle';

const SRC = readFileSync(join(__dirname, 'dream-cycle.ts'), 'utf8');

/** The live production corpus shape, 2026-10-09 (store.countByType order). */
const LIVE_TYPES = [
  { type: 'procedural', n: 31201 }, { type: 'insight', n: 25078 },
  { type: 'semantic', n: 10074 },   { type: 'episodic', n: 8809 },
  { type: 'user_model', n: 2804 },  { type: 'preference', n: 2078 },
  { type: 'session_summary', n: 391 }, { type: 'project', n: 200 },
  { type: 'plan', n: 72 },          { type: 'procedure', n: 48 },
  { type: 'decision', n: 13 },      { type: 'strategic', n: 8 },
  { type: 'correction', n: 8 },     { type: 'reference', n: 5 },
  { type: 'recommendation', n: 2 }, { type: 'conceptual', n: 2 },
  { type: 'infrastructure', n: 2 }, { type: 'philosophical', n: 1 },
  { type: 'advice', n: 1 },
];

const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

describe('allocateMergeBudget — blast radius', () => {
  it('never allocates more than maxMerges, on the live corpus shape', () => {
    const a = allocateMergeBudget(LIVE_TYPES, 500, 10);
    assert.ok(a.size > 0, 'vacuity: no allocation produced');
    assert.ok(sum(a) <= 500, `allocated ${sum(a)} > cap 500`);
  });

  it('never allocates more than maxMerges, over randomised corpora', () => {
    let sawEligible = 0;
    for (let trial = 0; trial < 300; trial++) {
      const k = 1 + Math.floor(Math.random() * 25);
      const types = Array.from({ length: k }, (_, i) => ({
        type: `t${i}`,
        n: Math.floor(Math.random() * 40000),
      }));
      const cap   = 1 + Math.floor(Math.random() * 2000);
      const floor = Math.floor(Math.random() * 50);
      const a = allocateMergeBudget(types, cap, floor);
      assert.ok(sum(a) <= cap, `trial ${trial}: allocated ${sum(a)} > cap ${cap}`);
      if (a.size > 0) sawEligible++;
    }
    // Vacuity guard: a generator that produced only n<2 corpora would make
    // every assertion above trivially true.
    assert.ok(sawEligible > 150, `vacuity: only ${sawEligible}/300 trials had eligible types`);
  });

  it('allocates nothing when there is no budget or nothing to sweep', () => {
    assert.strictEqual(allocateMergeBudget(LIVE_TYPES, 0, 10).size, 0);
    assert.strictEqual(allocateMergeBudget([], 500, 10).size, 0);
    // n<2 cannot form a pair, so it must not hold allocation that a real type
    // could have used.
    assert.strictEqual(allocateMergeBudget([{ type: 'x', n: 1 }], 500, 10).size, 0);
  });
});

describe('allocateMergeBudget — no starvation', () => {
  it('gives every eligible type a non-zero share on the live corpus', () => {
    const a = allocateMergeBudget(LIVE_TYPES, 500, 10);
    const eligible = LIVE_TYPES.filter(t => t.n >= 2);
    assert.ok(eligible.length >= 10, 'vacuity: fixture has too few eligible types');
    for (const t of eligible) {
      const got = a.get(t.type) ?? 0;
      assert.ok(got > 0, `${t.type} (n=${t.n}) starved: allocated ${got}`);
    }
  });

  it('excludes the ineligible types rather than allocating them zero', () => {
    const a = allocateMergeBudget(LIVE_TYPES, 500, 10);
    assert.strictEqual(a.has('philosophical'), false, 'n=1 type must not appear');
    assert.strictEqual(a.has('advice'), false, 'n=1 type must not appear');
  });

  it('refuses to let the largest type hold the whole cap', () => {
    // This is the regression. Pre-fix, `procedural` consumed all 500 and the
    // loop broke before `insight` was ever fetched.
    const a = allocateMergeBudget(LIVE_TYPES, 500, 10);
    const biggest = a.get('procedural') ?? 0;
    assert.ok(biggest > 0, 'vacuity: largest type got nothing');
    assert.ok(biggest < 500, `procedural holds the entire cap (${biggest})`);
    // And the four types with a measured nine-night starvation must each have
    // real, usable allowance — not a token 1.
    for (const t of ['semantic', 'episodic', 'user_model', 'preference']) {
      assert.ok((a.get(t) ?? 0) >= 10, `${t} allocated only ${a.get(t)}`);
    }
  });

  it('survives more eligible types than units of budget', () => {
    // Degenerate: 17 eligible types, cap 5. Nobody can get a whole unit, so
    // the cap must still hold and the served types must get a real unit each.
    const a = allocateMergeBudget(LIVE_TYPES, 5, 10, 0);
    assert.strictEqual(sum(a), 5, `allocated ${sum(a)}, expected exactly the cap`);
    assert.strictEqual(a.size, 5, 'should serve exactly maxMerges types');
    for (const v of a.values()) assert.strictEqual(v, 1, 'degenerate share must be 1');
  });

  it('rotates the degenerate subset so no type is starved across runs', () => {
    // This is the original bug in miniature: giving the 5 units to the biggest
    // types every night would starve the tail forever. Over consecutive run
    // indices every eligible type must be served at least once.
    const eligible = LIVE_TYPES.filter(t => t.n >= 2).map(t => t.type);
    const seen = new Set<string>();
    for (let run = 0; run < eligible.length; run++) {
      const a = allocateMergeBudget(LIVE_TYPES, 5, 10, run);
      assert.strictEqual(sum(a), 5, `run ${run}: allocated ${sum(a)} != cap 5`);
      for (const k of a.keys()) seen.add(k);
    }
    for (const t of eligible) assert.ok(seen.has(t), `${t} never served across ${eligible.length} runs`);
  });

  it('is unaffected by rotation once the budget is large enough', () => {
    // Rotation is scoped to the degenerate branch. At production scale
    // (cap 500, 17 types) the split must not wobble night to night.
    const a = allocateMergeBudget(LIVE_TYPES, 500, 10, 0);
    const b = allocateMergeBudget(LIVE_TYPES, 500, 10, 99991);
    assert.deepStrictEqual([...a.entries()].sort(), [...b.entries()].sort());
  });

  it('scales with row count rather than position in the sweep order', () => {
    // Equal counts => equal shares, regardless of order. Pre-fix, position in
    // the descending-count order decided everything.
    const even = [
      { type: 'a', n: 1000 }, { type: 'b', n: 1000 },
      { type: 'c', n: 1000 }, { type: 'd', n: 1000 },
    ];
    const a = allocateMergeBudget(even, 400, 10);
    assert.strictEqual(a.size, 4);
    for (const t of even) assert.strictEqual(a.get(t.type), 100, `${t.type} uneven`);
  });

  it('gives a larger type a larger share than a smaller one', () => {
    const a = allocateMergeBudget(LIVE_TYPES, 500, 10);
    const proc = a.get('procedural') ?? 0;
    const sem  = a.get('semantic') ?? 0;
    assert.ok(proc > sem, `procedural(${proc}) should exceed semantic(${sem})`);
  });

  it('is deterministic', () => {
    const a = allocateMergeBudget(LIVE_TYPES, 500, 10);
    const b = allocateMergeBudget(LIVE_TYPES, 500, 10);
    assert.deepStrictEqual([...a.entries()].sort(), [...b.entries()].sort());
  });
});

describe('dedupe() structure — source guards', () => {
  it('runs a spillover lap so a conservative split does not waste the cap', () => {
    assert.match(SRC, /exhausted\.push\(/,       'no spillover candidate list');
    assert.match(SRC, /for \(const \{ type, rows \} of exhausted\)/, 'no spillover lap');
  });

  it('still enforces the GLOBAL cap in both laps', () => {
    // The per-type allocation only ever NARROWS maxMerges. If an arithmetic
    // error in allocateMergeBudget over-allocated, these are what stop it
    // widening the blast radius.
    const lap1 = /const budget = Math\.min\(share, cfg\.maxMerges - merged\)/;
    const lap2 = /dedupeType\(store, type, rows, cfg\.maxMerges - merged, skip, cfg\)/;
    assert.match(SRC, lap1, 'lap 1 does not clamp against the global cap');
    assert.match(SRC, lap2, 'lap 2 does not clamp against the global cap');
  });

  it('shares one `skip` set across both laps', () => {
    // Without this, lap 2 would re-compare rows lap 1 already merged and fold
    // survivors into a deleted winner (losing the winner's salience) or tally
    // no-op deletes as merges.
    //
    // Asserted as "exactly one set exists AND both call sites pass that
    // identifier". Counting declarations alone is not enough: a lap could pass
    // `new Set<string>()` INLINE, leaving the count at 1 while the laps no
    // longer share state. Verified by mutation — swapping lap 2's argument for
    // a fresh set must red THIS test, not merely the cap test next door.
    assert.strictEqual(
      (SRC.match(/const skip = new Set<string>\(\)/g) ?? []).length, 1,
      'expected exactly one skip set in dream-cycle.ts',
    );
    const sites = SRC.match(/await dedupeType\([^)]*\)/g) ?? [];
    assert.strictEqual(sites.length, 2, `expected 2 dedupeType call sites, found ${sites.length}`);
    for (const s of sites) {
      assert.match(s, /,\s*skip,\s*cfg\)$/, `call site does not pass the shared skip set: ${s}`);
    }
  });

  it('runs both laps through ONE per-type sweep implementation', () => {
    // Two copies of a three-pass sweep is how passes drift apart.
    const calls = SRC.match(/await dedupeType\(/g) ?? [];
    assert.strictEqual(calls.length, 2, `expected 2 dedupeType call sites, found ${calls.length}`);
    // `export` is permitted (the live-corpus verification probe imports it) but
    // there must be exactly ONE definition. This assertion previously pinned
    // `^async function` and fired when the export was added — a true positive
    // about the signature, not the property, so the pattern is widened rather
    // than the count relaxed.
    assert.strictEqual((SRC.match(/^(?:export )?async function dedupeType\(/gm) ?? []).length, 1,
      'dedupeType is not a single shared function');
  });

  it('reports merges PER TYPE, not just a total', () => {
    // The nine-night starvation was invisible because telemetry emitted a lone
    // `memoriesMerged: 500`. A total cannot distinguish convergence from one
    // type eating the budget.
    assert.match(SRC, /perType:\s*Object\.fromEntries\(perType\)/, 'no per-type telemetry');
    assert.match(SRC, /allocated:\s*Object\.fromEntries\(alloc\)/, 'allocation not logged');
  });
});

/**
 * Guards the cross-encoder rerank stage in the memory retrieval path.
 * Evidence: /shared/rerank-ab/RESULTS.md (Oracle, 2026-11-02, live 81.5k-row
 * corpus, 92 blind-labelled pairs).
 *
 * WHAT IS PINNED and why:
 *
 *   1. THE FLOOR IS LOGIT-SCALE and lives in the retriever, not in
 *      memory-tools.ts. The preinject floor there is composite 0-1; comparing
 *      it against a logit would silently change meaning (hazard flagged in
 *      RESULTS.md). Reranked hits bypass the composite floor precisely because
 *      the logit floor already gated them.
 *
 *   2. LOGITS ARE MIN-MAX NORMALISED TO [0,1] BEFORE MMR. mmrSelect's
 *      diversity term spans at most (1-lambda)=0.1 (memory-diversity.ts:160)
 *      and only bites when relevance scores live on the same scale. Raw logits
 *      span ~[-11,+11]; fed unnormalised, MMR silently degrades to a plain
 *      slice and every pre-existing behavioural test stays green because a
 *      slice preserves order.
 *
 *   3. FAIL-SOFT IS BYTE-IDENTICAL. On reranker outage (reranked:false) the
 *      ranked pool must be untouched — composite scores, composite order —
 *      because the composite path and its floors are the production fallback.
 *
 *   4. ORDERING: supersede filter → composite rank → rerank → mmrSelect
 *      (memory-integrity.test.ts asserts filter < rank < mmrSelect on the
 *      source; rerankMemoryPool must sit between rank and mmrSelect or the
 *      mmrIdx assertion lands on the wrong call).
 */

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { rerankMemoryPool, type RetrievalHit } from './memory-retriever';
import { rerankAvailability, __resetRerankHealthCacheForTests } from '../system/reranker';
import { logger } from '../utils/logger';

const ENV_KEYS = ['RAG_RERANK_ENABLED', 'RAG_RERANK_URL', 'RAG_RERANK_TIMEOUT_MS'];
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.RAG_RERANK_ENABLED = 'true';
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  delete (globalThis as any).fetch;
});

function hit(title: string, score: number): RetrievalHit {
  return { source: 'sqlite', type: 'insight', title, summary: `summary of ${title}`, score };
}

/** fetch stub: /health → 200; /rerank → echoes each memory with `scoreFor(text)`. */
function stubReranker(scoreFor: (text: string) => number) {
  (globalThis as any).fetch = async (url: any, init?: any) => {
    const u = String(url);
    if (u.endsWith('/health')) return new Response('ok', { status: 200 });
    const body = JSON.parse(String(init?.body));
    // Return best-first, as the service does (sorted by score descending).
    const scored = (body.memories as string[])
      .map(t => ({ text: t, score: scoreFor(t) }))
      .sort((a, b) => b.score - a.score);
    return new Response(JSON.stringify(scored), { status: 200 });
  };
}

test('reranked pool: logit floor applied, survivors min-max normalised, order from the cross-encoder', async () => {
  // Domain-offset case from RESULTS.md Finding 1: a genuinely relevant hit the
  // cross-encoder under-scores (logit -7) must SURVIVE the -8 floor, while
  // gibberish-scale logits (-9.5 and below) must not.
  stubReranker(text => text.includes('rigging') ? -7.0
    : text.includes('narrative') ? -1.9
    : text.includes('junk') ? -9.5
    : -11.2); // 'worse'

  const ranked = [
    hit('junk', 0.95),      // composite loved it; cross-encoder exposes it
    hit('rigging', 0.60),
    hit('narrative', 0.62),
    hit('worse', 0.91),
  ];
  await rerankMemoryPool('fbx shoulder weights', ranked, -8);

  // Best-first from the service, floor survivors only.
  assert.deepEqual(ranked.map(h => h.title), ['narrative', 'rigging']);
  // min-max over kept logits [-7.0, -1.9]: narrative → 1, rigging → 0.
  assert.equal(ranked[0].score, 1, 'top survivor normalises to 1');
  assert.equal(ranked[1].score, 0, 'floor-surviving minimum normalises to 0');
  assert.ok(ranked.every(h => h.reranked === true), 'survivors marked reranked so the composite preinject floor does not double-gate them');
});

test('floor empties the pool → stage ABSTAINS: ranked stays composite (fail-open recall)', async () => {
  // REVERSAL (2026-11-03, Oracle Finding A): this test originally pinned
  // `ranked` → [] with the comment "the gate is allowed to say nothing."
  // That pin contradicted the fail-open contract stated three lines above it
  // ("on ANY failure ranked is left completely untouched") and the
  // passesRelevanceFloor philosophy ("a safety net that deletes recall when
  // its input is malformed is a second defect") — and the mechanism fired
  // live: with RAG_RERANK_ENABLED=true in the ambient env, every emitted
  // memory block in memory-cognition-inject.test.ts emptied (6/9 failures)
  // because all fixture logits fell below the floor. Total disagreement now
  // abstains to the composite path; partial disagreement still tightens
  // (the survivor-order test above is unchanged).
  stubReranker(() => -11);
  const ranked = [hit('a', 0.9), hit('b', 0.8)];
  const before = ranked.map(h => ({ ...h }));
  await rerankMemoryPool('anything', ranked, -8);
  assert.deepEqual(ranked, before, 'total disagreement must annihilate nothing — the composite path is the production fallback');
});

test('single survivor normalises to 1, not 0 (span-zero guard)', async () => {
  stubReranker(text => text.includes('only') ? -7.5 : -11);
  const ranked = [hit('only', 0.5), hit('dropped', 0.9)];
  await rerankMemoryPool('q', ranked, -8);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].score, 1);
});

test('fail-soft: reranker disabled leaves the ranked pool byte-identical', async () => {
  delete process.env.RAG_RERANK_ENABLED;
  const ranked = [hit('a', 0.7), hit('b', 0.9)];
  const before = ranked.map(h => ({ ...h }));
  await rerankMemoryPool('q', ranked, -8);
  assert.deepEqual(ranked, before, 'no reranker call may mutate the pool');
});

test('fail-soft: reranker down (health 500) leaves the ranked pool byte-identical', async () => {
  (globalThis as any).fetch = async () => new Response('down', { status: 500 });
  const ranked = [hit('a', 0.7), hit('b', 0.9)];
  const before = ranked.map(h => ({ ...h }));
  await rerankMemoryPool('q', ranked, -8);
  assert.deepEqual(ranked, before);
});

test('pool beyond RERANK_POOL_MAX is rescored-then-capped, tail never reaches the service', async () => {
  const seen: string[] = [];
  (globalThis as any).fetch = async (url: any, init?: any) => {
    const u = String(url);
    if (u.endsWith('/health')) return new Response('ok', { status: 200 });
    const body = JSON.parse(String(init?.body));
    seen.push(...(body.memories as string[]));
    return new Response(JSON.stringify(
      (body.memories as string[]).map((t, i) => ({ text: t, score: 5 - i * 0.01 })),
    ), { status: 200 });
  };
  const ranked = Array.from({ length: 200 }, (_, i) => hit(`m${i}`, 1 - i / 200));
  await rerankMemoryPool('q', ranked, -8);
  assert.equal(seen.length, 150, 'only the capped pool is sent to the service');
  assert.ok(seen.every(t => !t.includes('m150')));
  assert.equal(ranked.length, 150);
});

test('ordering pin: rerank stage sits between composite rank and MMR selection', () => {
  const src = readFileSync(join(__dirname, 'memory-retriever.ts'), 'utf8');
  const rankIdx   = src.indexOf('const ranked = Array.from(merged.values())');
  const rerankIdx = src.indexOf('await rerankMemoryPool(query, ranked,');
  const mmrIdx    = src.indexOf('return mmrSelect(ranked,');
  assert.ok(rankIdx > 0 && rerankIdx > 0 && mmrIdx > 0, 'all three stages present');
  assert.ok(rankIdx < rerankIdx, 'composite rank must precede rerank');
  assert.ok(rerankIdx < mmrIdx, 'rerank must precede MMR selection');
});

test('preinject floor pin: reranked hits bypass the composite floor, and the unknown-score default fails CLOSED', () => {
  const src = readFileSync(join(__dirname, 'memory-tools.ts'), 'utf8');
  assert.ok(
    src.includes('h.reranked === true || (h.score ?? 0) >= minScore'),
    'preinject filter must let reranked (logit-gated) hits through and must not fail open on a missing score',
  );
});

/* ───────── observability (Oracle, 2026-11-20) ─────────
 * The stage ran for 7 days in production emitting NOTHING: no log on the
 * healthy path, none on the annihilation path. A working reranker and one
 * silently deleting an agent's whole recall were indistinguishable from
 * outside the process, which is the only reason the pool-wipe survived that
 * long. These tests pin the two diagnostics that make it visible again.
 */

/** Captures logger.warn/.debug payloads; returns a restore fn. */
function captureLogs(sink: Array<{ level: string; msg: string; meta: any }>) {
  const real = { warn: logger.warn, debug: logger.debug };
  (logger as any).warn  = (msg: string, meta?: any) => { sink.push({ level: 'warn',  msg, meta }); };
  (logger as any).debug = (msg: string, meta?: any) => { sink.push({ level: 'debug', msg, meta }); };
  return () => { (logger as any).warn = real.warn; (logger as any).debug = real.debug; };
}

test('abstention logs the RAW band over ALL items, and classifies a collapsed band as no-signal', async () => {
  // The band MUST be computed over every returned item, not over survivors:
  // in the abstain case survivors is empty, so a band derived from it is
  // undefined and the log loses the one field that distinguishes "the model
  // had no opinion" (correct abstention) from "the model had a clear negative
  // opinion" (a floor-calibration question). Measured live 2026-11-20: all
  // 7 zero-survivor pools had band <= 3.4; all genuine-match pools >= 6.3.
  const logs: Array<{ level: string; msg: string; meta: any }> = [];
  const restore = captureLogs(logs);
  try {
    // Collapsed band: every logit below the -8 floor, spread 0.3.
    stubReranker(t => (t.startsWith('a\n') ? -11.0 : -11.3));
    const ranked = [hit('a', 0.9), hit('b', 0.8)];
    const before = ranked.map(h => ({ ...h }));
    await rerankMemoryPool('anything', ranked, -8);
    assert.deepEqual(ranked, before, 'abstention still leaves the composite pool untouched');

    const warn = logs.find(l => l.level === 'warn' && l.msg.includes('emptied the pool'));
    assert.ok(warn, 'total disagreement must WARN — a silent wipe is what hid this for a week');
    assert.equal(typeof warn!.meta.rawBand, 'number',
      'rawBand must be a number in the abstain case: derived from survivors it would be null');
    assert.equal(warn!.meta.rawBand, 0.3, 'band is max-min over ALL items (-11.0 - -11.3), 2dp');
    assert.equal(warn!.meta.rawTop1, -11, 'rawTop1 is the best raw logit, not the normalised score');
    assert.equal(warn!.meta.shape, 'no-signal');
  } finally { restore(); }
});

test('abstention on a WIDE band is classified clear-negative, not no-signal', async () => {
  // Same outcome (abstain), different diagnosis. If production ever shows
  // this shape it means the cross-encoder had real signal and still rejected
  // every row — read it as a floor question, not as a recall wipe.
  const logs: Array<{ level: string; msg: string; meta: any }> = [];
  const restore = captureLogs(logs);
  try {
    stubReranker(t => (t.startsWith('a\n') ? -8.5 : -30.0)); // band 21.5, all below floor
    const ranked = [hit('a', 0.9), hit('b', 0.8)];
    await rerankMemoryPool('anything', ranked, -8);
    const warn = logs.find(l => l.level === 'warn' && l.msg.includes('emptied the pool'));
    assert.ok(warn, 'warn still emitted');
    assert.equal(warn!.meta.shape, 'clear-negative', 'a 21.5-logit band is signal, not silence');
  } finally { restore(); }
});

test('healthy tightening is observable: logs kept/dropped so degradation is visible', async () => {
  const logs: Array<{ level: string; msg: string; meta: any }> = [];
  const restore = captureLogs(logs);
  try {
    stubReranker(t => (t.startsWith('a\n') ? 5 : -11)); // 1 survivor of 3
    const ranked = [hit('a', 0.9), hit('b', 0.8), hit('c', 0.7)];
    await rerankMemoryPool('anything', ranked, -8);
    assert.equal(ranked.length, 1, 'partial disagreement still TIGHTENS — no minimum-survivor floor');

    const dbg = logs.find(l => l.level === 'debug' && l.msg.includes('tightened the pool'));
    assert.ok(dbg, 'the healthy path must emit telemetry too, or working and degraded look identical');
    assert.equal(dbg!.meta.kept, 1);
    assert.equal(dbg!.meta.dropped, 2, 'dropped is the recall the floor removed — the number to watch');
    assert.ok(dbg!.meta.rawBand > 6, 'wide band accompanies a genuine single survivor');
  } finally { restore(); }
});

test('no minimum-survivor floor: a 1-of-9 pool keeps the single correct row', async () => {
  // Pins the measurement that rejected the min-3 recommendation. Live probe
  // 2026-11-20: query "how is the compaction trigger calculated" against 1
  // relevant + 8 irrelevant rows scored top1 +3.06 with band 14.4 and exactly
  // ONE survivor — the right row. A min-3 abstention would have thrown that
  // away and re-admitted all 8 rejects, trading precision for nothing.
  stubReranker(t => (t.startsWith('relevant\n') ? 3.06 : -11.36));
  const ranked = [hit('relevant', 0.5), ...Array.from({ length: 8 }, (_, i) => hit(`junk${i}`, 0.9))];
  await rerankMemoryPool('anything', ranked, -8);
  assert.equal(ranked.length, 1, 'one genuine match must survive, however few');
  assert.equal(ranked[0].title, 'relevant', 'and it must be the right row, not the top composite row');
  assert.equal(ranked[0].score, 1, 'single survivor normalises to 1');
});

/* ─────────────── trust gate (top-1 polarity, shadow by default) ───────────── */
/*
 * WHY A SECOND FLOOR. `kept.length === 0` is algebraically `rawTop1 <
 * minScore`: a survivor is by definition a row that cleared the floor. So the
 * abstain guard already keys on top-1 — it just borrows the ADMISSION floor
 * (-8) as its CONFIDENCE threshold. Production (360 pool>=20 healthy events,
 * 7 days) shows why that is too permissive: six turns kept exactly ONE row of
 * 40-50 with top1 between -6.94 and -7.86, i.e. up to 49 composite-admitted
 * rows deleted to keep a single row the model itself scored negatively, the
 * outcome decided by noise inside one logit.
 */

const TRUST = (minTop1: number, enforce: boolean) => ({ minTop1, enforce });

test('trust gate SHADOW: distrusted pool is still tightened, and says so in the log', async () => {
  const logs: Array<{ level: string; msg: string; meta: any }> = [];
  const restore = captureLogs(logs);
  try {
    // Reproduces the worst production shape: 1 survivor of 50 at top1 -7.5.
    stubReranker(t => (t.startsWith('lucky\n') ? -7.5 : -11.3));
    const ranked = [hit('lucky', 0.5), ...Array.from({ length: 49 }, (_, i) => hit(`j${i}`, 0.9))];
    await rerankMemoryPool('terse', ranked, -8, TRUST(-7, false));

    assert.equal(ranked.length, 1, 'SHADOW must not change behaviour — the tightening still happens');
    assert.equal(ranked[0].title, 'lucky');

    const warn = logs.find(l => l.level === 'warn' && l.msg.includes('trust floor'));
    assert.ok(warn, 'shadow decision must be recorded or it measures nothing');
    assert.match(warn!.msg, /SHADOW only/, 'wording must make the unarmed state unmistakable in the log');
    assert.equal(warn!.meta.enforce, false);
    assert.equal(warn!.meta.rawTop1, -7.5);
    assert.equal(warn!.meta.wouldKeep, 1);
    assert.equal(warn!.meta.wouldDrop, 49, 'the recall the gate would protect — the number the sweep needs');

    const dbg = logs.find(l => l.level === 'debug' && l.msg.includes('tightened the pool'));
    assert.equal(dbg!.meta.trustShadowDistrust, true,
      'healthy log must mark shadow-distrust, else "gate never fired" and "gate fired unarmed" are indistinguishable');
  } finally { restore(); }
});

test('trust gate ENFORCE: abstains WITHOUT having mutated any hit', async () => {
  // The load-bearing invariant. `h.score`/`h.reranked` are written in the
  // survivor map; a hit that is normalised AND marked reranked bypasses the
  // composite 0.58 preinject floor (memory-tools.ts). If the gate were placed
  // after that map, abstaining would leave composite MEMBERSHIP with
  // rerank-scale SCORES and the composite floor disarmed — strictly worse than
  // either path, and invisible to a test that only checks membership.
  stubReranker(t => (t.startsWith('lucky\n') ? -7.5 : -11.3));
  const ranked = [hit('lucky', 0.5), hit('a', 0.9), hit('b', 0.8)];
  await rerankMemoryPool('terse', ranked, -8, TRUST(-7, true));

  assert.equal(ranked.length, 3, 'all composite rows retained');
  assert.deepEqual(ranked.map(h => h.title), ['lucky', 'a', 'b'], 'composite ORDER retained');
  assert.deepEqual(ranked.map(h => h.score), [0.5, 0.9, 0.8], 'composite SCORES untouched — no normalisation leaked');
  assert.ok(ranked.every(h => h.reranked === undefined),
    'no hit may be marked reranked on an abstain, or it bypasses the composite floor downstream');
});

test('trust gate does NOT fire on a confident match, however few survive', async () => {
  // Guards against the gate becoming a minimum-survivor floor by the back
  // door. Live probe 2026-11-20: top1 +3.06, exactly one survivor, and that
  // survivor was the one correct row. Polarity is the discriminator, not count.
  const logs: Array<{ level: string; msg: string; meta: any }> = [];
  const restore = captureLogs(logs);
  try {
    stubReranker(t => (t.startsWith('relevant\n') ? 3.06 : -11.36));
    const ranked = [hit('relevant', 0.5), ...Array.from({ length: 8 }, (_, i) => hit(`j${i}`, 0.9))];
    await rerankMemoryPool('specific question', ranked, -8, TRUST(-7, true));

    assert.equal(ranked.length, 1, 'a confident single survivor must still be kept under ENFORCE');
    assert.equal(ranked[0].title, 'relevant');
    assert.ok(!logs.some(l => l.msg.includes('trust floor')), 'gate must stay silent when it agrees');
  } finally { restore(); }
});

test('trust gate keeps the narrative domain offset: -1.9 is a genuine match, not distrust', async () => {
  // RESULTS.md Finding 1 — ms-marco under-scores creative/3D domains. The
  // default -7 exists precisely so those agents are not starved; a -2
  // threshold would abstain here (and on 33.6% of all production turns).
  stubReranker(t => (t.startsWith('narrative\n') ? -1.9 : -11.2));
  const ranked = [hit('narrative', 0.6), hit('junk', 0.95)];
  await rerankMemoryPool('story beat', ranked, -8, TRUST(-7, true));
  assert.deepEqual(ranked.map(h => h.title), ['narrative'], 'narrative-scale match survives the trust gate');
});

test('gate omitted entirely → byte-identical to pre-gate behaviour, nothing logged', async () => {
  const logs: Array<{ level: string; msg: string; meta: any }> = [];
  const restore = captureLogs(logs);
  try {
    stubReranker(t => (t.startsWith('lucky\n') ? -7.5 : -11.3));
    const ranked = [hit('lucky', 0.5), hit('a', 0.9)];
    await rerankMemoryPool('terse', ranked, -8); // no 4th arg
    assert.equal(ranked.length, 1, 'absent gate must not gate');
    assert.ok(!logs.some(l => l.msg.includes('trust floor')), 'absent gate must not log');
  } finally { restore(); }
});

test('abstention with NO finite logits is labelled no-scores, not clear-negative', async () => {
  // The NaN trap: with zero finite scores rawBand is NaN, and `NaN <= 3.4` is
  // false — so an inlined comparison reports the one shape the label exists to
  // distinguish as its exact opposite, in the case where the diagnosis matters
  // most (the service answered, but with nothing usable).
  const logs: Array<{ level: string; msg: string; meta: any }> = [];
  const restore = captureLogs(logs);
  try {
    // NaN is NOT reachable via a null score: reranker.ts:101 coerces with
    // `Number(d.score ?? 0)`, so null becomes 0 and the row would be KEPT. It
    // is reachable when the service returns a NON-NUMERIC score, which is what
    // this stub emits. A `scoreFor: () => NaN` fixture cannot test this branch
    // at all — JSON.stringify(NaN) serialises to null, so it exercises the
    // coerce-to-zero path and the assertion would pass for the wrong reason.
    (globalThis as any).fetch = async (url: any, init?: any) => {
      if (String(url).endsWith('/health')) return new Response('ok', { status: 200 });
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify(
        (body.memories as string[]).map(t => ({ text: t, score: 'n/a' })),
      ), { status: 200 });
    };
    const ranked = [hit('a', 0.9), hit('b', 0.8)];
    await rerankMemoryPool('anything', ranked, -8, TRUST(-7, true));
    assert.equal(ranked.length, 2, 'unusable scores must fail open, not wipe the pool');
    const warn = logs.find(l => l.level === 'warn' && l.msg.includes('emptied the pool'));
    assert.ok(warn, 'a usable-score-free response must still be diagnosed, not silently dropped');
    assert.equal(warn!.meta.shape, 'no-scores');
    assert.equal(warn!.meta.rawTop1, null, 'NaN serialises as null, which must not read as a real score');
  } finally { restore(); }
});

/* ───────── conditional composite floor (Oracle, 2026-11-26) ─────────
 * The preinject composite floor is now TWO values, selected on whether a
 * cross-encoder second opinion existed for the turn (config.ts:
 * preinjectMinScore vs preinjectMinScoreRerankUp). Evidence: re-synced harness
 * (100.0% production agreement), live corpus — 0.65 cuts junk 34 lines -> 1 at
 * ZERO recall cost while the reranker is live, and empties 7 of 27 blocks when
 * it is down. A single flat value cannot be set correctly.
 *
 * These pins protect the DIRECTION of the fail-safe, which is the whole point:
 * the tighter floor must be reachable only on positive evidence of health.
 */

test('availability: disabled when RAG_RERANK_ENABLED is unset — never reported as live', () => {
  delete process.env.RAG_RERANK_ENABLED;
  assert.equal(rerankAvailability(), 'disabled',
    'no probe is ever made when disabled, so a stale cache must not read as healthy');
});

test('availability: unknown before any probe — an unprobed cache must not read as healthy', () => {
  __resetRerankHealthCacheForTests();
  assert.equal(rerankAvailability(), 'unknown',
    'first turn after a restart has no verdict; it must fall back, not assume health');
});

test('availability: live only after a successful /health probe', async () => {
  __resetRerankHealthCacheForTests();
  stubReranker(() => 5);
  await rerankMemoryPool('q', [hit('a', 0.9)], -8);
  assert.equal(rerankAvailability(), 'live');
});

test('availability: down after a non-200 /health — the fallback floor must apply', async () => {
  // Reset is mandatory: the 60s negative cache would otherwise serve the
  // previous test's healthy verdict and this stub would never be reached.
  // That staleness is real in production too — an outage is invisible to the
  // floor for up to HEALTH_TTL_MS. Bounded and documented in config.ts.
  __resetRerankHealthCacheForTests();
  (globalThis as any).fetch = async () => new Response('down', { status: 500 });
  await rerankMemoryPool('q', [hit('a', 0.9)], -8);
  assert.equal(rerankAvailability(), 'down',
    'an outage must be distinguishable from health, or the floor silently tightens through it');
});

test('conditional floor pin: fails SAFE to the loose floor on every non-live state, and clamps', () => {
  const src = readFileSync(join(__dirname, 'memory-tools.ts'), 'utf8');
  assert.ok(
    src.includes("if (avail !== 'live') return flat;"),
    'only a LIVE reranker may select the tighter floor — down/disabled/unknown must fall back',
  );
  assert.ok(
    src.includes('Math.max(up, flat)'),
    'a rerank-up floor below the fallback would loosen the one path proven safe to tighten: clamp it',
  );
  assert.ok(
    src.indexOf('const rerankAvail = rerankAvailability();') > src.indexOf('.then(async (result) =>'),
    'availability must be sampled AFTER retrieve() resolves — before it, the cache is the previous turn',
  );
});

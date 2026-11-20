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

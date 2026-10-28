/**
 * Ranking tests for the LEXICAL retrieval pass.
 *
 * WHY THIS FILE EXISTS
 * The vector pass scored `0.6*similarity + 0.4*baseline`. The lexical pass
 * scored `1.0*baseline` — no query-relevance term at all. Both were merged
 * into one list and sorted together, so the two scores had to mean the same
 * thing and did not: a keyword hit with high stored salience and a
 * decay-exempt type mathematically outranked a strong semantic match.
 *
 * The LOAD-BEARING property is therefore SCALE COMPARABILITY, not any single
 * relevance number: the lexical blend must keep the same 0.6/0.4 shape as the
 * vector blend. A future "tuning" that changes one side's weights in isolation
 * silently reintroduces the bug with no other symptom — the results just get
 * quietly worse. That invariant is pinned first, at source level, because it
 * cannot be observed from a single function's return value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  lexicalRelevance,
  lexicalRelevanceFor,
  lexTokens,
  LEXICAL_MATCH_FLOOR,
  LEXICAL_TITLE_BOOST,
} from './memory-scorer';

const RETRIEVER = readFileSync('src/memory/memory-retriever.ts', 'utf8');
const row = (title: string, summary?: string, tags?: string) => ({ title, summary, tags });

// ── The invariant: both passes blend on the same scale ───────────────────────

test('vector and lexical passes use the SAME 0.6/0.4 blend shape', () => {
  // Strip comments so prose describing the weights can never satisfy this.
  const code = RETRIEVER.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

  const vector = code.match(/0\.6\s*\*\s*row\.similarity\s*\+\s*0\.4\s*\*\s*baseline/);
  assert.ok(vector, 'vector pass no longer blends 0.6*similarity + 0.4*baseline');

  // The relevance term is now HOISTED into `lexRel` above the blend, because
  // the dilution-P0 relevance floor must gate on the SAME number the blend
  // scores on — a floor that recomputed it could admit on one value and score
  // on another. So this guard pins two links where it used to pin one, which is
  // strictly stronger than the inline form: matching only the blend would now
  // pass even if `lexRel` were bound to something else entirely.
  const lexical = code.match(/0\.6\s*\*\s*lexRel\s*\+\s*0\.4\s*\*\s*base/);
  assert.ok(lexical, 'lexical pass no longer blends 0.6*relevance + 0.4*baseline — scales diverged');

  const bound = code.match(/lexRel\s*=\s*blendLex\s*\?\s*lexicalRelevanceFor\(\s*qTokens\s*,\s*r\s*\)/);
  assert.ok(
    bound,
    'lexRel must be bound to lexicalRelevanceFor(qTokens, r), null when blendLex is false. ' +
    'The blend above reads lexRel, so if this binding changes the lexical pass silently scores ' +
    'on a different quantity than the one the blend names.',
  );
});

test('lexical pass never scores on baseline alone while a relevance term exists', () => {
  const code = RETRIEVER.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  // The pre-fix expression. Its ONLY legitimate remaining use is the
  // documented fail-safe branch, which must be guarded by `blendLex`.
  assert.ok(
    code.includes('blendLex'),
    'the blendLex guard is gone — baseline-only scoring may be unconditional again',
  );
  const bare = code.match(/clamp01\(base \* affinityMultiplier/g) ?? [];
  assert.equal(bare.length, 1, `baseline-only lexical scoring should appear exactly once (fail-safe branch), found ${bare.length}`);
});

test('query tokens are hoisted out of the per-row loop', () => {
  const code = RETRIEVER.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const loopStart = code.indexOf('for (const r of lexical)');
  const hoisted   = code.indexOf('lexTokens(query)');
  assert.ok(hoisted > -1, 'lexTokens(query) not found');
  assert.ok(loopStart > -1, 'lexical loop not found');
  assert.ok(hoisted < loopStart, 'query is re-tokenised inside the row loop');
});

test('kill switch is wired', () => {
  assert.ok(
    RETRIEVER.includes('config.memory.lexicalRelevanceEnabled'),
    'kill switch not consulted by the retriever',
  );
});

// ── Relevance semantics ──────────────────────────────────────────────────────

test('a row containing every query term outranks one containing none', () => {
  const q = 'litellm native tool gate';
  const hit  = lexicalRelevance(q, row('litellm native tool gate refused', 'the allowlist gate'));
  const miss = lexicalRelevance(q, row('sourdough starter hydration', 'bread notes'));
  assert.ok(hit > miss, `expected hit(${hit}) > miss(${miss})`);
  assert.ok(hit > 0.8, `full coverage should score high, got ${hit}`);
});

test('an FTS-matched row with no token overlap still floors, never zero', () => {
  // Stores match on stemming/synonyms our tokeniser cannot see. Scoring such a
  // row 0 would bury a correct match below unrelated high-salience rows —
  // trading one ranking bug for another.
  const r = lexicalRelevance('litellm gate', row('completely unrelated', 'nothing in common'));
  assert.equal(r, LEXICAL_MATCH_FLOOR);
  assert.ok(r > 0, 'relevance must never be zero for a row the store matched');
});

test('coverage, not Jaccard: length must not penalise a row that answers the query', () => {
  // ORIGINAL ASSERTION WAS `long > 0.9` AND WAS UNREACHABLE BY DESIGN.
  // It was written against the earlier multiplicative form
  // (`coverage * (1 + BOOST*titleCov)`), where full coverage yielded 1.25 and
  // clamped to 1.0. That form was replaced by a bounded weighted sum, under
  // which a body-only match tops out at exactly (1 - LEXICAL_TITLE_BOOST) —
  // and that ceiling is the whole point: it is the headroom that lets a title
  // match outrank a body-only one (see the next test). So `> 0.9` asserted
  // the absence of the property the adjacent test requires.
  //
  // The real invariant this test exists for is LENGTH INDIFFERENCE: Jaccard
  // (|Q∩T| / |Q∪T|) scores a detailed row LOWER purely for owning more tokens;
  // coverage (|Q∩T| / |Q|) scores it identically.
  const q = 'vacuum reclaim';
  const short = lexicalRelevance(q, row('database maintenance', 'vacuum reclaim'));
  const long  = lexicalRelevance(q, row(
    'database maintenance',
    'the vacuum operation will reclaim freelist pages and shrink the file, '
    + 'promoting an atomically renamed copy after integrity and row parity checks pass',
  ));
  assert.equal(long, short, `length changed the score: long=${long} short=${short}`);

  // And full body coverage must actually REACH the body-only ceiling, so a
  // regression that silently dampens coverage cannot hide behind equality.
  assert.equal(
    long, 1 - LEXICAL_TITLE_BOOST,
    `full body coverage should hit the body-only ceiling, got ${long}`,
  );
});

test('a title match outranks a body-only match at equal coverage', () => {
  const q = 'escalation router';
  const inTitle = lexicalRelevance(q, row('escalation router policy', 'notes'));
  const inBody  = lexicalRelevance(q, row('notes', 'escalation router policy'));
  assert.ok(inTitle > inBody, `title(${inTitle}) should outrank body(${inBody})`);
});

test('stemmed query terms still match — and converge FULLY', () => {
  // FTS5 and Postgres websearch both stem; a raw token compare would score
  // these 0 and the floor would hide the miss.
  //
  // `> FLOOR` ALONE IS TOO WEAK. It only requires that SOME term converged:
  // a half-fixed stemmer (one rule right, one wrong) converges 1 of these 2
  // terms, scores 0.5, clears 0.35, and passes green. Measured: that is
  // exactly what an incomplete revert produces. So assert the SETS converge —
  // both sides must land on identical stems, and the failure names them.
  const qs = [...lexTokens('running caches')].sort();
  const rs = [...lexTokens('run cache')].sort();
  assert.deepEqual(qs, rs, `stems did not converge: query=[${qs}] row=[${rs}]`);

  const r = lexicalRelevanceFor(lexTokens('running caches'), row('run cache', 'how to run the cache'));
  assert.ok(r > LEXICAL_MATCH_FLOOR, `stemmed match should beat the floor, got ${r}`);
  // Both terms are in the TITLE, so full convergence means full coverage on
  // both terms of the blend. Anything less means a stem silently missed.
  assert.equal(r, 1, `full title convergence should score 1, got ${r}`);
});

test('stopwords do not depress coverage', () => {
  // 'what/are/the' appear in the query but not the row. Counting them would
  // drag a perfect content match down to 2/5.
  const withStops = lexicalRelevance('what are the litellm gates', row('litellm gate', 'the gate'));
  const without   = lexicalRelevance('litellm gates', row('litellm gate', 'the gate'));
  assert.equal(withStops, without);
});

test('relevance is bounded to 0..1 so it is comparable to cosine similarity', () => {
  const r = lexicalRelevance('gate gate gate', row('gate gate gate', 'gate gate gate', 'gate'));
  assert.ok(r >= 0 && r <= 1, `out of range: ${r}`);
});

test('empty / stopword-only query yields no usable tokens', () => {
  // The retriever uses this to SKIP blending entirely rather than invent a
  // number — see the blendLex guard.
  assert.equal(lexTokens('').size, 0);
  assert.equal(lexTokens('the and for').size, 0);
  assert.equal(lexTokens('?? !!').size, 0);
});

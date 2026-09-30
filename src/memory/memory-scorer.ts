// Pure scoring helpers used by the extractor and pipeline.
// Stateful evolution (decay scheduler, dedup, promotion to semantic/procedural)
// lands in P2d.

export function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

/**
 * Combine the five signals from the extractor's importance components into a
 * single 0–1 score. Weighted sum so any one signal can't tip the balance alone.
 */
export interface ImportanceComponents {
  relevance?:        number;   // 0–1
  recurrence?:       number;   // 0–1 (caller boosts this when same-title-and-type already exists)
  usefulness?:       number;   // 0–1
  user_emphasis?:    number;   // 0–1 (boost when user explicitly says "remember this")
  correction_weight?: number;  // 0–1 (boost when assistant fixed a prior mistake)
}

export function combineImportance(c: ImportanceComponents): number {
  const r  = clamp01(c.relevance         ?? 0.5);
  const re = clamp01(c.recurrence        ?? 0);
  const u  = clamp01(c.usefulness        ?? 0.5);
  const e  = clamp01(c.user_emphasis     ?? 0);
  const co = clamp01(c.correction_weight ?? 0);
  // Weights sum to 1.0
  return clamp01(r * 0.30 + u * 0.30 + re * 0.15 + e * 0.15 + co * 0.10);
}

/**
 * Initial salience for a freshly extracted memory. Starts at importance, with a
 * small recency floor so brand-new memories aren't ranked below stale 0.3s.
 */
export function initialSalience(importance: number): number {
  return clamp01(Math.max(importance * 0.9, 0.4));
}

/**
 * ── Decay classes (A.S.A.G.I gate M2) ──────────────────────────────────────
 * Decay is NOT uniform across memory types. `memory-tools.ts` and
 * `prompt-builder.ts` explicitly instruct agents to "prefer reusing existing
 * procedures over re-deriving them" — so applying an episodic half-life to a
 * still-correct procedure would silently decay it into invisibility and force
 * agents to re-derive exactly what they were told to reuse. That is a quieter
 * regression traded for the one we are fixing.
 *
 * Tiers, derived from the measured live corpus (75k rows) and a live retrieval
 * repro of the reported symptom:
 *   exempt — time-invariant: how-to knowledge and stated preferences.
 *   slow   — knowledge that ages but is not event-bound. Measured: `semantic`
 *            is ~40% of retrieved hits and includes provably-stale tech facts
 *            (e.g. "Claude Sonnet 4.6 Context Window Size" — the fleet is on
 *            Sonnet 5). Exempting it would leave the reported symptom's own
 *            hit class ("LightLLM ... Routing Power") at full strength.
 *   full   — event-shaped, time-varying. Also the default for UNKNOWN types:
 *            the failure we are fixing is over-retention, so an unrecognised
 *            type must fail toward decay, not toward immortality.
 */
export type DecayClass = 'full' | 'slow' | 'exempt';

export const FULL_HALF_LIFE_DAYS = 14;
export const SLOW_HALF_LIFE_DAYS = 90;

const DECAY_CLASS_BY_TYPE: Readonly<Record<string, DecayClass>> = {
  // time-invariant
  procedural:      'exempt',
  procedure:       'exempt',
  preference:      'exempt',
  user_model:      'exempt',   // titles are [preference]/[goal] — preference-class
  agent:           'exempt',
  // ages, but not event-bound
  semantic:        'slow',
  project:         'slow',
  // event-shaped
  episodic:        'full',
  working:         'full',
  session_summary: 'full',
  insight:         'full',
  plan:            'full',
};

export function decayClassFor(type?: string | null): DecayClass {
  if (!type) return 'full';
  return DECAY_CLASS_BY_TYPE[type] ?? 'full';
}

/**
 * Is `type` a category this system actually models? DECAY_CLASS_BY_TYPE is the
 * single source of truth: a type absent from it lands in 'full' via decayClassFor's
 * fallback — the safe direction, but the stored string is then decoration rather
 * than a modelled category, and nothing surfaces that.
 *
 * Write boundaries use this to normalise unrecognised types instead of
 * accumulating them silently. Measured 2026-09-30 on 81,602 live rows: 42 rows
 * across 9 unmapped types — decision(13), correction(8), strategic(8),
 * reference(5), conceptual(2), infrastructure(2), recommendation(2), advice(1),
 * philosophical(1). All conclusion-shaped, which is why 'insight' is the
 * normalisation target (and 'insight' is itself 'full', so coercion never
 * promotes a row toward immortality).
 */
export function isKnownMemoryType(type?: string | null): boolean {
  return !!type && Object.prototype.hasOwnProperty.call(DECAY_CLASS_BY_TYPE, type);
}

/** Half-life in days, or null when the type is exempt from decay entirely. */
export function halfLifeDaysFor(type?: string | null): number | null {
  switch (decayClassFor(type)) {
    case 'exempt': return null;
    case 'slow':   return SLOW_HALF_LIFE_DAYS;
    default:       return FULL_HALF_LIFE_DAYS;
  }
}

// Observability: an unparseable created_at means we cannot determine age and
// decay falls back to 1.0 — which is EXACTLY the silent failure this change
// exists to fix (match_memories omitted created_at, so every row scored as
// brand new). Returning 1 is the safe direction, but it must never be silent
// again: `src/diagnostics/memory-check.ts` asserts on this counter (WARN) so a
// silent D1a regression is detectable. Note it is per-process and monotonic —
// it is a smoke-test signal, not a live gauge.
let _unresolvedAgeCount = 0;
export function getUnresolvedAgeCount(): number { return _unresolvedAgeCount; }
export function resetUnresolvedAgeCount(): void { _unresolvedAgeCount = 0; }

/**
 * Time-decay multiplier applied at retrieval time.
 *
 * Anchored on `created_at` ONLY (gate D2). It deliberately does NOT consider
 * `last_accessed`: `memory-retriever.ts` touches every returned hit, and that
 * retrieval is AUTOMATIC on every turn (preinject). So a `last_accessed` bump
 * is not evidence of usefulness — it only means the row was once semantically
 * near something. Anchoring on it made retrieval re-animate what it should
 * bury, so anything retrieved once stopped ageing and became immortal.
 *
 * A memory's age is a property of the memory. It must not be mutable by the
 * act of reading it.
 */
export function timeDecayMultiplier(createdAtIso: string | null, type?: string | null): number {
  const halfLife = halfLifeDaysFor(type);
  if (halfLife === null) return 1;                     // time-invariant type
  const ref = new Date(createdAtIso ?? '').getTime();
  if (!Number.isFinite(ref)) { _unresolvedAgeCount++; return 1; }
  const ageDays = (Date.now() - ref) / 86_400_000;
  if (ageDays <= 0) return 1;
  return Math.pow(0.5, ageDays / halfLife);
}

/**
 * Effective rank score combining stored salience/importance with decay.
 *
 * Decay is applied to BOTH terms (gate D6). Previously only `salience` decayed,
 * so `importance * 0.4` was time-invariant and a 3-month-old importance=0.9
 * memory kept 0.36 of its score forever even once decay worked.
 *
 * `last_accessed` is accepted for call-site compatibility and deliberately
 * ignored — see timeDecayMultiplier.
 */
export function rankScore(opts: {
  salience:       number;
  importance:     number;
  created_at:     string;
  last_accessed?: string | null;
  type?:          string | null;
}): number {
  const decay = timeDecayMultiplier(opts.created_at, opts.type);
  return clamp01(opts.salience * 0.6 * decay + opts.importance * 0.4 * decay);
}

// ── Lexical relevance (D5) ───────────────────────────────────────────────────
// WHY THIS EXISTS: the vector pass scores `0.6*similarity + 0.4*baseline`, but
// the lexical pass historically scored `1.0*baseline` — NO query-relevance term
// at all. Both were then merged and sorted on the same list. Those are
// incomparable scales: a keyword hit with high stored salience and a
// decay-exempt type mathematically outranks a strong semantic match, which is
// exactly the "relevance isn't ranked right" symptom.
//
// The stores DO compute relevance and then discard it:
//   • sqlite FTS branch ORDERs BY bm25 but SELECTs only `mi.*` — the rank is
//     never returned, and the retriever's re-sort destroys that ordering.
//   • sqlite LIKE fallback orders by salience/importance — no relevance.
//   • supabase filters by Postgres FTS then orders by SALIENCE only (no
//     ts_rank) — on the live backend the lexical pass is a pure popularity
//     contest among rows that happen to match.
// Surfacing a real rank means changing the store interface AND adding a
// supabase RPC (PostgREST can't project ts_rank through .textSearch). That's a
// migration. This computes relevance in-process instead: backend-agnostic,
// no schema change, and uniform across all three paths above.

const LEX_STOPWORDS = new Set([
  'the','and','for','are','but','not','you','your','with','this','that','from',
  'have','has','had','was','were','what','when','where','which','who','how',
  'why','can','will','would','should','could','did','does','done','about',
  'into','than','then','they','them','there','their','been','being','its',
]);

/** Cheap suffix normaliser. FTS5 and Postgres `websearch` both STEM; a raw
 *  token comparison would score a legitimately-stemmed match at 0 relevance
 *  and bury it. This closes the common cases; LEXICAL_MATCH_FLOOR covers the
 *  rest. */
function lexStem(t: string): string {
  let s = t;
  if      (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed'))  s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  // Undo consonant doubling introduced by -ing/-ed: running -> runn -> run.
  // Without this the two sides never converge and a real match scores 0.
  if (s.length > 3 && /([bdfglmnprt])\1$/.test(s)) s = s.slice(0, -1);
  // Collapse a trailing 'e' LAST so both sides land on the same stem:
  // caches -> cache -> cach, and cache -> cach. Stripping 'es' directly would
  // give cach vs cache and silently miss.
  if (s.length > 3 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}

export function lexTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const raw of (s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).slice(0, 200)) {
    if (LEX_STOPWORDS.has(raw)) continue;
    out.add(lexStem(raw));
  }
  return out;
}

// A row returned by the lexical pass ALREADY matched the store's FTS query.
// That match is itself evidence of relevance, so relevance can never be 0 —
// otherwise stemming/synonym matches our tokenizer misses would be buried
// below unrelated high-salience rows, trading one ranking bug for another.
export const LEXICAL_MATCH_FLOOR = 0.35;
// Title hits are the strongest lexical signal, so they get their own weight in
// the relevance sum: body coverage carries (1 - this), title coverage carries
// this. A body-only perfect match therefore tops out below a title match,
// which is the intended ordering.
export const LEXICAL_TITLE_BOOST = 0.25;

/**
 * Query-relevance for a lexically-matched row, on the SAME 0..1 scale as
 * cosine similarity so `0.6*relevance + 0.4*baseline` is directly comparable
 * to the vector pass's blend.
 *
 * Coverage (|Q∩T| / |Q|), NOT Jaccard: Jaccard penalises long summaries — a
 * detailed row that fully answers the query would score LOW purely for having
 * more tokens than the query. Coverage asks the right question: how much of
 * what was asked does this row actually contain.
 */
export function lexicalRelevanceFor(
  q: Set<string>,
  row: { title: string; summary?: string | null; tags?: string | null },
): number {
  // Caller MUST have checked q.size > 0. With no query tokens relevance is
  // UNKNOWABLE, not zero — and returning any number here would be wrong in
  // both directions (0 buries every lexical hit; 1 inflates them to >=0.6 via
  // the blend, ABOVE most vector hits). The caller skips blending entirely in
  // that case and falls back to baseline-only, i.e. pre-D5 behaviour.
  if (q.size === 0) return LEXICAL_MATCH_FLOOR;

  const titleTok = lexTokens(row.title ?? '');
  const bodyTok  = lexTokens(`${row.summary ?? ''} ${row.tags ?? ''}`);

  let bodyHits = 0, titleHits = 0;
  for (const t of q) {
    if (titleTok.has(t)) { titleHits++; bodyHits++; continue; }
    if (bodyTok.has(t))  bodyHits++;
  }

  const coverage  = bodyHits  / q.size;
  const titleCov  = titleHits / q.size;
  // WEIGHTED SUM, not `coverage * (1 + boost*titleCov)` clamped to 1. The
  // multiplicative form is dead exactly where it matters most: at full
  // coverage it yields 1.25, clamps to 1, and becomes indistinguishable from
  // a body-only match — so the title signal vanished for every strong hit.
  // This form is bounded by construction and monotonic in BOTH terms.
  const rel = (1 - LEXICAL_TITLE_BOOST) * coverage + LEXICAL_TITLE_BOOST * titleCov;
  return clamp01(Math.max(LEXICAL_MATCH_FLOOR, rel));
}

/** Convenience wrapper: tokenises the query per call. The hot path uses
 *  lexicalRelevanceFor() with tokens hoisted out of the row loop — otherwise
 *  the query is re-tokenised once per hit. */
export function lexicalRelevance(
  query: string,
  row: { title: string; summary?: string | null; tags?: string | null },
): number {
  return lexicalRelevanceFor(lexTokens(query), row);
}

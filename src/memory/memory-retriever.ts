import { touchMemoryAccess, type MemoryIndexRow } from './memory-service';
import { mmrSelect } from './memory-diversity';
import { getMemoryStore } from './memory-store';
import { embedText } from './embeddings';
import { rankScore, clamp01, lexTokens, lexicalRelevanceFor } from './memory-scorer';
import { rerank, rerankEnabled } from '../system/reranker';
import { logger } from '../utils/logger';

// ── Types ────────────────────────────────────────────────────────────────────

export type RetrievalSource = 'sqlite' | 'supabase';

export interface RetrievalHit {
  source:   RetrievalSource;
  type:     string;
  title:    string;
  summary:  string;
  score:    number;             // composite 0–1
  agent_id?: string | null;
  memory_id?: string;
  /**
   * Present ONLY on a superseded row surfaced by a history-mode query (vault
   * integrity P0, change 3). Absent on every normal hit, so this costs zero
   * tokens on the default path — which is why it is an optional named field
   * rather than a widened row (see the note below).
   */
  status?: 'superseded';
  /**
   * True when this hit's score is a cross-encoder logit (min-max normalised to
   * [0,1]) rather than the composite. Sole consumer: the preinject floor in
   * memory-tools.ts, which must NOT re-apply the composite floor to a pool the
   * reranker already gated at logit scale — double-gating reintroduces the
   * domain-offset starvation RAG_RERANK_MEMORY_MINSCORE exists to prevent
   * (/shared/rerank-ab/RESULTS.md, Finding 1).
   */
  reranked?: boolean;
  // NOTE: there is deliberately NO per-hit `raw` DB row here. It used to carry
  // a full memory_index row per hit and had ZERO consumers anywhere in src/
  // (grep-verified 2026-09-26) while `search_memory` is COMPRESSION_EXEMPT —
  // its output reaches the model byte-identical. 20 hits x a full row was the
  // single largest slice of an ~11.7k-token memory call. Do not re-add it
  // without a consumer; add explicit named fields instead.
}

export interface RetrieveOptions {
  query:     string;
  limit?:    number;            // overall cap, default 20
  agentId?:  string | null;
  sessionId?: string | null;
}

export interface CategorizedRetrieval {
  query:       string;
  total:       number;
  memory:      RetrievalHit[];     // episodic + semantic + working
  procedures:  RetrievalHit[];     // procedural
  insights:    RetrievalHit[];     // insight + semantic-as-rule
  preferences: RetrievalHit[];     // preference
  raw:         RetrievalHit[];     // full ranked list (IN-PROCESS ONLY — see AgentFacingRetrieval)
}

/**
 * Agent-facing projection of CategorizedRetrieval — what `search_memory`
 * actually returns to the model.
 *
 * WHY THIS EXISTS: `search_memory` is in COMPRESSION_EXEMPT_TOOLS, so its
 * result reaches the model byte-identical — no rtk/lite/headroom engine ever
 * touches it. Payload SHAPE is therefore the only lever on its token cost.
 *
 * `raw` is the full ranked list, and categorize()'s switch has a `default`
 * branch, so every hit already appears in exactly one of the four category
 * arrays. The union of the four IS raw (pinned by an invariant test). Emitting
 * both duplicates the entire result set for zero added information.
 *
 * `raw` REMAINS on CategorizedRetrieval for in-process callers that need the
 * ranked ordering (context-compactor.ts, diagnostics/memory-check.ts). It is
 * dropped only here, at the tool boundary.
 */
export interface AgentFacingRetrieval {
  query:       string;
  total:       number;
  memory:      RetrievalHit[];
  procedures:  RetrievalHit[];
  insights:    RetrievalHit[];
  preferences: RetrievalHit[];
}

/** Strip the duplicated ranked list before the result crosses to the model. */
export function toAgentFacing(r: CategorizedRetrieval): AgentFacingRetrieval {
  const { raw: _raw, ...lean } = r;
  return lean;
}

// ── Source: the active MemoryStore (sqlite or supabase) ──────────────────────

function rowToHit(
  r: MemoryIndexRow & { similarity?: number },
  source: RetrievalSource,
  scoreOverride?: number,
): RetrievalHit {
  return {
    // D5 — was hardcoded 'sqlite' regardless of the active backend, which
    // mislabelled every Supabase result and actively obstructed diagnosis.
    source,
    type:      r.type,
    title:     r.title,
    summary:   r.summary ?? '',
    score:     scoreOverride ?? rankScore({
      salience:      r.salience,
      importance:    r.importance,
      created_at:    r.created_at,
      type:          r.type,
    }),
    agent_id:   r.agent_id,
    memory_id:  r.id,
  };
}

/**
 * Resolve the score of a row BOTH retrieval passes returned.
 *
 * Exported solely so this rule is testable. It is one comparison, but it is a
 * rule that cannot be observed from the outside: whichever way it resolves,
 * `searchStore` still returns a full, plausibly-ordered list of real memories.
 * There is no empty result, no throw, no log — the only symptom of getting it
 * wrong is that the right answer sits a few places lower, which is exactly how
 * the discard it replaced survived a green test suite. Pin it directly.
 *
 * Keeps `prior` (the vector-pass hit) and raises only its score: that object
 * carries `similarity`, which the lexical row does not, so rebuilding it from
 * the lexical row would silently drop the field. Never mutates `prior`.
 *
 * max(), not a corroboration bonus: both blends are 0.6*relevance +
 * 0.4*baseline over the SAME baseline, so they differ only in their relevance
 * term and are directly comparable — max is "strongest evidence of relevance
 * wins". Rewarding agreement between the passes would be a new ranking POLICY,
 * not a bug fix, and it has not been measured.
 */
export function combineProvenance(prior: RetrievalHit, candidateScore: number): RetrievalHit {
  return candidateScore > prior.score ? { ...prior, score: candidateScore } : prior;
}

/**
 * Two-pass recall over the active store:
 *   1. Vector pass — `store.matchByVector` returns rows with raw cosine ≥ 0.30;
 *      each is blended with the salience/importance/recency baseline (0.6/0.4).
 *   2. Lexical pass — `store.searchMemoryIndex` (FTS) adds exact/legacy hits,
 *      blended 0.6/0.4 against query relevance (D5) using the SAME shape as
 *      the vector pass. Before D5 this pass scored `1.0*baseline` with no
 *      relevance term, so a popular keyword hit outranked a strong semantic
 *      match once the two lists were merged.
 * Merged + de-duplicated by memory id, sorted by composite score.
 */
// D3 — soft affinity, NOT a hard filter. A hard agent filter would regress
// deliberately-shared knowledge: the system explicitly tells agents to "prefer
// reusing existing procedures over re-deriving them" (memory-tools.ts), and
// procedures/preferences are frequently agent-agnostic. Hard-filtering would
// trade one regression for another. A bounded multiplicative boost lets a
// same-agent memory outrank an equally-similar foreign one without making
// cross-agent recall impossible.
export const AGENT_AFFINITY_BOOST   = 0.15;

/**
 * Minimum query length that still earns a vector pass.
 *
 * 1, not 0: embedText() trims first and rejects `length < minChars`, so 1 still
 * short-circuits a blank/whitespace-only query without an API call, while any
 * real keyword gets embedded. Same value the KB and doc-RAG query paths use.
 */
export const QUERY_MIN_CHARS = 1;

// NOTE (gate finding): session affinity is PLUMBING-ONLY today. No production
// caller of retrieve() passes sessionId — memory-tools.ts (x2) and
// context-compactor.ts pass agentId only — so this boost is currently inert by
// default rather than active. It is built and unit-tested, not wired.
// Trap for whoever wires it: _buildMemoryContextBlockInner memoises on a
// `agentId:query` cache key. Passing sessionId WITHOUT adding it to that key
// would serve one session's recall block to another. Fix the key first.
export const SESSION_AFFINITY_BOOST = 0.10;

export function affinityMultiplier(
  row: { agent_id: string | null; session_id: string | null },
  opts?: { agentId?: string | null; sessionId?: string | null },
): number {
  let m = 1;
  if (opts?.agentId   && row.agent_id   === opts.agentId)   m += AGENT_AFFINITY_BOOST;
  if (opts?.sessionId && row.session_id === opts.sessionId) m += SESSION_AFFINITY_BOOST;
  return m;
}

/* ──────────────────────── supersede exclusion (P0 change 3) ──────────────── */

/**
 * Queries that WANT the retired rows. A fixed bug must not resurface as an open
 * one on a normal question, but "has this ever broken before" is a legitimate
 * question whose answer is exactly the superseded history.
 *
 * Word-boundary matched. `was .* ever` is phrase-matched rather than keyed on a
 * bare "was", which would make half of all English history-mode.
 */
const HISTORY_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bhistory\b/i, /\bhistorical\b/i, /\btimeline\b/i, /\bpreviously\b/i,
  /\bused to\b/i, /\bwas\s+(?:this|that|it)\s+ever\b/i, /\bever\s+been\b/i,
  /\bsuperseded\b/i, /\bbefore the fix\b/i,
]);

export function isHistoryQuery(query: string): boolean {
  const q = query ?? '';
  return HISTORY_PATTERNS.some((re) => re.test(q));
}

/**
 * Superseded ids, cached briefly.
 *
 * A supersede is a rare, deliberate event (a fix landing), so this set is tiny
 * and nearly static — but recall runs on every turn, and an extra round-trip
 * per turn to re-read a handful of ids would be pure waste. 60s is short enough
 * that a freshly-landed supersede takes effect within a minute, which is well
 * inside the window that matters for "the bug is fixed, stop telling people it
 * is open".
 *
 * Fails OPEN by construction: the adapters return [] when the column does not
 * exist, so an un-migrated instance gets un-filtered recall rather than empty
 * recall. Degraded, never dark.
 */
const SUPERSEDED_CACHE_TTL_MS = 60_000;
const SUPERSEDED_FETCH_LIMIT  = 5_000;
let _supersededCache: { ids: Set<string>; ts: number } | null = null;

async function supersededIds(store: Awaited<ReturnType<typeof getMemoryStore>>): Promise<Set<string>> {
  if (_supersededCache && Date.now() - _supersededCache.ts < SUPERSEDED_CACHE_TTL_MS) {
    return _supersededCache.ids;
  }
  try {
    const ids = new Set(await store.listSupersededIds(SUPERSEDED_FETCH_LIMIT));
    _supersededCache = { ids, ts: Date.now() };
    return ids;
  } catch {
    // Never let the exclusion filter be the reason recall fails.
    return _supersededCache?.ids ?? new Set<string>();
  }
}

/** Test seam / post-supersede invalidation. */
export function resetSupersededCache(): void { _supersededCache = null; }

/**
 * Drop (or, in history mode, label) superseded hits.
 *
 * Mutates `merged` in place and returns the number of hits affected. Pure apart
 * from that — exported because this is the behaviour the spec's test plan pins,
 * and the alternative (driving it through `retrieve()`) needs a live store, an
 * embedding provider and process-wide module state, which is how a test ends up
 * asserting on its own mocks instead of on the filter.
 */
export function applySupersedeFilter(
  merged: Map<string, RetrievalHit>,
  retired: Set<string>,
  history: boolean,
): number {
  if (retired.size === 0) return 0;
  let touched = 0;
  for (const [id, hit] of merged) {
    if (!retired.has(id)) continue;
    touched++;
    // History mode KEEPS the row but LABELS it, so a caller asking about the
    // past can tell "this was true once" from "this is true now". The label is
    // the point — an unlabelled superseded row in a history answer is the same
    // confusion as one in a normal answer.
    if (history) merged.set(id, { ...hit, status: 'superseded' });
    else merged.delete(id);
  }
  return touched;
}

/* ─────────────── cross-encoder rerank stage (A/B-measured 2026-11-02) ─────── */

/**
 * Rerank stage insertion point, per the ordering pin in
 * memory-integrity.test.ts: supersede filter → composite rank → THIS → MMR → cap.
 */
// Upper bound on how many candidates are sent to the cross-encoder. The
// service serialises under concurrency (0.7s single → 7.3s at 6 workers,
// measured 2026-11-02), so the pool is deliberately bounded; the tail beyond
// this cap is discarded rather than rescored.
export const RERANK_POOL_MAX = 150;
// Floor on the fetched pool while the reranker is enabled. The harness that
// calibrated RAG_RERANK_MEMORY_MINSCORE used 50-row pools; with the preinject
// limit of 3, limit*mmrPoolFactor would fetch only 9, and a 9-row pool cannot
// reproduce the measured +2-queries-covered recall gain.
const RERANK_POOL_MIN = 50;

/**
 * Rescore `ranked` with the cross-encoder and rewrite it IN PLACE.
 *
 * Evidence: /shared/rerank-ab/RESULTS.md (Oracle, live 81.5k-row corpus, 92
 * blind-labelled pairs). Reranking beat the production composite on precision
 * AND recall simultaneously (85.0%/13-of-15 vs 80.6%/11-of-15) — something a
 * relevance floor fundamentally cannot do, because it scores query-document
 * relevance rather than topic similarity.
 *
 * On success, `ranked` becomes the floor survivors in reranked order, each hit
 * carrying a min-max NORMALISED logit in [0,1] and `reranked: true`.
 * Normalisation is mandatory, not cosmetic: mmrSelect's diversity term spans
 * at most (1-lambda)=0.1 (memory-diversity.ts:160), which only bites when
 * relevance scores live on the same [0,1] scale — raw logits span ~[-11,+11]
 * and would silently degrade MMR to a plain slice with every test still green.
 *
 * On ANY failure (disabled / down / timeout / malformed — rerank() fails soft
 * and returns reranked:false) `ranked` is left completely untouched, so the
 * composite path and its floors are byte-identical to pre-rerank behaviour.
 * The same abstention applies to TOTAL DISAGREEMENT: if every logit falls
 * below the floor the stage abstains rather than annihilate the pool (see the
 * guard below). NEVER throws.
 *
 * The document text is title + summary: memory_index rows carry no full-text
 * content field, so this is the same text the harness rescore consumed.
 */
export interface RerankTrustGate {
  /**
   * Abstain when the best RAW logit in the pool falls below this. Distinct
   * from the admission floor: that one decides which rows are good enough,
   * this one decides whether the model's opinion is worth acting on at all.
   */
  minTop1: number;
  /** false = SHADOW: log the decision, keep the rerank result. */
  enforce: boolean;
}

export async function rerankMemoryPool(
  query: string,
  ranked: RetrievalHit[],
  minScore: number,
  /** Omitted = gate absent entirely (not merely unarmed): nothing logged, nothing evaluated. */
  trust?: RerankTrustGate,
): Promise<void> {
  const pool = ranked.slice(0, RERANK_POOL_MAX);
  if (pool.length === 0) return;
  const { items, reranked } = await rerank(
    query,
    pool.map((h, i) => ({ id: String(i), text: `${h.title}\n${h.summary}` })),
    pool.length,
  );
  if (!reranked) return;

  // Raw-logit shape, measured over EVERY returned item (not just survivors) so
  // it stays defined in the abstain case, where `kept` is empty and the normal
  // `span` is 0 for the uninformative reason. `rawBand` separates the two very
  // different reasons a pool can fail the floor:
  //   - collapsed band  → the model produced NO signal (terse/ambiguous query,
  //     or no genuinely matching row in the pool). Abstaining is correct.
  //   - wide band, low top1 → the model has a clear negative opinion.
  // Live measurement 2026-11-20 (/shared/rerank-guard/probe.sh, 14 probes
  // against the production service and corpus): the two were perfectly
  // separated — every zero-survivor pool had band <= 3.4, and every pool
  // containing a genuine match had band >= 6.3 AND at least one survivor,
  // including a 1-of-9 case (band 14.4, top1 +3.06) where the single survivor
  // was the one correct row. That is WHY `survivors.length === 0` is a
  // sufficient abstain trigger and a minimum-survivor floor is NOT wanted: a
  // min-3 rule would have abstained on that 1-of-9 pool and re-admitted the 8
  // irrelevant rows the reranker had correctly rejected. Logging the band lets
  // production confirm that invariant on real traffic, or show the exception.
  const rawScores = items.map(it => it.score).filter(s => Number.isFinite(s));
  const rawTop1 = rawScores.length ? Math.max(...rawScores) : NaN;
  const rawBand = rawScores.length ? rawTop1 - Math.min(...rawScores) : NaN;

  // PURE filter. Nothing below this point may mutate a hit until every
  // abstain path has been passed: `h.score`/`h.reranked` are written in the
  // survivor map, and a hit that has been normalised AND marked reranked
  // bypasses the composite 0.58 preinject floor (memory-tools.ts). Mutating
  // before an abstain would therefore leave composite MEMBERSHIP with
  // rerank-scale SCORES and the composite floor disarmed — strictly worse
  // than either path. Keep the mutation after the last `return`.
  const kept = items.filter(it => Number.isFinite(it.score) && it.score >= minScore);
  // Fail-open on total disagreement (reverses the 2026-11-02 "gate may say
  // nothing" pin; see memory-rerank.test.ts): when EVERY logit falls below
  // the floor, abstain — do NOT splice the pool to zero. The composite path
  // admitted these rows one stage earlier; annihilating them here means one
  // off-distribution query, terse claim, or domain-offset corpus (RESULTS.md
  // Finding 1) silently wipes an agent's ENTIRE recall downstream of this
  // call — and the splice also discards the never-rescored beyond-cap tail,
  // making the empty case strictly worse. A floor is a safety net, and a
  // safety net that deletes recall when its input disagrees is a second
  // defect, not a stricter version of the first (passesRelevanceFloor, same
  // file). Survivors keep their gate semantics: partial disagreement still
  // tightens, only total disagreement abstains.
  if (kept.length === 0) {
    logger.warn('memory: rerank floor emptied the pool — abstaining, keeping composite order', {
      pool: pool.length, minScore,
      rawTop1: round2(rawTop1), rawBand: round2(rawBand),
      shape: bandShape(rawScores.length, rawBand),
    });
    return;
  }

  // ── TRUST GATE (shadow by default) ───────────────────────────────────────
  // `kept.length === 0` above is ALGEBRAICALLY the same test as
  // `rawTop1 < minScore` — a survivor is by definition a row that cleared the
  // floor. So the abstain guard already keys on top-1; it just borrows the
  // ADMISSION floor (-8) as its CONFIDENCE threshold, and -8 is far too
  // permissive to be one. That single coupling is the remaining defect.
  //
  // Measured on 360 production-sized healthy events (pool>=20, 7 days):
  //   rawTop1 > 0  → 194 turns, keep 42.2 of 53.0 on average (ORDERING, good)
  //   rawTop1 <= 0 → 166 turns, keep 22.2 of 45.6 (CULLING half the pool)
  // and 26 turns kept <=3 rows of 39-100 with top1 between -1.12 and -7.86 —
  // i.e. we deleted up to 49 composite-admitted rows to keep a single row the
  // model itself scored negatively. Those outcomes are decided by noise
  // inside one logit (six one-survivor turns at -6.94..-7.86 against a -8
  // floor), which is not a relevance judgement.
  //
  // Threshold swept against the same 360 events (abstained turns / turns that
  // were keeping >=50% of the pool and would lose their tightening):
  //   0.0 → 45.8% / 81      -2.0 → 33.6% / 53      -5.0 → 15.3% / 14
  //   -6.5 → 6.4% / 2       -7.0 → 4.4% / 0
  // -7.0 is the loosest value that recovers the one-survivor cluster while
  // costing ZERO turns that were tightening healthily, so it is the default.
  // Do NOT raise it toward 0 chasing the top-1<=0 population: the domain
  // offset is real (narrative genuine matches land near -1.9, RESULTS.md
  // Finding 1), so -2 would abstain on a third of ALL traffic and
  // disproportionately on the narrative and 3D agents.
  //
  // DEFAULT IS SHADOW. This reverses a recommendation I made twice on this
  // surface from too little data (min-3 survivors, then a -2 top1 floor —
  // both wrong by the measurement above), so it logs its decision and does
  // not act until `enforce` is set deliberately.
  const distrusted = trust !== undefined && Number.isFinite(rawTop1) && rawTop1 < trust.minTop1;
  if (distrusted) {
    logger.warn(
      trust!.enforce
        ? 'memory: rerank top1 below trust floor — abstaining, keeping composite order'
        : 'memory: rerank top1 below trust floor — SHADOW only, keeping rerank result',
      {
        pool: pool.length, minScore, trustMinTop1: trust!.minTop1, enforce: trust!.enforce,
        rawTop1: round2(rawTop1), rawBand: round2(rawBand),
        // Recall this gate would protect (shadow) / did protect (enforce).
        wouldKeep: kept.length, wouldDrop: pool.length - kept.length,
      },
    );
    if (trust!.enforce) return;
  }

  // Mutation starts here — past every `return`.
  const lo = Math.min(...kept.map(it => it.score));
  const span = Math.max(...kept.map(it => it.score)) - lo;
  const survivors = kept.map(it => {
    const h = pool[Number(it.id)];
    // Single survivor (span 0) is the top hit of a one-item pool: 1, not 0.
    h.score = span > 0 ? (it.score - lo) / span : 1;
    h.reranked = true;
    return h;
  });
  // Replace the whole pool: floor survivors in rerank order, beyond-cap tail
  // dropped (it was never rescored).
  // Observability for the HEALTHY path. Without this, a working reranker and a
  // silently-degraded one are indistinguishable from outside the process: the
  // stage ran for 7 days in production emitting nothing at all, which is why
  // the pool-annihilation bug above survived that long. `dropped` is the
  // recall the floor removed on this turn — the number to watch.
  logger.debug('memory: rerank tightened the pool', {
    pool: pool.length, kept: survivors.length, dropped: pool.length - survivors.length,
    minScore, rawTop1: round2(rawTop1), rawBand: round2(rawBand),
    // Present only when the trust gate disagreed and was in shadow: lets a
    // single query separate "gate never fired" from "gate fired, unarmed".
    ...(distrusted ? { trustShadowDistrust: true } : {}),
  });
  ranked.splice(0, ranked.length, ...survivors);
}

/**
 * Band (logits) at or below which the cross-encoder is treated as having
 * produced no signal.
 *
 * HEURISTIC, not a measured separator. The 14-probe calibration showed clean
 * bimodality (every zero-survivor pool <=3.4, every matching pool >=6.3), but
 * 29 production abstentions spread CONTINUOUSLY from 0.28 to 3.43 with no gap,
 * so this boundary now slices through the middle of one cluster rather than
 * between two. Band is therefore a log-only diagnostic and is deliberately NOT
 * a decision input anywhere; the discriminator that survived production scale
 * is top-1 polarity (see the trust gate above). Do not promote this constant
 * into a branch that changes what gets injected.
 */
const COLLAPSED_BAND_LOGITS = 3.4;

/**
 * Diagnosis label for an abstention. Separated out because the no-scores case
 * is NOT a clear negative: with zero finite logits `rawBand` is NaN, and
 * `NaN <= 3.4` is false, so an inlined comparison silently reports the one
 * shape the label exists to distinguish as its opposite.
 */
function bandShape(finiteCount: number, rawBand: number): 'no-scores' | 'no-signal' | 'clear-negative' {
  if (finiteCount === 0) return 'no-scores';
  return rawBand <= COLLAPSED_BAND_LOGITS ? 'no-signal' : 'clear-negative';
}

/** NaN-safe 2dp round for log payloads — JSON.stringify turns NaN into null, which reads as "absent". */
function round2(n: number): number | null {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/* ─────────────── relevance-term admission floor (dilution P0, change 2) ───── */

/**
 * Does this candidate's QUERY-RELEVANCE term clear the admission floor?
 *
 * The structural fix named in config.ts since 2026-10-08: the composite is
 * `0.6*relevance + 0.4*baseline`, and for the ~29% of the corpus whose type is
 * decay-exempt that baseline NEVER fades — so popularity alone contributes up
 * to 0.4 and a barely-topical row (relevance ~0.30) clears the 0.58 composite
 * floor on salience/importance it earned for some unrelated reason. Flooring
 * the RELEVANCE term instead means popularity may still ORDER admitted rows but
 * can never ADMIT one.
 *
 * Exported for tests, mirroring applySupersedeFilter's precedent: pure, so it
 * is pinnable without a live store or an embedding provider. Note that the unit
 * test of this function is NOT sufficient on its own — it cannot observe
 * whether searchStore actually applies the result, and it cannot observe
 * whether the filter runs BEFORE the blend (post-blend is the one placement
 * that reproduces the whole defect, since the blend is where popularity enters).
 * memory-retrieval-dilution.test.ts pins both of those separately.
 *
 * `relevance === null` means UNKNOWABLE, not zero, and returns true — fail
 * OPEN. The only caller that passes null is the lexical baseline-only fallback
 * (blank / stopword-only / punctuation query, qTokens empty), where
 * memory-scorer.ts:255-259 is explicit that fabricating a number is wrong in
 * both directions. Dropping those candidates would turn an unparseable query
 * from "degraded ranking" into "no results", which is a worse failure than the
 * one this floor fixes. NaN/Infinity take the same path: a floor is a safety
 * net, and a safety net that deletes recall when its input is malformed is a
 * second defect, not a stricter version of the first.
 */
export function passesRelevanceFloor(
  relevance: number | null,
  floor: number,
): boolean {
  if (!(floor > 0)) return true;                              // disabled / NaN floor
  if (relevance === null || !Number.isFinite(relevance)) return true;  // unknowable
  return relevance >= floor;
}

async function searchStore(
  query: string,
  limit: number,
  opts?: { agentId?: string | null; sessionId?: string | null },
  // Optional side channel: collects the FULL store row for every candidate seen.
  // RetrievalHit deliberately carries no raw row — 20 full rows was the single
  // largest slice of an ~11.7k-token agent memory call, and search_memory is
  // compression-exempt. The dashboard needs those rows (importance, salience,
  // tags, created_at) but is not token-constrained, so it opts in here instead
  // of the hit shape being widened for everybody. retrieve() passes nothing, so
  // the agent path is byte-identical to before.
  rowSink?: Map<string, MemoryIndexRow>,
): Promise<RetrievalHit[]> {
  const store = await getMemoryStore();
  const { config } = await import('../config');
  const source: RetrievalSource = config.memory.backend === 'supabase' ? 'supabase' : 'sqlite';
  const merged = new Map<string, RetrievalHit>();

  // D7 — over-fetch so MMR has something to choose BETWEEN. Both passes below
  // fetch poolSize, not limit; the extra candidates are discarded by the
  // selection step at the bottom and never reach the caller, so the per-hit
  // access-timestamp write in retrieve() stays bounded by `limit` and this does
  // not inflate the write load.
  // Rerank stage: while the cross-encoder is enabled the pool also gets a
  // hard floor (RERANK_POOL_MIN) — the harness that calibrated the logit floor
  // used 50-row pools, and limit*mmrPoolFactor with a preinject limit of 3
  // would fetch only 9.
  const poolSize = Math.max(limit, limit * config.memory.mmrPoolFactor, rerankEnabled() ? RERANK_POOL_MIN : 0);

  // QUERY_MIN_CHARS, not config.embeddings.minChars. That config value
  // (MEMORY_EMBEDDING_MIN_CHARS, default 30) is a WRITE-side guard: don't spend an
  // embedding call on a memory too short to carry meaning. Applying it to a SEARCH
  // query silently disabled the entire vector pass for every query under 30 chars —
  // which is nearly all of them, because memory-tools.ts tells agents to pass
  // "2-8 keywords".
  //
  // Measured on the live 81,644-row corpus (2026-10-01), before/after:
  //   "OpenRouter spend audit"       (22c)  0 vector hits -> 20  (best sim 0.683)
  //   "Bumblebee GPU hardware specs" (28c)  0 vector hits -> 20  (best sim 0.705)
  //   "dream cycle prune"            (17c)  0 vector hits -> 20  (best sim 0.548)
  // 98.2% of the corpus (80,210 rows) carries an embedding, so this was a dead
  // ~600 MB HNSW index: "hybrid" search was degrading to keyword-only FTS.
  //
  // Every OTHER query-side caller in the tree already passes an explicit low
  // floor — doc-rag.ts:199/567/658 and kb-search.ts:8/25 all pass 1. This call
  // site was the sole omission. memory-vector-recall.test.ts pins that.
  // Dilution P0 change 2 — relevance floor. Read ONCE for the whole call so
  // both passes provably use the same value: re-reading the getter per
  // candidate would let a mid-call env change floor the vector pass and not the
  // lexical one, and the two passes being on one scale is the house rule the
  // blend symmetry below depends on.
  const relevanceFloor = config.memory.relevanceFloor;
  let flooredOut = 0;

  const queryEmb = await embedText(query, QUERY_MIN_CHARS);
  if (queryEmb) {
    const hits = await store.matchByVector(Array.from(queryEmb.vector), poolSize);
    for (const row of hits) {
      // Dilution P0 change 2 — PRE-BLEND, and the position is the fix. Cosine
      // is defined for every row the index returned, so relevance is always
      // known on this pass and the floor is unconditional. Skipping here (not
      // after the blend) is what stops a popular decay-exempt row from being
      // ADMITTED by its 0.4*baseline alone; a post-blend floor would still see
      // the popularity it exists to discount. Skipped rows never enter
      // `merged`, so they also never reach rowSink, MMR, or retrieve()'s
      // touchMemoryAccess loop — the D2 invariant that reading must not age a
      // row is strengthened, not weakened.
      if (!passesRelevanceFloor(row.similarity, relevanceFloor)) { flooredOut++; continue; }
      const baseline = rankScore({ salience: row.salience, importance: row.importance, created_at: row.created_at, type: row.type });
      const blended  = clamp01((0.6 * row.similarity + 0.4 * baseline) * affinityMultiplier(row, opts));
      merged.set(row.id, rowToHit(row, source, blended));
      rowSink?.set(row.id, row);
    }
  }

  const lexical = await store.searchMemoryIndex(query, poolSize);
  // D5 — hoisted out of the loop: re-tokenising the query per hit is pure waste.
  // Empty set (blank / stopword-only / punctuation query) means relevance is
  // unknowable, so we fall back to the pre-D5 baseline-only score rather than
  // invent a number. That matters on sqlite: a query FTS can't parse falls
  // through to `LIKE '%%'`, which matches EVERY row — blending a fabricated
  // relevance there would promote arbitrary high-salience rows.
  const lexRelOn = config.memory.lexicalRelevanceEnabled;
  const qTokens  = lexRelOn ? lexTokens(query) : new Set<string>();
  const blendLex = lexRelOn && qTokens.size > 0;
  for (const r of lexical) {
    // Dilution P0 change 2 — same floor, same pre-blend position, so the two
    // passes stay on one scale (that symmetry is the premise of the merge
    // below). `blendLex === false` means the query produced no tokens, where
    // relevance is UNKNOWABLE rather than zero — pass null and the floor fails
    // OPEN. Fabricating a 0 here would be the harsher reading the spec's §10 Q2
    // rejected: it would turn a query FTS cannot parse from "degraded ranking"
    // into "no results at all", on a sqlite path where `LIKE '%%'` matches
    // every row. A floor that empties recall when its input is unknowable is a
    // second defect, not a stricter first one.
    const lexRel = blendLex ? lexicalRelevanceFor(qTokens, r) : null;
    if (!passesRelevanceFloor(lexRel, relevanceFloor)) { flooredOut++; continue; }
    const base = rankScore({ salience: r.salience, importance: r.importance, created_at: r.created_at, type: r.type });
    // Same 0.6/0.4 shape as the vector pass above — that symmetry is the whole
    // point: the two passes are merged and sorted on one list below, so their
    // scores have to mean the same thing.
    // Reuses `lexRel` from the floor check above rather than recomputing it.
    // Not just to save a call: the value the floor admitted on and the value
    // the blend scores on MUST be the same number, or the gate and the score
    // are reasoning about different relevance.
    const scored = lexRel !== null
      ? clamp01((0.6 * lexRel + 0.4 * base) * affinityMultiplier(r, opts))
      : clamp01(base * affinityMultiplier(r, opts));

    // D6 — DUAL-PROVENANCE: keep the STRONGER of the two blends, don't discard
    // the lexical one.
    //
    // This was `if (merged.has(r.id)) continue;` — first-writer-wins, and the
    // vector pass always writes first, so a memory found by BOTH passes was
    // pinned to its vector blend and its (often higher) lexical blend was
    // thrown away. Harmless while the vector pass was dead (6ace468a: the query
    // inherited the write-side embedding floor, so `merged` was empty here and
    // this branch never fired). Restoring the vector pass activated it, and it
    // DEMOTED exactly the hits with the most evidence behind them.
    //
    // Measured on the live 81,655-row corpus, 27 ground-truth probes (2026-10-01):
    //   recall@1  first-writer-wins (broken vector pass) 0.407
    //   recall@1  first-writer-wins (live vector pass)   0.259   <- the regression
    //   recall@1  max-blend (this)                       0.556
    // So max-blend beats BOTH predecessors; it is not a trade against the
    // recall@20 gain (0.852 -> 0.889) that restoring the vector pass bought.
    //
    // max(), not a dual-provenance bonus: both blends are 0.6*relevance +
    // 0.4*baseline over the SAME baseline, so they differ only in their
    // relevance term and are directly comparable — max is "strongest evidence
    // of relevance wins". Rewarding agreement between the passes would be a new
    // ranking POLICY, not a bug fix, and it has not been measured.
    //
    rowSink?.set(r.id, r);
    const prior = merged.get(r.id);
    if (prior) {
      merged.set(r.id, combineProvenance(prior, scored));
      continue;
    }
    merged.set(r.id, rowToHit(r, source, scored));
  }

  // ── P0 change 3: supersede exclusion ──────────────────────────────────────
  //
  // Applied to the MERGED set, before ranking and before MMR selection. That
  // position matters: filtering after selection would let a superseded row
  // consume one of the `limit` slots and then vanish, silently returning fewer
  // results than asked for — and on a top-1 question, returning nothing at all
  // where a live answer existed one rank down.
  //
  // Both passes are covered here, which is the whole reason this lives in the
  // retriever rather than in the supabase RPC: the lexical pass never goes
  // through match_memories, and sqlite never goes through it at all.
  if (config.memory.supersedeExclude && merged.size > 0) {
    applySupersedeFilter(merged, await supersededIds(store), isHistoryQuery(query));
  }

  // Dilution P0 change 2 — §9 step 3 asks for this counter so the floor can be
  // confirmed ARMED from logs after a restart, rather than inferred from a
  // config value that may not be the one the process loaded. Debug level: this
  // fires on every turn the floor drops anything, which is most of them.
  if (flooredOut > 0) {
    logger.debug('memory: relevance floor dropped candidates', {
      query: query.slice(0, 60), floored: flooredOut, kept: merged.size, floor: relevanceFloor,
    });
  }

  // D7 — relevance order first (that stays the contract), then diversify the
  // SELECTION. mmrSelect pins rank 1 and never re-sorts, so the top hit is
  // identical to what a plain slice would have returned; only the slots behind
  // it change, and only to drop restatements of something already emitted.
  const ranked = Array.from(merged.values()).sort((a, b) => b.score - a.score);
  // Cross-encoder rerank stage. Inserted strictly BETWEEN composite ranking
  // and MMR selection (the ordering pin in memory-integrity.test.ts asserts
  // filter < rank < mmrSelect on this file's source): it replaces the ranked
  // pool with logit-floor survivors carrying normalised scores, and MMR then
  // diversifies THAT. Fail-soft: on reranker outage ranked is unchanged.
  await rerankMemoryPool(query, ranked, config.memory.rerankMinScore, {
    minTop1: config.memory.rerankTrustMinTop1,
    enforce: config.memory.rerankTrustEnforce,
  });
  return mmrSelect(ranked, limit, config.memory.mmrLambda);
}

/**
 * Hybrid search WITHOUT the access-timestamp side effect.
 *
 * Same vector+lexical fusion and same MMR selection an agent gets — so the
 * dashboard shows what the agent would see, which is the only way browsing is
 * diagnostically useful. The difference is that retrieve() marks every returned
 * hit as accessed, and `last_accessed` feeds salience and decay. A human
 * paging through the Memory tab would otherwise silently promote whatever they
 * happened to look at, and the UI's own search would become a ranking input.
 * Browsing must not rewrite the thing being browsed.
 */
export async function searchMemoriesReadOnly(
  query: string,
  limit = 50,
): Promise<Array<MemoryIndexRow & { score: number }>> {
  const capped = Math.max(1, Math.min(limit, 500));
  const rows = new Map<string, MemoryIndexRow>();
  const hits = await searchStore(query, capped, undefined, rows);
  // Preserve the ranked order the fusion + MMR produced; drop any hit whose row
  // did not survive the sink (cannot happen today — every hit is created FROM a
  // row — but a future pass that synthesises hits should not crash the UI).
  return hits.flatMap(h => {
    const row = h.memory_id ? rows.get(h.memory_id) : undefined;
    return row ? [{ ...row, score: h.score }] : [];
  });
}

// ── Public retrieve() ────────────────────────────────────────────────────────

export async function retrieve(opts: RetrieveOptions): Promise<CategorizedRetrieval> {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const ranked = await searchStore(opts.query, limit, { agentId: opts.agentId, sessionId: opts.sessionId });

  // M5 — bumps `last_accessed`, NOT salience (the old comment was wrong). Post-D2
  // this is an inert usage statistic: `last_accessed` no longer feeds the decay
  // anchor, so touching a row can no longer make it immortal. Retained as a stat.
  for (const hit of ranked) {
    if (hit.memory_id) void touchMemoryAccess(hit.memory_id).catch(() => { /* best-effort */ });
  }

  return categorize(opts.query, ranked);
}

/**
 * Exported for the invariant test ONLY.
 *
 * toAgentFacing() drops `raw` on the premise that the union of the four
 * category arrays IS `raw` — which holds only because the switch below has a
 * `default` branch that catches every unrecognised type. If someone adds a
 * `case` that breaks WITHOUT pushing, hits silently vanish from the model's
 * view. memory-payload.test.ts pins that.
 */
export function categorize(query: string, ranked: RetrievalHit[]): CategorizedRetrieval {
  const memory:      RetrievalHit[] = [];
  const procedures:  RetrievalHit[] = [];
  const insights:    RetrievalHit[] = [];
  const preferences: RetrievalHit[] = [];
  for (const h of ranked) {
    switch (h.type) {
      case 'procedural':
      case 'procedure':
        procedures.push(h); break;
      case 'insight':
      case 'semantic':
        insights.push(h); break;
      case 'preference':
        preferences.push(h); break;
      default:
        memory.push(h);
    }
  }
  return { query, total: ranked.length, memory, procedures, insights, preferences, raw: ranked };
}

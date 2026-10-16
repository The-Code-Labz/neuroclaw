/**
 * Retrieval diversity — Maximal Marginal Relevance over the fused candidate pool.
 *
 * WHY THIS EXISTS
 * ---------------
 * Retrieval was pure relevance-sort-then-slice. When a fact has been restated N
 * times in the corpus (which is the normal steady state — the extractor writes
 * one memory per assistant turn and the same fact recurs across turns), all N
 * restatements score almost identically, so they occupy N consecutive slots.
 * The agent then receives the same fact N times and N-1 other facts never arrive.
 *
 * Measured on the live corpus (Jibril, 2026-10-15, 25 realistic agent queries):
 *   top-20   median 18/20 distinct facts, p10 13/20, worst 9/20 (one 7-slot cluster)
 *   top-5    median 5/5 distinct,         worst  4 of 5 slots eaten by ONE fact
 *
 * The top-20 case is tail-heavy and survivable. The top-5 case is not: small-limit
 * callers are the ones whose results go straight into an agent's context, so a
 * 4-of-5 crowd-out is 80% of that agent's memory budget spent on one fact.
 *
 * DESIGN
 * ------
 * Greedy MMR: repeatedly pick the candidate maximising
 *     lambda * relevance  -  (1 - lambda) * maxSimilarityToAlreadySelected
 *
 * Two deliberate choices, both of which cost diversity and buy correctness:
 *
 *  1. RANK 1 IS PINNED. The single most relevant hit is always emitted first and
 *     is never subject to the penalty. MMR's whole failure mode is demoting the
 *     right answer to make room for variety, and we have already been burned by
 *     exactly that shape — a lexical near-miss outranking the correct hardware
 *     memory (see memory-retriever.ts D6). Diversity is a tie-breaker among
 *     comparable candidates, never a reason to lose the answer.
 *
 *  2. LAMBDA DEFAULTS HIGH (0.9). Swept {0.5..0.9} against the live corpus:
 *     diversity saturates at lambda >= 0.8, so anything lower buys no additional
 *     distinct facts and only adds demotion risk. At lambda 0.5 the true best hit
 *     left the top-20 entirely. 0.9 is the point where the gain is already fully
 *     realised and the cost is still near zero.
 *
 * SIMILARITY SIGNAL
 * -----------------
 * Token-set Jaccard over title+summary, NOT cosine. The fused pool does not carry
 * embeddings: `match_memories` (the pgvector RPC) returns id/type/title/summary/
 * tags/importance/salience/agent_id/session_id/last_accessed/similarity and no
 * vector, and the lexical pass never had one. Computing cosine here would mean an
 * extra fetch of ~60 x 1536 floats on every search — roughly 900 KB on a path with
 * a ~750 ms budget — so the cheap signal is tried first and is held to the same
 * target the cosine calibration set. memory-diversity.test.ts pins the behaviour;
 * if a future measurement shows Jaccard missing semantically-identical-but-
 * lexically-different restatements at a rate that matters, the escape hatch is to
 * add an embedding batch-fetch and swap `similarity` below — the MMR loop itself
 * does not care which metric it is handed.
 */

/** Jaccard >= this means "these two are the same fact".
 *
 *  Validated, not assumed (Jibril, 2026-10-15): 90 sampled pairs judged by hand
 *  across three similarity bands came back 87% / 93% / 100% genuine restatements,
 *  with 1 of 90 genuinely-distinct. The boundary is held one notch tight rather
 *  than loose because selection below uses single-link reasoning, where a too-low
 *  threshold chains unrelated facts together through a shared intermediate.
 *
 *  Kept numerically aligned with the nightly dedupe pass (DEDUPE_JACCARD in
 *  dream-cycle), which calls the same concept "same fact" on the same corpus.
 *  They are allowed to diverge — merging is destructive and ranking is not — but
 *  a silent divergence would be a bug, so any change here should state why.
 */
export const SAME_FACT_JACCARD = 0.65;

/** Relevance weight. 1.0 == plain relevance sort (MMR disabled in effect).
 *
 *  LAMBDA CEILING — the property that makes 0.9 safe, and worth stating because
 *  it is not obvious from the formula. The diversity term is bounded by
 *  (1 - lambda) * 1, so at lambda=0.9 the largest penalty any candidate can take
 *  is 0.10. MMR therefore cannot reorder two candidates whose relevance scores
 *  differ by more than 0.10 — relevance simply wins.
 *
 *  That is exactly the behaviour we want, and it is why the feature is both
 *  effective and low-risk: restatements of one fact score within a hair of each
 *  other (that is what makes them crowd), so they sit inside the ceiling and get
 *  spread out; a genuinely more-relevant hit sits outside it and is untouchable.
 *  Lowering lambda widens that window and starts trading away correct answers —
 *  measured at lambda=0.5, the true best hit left the top-20 entirely. */
export const DEFAULT_MMR_LAMBDA = 0.9;

/** Over-fetch multiple. MMR can only reorder what it is given, so a pool equal to
 *  the output limit makes it a no-op. Latency is flat out to limit=200 (the
 *  candidate pool saturates around 46 hits), so over-fetching is effectively free.
 *  3x keeps us inside the saturation point for the common limit=20 case. */
export const DEFAULT_POOL_FACTOR = 3;

const TOKEN_RE = /[a-z0-9_.+-]{3,}/g;

/** Lowercased token set over the text that identifies a memory. */
export function diversityTokens(title: string, summary?: string | null): Set<string> {
  const text = `${title ?? ''} ${summary ?? ''}`.toLowerCase();
  return new Set(text.match(TOKEN_RE) ?? []);
}

/** Jaccard overlap. Two empty sets are treated as MAXIMALLY similar (1), not
 *  minimally (0 / NaN): a memory with no usable tokens carries no distinguishing
 *  information, so emitting several of them is the crowd-out this module exists
 *  to prevent. Returning 0 would instead mark them all mutually diverse and let
 *  them flood the result — the precise opposite of correct. */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (large.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Minimal shape MMR needs. Deliberately structural, not the RetrievalHit import:
 *  keeps this module free of retriever types so it stays unit-testable in isolation. */
export interface DiversityCandidate {
  score:    number;
  title:    string;
  summary?: string | null;
}

/**
 * Greedy MMR selection.
 *
 * Returns at most `limit` items, in emission order. Rank 1 of the input (by the
 * caller's existing sort) is always emitted first. Input is NOT mutated.
 *
 * `lambda >= 1` short-circuits to a plain prefix slice, so the feature can be
 * turned fully off by configuration without taking a different code path — the
 * disabled behaviour is then provably identical to the pre-MMR behaviour.
 */
export function mmrSelect<T extends DiversityCandidate>(
  candidates: readonly T[],
  limit: number,
  lambda: number = DEFAULT_MMR_LAMBDA,
): T[] {
  if (limit <= 0) return [];
  if (candidates.length <= 1 || lambda >= 1) return candidates.slice(0, limit);

  // Rank order is the caller's contract; do not re-sort, only select.
  const pool = candidates.slice();
  const toks = pool.map(c => diversityTokens(c.title, c.summary));

  const selected: T[] = [pool[0]];
  const selectedToks: Set<string>[] = [toks[0]];
  const taken = new Set<number>([0]);

  while (selected.length < limit && taken.size < pool.length) {
    let bestIdx = -1;
    let bestVal = -Infinity;

    for (let i = 0; i < pool.length; i++) {
      if (taken.has(i)) continue;
      let maxSim = 0;
      for (const s of selectedToks) {
        const sim = jaccard(toks[i], s);
        if (sim > maxSim) maxSim = sim;
        if (maxSim >= 1) break;
      }
      const val = lambda * pool[i].score - (1 - lambda) * maxSim;
      // Strict > keeps the original relevance order as the tie-break, so equal-value
      // candidates resolve deterministically to the better-ranked one.
      if (val > bestVal) { bestVal = val; bestIdx = i; }
    }

    if (bestIdx < 0) break;
    taken.add(bestIdx);
    selected.push(pool[bestIdx]);
    selectedToks.push(toks[bestIdx]);
  }

  return selected;
}

/** Number of distinct fact-clusters in a result set, by single-link clustering at
 *  SAME_FACT_JACCARD. This is the metric the crowding measurement is expressed in;
 *  exported so tests and diagnostics score the shipped definition rather than
 *  re-implementing a subtly different one. */
export function distinctFactCount(items: readonly DiversityCandidate[]): number {
  if (items.length === 0) return 0;
  const toks = items.map(i => diversityTokens(i.title, i.summary));
  const parent = toks.map((_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let i = 0; i < toks.length; i++) {
    for (let j = i + 1; j < toks.length; j++) {
      if (jaccard(toks[i], toks[j]) >= SAME_FACT_JACCARD) {
        const a = find(i), b = find(j);
        if (a !== b) parent[a] = b;
      }
    }
  }
  return new Set(toks.map((_, i) => find(i))).size;
}

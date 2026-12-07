/**
 * memory-recall-probe.ts — recall/dilution measurement harness.
 * Spec: docs/specs/2026-10-28-memory-retrieval-dilution-p0.md §3 (change 1).
 *
 *   npx tsx scripts/memory-recall-probe.ts
 *   npx tsx scripts/memory-recall-probe.ts --floor 0.36 --cap 1
 *   npx tsx scripts/memory-recall-probe.ts --sweep                # floor sweep
 *   npx tsx scripts/memory-recall-probe.ts --verify-production    # anti-drift check
 *   npx tsx scripts/memory-recall-probe.ts --limit 6              # fewer queries (smoke)
 *
 * WHAT IT MEASURES. Retrieval dilution is a RANKING failure, not a storage
 * failure: the right memory is in the vault the whole time and something
 * irrelevant outranks it. So nothing here asserts "a memory exists" — it
 * measures where the right one LANDS, and how much of the injected block is
 * spent on rows that are merely popular.
 *
 * ── READ-ONLY BY CONSTRUCTION ──
 * This harness never calls `retrieve()`. retrieve() fires touchMemoryAccess()
 * on every returned hit, so probing through it would stamp `last_accessed` on
 * a few thousand rows and make the measurement instrument a write to the thing
 * being measured. It composes the same primitives searchStore composes
 * (matchByVector / searchMemoryIndex / rankScore / lexicalRelevanceFor /
 * affinityMultiplier / mmrSelect) and nothing else. No store mutation, no
 * write_vault_note, no indexMemory.
 *
 * ── THE A/B METHODOLOGY PIN (A.S.A.G.I) ──
 * The vault grows strictly monotonically — ~73 new decay-exempt rows a night
 * from the dream cycle alone. A baseline measured tonight and a with-fixes
 * number measured tomorrow compare two different populations, so the diff is
 * corpus growth plus the fix, inseparably. This harness therefore fetches each
 * query's candidate set ONCE and derives BOTH arms from that single fetch, in
 * one invocation. Not "back to back" — literally the same rows, the same
 * similarities, the same salience values. The arms differ only by the floor and
 * cap constants applied to identical inputs, which is the only form of this
 * comparison that isolates the change.
 *
 * ── WHY IT RE-EXPRESSES THE BLEND (and how that is kept honest) ──
 * searchStore() does not expose per-candidate relevance terms, and the
 * relevance-term histogram is the entire basis for choosing the floor's
 * default — so the harness has to see inside the passes. The cost is a second
 * copy of two blend expressions, which could drift from production. Two
 * guards: (a) every scoring input is the PRODUCTION exported function, never a
 * local reimplementation — including `passesRelevanceFloor` and
 * `applyExemptCap` themselves, so the harness measures the shipped filters and
 * not a lookalike; (b) `--verify-production` re-runs each query through the
 * real `searchMemoriesReadOnly()` (which is searchStore, minus the access
 * stamp) and reports top-5 rank agreement with this harness's baseline arm.
 * Agreement below ~0.9 means the blend here has drifted and the numbers below
 * are not measuring production. Run it whenever the retriever changes.
 */
import 'dotenv/config';
import { config } from '../src/config';
import { getMemoryStore } from '../src/memory/memory-store';
import { embedText } from '../src/memory/embeddings';
import {
  rankScore, clamp01, lexTokens, lexicalRelevanceFor, decayClassFor,
} from '../src/memory/memory-scorer';
import {
  QUERY_MIN_CHARS, affinityMultiplier, passesRelevanceFloor,
  isHistoryQuery, applySupersedeFilter, combineProvenance,
  searchMemoriesReadOnly, categorize, rerankMemoryPool,
  type RetrievalHit, type RetrievalSource,
} from '../src/memory/memory-retriever';
import { rerankEnabled, rerankAvailability } from '../src/system/reranker';
import { applyExemptCap } from '../src/memory/memory-tools';
import {
  mmrSelect, diversityTokens, jaccard, SAME_FACT_JACCARD,
} from '../src/memory/memory-diversity';
import type { MemoryIndexRow } from '../src/memory/memory-service';
import { PROBE_SET_VERSION, GROUND_TRUTH, JUNK_QUERIES } from '../src/memory/memory-recall-probe-set';

/* ──────────────────────────────── candidate model ────────────────────────── */

/** One candidate as the passes saw it, with its relevance term kept VISIBLE. */
interface Candidate {
  row:       MemoryIndexRow;
  /** 'vector' | 'lexical' | 'both' — provenance of the admitted score. */
  passes:    Set<'vector' | 'lexical'>;
  similarity: number | null;   // vector-pass relevance term (cosine)
  lexRel:     number | null;   // lexical-pass relevance term; null = UNKNOWABLE
  baseline:   number;          // rankScore — decayed salience/importance
}

/** Everything one query's two passes produced, fetched exactly once. */
interface Snapshot {
  query:      string;
  candidates: Map<string, Candidate>;
  history:    boolean;
  lexBlended: boolean;         // false => lexical relevance unknowable this query
  vectorRan:  boolean;
}

async function snapshot(
  store: Awaited<ReturnType<typeof getMemoryStore>>,
  query: string,
  poolSize: number,
): Promise<Snapshot> {
  const candidates = new Map<string, Candidate>();

  const queryEmb = await embedText(query, QUERY_MIN_CHARS);
  if (queryEmb) {
    for (const row of await store.matchByVector(Array.from(queryEmb.vector), poolSize)) {
      candidates.set(row.id, {
        row,
        passes:     new Set(['vector']),
        similarity: row.similarity,
        lexRel:     null,
        baseline:   rankScore({ salience: row.salience, importance: row.importance, created_at: row.created_at, type: row.type }),
      });
    }
  }

  const lexRelOn = config.memory.lexicalRelevanceEnabled;
  const qTokens  = lexRelOn ? lexTokens(query) : new Set<string>();
  const blendLex = lexRelOn && qTokens.size > 0;
  for (const r of await store.searchMemoryIndex(query, poolSize)) {
    const lexRel = blendLex ? lexicalRelevanceFor(qTokens, r) : null;
    const prior  = candidates.get(r.id);
    if (prior) {
      prior.passes.add('lexical');
      prior.lexRel = lexRel;
      continue;
    }
    candidates.set(r.id, {
      row:        r,
      passes:     new Set(['lexical']),
      similarity: null,
      lexRel,
      baseline:   rankScore({ salience: r.salience, importance: r.importance, created_at: r.created_at, type: r.type }),
    });
  }

  return {
    query,
    candidates,
    history:    isHistoryQuery(query),
    lexBlended: blendLex,
    vectorRan:  !!queryEmb,
  };
}

/* ─────────────────────────── block diversity metric ──────────────────────── */

/**
 * Distinct FACTS in an emitted block, not distinct ROWS.
 *
 * WHY THIS AXIS EXISTS. Every pre-existing metric here is relevance-shaped:
 * block recall asks "did the answer appear ANYWHERE in the block", and junk
 * counting asks "did an irrelevant row get in". Both are structurally blind to
 * the failure actually observed on live traffic (2026-11-26, 8-slot block):
 * seven of eight lines were restatements of the same fact. Those lines are not
 * junk — they are highly relevant and nearly worthless, so they score as a
 * clean block on every axis above while the marginal slots bought no new
 * information. Widening the budget without this number is unfalsifiable.
 *
 * SINGLE-LINK, deliberately, and matching memory-diversity.ts: the module's
 * selection reasons about "is this near anything already chosen", so counting
 * with complete-link here would report a different cluster count than the
 * mechanism under test produces. Same SAME_FACT_JACCARD threshold for the same
 * reason — a locally-defined constant would measure a different definition of
 * "same fact" than the code being measured, which is the fixture-asserting-on-
 * its-own-normalizer defect shape.
 */
function distinctFacts(lines: Array<{ title: string; summary?: string | null }>): number {
  const toks = lines.map(l => diversityTokens(l.title, l.summary));
  const seen = new Array(toks.length).fill(false);
  let clusters = 0;
  for (let i = 0; i < toks.length; i++) {
    if (seen[i]) continue;
    clusters++;
    // BFS the single-link component so A~B~C counts once even when A!~C.
    const queue = [i];
    seen[i] = true;
    while (queue.length) {
      const cur = queue.pop()!;
      for (let j = 0; j < toks.length; j++) {
        if (seen[j]) continue;
        if (jaccard(toks[cur], toks[j]) >= SAME_FACT_JACCARD) { seen[j] = true; queue.push(j); }
      }
    }
  }
  return clusters;
}

/** Size of the largest same-fact cluster — the crowd-out magnitude. A block of
 *  8 lines with 2 distinct facts could be 4+4 or 7+1, and those are very
 *  different harms; the mean alone hides which one is happening. */
function largestCluster(lines: Array<{ title: string; summary?: string | null }>): number {
  const toks = lines.map(l => diversityTokens(l.title, l.summary));
  const seen = new Array(toks.length).fill(false);
  let worst = 0;
  for (let i = 0; i < toks.length; i++) {
    if (seen[i]) continue;
    const queue = [i];
    seen[i] = true;
    let size = 0;
    while (queue.length) {
      const cur = queue.pop()!;
      size++;
      for (let j = 0; j < toks.length; j++) {
        if (seen[j]) continue;
        if (jaccard(toks[cur], toks[j]) >= SAME_FACT_JACCARD) { seen[j] = true; queue.push(j); }
      }
    }
    worst = Math.max(worst, size);
  }
  return worst;
}

/* ────────────────────────────── arm evaluation ───────────────────────────── */

interface Arm {
  label: string;
  floor: number;
  cap:   number;
  /** MMR relevance weight. Omitted = use the deployed config value.
   *
   *  Per-ARM rather than env for the same reason floor/cap are: every arm must
   *  run against ONE candidate snapshot inside ONE process, so a process-wide
   *  env read cannot express two lambdas. lambda=1 short-circuits mmrSelect to
   *  a plain prefix slice (memory-diversity.ts:138), which is the true MMR-OFF
   *  control — not merely a high lambda. */
  lambda?: number;
}

interface ArmResult {
  /** Final ranked hits, exactly as searchStore would return them. */
  hits: RetrievalHit[];
  /** Candidates the relevance floor refused, by pass. */
  floored: { vector: number; lexical: number };
  /** Preinject block as memory-tools would compose it, post-minScore+cap. */
  block: { lines: RetrievalHit[]; exemptDropped: number };
}

/**
 * Re-expression of searchStore()'s merge for one arm.
 *
 * Mirrors memory-retriever.ts searchStore() line for line: blend each pass at
 * 0.6*relevance + 0.4*baseline times affinity, keep the STRONGER blend for a
 * dual-provenance row via combineProvenance(), drop superseded, MMR-select.
 * The ONLY addition is the passesRelevanceFloor() gate, applied pre-blend in
 * both passes — the position that matters, since the blend is where the
 * baseline term enters and a post-blend floor would let popularity carry the
 * row it is supposed to stop.
 */
/**
 * Memo for the cross-encoder stage.
 *
 * rerankMemoryPool() is a PURE function of (query, ordered pool identity): the
 * service is a deterministic cross-encoder with no sampling, so re-sending the
 * same pool for the same query cannot produce a different order. Several of the
 * report sections below re-evaluate the SAME (snapshot, arm) pair — the junk
 * per-pass provenance loop and the anti-drift check both do — and without this
 * the sweep would make ~250 CPU rerank calls instead of ~90. Keyed on the pool's
 * id sequence, so any arm whose relevance floor changed the pool gets its own
 * genuine call; identical pools legitimately share one.
 */
interface RerankMemoEntry { id: string; score: number; reranked?: boolean }
const rerankMemo = new Map<string, RerankMemoEntry[]>();

async function rerankArmPool(query: string, ranked: RetrievalHit[]): Promise<void> {
  if (!rerankEnabled() || ranked.length === 0) return;
  const key = `${query}\u0000${ranked.map(h => h.memory_id ?? h.title).join('\u0001')}`;
  const cached = rerankMemo.get(key);
  if (cached) {
    // Replay: rerankMemoryPool REPLACES the pool, so a faithful replay has to
    // restore both the order and the per-hit score/flag it wrote.
    const byKey = new Map(ranked.map(h => [h.memory_id ?? h.title, h]));
    const replayed: RetrievalHit[] = [];
    for (const c of cached) {
      const h = byKey.get(c.id);
      if (!h) continue;
      h.score = c.score;
      if (c.reranked) h.reranked = true;
      replayed.push(h);
    }
    ranked.length = 0;
    ranked.push(...replayed);
    return;
  }
  await rerankMemoryPool(query, ranked, config.memory.rerankMinScore, {
    minTop1: config.memory.rerankTrustMinTop1,
    enforce: config.memory.rerankTrustEnforce,
  });
  rerankMemo.set(key, ranked.map(h => ({
    id: h.memory_id ?? h.title, score: h.score, reranked: h.reranked,
  })));
}

async function evaluateArm(
  snap: Snapshot,
  arm: Arm,
  retired: Set<string>,
  limit: number,
  source: RetrievalSource,
): Promise<ArmResult> {
  const merged  = new Map<string, RetrievalHit>();
  const floored = { vector: 0, lexical: 0 };

  const toHit = (c: Candidate, score: number): RetrievalHit => ({
    source,
    type:      c.row.type,
    title:     c.row.title,
    summary:   c.row.summary ?? '',
    score,
    agent_id:  c.row.agent_id,
    memory_id: c.row.id,
  });

  // Vector pass — relevance is ALWAYS known here (cosine is defined for every
  // candidate the index returned), so the floor is unconditional.
  for (const c of snap.candidates.values()) {
    if (!c.passes.has('vector') || c.similarity === null) continue;
    if (!passesRelevanceFloor(c.similarity, arm.floor)) { floored.vector++; continue; }
    merged.set(c.row.id, toHit(c, clamp01((0.6 * c.similarity + 0.4 * c.baseline) * affinityMultiplier(c.row))));
  }

  // Lexical pass — c.lexRel === null is the baseline-only fallback, where
  // relevance is UNKNOWABLE and the floor fails OPEN by design.
  for (const c of snap.candidates.values()) {
    if (!c.passes.has('lexical')) continue;
    if (!passesRelevanceFloor(c.lexRel, arm.floor)) { floored.lexical++; continue; }
    const scored = c.lexRel !== null
      ? clamp01((0.6 * c.lexRel + 0.4 * c.baseline) * affinityMultiplier(c.row))
      : clamp01(c.baseline * affinityMultiplier(c.row));
    const prior = merged.get(c.row.id);
    merged.set(c.row.id, prior ? combineProvenance(prior, scored) : toHit(c, scored));
  }

  if (config.memory.supersedeExclude && merged.size > 0) {
    applySupersedeFilter(merged, retired, snap.history);
  }

  const ranked = Array.from(merged.values()).sort((a, b) => b.score - a.score);
  // Cross-encoder rerank stage — landed in searchStore() 2026-11-02, four days
  // after this harness was written, and its absence was the whole 26.7% drift.
  // POSITION IS LOAD-BEARING: strictly between composite ranking and
  // mmrSelect(), exactly as memory-retriever.ts:718 has it. It MUTATES `ranked`
  // in place (replacing the pool with logit-floor survivors in rerank order,
  // each carrying a normalised score and reranked:true), so both selections
  // below derive from the reranked pool — which is also what production does,
  // since RERANK_POOL_MIN floors both call sites' fetch at 50 rows.
  await rerankArmPool(snap.query, ranked);
  // Both selections take the ARM's lambda so a lambda sweep varies the one
  // thing under test. Undefined falls back to the deployed value, so every
  // non-sweep run still reports what production does.
  const armLambda = arm.lambda ?? config.memory.mmrLambda;
  const hits   = mmrSelect(ranked, limit, armLambda);

  // ── preinject block composition (memory-tools.ts) ──
  // Ranking is only half the dilution story; the block is what the model sees.
  // Reproduces the real pipeline: retrieve(limit=preinjectMax) -> categorize ->
  // minScore filter -> exempt cap. Scoring the cap against the top-`limit`
  // slice instead would measure a block nobody is ever shown.
  const injected  = mmrSelect(ranked, config.memory.preinjectMax, armLambda);
  const cat       = categorize(snap.query, injected);
  // THIRD DRIFT (2026-11-26): the composite floor is no longer one value.
  // memory-tools.ts selects preinjectMinScoreRerankUp when rerankAvailability()
  // is 'live' and falls back to preinjectMinScore otherwise. Reading the flat
  // key alone re-drifts the harness the moment the reranker is up — which is
  // the normal state, i.e. it would mismeasure every healthy run. Sampled AFTER
  // rerankArmPool above, exactly as production samples it after retrieve().
  const rerankAvail = rerankAvailability();
  const flatFloor = Number.isFinite(config.memory.preinjectMinScore) ? config.memory.preinjectMinScore : 0;
  const upFloor   = config.memory.preinjectMinScoreRerankUp;
  const minScore  = rerankAvail === 'live' && Number.isFinite(upFloor)
    ? Math.max(upFloor, flatFloor)
    : flatFloor;
  // Group order is memory-tools.ts's, because the cap's tie-breaking sees this
  // order and a different one would silently pick a different survivor.
  const grouped   = [...cat.procedures, ...cat.insights, ...cat.preferences, ...cat.memory];
  // Second drift: memory-tools.ts:198 exempts reranked rows from the composite
  // floor, because a reranked score is a min-max normalised LOGIT and the floor
  // is calibrated on the 0..1 composite scale. Double-gating across two scales
  // is the domain-offset starvation RAG_RERANK_MEMORY_MINSCORE already prevents
  // upstream. Without this clause the harness floors rows production injects.
  const survivors = minScore > 0
    ? grouped.filter(h => (h as RetrievalHit).reranked === true || (h.score ?? 1) >= minScore)
    : grouped;
  const capped    = applyExemptCap(survivors, arm.cap, decayClassFor);

  return { hits, floored, block: { lines: capped.kept, exemptDropped: capped.dropped } };
}

/* ─────────────────────────────── metrics ─────────────────────────────────── */

const hitsExpected = (hits: RetrievalHit[], expect: readonly string[], k: number): boolean =>
  hits.slice(0, k).some(h => expect.some(e => h.title.toLowerCase().includes(e.toLowerCase())));

/** 0.05-wide buckets over [0,1]; prints as a compact table row. */
function histogram(values: number[]): string {
  if (values.length === 0) return '_(no candidates)_';
  const buckets = new Array(20).fill(0);
  for (const v of values) buckets[Math.min(19, Math.max(0, Math.floor(clamp01(v) * 20)))]++;
  return buckets
    .map((n, i) => (n > 0 ? `${(i * 0.05).toFixed(2)}–${((i + 1) * 0.05).toFixed(2)}: ${n}` : null))
    .filter(Boolean)
    .join(', ');
}

const pct = (n: number, d: number) => (d === 0 ? '—' : `${((n / d) * 100).toFixed(1)}%`);
const f3  = (n: number) => (Number.isFinite(n) ? n.toFixed(3) : '—');

/* ──────────────────────────────── report ────────────────────────────────── */

interface Tally {
  queries:        number;
  recall1:        number;
  recall5:        number;
  junkAdmitted:   number;   // junk hits >= composite preinject floor
  junkMaxScore:   number;
  junkQueriesHit: number;
  /**
   * Does the INJECTED BLOCK still carry the right answer?
   *
   * recall@1/@5 above are measured on the retrieve() list, which the exempt cap
   * cannot touch — the cap only edits block composition. Reporting "recall
   * unchanged" as evidence that the cap is safe would therefore be a vacuous
   * claim about a metric structurally blind to it, the same defect shape as the
   * echo-guard fixture that asserted on its own normalizer. This is the cap's
   * own recall axis: an expected title surviving into the emitted block.
   */
  blockRecall:    number;
  exemptTop3:     number;
  exemptTop5:     number;
  top3Slots:      number;
  top5Slots:      number;
  blockLines:     number;
  blockExempt:    number;
  blockExemptDropped: number;
  flooredVector:  number;
  flooredLexical: number;
  queriesEmptied: number;  // ground-truth queries whose block went to zero lines
  /** Sum of distinct same-fact clusters per emitted block (see distinctFacts). */
  blockDistinct:  number;
  /** Sum of each block's largest cluster, and the single worst seen. */
  blockWorstSum:  number;
  blockWorstMax:  number;
  /** Blocks carrying at least one 3+ line restatement cluster. */
  blocksCrowded:  number;
}

const newTally = (): Tally => ({
  queries: 0, recall1: 0, recall5: 0, junkAdmitted: 0, junkMaxScore: 0, junkQueriesHit: 0, blockRecall: 0,
  blockDistinct: 0, blockWorstSum: 0, blockWorstMax: 0, blocksCrowded: 0,
  exemptTop3: 0, exemptTop5: 0, top3Slots: 0, top5Slots: 0, blockLines: 0, blockExempt: 0,
  blockExemptDropped: 0, flooredVector: 0, flooredLexical: 0, queriesEmptied: 0,
});

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const has = (name: string) => argv.includes(`--${name}`);

  // CLI overrides, NOT env: the two arms must differ inside one process against
  // one snapshot, so the fix values cannot come from a process-wide env read.
  // Default to the live config so `--sweep`-free runs report what is deployed.
  const floorArg  = parseFloat(flag('floor') ?? '');
  const capArg    = parseInt(flag('cap') ?? '', 10);
  const fixFloor  = Number.isFinite(floorArg) ? floorArg : (config.memory.relevanceFloor || 0.36);
  const fixCap    = Number.isFinite(capArg)   ? capArg   : (config.memory.preinjectExemptMax || 1);
  const qLimit    = parseInt(flag('limit') ?? '', 10);
  const retrieveLimit = 20;

  const gt   = Number.isFinite(qLimit) ? GROUND_TRUTH.slice(0, qLimit) : GROUND_TRUTH;
  const junk = Number.isFinite(qLimit) ? JUNK_QUERIES.slice(0, qLimit) : JUNK_QUERIES;

  const store    = await getMemoryStore();
  const source: RetrievalSource = config.memory.backend === 'supabase' ? 'supabase' : 'sqlite';
  const poolSize = Math.max(retrieveLimit, retrieveLimit * config.memory.mmrPoolFactor);
  const retired  = new Set(await store.listSupersededIds(5000).catch(() => [] as string[]));

  const arms: Arm[] = has('lambda-sweep')
    ? [
        // lambda=1 is MMR fully OFF (plain prefix slice), which is the control
        // the 0.9 default must be measured against — not another lambda value.
        //
        // PASS `--floor 0 --cap 0` TO MEASURE WHAT IS DEPLOYED. These arms
        // inherit fixFloor/fixCap, which default to 0.36/1 — values that are
        // NOT live (both knobs are dark at 0). That is not cosmetic: the floor
        // and cap truncate the mean block from 7.77 lines to 5.97, and MMR
        // reorders *selection*, so a shorter block leaves it less to change.
        // Measured at 0.36/1 lambda looks inert (68.9-73.8% block recall,
        // monotone but shallow); measured at the deployed 0/0 the same sweep
        // spans 77.0-83.6%. A lambda conclusion is only valid at the floor and
        // cap it was measured under.
        //
        // `--lambdas 1,0.6,0.4,0.2` overrides the ladder. Added because the
        // fixed five put the best value at the EDGE of the tested range, and
        // picking a boundary is indistinguishable from not having found the
        // shape at all.
        ...(flag('lambdas')
          ? flag('lambdas')!.split(',').map(s => parseFloat(s.trim())).filter(Number.isFinite)
              .map(l => ({ label: `λ=${l}`, floor: fixFloor, cap: fixCap, lambda: l }))
          : [
              { label: 'MMR off (λ=1)',   floor: fixFloor, cap: fixCap, lambda: 1    },
              { label: 'λ=0.9 (deployed)', floor: fixFloor, cap: fixCap, lambda: 0.9 },
              { label: 'λ=0.8',           floor: fixFloor, cap: fixCap, lambda: 0.8  },
              { label: 'λ=0.7',           floor: fixFloor, cap: fixCap, lambda: 0.7  },
              { label: 'λ=0.5',           floor: fixFloor, cap: fixCap, lambda: 0.5  },
            ]),
      ]
    : has('cap-sweep')
    ? [
        { label: 'baseline (cap 0)', floor: fixFloor, cap: 0 },
        { label: 'cap 1',            floor: fixFloor, cap: 1 },
        { label: 'cap 2',            floor: fixFloor, cap: 2 },
        { label: 'cap 3',            floor: fixFloor, cap: 3 },
      ]
    : has('sweep')
    ? [
        { label: 'baseline (floor 0, cap 0)', floor: 0, cap: 0 },
        { label: 'floor 0.36', floor: 0.36, cap: 0 },
        { label: 'floor 0.40', floor: 0.40, cap: 0 },
        { label: 'floor 0.45', floor: 0.45, cap: 0 },
        { label: 'floor 0.50', floor: 0.50, cap: 0 },
      ]
    : [
        { label: 'baseline (floor 0, cap 0)', floor: 0, cap: 0 },
        { label: `with-fixes (floor ${fixFloor}, cap ${fixCap})`, floor: fixFloor, cap: fixCap },
      ];

  const lines: string[] = [];
  const say = (s = '') => { lines.push(s); console.log(s); };

  say(`# Memory recall probe — ${new Date().toISOString()}`);
  say();
  say(`- probe set: \`${PROBE_SET_VERSION}\` — ${gt.length} ground-truth, ${junk.length} junk`);
  say(`- backend: \`${source}\`  embeddings: \`${config.embeddings.enabled}\``);
  // Both floors AND the availability that selects between them: a run reporting
  // one number cannot be reproduced, because the effective floor depends on
  // whether the reranker was up at the time.
  say(`- composite floor: fallback=${config.memory.preinjectMinScore} ` +
      `rerank-up=${config.memory.preinjectMinScoreRerankUp} (selected per-query on rerank availability)`);
  say(`- live config: preinjectMax=${config.memory.preinjectMax} preinjectMinScore=${config.memory.preinjectMinScore} ` +
      `mmrLambda=${config.memory.mmrLambda} poolFactor=${config.memory.mmrPoolFactor} ` +
      `relevanceFloor=${config.memory.relevanceFloor} preinjectExemptMax=${config.memory.preinjectExemptMax}`);
  say(`- retrieve limit ${retrieveLimit}, pool ${poolSize}, superseded ids ${retired.size}`);
  say(`- **all arms derive from ONE candidate fetch per query** (single corpus snapshot)`);

  // ── answerability preflight ──
  // A probe whose expected TITLE FRAGMENT no longer matches any live row can
  // never be scored as a hit, so it contributes a permanent miss that reads as
  // retrieval error. This is not hypothetical: on 2026-11-27 the probe keyed to
  // 'Rem Head Maid Authority' had been dead for an unknown period because
  // dream-cycle consolidation rewrote that row to 'Apply the Alfred / Head Maid
  // split' — a silent -3.7 points of v1 recall, which is the SAME magnitude as
  // the one-query differences the lambda sweep was trying to resolve. The set's
  // header predicted the rot; nothing checked for it. Now something does, every
  // run, before a single number is reported.
  const allTitles = (await store.listMemoryIndex({ limit: 20000, order: 'desc' }).catch(() => []))
    .map(r => (r.title ?? '').toLowerCase());
  const dead = gt.filter(g => !g.expect.some(e => allTitles.some(t => t.includes(e.toLowerCase()))));
  say();
  say('## Answerability preflight');
  say();
  say(`- corpus titles scanned: ${allTitles.length}`);
  if (dead.length === 0) {
    say('- **all expected fragments match at least one live title** — no probe is structurally unscoreable');
  } else {
    say(`- ⚠️ **${dead.length} DEAD probe(s)** — expected fragment matches no live title. Every`);
    say('  number below understates recall by this much, and the cause is probe rot');
    say('  (dream-cycle title rewrites), not retrieval:');
    for (const d of dead) say(`  - \`${d.tier}\` "${d.query}" → ${JSON.stringify(d.expect)}`);
  }

  // ── fetch phase: one snapshot per query, shared by every arm ──
  const gtSnaps:   Snapshot[] = [];
  const junkSnaps: Snapshot[] = [];
  for (const g of gt)   gtSnaps.push(await snapshot(store, g.query, poolSize));
  for (const q of junk) junkSnaps.push(await snapshot(store, q, poolSize));

  // ── relevance-term histograms (arm-independent: these ARE the inputs) ──
  const relTerms = (snaps: Snapshot[], pass: 'vector' | 'lexical') => {
    const out: number[] = [];
    for (const s of snaps) {
      for (const c of s.candidates.values()) {
        if (pass === 'vector' && c.passes.has('vector') && c.similarity !== null) out.push(c.similarity);
        if (pass === 'lexical' && c.passes.has('lexical') && c.lexRel !== null)   out.push(c.lexRel);
      }
    }
    return out;
  };

  say();
  say('## Relevance-term distribution (the floor\'s evidence)');
  say();
  say('Per-candidate query-relevance terms as each pass computed them, before');
  say('blending. This is the distribution the floor cuts into; the floor must sit');
  say('above the junk mass and below the ground-truth mass.');
  say();
  for (const [label, snaps] of [['ground truth', gtSnaps], ['junk', junkSnaps]] as const) {
    for (const pass of ['vector', 'lexical'] as const) {
      const vals = relTerms(snaps, pass);
      const min  = vals.length ? Math.min(...vals) : NaN;
      const max  = vals.length ? Math.max(...vals) : NaN;
      const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : NaN;
      say(`- **${label} / ${pass}** — n=${vals.length} min=${f3(min)} mean=${f3(mean)} max=${f3(max)}`);
      say(`  - ${histogram(vals)}`);
    }
  }
  const lexUnknowable = [...gtSnaps, ...junkSnaps].filter(s => !s.lexBlended).length;
  say(`- lexical-unknowable queries (floor fails OPEN on these): ${lexUnknowable} of ${gtSnaps.length + junkSnaps.length}`);

  // ── arm phase ──
  const tallies = new Map<string, Tally>();
  // `tier` and `blockHit` ride along so the two probe strata can be reported
  // SEPARATELY. v1 and v2 are not equally hard — 10 of 27 v1 queries share
  // >0.34 token Jaccard with their own answer, so v1 recall is optimistic (see
  // memory-recall-probe-set.ts). A single blended number silently mixes a
  // leaky stratum with a clean one and moves whenever the mix does.
  const perQuery: Array<{ arm: string; query: string; tier: 'v1' | 'v2'; r1: boolean; r5: boolean; blockHit: boolean; block: number; exempt: number }> = [];

  for (const arm of arms) {
    const t = newTally();
    for (let i = 0; i < gtSnaps.length; i++) {
      const res = await evaluateArm(gtSnaps[i], arm, retired, retrieveLimit, source);
      t.queries++;
      const r1 = hitsExpected(res.hits, gt[i].expect, 1);
      const r5 = hitsExpected(res.hits, gt[i].expect, 5);
      if (r1) t.recall1++;
      if (r5) t.recall5++;
      t.flooredVector  += res.floored.vector;
      t.flooredLexical += res.floored.lexical;
      const top3 = res.hits.slice(0, 3), top5 = res.hits.slice(0, 5);
      t.top3Slots += top3.length; t.top5Slots += top5.length;
      t.exemptTop3 += top3.filter(h => decayClassFor(h.type) === 'exempt').length;
      t.exemptTop5 += top5.filter(h => decayClassFor(h.type) === 'exempt').length;
      t.blockLines  += res.block.lines.length;
      t.blockExempt += res.block.lines.filter(h => decayClassFor(h.type) === 'exempt').length;
      t.blockExemptDropped += res.block.exemptDropped;
      if (res.block.lines.length > 0) {
        const worst = largestCluster(res.block.lines);
        t.blockDistinct += distinctFacts(res.block.lines);
        t.blockWorstSum += worst;
        t.blockWorstMax  = Math.max(t.blockWorstMax, worst);
        if (worst >= 3) t.blocksCrowded++;
      }
      if (res.block.lines.length === 0) t.queriesEmptied++;
      const blockHit = hitsExpected(res.block.lines, gt[i].expect, res.block.lines.length);
      if (blockHit) t.blockRecall++;
      perQuery.push({ arm: arm.label, query: gt[i].query, tier: gt[i].tier, r1, r5, blockHit,
                      block: res.block.lines.length,
                      exempt: res.block.lines.filter(h => decayClassFor(h.type) === 'exempt').length });
    }
    for (const s of junkSnaps) {
      const res = await evaluateArm(s, arm, retired, retrieveLimit, source);
      // A junk "admission" is a hit that would have been INJECTED — i.e. one
      // that clears the composite preinject floor. Hits below it are retrieved
      // but never reach a prompt, so counting them would overstate the problem.
      const admitted = res.block.lines;
      if (admitted.length > 0) t.junkQueriesHit++;
      t.junkAdmitted += admitted.length;
      for (const h of admitted) t.junkMaxScore = Math.max(t.junkMaxScore, h.score);
      t.flooredVector  += res.floored.vector;
      t.flooredLexical += res.floored.lexical;
    }
    tallies.set(arm.label, t);
  }

  say();
  say('## Arm comparison');
  say();
  const row = (name: string, fn: (t: Tally) => string) =>
    say(`| ${name} | ` + arms.map(a => fn(tallies.get(a.label)!)).join(' | ') + ' |');
  say();
  say('`recall@1`/`recall@5` are measured on the retrieve() list, which the exempt');
  say('cap cannot affect — only the relevance floor moves them. `block recall` is the');
  say('cap\'s own axis: whether the right answer survives into the emitted block.');
  say();
  say('| metric | ' + arms.map(a => a.label).join(' | ') + ' |');
  say('|---|' + arms.map(() => '---').join('|') + '|');
  row('recall@1 (ground truth)', t => `${pct(t.recall1, t.queries)} (${t.recall1}/${t.queries})`);
  row('recall@5 (ground truth)', t => `${pct(t.recall5, t.queries)} (${t.recall5}/${t.queries})`);
  row('**block recall** (answer survives into the injected block)', t => `${pct(t.blockRecall, t.queries)} (${t.blockRecall}/${t.queries})`);
  row('ground-truth blocks emptied', t => `${t.queriesEmptied}/${t.queries}`);
  row('junk queries admitting ≥1 line', t => `${t.junkQueriesHit}/${junkSnaps.length}`);
  row('junk lines admitted (total)', t => `${t.junkAdmitted}`);
  row('junk max composite', t => (t.junkMaxScore > 0 ? f3(t.junkMaxScore) : '—'));
  row('exempt share of top-3', t => `${pct(t.exemptTop3, t.top3Slots)} (${t.exemptTop3}/${t.top3Slots})`);
  row('exempt share of top-5', t => `${pct(t.exemptTop5, t.top5Slots)} (${t.exemptTop5}/${t.top5Slots})`);
  row('injected block lines (mean)', t => f3(t.blockLines / Math.max(1, t.queries)));
  // The diversity axis. "distinct facts" is the number that matters: block
  // lines minus this gap is wasted budget, and no other row above can see it.
  row('**distinct facts / block (mean)**', t => f3(t.blockDistinct / Math.max(1, t.queries)));
  row('duplicate lines / block (mean)', t => f3((t.blockLines - t.blockDistinct) / Math.max(1, t.queries)));
  row('largest same-fact cluster (mean)', t => f3(t.blockWorstSum / Math.max(1, t.queries)));
  row('largest same-fact cluster (worst)', t => `${t.blockWorstMax}`);
  row('blocks with a 3+ line cluster', t => `${t.blocksCrowded}/${t.queries}`);
  row('injected exempt lines (mean)', t => f3(t.blockExempt / Math.max(1, t.queries)));
  row('exempt lines dropped by cap', t => `${t.blockExemptDropped}`);
  row('candidates floored — vector', t => `${t.flooredVector}`);
  row('candidates floored — lexical', t => `${t.flooredLexical}`);

  // ── per-tier split: the blended number above hides a hardness difference ──
  say();
  say('## Recall by probe tier');
  say();
  say('v1 (2026-10-28) and v2 (2026-11-27) are NOT equally hard. 10 of the 27 v1');
  say('queries share >0.34 token Jaccard with the title they retrieve, so part of');
  say('their recall is the lexical pass matching its own input; v2 is bounded at');
  say('0.40 by test §8b. Expect v2 recall to sit BELOW v1 — that gap is probe');
  say('quality, not a retrieval regression, and a blended figure moves whenever');
  say('the mix does rather than when retrieval does.');
  say();
  for (const tier of ['v1', 'v2'] as const) {
    const n = gt.filter(g => g.tier === tier).length;
    if (n === 0) continue;
    say(`### tier ${tier} — ${n} queries`);
    say();
    say('| metric | ' + arms.map(a => a.label).join(' | ') + ' |');
    say('|---|' + arms.map(() => '---').join('|') + '|');
    const trow = (name: string, fn: (rows: typeof perQuery) => string) =>
      say(`| ${name} | ` + arms.map(a => fn(perQuery.filter(p => p.arm === a.label && p.tier === tier))).join(' | ') + ' |');
    trow('recall@5', rs => `${pct(rs.filter(r => r.r5).length, rs.length)} (${rs.filter(r => r.r5).length}/${rs.length})`);
    trow('block recall', rs => `${pct(rs.filter(r => r.blockHit).length, rs.length)} (${rs.filter(r => r.blockHit).length}/${rs.length})`);
    trow('blocks emptied', rs => `${rs.filter(r => r.block === 0).length}/${rs.length}`);
    say();
  }

  say();
  say('## Per-pass provenance of admitted junk');
  say();
  for (const arm of arms) {
    const byPass = { vector: 0, lexical: 0, both: 0 };
    for (const s of junkSnaps) {
      const res = await evaluateArm(s, arm, retired, retrieveLimit, source);
      for (const h of res.block.lines) {
        const c = h.memory_id ? s.candidates.get(h.memory_id) : undefined;
        if (!c) continue;
        const key = c.passes.has('vector') && c.passes.has('lexical') ? 'both' : (c.passes.has('vector') ? 'vector' : 'lexical');
        byPass[key]++;
      }
    }
    say(`- **${arm.label}** — vector-only ${byPass.vector}, lexical-only ${byPass.lexical}, both ${byPass.both}`);
  }

  // ── ground-truth regressions: the number that bounds the floor from above ──
  const base = arms[0], fixes = arms[arms.length - 1];
  if (arms.length > 1) {
    say();
    say('## Ground-truth queries changed by the fixes');
    say();
    const b = perQuery.filter(p => p.arm === base.label);
    const f = perQuery.filter(p => p.arm === fixes.label);
    let changed = 0;
    for (let i = 0; i < b.length; i++) {
      if (b[i].r5 === f[i].r5 && b[i].block === f[i].block && b[i].exempt === f[i].exempt) continue;
      changed++;
      const verdict = b[i].r5 && !f[i].r5 ? '**REGRESSION**' : (!b[i].r5 && f[i].r5 ? 'improved' : 'composition only');
      say(`- ${verdict} — \`${b[i].query}\`: recall@5 ${b[i].r5} → ${f[i].r5}, ` +
          `block ${b[i].block}→${f[i].block} lines (exempt ${b[i].exempt}→${f[i].exempt})`);
    }
    if (changed === 0) say('- _none_');
  }

  // ── anti-drift: does this harness's baseline arm match production ranking? ──
  if (has('verify-production')) {
    say();
    say('## Production agreement (anti-drift)');
    say();
    say('`searchMemoriesReadOnly()` IS `searchStore()` minus the access stamp. If');
    say('top-5 agreement is below ~0.90 the blend re-expressed in this harness has');
    say('drifted from the retriever and every number above is suspect.');
    say();
    let overlap = 0, slots = 0;
    for (let i = 0; i < gtSnaps.length; i++) {
      const prodRows = await searchMemoriesReadOnly(gt[i].query, retrieveLimit);
      const prod = new Set(prodRows.slice(0, 5).map(r => r.id));
      const mine = (await evaluateArm(gtSnaps[i], base, retired, retrieveLimit, source)).hits.slice(0, 5);
      overlap += mine.filter(h => h.memory_id && prod.has(h.memory_id)).length;
      slots   += Math.max(prod.size, mine.length);
    }
    say(`- top-5 id agreement: ${pct(overlap, slots)} (${overlap}/${slots} slots)`);
    say(overlap / Math.max(1, slots) >= 0.9
      ? '- ✅ harness tracks production'
      : '- ⚠️ DRIFT — re-sync evaluateArm() with searchStore() before trusting the tables above');
  }

  say();
  say('---');
  say('Read-only: no store writes, no `touchMemoryAccess` (this harness never calls `retrieve()`).');
}

// Guarded: without this, importing anything from this file RUNS THE PROBE.
// That is not hypothetical — the first version of the test suite imported the
// probe sets from here and executed a full 41-query run against its own mocks.
if (require.main === module) {
  main().catch((e) => { console.error('probe failed:', e); process.exit(1); });
}

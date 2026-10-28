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
  searchMemoriesReadOnly, categorize,
  type RetrievalHit, type RetrievalSource,
} from '../src/memory/memory-retriever';
import { applyExemptCap } from '../src/memory/memory-tools';
import { mmrSelect } from '../src/memory/memory-diversity';
import type { MemoryIndexRow } from '../src/memory/memory-service';

/* ─────────────────────────── probe sets (versioned data) ─────────────────── */

export const PROBE_SET_VERSION = '2026-10-28.1';

/**
 * Ground truth: 27 realistic agent-workflow queries, hand-curated 2026-10-28
 * against the live vault.
 *
 * `expect` holds TITLE FRAGMENTS, matched case-insensitively as substrings of a
 * hit's title, not whole titles. Deliberate: dream-cycle merging rewrites
 * titles (and mints near-duplicates — "Light Novel Chapter Length" vs "Light
 * novel chapter length preference" vs "Novel Chapter Length Preference" are
 * three live rows saying one thing), so an exact-title key would score a
 * correct retrieval as a miss the first time consolidation touched the row and
 * the harness would report a recall collapse that never happened.
 *
 * Several entries list multiple acceptable fragments for exactly that reason:
 * any one of them is the right answer to the query, so recall@k asks whether
 * ANY expected fragment appears in the top k — the question an agent actually
 * cares about ("did I get told the right thing"), not which duplicate won.
 *
 * Queries are PARAPHRASES, never the title verbatim. A probe set built from
 * titles measures the lexical pass against its own input and reports ~1.0
 * recall no matter how badly semantic recall is broken — the same shape of
 * self-fulfilling fixture that let the dead vector pass survive a green suite
 * (memory-vector-recall.test.ts documents that incident).
 */
export const GROUND_TRUTH: ReadonlyArray<{ query: string; expect: readonly string[] }> = Object.freeze([
  { query: 'megatron vm vga setting that must not change', expect: ['vga MUST stay virtio', 'VM103 display config', 'VGA config drift'] },
  { query: 'which GPU is the fallback for the local LLM node', expect: ['P100 as LLM Node Fallback', 'P100 as default LLM-node fallback', 'VRAM tiers for local AI nodes'] },
  { query: 'how long should a novel chapter be', expect: ['Chapter Length', 'chapter length', 'chapter-length', 'Lived-In Chapters'] },
  { query: 'how many images per request does the user want', expect: ['One Request, One Image', 'One Request Means One Image', 'Limit Requests To One Image'] },
  { query: 'dash punctuation style the user dislikes', expect: ['em and en dashes'] },
  { query: 'context window size for sonnet 5', expect: ['Claude Sonnet 5 context window'] },
  { query: 'echo guard spec approval state', expect: ['Echo guard spec v4 approved', 'Verify Echo Guard Spec v4', 'echoFilterTierContext'] },
  { query: 'retrieval dilution spec review outcome', expect: ['Retrieval dilution spec'] },
  { query: 'is the compactor bug fixed yet', expect: ['Compactor status', 'Context Compactor Fix Status', 'compaction bug status'] },
  { query: 'arc b60 inference performance', expect: ['Arc B60 vs B580', 'Arc Pro B60 Creator', 'Arc GPU AI acceleration'] },
  { query: 'vram needed to run polystrata models', expect: ['PolyStrata model compatibility and VRAM', 'PolyStrata vs Strata Architecture and VRAM', 'PolyStrata Model Tiers'] },
  { query: 'why does the integrated graphics firmware never initialise', expect: ['why GOP never inits UHD 770', 'GLX/OpenGL requires full GOP/OVMF'] },
  { query: 'karakeep bookmarks api', expect: ['Karakeep API Access', 'Karakeep (Hoarder) API Skill', 'Karakeep Smart Lists'] },
  { query: 'how many rows in the memory defense pattern table', expect: ['pattern table is 22 rows', 'pattern table delivered', 'Memory Defense Phase 1b'] },
  { query: 'reading text out of images pipeline', expect: ['Scene Text OCR Pipeline', 'OCR Pipelines Outperform VLMs'] },
  { query: 'render a 3d scene without blender', expect: ['Pure-code 3D scene rendering', 'Code-Based 3D Scene Preference', 'CSS 3D and SVG scene rendering'] },
  { query: 'fonts not matching in generated pdf documents', expect: ['PDF font fidelity', 'Match Original Paystub Fonts'] },
  { query: 'preferred backend for generating pictures', expect: ['VoidAI Nano Banana', 'direct APIs for faster image generation', 'NanoBanana Image Generation'] },
  { query: 'jellyfin watch history on optimus', expect: ['Jellyfin UserData table is empty'] },
  { query: 'retirement account for self employment', expect: ['Solo 401(k)'] },
  { query: 'what authority does rem hold', expect: ['Rem Head Maid Authority'] },
  { query: 'defunct processes piling up on the render box', expect: ['Zombie Processes on Render Node', 'Media Workstation and Render Node Roles', 'Render Nodes from Display Outputs'] },
  { query: 'chapterhouse publishing api', expect: ['Chapterhouse API Skill'] },
  { query: 'dns changes for the nexus-1 move', expect: ['Nexus-1 migration DNS'] },
  { query: 'rule about retyping identifiers by hand', expect: ['opaque IDs'] },
  { query: 'kiss intensity level for whirling hearts', expect: ['kiss intensity calibration'] },
  { query: 'cooling adapter for the tesla cards', expect: ['Tesla GPU blower adapter'] },
]);

/**
 * Junk: 14 nonsense queries with no correct answer anywhere in the vault, so
 * ANY admitted hit is a false positive. Entry 1 is the original 2026-10-08
 * probe string that produced the 0.557-composite finding recorded in
 * config.ts; the rest extend it.
 *
 * Nonsense rather than off-topic English on purpose: an off-topic real-word
 * query ("best pasta recipe") can legitimately retrieve something, so a hit is
 * ambiguous evidence. These tokens exist nowhere in the corpus, so the
 * relevance term for every candidate is pinned at its structural minimum and
 * any admission is attributable to the baseline term alone — which is the exact
 * mechanism under test.
 */
export const JUNK_QUERIES: readonly string[] = Object.freeze([
  'zqxwv kryptonite flangle',
  'blorptrex quambly fidooshen',
  'wuzzle grimbat snorfendip',
  'xylophonic tarnglebeest',
  'frabjous nurglewomp sprocket',
  'vextrably quoonish flimdar',
  'zarthonic blemflarp',
  'crumbulous dworfinate yazzip',
  'plimtharg woofendoodle',
  'quizzlebonk thrapnel',
  'snerglewax vorbinate',
  'jibblewonk thrumbast',
  'glorptide manxibule',
  'yorbleflex drambinaut',
]);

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

/* ────────────────────────────── arm evaluation ───────────────────────────── */

interface Arm {
  label: string;
  floor: number;
  cap:   number;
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
function evaluateArm(
  snap: Snapshot,
  arm: Arm,
  retired: Set<string>,
  limit: number,
  source: RetrievalSource,
): ArmResult {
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
  const hits   = mmrSelect(ranked, limit, config.memory.mmrLambda);

  // ── preinject block composition (memory-tools.ts) ──
  // Ranking is only half the dilution story; the block is what the model sees.
  // Reproduces the real pipeline: retrieve(limit=preinjectMax) -> categorize ->
  // minScore filter -> exempt cap. Scoring the cap against the top-`limit`
  // slice instead would measure a block nobody is ever shown.
  const injected  = mmrSelect(ranked, config.memory.preinjectMax, config.memory.mmrLambda);
  const cat       = categorize(snap.query, injected);
  const minScore  = Number.isFinite(config.memory.preinjectMinScore) ? config.memory.preinjectMinScore : 0;
  // Group order is memory-tools.ts's, because the cap's tie-breaking sees this
  // order and a different one would silently pick a different survivor.
  const grouped   = [...cat.procedures, ...cat.insights, ...cat.preferences, ...cat.memory];
  const survivors = minScore > 0 ? grouped.filter(h => (h.score ?? 1) >= minScore) : grouped;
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
}

const newTally = (): Tally => ({
  queries: 0, recall1: 0, recall5: 0, junkAdmitted: 0, junkMaxScore: 0, junkQueriesHit: 0, blockRecall: 0,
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

  const arms: Arm[] = has('cap-sweep')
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
  say(`- live config: preinjectMax=${config.memory.preinjectMax} preinjectMinScore=${config.memory.preinjectMinScore} ` +
      `mmrLambda=${config.memory.mmrLambda} poolFactor=${config.memory.mmrPoolFactor} ` +
      `relevanceFloor=${config.memory.relevanceFloor} preinjectExemptMax=${config.memory.preinjectExemptMax}`);
  say(`- retrieve limit ${retrieveLimit}, pool ${poolSize}, superseded ids ${retired.size}`);
  say(`- **all arms derive from ONE candidate fetch per query** (single corpus snapshot)`);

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
  const perQuery: Array<{ arm: string; query: string; r1: boolean; r5: boolean; block: number; exempt: number }> = [];

  for (const arm of arms) {
    const t = newTally();
    for (let i = 0; i < gtSnaps.length; i++) {
      const res = evaluateArm(gtSnaps[i], arm, retired, retrieveLimit, source);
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
      if (res.block.lines.length === 0) t.queriesEmptied++;
      if (hitsExpected(res.block.lines, gt[i].expect, res.block.lines.length)) t.blockRecall++;
      perQuery.push({ arm: arm.label, query: gt[i].query, r1, r5, block: res.block.lines.length,
                      exempt: res.block.lines.filter(h => decayClassFor(h.type) === 'exempt').length });
    }
    for (const s of junkSnaps) {
      const res = evaluateArm(s, arm, retired, retrieveLimit, source);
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
  row('injected exempt lines (mean)', t => f3(t.blockExempt / Math.max(1, t.queries)));
  row('exempt lines dropped by cap', t => `${t.blockExemptDropped}`);
  row('candidates floored — vector', t => `${t.flooredVector}`);
  row('candidates floored — lexical', t => `${t.flooredLexical}`);

  say();
  say('## Per-pass provenance of admitted junk');
  say();
  for (const arm of arms) {
    const byPass = { vector: 0, lexical: 0, both: 0 };
    for (const s of junkSnaps) {
      const res = evaluateArm(s, arm, retired, retrieveLimit, source);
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
      const mine = evaluateArm(gtSnaps[i], base, retired, retrieveLimit, source).hits.slice(0, 5);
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

main().catch((e) => { console.error('probe failed:', e); process.exit(1); });

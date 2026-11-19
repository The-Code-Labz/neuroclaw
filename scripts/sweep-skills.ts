import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { getDb } from '../src/db';
import { unpackVector, cosine } from '../src/memory/embeddings';

/**
 * SPEC-v5 skill dedupe sweep — S1 (census) + S2 (cluster discipline).
 *
 *   npx tsx scripts/sweep-skills.ts --census            # local, free, writes nothing
 *   npx tsx scripts/sweep-skills.ts --census --json out.json
 *
 * This file contains NO write path and NO model call. It is deliberately
 * class 0: exact cosine over the live index, in-process, no network, no
 * approximation. Per SPEC-v5 S3 the sweep is a *driver* — the only destructive
 * writer in the subsystem stays `validatePatch`, which is already guarded,
 * snapshotted and mutation-tested. A second writer is a second thing to get
 * wrong against a directory whose only version control is a 6-hourly backup.
 *
 * PRECONDITIONS (S1) — all cheap, all previously bitten, all fail CLOSED:
 *   1. exactly one (model, dim) across every row. Cosine across two metric
 *      spaces is not a weaker signal, it is a meaningless one. This already
 *      failed once: a provider-label change silently reduced the neighbour
 *      query to 0/7472 rows while every embed call still succeeded.
 *   2. index coverage == skill dir count. A partial index yields a partial
 *      census asserted as complete.
 *
 * THRESHOLD BASIS (measured 2026-11-11, full 27.9M-pair census):
 *   7 independently-identified duplicate pairs score 0.775-0.901; random-pair
 *   max is 0.543. Document-to-document only — do NOT reuse for query-time
 *   retrieval, which is length-asymmetric and scores 0.48-0.57.
 */

const SKILLS_DIR = path.join(process.cwd(), '.claude', 'skills');

const SWEEP_MIN = numArg('--min', 0.85);
const MAX_CLUSTER = numArg('--max-cluster', 5);
const PARK_CEILING = numArg('--park-ceiling', 0.95);
const THRESHOLD_STEP = 0.02;

function numArg(flag: string, dflt: number): number {
  const i = process.argv.indexOf(flag);
  if (i < 0) return dflt;
  const v = parseFloat(process.argv[i + 1] ?? '');
  return Number.isFinite(v) ? v : dflt;
}

interface Row {
  name: string;
  hash: string;
  vec: Float32Array;
  chars: number;
  embeddedAt: string;
}

function die(msg: string): never {
  console.error(`\n  ABORT: ${msg}\n`);
  process.exit(1);
}

/** S1 precondition 1+2. Fails closed. */
function loadIndex(): Row[] {
  const db = getDb();

  const spaces = db
    .prepare('SELECT model, dim, COUNT(*) AS n FROM skill_embeddings GROUP BY model, dim')
    .all() as { model: string; dim: number; n: number }[];

  if (spaces.length === 0) die('skill_embeddings is empty — no index, no proposals.');
  if (spaces.length > 1) {
    die(
      `index spans ${spaces.length} metric spaces: ` +
        spaces.map(s => `${s.model}/${s.dim}=${s.n}`).join(', ') +
        '. Cosine across spaces is meaningless. Re-embed to a single space first.',
    );
  }

  const onDisk = fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && fs.existsSync(path.join(SKILLS_DIR, d.name, 'SKILL.md')))
    .map(d => d.name);

  const indexed = spaces[0].n;
  if (indexed !== onDisk.length) {
    die(
      `coverage mismatch: ${indexed} indexed vs ${onDisk.length} skill dirs. ` +
        'A partial index yields a partial census asserted as complete. ' +
        'Run backfill-skill-embeddings.ts --apply first.',
    );
  }

  const rows = db
    .prepare(
      'SELECT skill_name, content_hash, vector, chars, embedded_at FROM skill_embeddings ORDER BY skill_name',
    )
    .all() as { skill_name: string; content_hash: string; vector: Buffer; chars: number; embedded_at: string }[];

  console.log(`  metric space : ${spaces[0].model} / ${spaces[0].dim}d`);
  console.log(`  coverage     : ${indexed} indexed == ${onDisk.length} dirs  OK`);

  return rows.map(r => ({
    name: r.skill_name,
    hash: r.content_hash,
    vec: unpackVector(r.vector),
    chars: r.chars,
    embeddedAt: r.embedded_at,
  }));
}

/** Pre-normalise once so the inner loop is a plain dot product. */
function normalise(rows: Row[]): Float32Array[] {
  return rows.map(r => {
    let s = 0;
    for (let i = 0; i < r.vec.length; i++) s += r.vec[i] * r.vec[i];
    const n = Math.sqrt(s) || 1;
    const out = new Float32Array(r.vec.length);
    for (let i = 0; i < r.vec.length; i++) out[i] = r.vec[i] / n;
    return out;
  });
}

interface Edge { a: number; b: number; score: number }

function census(unit: Float32Array[], min: number): { edges: Edge[]; pairs: number; maxScore: number } {
  const n = unit.length;
  const dim = unit[0].length;
  const edges: Edge[] = [];
  let pairs = 0;
  let maxScore = -1;

  for (let i = 0; i < n; i++) {
    const vi = unit[i];
    for (let j = i + 1; j < n; j++) {
      const vj = unit[j];
      let d = 0;
      for (let k = 0; k < dim; k++) d += vi[k] * vj[k];
      pairs++;
      if (d > maxScore) maxScore = d;
      if (d >= min) edges.push({ a: i, b: j, score: d });
    }
  }
  return { edges, pairs, maxScore };
}

/** Single-linkage connected components over the supplied edge set. */
function components(memberIdx: number[], edges: Edge[]): number[][] {
  const parent = new Map<number, number>();
  for (const m of memberIdx) parent.set(m, m);

  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = x;
    while (parent.get(c) !== c) {
      const nxt = parent.get(c)!;
      parent.set(c, r);
      c = nxt;
    }
    return r;
  };
  const union = (x: number, y: number) => {
    const rx = find(x);
    const ry = find(y);
    if (rx !== ry) parent.set(rx, ry);
  };

  const inSet = new Set(memberIdx);
  for (const e of edges) if (inSet.has(e.a) && inSet.has(e.b)) union(e.a, e.b);

  const groups = new Map<number, number[]>();
  for (const m of memberIdx) {
    const r = find(m);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r)!.push(m);
  }
  return [...groups.values()].filter(g => g.length > 1);
}

interface Cluster {
  members: number[];
  threshold: number;
  parked: boolean;
}

/**
 * S2. Oversized components are re-clustered at threshold + 0.02 RECURSIVELY
 * rather than excluded flatly, because the large components are topic families
 * (adversarial-*, assess-gpu-*) joined by single-linkage chaining and almost
 * certainly contain real duplicate sub-groups. Raising the threshold finds them
 * without ever presenting a 27-way merge to a model.
 *
 * Components still oversized at PARK_CEILING are PARKED, never merged. Parked
 * is a first-class outcome: it is a topic-family-consolidation question for a
 * human, and exactly where a naive sweep would do the most damage.
 */
function resolve(memberIdx: number[], allEdges: Edge[], threshold: number): Cluster[] {
  const out: Cluster[] = [];
  const edgesAt = allEdges.filter(e => e.score >= threshold);

  for (const comp of components(memberIdx, edgesAt)) {
    if (comp.length <= MAX_CLUSTER) {
      out.push({ members: comp, threshold, parked: false });
      continue;
    }
    const next = +(threshold + THRESHOLD_STEP).toFixed(4);
    if (next > PARK_CEILING) {
      out.push({ members: comp, threshold, parked: true });
      continue;
    }
    out.push(...resolve(comp, allEdges, next));
  }
  return out;
}

/**
 * Deterministic canonical election: longest body, tie-broken by oldest
 * embedded_at, tie-broken lexicographically. Deterministic so a re-run elects
 * the same canonical and the sweep is idempotent.
 */
function electCanonical(members: number[], rows: Row[]): number {
  return [...members].sort((x, y) => {
    const dc = rows[y].chars - rows[x].chars;
    if (dc !== 0) return dc;
    const de = rows[x].embeddedAt.localeCompare(rows[y].embeddedAt);
    if (de !== 0) return de;
    return rows[x].name.localeCompare(rows[y].name);
  })[0];
}

function main() {
  if (!process.argv.includes('--census')) {
    console.log('usage: npx tsx scripts/sweep-skills.ts --census [--min 0.85] [--max-cluster 5] [--json out.json]');
    process.exit(0);
  }

  console.log('\nSPEC-v5 skill sweep — CENSUS (local, free, writes nothing)\n');
  const rows = loadIndex();
  const unit = normalise(rows);

  const t0 = Date.now();
  const { edges, pairs, maxScore } = census(unit, Math.min(SWEEP_MIN, 0.70));
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`  census       : ${pairs.toLocaleString()} pairs in ${secs}s, max cosine ${maxScore.toFixed(4)}`);

  // Threshold sensitivity — reported so the chosen cut is visible, not assumed.
  console.log('\n  threshold sensitivity (skills with >=1 neighbour):');
  for (const t of [0.95, 0.90, 0.85, 0.80, 0.75]) {
    const touched = new Set<number>();
    for (const e of edges) if (e.score >= t) { touched.add(e.a); touched.add(e.b); }
    const pct = ((touched.size / rows.length) * 100).toFixed(1);
    console.log(`    >=${t.toFixed(2)}  ${String(touched.size).padStart(5)} skills (${pct}%)`);
  }

  const seedEdges = edges.filter(e => e.score >= SWEEP_MIN);
  const seedMembers = [...new Set(seedEdges.flatMap(e => [e.a, e.b]))].sort((a, b) => a - b);
  const clusters = resolve(seedMembers, edges, SWEEP_MIN);

  const live = clusters.filter(c => !c.parked);
  const parked = clusters.filter(c => c.parked);
  const retirable = live.reduce((n, c) => n + c.members.length - 1, 0);
  const parkedSkills = parked.reduce((n, c) => n + c.members.length, 0);

  const hist = new Map<number, number>();
  for (const c of live) hist.set(c.members.length, (hist.get(c.members.length) ?? 0) + 1);

  console.log(`\n  CLUSTERING at min=${SWEEP_MIN}, cap=${MAX_CLUSTER}, park>${PARK_CEILING}`);
  console.log(`    clusters       : ${live.length}`);
  console.log(`    size histogram : ${[...hist.entries()].sort((a, b) => a[0] - b[0]).map(([s, n]) => `${s}:${n}`).join('  ')}`);
  console.log(`    RETIRABLE      : ${retirable} of ${rows.length} (${((retirable / rows.length) * 100).toFixed(2)}%)`);
  console.log(`    parked         : ${parkedSkills} skills in ${parked.length} component(s)`);

  const proposals = live.map((c, i) => {
    const canon = electCanonical(c.members, rows);
    const sibs = c.members.filter(m => m !== canon);
    const scores = sibs.map(s => {
      const e = edges.find(x => (x.a === canon && x.b === s) || (x.a === s && x.b === canon));
      return e ? +e.score.toFixed(4) : null;
    });
    return {
      cluster_id: i,
      threshold: c.threshold,
      canonical: rows[canon].name,
      canonical_chars: rows[canon].chars,
      members: sibs.map(s => rows[s].name),
      member_chars: sibs.map(s => rows[s].chars),
      scores_to_canonical: scores,
      projected_cumulative_growth:
        +((rows[canon].chars + sibs.reduce((n, s) => n + rows[s].chars, 0)) / rows[canon].chars).toFixed(2),
      hashes: Object.fromEntries(c.members.map(m => [rows[m].name, rows[m].hash])),
    };
  });

  // S3.2 — the 3x per-step growth guard structurally caps cluster size. Report
  // how many proposals would breach the 4.0 cumulative ceiling BEFORE any model
  // is called, so an arithmetic certainty is not discovered as a model failure.
  const overCeiling = proposals.filter(p => p.projected_cumulative_growth > 4.0);
  console.log(`    over 4.0x cumulative growth ceiling: ${overCeiling.length} cluster(s)`);

  console.log('\n  TOP 15 PROPOSALS');
  for (const p of [...proposals].sort((a, b) => Math.max(...(b.scores_to_canonical.filter(Boolean) as number[]), 0) - Math.max(...(a.scores_to_canonical.filter(Boolean) as number[]), 0)).slice(0, 15)) {
    console.log(`    [${Math.max(...(p.scores_to_canonical.filter(Boolean) as number[]), 0).toFixed(4)}] ${p.canonical}`);
    p.members.forEach((m, k) => console.log(`              <- ${m}  (${p.scores_to_canonical[k]})`));
  }

  if (parked.length) {
    console.log('\n  PARKED (never merged — human consolidation question)');
    for (const c of parked) {
      console.log(`    ${c.members.length} members at ${c.threshold}: ${c.members.slice(0, 6).map(m => rows[m].name).join(', ')}${c.members.length > 6 ? ', …' : ''}`);
    }
  }

  const ji = process.argv.indexOf('--json');
  if (ji >= 0 && process.argv[ji + 1]) {
    const manifest = {
      spec: 'SPEC-v5',
      phase: 'census',
      generated_at: new Date().toISOString(),
      params: { min: SWEEP_MIN, max_cluster: MAX_CLUSTER, park_ceiling: PARK_CEILING },
      corpus: rows.length,
      retirable,
      parked_skills: parkedSkills,
      proposals,
      parked: parked.map(c => ({ threshold: c.threshold, members: c.members.map(m => rows[m].name) })),
    };
    fs.writeFileSync(process.argv[ji + 1], JSON.stringify(manifest, null, 2));
    console.log(`\n  manifest -> ${process.argv[ji + 1]}`);
  }

  console.log('\n  wrote nothing to disk or DB. No model was called.\n');
}

main();

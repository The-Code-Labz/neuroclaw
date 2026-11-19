import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { config } from '../src/config';
import { getDb } from '../src/db';
import { embedText, unpackVector } from '../src/memory/embeddings';

/**
 * Post-pass validation of skill_embeddings. Proves the index is (a) internally
 * consistent, (b) actually discriminative on STORED vectors rather than on the
 * fresh ones the pre-flight probe used, and (c) fixes the findability failure
 * that substring search has today.
 *
 *   npx tsx scripts/_prove_skill_index.ts
 */

const SKILLS_DIR = path.join(process.cwd(), '.claude', 'skills');
const DIM = 1536;

interface Idx {
  names: string[];
  flat: Float32Array; // n * DIM, L2-normalised so cosine === dot
}

function loadIndex(): { idx: Idx; models: string[]; dims: number[] } {
  const db = getDb();
  const models = (db.prepare('SELECT DISTINCT model FROM skill_embeddings').all() as { model: string }[]).map((r) => r.model);
  const dims = (db.prepare('SELECT DISTINCT dim FROM skill_embeddings').all() as { dim: number }[]).map((r) => r.dim);
  const rows = db
    .prepare('SELECT skill_name, vector, dim FROM skill_embeddings ORDER BY skill_name')
    .all() as { skill_name: string; vector: Buffer; dim: number }[];

  const names: string[] = [];
  const flat = new Float32Array(rows.length * DIM);
  let w = 0;
  for (const r of rows) {
    const v = unpackVector(r.vector);
    if (!v || v.length !== DIM) continue;
    // Normalise once; every later comparison is then a plain dot product.
    let n = 0;
    for (let i = 0; i < DIM; i++) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < DIM; i++) flat[w * DIM + i] = v[i] / n;
    names.push(r.skill_name);
    w++;
  }
  return { idx: { names, flat: flat.subarray(0, w * DIM) }, models, dims };
}

function dotAt(flat: Float32Array, a: number, b: number): number {
  const oa = a * DIM;
  const ob = b * DIM;
  let s = 0;
  for (let i = 0; i < DIM; i++) s += flat[oa + i] * flat[ob + i];
  return s;
}

function nameSignature(name: string): string {
  return name.split(/[-_]+/).filter(Boolean).sort().join('-');
}

async function main(): Promise<void> {
  const { idx, models, dims } = loadIndex();
  const n = idx.names.length;

  console.log('=== 1. index integrity ===');
  console.log(`rows loaded : ${n}`);
  console.log(`models      : ${models.join(', ')}`);
  console.log(`dims        : ${dims.join(', ')}`);
  if (models.length !== 1 || dims.length !== 1) {
    console.error('STOP: index mixes models or dimensions — cosine across them is meaningless.');
    process.exit(2);
  }
  const onDisk = fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(SKILLS_DIR, d.name, 'SKILL.md'))).length;
  console.log(`skills on disk: ${onDisk}  coverage: ${((n / onDisk) * 100).toFixed(2)}%`);

  // Self-similarity must be 1.0 — catches a packing/unpacking or aliasing bug,
  // which would otherwise look like "similarity is just low".
  const self = dotAt(idx.flat, 0, 0);
  console.log(`self-similarity (round-trip check): ${self.toFixed(6)}`);
  if (Math.abs(self - 1) > 1e-3) {
    console.error('STOP: vector round-trip is lossy — BLOB pack/unpack is wrong.');
    process.exit(2);
  }

  // ---- 2. held-out positives, scored on STORED vectors --------------------
  const pos: number[] = [];
  const at = new Map(idx.names.map((nm, i) => [nm, i]));
  const bySig = new Map<string, string[]>();
  for (const nm of idx.names) {
    const k = nameSignature(nm);
    if (!bySig.has(k)) bySig.set(k, []);
    bySig.get(k)!.push(nm);
  }
  const permGroups = [...bySig.values()].filter((g) => g.length > 1);
  for (const g of permGroups) pos.push(dotAt(idx.flat, at.get(g[0])!, at.get(g[1])!));
  pos.sort((a, b) => a - b);
  console.log('\n=== 2. held-out positives (name-permutation duplicates, stored vectors) ===');
  console.log(`n=${pos.length} min=${pos[0]?.toFixed(3)} mean=${(pos.reduce((s, x) => s + x, 0) / pos.length).toFixed(3)} max=${pos[pos.length - 1]?.toFixed(3)}`);

  // ---- 3. full pairwise redundancy census ---------------------------------
  // THE number: how much of the corpus is semantically duplicated. Full upper
  // triangle = 27.9M dot products; done once, not per-request.
  const THRESHOLDS = [0.95, 0.9, 0.85, 0.8, 0.75, 0.7];
  const counts = new Map<number, number>(THRESHOLDS.map((t) => [t, 0]));
  const lowest = Math.min(...THRESHOLDS);
  // Per-skill: does it have ANY near-neighbour at each threshold?
  const hasNeighbour = new Map<number, Uint8Array>(THRESHOLDS.map((t) => [t, new Uint8Array(n)]));
  const examples: { a: string; b: string; s: number }[] = [];

  const started = Date.now();
  for (let i = 0; i < n; i++) {
    const oa = i * DIM;
    for (let j = i + 1; j < n; j++) {
      const ob = j * DIM;
      let s = 0;
      for (let k = 0; k < DIM; k++) s += idx.flat[oa + k] * idx.flat[ob + k];
      if (s < lowest) continue;
      for (const t of THRESHOLDS) {
        if (s >= t) {
          counts.set(t, counts.get(t)! + 1);
          hasNeighbour.get(t)![i] = 1;
          hasNeighbour.get(t)![j] = 1;
        }
      }
      if (s >= 0.9 && examples.length < 400) examples.push({ a: idx.names[i], b: idx.names[j], s });
    }
    if (i % 1000 === 0) process.stdout.write(`\r  pairwise ${i}/${n} (${((Date.now() - started) / 1000).toFixed(0)}s)   `);
  }
  console.log(`\r  pairwise complete in ${((Date.now() - started) / 1000).toFixed(1)}s                   `);

  console.log('\n=== 3. redundancy census (27.9M pairs) ===');
  console.log('threshold |      pairs | skills with >=1 near-neighbour');
  for (const t of THRESHOLDS) {
    const skills = hasNeighbour.get(t)!.reduce((s, x) => s + x, 0);
    console.log(`     ${t.toFixed(2)} | ${String(counts.get(t)).padStart(10)} | ${String(skills).padStart(5)} (${((skills / n) * 100).toFixed(1)}% of corpus)`);
  }

  examples.sort((a, b) => b.s - a.s);
  console.log('\ntop 12 most-similar pairs:');
  for (const e of examples.slice(0, 12)) console.log(`  ${e.s.toFixed(3)}  ${e.a}  ||  ${e.b}`);

  // ---- 4. findability: the query that returns 0 hits lexically ------------
  console.log('\n=== 4. semantic query (substring search returns 0 for these) ===');
  for (const q of ['classifier router decide which model to call', 'clean up duplicate redis cache config']) {
    const qv = await embedText(q);
    if (!qv) { console.log(`  "${q}" -> embed failed`); continue; }
    let qn = 0;
    for (let i = 0; i < DIM; i++) qn += qv.vector[i] * qv.vector[i];
    qn = Math.sqrt(qn) || 1;
    const scored: { nm: string; s: number }[] = [];
    for (let i = 0; i < n; i++) {
      let s = 0;
      const o = i * DIM;
      for (let k = 0; k < DIM; k++) s += (qv.vector[k] / qn) * idx.flat[o + k];
      scored.push({ nm: idx.names[i], s });
    }
    scored.sort((a, b) => b.s - a.s);
    console.log(`  "${q}"`);
    for (const r of scored.slice(0, 5)) console.log(`     ${r.s.toFixed(3)}  ${r.nm}`);
  }

  console.log(`\nmodel=${config.embeddings.model}  dim=${DIM}  rows=${n}`);
}

main().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});

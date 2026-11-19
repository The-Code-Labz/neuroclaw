import 'dotenv/config';
import { getDb } from '../src/db';
import { unpackVector, cosine } from '../src/memory/embeddings';

const rows = getDb().prepare('SELECT skill_name, vector, dim, model FROM skill_embeddings').all() as
  { skill_name: string; vector: Buffer; dim: number; model: string }[];
const vecs = rows.map(r => ({ n: r.skill_name, v: unpackVector(r.vector)! }));
console.log(`rows=${rows.length} models=${[...new Set(rows.map(r=>r.model))].join(',')} dims=${[...new Set(rows.map(r=>r.dim))].join(',')}`);

const bands = [0.98, 0.95, 0.93, 0.90, 0.85, 0.80];
const counts = new Map<number, number>(bands.map(b => [b, 0]));
const skillsWithNbr = new Map<number, Set<string>>(bands.map(b => [b, new Set<string>()]));
const top: { a: string; b: string; s: number }[] = [];
const t0 = Date.now();
for (let i = 0; i < vecs.length; i++) {
  for (let j = i + 1; j < vecs.length; j++) {
    const s = cosine(vecs[i].v, vecs[j].v);
    if (s < 0.80) continue;
    for (const b of bands) if (s >= b) { counts.set(b, counts.get(b)! + 1); skillsWithNbr.get(b)!.add(vecs[i].n); skillsWithNbr.get(b)!.add(vecs[j].n); }
    if (s >= 0.95) top.push({ a: vecs[i].n, b: vecs[j].n, s });
  }
}
console.log(`scan ${((Date.now()-t0)/1000).toFixed(1)}s`);
for (const b of bands) console.log(`>=${b.toFixed(2)}  pairs=${String(counts.get(b)).padStart(7)}  skills=${String(skillsWithNbr.get(b)!.size).padStart(5)} (${(skillsWithNbr.get(b)!.size/rows.length*100).toFixed(1)}%)`);
top.sort((x,y)=>y.s-x.s);
console.log('\ntop >=0.95 (first 12):');
for (const t of top.slice(0,12)) console.log(`  ${t.s.toFixed(4)}  ${t.a}  ||  ${t.b}`);
console.log(`\npairs in [0.80,0.95) = ${counts.get(0.80)! - counts.get(0.95)!}`);

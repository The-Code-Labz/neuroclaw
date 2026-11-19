import 'dotenv/config';
import { getDb } from '../src/db';
import { unpackVector, cosine } from '../src/memory/embeddings';
const rows = getDb().prepare('SELECT skill_name, vector FROM skill_embeddings').all() as { skill_name: string; vector: Buffer }[];
const vecs = rows.map(r => ({ n: r.skill_name, v: unpackVector(r.vector)! })).filter(x => x.v);
const probe = vecs[100].v;
let best = 0;
for (let rep = 0; rep < 5; rep++) {
  const t = Date.now();
  const scored = vecs.map(x => ({ n: x.n, s: cosine(probe, x.v) })).sort((a, b) => b.s - a.s);
  const ms = Date.now() - t;
  if (rep === 0) console.log(`probe=${vecs[100].n}\n  self=${scored[0].s.toFixed(3)} (${scored[0].n})\n  nearest-other=${scored[1].s.toFixed(3)} (${scored[1].n})`);
  best = rep === 0 ? ms : Math.min(best, ms);
}
console.log(`\n1-vs-${vecs.length} full scan (gate path): ${best}ms best of 5`);

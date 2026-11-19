import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import OpenAI from 'openai';
import { config } from '../src/config';
import { embedText, cosine } from '../src/memory/embeddings';

/**
 * Pre-flight probe for the skill semantic index. Proves the four things that
 * must be true BEFORE spending the full corpus embed:
 *
 *   1. The provider is reachable and returns the locked model / 1536 dims.
 *   2. The embeddings API accepts a BATCHED array input, preserves order, and
 *      reports usage tokens (batching is what turns ~20min of serial calls into
 *      ~1min — without it the pass is impractical to re-run).
 *   3. COSINE ACTUALLY DISCRIMINATES on this corpus. Lexical similarity is
 *      measured dead here (body-Jaccard@0.5 matched 0/600k pairs), so the whole
 *      plan rests on semantic similarity separating duplicates from novel work.
 *      If known-duplicate pairs do not score clearly above random pairs, the
 *      index is useless and the pass must NOT run. This is the stop condition.
 *   4. Real token count, so the $0.08 estimate is measured rather than guessed.
 *
 *   npx tsx scripts/_prove_skill_embeddings.ts
 */

const SKILLS_DIR = path.join(process.cwd(), '.claude', 'skills');
const BATCH = 64;

function skillNames(): string[] {
  return fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((n) => fs.existsSync(path.join(SKILLS_DIR, n, 'SKILL.md')))
    .sort();
}

function readSkill(name: string): string {
  return fs.readFileSync(path.join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
}

/** Token-ordered name signature: `a-b-c` and `c-a-b` collapse to the same key. */
function nameSignature(name: string): string {
  return name.split(/[-_]+/).filter(Boolean).sort().join('-');
}

async function main(): Promise<void> {
  console.log('=== config ===');
  console.log('provider :', config.embeddings.provider);
  console.log('model    :', config.embeddings.model);
  console.log('enabled  :', config.embeddings.enabled);
  console.log('minChars :', config.embeddings.minChars);
  console.log('hasKey   :', !!config.embeddings.apiKey, '| orFallbackKey:', !!config.openrouter.apiKey);

  const names = skillNames();
  console.log('\n=== corpus ===');
  console.log('skills   :', names.length);

  // ---- 1. single call through the production seam -------------------------
  const sample = readSkill(names[0]);
  let t = Date.now();
  const one = await embedText(sample);
  console.log('\n=== 1. single (production embedText) ===');
  console.log('ms=', Date.now() - t, 'dim=', one?.vector.length, 'model=', one?.model);
  if (!one) throw new Error('STOP: embedText returned null — provider unreachable or embeddings disabled.');
  if (one.vector.length !== 1536) throw new Error(`STOP: dim ${one.vector.length} != 1536`);

  // ---- 2. batch support --------------------------------------------------
  // Which lane is actually ALIVE? The production seam tries OpenAI first and
  // silently fails over to OpenRouter; `one.model` tells us which one answered.
  // Batch through whichever one is live, otherwise the probe measures a dead
  // endpoint. (Measured 2026-11-11: OpenAI returns 429 "no credits remaining",
  // so every embed call eats a ~4.5s failed primary before the fallback.)
  const viaOpenRouter = one.model.includes('/');
  const batchModel = viaOpenRouter ? one.model : config.embeddings.model;
  console.log('live lane =', viaOpenRouter ? 'OPENROUTER (fallback)' : 'OpenAI (primary)', '| batchModel =', batchModel);
  const client = viaOpenRouter
    ? new OpenAI({
        apiKey: config.openrouter.apiKey,
        baseURL: config.openrouter.baseURL,
        defaultHeaders: { 'HTTP-Referer': 'https://neuroclaw.io', 'X-Title': 'NeuroClaw' },
        maxRetries: 2,
      })
    : new OpenAI({
        apiKey: config.embeddings.apiKey,
        baseURL: config.embeddings.baseURL,
        maxRetries: 2,
      });
  const batchNames = names.slice(0, BATCH);
  const inputs = batchNames.map(readSkill);
  t = Date.now();
  const res: any = await client.embeddings.create({ model: batchModel, input: inputs });
  const batchMs = Date.now() - t;
  console.log(`\n=== 2. batch(${BATCH}) ===`);
  console.log('ms=', batchMs, 'returned=', res?.data?.length, 'dim=', res?.data?.[0]?.embedding?.length);
  console.log('usage=', JSON.stringify(res?.usage));
  const ordered = res.data.every((d: any, i: number) => d.index === i);
  console.log('index order preserved=', ordered);
  if (res.data.length !== BATCH) throw new Error('STOP: batch did not return one vector per input.');
  if (!ordered) throw new Error('STOP: batch response order not guaranteed — cannot zip back to skill names.');

  const perItemMs = batchMs / BATCH;
  console.log(`per-item ms (batched)= ${perItemMs.toFixed(1)}  | projected full pass = ${((perItemMs * names.length) / 1000 / 60).toFixed(1)} min`);

  // ---- 4. measured cost --------------------------------------------------
  const batchTokens = res?.usage?.prompt_tokens ?? res?.usage?.total_tokens ?? 0;
  const batchChars = inputs.reduce((s, x) => s + x.length, 0);
  const charsPerTok = batchChars / batchTokens;
  const allChars = names.reduce((s, n) => s + fs.statSync(path.join(SKILLS_DIR, n, 'SKILL.md')).size, 0);
  const projTokens = allChars / charsPerTok;
  console.log('\n=== 4. measured cost ===');
  console.log(`chars/token = ${charsPerTok.toFixed(2)} (measured, not assumed)`);
  console.log(`corpus chars = ${allChars} -> projected tokens = ${Math.round(projTokens)}`);
  console.log(`projected cost @ $0.02/1M = $${((projTokens / 1_000_000) * 0.02).toFixed(4)}`);

  // ---- 3. THE STOP CONDITION: does cosine discriminate? -------------------
  // Positives: name-permutation groups (`a-b-c` vs `c-b-a`) — independently
  // identified duplicates that do NOT rely on embeddings to find, so they are a
  // fair held-out positive set.
  const bySig = new Map<string, string[]>();
  for (const n of names) {
    const k = nameSignature(n);
    if (!bySig.has(k)) bySig.set(k, []);
    bySig.get(k)!.push(n);
  }
  const permGroups = [...bySig.values()].filter((g) => g.length > 1);
  const positives: [string, string][] = permGroups.map((g) => [g[0], g[1]] as [string, string]);

  // Negatives: random pairs from different signature groups.
  const rng = (() => { let s = 42; return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff; })();
  const negatives: [string, string][] = [];
  while (negatives.length < Math.max(30, positives.length * 3)) {
    const a = names[Math.floor(rng() * names.length)];
    const b = names[Math.floor(rng() * names.length)];
    if (a !== b && nameSignature(a) !== nameSignature(b)) negatives.push([a, b]);
  }

  const needed = [...new Set(positives.flat().concat(negatives.flat()))];
  console.log(`\n=== 3. discrimination test ===`);
  console.log(`permutation groups=${permGroups.length} positives=${positives.length} negatives=${negatives.length} uniqueSkillsToEmbed=${needed.length}`);

  const vecs = new Map<string, Float32Array>();
  for (let i = 0; i < needed.length; i += BATCH) {
    const chunk = needed.slice(i, i + BATCH);
    const r: any = await client.embeddings.create({
      model: batchModel,
      input: chunk.map(readSkill),
    });
    r.data.forEach((d: any, j: number) => vecs.set(chunk[j], new Float32Array(d.embedding)));
  }

  const score = (pairs: [string, string][]) =>
    pairs
      .map(([a, b]) => cosine(vecs.get(a)!, vecs.get(b)!))
      .filter((x) => Number.isFinite(x))
      .sort((x, y) => x - y);

  const pos = score(positives);
  const neg = score(negatives);
  const q = (arr: number[], p: number) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];
  const mean = (arr: number[]) => arr.reduce((s, x) => s + x, 0) / arr.length;

  console.log(`positives: n=${pos.length} min=${pos[0]?.toFixed(3)} p50=${q(pos, 0.5)?.toFixed(3)} mean=${mean(pos).toFixed(3)} max=${pos[pos.length - 1]?.toFixed(3)}`);
  console.log(`negatives: n=${neg.length} min=${neg[0]?.toFixed(3)} p50=${q(neg, 0.5)?.toFixed(3)} mean=${mean(neg).toFixed(3)} p95=${q(neg, 0.95)?.toFixed(3)} max=${neg[neg.length - 1]?.toFixed(3)}`);

  const sep = mean(pos) - mean(neg);
  const overlap = pos.filter((p) => p <= q(neg, 0.95)).length;
  console.log(`\nmean separation = ${sep.toFixed(3)}`);
  console.log(`positives at or below neg-p95 (false negatives) = ${overlap}/${pos.length}`);

  // A usable index needs the duplicate population clearly above the random
  // population. If the gap is small the corpus is semantically uniform and
  // cosine cannot gate skill creation either.
  if (sep < 0.10) {
    console.log('\nVERDICT: STOP — cosine does not separate known duplicates from random pairs on this corpus.');
    process.exit(2);
  }
  console.log('\nVERDICT: PROCEED — semantic similarity discriminates. Suggested dedupe review threshold:');
  console.log(`  review >= ${q(neg, 0.95).toFixed(2)} (neg p95)   high-confidence >= ${Math.max(q(neg, 0.95) + 0.05, q(pos, 0.25)).toFixed(2)}`);
  console.log('  (thresholds are CALIBRATION INPUT, not final — proposal-only sweep must confirm.)');
}

main().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});

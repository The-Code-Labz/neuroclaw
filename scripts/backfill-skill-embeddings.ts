import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { config } from '../src/config';
import { getDb } from '../src/db';
import { embedTextBatch, packVector } from '../src/memory/embeddings';
import { buildSkillEmbedText, MAX_EMBED_CHARS } from '../src/skills/skill-index';

/**
 * Backfill the semantic index over .claude/skills (table: skill_embeddings).
 *
 *   npx tsx scripts/backfill-skill-embeddings.ts                 # dry-run (default)
 *   npx tsx scripts/backfill-skill-embeddings.ts --apply         # embed + write
 *   npx tsx scripts/backfill-skill-embeddings.ts --apply --force # re-embed unchanged rows too
 *   npx tsx scripts/backfill-skill-embeddings.ts --apply --limit 200
 *
 * WHY THIS EXISTS
 * ---------------
 * Skill lookup is substring matching, which returns 0 hits across 7.4k skills,
 * and the forge's novelty gate compares 120-char descriptions by keyword
 * overlap. Both are lexical, and lexical is measured dead on this corpus:
 * body-Jaccard@0.5 matched 0 of 600k sampled pairs. The skills are semantically
 * redundant but lexically diverse — the one combination keyword matching cannot
 * touch. Proven on 7 independently-identified duplicate pairs (name
 * permutations, body-Jaccard 0.09-0.22, i.e. lexically indistinguishable from
 * random) which cosine scores 0.768-0.904 against a random-pair max of 0.543.
 *
 * IDEMPOTENT. Keyed on content_hash of the embedded text, so a re-run only
 * touches new or edited skills. Safe to interrupt and resume — each batch is
 * committed before the next request goes out, so a crash costs one batch, not
 * the pass.
 *
 * This script only BUILDS the index. It deletes nothing and proposes nothing.
 */

const APPLY = process.argv.includes('--apply');
const FORCE = process.argv.includes('--force');
const LIMIT = (() => {
  const i = process.argv.indexOf('--limit');
  return i >= 0 ? parseInt(process.argv[i + 1] ?? '0', 10) : 0;
})();

const SKILLS_DIR = path.join(process.cwd(), '.claude', 'skills');
const BATCH = 64;

// Cap + embed-text construction live in src/skills/skill-index.ts — the forge
// scores candidates against this index, so the two MUST build identical text.
const MAX_CHARS = MAX_EMBED_CHARS;

interface Row {
  name: string;
  text: string;
  hash: string;
  chars: number;
  truncated: boolean;
}

function listSkills(): string[] {
  if (!fs.existsSync(SKILLS_DIR)) throw new Error(`no skills dir at ${SKILLS_DIR}`);
  return fs
    .readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((n) => fs.existsSync(path.join(SKILLS_DIR, n, 'SKILL.md')))
    .sort();
}

/**
 * Embedded text = skill name + full SKILL.md body.
 *
 * The name is prepended because it carries real signal the body often omits
 * (`diagnose-llm-slow-inference`), and the body is used WHOLE rather than just
 * the frontmatter description because the description is 120 chars and proved
 * useless for discrimination. Verified the corpus is not template-dominated
 * before committing to this: the most common content line appears 72 times
 * across 2000 files, so body embeddings reflect content, not scaffolding.
 */
function buildRow(name: string): Row {
  const raw = fs.readFileSync(path.join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
  const e = buildSkillEmbedText(name, raw);
  return { name, text: e.text, hash: e.hash, chars: e.chars, truncated: e.truncated };
}

function main(): Promise<void> {
  const db = getDb();
  const names = listSkills();
  const all = names.map(buildRow);

  const existing = new Map<string, string>(
    (db.prepare('SELECT skill_name, content_hash FROM skill_embeddings').all() as
      { skill_name: string; content_hash: string }[]).map((r) => [r.skill_name, r.content_hash]),
  );

  const floor = config.embeddings.minChars;
  const tooShort = all.filter((r) => r.text.trim().length < floor);
  const eligible = all.filter((r) => r.text.trim().length >= floor);

  let todo = FORCE ? eligible : eligible.filter((r) => existing.get(r.name) !== r.hash);
  if (LIMIT > 0) todo = todo.slice(0, LIMIT);

  const totalChars = todo.reduce((s, r) => s + r.chars, 0);
  console.log('=== skill embedding backfill ===');
  console.log(`mode         : ${APPLY ? 'APPLY' : 'DRY-RUN'}${FORCE ? ' --force' : ''}${LIMIT ? ` --limit ${LIMIT}` : ''}`);
  console.log(`model        : ${config.embeddings.model} (enabled=${config.embeddings.enabled}, minChars=${floor})`);
  console.log(`skills found : ${names.length}`);
  console.log(`already have : ${existing.size}`);
  console.log(`too short    : ${tooShort.length}${tooShort.length ? ` (skipped, e.g. ${tooShort.slice(0, 3).map((r) => r.name).join(', ')})` : ''}`);
  console.log(`truncated    : ${todo.filter((r) => r.truncated).length} (>${MAX_CHARS} chars)`);
  console.log(`to embed     : ${todo.length}  (${totalChars} chars, ~${Math.round(totalChars / 5.03)} tokens, ~$${(((totalChars / 5.03) / 1_000_000) * 0.02).toFixed(4)})`);

  if (!APPLY) {
    console.log('\nDry-run. Re-run with --apply to embed and write.');
    return Promise.resolve();
  }
  if (todo.length === 0) {
    console.log('\nNothing to do — index is current.');
    return Promise.resolve();
  }

  const upsert = db.prepare(`
    INSERT INTO skill_embeddings (skill_name, content_hash, model, dim, vector, chars, truncated, embedded_at)
    VALUES (@skill_name, @content_hash, @model, @dim, @vector, @chars, @truncated, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    ON CONFLICT(skill_name) DO UPDATE SET
      content_hash = excluded.content_hash,
      model        = excluded.model,
      dim          = excluded.dim,
      vector       = excluded.vector,
      chars        = excluded.chars,
      truncated    = excluded.truncated,
      embedded_at  = excluded.embedded_at
  `);

  return (async () => {
    const started = Date.now();
    let written = 0;
    let failed = 0;
    let tokens = 0;
    const models = new Set<string>();

    for (let i = 0; i < todo.length; i += BATCH) {
      const chunk = todo.slice(i, i + BATCH);
      const res = await embedTextBatch(chunk.map((r) => r.text));

      if (!res.model) {
        failed += chunk.length;
        console.warn(`  batch ${i}-${i + chunk.length}: FAILED (no model returned) — continuing`);
        continue;
      }
      models.add(res.model);
      tokens += res.tokens;

      // Commit each batch before issuing the next request, so an interrupt
      // costs one batch rather than the whole pass.
      const tx = db.transaction((items: { row: Row; vec: Float32Array }[]) => {
        for (const { row, vec } of items) {
          upsert.run({
            skill_name:   row.name,
            content_hash: row.hash,
            model:        res.model,
            dim:          vec.length,
            vector:       packVector(vec),
            chars:        row.chars,
            truncated:    row.truncated ? 1 : 0,
          });
        }
      });

      const ok: { row: Row; vec: Float32Array }[] = [];
      chunk.forEach((row, j) => {
        const vec = res.vectors[j];
        if (vec && vec.length > 0) ok.push({ row, vec });
        else failed++;
      });
      tx(ok);
      written += ok.length;

      const pct = Math.min(100, Math.round(((i + chunk.length) / todo.length) * 100));
      process.stdout.write(`\r  ${pct}%  written=${written} failed=${failed} tokens=${tokens}   `);
    }

    const secs = (Date.now() - started) / 1000;
    const dims = db.prepare('SELECT DISTINCT dim FROM skill_embeddings').all() as { dim: number }[];
    console.log(`\n\nwritten   : ${written}`);
    console.log(`failed    : ${failed}`);
    console.log(`tokens    : ${tokens}  (actual cost ~$${((tokens / 1_000_000) * 0.02).toFixed(4)})`);
    console.log(`elapsed   : ${secs.toFixed(1)}s`);
    console.log(`models    : ${[...models].join(', ')}`);
    console.log(`rows total: ${(db.prepare('SELECT COUNT(*) c FROM skill_embeddings').get() as { c: number }).c}`);
    console.log(`dims in db: ${dims.map((d) => d.dim).join(', ')}`);

    // One index must mean one metric space. Mixed dims is silent retrieval
    // corruption, so say it loudly rather than leaving it to a reader to notice.
    if (dims.length > 1) {
      console.error('\nWARNING: skill_embeddings contains MULTIPLE dimensions. Cosine across them is meaningless. Re-embed with a single model.');
      process.exitCode = 3;
    }
  })();
}

main().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});

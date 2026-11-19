import crypto from 'crypto';

import { getDb } from '../db';
import { config } from '../config';
import { logger } from '../utils/logger';
import { embedText, packVector, unpackVector, cosine, canonicalEmbedModel } from '../memory/embeddings';

/**
 * Semantic index over .claude/skills (table: skill_embeddings).
 *
 * SINGLE COMPOSITION POINT for three things that MUST agree or the index is
 * silently meaningless:
 *   1. how the embedded text is built from a skill  (buildSkillEmbedText)
 *   2. how a row is hashed for idempotency          (same function)
 *   3. how a query is scored against the index      (findNearestSkill)
 *
 * The backfill script and the forge both go through here. They used to each
 * build their own text — which compares a candidate rendered one way against
 * rows embedded another way, and fails by making slightly worse decisions
 * forever rather than by raising anything.
 *
 * MEASURED, 2026-11-11, full 27.9M-pair census over the live 7,472-skill index
 * (text-embedding-3-small, 1536d):
 *   - 7 independently-identified duplicate pairs (name permutations, body-
 *     Jaccard 0.09-0.22 — lexically indistinguishable from random pairs)
 *     score 0.775-0.901.
 *   - random-pair maximum is 0.543.
 * So 0.80 sits inside a verified, empty gap between the two populations.
 *
 * SCALE WARNING: those numbers are DOCUMENT-to-DOCUMENT. A short query against
 * a full document is length-asymmetric and scores far lower — real retrieval
 * hits measured 0.48-0.57, i.e. BELOW the random-document-pair ceiling. Do not
 * reuse the dedupe thresholds for query-time retrieval; they are different
 * scales and must be calibrated separately.
 */

/**
 * Hard cap on embedded chars. text-embedding-3-small accepts 8191 tokens;
 * measured 5.03 chars/token on this corpus => ~41k chars. 38k leaves headroom
 * for token-dense outliers (code blocks tokenize far worse than prose). An
 * over-length request is a hard 400 that kills the whole batch, not just the
 * one input, so it is capped rather than risked.
 */
export const MAX_EMBED_CHARS = 38_000;

export interface SkillEmbedText {
  text:      string;
  hash:      string;
  chars:     number;
  truncated: boolean;
}

/**
 * Embedded text = skill name + full SKILL.md (frontmatter included).
 *
 * The name is prepended because it carries real signal the body often omits
 * (`diagnose-llm-slow-inference`). The body is used WHOLE rather than just the
 * frontmatter description because the description is 120 chars and measured
 * useless for discrimination. Verified the corpus is not template-dominated
 * before committing to this: the most common content line appears 72 times
 * across 2,000 files, so body embeddings reflect content, not scaffolding.
 *
 * `markdown` must be the literal SKILL.md bytes — read from disk for an
 * existing skill, or renderSkillMarkdown() for a candidate that does not exist
 * yet. Anything else compares across text shapes.
 */
export function buildSkillEmbedText(name: string, markdown: string): SkillEmbedText {
  const joined = `${name}\n\n${markdown}`.trim();
  const truncated = joined.length > MAX_EMBED_CHARS;
  const text = truncated ? joined.slice(0, MAX_EMBED_CHARS) : joined;
  return {
    text,
    hash: crypto.createHash('sha256').update(text).digest('hex'),
    chars: text.length,
    truncated,
  };
}

export interface NearestSkill {
  name:  string;
  score: number;
}

/**
 * Nearest neighbour over the index, by cosine.
 *
 * Rows are filtered on (model, dim) rather than trusting every row came from
 * the same embedder: cosine across two metric spaces is not a weaker signal,
 * it is a meaningless one, and the failure is silent. Measured 56ms for a full
 * 7,472-row scan, so a linear pass is fine at this size — see the sqlite-BLOB
 * rationale in memory/embeddings.ts for why there is no vector store.
 */
export function findNearestSkill(
  vector: Float32Array,
  model: string,
  opts: { exclude?: string } = {},
): NearestSkill | null {
  let rows: { skill_name: string; vector: Buffer }[];
  try {
    rows = getDb()
      .prepare('SELECT skill_name, vector FROM skill_embeddings WHERE model = ? AND dim = ?')
      // Canonicalized on BOTH sides: the OpenRouter lane used to return a
      // provider-prefixed wire name, so a lane switch silently reduced this
      // filter to zero rows and every decision became "nothing is similar".
      .all(canonicalEmbedModel(model), vector.length) as { skill_name: string; vector: Buffer }[];
  } catch (err) {
    logger.warn('skill-index: nearest lookup failed', { reason: String(err) });
    return null;
  }

  let best: NearestSkill | null = null;
  for (const r of rows) {
    if (opts.exclude && r.skill_name === opts.exclude) continue;
    const v = unpackVector(r.vector);
    if (!v) continue;
    const s = cosine(vector, v);
    if (!best || s > best.score) best = { name: r.skill_name, score: s };
  }
  return best;
}

/** Embed arbitrary skill text. Returns null when embeddings are unavailable —
 *  callers must treat that as "index unavailable", not as "no match". */
export async function embedSkillText(
  text: string,
): Promise<{ vector: Float32Array; model: string } | null> {
  try {
    return await embedText(text, 1);
  } catch (err) {
    logger.warn('skill-index: embed failed', { reason: String(err) });
    return null;
  }
}

/**
 * Upsert one row. MUST be called after any write that changes a skill's
 * SKILL.md, or the index keeps scoring the pre-edit text: a patched skill
 * would stay eligible for the same patch forever, and the next candidate is
 * compared against content that no longer exists. Stale-index-after-write is
 * the quiet failure mode of every embedding cache.
 */
export function upsertSkillEmbedding(
  name: string,
  embed: SkillEmbedText,
  vector: Float32Array,
  model: string,
): boolean {
  try {
    getDb()
      .prepare(
        `INSERT INTO skill_embeddings
           (skill_name, content_hash, model, dim, vector, chars, truncated, embedded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
         ON CONFLICT(skill_name) DO UPDATE SET
           content_hash = excluded.content_hash,
           model        = excluded.model,
           dim          = excluded.dim,
           vector       = excluded.vector,
           chars        = excluded.chars,
           truncated    = excluded.truncated,
           embedded_at  = excluded.embedded_at`,
      )
      .run(name, embed.hash, canonicalEmbedModel(model), vector.length, packVector(vector), embed.chars, embed.truncated ? 1 : 0);
    return true;
  } catch (err) {
    logger.warn('skill-index: upsert failed', { name, reason: String(err) });
    return false;
  }
}

/** Rows currently indexed for the configured model/dim. Used for observability
 *  — a zero here means every semantic decision is running blind. */
export function indexedCount(): number | null {
  try {
    const row = getDb()
      .prepare('SELECT COUNT(*) AS n FROM skill_embeddings WHERE model = ?')
      .get(canonicalEmbedModel(config.embeddings.model)) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return null;
  }
}

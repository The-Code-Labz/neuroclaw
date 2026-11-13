// KB embeddings. Reuses memory/embeddings.embedText but enforces the locked
// model + dimension so new KB vectors stay comparable to the existing ones.
import { embedText , canonicalEmbedModel, activeEmbedSource } from '../memory/embeddings';
import { config } from '../config';
import { logger } from '../utils/logger';

const EXPECTED_DIM = 1536;

/** Normalize "openai/text-embedding-3-small" → "text-embedding-3-small". */
// Was a local copy of this logic. Pointed at the shared helper so the two
// cannot drift: a provider prefix is a transport detail, and treating the
// prefixed and bare names as different models blinded the whole skill index
// once (2026-11-11) with no error of any kind.
const normalizeModel = canonicalEmbedModel;

/**
 * Fail-loud config check. Call once at boot when KB is enabled.
 * Guards against the two silent-failure modes: embeddings globally disabled,
 * and a live model that won't match the KB's existing embedded vectors.
 */
export function assertKbEmbeddingHealthy(): void {
  if (!config.kb.enabled) return;
  if (!config.embeddings.enabled) {
    throw new Error('kb: KB_ENABLED=true but MEMORY_EMBEDDINGS_ENABLED is false — KB rows would never get embeddings. Enable embeddings or disable KB.');
  }
  if (normalizeModel(config.embeddings.model) !== normalizeModel(config.kb.embeddingModel)) {
    throw new Error(`kb: live embedding model "${config.embeddings.model}" != KB model "${config.kb.embeddingModel}". New vectors would not match the KB's existing embedded vectors.`);
  }
}

/**
 * Fail-loud config check for the Supabase memory backend. Call at boot when
 * MEMORY_BACKEND=supabase. Same two failure modes as the KB guard: embeddings
 * off, or a live model that won't match the imported memory BLOBs (which are
 * all text-embedding-3-small / 1536).
 */
export function assertMemoryEmbeddingHealthy(): void {
  if (config.memory.backend !== 'supabase') return;
  if (!config.embeddings.enabled) {
    throw new Error('mem: MEMORY_BACKEND=supabase but MEMORY_EMBEDDINGS_ENABLED is false — new memories would never get embeddings.');
  }

  // ── Space interlock (the important one).
  //
  // The old check compared the live MODEL NAME to a hardcoded string. That is
  // no longer sufficient now that a second provider can serve 1536-dim vectors:
  // the real invariant is that the live primary lane must produce the same
  // GEOMETRY as the vectors already in the table.
  //
  // Why this must throw rather than warn: neuroclaw_kb.match_memories filters
  // only `where embedding is not null` — there is no model/source predicate. A
  // mismatched primary therefore does not error, return empty, or degrade
  // gracefully; it cosine-ranks the query against 84k vectors from a foreign
  // space and returns the top 20 by a meaningless score. Measured 2026-11-12:
  // recall@1 drops 90.0% -> 0.0% (MRR 0.940 -> 0.067, i.e. chance). Refusing to
  // boot is the only honest response to that.
  const live = activeEmbedSource();
  if (live !== config.embeddings.corpusSource) {
    throw new Error(
      `mem: live embedding source "${live}" != corpus source "${config.embeddings.corpusSource}". ` +
      `The stored vectors are in a different metric space, and match_memories has no source filter, ` +
      `so recall would silently collapse to chance. Re-embed the corpus with the new lane first ` +
      `(scripts/reembed-memory-corpus.ts), THEN set MEMORY_EMBEDDING_CORPUS_SOURCE=${live}.`,
    );
  }
}

/**
 * Embed text for the MEMORY corpus. Deliberately separate from embedKbText.
 *
 * These two corpora are independent and may legitimately sit in different
 * spaces (memory on Preceptor, KB still on OpenAI). They were sharing one
 * embedder, which meant the KB's pinned-model guard silently governed memory
 * writes too: with a local primary, embedKbText would reject every Preceptor
 * vector as a "model mismatch" and memory would just quietly stop getting
 * embeddings at all.
 *
 * Returns the provenance `source` so the caller can record it on the row.
 */
export async function embedMemoryText(
  text: string,
  minChars?: number,
): Promise<{ vector: number[]; model: string; source: string } | null> {
  const res = await embedText(text, minChars);
  if (!res) return null;
  if (res.vector.length !== EXPECTED_DIM) {
    logger.warn('mem: unexpected embedding dim', { got: res.vector.length, expected: EXPECTED_DIM });
    return null;
  }
  // Refuse to write a vector from a space the corpus is not in. Same reasoning
  // as the boot interlock, enforced per-write because the lane can change
  // mid-process (a fallback event) long after boot passed.
  if (res.source !== config.embeddings.corpusSource) {
    logger.warn('mem: embedding source does not match corpus — refusing to store', {
      got: res.source, corpus: config.embeddings.corpusSource,
    });
    return null;
  }
  return { vector: Array.from(res.vector), model: res.model, source: res.source };
}

/**
 * Fail-LOUD-ish config check for the memory subsystem as a whole. Unlike the two
 * asserts above this never throws — it WARNS, because an inert memory store is a
 * degraded mode, not a broken boot.
 *
 * Why this exists: memory fails *silently*. The extractor's LLM call is what
 * writes memories, and on failure it `return null`s (memory-extractor.ts:206/224)
 * — so with no usable background credential the store simply stays empty forever
 * and `search_memory` returns nothing. A fresh clone (public release ships no
 * secrets) looks identical to "memory is broken". This turns that mystery into
 * one actionable line at boot.
 *
 * Two independent degradations, reported separately:
 *  1. No extract credential  → memories are NEVER WRITTEN (hard: store stays empty).
 *  2. Embeddings disabled    → recall falls back to keyword matching (soft).
 */
export function warnMemoryConfigInert(): void {
  // 'none' means the operator deliberately turned memory off — nothing to warn about.
  if (config.memory.extractProvider === 'none') return;

  // The extractor's fallback lane is bgChatCompletion({preferGemini:true}) →
  // OpenRouter, with VoidAI as the only other background credential. If BOTH are
  // absent every extraction call throws and is swallowed.
  const hasExtractCredential = !!(config.openrouter.apiKey || config.voidai.bgApiKey);
  if (!hasExtractCredential) {
    logger.warn(
      'memory: INERT — no background LLM credential, so memories will never be written ' +
      '(search_memory will always return empty). Set OPENROUTER_API_KEY (or VOIDAI_BG_API_KEY) in .env to enable memory.',
      { provider: config.memory.extractProvider, backend: config.memory.backend },
    );
  }

  if (!config.embeddings.enabled) {
    logger.warn(
      'memory: embeddings are disabled (MEMORY_EMBEDDINGS_ENABLED=false) — recall is keyword-only, not semantic. ' +
      'Set MEMORY_EMBEDDINGS_ENABLED=true (needs OPENAI_API_KEY or a VoidAI key) for semantic recall.',
      { model: config.embeddings.model },
    );
  }
}

/** Embed text for the KB. Returns a number[] for the pgvector RPC, or null. */
export async function embedKbText(text: string, minChars?: number): Promise<number[] | null> {
  const res = await embedText(text, minChars);
  if (!res) return null;
  if (res.vector.length !== EXPECTED_DIM) {
    logger.warn('kb: unexpected embedding dim', { got: res.vector.length, expected: EXPECTED_DIM });
    return null;
  }
  if (normalizeModel(res.model) !== normalizeModel(config.kb.embeddingModel)) {
    logger.warn('kb: embedding model mismatch at runtime', { got: res.model, expected: config.kb.embeddingModel });
    return null;
  }
  return Array.from(res.vector);
}

// KB embeddings. Reuses memory/embeddings.embedText but enforces the locked
// model + dimension so new KB vectors stay comparable to the existing ones.
import { embedText , canonicalEmbedModel } from '../memory/embeddings';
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
  if (normalizeModel(config.embeddings.model) !== 'text-embedding-3-small') {
    throw new Error(`mem: live embedding model "${config.embeddings.model}" != text-embedding-3-small. New memory vectors would not match the imported BLOBs.`);
  }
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

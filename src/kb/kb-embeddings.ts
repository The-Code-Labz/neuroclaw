// KB embeddings. Reuses memory/embeddings.embedText but enforces the locked
// model + dimension so KB vectors stay comparable to imported Archon vectors.
import { embedText } from '../memory/embeddings';
import { config } from '../config';
import { logger } from '../utils/logger';

const EXPECTED_DIM = 1536;

/** Normalize "openai/text-embedding-3-small" → "text-embedding-3-small". */
function normalizeModel(m: string): string {
  return m.includes('/') ? m.split('/').pop()! : m;
}

/**
 * Fail-loud config check. Call once at boot when KB is enabled.
 * Guards against the two silent-failure modes: embeddings globally disabled,
 * and a live model that won't match imported Archon vectors.
 */
export function assertKbEmbeddingHealthy(): void {
  if (!config.kb.enabled) return;
  if (!config.embeddings.enabled) {
    throw new Error('kb: KB_ENABLED=true but MEMORY_EMBEDDINGS_ENABLED is false — KB rows would never get embeddings. Enable embeddings or disable KB.');
  }
  if (normalizeModel(config.embeddings.model) !== normalizeModel(config.kb.embeddingModel)) {
    throw new Error(`kb: live embedding model "${config.embeddings.model}" != KB model "${config.kb.embeddingModel}". New vectors would not match imported Archon vectors.`);
  }
}

/** Embed text for the KB. Returns a number[] for the pgvector RPC, or null. */
export async function embedKbText(text: string): Promise<number[] | null> {
  const res = await embedText(text);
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

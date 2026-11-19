// Vector embeddings for memory_index. Routes to OpenAI directly when
// OPENAI_API_KEY is set; otherwise uses the existing VoidAI-compatible client.
//
// Storage: Float32Array packed as a BLOB on memory_index.embedding. A 1536-dim
// vector is 6 KB per row. SQLite handles BLOBs natively — no extension, no
// vector store, no new infrastructure. Cosine similarity is computed in JS
// over the candidate set; for our scale (sub-10k memories per user) this is
// 0.5-2s per query and fine. If/when we cross 50k, drop in `sqlite-vec`.

import OpenAI from 'openai';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getBgClient, markVoidaiDown, isVoidaiError } from '../agent/openai-client';

let openaiClient:   OpenAI | null = null;
let orEmbedClient:  OpenAI | null = null;

/** Returns an OpenAI-compatible client for embeddings. */
function getEmbedClient(): any {
  if (config.embeddings.provider === 'openai') {
    if (!openaiClient) {
      openaiClient = new OpenAI({
        apiKey: config.embeddings.apiKey,
        baseURL: config.embeddings.baseURL,
        // Retry transient 429/5xx — embeddings (memory + KB) were failing hard on
        // brief OpenAI hiccups, returning null and silently dropping vectors.
        maxRetries: 3,
      });
    }
    return openaiClient;
  }
  return getBgClient();
}

/** Dedicated OpenRouter client for embedding fallback. */
function getOrEmbedClient(): any {
  if (!orEmbedClient) {
    orEmbedClient = new OpenAI({
      apiKey:         config.openrouter.apiKey,
      baseURL:        config.openrouter.baseURL,
      defaultHeaders: { 'HTTP-Referer': 'https://neuroclaw.io', 'X-Title': 'NeuroClaw' },
      maxRetries:     0,
    });
  }
  return orEmbedClient;
}

/**
 * Primary-provider circuit breaker.
 *
 * WHY: the primary (OpenAI) can be hard-down for a *persistent* reason — measured
 * 2026-11-11 it returned `429 You have no credits remaining` on every call. The
 * SDK is configured with maxRetries:3, so each embed burned ~4.3s retrying a
 * provider that could not possibly succeed, and only THEN fell over to
 * OpenRouter. Every memory write and KB embed paid that tax.
 *
 * A short cooldown turns that into one 4.3s probe per minute instead of one per
 * call, and self-heals the moment credits are topped up. Deliberately short: a
 * long TTL would keep us on the fallback long after the primary recovered.
 *
 * Only "the account/key is unusable" errors trip it (401/402/403/429). Transient
 * 5xx is exactly what maxRetries is for and must NOT trip the breaker.
 */
const PRIMARY_COOLDOWN_MS = 60_000;
let primaryDownUntil = 0;

function primaryIsDown(): boolean {
  return Date.now() < primaryDownUntil;
}

function notePrimaryFailure(err: unknown): void {
  const status = (err as { status?: number })?.status;
  if (status === 401 || status === 402 || status === 403 || status === 429) {
    primaryDownUntil = Date.now() + PRIMARY_COOLDOWN_MS;
    logger.warn('embeddings: primary marked down, using fallback lane', {
      status,
      cooldownMs: PRIMARY_COOLDOWN_MS,
    });
  }
}

/** OpenRouter requires provider-prefixed model ids (openai/text-embedding-3-small). */
function orModelName(model: string): string {
  return model.includes('/') ? model : `openai/${model}`;
}

/**
 * Lane-independent identity for an embedding model.
 *
 * The OpenRouter lane needs a provider-prefixed WIRE name
 * ("openai/text-embedding-3-small"); the OpenAI lane needs the bare one. That
 * prefix is a transport detail and must never reach a stored `model` column.
 *
 * WHY THIS EXISTS (live bug, found 2026-11-11): the whole 7,472-row skill index
 * was built while the OpenAI key had no credits, so every row was labelled with
 * the OpenRouter wire name. Restoring the key made the primary return the bare
 * name, and any reader filtering `WHERE model = ?` then matched ZERO rows —
 * same model, same 1536-dim space, same upstream provider, different string.
 * Nothing errored: the embed succeeded and the lookup merely returned "no
 * match", so every semantic decision silently degraded to "nothing is similar".
 *
 * Readers MUST keep filtering on (model, dim) — cosine across metric spaces is
 * meaningless, not just weaker — so the fix is to make the LABEL stable, not to
 * stop filtering.
 */
export function canonicalEmbedModel(model: string): string {
  const i = model.lastIndexOf('/');
  return i === -1 ? model : model.slice(i + 1);
}

/**
 * The text a memory row is embedded FROM. Title and summary, joined by a
 * newline — deliberately byte-identical to what the cross-encoder is handed in
 * rerankMemoryPool (`${h.title}\n${h.summary}`).
 *
 * WHY THIS EXISTS (measured 2026-11-19): all four store write paths used
 * `summary ?? title`, i.e. summary ALONE whenever a summary existed. Two
 * consequences, both silent:
 *
 *  1. Having a summary made a row LESS likely to be embedded, because the
 *     `??` discarded the longer field. A user-profiler row is
 *     title="[domain] AI models" / summary="AI models" — 9 chars, under
 *     MEMORY_EMBEDDING_MIN_CHARS, so embedText returned null and the row got
 *     no vector at all. 1,514 of 3,195 `user_model` rows (52.6% coverage)
 *     were vector-invisible, reachable by keyword only — and `user_model` is
 *     decay-exempt, so they are permanent.
 *  2. Retrieval scored a DIFFERENT string than the one it had indexed. The
 *     vector came from the summary; the cross-encoder rescored title+summary.
 *     The title is the most compressed statement of the fact (and on profiler
 *     rows carries the whole `[domain]`/`[preference]` discriminator), so the
 *     recall stage was blind to signal the precision stage relied on.
 *
 * Evidence (1,200 newest rows, 8 queries, pools of 50 rescored by the live
 * ms-marco cross-encoder, rows kept at logit ≥ -8): 111% of the rows the
 * current rule surfaces (123 vs 111), and the gain is concentrated exactly
 * where the title carries the signal — "what domains does the user work in"
 * went 4 → 16. One query lost 2. 34 of 1,200 rows cleared the min-chars floor
 * that previously did not.
 *
 * NOT a metric-space change: same model, same 1536 dims, so cosine between an
 * old summary-only vector and a new title+summary vector stays meaningful —
 * merely computed over slightly different text. Mixing is degraded, not
 * corrupt, and a re-embed resolves it.
 */
export function memoryEmbedSource(
  title?: string | null,
  summary?: string | null,
): string {
  // Filter BEFORE joining: a missing field must not leave a leading/trailing
  // newline, which would otherwise make "title only" and "summary only"
  // embed different strings than the bare field they represent.
  return [title, summary]
    .map(s => (s ?? '').trim())
    .filter(s => s.length > 0)
    .join('\n');
}

/**
 * Embed a string into a Float32 vector. Returns null when:
 *   - embeddings are disabled globally
 *   - the input is too short to be useful (below MEMORY_EMBEDDING_MIN_CHARS)
 *   - the embedding API call fails (logged, never thrown)
 *
 * Callers should treat null as "no embedding available; fall back to the
 * lexical path." Memory writes still succeed.
 */
export async function embedText(text: string, minChars?: number): Promise<{ vector: Float32Array; model: string } | null> {
  if (!config.embeddings.enabled) return null;
  const trimmed = (text ?? '').trim();
  if (trimmed.length < (minChars ?? config.embeddings.minChars)) return null;

  const model = config.embeddings.model;

  const tryEmbed = async (client: any, clientLabel: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (client as any).embeddings.create({ model, input: trimmed });
    const data = res?.data?.[0]?.embedding;
    if (!Array.isArray(data) || data.length === 0) {
      logger.warn('embedText: empty embedding response', { model, client: clientLabel });
      return null;
    }
    return { vector: new Float32Array(data as number[]), model };
  };

  // Skip the primary entirely while it is in cooldown. Done as an explicit
  // branch rather than by throwing a synthetic error: a synthetic 429 would be
  // fed back into notePrimaryFailure() and re-extend the cooldown on every
  // call, which never expires and permanently strands us on the fallback.
  if (!primaryIsDown()) {
    try {
      return await tryEmbed(getEmbedClient(), 'primary');
    } catch (err) {
      if (isVoidaiError(err)) markVoidaiDown();
      notePrimaryFailure(err);
      logger.warn('embedText: primary failed, trying OpenRouter', { model, err: (err as Error).message });
    }
  }

  {
    if (!config.openrouter.apiKey) {
      return null;
    }
    try {
      // OpenRouter requires provider-prefixed model names (e.g. "openai/text-embedding-3-small")
      const orModel = orModelName(model);
      const res = await (getOrEmbedClient() as any).embeddings.create({ model: orModel, input: trimmed });
      const data = res?.data?.[0]?.embedding;
      if (!Array.isArray(data) || data.length === 0) {
        logger.warn('embedText: empty OpenRouter embedding response', { orModel });
        return null;
      }
      // Canonical label, NOT the wire name — see canonicalEmbedModel().
      return { vector: new Float32Array(data as number[]), model: canonicalEmbedModel(orModel) };
    } catch (orErr) {
      logger.warn('embedText: OpenRouter also failed', { model, err: (orErr as Error).message });
      return null;
    }
  }
}

/**
 * Batched sibling of embedText. Embeds N strings in ONE API round-trip and
 * returns results positionally aligned with `texts` (null per slot that was
 * skipped or failed).
 *
 * WHY: embedText is one HTTP call per string. Backfilling the skill corpus is
 * 7.4k strings — serial that is ~20min on a healthy primary and ~9h with the
 * primary hard-down (4.3s of doomed retries each). Measured batched: 64 inputs
 * in 818ms (12.8ms/item), i.e. the whole corpus in ~1.6min.
 *
 * Same contract as embedText: same model, same 1536-dim space, failover is
 * same-model-only (OpenAI -> OpenRouter openai/<same model>). NEVER add a
 * different-dimension fallback here — dimensional equality is not metric-space
 * equality, and mixing spaces in one index is silent retrieval corruption.
 *
 * Order is load-bearing. The API returns a `index` field per item; we zip by
 * that rather than by array position, because positional trust is exactly the
 * kind of assumption that fails silently.
 */
export async function embedTextBatch(
  texts: string[],
  minChars?: number,
): Promise<{ vectors: (Float32Array | null)[]; model: string | null; tokens: number }> {
  const floor = minChars ?? config.embeddings.minChars;
  const out: (Float32Array | null)[] = texts.map(() => null);
  if (!config.embeddings.enabled) return { vectors: out, model: null, tokens: 0 };

  // Only send slots that clear the short-text floor; remember where they came from.
  const sendIdx: number[] = [];
  const sendTxt: string[] = [];
  texts.forEach((t, i) => {
    const trimmed = (t ?? '').trim();
    if (trimmed.length >= floor) {
      sendIdx.push(i);
      sendTxt.push(trimmed);
    }
  });
  if (sendTxt.length === 0) return { vectors: out, model: null, tokens: 0 };

  const model = config.embeddings.model;

  const run = async (client: any, useModel: string) => {
    const res = await client.embeddings.create({ model: useModel, input: sendTxt });
    const data = res?.data;
    if (!Array.isArray(data) || data.length !== sendTxt.length) {
      throw new Error(`batch size mismatch: sent ${sendTxt.length}, got ${data?.length ?? 0}`);
    }
    for (const item of data) {
      const at = typeof item?.index === 'number' ? item.index : -1;
      if (at < 0 || at >= sendIdx.length) throw new Error(`batch response index out of range: ${item?.index}`);
      const emb = item?.embedding;
      if (!Array.isArray(emb) || emb.length === 0) continue;
      out[sendIdx[at]] = new Float32Array(emb as number[]);
    }
    return {
      vectors: out,
      // Canonical label, NOT the wire name — see canonicalEmbedModel().
      model: canonicalEmbedModel(useModel),
      tokens: res?.usage?.prompt_tokens ?? res?.usage?.total_tokens ?? 0,
    };
  };

  if (!primaryIsDown()) {
    try {
      return await run(getEmbedClient(), model);
    } catch (err) {
      if (isVoidaiError(err)) markVoidaiDown();
      notePrimaryFailure(err);
      logger.warn('embedTextBatch: primary failed, trying OpenRouter', { model, n: sendTxt.length, err: (err as Error).message });
    }
  }

  if (!config.openrouter.apiKey) return { vectors: out, model: null, tokens: 0 };
  try {
    return await run(getOrEmbedClient(), orModelName(model));
  } catch (orErr) {
    logger.warn('embedTextBatch: OpenRouter also failed', { model, n: sendTxt.length, err: (orErr as Error).message });
    return { vectors: out, model: null, tokens: 0 };
  }
}

/** Pack a Float32 vector into a Buffer for SQLite BLOB storage. */
export function packVector(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

/** Unpack a SQLite BLOB back into a Float32 vector. */
export function unpackVector(buf: Buffer | null | undefined): Float32Array | null {
  if (!buf || buf.length === 0 || buf.length % 4 !== 0) return null;
  // Copy into a fresh ArrayBuffer so the Float32Array view doesn't alias
  // SQLite's internal buffer (which can be reused on subsequent reads).
  const ab = new ArrayBuffer(buf.length);
  Buffer.from(ab).set(buf);
  return new Float32Array(ab);
}

/**
 * Cosine similarity in [-1, 1]. Vectors must be the same length.
 * Returns 0 for mismatched/empty inputs rather than throwing — easier to
 * fold into ranking pipelines that mix embedded and non-embedded rows.
 */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

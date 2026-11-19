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
let localClient:    OpenAI | null = null;

/**
 * Embedding SPACE identity — the provenance tag stored on every vector.
 *
 * This is NOT cosmetic metadata. 1536 == 1536 is a coincidence of WIDTH, not of
 * geometry. Measured live 2026-11-12 over 60 real memory rows:
 *
 *   openai q    -> openai docs      recall@1 90.0%  MRR 0.940
 *   preceptor q -> preceptor docs   recall@1 88.3%  MRR 0.933
 *   preceptor q -> OPENAI docs      recall@1  0.0%  MRR 0.067   <-- chance
 *
 * and cos(preceptor(x), openai(x)) for the SAME string averages -0.0007. The
 * two spaces are orthogonal: ranking across them is not "degraded", it is
 * random. Both models are individually good; only the MIXTURE is poison.
 *
 * Therefore every reader that ranks by cosine MUST restrict to one source, and
 * every writer MUST record which source produced the vector.
 */
export const EMBED_SOURCE = {
  /** OpenAI text-embedding-3-small — direct OR proxied via OpenRouter (same upstream model ⇒ same space). */
  openai:    'openai-3-small',
  /** Preceptor gte-Qwen2-1.5B-instruct Q4_K_M, over Tailscale. */
  preceptor: 'preceptor-gte-qwen2',
} as const;
export type EmbedSource = typeof EMBED_SOURCE[keyof typeof EMBED_SOURCE];

/** Every lane in use must emit this width. A mismatch is never stored. */
export const EMBED_DIM = 1536;

/** Source tag the CURRENT primary lane produces — what readers should filter on. */
export function activeEmbedSource(): EmbedSource {
  return config.embeddings.primary === 'local' ? EMBED_SOURCE.preceptor : EMBED_SOURCE.openai;
}

/** Dedicated client for the local (Preceptor) lane. */
function getLocalEmbedClient(): any {
  if (!localClient) {
    localClient = new OpenAI({
      apiKey:  'local',                             // llama.cpp ignores auth; SDK demands non-empty
      baseURL: config.embeddings.local.baseURL,
      // NEVER retry the local lane. It is single-slot (`-np 1`), so a retry
      // queues behind the very request that is already stuck and multiplies
      // the stall we are trying to escape.
      maxRetries: 0,
    });
  }
  return localClient;
}

/**
 * Per-request timeout for a local embed, scaled by BOTH the number of inputs
 * and the total text size.
 *
 * WHY SIZE AND NOT JUST COUNT (measured live 2026-11-19, Preceptor):
 *
 *     1 input,    100 chars ->    313ms
 *     1 input,  2,000 chars ->    760ms
 *     1 input,  8,000 chars ->  2,670ms
 *     1 input, 16,521 chars ->  5,484ms
 *     1 input, 32,000 chars -> 12,576ms
 *    64 inputs, 5,760 chars ->  3,121ms
 *
 * Cost is dominated by TOKENS, not by request count — a single 32k-char row
 * costs 4x a 64-input batch of short ones. The previous rule scaled with `n`
 * only and left a single embed on a flat 6s ceiling, so one long row blew the
 * budget while a 64-input batch sailed through.
 *
 * WHAT THAT ACTUALLY BROKE. 0.14% of memory rows exceed 4,000 chars (7 of
 * 5,000 sampled; all 7 exceed 10,000 — compacted-context summaries). Observed
 * end to end: rows 0-15 of a sample embedded on Preceptor in 174-484ms, row 16
 * was 16,521 chars, took 7,046ms against the flat 6s budget, timed out, and
 * tripped the 60s lane breaker — after which rows 17-23 all silently answered
 * from OpenAI in ~200ms. One oversized row strands ~60s of work.
 *
 * In the corpus migration that is not a slowdown, it is a DEADLOCK: the
 * re-embed's source guard (correctly) skips any batch that fell back, so each
 * oversized row costs ~1,280 skipped rows, and the oversized row itself can
 * never succeed. Coverage therefore never reaches 100%, and the promote step
 * refuses a partial migration. The migration could not finish.
 *
 * Coefficients are ~2x the measured marginal cost (0.39ms/char), so a row 2x
 * slower than the fit still fits. The absolute cap stays, so a pathological
 * request still cannot pin a worker indefinitely; the config floor stays, so
 * ordinary small requests are unchanged.
 */
const LOCAL_MS_PER_INPUT = 200;
const LOCAL_MS_PER_CHAR  = 0.8;

export function localTimeoutMs(inputs: number, chars: number): number {
  const scaled = 1_500 + LOCAL_MS_PER_INPUT * inputs + LOCAL_MS_PER_CHAR * chars;
  return Math.min(60_000, Math.max(config.embeddings.local.timeoutMs, Math.round(scaled)));
}

/**
 * Does a failure mean "the host is away", or merely "that request was too big"?
 *
 * The breaker exists to stop paying a full timeout per call while the box is
 * unreachable — measured 6.4s -> 0.2s on the second call. That is the right
 * behaviour for a connection-level failure, which is a property of the HOST.
 *
 * A timeout on a request we ourselves sized generously is a different thing:
 * it is a property of that ROW, it is deterministic, and every other row is
 * still perfectly servable. Tripping a 60s global cooldown for it converts one
 * bad row into ~1,280 abandoned ones (see localTimeoutMs above). So a timeout
 * only counts as "host is away" when the request was ORDINARY — i.e. it ran on
 * the base budget rather than an enlarged one. A small request timing out does
 * genuinely mean the box is struggling.
 */
export function localFailureIsHostLevel(err: unknown, budgetMs: number): boolean {
  const base = config.embeddings.local.timeoutMs;
  const msg  = String((err as Error)?.message ?? '');
  const timedOut = /timed out|timeout|aborted/i.test(msg) || (err as Error)?.name === 'APIConnectionTimeoutError';
  if (!timedOut) return true;         // refused / DNS / reset / bad response => host
  return budgetMs <= base;            // enlarged budget blown => oversized row, not the host
}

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

/**
 * Local-lane circuit breaker — SEPARATE from the primary/OpenAI one because the
 * failure mode is different in kind.
 *
 * OpenAI fails with an HTTP status. Preceptor fails by being ABSENT: the laptop
 * is asleep, Tailscale dropped, the lid is shut. Those surface as
 * ECONNREFUSED/EHOSTUNREACH (instant) or as an abort after the full timeout
 * (6s). Without a breaker, every single memory write pays that 6s while the
 * laptop is away — for a 30-memory batch that is 3 minutes of pure dead wait
 * before a single byte reaches OpenAI.
 *
 * Originally ANY failure tripped it, on the reasoning that a single-slot local
 * box has no useful "transient vs terminal" distinction. That held while every
 * request carried the same budget. It stopped holding once the budget became
 * size-scaled: a timeout on an ENLARGED budget is attributable to the row, not
 * to the host, and must not take the lane down for everything behind it. See
 * localFailureIsHostLevel().
 */
const LOCAL_COOLDOWN_MS = 60_000;
let localDownUntil = 0;

function localIsDown(): boolean {
  return Date.now() < localDownUntil;
}

/**
 * `budgetMs` is the timeout the failed request actually ran under — required to
 * tell an oversized row from an absent host. Callers must pass the same value
 * they handed the client, not re-derive it, or the two can disagree.
 */
function noteLocalFailure(err: unknown, budgetMs: number): void {
  if (!localFailureIsHostLevel(err, budgetMs)) {
    // Deliberately NOT a breaker trip. The row is unservable within budget;
    // the lane is fine. Logged at warn because a row that cannot be embedded
    // locally still needs to be visible — it will be served by the fallback
    // and therefore written in the OTHER metric space.
    logger.warn('embeddings: local lane timed out on an oversized request — lane kept UP', {
      budgetMs,
      err: (err as Error)?.message,
    });
    return;
  }
  localDownUntil = Date.now() + LOCAL_COOLDOWN_MS;
  logger.warn('embeddings: local lane (preceptor) marked down, falling back to OpenAI', {
    cooldownMs: LOCAL_COOLDOWN_MS,
    budgetMs,
    err: (err as Error)?.message,
  });
}

/** Test seam: clear both breakers so a failover test starts from a known state. */
export function _resetEmbedBreakers(): void {
  primaryDownUntil = 0;
  localDownUntil   = 0;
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
export async function embedText(text: string, minChars?: number): Promise<{ vector: Float32Array; model: string; source: EmbedSource } | null> {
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
    return { vector: new Float32Array(data as number[]), model, source: EMBED_SOURCE.openai };
  };

  // ── Local lane (Preceptor), only when explicitly made primary.
  //
  // Note the asymmetry, and that it is deliberate: when OpenAI is primary the
  // local lane is NEVER used as a fallback. Falling back the other way would
  // inject preceptor-space vectors into an openai-space corpus, which is the
  // one thing that is unrecoverable-by-retry — the write "succeeds" and the row
  // is simply never again rankable against its neighbours. Availability is
  // worth a degraded write; it is not worth a corrupted index.
  if (config.embeddings.primary === 'local' && !localIsDown()) {
    // Declared outside the try so the catch can report the budget the request
    // actually ran under. Re-deriving it in the catch would be a second source
    // of truth that could silently disagree.
    let localBudget = config.embeddings.local.timeoutMs;
    try {
      const lm  = config.embeddings.local.model;
      // Budget scales with the text, not just the request count. A flat
      // ceiling here is what let one 16,521-char row time out and take the
      // whole lane down for 60s — see localTimeoutMs().
      localBudget = localTimeoutMs(1, trimmed.length);
      const res = await getLocalEmbedClient().embeddings.create(
        { model: lm, input: trimmed },
        { timeout: localBudget, maxRetries: 0 },
      );
      const data = res?.data?.[0]?.embedding;
      if (!Array.isArray(data) || data.length === 0) throw new Error('empty local embedding response');
      // Width guard. A short/long vector must never reach storage: pgvector
      // would reject it loudly at best, and at worst it lands in a JS cosine
      // that returns 0 for every comparison.
      if (data.length !== EMBED_DIM) throw new Error(`local lane returned dim ${data.length}, expected ${EMBED_DIM}`);
      // Provenance from CONFIG, never from res.model. llama.cpp echoes back
      // whatever model string the CALLER sent (verified live 2026-11-12:
      // posting model="gte-Qwen2-1.5B-instruct" to a server holding
      // gte-qwen2-1.5b-instruct-q4_k_m.gguf returns that same string), so the
      // response field cannot attest to what actually produced the vector.
      return {
        vector: new Float32Array(data as number[]),
        model:  canonicalEmbedModel(lm),
        source: EMBED_SOURCE.preceptor,
      };
    } catch (err) {
      noteLocalFailure(err, localBudget);
      logger.warn('embedText: local lane failed, falling back to OpenAI', { err: (err as Error).message, budgetMs: localBudget });
    }
  }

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
      // Source is `openai`: OpenRouter is a PROXY to the same upstream model, so
      // the vectors are the same geometry and must share one source tag.
      return {
        vector: new Float32Array(data as number[]),
        model:  canonicalEmbedModel(orModel),
        source: EMBED_SOURCE.openai,
      };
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
): Promise<{ vectors: (Float32Array | null)[]; model: string | null; source: EmbedSource | null; tokens: number }> {
  const floor = minChars ?? config.embeddings.minChars;
  const out: (Float32Array | null)[] = texts.map(() => null);
  if (!config.embeddings.enabled) return { vectors: out, model: null, source: null, tokens: 0 };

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
  if (sendTxt.length === 0) return { vectors: out, model: null, source: null, tokens: 0 };

  const model = config.embeddings.model;

  /**
   * Run one lane. Writes into a PRIVATE buffer and only hands it back on full
   * success.
   *
   * It used to fill the shared `out` array directly, which was a latent
   * space-mixing bug: the per-item loop can throw partway (bad `index`), the
   * already-written slots survive, and the next lane then fills only the
   * REMAINING slots — yielding one batch whose vectors came from two different
   * providers while being labelled with just the second one's model. Harmless
   * while both lanes were the same OpenAI model; actively corrupting the moment
   * one lane is Preceptor.
   */
  const run = async (
    client: any,
    useModel: string,
    source: EmbedSource,
    reqOpts?: Record<string, unknown>,
  ) => {
    const res = reqOpts
      ? await client.embeddings.create({ model: useModel, input: sendTxt }, reqOpts)
      : await client.embeddings.create({ model: useModel, input: sendTxt });
    const data = res?.data;
    if (!Array.isArray(data) || data.length !== sendTxt.length) {
      throw new Error(`batch size mismatch: sent ${sendTxt.length}, got ${data?.length ?? 0}`);
    }
    const buf: (Float32Array | null)[] = texts.map(() => null);
    for (const item of data) {
      const at = typeof item?.index === 'number' ? item.index : -1;
      if (at < 0 || at >= sendIdx.length) throw new Error(`batch response index out of range: ${item?.index}`);
      const emb = item?.embedding;
      if (!Array.isArray(emb) || emb.length === 0) continue;
      if (emb.length !== EMBED_DIM) throw new Error(`lane returned dim ${emb.length}, expected ${EMBED_DIM}`);
      buf[sendIdx[at]] = new Float32Array(emb as number[]);
    }
    return {
      vectors: buf,
      // Canonical label, NOT the wire name — see canonicalEmbedModel().
      model: canonicalEmbedModel(useModel),
      source,
      tokens: res?.usage?.prompt_tokens ?? res?.usage?.total_tokens ?? 0,
    };
  };

  // Local lane first when it is primary. Same asymmetry as embedText: local is
  // never a fallback FOR OpenAI, only the reverse.
  if (config.embeddings.primary === 'local' && !localIsDown()) {
    // Total CHARACTERS, not just input count. 64 short rows and 64 compacted-
    // context rows are wildly different work (3.1s vs minutes), and scaling on
    // n alone priced them the same.
    const localChars  = sendTxt.reduce((acc, t) => acc + t.length, 0);
    const localBudget = localTimeoutMs(sendTxt.length, localChars);
    try {
      return await run(
        getLocalEmbedClient(),
        config.embeddings.local.model,
        EMBED_SOURCE.preceptor,
        { timeout: localBudget, maxRetries: 0 },
      );
    } catch (err) {
      noteLocalFailure(err, localBudget);
      logger.warn('embedTextBatch: local lane failed, falling back to OpenAI', { n: sendTxt.length, chars: localChars, budgetMs: localBudget, err: (err as Error).message });
    }
  }

  if (!primaryIsDown()) {
    try {
      return await run(getEmbedClient(), model, EMBED_SOURCE.openai);
    } catch (err) {
      if (isVoidaiError(err)) markVoidaiDown();
      notePrimaryFailure(err);
      logger.warn('embedTextBatch: primary failed, trying OpenRouter', { model, n: sendTxt.length, err: (err as Error).message });
    }
  }

  if (!config.openrouter.apiKey) return { vectors: out, model: null, source: null, tokens: 0 };
  try {
    return await run(getOrEmbedClient(), orModelName(model), EMBED_SOURCE.openai);
  } catch (orErr) {
    logger.warn('embedTextBatch: OpenRouter also failed', { model, n: sendTxt.length, err: (orErr as Error).message });
    return { vectors: out, model: null, source: null, tokens: 0 };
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

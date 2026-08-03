// Uploaded-document RAG layer (spec: uploaded-document-handling-overhaul — RAG stage).
//
// Owner: Jibril (design) — implemented here against the live KB infra.
//
// Parsed document markdown is chunked ONCE at parse time, embedded, and written
// to neuroclaw_kb.doc_chunks (pgvector, 1536-dim, text-embedding-3-small — the
// SAME locked model the KB + memory use). Rows are anchored to attachment_id and
// carry NO reference to the raw bucket object / signed URL / TTL — so when the
// raw file expires at 24h, these embeddings SURVIVE. That decouple is the point.
//
// HARD CONTRACT: flag-gated (DOC_RAG_ENABLED — defaults ON when DOC_ARCHIVE_ENABLED
// is on, unless explicitly disabled). Every function fails SOFT: on any error it
// logs and returns a null/empty result. Chunk embedding is inline (the doc_chunks
// embedding column is NOT NULL, so we can't use the KB insert-then-embed-via-job
// pattern) but the caller fires this fire-and-forget AFTER parse returns, so it
// never blocks the stream-open hot path (per A.S.A.G.I's parse-budget review).

import { createHash } from 'crypto';
import { chunkMarkdown, chunkMarkdownV2, chunkMarkdownV3, type ChunkUnit, type ChunkMetadata } from '../kb/kb-chunker';
import { embedKbText } from '../kb/kb-embeddings';
import { getSupabase } from '../db/supabase';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';
import { rerank, rerankEnabled } from './reranker';
import { bgChatCompletion } from '../agent/openai-client';
import { config } from '../config';

const DOC_TABLE = 'doc_chunks';               // resolves against neuroclaw_kb (client schema binding)
const SEARCH_RPC = 'doc_chunks_search';
const SEARCH_HYBRID_RPC = 'doc_chunks_search_hybrid';
const MAX_TOKENS = 8000;                       // matches the CHECK constraint bound

// ── Notebook RAG v2 flags (spec: 2026-07-23-notebook-rag-v2) ─────────────────
// A single master kill-switch gates EVERY v2 feature. Default OFF → all helpers
// below return false regardless of the granular flags, so retrieval + ingestion
// stay byte-identical to v1 until an operator explicitly opts in. Once the master
// is on, each granular flag enables its own slice independently (spec §9).
function flagOn(v: string | undefined): boolean { return v === 'true' || v === '1'; }

export function notebooksV2Enabled(): boolean {
  return flagOn(process.env.DOC_NOTEBOOKS_V2_ENABLED);
}
/** Hybrid RRF retrieval (vector + lexical). Requires master + own flag. */
export function ragHybridEnabled(): boolean {
  return notebooksV2Enabled() && flagOn(process.env.RAG_HYBRID_ENABLED);
}
/** Sentence-aware overlap chunking for NEW docs. Requires master + own flag. */
export function ragChunkV2Enabled(): boolean {
  return notebooksV2Enabled() && flagOn(process.env.RAG_CHUNK_V2_ENABLED);
}
/** Hierarchical chunking with metadata for NEW docs. Requires master + own flag. */
export function ragChunkV3Enabled(): boolean {
  return notebooksV2Enabled() && flagOn(process.env.RAG_CHUNK_V3_ENABLED);
}
/** Hypothetical answer embedding for ambiguous queries. Requires master + own flag. */
export function ragHydeEnabled(): boolean {
  return notebooksV2Enabled() && flagOn(process.env.RAG_HYDE_ENABLED);
}

// ── Retrieval tuning (spec: rag-quality-overhaul, Fix 1 + Fix 5) ─────────────
// Strict cosine floor applied to the FINAL output when rerank is OFF or has
// FAILED — this is the "today" quality bar and must never be relaxed on fallback.
const OUTPUT_MINSCORE = 0.30;

/** Parse a float env var, returning the fallback if the value is missing, NaN,
 *  or outside the optional bounds. */
function parseEnvFloat(name: string, fallback: number, min?: number, max?: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const v = parseFloat(raw);
  if (Number.isNaN(v)) return fallback;
  if (min !== undefined && v < min) return fallback;
  if (max !== undefined && v > max) return fallback;
  return v;
}

/** Parse an int env var, returning the fallback if the value is missing, NaN,
 *  or outside the optional bounds. */
function parseEnvInt(name: string, fallback: number, min?: number, max?: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const v = parseInt(raw, 10);
  if (Number.isNaN(v)) return fallback;
  if (min !== undefined && v < min) return fallback;
  if (max !== undefined && v > max) return fallback;
  return v;
}

// Low floor used ONLY to gather a rich candidate pool for the reranker. Trusted
// solely when a rerank actually succeeds (ASAGI regression #1 — floor decoupling).
const CANDIDATE_MINSCORE = parseEnvFloat('RAG_CANDIDATE_MINSCORE', 0.10, 0, 1);
// How many vector candidates to over-fetch to feed the cross-encoder.
const RERANK_CANDIDATES = parseEnvInt('RAG_RERANK_CANDIDATES', 30, 1, 500);
// Cross-encoder relevance floor (ms-marco logit; >0 ≈ relevant, <0 ≈ not). If the
// TOP reranked hit falls below this, the whole pool is judged irrelevant and we
// fall back to cosine ordering rather than surface the "least-bad" junk chunk.
// A/B-validated: real answers scored +1.7..+5.9, an unanswerable query scored
// all-negative and promoted a citation-list chunk without this guard.
const RERANK_MINSCORE = parseEnvFloat('RAG_RERANK_MINSCORE', 0, -10, 10);
// HyDE blend weight: final vector = normalize(alpha * query_vector + (1-alpha) * hyde_vector).
const HYDE_ALPHA = parseEnvFloat('RAG_HYDE_ALPHA', 0.7, 0, 1);

/** Stable per-chunk id for rerank round-tripping. */
function hitId(h: DocSearchHit): string { return `${h.attachmentId}#${h.chunkIndex}`; }

/**
 * Rerank a candidate pool best-first (fail-soft). Reusable by both single-doc and
 * notebook paths. On success, returns the reranked hits (score overwritten with
 * the cross-encoder logit — higher=better). On any failure, returns input order
 * with reranked:false so the caller can re-impose the strict output floor.
 */
export async function rerankHits(
  query: string, hits: DocSearchHit[], topK: number,
): Promise<{ hits: DocSearchHit[]; reranked: boolean }> {
  if (!rerankEnabled() || hits.length === 0) return { hits: hits.slice(0, topK), reranked: false };
  const byId = new Map(hits.map(h => [hitId(h), h]));
  const { items, reranked } = await rerank(query, hits.map(h => ({ id: hitId(h), text: h.content })), topK);
  if (!reranked) return { hits, reranked: false };
  const out: DocSearchHit[] = [];
  for (const it of items) {
    const h = byId.get(it.id);
    if (h) out.push({ ...h, score: it.score });
  }
  return { hits: out, reranked: true };
}

/**
 * Rerank-or-floor: the ASAGI regression #1 fix. When rerank is ON we've fetched a
 * rich low-floor pool; a SUCCESSFUL rerank re-orders it → keep topK. If rerank is
 * OFF or FAILS, we DO NOT trust the low candidate floor — re-apply the strict
 * OUTPUT floor + vector order so a reranker outage never leaks low-cosine junk.
 */
async function rerankOrFloor(query: string, candidates: DocSearchHit[], topK: number): Promise<DocSearchHit[]> {
  if (!rerankEnabled()) {
    // Apply the strict OUTPUT floor here, preserving RPC order. Under the v1
    // cosine RPC this is a no-op (rows were already fetched at the floor); under
    // the hybrid RPC the text arm has NO cosine bound, so a lexical-only hit can
    // arrive with vec_score~0 — ragCosineScore() reads that cosine and the filter
    // drops it, keeping the "never relax the floor on the simple path" invariant
    // (ASAGI review #1). Keyword recall still lives on the rerank-ON path, where a
    // successful rerank keeps its own ordering above.
    return candidates.filter(h => ragCosineScore(h) >= OUTPUT_MINSCORE).slice(0, topK);
  }
  const { hits, reranked } = await rerankHits(query, candidates, topK);
  if (reranked) {
    // hits[].score now carries the cross-encoder logit. Trust the rerank ordering
    // only when the TOP hit clears the relevance floor; otherwise the pool is weak
    // and cosine ordering is safer than a confidently-wrong rerank (A/B Q3).
    if (hits.length && hits[0].score >= RERANK_MINSCORE) return hits.slice(0, topK);
    logger.info('doc-rag: rerank low-confidence (top hit below floor) → cosine fallback', {
      topRerankScore: hits[0]?.score ?? null, floor: RERANK_MINSCORE,
    });
  }
  // Fallback ordering + floor. ragCosineScore() reads vec_score when hybrid is on
  // (score there is an RRF signal, not a cosine) so the strict floor still holds.
  return candidates
    .filter(h => ragCosineScore(h) >= OUTPUT_MINSCORE)
    .sort((a, b) => ragCosineScore(b) - ragCosineScore(a))
    .slice(0, topK);
}

export function docRagEnabled(): boolean {
  // Off if explicitly disabled. Otherwise tracks the archive flag — RAG only
  // makes sense when documents are actually going through the bucket/parse path.
  if (process.env.DOC_RAG_ENABLED === 'false' || process.env.DOC_RAG_ENABLED === '0') return false;
  if (process.env.DOC_RAG_ENABLED === 'true' || process.env.DOC_RAG_ENABLED === '1') return true;
  return process.env.DOC_ARCHIVE_ENABLED === 'true' || process.env.DOC_ARCHIVE_ENABLED === '1';
}

/** sha256 hex of normalized chunk text — the embed-once dedup key. */
function chunkHash(text: string): string {
  const norm = text.replace(/\s+/g, ' ').trim().toLowerCase();
  return createHash('sha256').update(norm).digest('hex');
}

/** Rough token estimate (~4 chars/token), clamped to the CHECK bound. */
function estimateTokens(text: string): number {
  return Math.min(MAX_TOKENS, Math.max(1, Math.ceil(text.length / 4)));
}

/** Generate a hypothetical answer embedding for HyDE retrieval expansion.
 *  Fail-soft: returns undefined so the caller can fall back to the raw query vector. */
async function hydeVector(query: string): Promise<number[] | undefined> {
  try {
    const q = (query ?? '').trim();
    if (!q) return undefined;
    // Skip HyDE for obviously specific/entity-heavy queries — they already embed well.
    const wordCount = q.split(/\s+/).length;
    const isSpecific = /^who is|what is|when did|where is|define|name the|\d{4}/i.test(q);
    if (wordCount >= 12 && isSpecific) return undefined;

    const system = 'You write a short hypothetical document passage that would answer the user\'s question. Write 2-3 sentences as if from a source document. Include likely keywords. Do not answer with a list or preamble.';
    const completion = await bgChatCompletion(
      { model: config.subAgent.minimax.model, messages: [{ role: 'system', content: system }, { role: 'user', content: q }], max_tokens: 200 },
      { preferMinimax: true, label: 'rag_hyde' },
    );
    const hyde = completion.choices?.[0]?.message?.content?.trim();
    if (!hyde) return undefined;
    const vector = await embedKbText(hyde, 1);
    if (!vector) return undefined;
    return vector;
  } catch (err) {
    logger.warn('doc-rag: hydeVector failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/** Blend two 1536-dim vectors with alpha weight and re-normalize. */
function blendVectors(a: number[], b: number[], alpha: number): number[] {
  const out: number[] = [];
  let normSq = 0;
  for (let i = 0; i < a.length; i++) {
    const v = alpha * a[i] + (1 - alpha) * b[i];
    out.push(v);
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq) || 1;
  return out.map(v => v / norm);
}

export interface DocEmbedResult {
  ok: boolean;
  chunks: number;
  embedded: number;
  skipped?: boolean;   // already embedded (idempotent re-parse) → no work done
  error?: string;
}

/**
 * Chunk + embed a parsed document ONCE and upsert into doc_chunks.
 *
 * Idempotent: if this attachment already has chunk rows, returns early (a
 * re-parse never re-embeds). UNIQUE(attachment_id, chunk_index) + onConflict
 * upsert makes a partial-then-retry safe. Fails soft — never throws to caller.
 */
export async function chunkAndEmbedDocument(input: {
  attachmentId: string;
  sessionId: string | null;
  markdown: string;
  agentId?: string | null;
  totalPages?: number;
}): Promise<DocEmbedResult> {
  try {
    if (!docRagEnabled()) return { ok: false, chunks: 0, embedded: 0, error: 'doc rag disabled' };
    const md = (input.markdown ?? '').trim();
    if (!md) return { ok: true, chunks: 0, embedded: 0 };

    const sb = getSupabase();
    const session = input.sessionId ?? 'orphan';

    // V3 hierarchical metadata chunking > V2 sentence-aware > V1 fallback.
    // Only one version is ever used per attachment; the idempotency guard below
    // compares row count, so a version switch automatically re-embeds.
    let chunks: string[];
    let units: ChunkUnit[] | undefined;
    const useV3 = ragChunkV3Enabled();
    const useV2 = !useV3 && ragChunkV2Enabled();
    if (useV3) {
      units = chunkMarkdownV3(md, { totalPages: input.totalPages });
      chunks = units.map(u => u.content);
    } else {
      chunks = useV2 ? chunkMarkdownV2(md) : chunkMarkdown(md);
    }
    const chunkVersion = useV3 ? 4 : (useV2 ? 2 : 1);
    if (!chunks.length) return { ok: true, chunks: 0, embedded: 0 };

    // Idempotency guard: skip only when the COMPLETE set is already present AND
    // the chunk version matches the current chunker config. A version mismatch
    // means metadata (e.g. page numbers) may be missing from existing rows.
    const { count: existingCount, error: countErr } = await sb
      .from(DOC_TABLE)
      .select('id', { count: 'exact', head: true })
      .eq('attachment_id', input.attachmentId);
    const { data: existingSample } = await sb
      .from(DOC_TABLE)
      .select('chunk_version')
      .eq('attachment_id', input.attachmentId)
      .order('chunk_index', { ascending: true })
      .limit(1)
      .maybeSingle();
    const existingVersion = (existingSample as { chunk_version?: number } | null)?.chunk_version ?? 0;
    if (!countErr && (existingCount ?? 0) === chunks.length && existingVersion === chunkVersion) {
      return { ok: true, chunks: chunks.length, embedded: 0, skipped: true };
    }

    // Mismatched count/version = previous partial embed or chunker config changed.
    if (!countErr && (existingCount ?? 0) > 0) {
      const { error: delErr } = await sb.from(DOC_TABLE).delete().eq('attachment_id', input.attachmentId);
      if (delErr) logger.warn('doc-rag: failed to clear partial embed rows', { attachmentId: input.attachmentId, error: delErr.message });
    }

    // Only stamp chunk_version/metadata when v2/v3 master is active.
    const stampVersion = notebooksV2Enabled();

    let embedded = 0;
    const rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < chunks.length; i++) {
      const content = chunks[i];
      const vector = await embedKbText(content);
      if (!vector) continue;
      const row: Record<string, unknown> = {
        attachment_id: input.attachmentId,
        session_id:    session,
        chunk_index:   i,
        content_hash:  chunkHash(content),
        content,
        token_count:   estimateTokens(content),
        embedding:     vector,
      };
      if (stampVersion) row.chunk_version = chunkVersion;
      if (useV3 && units?.[i]?.metadata) row.metadata = units[i].metadata;
      rows.push(row);
      embedded++;
    }

    if (!rows.length) return { ok: false, chunks: chunks.length, embedded: 0, error: 'no chunks embedded' };

    const { error } = await sb.from(DOC_TABLE).upsert(rows, { onConflict: 'attachment_id,chunk_index' });
    if (error) return { ok: false, chunks: chunks.length, embedded: 0, error: error.message };

    logHive('kb_ingested', `doc-rag: embedded ${embedded}/${chunks.length} chunk(s) for attachment ${input.attachmentId}`,
            input.agentId ?? undefined, { attachmentId: input.attachmentId, chunks: chunks.length, embedded, chunkVersion });
    return { ok: true, chunks: chunks.length, embedded };
  } catch (err) {
    logger.warn('doc-rag: chunkAndEmbedDocument failed (non-fatal)', {
      attachmentId: input.attachmentId, error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, chunks: 0, embedded: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

// ── Admin re-embed (spec §3.2) ───────────────────────────────────────────────
// Explicit, operator-driven upgrade of an attachment's chunks to V2. This is the
// ONLY sanctioned path off v1 chunks: we DO NOT lazy-upgrade on query, because the
// idempotency guard in chunkAndEmbedDocument is attachment-level + version-blind
// (ASAGI review CLOSED #2). Deletes the attachment's existing chunk rows, then
// re-chunks with chunkMarkdownV2 and re-embeds. Fails soft.

/** Reconstruct the source markdown for an attachment: prefer the live parsed
 *  registry copy; fall back to concatenating existing chunk content in order
 *  (lossy but sufficient to re-chunk when the 24h raw file has expired). */
async function markdownForReembed(attachmentId: string): Promise<{ md: string; session: string | null }> {
  let session: string | null = null;
  try {
    const { getAttachment } = await import('./attachment-registry');
    const rec = getAttachment(attachmentId);
    session = rec?.sessionId ?? null;
    const live = rec?.parsedContent?.markdown?.trim();
    if (live) return { md: live, session };
  } catch { /* registry miss — fall through to chunk reconstruction */ }

  // Paginate — PostgREST caps unbounded selects at 1000 rows; a large doc can
  // exceed that, and a truncated reconstruction would silently lose its tail.
  const PAGE = 1000;
  const rows: Array<{ content: string; session_id: string }> = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data } = await getSupabase()
      .from(DOC_TABLE)
      .select('content, session_id')
      .eq('attachment_id', attachmentId)
      .order('chunk_index', { ascending: true })
      .range(offset, offset + PAGE - 1);
    const page = (data as Array<{ content: string; session_id: string }>) ?? [];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  if (rows.length && !session) session = rows[0].session_id ?? null;
  return { md: rows.map(r => r.content).join('\n\n').trim(), session };
}

/**
 * Re-embed a single attachment with the best available chunker (V3 if enabled,
 * else V2). Requires the master flag on. Returns the fresh embed result.
 */
export async function reembedAttachment(attachmentId: string): Promise<DocEmbedResult> {
  try {
    if (!docRagEnabled()) return { ok: false, chunks: 0, embedded: 0, error: 'doc rag disabled' };
    if (!notebooksV2Enabled()) return { ok: false, chunks: 0, embedded: 0, error: 'DOC_NOTEBOOKS_V2_ENABLED must be on to re-embed' };
    if (!attachmentId) return { ok: false, chunks: 0, embedded: 0, error: 'attachmentId required' };

    const { md, session } = await markdownForReembed(attachmentId);
    if (!md) return { ok: false, chunks: 0, embedded: 0, error: 'no markdown available to re-embed' };

    // Try to recover total pages from the live registry for V3 page estimation.
    let totalPages: number | undefined;
    try {
      const { getAttachment } = await import('./attachment-registry');
      const rec = getAttachment(attachmentId);
      if (rec?.base64 && (rec.mime?.includes('pdf') || rec.base64.startsWith('JVBER'))) {
        const buf = Buffer.from(rec.base64, 'base64');
        const tail = buf.slice(Math.max(0, buf.length - 32768)).toString('latin1');
        const counts: number[] = [];
        const re = /\/Count\s+(\d+)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(tail)) !== null) {
          const n = parseInt(m[1], 10);
          if (!Number.isNaN(n) && n > 0) counts.push(n);
        }
        if (counts.length) totalPages = Math.max(...counts);
      }
    } catch { /* ignore */ }

    const sb = getSupabase();
    const useV3 = ragChunkV3Enabled();
    let chunks: string[];
    let units: ChunkUnit[] | undefined;
    if (useV3) {
      units = chunkMarkdownV3(md, { totalPages });
      chunks = units.map(u => u.content);
    } else {
      chunks = chunkMarkdownV2(md);
    }
    const chunkVersion = useV3 ? 3 : 2;

    // Atomic-ish re-embed: upsert the new chunk set first so concurrent readers
    // still see valid (old) chunks, then delete any old rows whose index is now
    // beyond the new count. This shrinks the "zero results" window from a full
    // delete-then-insert to just the tail-prune step (Fix 13).
    if (!chunks.length) {
      await sb.from(DOC_TABLE).delete().eq('attachment_id', attachmentId);
      return { ok: true, chunks: 0, embedded: 0 };
    }

    let embedded = 0;
    const rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < chunks.length; i++) {
      const content = chunks[i];
      const vector = await embedKbText(content);
      if (!vector) continue;
      const row: Record<string, unknown> = {
        attachment_id: attachmentId,
        session_id:    session ?? 'orphan',
        chunk_index:   i,
        content_hash:  chunkHash(content),
        content,
        token_count:   estimateTokens(content),
        embedding:     vector,
        chunk_version: chunkVersion,
      };
      if (useV3 && units?.[i]?.metadata) row.metadata = units[i].metadata;
      rows.push(row);
      embedded++;
    }
    if (!rows.length) return { ok: false, chunks: chunks.length, embedded: 0, error: 'no chunks embedded' };

    const { error } = await sb.from(DOC_TABLE).upsert(rows, { onConflict: 'attachment_id,chunk_index' });
    if (error) return { ok: false, chunks: chunks.length, embedded: 0, error: error.message };

    const { error: pruneErr } = await sb.from(DOC_TABLE).delete()
      .eq('attachment_id', attachmentId)
      .gte('chunk_index', chunks.length);
    if (pruneErr) logger.warn('doc-rag: reembed tail-prune failed', { attachmentId, error: pruneErr.message });

    logHive('kb_ingested', `doc-rag: RE-embedded ${embedded}/${chunks.length} V2 chunk(s) for attachment ${attachmentId}`,
            undefined, { attachmentId, chunks: chunks.length, embedded, chunkVersion: 2 });
    return { ok: true, chunks: chunks.length, embedded };
  } catch (err) {
    logger.warn('doc-rag: reembedAttachment failed (non-fatal)', {
      attachmentId, error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, chunks: 0, embedded: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface ReembedAllResult {
  ok: boolean;
  attachments: number;   // how many v1 attachments were found
  upgraded: number;      // successfully re-embedded to v2
  failed: number;
  error?: string;
}

/**
 * Re-embed EVERY v1 (chunk_version = 1 or NULL) attachment to V2. Bulk, heavy,
 * and irreversible — double-guarded: master flag AND an explicit RAG_REEMBED_ALL
 * flag must both be on so it can never run accidentally (spec §3.2 / open Q #2).
 */
export async function reembedAllV1Docs(): Promise<ReembedAllResult> {
  try {
    if (!docRagEnabled()) return { ok: false, attachments: 0, upgraded: 0, failed: 0, error: 'doc rag disabled' };
    if (!notebooksV2Enabled()) return { ok: false, attachments: 0, upgraded: 0, failed: 0, error: 'DOC_NOTEBOOKS_V2_ENABLED must be on' };
    if (!flagOn(process.env.RAG_REEMBED_ALL_ENABLED)) {
      return { ok: false, attachments: 0, upgraded: 0, failed: 0, error: 'RAG_REEMBED_ALL_ENABLED must be on (destructive bulk op)' };
    }
    const sb = getSupabase();
    // Paginate the scan — PostgREST caps unbounded selects at 1000 rows, so an
    // unpaged scan would silently skip attachments past the first page and report
    // a false "re-embedded ALL" success on any real-sized KB.
    const PAGE = 1000;
    const v1 = new Set<string>();
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await sb
        .from(DOC_TABLE)
        .select('attachment_id, chunk_version')
        .order('attachment_id', { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (error) return { ok: false, attachments: 0, upgraded: 0, failed: 0, error: error.message };
      const page = (data as Array<{ attachment_id: string; chunk_version: number | null }>) ?? [];
      for (const r of page) if ((r.chunk_version ?? 1) < 2) v1.add(r.attachment_id);
      if (page.length < PAGE) break;
    }
    let upgraded = 0, failed = 0;
    for (const attachmentId of v1) {
      const r = await reembedAttachment(attachmentId);
      if (r.ok) upgraded++; else failed++;
    }
    logger.info('doc-rag: reembedAllV1Docs complete', { attachments: v1.size, upgraded, failed });
    return { ok: failed === 0, attachments: v1.size, upgraded, failed };
  } catch (err) {
    return { ok: false, attachments: 0, upgraded: 0, failed: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface DocSearchHit {
  attachmentId: string;
  chunkIndex:   number;
  content:      string;
  tokenCount:   number;
  score:        number;
  // Raw cosine from the vector arm. Present ONLY on hybrid-RPC hits — with hybrid
  // on `score` is an RRF rank signal (~0..0.033), NOT a cosine, so any floor/
  // fallback logic must read cosine from here instead (spec §3.1 / §10.1).
  vecScore?:    number;
  // Hierarchical chunk metadata (V3 chunker). May be absent for legacy chunks.
  metadata?:    ChunkMetadata;
}

/**
 * Cosine-comparable score for floor filtering. With hybrid on, `score` is an RRF
 * rank signal → read the raw cosine from `vecScore`; otherwise `score` IS cosine.
 * The single seam every fallback/floor path uses so hybrid never leaks junk.
 *
 * Defensive fallback: if the hybrid RPC omits vec_score (should never happen),
 * we fall back to `score` rather than scoring every hit as 0 and discarding the
 * pool. A warning is emitted so operators know the RPC contract is broken.
 */
export function ragCosineScore(h: DocSearchHit): number {
  if (!ragHybridEnabled()) return h.score;
  if (h.vecScore !== undefined && h.vecScore !== null) return h.vecScore;
  logger.warn('doc-rag: hybrid hit missing vec_score — using score as fallback', {
    attachmentId: h.attachmentId, chunkIndex: h.chunkIndex, score: h.score,
  });
  return h.score;
}

/**
 * Retrieve the top-K most relevant chunks for a query, scoped to a single
 * attachment (or a whole session). Embeds the query with the pinned model and
 * calls the cosine-KNN RPC. Fails soft — returns [] on any error.
 */
export async function searchDocument(input: {
  query: string;
  attachmentId?: string | null;
  sessionId?: string | null;
  topK?: number;
  minScore?: number;
}): Promise<DocSearchHit[]> {
  try {
    if (!docRagEnabled()) return [];
    if (!input.attachmentId && !input.sessionId) {
      logger.warn('doc-rag: searchDocument requires attachmentId or sessionId (scope guard)');
      return [];
    }
    const q = (input.query ?? '').trim();
    if (!q) return [];

    let vector = await embedKbText(q, 1);
    if (!vector) return [];
    if (ragHydeEnabled()) {
      const hyde = await hydeVector(q);
      if (hyde) vector = blendVectors(vector, hyde, HYDE_ALPHA);
    }

    // Tuned topK only when rerank is on → byte-identical behaviour when off.
    const topK = input.topK ?? (rerankEnabled() ? 8 : 6);
    // Over-fetch a rich low-floor pool for rerank; strict floor otherwise.
    const candidateCount = rerankEnabled() ? Math.max(RERANK_CANDIDATES, topK) : topK;
    const candidateFloor = rerankEnabled() ? CANDIDATE_MINSCORE : (input.minScore ?? OUTPUT_MINSCORE);

    // Hybrid RRF (vector + lexical) when enabled; else the v1 cosine-KNN RPC.
    const { data, error } = ragHybridEnabled()
      ? await getSupabase().rpc(SEARCH_HYBRID_RPC, {
          q_embedding:  vector,
          q_text:       q,
          q_attachment: input.attachmentId ?? null,
          q_session:    input.sessionId ?? null,
          q_topk:       candidateCount,
          q_minscore:   candidateFloor,
        })
      : await getSupabase().rpc(SEARCH_RPC, {
          q_embedding:  vector,
          q_attachment: input.attachmentId ?? null,
          q_session:    input.sessionId ?? null,
          q_topk:       candidateCount,
          q_minscore:   candidateFloor,
        });
    if (error) { logger.warn('doc-rag: searchDocument rpc failed', { error: error.message }); return []; }

    const candidates = (data as Array<Record<string, unknown>> ?? []).map(r => ({
      attachmentId: String(r.attachment_id),
      chunkIndex:   Number(r.chunk_index),
      content:      String(r.content),
      tokenCount:   Number(r.token_count),
      score:        Number(r.score),
      ...(r.vec_score != null ? { vecScore: Number(r.vec_score) } : {}),
      ...(r.metadata ? { metadata: r.metadata as ChunkMetadata } : {}),
    }));
    return rerankOrFloor(q, candidates, topK);
  } catch (err) {
    logger.warn('doc-rag: searchDocument failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

const SEARCH_NOTEBOOK_RPC = 'doc_chunks_search_notebook';
const SEARCH_NOTEBOOK_HYBRID_RPC = 'doc_chunks_search_notebook_hybrid';

/**
 * Multi-document retrieval: cosine-KNN over ALL chunks belonging to a notebook
 * (spec: native-notebook-rag). Embeds the query with the pinned model and calls
 * the notebook-scoped RPC that joins doc_notebook_sources to doc_chunks. Fails
 * soft — returns [] on any error. doc_chunks itself is never modified.
 */
export async function searchNotebook(input: {
  query: string;
  notebookId: string;
  topK?: number;
  minScore?: number;
}): Promise<DocSearchHit[]> {
  try {
    if (!docRagEnabled()) return [];
    if (!input.notebookId) return [];
    const q = (input.query ?? '').trim();
    if (!q) return [];

    const topK = input.topK ?? (rerankEnabled() ? 12 : 10);
    const candidateCount = rerankEnabled() ? Math.max(RERANK_CANDIDATES, topK) : topK;
    const candidateFloor = rerankEnabled() ? CANDIDATE_MINSCORE : (input.minScore ?? OUTPUT_MINSCORE);

    const candidates = await notebookVectorFetch(q, input.notebookId, candidateCount, candidateFloor);
    return rerankOrFloor(q, candidates, topK);
  } catch (err) {
    logger.warn('doc-rag: searchNotebook failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/** Raw vector KNN over a notebook's chunks — NO rerank, NO diversity cap. Used by
 *  askNotebook so it can rerank the full candidate pool THEN apply the adaptive
 *  per-source cap (ASAGI regression #2 — over-fetch must feed the reranker). */
async function notebookVectorFetch(
  query: string, notebookId: string, limit: number, minScore: number,
): Promise<DocSearchHit[]> {
  let vector = await embedKbText(query, 1);
  if (!vector) return [];
  if (ragHydeEnabled()) {
    const hyde = await hydeVector(query);
    if (hyde) vector = blendVectors(vector, hyde, HYDE_ALPHA);
  }
  // Hybrid RRF over the notebook's chunks when enabled; else v1 cosine-KNN.
  const { data, error } = ragHybridEnabled()
    ? await getSupabase().rpc(SEARCH_NOTEBOOK_HYBRID_RPC, {
        q_embedding:   vector,
        q_text:        query,
        q_notebook_id: notebookId,
        q_topk:        limit,
        q_minscore:    minScore,
      })
    : await getSupabase().rpc(SEARCH_NOTEBOOK_RPC, {
        q_embedding:   vector,
        q_notebook_id: notebookId,
        q_topk:        limit,
        q_minscore:    minScore,
      });
  if (error) { logger.warn('doc-rag: notebookVectorFetch rpc failed', { error: error.message }); return []; }
  return (data as Array<Record<string, unknown>> ?? []).map(r => ({
    attachmentId: String(r.attachment_id),
    chunkIndex:   Number(r.chunk_index),
    content:      String(r.content),
    tokenCount:   Number(r.token_count),
    score:        Number(r.score),
    ...(r.vec_score != null ? { vecScore: Number(r.vec_score) } : {}),
    ...(r.metadata ? { metadata: r.metadata as ChunkMetadata } : {}),
  }));
}

/** Public wrapper: raw notebook candidate pool for the ask path (rerank happens
 *  in askNotebook, before the adaptive diversity cap). Fail-soft → []. */
export async function retrieveNotebookCandidates(input: {
  query: string; notebookId: string; limit: number; minScore?: number;
}): Promise<DocSearchHit[]> {
  try {
    if (!docRagEnabled() || !input.notebookId) return [];
    const q = (input.query ?? '').trim();
    if (!q) return [];
    return notebookVectorFetch(q, input.notebookId, input.limit, input.minScore ?? OUTPUT_MINSCORE);
  } catch (err) {
    logger.warn('doc-rag: retrieveNotebookCandidates failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

// Re-export for callers that need the low candidate floor / candidate count.
export const RAG_CANDIDATE_MINSCORE = CANDIDATE_MINSCORE;
export const RAG_RERANK_CANDIDATE_COUNT = RERANK_CANDIDATES;
export const RAG_OUTPUT_MINSCORE = OUTPUT_MINSCORE;
export const RAG_RERANK_MINSCORE = RERANK_MINSCORE;

/** Hard-delete all chunks for an attachment (e.g. session delete). Fails soft. */
export async function deleteDocChunks(attachmentId: string): Promise<void> {
  try {
    if (!docRagEnabled()) return;
    const { error } = await getSupabase().from(DOC_TABLE).delete().eq('attachment_id', attachmentId);
    if (error) logger.warn('doc-rag: deleteDocChunks failed', { attachmentId, error: error.message });
  } catch (err) {
    logger.warn('doc-rag: deleteDocChunks error (non-fatal)', {
      attachmentId, error: err instanceof Error ? err.message : String(err),
    });
  }
}

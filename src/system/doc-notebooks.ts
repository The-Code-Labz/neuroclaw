// Native Notebook / Collection RAG (spec: 2026-07-06-native-notebook-rag-design).
//
// Owner: Jibril (design) · Reviewer: A.S.A.G.I · implemented here against the
// dormant doc-handling overhaul (Stages 1–3) and the live KB infra.
//
// A "notebook" is a named collection of already-parsed+embedded documents. It
// replaces the external NotebookLM MCP server: create a notebook, add sources
// (uploaded attachments or URLs), then ask questions ACROSS all its documents
// with cited answers. This is built ENTIRELY on top of existing pieces —
//   • parse:  attachment-registry parseAttachment() → DocuFlow /parse/url
//   • embed:  doc-rag chunkAndEmbedDocument() → neuroclaw_kb.doc_chunks (1536)
//   • search: doc-rag searchNotebook() → doc_chunks_search_notebook RPC
// The ONLY new state is the notebook container + a join table (both in Supabase,
// so multi-doc retrieval is one RPC) and an ephemeral per-session active pointer
// (SQLite). doc_chunks is NEVER modified — single-doc RAG cannot regress.
//
// SCOPE (ASAGI §2): notebooks are GLOBAL FOR READ in this single-operator
// deployment. session_id is provenance only, NOT a read gate — same as KB/memory.
// The attachment-ownership check on add_source STAYS (protects the ephemeral
// upload, not the notebook).
//
// MUTATION IS NOT READ (2026-09-28). The §2 decision answers "who may SEE a
// notebook", and global read is what makes cross-session recall work at all.
// It does not answer "who may DESTROY one", and delete/update were left with no
// principal at all — deleteNotebook(notebookId) took an id and nothing else, so
// any agent could delete any notebook and cascade its doc_chunks (expensive to
// rebuild: re-parse + re-embed). authorizeNotebookMutation() below closes that
// WITHOUT touching read paths.
//
// HARD CONTRACT: flag-gated (DOC_NOTEBOOKS_ENABLED). Every function fails soft.

import { randomUUID, createHash } from 'crypto';
import { getSupabase } from '../db/supabase';
import {
  getActiveNotebook, setActiveNotebook,
  createIngestJob, getIngestJob, listIngestJobsForNotebook, type IngestJobRow,
  getChatAttachmentByContentHash, getChatAttachmentById,
  createEvalSet as dbCreateEvalSet, listEvalSets as dbListEvalSets, getEvalSet as dbGetEvalSet,
  addEvalQuestion as dbAddEvalQuestion, listEvalQuestions as dbListEvalQuestions,
  createEvalRun as dbCreateEvalRun, getEvalRun as dbGetEvalRun, listEvalRuns as dbListEvalRuns,
} from '../db';
import { notebooksV2Enabled } from './doc-rag';
import {
  getAttachment, parseAttachment, registerAttachment, loadAttachmentFromDurable,
  authorizeAttachmentAccess,
} from './attachment-registry';
import {
  chunkAndEmbedDocument, retrieveNotebookCandidates, rerankHits, ragCosineScore, type DocSearchHit,
  RAG_CANDIDATE_MINSCORE, RAG_RERANK_CANDIDATE_COUNT, RAG_OUTPUT_MINSCORE, RAG_RERANK_MINSCORE,
  deleteDocChunks,
} from './doc-rag';
import { rerankEnabled } from './reranker';
import { safeFetch, readCapped } from './safe-fetch';
import { bgChatCompletion } from '../agent/openai-client';
import { config } from '../config';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

const NB_TABLE  = 'doc_notebooks';
const SRC_TABLE = 'doc_notebook_sources';

/** Parse an int env var, returning the fallback if missing, NaN, or out of bounds. */
function parseEnvInt(name: string, fallback: number, min?: number, max?: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const v = parseInt(raw, 10);
  if (Number.isNaN(v)) return fallback;
  if (min !== undefined && v < min) return fallback;
  if (max !== undefined && v > max) return fallback;
  return v;
}

/** Parse a float env var, returning the fallback if missing, NaN, or out of bounds. */
function parseEnvFloat(name: string, fallback: number, min?: number, max?: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const v = parseFloat(raw);
  if (Number.isNaN(v)) return fallback;
  if (min !== undefined && v < min) return fallback;
  if (max !== undefined && v > max) return fallback;
  return v;
}

// notebook_ask retrieval + synthesis tunables (§4.2, §6; rag-quality-overhaul Fix 5).
// Per-source cap is now a CEILING FOR MULTI-DOC notebooks only (adaptive) — a
// single/few-doc notebook uses the full topK so its answers aren't starved (D1).
const ASK_MAX_PER_DOC = parseEnvInt('NOTEBOOK_ASK_MAX_PER_DOC', 3, 0, 100); // 0 = no cap
// At/below this source count the per-source cap is disabled entirely.
const DIVERSITY_MIN_SOURCES = parseEnvInt('NOTEBOOK_DIVERSITY_MIN_SOURCES', 2, 1, 100);
const ASK_TIMEOUT_MS  = parseEnvInt('NOTEBOOK_ASK_TIMEOUT', 120000, 1000, 600000);
const ASK_MAX_TOKENS  = parseEnvInt('NOTEBOOK_ASK_MAX_TOKENS', 2500, 256, 8000);
// URL-source ingestion caps.
const URL_FETCH_TIMEOUT_MS = parseEnvInt('NOTEBOOK_URL_TIMEOUT', 20000, 1000, 300000);
const URL_MAX_BYTES        = parseEnvInt('NOTEBOOK_URL_MAX_BYTES', 50 * 1024 * 1024, 1024, 200 * 1024 * 1024);
// Sync ingestion is routed async for sources above this byte threshold so large
// documents don't blow the tool-call budget.
const SYNC_INGEST_MAX_BYTES = parseEnvInt('NOTEBOOK_SYNC_INGEST_MAX_BYTES', 5 * 1024 * 1024, 0, 50 * 1024 * 1024);
// Per-source relevance floor: a source whose best chunk scores below this is
// dropped from the answer context (strict source scoping).
const SOURCE_MIN_SCORE = parseEnvFloat('NOTEBOOK_SOURCE_MIN_SCORE', 0.25, 0, 1);
// Source summary generation after successful embed.
const SUMMARY_ENABLED = process.env.NOTEBOOK_SUMMARY_ENABLED !== 'false' && process.env.NOTEBOOK_SUMMARY_ENABLED !== '0';

export const NOTEBOOK_SYNC_INGEST_MAX_BYTES = SYNC_INGEST_MAX_BYTES;

export function docNotebooksEnabled(): boolean {
  // Mirrors docRagEnabled()/docArchiveEnabled(). Independent flag, but notebooks
  // are meaningless unless docs are actually parsed+embedded (DOC_ARCHIVE/RAG).
  return process.env.DOC_NOTEBOOKS_ENABLED === 'true' || process.env.DOC_NOTEBOOKS_ENABLED === '1';
}

/** Async ingestion (spec §4.4): job handle returned immediately, worker drains
 *  the queue. Gated by the v2 master flag + own flag → off by default, so
 *  addNotebookSource stays synchronous and byte-identical until opted in. */
export function notebookAsyncIngestEnabled(): boolean {
  return notebooksV2Enabled()
    && (process.env.NOTEBOOK_ASYNC_INGEST_ENABLED === 'true' || process.env.NOTEBOOK_ASYNC_INGEST_ENABLED === '1');
}

/** Enqueue an async ingestion job; the worker picks it up. Returns the job id. */
export function enqueueNotebookIngest(input: {
  notebookId: string; source: string; sessionId: string | null; agentId?: string | null;
}): { ok: boolean; jobId?: string; error?: string } {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const source = (input.source ?? '').trim();
    if (!source) return { ok: false, error: 'source required (attachment_id or URL)' };
    const jobId = randomUUID();
    createIngestJob({ id: jobId, notebookId: input.notebookId, sessionId: input.sessionId, agentId: input.agentId, source });
    return { ok: true, jobId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Job status for the notebook_ingest_status tool + REST poll. */
export function getNotebookIngestJob(jobId: string): IngestJobRow | null {
  return getIngestJob(jobId);
}
export function listNotebookIngestJobs(notebookId: string): IngestJobRow[] {
  return listIngestJobsForNotebook(notebookId);
}

export interface NotebookRow {
  id: string; session_id: string; title: string;
  description: string | null; created_at: string; updated_at: string;
}
export interface NotebookSourceRow {
  notebook_id: string; attachment_id: string;
  source_title: string | null; source_kind: string | null; source_hash: string | null;
  summary: string | null;
  added_at: string;
}

interface Result<T> { ok: boolean; error?: string; data?: T }

// ── Notebook CRUD ──────────────────────────────────────────────────────────

export async function createNotebook(input: {
  sessionId: string | null; title: string; description?: string;
}): Promise<Result<NotebookRow>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const title = (input.title ?? '').trim();
    if (!title) return { ok: false, error: 'title required' };

    const now = new Date().toISOString();
    const row: NotebookRow = {
      id: randomUUID(),
      session_id: input.sessionId ?? 'orphan',
      title,
      description: (input.description ?? '').trim() || null,
      created_at: now,
      updated_at: now,
    };
    const { error } = await getSupabase().from(NB_TABLE).insert(row);
    if (error) return { ok: false, error: error.message };
    logHive('kb_ingested', `notebook: created "${title}"`, undefined, { notebookId: row.id });
    return { ok: true, data: row };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** GLOBAL list (ASAGI §2 — session not a filter). Includes source_count. */
export async function listNotebooks(): Promise<Result<Array<NotebookRow & { source_count: number }>>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const sb = getSupabase();
    const { data, error } = await sb.from(NB_TABLE).select('*').order('updated_at', { ascending: false });
    if (error) return { ok: false, error: error.message };
    const notebooks = (data as NotebookRow[]) ?? [];

    // Source counts via a single filtered scan of the membership table.
    const counts = new Map<string, number>();
    if (notebooks.length) {
      const { data: srcRows } = await sb
        .from(SRC_TABLE)
        .select('notebook_id')
        .in('notebook_id', notebooks.map(n => n.id));
      for (const r of (srcRows as Array<{ notebook_id: string }>) ?? []) {
        counts.set(r.notebook_id, (counts.get(r.notebook_id) ?? 0) + 1);
      }
    }
    return { ok: true, data: notebooks.map(n => ({ ...n, source_count: counts.get(n.id) ?? 0 })) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function getNotebook(notebookId: string): Promise<NotebookRow | null> {
  try {
    if (!docNotebooksEnabled() || !notebookId) return null;
    const { data, error } = await getSupabase().from(NB_TABLE).select('*').eq('id', notebookId).maybeSingle();
    if (error) return null;
    return (data as NotebookRow) ?? null;
  } catch { return null; }
}

/** Caller principal for a DESTRUCTIVE notebook operation (delete/update).
 *  `operator: true` is asserted only by the token-gated HTTP routes, which are
 *  already authenticated as the operator at routes.ts:868. Tools pass their
 *  ctx.sessionId instead and get ownership-scoped access. */
export interface NotebookMutationCaller {
  callerSessionId?: string | null;
  operator?: boolean;
}

/** Fail-closed authorization for DESTRUCTIVE notebook operations.
 *
 *  Deliberately does NOT reuse authorizeAttachmentAccess's DURABLE_SESSIONS
 *  carve-out. That carve-out exists so operator-owned content stays readable
 *  from any session (it is what lets an agent read a stored textbook in a later
 *  conversation). Applied to deletion it inverts: measured 2026-09-28, 2 of the
 *  3 live notebooks are owned by 'dashboard-notebooks', so a durable carve-out
 *  would have left the operator's OWN notebooks destroyable by any agent while
 *  protecting only the one session-owned notebook. The carve-out is a read
 *  affordance; for a destructive op it is the worst case, not the safe one.
 *
 *  Absent principal => DENY. A caller that cannot name itself must not be able
 *  to cascade-delete embeddings. */
export function authorizeNotebookMutation(
  ownerSessionId: string | null | undefined,
  caller: NotebookMutationCaller | undefined,
): { ok: true } | { ok: false; error: string } {
  if (caller?.operator === true) return { ok: true };
  const callerSessionId = caller?.callerSessionId;
  if (!callerSessionId) {
    return { ok: false, error: 'notebook mutation requires a session principal' };
  }
  if (ownerSessionId && ownerSessionId === callerSessionId) return { ok: true };
  return { ok: false, error: 'notebook belongs to a different session' };
}

/** Update a notebook's title and/or description. */
export async function updateNotebook(input: {
  notebookId: string; title?: string; description?: string;
  caller?: NotebookMutationCaller;
}): Promise<Result<NotebookRow>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const notebookId = (input.notebookId ?? '').trim();
    if (!notebookId) return { ok: false, error: 'notebook_id required' };

    const existing = await getNotebook(notebookId);
    if (!existing) return { ok: false, error: `notebook "${notebookId}" not found` };
    const auth = authorizeNotebookMutation(existing.session_id, input.caller);
    if (!auth.ok) return { ok: false, error: auth.error };

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    const title = (input.title ?? '').trim();
    const description = input.description === undefined ? undefined : (input.description ?? '').trim() || null;
    if (title) patch.title = title;
    if (description !== undefined) patch.description = description;
    if (!Object.keys(patch).some(k => k !== 'updated_at')) {
      return { ok: false, error: 'no fields to update' };
    }

    const { data, error } = await getSupabase().from(NB_TABLE).update(patch).eq('id', notebookId).select().maybeSingle();
    if (error) return { ok: false, error: error.message };
    const row = data as NotebookRow | null;
    if (!row) return { ok: false, error: `notebook "${notebookId}" not found` };
    logHive('kb_ingested', `notebook: updated "${row.title}"`, undefined, { notebookId });
    return { ok: true, data: row };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Resolve an explicit notebook_id, else the session's active pointer. */
export async function resolveNotebookId(explicit: string | undefined, sessionId: string | null): Promise<string | null> {
  if (explicit?.trim()) return explicit.trim();
  if (sessionId) return getActiveNotebook(sessionId);
  return null;
}

export function useNotebook(sessionId: string | null, notebookId: string): void {
  if (sessionId) setActiveNotebook(sessionId, notebookId);
}

/**
 * Delete a notebook and its membership rows. doc_chunks are intentionally NOT
 * touched — parsed+embedded content persists for single-doc RAG and any other
 * notebook that references the same attachment (no-data-loss design, §2/§8).
 */
export async function deleteNotebook(
  notebookId: string,
  caller?: NotebookMutationCaller,
): Promise<Result<{ id: string }>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    if (!notebookId) return { ok: false, error: 'notebook_id required' };

    // Authorize BEFORE any destructive statement. This cascades into doc_chunks
    // deletion, which is not recoverable without a re-parse + re-embed.
    const existing = await getNotebook(notebookId);
    if (!existing) return { ok: false, error: `notebook "${notebookId}" not found` };
    const auth = authorizeNotebookMutation(existing.session_id, caller);
    if (!auth.ok) return { ok: false, error: auth.error };

    const sb = getSupabase();

    // Capture attachment IDs before deleting membership rows so we can garbage
    // collect any attachments that become unreferenced.
    const { data: srcRows } = await sb
      .from(SRC_TABLE)
      .select('attachment_id')
      .eq('notebook_id', notebookId);
    const attachmentIds = [...new Set((srcRows ?? []).map((r: any) => r.attachment_id).filter(Boolean))];

    await sb.from(SRC_TABLE).delete().eq('notebook_id', notebookId);
    const { error } = await sb.from(NB_TABLE).delete().eq('id', notebookId);
    if (error) return { ok: false, error: error.message };

    // Best-effort cleanup: drop chunks for attachments no longer referenced by
    // any notebook. Single-doc session attachments are handled separately.
    for (const attachmentId of attachmentIds) {
      if (!(await isAttachmentReferenced(attachmentId))) {
        await deleteDocChunks(attachmentId);
      }
    }

    logHive('kb_ingested', `notebook: deleted ${notebookId}`, undefined, { notebookId });
    return { ok: true, data: { id: notebookId } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Remove a source from a notebook. Also deletes the underlying doc_chunks if
 * the attachment is no longer referenced by any notebook (single-doc session
 * attachments are handled separately by clearSessionAttachments).
 */
export async function deleteNotebookSource(input: {
  notebookId: string;
  attachmentId: string;
  caller?: NotebookMutationCaller;
}): Promise<Result<{ notebook_id: string; attachment_id: string }>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const notebookId = (input.notebookId ?? '').trim();
    const attachmentId = (input.attachmentId ?? '').trim();
    if (!notebookId) return { ok: false, error: 'notebook_id required' };
    if (!attachmentId) return { ok: false, error: 'attachment_id required' };

    // Same gate as deleteNotebook/updateNotebook. Found by A.S.A.G.I at the
    // unit-3 gate: this was the THIRD destructive door and it was left open,
    // which is the exact "guarded 1 of 3 doors" pattern that already bit the
    // SSRF work. Blast radius is identical to deleteNotebook — the tail of this
    // function cascades into deleteDocChunks() when the attachment becomes
    // unreferenced — and it is exercised far more often, since sources are
    // added/removed much more frequently than whole notebooks are deleted.
    const existing = await getNotebook(notebookId);
    if (!existing) return { ok: false, error: `notebook "${notebookId}" not found` };
    const auth = authorizeNotebookMutation(existing.session_id, input.caller);
    if (!auth.ok) return { ok: false, error: auth.error };

    const sb = getSupabase();
    const { error } = await sb.from(SRC_TABLE)
      .delete()
      .eq('notebook_id', notebookId)
      .eq('attachment_id', attachmentId);
    if (error) return { ok: false, error: error.message };

    // Bump notebook updated_at so list ordering reflects the change.
    await sb.from(NB_TABLE).update({ updated_at: new Date().toISOString() }).eq('id', notebookId);

    // Best-effort chunk cleanup if the attachment is now unreferenced.
    if (!(await isAttachmentReferenced(attachmentId))) {
      await deleteDocChunks(attachmentId);
    }

    logHive('kb_ingested', `notebook: removed source ${attachmentId} from ${notebookId}`, undefined,
            { notebookId, attachmentId });
    return { ok: true, data: { notebook_id: notebookId, attachment_id: attachmentId } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Best-effort check whether any notebook still references an attachment. */
async function isAttachmentReferenced(attachmentId: string): Promise<boolean> {
  try {
    const { count, error } = await getSupabase()
      .from(SRC_TABLE)
      .select('*', { count: 'exact', head: true })
      .eq('attachment_id', attachmentId);
    if (error) {
      logger.warn('doc-notebooks: isAttachmentReferenced query failed', { attachmentId, error: error.message });
      return true; // fail-safe: assume referenced so we don't delete
    }
    return (count ?? 0) > 0;
  } catch (err) {
    logger.warn('doc-notebooks: isAttachmentReferenced error', { attachmentId, error: err instanceof Error ? err.message : String(err) });
    return true;
  }
}

/**
 * Garbage-collect doc_chunks rows whose attachment is no longer referenced by
 * any notebook. Safe to run manually; always returns counts without failing.
 */
export async function garbageCollectNotebookChunks(): Promise<{
  scanned: number;
  deleted: number;
  errors: number;
  attachmentIds: string[];
}> {
  const result = { scanned: 0, deleted: 0, errors: 0, attachmentIds: [] as string[] };
  try {
    if (!docNotebooksEnabled()) return result;
    const sb = getSupabase();

    // All distinct attachment_ids currently in doc_chunks.
    const { data: chunkRows, error: listErr } = await sb
      .from('doc_chunks')
      .select('attachment_id');
    if (listErr) {
      logger.warn('doc-notebooks: gc list chunks failed', { error: listErr.message });
      return result;
    }
    const allAttachmentIds = [...new Set((chunkRows ?? []).map((r: any) => r.attachment_id).filter(Boolean))];
    result.scanned = allAttachmentIds.length;

    for (const attachmentId of allAttachmentIds) {
      try {
        if (!(await isAttachmentReferenced(attachmentId))) {
          const { error: delErr } = await sb.from('doc_chunks').delete().eq('attachment_id', attachmentId);
          if (delErr) {
            result.errors++;
            logger.warn('doc-notebooks: gc delete failed', { attachmentId, error: delErr.message });
          } else {
            result.deleted++;
            result.attachmentIds.push(attachmentId);
          }
        }
      } catch (err) {
        result.errors++;
        logger.warn('doc-notebooks: gc per-attachment error', { attachmentId, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } catch (err) {
    logger.warn('doc-notebooks: garbageCollectNotebookChunks error', { error: err instanceof Error ? err.message : String(err) });
  }
  return result;
}

/** Best-effort check whether this notebook already has a source with the same
 *  content hash. Requires the `source_hash` column on doc_notebook_sources; if the
 *  column is missing (pre-migration), the check is skipped and a warning is logged. */
async function findDuplicateSource(notebookId: string, sourceHash: string): Promise<NotebookSourceRow | null> {
  try {
    const { data, error } = await getSupabase()
      .from(SRC_TABLE)
      .select('*')
      .eq('notebook_id', notebookId)
      .eq('source_hash', sourceHash)
      .maybeSingle();
    if (error) {
      // 42703 = undefined_column — the migration hasn't been applied yet.
      if (!error.message?.includes('source_hash') && !error.message?.includes('42703')) {
        logger.warn('doc-notebooks: duplicate-source check failed', { notebookId, error: error.message });
      }
      return null;
    }
    return (data as NotebookSourceRow) ?? null;
  } catch (err) {
    logger.warn('doc-notebooks: duplicate-source check threw', { notebookId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Reuse an existing attachment across sessions when the same content has already
 *  been registered. Returns the existing attachment_id, or null if not found. */
function reuseGlobalAttachment(contentHash: string): string | null {
  const row = getChatAttachmentByContentHash(contentHash);
  if (!row) return null;
  const existing = getAttachment(row.id);
  if (!existing) {
    const loaded = loadAttachmentFromDurable(row.id);
    if (!loaded) return null;
  }
  return row.id;
}

/** Remove reasoning / chain-of-thought artifacts from model output.
 *  Canonical implementation now lives in `utils/reasoning-strip` and is applied
 *  centrally in `bgChatCompletion`; re-exported here for existing importers.
 *  The shared version additionally handles dangling-open and orphan-close tags,
 *  which this local copy missed. */
import { stripReasoningTags } from '../utils/reasoning-strip';
export { stripReasoningTags };

/** Best-effort parse of total page count from docuflow stats string and/or raw PDF bytes. */
function extractPageCount(source: { stats?: string | object | null; base64?: string | null; mime?: string | null }): number | undefined {
  // 1) Try docuflow stats first (stringified JSON or plain string).
  const stats = source.stats;
  if (stats) {
    const statsText = typeof stats === 'string' ? stats : JSON.stringify(stats);
    const patterns = [
      /"pages_total"\s*:\s*(\d+)/,
      /"pages"\s*:\s*(\d+)/,
      /"page_count"\s*:\s*(\d+)/,
      /pages?[\s]*[:=][\s]*(\d+)/i,
      /^(\d+)[\s]*pages?$/im,
      /page count[\s]*[:=][\s]*(\d+)/i,
      /Page\s+\d+\s+of\s+(\d+)/i,
      /(\d+)\s*pp\.?/i,
    ];
    for (const re of patterns) {
      const m = re.exec(statsText);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > 0) return n;
      }
    }
  }

  // 2) Fallback: scan the raw PDF trailer for /Count N.
  const raw = source.base64;
  if (raw && (source.mime?.includes('pdf') || raw.startsWith('JVBER'))) {
    try {
      const buf = Buffer.from(raw, 'base64');
      const tail = buf.slice(Math.max(0, buf.length - 32768)).toString('latin1');
      // PDF trailer usually has /Count N before startxref.
      const counts: number[] = [];
      const re = /\/Count\s+(\d+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(tail)) !== null) {
        const n = parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > 0) counts.push(n);
      }
      if (counts.length) return Math.max(...counts);
    } catch { /* ignore */ }
  }

  return undefined;
}

/** Generate a one-paragraph summary of a source for context injection.
 *  Lightweight: asks the background model to summarize from the first ~4k chars
 *  of markdown. Fails soft → returns null. */
async function generateSourceSummary(attachmentId: string, markdown: string): Promise<string | null> {
  try {
    if (!SUMMARY_ENABLED || !markdown?.trim()) return null;
    const sample = markdown.slice(0, 4000).trim();
    const system = 'Summarize the following document in one concise paragraph (2-4 sentences). State what it is, its main topic, and what kind of information it contains. Do not use bullet points. Do not include reasoning, chain-of-thought, or meta commentary. Output only the summary paragraph.';
    const completion = await bgChatCompletion(
      { model: config.subAgent.minimax.model, messages: [{ role: 'system', content: system }, { role: 'user', content: sample }], max_tokens: 200 },
      { preferMinimax: true, label: 'notebook_source_summary' },
    );
    let summary = completion.choices?.[0]?.message?.content?.trim();
    if (!summary) return null;
    summary = stripReasoningTags(summary);
    if (!summary) return null;
    return summary;
  } catch (err) {
    logger.warn('doc-notebooks: generateSourceSummary failed (non-fatal)', { attachmentId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Persist the generated summary to the notebook source row. */
async function saveSourceSummary(notebookId: string, attachmentId: string, summary: string | null): Promise<void> {
  if (!summary) return;
  try {
    const { error } = await getSupabase()
      .from(SRC_TABLE)
      .update({ summary })
      .eq('notebook_id', notebookId)
      .eq('attachment_id', attachmentId);
    if (error) logger.warn('doc-notebooks: saveSourceSummary failed', { notebookId, attachmentId, error: error.message });
  } catch (err) {
    logger.warn('doc-notebooks: saveSourceSummary threw', { notebookId, attachmentId, error: err instanceof Error ? err.message : String(err) });
  }
}

// ── Sources ────────────────────────────────────────────────────────────────

export async function listNotebookSources(notebookId: string): Promise<Result<NotebookSourceRow[]>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    if (!notebookId) return { ok: false, error: 'notebook_id required' };
    const { data, error } = await getSupabase()
      .from(SRC_TABLE).select('*').eq('notebook_id', notebookId).order('added_at', { ascending: true });
    if (error) return { ok: false, error: error.message };
    return { ok: true, data: (data as NotebookSourceRow[]) ?? [] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Add a source (attachment_id OR https URL) to a notebook.
 * Ensures the doc is parsed AND embedded (ASAGI fix: explicit chunkAndEmbedDocument
 * — the parseViaBucket embed side-effect only fires when DOC_ARCHIVE is on), then
 * inserts the membership row. Attachment ownership is verified per-session (§8).
 */
export async function addNotebookSource(input: {
  notebookId: string;
  source: string;
  sessionId: string | null;
  agentId?: string | null;
  // Optional progress sink — the async worker passes this to surface stage +
  // percent into the ingest-job row. Sync callers omit it (no behaviour change).
  onProgress?: (stage: 'fetching' | 'parsing' | 'embedding', progress: number) => void;
}): Promise<Result<{ attachment_id: string; source_title: string | null; source_kind: string; embedded: { chunks: number; embedded: number } }>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const nb = await getNotebook(input.notebookId);
    if (!nb) return { ok: false, error: `notebook "${input.notebookId}" not found` };

    const raw = (input.source ?? '').trim();
    if (!raw) return { ok: false, error: 'source required (attachment_id or URL)' };

    let attachmentId: string;
    let sourceKind: 'file' | 'url';
    let sourceHash: string;

    if (/^https?:\/\//i.test(raw)) {
      if (/youtube\.com|youtu\.be/i.test(raw)) {
        return { ok: false, error: 'YouTube URLs are not parsable in v1 — extract a transcript to a .txt attachment first, then add that.' };
      }
      input.onProgress?.('fetching', 15);
      const fetched = await fetchUrlSource(raw);
      if (!fetched.ok || !fetched.data) return { ok: false, error: fetched.error ?? 'url fetch failed' };
      sourceHash = createHash('sha256').update(fetched.data.base64).digest('hex');
      // Global content-hash dedup: if the same URL content was already registered
      // from another session, reuse that attachment_id instead of creating a new one.
      const reused = reuseGlobalAttachment(sourceHash);
      if (reused) {
        attachmentId = reused;
        sourceKind = 'url';
      } else {
        const reg = registerAttachment({
          sessionId: input.sessionId ?? 'orphan',
          name: fetched.data.name,
          data: fetched.data.base64,
          mime: fetched.data.mime,
        });
        if (!reg.ok) return { ok: false, error: `url register failed: ${reg.error}` };
        attachmentId = reg.descriptor.id;
        sourceKind = 'url';
      }
    } else {
      // attachment_id path — verify ownership (protects the ephemeral upload).
      const rec = getAttachment(raw);
      if (!rec) return { ok: false, error: `no attachment "${raw}" — it may have expired or never existed` };
      // Reject cross-session ephemeral uploads, but allow durable/system sessions
      // (e.g. dashboard-notebooks) to be shared across notebooks.
      const auth = authorizeAttachmentAccess(rec, input.sessionId);
      if (!auth.ok) return { ok: false, error: auth.error };
      if (!rec.contentHash) {
        // Recompute if an older record lacks the hash.
        rec.contentHash = createHash('sha256').update(rec.base64 ?? '').digest('hex');
      }
      sourceHash = rec.contentHash;
      attachmentId = rec.id;
      sourceKind = 'file';
    }

    // Duplicate-content guard within the notebook (best-effort until source_hash
    // column is applied in Supabase).
    const dup = await findDuplicateSource(input.notebookId, sourceHash);
    if (dup) {
      return {
        ok: false,
        error: `duplicate source: this notebook already contains "${dup.source_title ?? dup.attachment_id}" with the same content`,
      };
    }

    // Ensure parsed markdown exists.
    input.onProgress?.('parsing', 45);
    const parsed = await parseAttachment(attachmentId);
    if (parsed !== 'ok') {
      const rec = getAttachment(attachmentId);
      return { ok: false, error: `document could not be parsed${rec?.parseError ? `: ${rec.parseError}` : ''}` };
    }
    const rec = getAttachment(attachmentId);
    const markdown = rec?.parsedContent?.markdown ?? '';
    const title = rec?.parsedContent?.title || rec?.name || null;
    const totalPages = extractPageCount({
      stats: rec?.parsedContent?.stats,
      base64: rec?.base64,
      mime: rec?.mime,
    });

    // Ensure chunks exist — explicit + idempotent (ASAGI §5.1).
    input.onProgress?.('embedding', 70);
    const embed = await chunkAndEmbedDocument({
      attachmentId, sessionId: input.sessionId, markdown, agentId: input.agentId, totalPages,
    });
    if (!embed.ok && !embed.skipped) {
      return { ok: false, error: `embedding failed: ${embed.error ?? 'unknown'}` };
    }

    // Insert membership (idempotent — PK (notebook_id, attachment_id)).
    const { error } = await getSupabase().from(SRC_TABLE).upsert({
      notebook_id: input.notebookId,
      attachment_id: attachmentId,
      source_title: title,
      source_kind: sourceKind,
      source_hash: sourceHash,
      added_at: new Date().toISOString(),
    }, { onConflict: 'notebook_id,attachment_id' });
    if (error) return { ok: false, error: error.message };

    // Generate + persist a source summary for richer context injection.
    // Fire-and-forget so sync ingestion latency is unaffected.
    if (SUMMARY_ENABLED) {
      generateSourceSummary(attachmentId, markdown).then(summary => {
        if (summary) saveSourceSummary(input.notebookId, attachmentId, summary);
      }).catch(() => { /* non-fatal */ });
    }

    // Bump notebook updated_at.
    await getSupabase().from(NB_TABLE).update({ updated_at: new Date().toISOString() }).eq('id', input.notebookId);

    logHive('kb_ingested', `notebook: added source "${title ?? attachmentId}"`, input.agentId ?? undefined,
            { notebookId: input.notebookId, attachmentId, chunks: embed.chunks });
    return {
      ok: true,
      data: { attachment_id: attachmentId, source_title: title, source_kind: sourceKind,
              embedded: { chunks: embed.chunks, embedded: embed.embedded } },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Exported for the SSRF regression suite: addNotebookSource() calls getNotebook()
// (a live Supabase read) before it ever reaches here, so testing the egress guard
// through the public entry point would write to the production database.
export async function fetchUrlSource(url: string): Promise<Result<{ name: string; mime: string; base64: string }>> {
  try {
    // D6: SSRF guard. safeFetch validates every hop against the blocked-range
    // table and pins the connect-time IP, so DNS-rebinding or a 302-to-loopback
    // cannot reach an internal service. `redirect` is deliberately not passed:
    // safeFetch walks hops manually so it can re-validate each one.
    const res = await safeFetch(url, { signal: AbortSignal.timeout(URL_FETCH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `url HTTP ${res.status}` };
    // Streaming cap — arrayBuffer() would materialise the entire body before the
    // size check could run, making an oversized response a memory-exhaustion sink.
    const buf = await readCapped(res, URL_MAX_BYTES);
    if (buf === null) return { ok: false, error: 'url content too large' };
    if (buf.length === 0) return { ok: false, error: 'empty url response' };
    const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
    // Derive a filename with a supported extension so the registry accepts it.
    let name = url.split('/').pop()?.split('?')[0] || 'source';
    if (!/\.[a-z0-9]{1,6}$/i.test(name)) {
      const ext = mime.includes('pdf') ? 'pdf'
        : mime.includes('html') ? 'html'
        : mime.includes('markdown') ? 'md'
        : 'txt';
      name = `${name}.${ext}`;
    }
    return { ok: true, data: { name, mime, base64: buf.toString('base64') } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ── notebook_ask (multi-doc retrieval + cited synthesis) ────────────────────

export interface NotebookAnswer {
  ok: boolean;
  answer?: string;
  citations?: Array<{
    title: string;
    attachment_id: string;
    chunks_used: number;
    chunk_indices: number[];
    score_min: number;
    score_max: number;
    section?: string;       // leaf section heading if available
    pages?: string;         // "start-end" page range if available
  }>;
  retrieved_chunks?: number;
  dropped_sources?: string[]; // sources filtered out by strict scoping
  error?: string;
}

export async function askNotebook(input: {
  notebookId: string;
  question: string;
  topK?: number;
  minSourceScore?: number;
}): Promise<NotebookAnswer> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const nb = await getNotebook(input.notebookId);
    if (!nb) return { ok: false, error: `notebook "${input.notebookId}" not found` };
    const question = (input.question ?? '').trim();
    if (!question) return { ok: false, error: 'question required' };

    const topK = input.topK ?? (rerankEnabled() ? 12 : 10);
    const minSourceScore = input.minSourceScore ?? SOURCE_MIN_SCORE;

    // Source metadata up-front: titles, summaries, content hashes.
    const srcRes = await listNotebookSources(input.notebookId);
    const sources = srcRes.data ?? [];
    const titleById = new Map<string, string>();
    const summaryById = new Map<string, string | null>();
    const hashById = new Map<string, string | null>();
    for (const s of sources) {
      titleById.set(s.attachment_id, s.source_title || s.attachment_id);
      summaryById.set(s.attachment_id, s.summary);
      hashById.set(s.attachment_id, s.source_hash);
    }

    // 1) Over-fetch a candidate pool.
    const candidateCount = rerankEnabled() ? Math.max(RAG_RERANK_CANDIDATE_COUNT, topK * 2) : topK * 2;
    const candidateFloor = rerankEnabled() ? RAG_CANDIDATE_MINSCORE : RAG_OUTPUT_MINSCORE;
    const pool = await retrieveNotebookCandidates({
      query: question, notebookId: input.notebookId, limit: candidateCount, minScore: candidateFloor,
    });
    if (!pool.length) {
      return { ok: true, answer: 'No relevant passages were found in this notebook for that question.', citations: [], retrieved_chunks: 0, dropped_sources: [] };
    }

    // 2) Rerank the whole pool (relevance) before capping.
    let ranked: DocSearchHit[];
    if (rerankEnabled()) {
      const r = await rerankHits(question, pool, pool.length);
      const cosineFallback = (floor = RAG_OUTPUT_MINSCORE) => pool.filter(h => ragCosineScore(h) >= floor).sort((a, b) => ragCosineScore(b) - ragCosineScore(a));
      ranked = (r.reranked && r.hits.length && r.hits[0].score >= RAG_RERANK_MINSCORE)
        ? r.hits
        : cosineFallback();
      if (!ranked.length) {
        ranked = cosineFallback(RAG_CANDIDATE_MINSCORE).slice(0, topK);
      }
    } else {
      ranked = pool;
    }
    if (!ranked.length) {
      return { ok: true, answer: 'No relevant passages were found in this notebook for that question.', citations: [], retrieved_chunks: 0, dropped_sources: [] };
    }

    // 3) Strict source scoping: drop sources whose best chunk is below the per-source floor.
    const bestScoreBySource = new Map<string, number>();
    for (const h of ranked) {
      const s = ragCosineScore(h);
      const cur = bestScoreBySource.get(h.attachmentId) ?? 0;
      if (s > cur) bestScoreBySource.set(h.attachmentId, s);
    }
    const droppedSources: string[] = [];
    const scoped = ranked.filter(h => {
      const best = bestScoreBySource.get(h.attachmentId) ?? 0;
      if (best < minSourceScore) {
        const title = titleById.get(h.attachmentId) ?? h.attachmentId;
        if (!droppedSources.includes(title)) droppedSources.push(title);
        return false;
      }
      return true;
    });
    const hitsToCap = scoped;
    if (!hitsToCap.length) {
      return { ok: true, answer: 'No relevant passages were found in this notebook for that question.', citations: [], retrieved_chunks: 0, dropped_sources: droppedSources };
    }

    // 4) Source deduplication by content hash: if the same content appears under
    //    multiple attachment_ids (e.g. PDF + markdown of the same book), keep the
    //    best-scoring attachment_id as the representative and drop the other source
    //    entirely. Do NOT collapse hits within a source — we need multiple chunks.
    const bestByHash = new Map<string, { attachmentId: string; score: number }>();
    const representativeIds = new Set<string>();
    for (const h of hitsToCap) {
      const hash = hashById.get(h.attachmentId);
      if (!hash) { representativeIds.add(h.attachmentId); continue; }
      const existing = bestByHash.get(hash);
      const score = ragCosineScore(h);
      if (!existing || score > existing.score) {
        bestByHash.set(hash, { attachmentId: h.attachmentId, score });
      }
    }
    for (const h of hitsToCap) {
      const hash = hashById.get(h.attachmentId);
      if (!hash) { /* already counted above */ continue; }
      const best = bestByHash.get(hash);
      if (best && best.attachmentId === h.attachmentId) representativeIds.add(h.attachmentId);
    }
    const deduped = hitsToCap.filter(h => representativeIds.has(h.attachmentId));

    // 5) Adaptive per-source cap → truncate to topK.
    const sourceCount = new Set(deduped.map(h => h.attachmentId)).size;
    const hits = applyDiversityCap(deduped, topK, sourceCount);

    // 6) Build cited context block with summaries, section, and page metadata.
    const summaryLines = sources
      .filter(s => summaryById.get(s.attachment_id))
      .map(s => `  - "${s.source_title ?? s.attachment_id}": ${summaryById.get(s.attachment_id)}`);
    const summaryBlock = summaryLines.length
      ? `Source summaries:\n${summaryLines.join('\n')}\n\n`
      : '';

    const blocks = hits.map((h, idx) => {
      const title = titleById.get(h.attachmentId) ?? h.attachmentId;
      const meta = h.metadata;
      const section = meta?.section;
      const pages = meta?.page_start
        ? (meta.page_end && meta.page_end !== meta.page_start ? `${meta.page_start}-${meta.page_end}` : `${meta.page_start}`)
        : undefined;
      const metaParts = [
        `Source: "${title}"`,
        section ? `Section: "${section}"` : null,
        pages ? `p. ${pages}` : null,
        `chunk: ${h.chunkIndex}`,
        `score: ${Number(ragCosineScore(h).toFixed(3))}`,
      ].filter(Boolean);
      return `[Excerpt ${idx + 1} | ${metaParts.join(' | ')}]\n${h.content}`;
    }).join('\n\n');

    const system = 'You answer questions strictly from the provided document excerpts. '
      + 'Cite sources inline by their title and excerpt number (e.g. According to "Annual Report 2025" [Excerpt 1], ...). '
      + 'If the excerpts do not contain the answer, say so plainly. Do not invent facts or sources. '
      + 'Do not include chain-of-thought, reasoning, <think>, <reasoning>, or any meta commentary in your output. '
      + 'Answer completely and end on a finished sentence; do not trail off.';
    const user = `Question: ${question}\n\n${summaryBlock}Excerpts:\n${blocks}`;

    const completion = await Promise.race([
      bgChatCompletion(
        { model: config.subAgent.minimax.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: ASK_MAX_TOKENS },
        { preferMinimax: true, label: 'notebook_ask' },
      ),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('notebook_ask synthesis timed out')), ASK_TIMEOUT_MS)),
    ]);
    let answer = completion.choices?.[0]?.message?.content?.trim() || '(no answer generated)';
    // Some background models emit chain-of-thought even when instructed not to.
    answer = stripReasoningTags(answer);

    // 7) Citation summary — chunks used per source with indices, score range, section/pages.
    const bySource = new Map<string, { count: number; indices: number[]; scores: number[]; section?: string; pages?: string }>();
    for (const h of hits) {
      const s = ragCosineScore(h);
      const cur = bySource.get(h.attachmentId) ?? { count: 0, indices: [], scores: [] };
      cur.count++;
      cur.indices.push(h.chunkIndex);
      cur.scores.push(s);
      if (!cur.section && h.metadata?.section) cur.section = h.metadata.section;
      if (!cur.pages && h.metadata?.page_start) {
        cur.pages = h.metadata.page_end && h.metadata.page_end !== h.metadata.page_start
          ? `${h.metadata.page_start}-${h.metadata.page_end}`
          : `${h.metadata.page_start}`;
      }
      bySource.set(h.attachmentId, cur);
    }
    const citations = [...bySource.entries()].map(([attachment_id, cur]) => ({
      title: titleById.get(attachment_id) ?? attachment_id,
      attachment_id,
      chunks_used: cur.count,
      chunk_indices: cur.indices.sort((a, b) => a - b),
      score_min: Math.min(...cur.scores),
      score_max: Math.max(...cur.scores),
      section: cur.section,
      pages: cur.pages,
    }));

    return { ok: true, answer, citations, retrieved_chunks: hits.length, dropped_sources: droppedSources };
  } catch (err) {
    logger.warn('doc-notebooks: askNotebook failed', { error: err instanceof Error ? err.message : String(err) });
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Adaptive per-source diversity cap (rag-quality-overhaul D1/Fix 5).
 *
 * `hits` arrive ALREADY RANKED (rerank order, else vector order) — this preserves
 * that order rather than re-sorting on the (now cross-encoder) score.
 *
 * - single/few-doc notebooks (sourceCount ≤ DIVERSITY_MIN_SOURCES) → NO cap, use
 *   the full topK (fixes the "≤3 chunks total" starvation on 1-source notebooks).
 * - genuinely multi-doc notebooks → cap per source, scaled so topK is filled
 *   fairly: max(ceil(topK / sourceCount), ASK_MAX_PER_DOC).
 */
function applyDiversityCap(hits: DocSearchHit[], topK: number, sourceCount: number): DocSearchHit[] {
  if (ASK_MAX_PER_DOC <= 0 || sourceCount <= DIVERSITY_MIN_SOURCES) return hits.slice(0, topK);
  const maxPerDoc = Math.max(Math.ceil(topK / sourceCount), ASK_MAX_PER_DOC);
  const perDoc = new Map<string, number>();
  const kept: DocSearchHit[] = [];
  for (const h of hits) {                       // preserve incoming ranked order
    const n = perDoc.get(h.attachmentId) ?? 0;
    if (n >= maxPerDoc) continue;
    perDoc.set(h.attachmentId, n + 1);
    kept.push(h);
  }
  return kept.slice(0, topK);
}

// ── Notebook eval harness (spec: 2026-08-02-notebook-rag-7-8-overhaul) ───────

export interface EvalSet {
  id: string; notebook_id: string; name: string; created_at: string; updated_at: string;
}
export interface EvalQuestion {
  id: string; question: string;
  expected_attachment_id?: string;
  expected_chunk_indices?: number[];
  expected_answer_contains?: string[];
  notes?: string;
}
export interface EvalRunResult {
  ok: boolean;
  run_id?: string;
  recall_at_5?: number;
  mrr?: number;
  mean_score?: number;
  total_questions?: number;
  report?: string;
  error?: string;
}

export async function createNotebookEvalSet(input: {
  notebookId: string; name: string;
}): Promise<Result<EvalSet>> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const nb = await getNotebook(input.notebookId);
    if (!nb) return { ok: false, error: `notebook "${input.notebookId}" not found` };
    const id = randomUUID();
    dbCreateEvalSet({ id, notebookId: input.notebookId, name: input.name });
    const row = dbGetEvalSet(id);
    return { ok: true, data: row as EvalSet };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function listNotebookEvalSets(notebookId?: string): Result<EvalSet[]> {
  try {
    const rows = dbListEvalSets(notebookId).map(r => ({
      id: r.id, notebook_id: r.notebook_id, name: r.name,
      created_at: r.created_at, updated_at: r.updated_at,
    }));
    return { ok: true, data: rows };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function addNotebookEvalQuestion(input: {
  setId: string; question: string;
  expectedAttachmentId?: string;
  expectedChunkIndices?: number[];
  expectedAnswerContains?: string[];
  notes?: string;
}): Promise<Result<EvalQuestion>> {
  try {
    const set = dbGetEvalSet(input.setId);
    if (!set) return { ok: false, error: `eval set "${input.setId}" not found` };
    const id = randomUUID();
    dbAddEvalQuestion({
      id, setId: input.setId, question: input.question,
      expectedAttachmentId: input.expectedAttachmentId,
      expectedChunkIndices: input.expectedChunkIndices,
      expectedAnswerContains: input.expectedAnswerContains,
      notes: input.notes,
    });
    return {
      ok: true,
      data: {
        id, question: input.question,
        expected_attachment_id: input.expectedAttachmentId,
        expected_chunk_indices: input.expectedChunkIndices,
        expected_answer_contains: input.expectedAnswerContains,
        notes: input.notes,
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function listNotebookEvalQuestions(setId: string): Result<EvalQuestion[]> {
  try {
    const rows = dbListEvalQuestions(setId).map(r => ({
      id: r.id, question: r.question,
      expected_attachment_id: r.expected_attachment_id ?? undefined,
      expected_chunk_indices: r.expected_chunk_indices ? JSON.parse(r.expected_chunk_indices) as number[] : undefined,
      expected_answer_contains: r.expected_answer_contains ? r.expected_answer_contains.split(';') : undefined,
      notes: r.notes ?? undefined,
    }));
    return { ok: true, data: rows };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Run an eval set against the live notebook retrieval. Measures Recall@5 and MRR. */
export async function runNotebookEval(input: {
  setId: string;
  topK?: number;
  minSourceScore?: number;
}): Promise<EvalRunResult> {
  try {
    if (!docNotebooksEnabled()) return { ok: false, error: 'notebooks disabled' };
    const set = dbGetEvalSet(input.setId);
    if (!set) return { ok: false, error: `eval set "${input.setId}" not found` };
    const questions = dbListEvalQuestions(input.setId);
    if (!questions.length) return { ok: false, error: 'eval set has no questions' };

    const topK = input.topK ?? 5;
    const minSourceScore = input.minSourceScore ?? SOURCE_MIN_SCORE;
    let totalRecall = 0;
    let totalMrr = 0;
    let totalScore = 0;
    let scoredQuestions = 0;
    const lines: string[] = [];

    for (const q of questions) {
      const hits = await retrieveNotebookCandidates({
        query: q.question, notebookId: set.notebook_id, limit: topK, minScore: RAG_OUTPUT_MINSCORE,
      });
      // Apply source scoping mirror.
      const bestScoreBySource = new Map<string, number>();
      for (const h of hits) {
        const s = ragCosineScore(h);
        const cur = bestScoreBySource.get(h.attachmentId) ?? 0;
        if (s > cur) bestScoreBySource.set(h.attachmentId, s);
      }
      const scoped = hits.filter(h => (bestScoreBySource.get(h.attachmentId) ?? 0) >= minSourceScore);
      const finalHits = scoped.length ? scoped : hits;

      const hitIds = finalHits.slice(0, topK);
      let relevantRank: number | null = null;
      if (q.expected_attachment_id) {
        for (let i = 0; i < hitIds.length; i++) {
          if (hitIds[i].attachmentId === q.expected_attachment_id) {
            relevantRank = i + 1;
            break;
          }
        }
      }
      const recall = relevantRank !== null ? 1 : 0;
      const mrr = relevantRank !== null ? 1 / relevantRank : 0;
      const meanScore = hitIds.length
        ? hitIds.reduce((acc, h) => acc + ragCosineScore(h), 0) / hitIds.length
        : 0;

      totalRecall += recall;
      totalMrr += mrr;
      if (hitIds.length) {
        totalScore += meanScore;
        scoredQuestions++;
      }
      lines.push(`Q: ${q.question} | recall@5=${recall} | mrr=${mrr.toFixed(3)} | rank=${relevantRank ?? '-'} | mean_score=${meanScore.toFixed(3)}`);
    }

    const n = questions.length;
    const result = {
      recall_at_5: totalRecall / n,
      mrr: totalMrr / n,
      mean_score: scoredQuestions ? totalScore / scoredQuestions : 0,
      total_questions: n,
    };
    const report = [
      `Eval set: ${set.name} (${set.notebook_id})`,
      `Config: topK=${topK}, minSourceScore=${minSourceScore}`,
      `Recall@5: ${result.recall_at_5.toFixed(3)}`,
      `MRR:      ${result.mrr.toFixed(3)}`,
      `Mean score: ${result.mean_score.toFixed(3)}`,
      '',
      ...lines,
    ].join('\n');

    const runId = randomUUID();
    dbCreateEvalRun({
      id: runId, setId: input.setId, config: { topK, minSourceScore },
      ...result, report,
    });

    return { ok: true, run_id: runId, ...result, report };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function getNotebookEvalRun(runId: string): Result<EvalRunResult> {
  try {
    const row = dbGetEvalRun(runId);
    if (!row) return { ok: false, error: `eval run "${runId}" not found` };
    return {
      ok: true,
      data: {
        ok: true,
        run_id: row.id,
        recall_at_5: row.recall_at_5 ?? undefined,
        mrr: row.mrr ?? undefined,
        mean_score: row.mean_score ?? undefined,
        total_questions: row.total_questions ?? undefined,
        report: row.report ?? undefined,
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function listNotebookEvalRuns(setId: string): Result<Array<Omit<EvalRunResult, 'report'> & { run_id: string }>> {
  try {
    const rows = dbListEvalRuns(setId).map(r => ({
      ok: true as const,
      run_id: r.id,
      recall_at_5: r.recall_at_5 ?? undefined,
      mrr: r.mrr ?? undefined,
      mean_score: r.mean_score ?? undefined,
      total_questions: r.total_questions ?? undefined,
    }));
    return { ok: true, data: rows };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Document Library — permanent verbatim document storage.
//
// ARCHITECTURAL BOUNDARY (read before extending):
//   Library  = storage.  Raw file in the bucket + full text via DocuFlow.
//              Verbatim. No chunking, no embeddings, no TTL.
//   Notebooks = RAG.     Chunk -> embed -> vector search -> synthesized answer.
//              Lossy by design.
//
// This module imports NOTHING from doc-notebooks. That is deliberate: reading a
// stored document must not require a notebook to exist, and must not pay the
// chunk/embed cost. If you find yourself importing getNotebook() here, stop —
// you are re-coupling the two systems.
//
// Retention: Library documents are PERMANENT. chat_attachments raw objects
// expire after RAW_TTL_MS (24h); library objects are written under a separate
// `library/` prefix and are never swept.

import crypto from 'crypto';
import type { ToolContext } from '../tools/context';
import { getSupabase } from '../db/supabase';
import * as docStore from './doc-store';
import { fetchRemoteBytes } from './safe-fetch';
import { logger } from '../utils/logger';
import {
  resolveTextRange,
  ABSOLUTE_CHAR_LIMIT,
  type TextRangeRequest,
} from './doc-range';

const TABLE = 'library_documents';
const LIBRARY_PREFIX = 'library';

/** URL ingest ceilings.
 *  MUST match doc-store's MAX_BYTES (50 MB). A larger value here is dead: the
 *  upload would download + hash + dedupe-query the whole body and only THEN be
 *  rejected downstream — paying full memory cost (~2x maxBytes peak, per the
 *  readCapped doubling) for a guaranteed failure. Fail fast instead. */
const URL_FETCH_TIMEOUT_MS = 60_000;
const URL_FETCH_MAX_BYTES = 50 * 1024 * 1024; // 50 MB — matches doc-store MAX_BYTES

/** Max documents whose full text is pulled into memory for one search. */
const SEARCH_MAX_DOCS = 10;

export interface LibraryDocument {
  id: string;
  session_id: string;
  filename: string;
  title: string | null;
  mime: string | null;
  size_bytes: number | null;
  content_hash: string;
  storage_bucket: string;
  storage_path: string;
  parse_status: 'pending' | 'done' | 'failed';
  parse_error: string | null;
  char_count: number | null;
  tags: string[];
  source_kind: 'file' | 'url';
  source_url: string | null;
  created_at: string;
  updated_at: string;
}

type Result<T> = { ok: true; data: T; deduped?: boolean } | { ok: false; error: string };

function extForName(name: string): string {
  const m = /\.([a-z0-9]{1,6})$/i.exec(name.trim());
  return m ? m[1].toLowerCase() : 'bin';
}

/**
 * Strip characters that are structural in a PostgREST filter expression.
 * `,` and `)` terminate/close a clause; `(` opens one; `*`/`%` are wildcards;
 * `\` escapes. Anything left is safe to interpolate into an .ilike() pattern.
 */
export function sanitizeFilterValue(raw: string): string {
  return raw.replace(/[,()*%\\]/g, '').trim().slice(0, 200);
}

/** Columns minus the (potentially enormous) cached markdown. */
const LIST_COLS =
  'id,session_id,filename,title,mime,size_bytes,content_hash,storage_bucket,storage_path,' +
  'parse_status,parse_error,char_count,tags,source_kind,source_url,created_at,updated_at';

// ───────────────────────────────────────────────────────────────── add ──────

export interface AddLibraryInput {
  buf: Buffer;
  filename: string;
  mime?: string;
  title?: string;
  tags?: string[];
  sessionId: string | null;
  sourceKind?: 'file' | 'url';
  sourceUrl?: string;
}

/**
 * Store raw bytes permanently and parse them to full text.
 *
 * Idempotent on content hash: re-adding identical bytes returns the existing
 * document rather than creating a duplicate.
 */
export async function addLibraryDocument(input: AddLibraryInput): Promise<Result<LibraryDocument>> {
  try {
    if (!input.buf?.length) return { ok: false, error: 'empty file' };

    const contentHash = crypto.createHash('sha256').update(input.buf).digest('hex');

    // Dedupe first — identical bytes are the same document. The caller's title
    // and tags are intentionally NOT applied to the pre-existing row (that would
    // let one caller relabel another's document), so signal `deduped` back so
    // the UI/agent can say "already stored" instead of silently dropping input.
    const existing = await getLibraryDocumentByHash(contentHash);
    if (existing) {
      // Re-adding bytes that were soft-deleted resurrects the document rather
      // than failing on the UNIQUE(content_hash) index.
      //
      // Recording a real property of this design (Nightwing gate): soft-delete
      // is a RECOVERABILITY primitive, not a RETRACTION one. If a document was
      // deleted because it should never have been stored, re-ingesting the same
      // bytes silently restores it. Correct for a shared corpus; wrong the day
      // someone treats delete as "make this go away".
      const row = existing as LibraryDocument & { deleted_at?: string | null };
      if (row.deleted_at) {
        await restoreLibraryDocument(existing.id);
        row.deleted_at = null; // don't hand back a stale tombstone
      }
      return { ok: true, data: existing, deduped: true };
    }

    const ext = extForName(input.filename);
    const mime = input.mime || 'application/octet-stream';

    // Upload raw bytes. sessionId is passed for provenance only; the path is
    // deliberately session-independent so a library document never inherits a
    // session's lifecycle.
    const up = await docStore.uploadDocToBucket({
      buf: input.buf,
      mime,
      name: `${contentHash}.${ext}`,
      contentHash,
      // NOT provenance. uploadDocToBucket builds the object path as
      // `<sessionId>/<hash>.<ext>`, so passing LIBRARY_PREFIX here is what puts
      // library objects under `library/`. Real provenance is the session_id
      // COLUMN below. Do not "fix" this to input.sessionId — that silently
      // relocates every future object out of the library prefix.
      sessionId: LIBRARY_PREFIX,
    });
    if (!up.ok || !up.bucket || !up.storagePath) {
      return { ok: false, error: up.error ?? 'upload failed' };
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    // Parse to full text immediately so the common read path is a cache hit.
    // A parse failure is NOT fatal: the raw object is stored and authoritative,
    // and getLibraryDocumentText() can always re-parse on demand.
    let parsedMarkdown: string | null = null;
    let parseStatus: LibraryDocument['parse_status'] = 'pending';
    let parseError: string | null = null;
    let parsedTitle: string | null = null;

    const signed = await docStore.mintDocSignedUrl(up.bucket, up.storagePath, 3600);
    if (signed) {
      const parsed = await docStore.parseDocViaUrl(signed, { title: input.title ?? input.filename });
      if (parsed.ok) {
        parsedMarkdown = parsed.markdown ?? '';
        parsedTitle = parsed.title || null;
        parseStatus = 'done';
      } else {
        parseStatus = 'failed';
        parseError = (parsed.error ?? 'parse failed').slice(0, 500);
      }
    } else {
      parseStatus = 'failed';
      parseError = 'failed to mint signed URL for parse';
    }

    const row = {
      id,
      session_id: input.sessionId ?? 'unknown',
      filename: input.filename,
      title: input.title || parsedTitle || input.filename,
      mime,
      size_bytes: input.buf.length,
      content_hash: contentHash,
      storage_bucket: up.bucket,
      storage_path: up.storagePath,
      parsed_markdown: parsedMarkdown,
      parse_status: parseStatus,
      parse_error: parseError,
      char_count: parsedMarkdown ? parsedMarkdown.length : null,
      tags: input.tags ?? [],
      source_kind: input.sourceKind ?? 'file',
      source_url: input.sourceUrl ?? null,
      created_at: now,
      updated_at: now,
    };

    const { error } = await getSupabase().from(TABLE).insert(row);
    if (error) return { ok: false, error: error.message };

    const { parsed_markdown: _omit, ...meta } = row;
    return { ok: true, data: meta as LibraryDocument };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Ingest a document from a URL.
 *
 * Routed through fetchRemoteBytes (safe-fetch) — SSRF-guarded, DNS-pinned,
 * size-capped, timeout-bounded. Do not replace this with a bare fetch(): this
 * is a caller-supplied URL on a tool surface, which is exactly the sink class
 * closed in SSRF units 5-7.
 */
export async function addLibraryDocumentFromUrl(input: {
  url: string;
  filename?: string;
  title?: string;
  tags?: string[];
  sessionId: string | null;
}): Promise<Result<LibraryDocument>> {
  try {
    const { buf, mime } = await fetchRemoteBytes(input.url, {
      timeoutMs: URL_FETCH_TIMEOUT_MS,
      maxBytes: URL_FETCH_MAX_BYTES,
      label: 'library document',
    });

    let filename = input.filename;
    if (!filename) {
      try {
        const p = new URL(input.url).pathname;
        filename = decodeURIComponent(p.split('/').filter(Boolean).pop() ?? '') || 'document';
      } catch {
        filename = 'document';
      }
    }

    return addLibraryDocument({
      buf,
      filename,
      mime,
      title: input.title,
      tags: input.tags,
      sessionId: input.sessionId,
      sourceKind: 'url',
      sourceUrl: input.url,
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ──────────────────────────────────────────────────────────────── read ──────

/**
 * Hash lookup for the dedupe path. Deliberately does NOT filter deleted_at:
 * content_hash carries a UNIQUE index, so a soft-deleted row would otherwise
 * block re-adding the same bytes forever. Callers resurrect instead.
 */
async function getLibraryDocumentByHash(contentHash: string): Promise<LibraryDocument | null> {
  const { data, error } = await getSupabase()
    .from(TABLE)
    .select(`${LIST_COLS},deleted_at`)
    .eq('content_hash', contentHash)
    .maybeSingle();
  if (error || !data) return null;
  return data as unknown as LibraryDocument;
}

export async function getLibraryDocument(id: string): Promise<LibraryDocument | null> {
  const { data, error } = await getSupabase()
    .from(TABLE)
    .select(LIST_COLS)
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle();
  if (error || !data) return null;
  return data as unknown as LibraryDocument;
}

export async function listLibraryDocuments(opts?: {
  tag?: string;
  query?: string;
  limit?: number;
}): Promise<Result<LibraryDocument[]>> {
  try {
    let q = getSupabase()
      .from(TABLE)
      .select(LIST_COLS)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });
    if (opts?.tag) q = q.contains('tags', [opts.tag]);
    // PostgREST filter injection guard: a raw `,` or `)` in an .or() expression
    // breaks out and appends arbitrary predicates. Harmless today (fixed column
    // list, no row ACL) but it detonates the moment a session_id filter is added
    // — the injected clause would sit alongside it and defeat it. Sanitize at
    // the source rather than relying on the absence of an ACL.
    if (opts?.query) {
      const safe = sanitizeFilterValue(opts.query);
      if (safe) q = q.or(`title.ilike.%${safe}%,filename.ilike.%${safe}%`);
    }
    q = q.limit(Math.min(opts?.limit ?? 100, 500));

    const { data, error } = await q;
    if (error) return { ok: false, error: error.message };
    return { ok: true, data: (data ?? []) as unknown as LibraryDocument[] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface LibraryTextResult {
  ok: true;
  document_id: string;
  title: string;
  text: string;
  /** 'cache' = stored parse; 're-parse' = fresh DocuFlow pull from the raw file. */
  source: 'cache' | 're-parse';
  range: { char_offset: number; char_limit: number; requested: TextRangeRequest };
  truncated: boolean;
  next_cursor?: number;
  total_chars: number;
}

/**
 * Pull verbatim text from a stored document.
 *
 * Two tiers, BOTH exact — unlike the RAG path there is no reconstruction step,
 * so there is no fidelity ambiguity. The text returned is always a literal
 * substring of the DocuFlow parse:
 *   cache    -> parsed_markdown column (fast)
 *   re-parse -> signed URL + DocuFlow (authoritative, self-healing)
 */
export async function getLibraryDocumentText(
  id: string,
  requested: TextRangeRequest = {},
  deps?: {
    mintDocSignedUrl?: typeof docStore.mintDocSignedUrl;
    parseDocViaUrl?: typeof docStore.parseDocViaUrl;
  },
): Promise<LibraryTextResult | { ok: false; error: string }> {
  try {
    const sb = getSupabase();
    const { data, error } = await sb
      .from(TABLE)
      .select('id,title,filename,parsed_markdown,storage_bucket,storage_path')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!data) return { ok: false, error: `no library document "${id}"` };

    const row = data as {
      id: string;
      title: string | null;
      filename: string;
      parsed_markdown: string | null;
      storage_bucket: string;
      storage_path: string;
    };

    let fullText = row.parsed_markdown ?? '';
    let source: 'cache' | 're-parse' = 'cache';

    // Cache miss (never parsed, or a prior parse failed) — re-parse from the
    // authoritative raw object and backfill the cache.
    if (!fullText) {
      const mint = deps?.mintDocSignedUrl ?? docStore.mintDocSignedUrl;
      const parse = deps?.parseDocViaUrl ?? docStore.parseDocViaUrl;

      const signed = await mint(row.storage_bucket, row.storage_path, 3600);
      if (!signed) return { ok: false, error: 'failed to mint signed URL for raw document' };

      const parsed = await parse(signed, { title: row.title ?? row.filename });
      if (!parsed.ok) return { ok: false, error: parsed.error ?? 're-parse failed' };

      fullText = parsed.markdown ?? '';
      source = 're-parse';

      // Backfill so the next read is a cache hit. Non-fatal on failure.
      try {
        await sb
          .from(TABLE)
          .update({
            parsed_markdown: fullText,
            parse_status: 'done',
            parse_error: null,
            char_count: fullText.length,
            updated_at: new Date().toISOString(),
          })
          .eq('id', id);
      } catch (e) {
        logger.warn('library: cache backfill failed (non-fatal)', {
          id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    const totalChars = fullText.length;
    const r = resolveTextRange(fullText, requested);

    let end = r.charOffset + r.charLimit;
    if (end > totalChars) end = totalChars;
    const text = fullText.slice(r.charOffset, end);

    // "truncated" means more remains AND the caller did not explicitly ask for
    // this exact span. An explicit small range is not truncation.
    const truncated = end < totalChars && (r.limitSource === 'default' || r.limitSource === 'clamped');

    const out: LibraryTextResult = {
      ok: true,
      document_id: id,
      title: row.title ?? row.filename,
      text,
      source,
      range: { char_offset: r.charOffset, char_limit: text.length, requested },
      truncated,
      total_chars: totalChars,
    };
    if (truncated) out.next_cursor = end;
    return out;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Literal substring search across stored documents. Returns match locations +
 * surrounding context so the caller can then pull the exact span.
 *
 * This is grep, not vector search. If you want "semantically similar", that is
 * what notebooks are for.
 */
export async function searchLibraryText(opts: {
  query: string;
  document_id?: string;
  max_results?: number;
  context_chars?: number;
}): Promise<Result<Array<{ document_id: string; title: string; char_offset: number; excerpt: string }>>> {
  try {
    const query = opts.query?.trim();
    if (!query) return { ok: false, error: 'query is required' };

    const maxResults = Math.min(opts.max_results ?? 20, 100);
    const context = Math.min(opts.context_chars ?? 300, 2000);

    let q = getSupabase().from(TABLE).select('id,title,filename,parsed_markdown').is('deleted_at', null);
    if (opts.document_id) q = q.eq('id', opts.document_id);
    else q = q.textSearch('parsed_markdown', query, { type: 'websearch', config: 'english' });
    // Row cap: each row can carry ~800K chars of markdown, and they are all
    // materialised in Node before scanning. The GIN index narrows WHICH rows
    // match, not how much text ships over the wire. 10 bounds peak memory.
    q = q.limit(SEARCH_MAX_DOCS);

    const { data, error } = await q;
    if (error) return { ok: false, error: error.message };

    const needle = query.toLowerCase();
    const hits: Array<{ document_id: string; title: string; char_offset: number; excerpt: string }> = [];

    for (const raw of (data ?? []) as Array<{ id: string; title: string | null; filename: string; parsed_markdown: string | null }>) {
      const text = raw.parsed_markdown ?? '';
      if (!text) continue;
      const hay = text.toLowerCase();
      let from = 0;
      while (hits.length < maxResults) {
        const idx = hay.indexOf(needle, from);
        if (idx === -1) break;
        hits.push({
          document_id: raw.id,
          title: raw.title ?? raw.filename,
          char_offset: idx,
          excerpt: text.slice(Math.max(0, idx - context), Math.min(text.length, idx + needle.length + context)),
        });
        from = idx + needle.length;
      }
      if (hits.length >= maxResults) break;
    }

    return { ok: true, data: hits };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ────────────────────────────────────────────────────────────── delete ──────

/**
 * Delete a library document.
 *
 * SOFT BY DEFAULT, and that is a security decision, not a convenience one.
 * The Library is a deliberately shared corpus (like notebooks) with no per-row
 * ACL. Shared *read* is defensible; shared *irreversible destruction* is not —
 * any caller could permanently destroy a document another caller depends on,
 * and content-hash dedupe means they might not even realise the row isn't
 * theirs. A soft delete makes that recoverable.
 *
 * `hard: true` purges the row and the bucket object. Reserve it for an operator
 * action, never a default agent path.
 */
export async function deleteLibraryDocument(
  id: string,
  opts?: { hard?: boolean },
): Promise<Result<{ deleted: boolean; hard: boolean }>> {
  try {
    const doc = await getLibraryDocument(id);
    if (!doc) return { ok: false, error: `no library document "${id}"` };

    if (!opts?.hard) {
      const { error } = await getSupabase()
        .from(TABLE)
        .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', id);
      if (error) return { ok: false, error: error.message };
      return { ok: true, data: { deleted: true, hard: false } };
    }

    // Hard purge: remove the raw object first; a stale bucket object is worse
    // than a stale row because nothing points at it afterwards.
    await docStore.deleteDocObject(doc.storage_bucket, doc.storage_path);

    const { error } = await getSupabase().from(TABLE).delete().eq('id', id);
    if (error) return { ok: false, error: error.message };
    return { ok: true, data: { deleted: true, hard: true } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Restore a soft-deleted document. */
export async function restoreLibraryDocument(id: string): Promise<Result<{ restored: boolean }>> {
  try {
    const { error } = await getSupabase()
      .from(TABLE)
      .update({ deleted_at: null, updated_at: new Date().toISOString() })
      .eq('id', id);
    if (error) return { ok: false, error: error.message };
    return { ok: true, data: { restored: true } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function updateLibraryDocument(
  id: string,
  patch: { title?: string; tags?: string[] },
): Promise<Result<LibraryDocument>> {
  try {
    const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (patch.title !== undefined) upd.title = patch.title;
    if (patch.tags !== undefined) upd.tags = patch.tags;

    const { data, error } = await getSupabase()
      .from(TABLE)
      .update(upd)
      .eq('id', id)
      .is('deleted_at', null)
      .select(LIST_COLS)
      .maybeSingle();
    if (error) return { ok: false, error: error.message };
    if (!data) return { ok: false, error: `no library document "${id}"` };
    return { ok: true, data: data as unknown as LibraryDocument };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export { ABSOLUTE_CHAR_LIMIT };
export type { ToolContext };

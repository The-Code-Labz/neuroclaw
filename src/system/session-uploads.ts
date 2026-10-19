// Unified inbound-upload store. Single ingestion funnel for uploads from Discord
// and the web GUI. Persists raw bytes for EVERY type into the per-session
// workspace (workspaces/<session>/_uploads/) and records a session_uploads row.
// Type-specific processing (docuflow parse, vision, transcription) runs on top
// and attaches results via recordProcessing(). Bounded by the workspace sweep.
//
// Design: docs/superpowers/specs/2026-06-18-unified-upload-handling-design.md

import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { config } from '../config';
import { logger } from '../utils/logger';
import { sessionUploadsDir, workspaceRoot } from './workspace';
import { isWellFormedId, recoverGarbledId } from './id-recovery';
import { ensureAlias, aliasForId } from './id-alias';
import {
  insertSessionUpload,
  getSessionUploads,
  getSessionUpload,
  getSessionUploadByHash,
  getSessionUploadByHashAnySession,
  getSessionUploadAnySession,
  restoreSessionUploadBytes,
  updateSessionUploadProcessed,
  deleteSessionUploadsBySession,
  sumSessionUploadBytes,
  type SessionUploadRow,
} from '../db';

export type UploadKind = 'document' | 'image' | 'audio' | 'video' | 'text' | 'other';

export interface UploadRecord {
  id:        string;
  sessionId: string;
  agentId:   string | null;
  source:    'discord' | 'web' | 'agent';
  name:      string;
  mime:      string | null;
  size:      number;
  kind:      UploadKind;
  /** Absolute path to the persisted file; null for an oversized stub OR a row
   *  whose bytes the workspace sweep has reclaimed (see `evicted`). */
  path:      string | null;
  processed: Record<string, unknown>;
  /** True when the bytes were reclaimed by the sweep but the record — content
   *  hash and derived work — survived. A re-upload of the same file restores it. */
  evicted:   boolean;
  /** Short per-session handle (`@f1`) usable anywhere this upload's id is
   *  asked for. Absent when the handle store was unavailable — callers then
   *  fall back to the raw UUID, i.e. today's behaviour. */
  alias?:    string;
}

function safeFilename(name: string): string {
  return name.replace(/[/\\\x00-\x1f]/g, '_').slice(0, 200) || 'unnamed';
}

const DOC_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/epub+zip',
  'text/html',
  'application/xhtml+xml',
]);

/** Classify by declared MIME first (review M2), then by filename extension. */
export function classifyKind(name: string, mime?: string | null): UploadKind {
  const m = (mime ?? '').toLowerCase().split(';')[0].trim();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  if (DOC_MIMES.has(m)) return 'document';
  if (m === 'text/plain' || m === 'text/markdown') return 'text';

  const lower = name.toLowerCase();
  if (/\.(png|jpe?g|gif|webp|bmp|svg)$/.test(lower))            return 'image';
  if (/\.(mp3|ogg|oga|wav|webm|m4a|flac|aac)$/.test(lower))     return 'audio';
  if (/\.(mp4|mov|mkv|avi)$/.test(lower))                       return 'video';
  if (/\.(pdf|docx|epub|html?|xhtml)$/.test(lower))             return 'document';
  if (/\.(txt|md|markdown|csv|json|ya?ml|xml|py|js|ts|css|sh|sql)$/.test(lower)) return 'text';
  if (m.startsWith('text/'))                                    return 'text';
  return 'other';
}

function rowToRecord(row: SessionUploadRow): UploadRecord {
  return {
    id:        row.id,
    sessionId: row.session_id,
    agentId:   row.agent_id,
    source:    row.source as UploadRecord['source'],
    name:      row.name,
    mime:      row.mime,
    size:      row.size,
    kind:      row.kind as UploadKind,
    path:      row.rel_path ? path.join(workspaceRoot(), row.rel_path) : null,
    processed: row.processed ? JSON.parse(row.processed) : {},
    evicted:   row.bytes_evicted_at != null,
    // Reverse lookup, not a mint: this is a read path and allocating a handle
    // here would issue a fresh `@fN` on every list render.
    alias:     aliasForId(row.session_id, row.id, 'upload') ?? undefined,
  };
}

/** Derived results worth inheriting from a prior row for the same bytes. Keys are
 *  whitelisted on purpose: provenance-ish fields (skipped notes, attachment ids
 *  bound to another session's lifecycle) must NOT ride along. */
const INHERITABLE_PROCESSED_KEYS = ['vision_desc', 'transcript', 'parsed_markdown', 'parsed_title'] as const;

function inheritableProcessed(row: SessionUploadRow): Record<string, unknown> | null {
  if (!row.processed) return null;
  let prior: Record<string, unknown>;
  try { prior = JSON.parse(row.processed) as Record<string, unknown>; } catch { return null; }
  const out: Record<string, unknown> = {};
  for (const k of INHERITABLE_PROCESSED_KEYS) {
    if (prior[k] !== undefined && prior[k] !== null && prior[k] !== '') out[k] = prior[k];
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface PersistInput {
  sessionId: string;
  agentId?:  string | null;
  source:    'discord' | 'web' | 'agent';
  name:      string;
  mime?:     string | null;
  /** Raw bytes. Omit to record an oversized/skipped stub (see declaredSize). */
  bytes?:    Buffer;
  /** Declared size for stub gating when bytes aren't downloaded. */
  declaredSize?: number;
}

/**
 * Persist one inbound upload. Writes bytes to the session uploads dir + inserts
 * a manifest row. Oversized (per-file or per-session cap) or byte-less inputs are
 * recorded as a surfaced stub (null path, processed.skipped note) instead of
 * downloading-and-failing. NEVER throws — returns null on disable/failure so a
 * chat turn is never broken.
 */
export async function persistUpload(input: PersistInput): Promise<UploadRecord | null> {
  if (!config.uploads.persistEnabled || !config.workspace.enabled) return null;
  try {
    const size = input.bytes ? input.bytes.length : (input.declaredSize ?? 0);
    const kind = classifyKind(input.name, input.mime);

    const overFile    = size > config.uploads.perFileMaxBytes;
    const overSession = sumSessionUploadBytes(input.sessionId) + size > config.uploads.sessionMaxBytes;

    // Stub path: no bytes, too big per-file, or would blow the session budget.
    if (!input.bytes || overFile || overSession) {
      const id = randomUUID();
      const note = overFile
        ? `too large to store/parse — ${Math.round(size / 1024 / 1024)} MB (limit ${Math.round(config.uploads.perFileMaxBytes / 1024 / 1024)} MB)`
        : overSession
          ? 'session upload budget exceeded — not stored'
          : 'not downloaded';
      insertSessionUpload({
        id, sessionId: input.sessionId, agentId: input.agentId ?? null, source: input.source,
        name: input.name, mime: input.mime ?? null, size, kind,
        relPath: null, contentHash: null, processed: JSON.stringify({ skipped: note }), createdAt: Date.now(),
      });
      // Stubs get a handle too: the agent still has to reference this row to
      // learn WHY the file is unavailable, and that reference has the same
      // retyping problem as any other id.
      ensureAlias({ kind: 'file', sessionId: input.sessionId, uploadId: id, label: input.name });
      const row = getSessionUpload(input.sessionId, id);
      return row ? rowToRecord(row) : null;
    }

    // Per-session content dedup — identical bytes reuse the existing file/row.
    const hash  = createHash('sha256').update(input.bytes).digest('hex');
    const dir   = sessionUploadsDir(input.sessionId);
    const prior = getSessionUploadByHash(input.sessionId, hash);

    if (prior) {
      // A live row is only trustworthy if its file is actually still there. A
      // half-swept workspace, or a hand-deleted file, would otherwise hand the
      // agent a path that 404s — which is exactly the failure that sends it
      // hunting for the file by hand.
      const priorAbs = prior.rel_path ? path.join(workspaceRoot(), prior.rel_path) : null;
      let liveOnDisk = false;
      if (priorAbs) {
        try { liveOnDisk = (await fsp.stat(priorAbs)).isFile(); } catch { liveOnDisk = false; }
      }
      if (liveOnDisk) return rowToRecord(prior);

      // Evicted (or stale) row, same bytes: rewrite the file and re-point the
      // existing row. The derived work attached to it survives untouched, so a
      // re-upload after the 72h sweep is a warm restore rather than a cold start.
      const abs = path.join(dir, `${prior.id}__${safeFilename(input.name)}`);
      await fsp.writeFile(abs, input.bytes);
      restoreSessionUploadBytes(prior.id, path.relative(workspaceRoot(), abs));
      const restored = getSessionUpload(input.sessionId, prior.id);
      if (restored) {
        logger.info('session-uploads: restored evicted upload from re-upload', {
          id: prior.id, sessionId: input.sessionId, name: input.name,
          inheritedWork: Object.keys(inheritableProcessed(prior) ?? {}),
        });
        return rowToRecord(restored);
      }
      return null;
    }

    const id  = randomUUID();
    const abs = path.join(dir, `${id}__${safeFilename(input.name)}`);
    await fsp.writeFile(abs, input.bytes);
    const rel = path.relative(workspaceRoot(), abs);

    // Cross-session warm start: these exact bytes may already have been described,
    // transcribed or parsed in another session. Inherit that rather than paying
    // for it twice. Bytes still get their own copy — only the derived work is
    // shared, so this session's file lifecycle stays independent.
    let inherited: Record<string, unknown> | null = null;
    if (config.uploads.crossSessionLookup) {
      const elsewhere = getSessionUploadByHashAnySession(hash, input.sessionId);
      if (elsewhere) {
        inherited = inheritableProcessed(elsewhere);
        if (inherited) {
          logger.info('session-uploads: inherited derived work for known content', {
            sessionId: input.sessionId, fromSession: elsewhere.session_id,
            keys: Object.keys(inherited), name: input.name,
          });
        }
      }
    }

    insertSessionUpload({
      id, sessionId: input.sessionId, agentId: input.agentId ?? null, source: input.source,
      name: input.name, mime: input.mime ?? null, size, kind,
      relPath: rel, contentHash: hash,
      processed: inherited ? JSON.stringify(inherited) : null, createdAt: Date.now(),
    });
    ensureAlias({ kind: 'file', sessionId: input.sessionId, uploadId: id, label: input.name });
    const row = getSessionUpload(input.sessionId, id);
    return row ? rowToRecord(row) : null;
  } catch (err) {
    logger.warn('session-uploads: persistUpload failed', { name: input.name, error: (err as Error).message });
    return null;
  }
}

export function listUploads(sessionId: string): UploadRecord[] {
  return getSessionUploads(sessionId).map(rowToRecord);
}

/**
 * Resolve one upload for a session. Falls back to a cross-session lookup when the
 * id is not in this session — that is what lets an agent reuse a reference image
 * it was handed from another channel instead of reporting the file missing.
 *
 * The fallback only succeeds when the bytes are still on disk: handing back a
 * known-dead path is strictly worse than a clean miss, because a dead path is
 * what makes an agent start copying files around looking for it. Every crossing
 * is logged, and UPLOADS_CROSS_SESSION_LOOKUP=false restores strict isolation.
 */
export function getUpload(sessionId: string, id: string): UploadRecord | null {
  const row = getSessionUpload(sessionId, id);
  if (row) return rowToRecord(row);

  // Same-session recovery for a GARBLED id: small/local models frequently
  // mistype a 36-char uuid when retyping it from context several tokens later
  // (dropped segment, wrong digit, non-hex char). Gated on the requested id
  // being structurally malformed — see id-recovery.ts. A well-formed uuid that
  // isn't here is a genuine miss and falls through to the cross-session path
  // below, which applies its own ownership policy and logging; guessing here
  // would pre-empt that with a document the caller never asked for.
  const sameSession = getSessionUploads(sessionId);
  if (sameSession.length > 0 && !isWellFormedId(id)) {
    if (sameSession.length === 1) {
      logger.info('self-heal: malformed id, served sole session upload', { requestedId: id, sessionId });
      return rowToRecord(sameSession[0]);
    }
    const match = recoverGarbledId(id, sameSession.map(r => r.id));
    if (match) {
      logger.info('self-heal: malformed id, recovered session upload', {
        requestedId: id, matchedId: match.id, distance: match.distance,
        similarity: Number(match.similarity.toFixed(2)), sessionId,
      });
      const matched = sameSession.find(r => r.id === match.id);
      if (matched) return rowToRecord(matched);
    }
  }

  if (!config.uploads.crossSessionLookup) return null;

  const foreign = getSessionUploadAnySession(id);
  if (!foreign || !foreign.rel_path) return null;
  const abs = path.join(workspaceRoot(), foreign.rel_path);
  try { if (!fs.statSync(abs).isFile()) return null; } catch { return null; }

  logger.info('session-uploads: cross-session upload resolve', {
    id, requestedBy: sessionId, ownedBy: foreign.session_id, name: foreign.name,
  });
  return rowToRecord(foreign);
}

/** Merge derived results (transcript, vision_desc, attachment_id, parsed) into the row. */
export function recordProcessing(sessionId: string, id: string, patch: Record<string, unknown>): void {
  const row = getSessionUpload(sessionId, id);
  if (!row) return;
  const cur = row.processed ? JSON.parse(row.processed) : {};
  updateSessionUploadProcessed(id, JSON.stringify({ ...cur, ...patch }));
}

export function cleanupSessionUploads(sessionId: string): number {
  return deleteSessionUploadsBySession(sessionId);
}

/** A compact per-turn system-context block listing this session's uploads and
 *  how to open each. Complements attachment-registry's document block. */
export function buildUploadsContextBlock(sessionId: string): string {
  const ups = listUploads(sessionId);
  if (ups.length === 0) return '';
  const lines = ups.map(u => {
    const kb = Math.round(u.size / 1024);
    const p = u.processed as { skipped?: string; transcript?: string; vision_desc?: string; parsed?: boolean };
    let tag = '';
    if (u.evicted)          tag = '  ⚠ bytes expired — record + description kept; re-send the file to restore it';
    else if (p.skipped)     tag = `  ⚠ ${p.skipped}`;
    else if (p.transcript)  tag = '  ✓ transcribed';
    else if (p.vision_desc) tag = '  ✓ described';
    else if (p.parsed)      tag = '  ✓ parsed';
    // Lead with the short handle; keep the UUID visible but marked not-needed
    // so there is no reason to attempt a 36-char copy. See system/id-alias.ts.
    const head = u.alias
      ? `  - ${u.alias}  name: "${u.name}"`
      : `  - upload_id: ${u.id}  name: "${u.name}"`;
    const tail = u.alias ? `  (full id, not needed: ${u.id})` : '';
    return `${head}  kind: ${u.kind}  size: ${u.size} bytes (${kb} KB)${tag}${tail}`;
  });
  return `

---
The user has ${ups.length} uploaded file${ups.length === 1 ? '' : 's'} available in this session:

${lines.join('\n')}

## How to use uploads
- get_upload({ id }) → returns an on-disk path; read it with fs_read or bash_run.
- analyze_image({ id, question? }) → describe an uploaded picture.
- For documents marked "✓ parsed", use get_attachment_parsed for the extracted markdown.
- Image tools (venice_image_edit, abacus_image, voidai_image, kie_image, fal_image, …)
  take the file as input_image. Pass EXACTLY the identifier printed for that file
  above — the short @-handle when one is shown, otherwise the upload_id. Never
  retype or reconstruct a 36-char id from memory; copy the shown token verbatim.
  Do NOT copy the file to /tmp or anywhere else first; staging is automatic.
- Do NOT claim a file is unavailable — open it with the tools above.`;
}

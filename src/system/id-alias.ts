/**
 * Short per-session handles for opaque ids — so an agent never retypes a UUID.
 *
 * THE PROBLEM THIS SOLVES
 * A/B measured on qwen-abliterated (16 trials: short vs ~13.8k-token context,
 * temp 0.7 vs temp 0 greedy): 0/16 exact reproductions of a 36-char UUID. The
 * failure is NOT sampling noise (temp 0 fails identically) and NOT context
 * pressure (short context fails identically) — it is a structural property of
 * how hex segments tokenize. The model reconstructs a fuzzy representation
 * instead of copying a pointer, and the error floor does not move.
 *
 * WHY THE EXISTING SELF-HEAL DOES NOT COVER IT
 * `id-recovery.ts` only runs when the requested id is structurally MALFORMED.
 * The dominant observed error — a 1-3 char substitution inside a hex segment —
 * produces a still-well-formed UUID, so recovery is skipped. That gate is
 * CORRECT (silently correcting a well-formed id risks serving another
 * document); the fix therefore belongs upstream, not in a looser threshold.
 *
 * THE SAFETY CONTRACT — read before changing anything here
 *
 *  1. ADDITIVE ONLY. Resolution rewrites an argument only when the value is an
 *     exact alias match AND it resolves in-session. Anything else passes
 *     through BYTE-IDENTICAL. The failure mode is "unchanged", never
 *     "corrupted" — an unresolved `@f1` reaches the tool and produces a normal
 *     not-found, which already lists the real ids.
 *
 *  2. NEVER SCAN CONTENT. We rewrite named ID ARGUMENTS only. We do not scan
 *     tool output, message bodies, or free-text args for UUID-shaped strings
 *     and swap them. A UUID inside a document, a git SHA, or a bash command is
 *     data, and rewriting data is unrecoverable corruption.
 *
 *  3. SESSION-SCOPED. `@f1` in session A must never resolve to session B's
 *     file. Every lookup is keyed by session_id. This layer resolves an id; it
 *     does NOT authorize — `authorizeAttachmentAccess` still runs downstream on
 *     whatever record the caller ends up with.
 *
 *  4. ALLOCATION NEVER RECYCLES. `seq` is a monotonic counter per session, read
 *     as MAX(seq)+1 and not COUNT(*)+1. A deleted row must not free its handle:
 *     the model may still be holding `@f2` from an earlier turn, and re-issuing
 *     it to a different file turns a dead handle into a wrong-document answer.
 */

import { getDb } from '../db';
import { logger } from '../utils/logger';

/** Handle grammar: `@f` + digits. Deliberately NOT bare `f1`/`F1` — an
 *  unprefixed token collides with real content (spreadsheet cells, register
 *  names, bash words), and this layer must never fire on a coincidence. The
 *  `@` makes a match unambiguous and cannot appear in a UUID. */
export const ALIAS_RE = /^@f\d{1,4}$/i;

/** True when `v` is shaped like a handle this module issues. Shape only — says
 *  nothing about whether it resolves in any particular session. */
export function isAlias(v: unknown): v is string {
  return typeof v === 'string' && ALIAS_RE.test(v.trim());
}

export interface AliasRow {
  session_id:    string;
  alias:         string;
  seq:           number;
  attachment_id: string | null;
  upload_id:     string | null;
  label:         string;
  created_at:    number;
}

/** Which concrete id a caller wants back from a handle. A file commonly has
 *  BOTH, and handing over the wrong one is the failure this layer also exists
 *  to remove. */
export type IdKind = 'attachment' | 'upload';

function norm(alias: string): string {
  return alias.trim().toLowerCase();
}

/**
 * Idempotently get-or-create the handle for one file.
 *
 * Idempotency is by CONCRETE ID, not by label: re-registering the same bytes
 * must return the existing handle rather than mint `@f2` for a file the model
 * already knows as `@f1`. When a file arrives first as an upload and is later
 * registered as an attachment (the normal web-upload path does exactly this),
 * the second call BACKFILLS the missing id onto the same row instead of
 * allocating a second handle for one file.
 */
export function ensureAlias(input: {
  sessionId:     string;
  attachmentId?: string | null;
  uploadId?:     string | null;
  label:         string;
}): string | null {
  const { sessionId, label } = input;
  const attachmentId = input.attachmentId ?? null;
  const uploadId     = input.uploadId ?? null;
  if (!sessionId || (!attachmentId && !uploadId)) return null;

  try {
    const db = getDb();

    const existing = db.prepare(`
      SELECT * FROM id_aliases
       WHERE session_id = ?
         AND ( (? IS NOT NULL AND attachment_id = ?)
            OR (? IS NOT NULL AND upload_id     = ?) )
       LIMIT 1
    `).get(sessionId, attachmentId, attachmentId, uploadId, uploadId) as AliasRow | undefined;

    if (existing) {
      // Backfill the id this call knows and the stored row does not. Guarded so
      // a second file can never overwrite an id already bound to this handle.
      if (attachmentId && !existing.attachment_id) {
        db.prepare('UPDATE id_aliases SET attachment_id = ? WHERE session_id = ? AND alias = ? AND attachment_id IS NULL')
          .run(attachmentId, sessionId, existing.alias);
      }
      if (uploadId && !existing.upload_id) {
        db.prepare('UPDATE id_aliases SET upload_id = ? WHERE session_id = ? AND alias = ? AND upload_id IS NULL')
          .run(uploadId, sessionId, existing.alias);
      }
      return existing.alias;
    }

    // Allocate from the monotonic counter. NOT MAX(seq)+1 and NOT COUNT(*)+1 —
    // both recycle (MAX when the highest row is deleted, COUNT on any delete),
    // and a recycled handle silently repoints an id the model is still holding
    // at a different file. See contract rule 4. One transaction so two
    // concurrent registrations in a session cannot be handed the same number.
    const alloc = db.transaction((): string => {
      const cur = db.prepare('SELECT next_seq FROM id_alias_seq WHERE session_id = ?')
        .get(sessionId) as { next_seq: number } | undefined;
      // Seed from the live rows so a session that predates this counter (or a
      // partially-migrated one) cannot restart numbering at 1 over the top of
      // handles that already exist.
      const floor = cur?.next_seq ?? (() => {
        const m = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM id_aliases WHERE session_id = ?')
          .get(sessionId) as { m: number };
        return m.m + 1;
      })();
      const seq = floor;
      db.prepare('INSERT INTO id_alias_seq (session_id, next_seq) VALUES (?, ?) ' +
                 'ON CONFLICT(session_id) DO UPDATE SET next_seq = ?')
        .run(sessionId, seq + 1, seq + 1);
      const alias = `@f${seq}`;
      db.prepare(`
        INSERT INTO id_aliases (session_id, alias, seq, attachment_id, upload_id, label, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(sessionId, alias, seq, attachmentId, uploadId, label, Date.now());
      return alias;
    });
    return alloc();
  } catch (err) {
    // Never block an upload because the handle layer failed. Callers fall back
    // to the raw UUID, which is exactly today's behaviour.
    logger.warn('id-alias: ensureAlias failed', { sessionId, error: (err as Error).message });
    return null;
  }
}

/** Resolve a handle to a concrete id, or null. `want` picks which id to return
 *  when the row carries both; a row that lacks the requested kind falls back to
 *  the other rather than failing, because an id of the wrong kind still lands
 *  the caller on the right FILE and the downstream tool reports kind mismatch
 *  far more usefully than a bare not-found. */
export function resolveAlias(sessionId: string, value: string, want: IdKind = 'attachment'): string | null {
  if (!sessionId || !isAlias(value)) return null;
  try {
    const row = getDb().prepare('SELECT * FROM id_aliases WHERE session_id = ? AND alias = ?')
      .get(sessionId, norm(value)) as AliasRow | undefined;
    if (!row) return null;
    const primary = want === 'upload' ? row.upload_id : row.attachment_id;
    const other   = want === 'upload' ? row.attachment_id : row.upload_id;
    return primary ?? other ?? null;
  } catch (err) {
    logger.warn('id-alias: resolveAlias failed', { sessionId, error: (err as Error).message });
    return null;
  }
}

/** Every handle issued in a session, oldest first. Drives the context block and
 *  the not-found error text. */
export function listAliases(sessionId: string): AliasRow[] {
  if (!sessionId) return [];
  try {
    return getDb().prepare('SELECT * FROM id_aliases WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as AliasRow[];
  } catch {
    return [];
  }
}

/** Reverse lookup: the handle already issued for a concrete id, or null. Used
 *  when rendering a list whose rows were aliased by an earlier turn. */
export function aliasForId(sessionId: string, id: string, kind: IdKind): string | null {
  if (!sessionId || !id) return null;
  try {
    const col = kind === 'upload' ? 'upload_id' : 'attachment_id';
    const row = getDb().prepare(`SELECT alias FROM id_aliases WHERE session_id = ? AND ${col} = ? LIMIT 1`)
      .get(sessionId, id) as { alias: string } | undefined;
    return row?.alias ?? null;
  } catch {
    return null;
  }
}

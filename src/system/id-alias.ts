/**
 * Short handles for opaque ids — so an agent never retypes a UUID.
 *
 * THE PROBLEM THIS SOLVES
 * A/B measured on qwen-abliterated (16 trials: short vs ~13.8k-token context,
 * temp 0.7 vs temp 0 greedy): 0/16 exact reproductions of a 36-char UUID. The
 * failure is NOT sampling noise (temp 0 fails identically) and NOT context
 * pressure (short context fails identically) — it is a structural property of
 * how hex segments tokenize. The model reconstructs a fuzzy representation
 * instead of copying a pointer, and the error floor does not move.
 *
 * Three failure modes are observed in production, not one:
 *   substitution   1-3 chars swapped inside a hex segment (STILL well-formed)
 *   truncation     agent typed `21095a7d` — an 8-char prefix
 *   dash-dropping  two segments merged in a logged path
 *
 * WHY THE EXISTING SELF-HEAL DOES NOT COVER IT
 * `id-recovery.ts` only runs when the requested id is structurally MALFORMED.
 * The dominant error — substitution — produces a still-well-formed UUID, so
 * recovery is skipped. That gate is CORRECT (silently correcting a well-formed
 * id risks serving another document); the fix belongs upstream.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THE SAFETY CONTRACT — read before changing anything here
 *
 *  1. ADDITIVE ONLY. Resolution rewrites an argument only when the value is a
 *     VALID handle for an ACCEPTED kind that RESOLVES in scope. Anything else
 *     passes through BYTE-IDENTICAL. The failure mode is "unchanged", never
 *     "corrupted" — an unresolved handle reaches the tool and produces a normal
 *     not-found, which already lists the real ids.
 *
 *  2. NEVER SCAN CONTENT. We rewrite named ID ARGUMENTS only (see
 *     tools/id-alias-args.ts). We never scan tool output, message bodies, or
 *     free-text args for handle-shaped strings and swap them. A handle-shaped
 *     token inside a document or a bash command is DATA, and rewriting data is
 *     unrecoverable corruption.
 *
 *  3. CHECKSUM IS MANDATORY ON EVERY NEW HANDLE, BECAUSE DENSITY INVERTS THE
 *     TYPO FAILURE MODE. A garbled UUID has ~0 chance of naming another real
 *     row, so a typo is a safe not-found. A garbled SHORT handle is the
 *     opposite: measured 1,508 tasks and 10 library documents, so the seq space
 *     is CONTIGUOUSLY OCCUPIED and `@t847` -> `@t857` hits a different REAL
 *     object — the operation succeeds on the wrong target. The 2-letter
 *     position-weighted checksum restores the safe-miss property: a slipped
 *     digit fails validation, so nothing resolves and the tool reports
 *     not-found. Removing it does not merely degrade this layer, it INVERTS it.
 *
 *  4. SCOPE IS PER-KIND, AND IT MIRRORS THE OBJECT'S REAL REACHABILITY. A
 *     handle must never reach further than the thing it names:
 *       file     -> SESSION. `authorizeAttachmentAccess` fails closed on a
 *                   session mismatch, so the object is genuinely private.
 *       document -> GLOBAL. `listLibraryDocuments` has no session filter and
 *                   its own comment says "no row ACL"; all 10 live rows are
 *                   owned by the sentinel 'dashboard-library', not a session.
 *       notebook -> GLOBAL. `listNotebooks` has no session filter either.
 *     Global scope therefore grants NO new reachability — it is a shorter
 *     spelling of a name that was never private. It is also required for
 *     delegation: `message_agent` mints a FRESH session for the recipient, so a
 *     session-keyed handle is dead on arrival in the one flow that most needs
 *     it. Authorization is unchanged and still runs downstream — this layer
 *     resolves an id, it does not grant access.
 *
 *  5. ALLOCATION NEVER RECYCLES. `seq` comes from a monotonic counter, NOT from
 *     MAX(seq)+1 and NOT from COUNT(*)+1 — both recycle (MAX when the highest
 *     row is deleted, COUNT on any delete), and a recycled handle silently
 *     repoints a token the model is still holding at a DIFFERENT object.
 *
 *  6. LEGACY TOKENS STAY RESOLVABLE. Phase 1 (34f58623) is LIVE: 18 rows across
 *     8 sessions, the newest minted minutes before this change. Those tokens
 *     are checksum-less (`@f1`) and a model may be holding one right now, so
 *     they are grandfathered and resolve by exact match. The two grammars are
 *     deliberately DISJOINT — legacy ends in a digit, current ends in two
 *     letters — because an overlapping grammar would make `@f12` ambiguous
 *     between "file 12" and "file 1, checksum 2", which is precisely the
 *     wrong-target resolution this module exists to prevent. Legacy tokens get
 *     no checksum protection, which is exactly today's behaviour (no
 *     regression), and they age out with their sessions.
 */

import { getDb } from '../db';
import { logger } from '../utils/logger';

/** Object classes that can carry a handle. */
export type AliasKind = 'file' | 'document' | 'notebook';

/** For `kind: 'file'` only — which of the two registrations the caller needs
 *  back. The same bytes are routinely registered twice (`session_uploads.id`
 *  AND `chat_attachments.id`), and handing over the wrong one is its own
 *  recurring failure, so ONE handle carries both. */
export type FileFacet = 'attachment' | 'upload';

/** Sentinel scope for globally-addressed kinds. `@`-prefixed so it can never
 *  collide with a real session id, and deliberately NOT a reuse of the
 *  attachment registry's DURABLE_SESSIONS carve-out: doc-notebooks.ts:231
 *  measured that 2 of 3 live notebooks are owned by 'dashboard-notebooks', so
 *  that carve-out applied to a destructive op is the WORST case, not the safe
 *  one. It is a read affordance; this is a namespace. */
export const GLOBAL_SCOPE = '@global';

export interface KindSpec {
  /** Single letter in the token. Must be unique and must not be a digit. */
  letter: string;
  /** Which namespace handles of this kind live in. See contract rule 4. */
  scope: 'session' | 'global';
  /** Human label used in context blocks and error text. */
  noun: string;
}

export const KIND_SPECS: Record<AliasKind, KindSpec> = {
  file:     { letter: 'f', scope: 'session', noun: 'file' },
  document: { letter: 'd', scope: 'global',  noun: 'library document' },
  notebook: { letter: 'b', scope: 'global',  noun: 'notebook' },
};

const BY_LETTER: Record<string, AliasKind> = Object.fromEntries(
  (Object.entries(KIND_SPECS) as Array<[AliasKind, KindSpec]>).map(([k, s]) => [s.letter, k]),
) as Record<string, AliasKind>;

/** Checksum alphabet: letters only, so the checksum can never be mistaken for
 *  part of the sequence number. That disjointness is what lets the legacy
 *  grammar coexist unambiguously (contract rule 6). */
const CK_ALPHA = 'abcdefghijklmnopqrstuvwxyz';
const CK_SPACE = CK_ALPHA.length * CK_ALPHA.length; // 676

/**
 * Two-letter checksum over (kind letter, seq).
 *
 * POSITION-WEIGHTED ON PURPOSE. A flat sum or an order-insensitive hash maps
 * `847` and `874` to the SAME value, and digit transposition is one of the
 * three measured failure modes — so an unweighted checksum would be blind to
 * it. This is a polynomial hash (order-sensitive by construction) with an
 * additional index weight.
 *
 * Deliberately NOT salted with the scope. The checksum's job is typo
 * detection, not authorization — scope isolation is enforced by the lookup's
 * `WHERE scope = ?`. Salting with scope would also mean flipping a kind from
 * session to global silently changes every already-issued token.
 */
export function handleChecksum(kindLetter: string, seq: number): string {
  const body = `${kindLetter}${seq}`;
  let acc = 7;
  for (let i = 0; i < body.length; i++) {
    acc = (acc * 33 + body.charCodeAt(i) * (i + 3)) % CK_SPACE;
  }
  return CK_ALPHA[Math.floor(acc / CK_ALPHA.length)] + CK_ALPHA[acc % CK_ALPHA.length];
}

/** Build the canonical token for a (kind, seq). */
export function formatHandle(kind: AliasKind, seq: number): string {
  const { letter } = KIND_SPECS[kind];
  return `@${letter}${seq}${handleChecksum(letter, seq)}`;
}

/**
 * Current grammar: `@` + kind letter + digits + 2 checksum letters.
 *
 * LEADING ZEROS ARE REJECTED, and that is a safety property rather than tidiness.
 * `\d{1,4}` accepted them, and `Number('008') === 8` normalises them away — so a
 * single-digit typo that happens to produce a leading zero changed the DECODED
 * seq without changing the digit COUNT the checksum was computed over. Measured:
 * 49 pairs across the three kinds where `ck(k, 108) === ck(k, 8)`, so `@f008of`
 * (a 1→0 slip on `@f108of`) VALIDATED as seq 8.
 *
 * Found by A.S.A.G.I at the phase-2a re-review. My "exhaustive, zero collisions"
 * sweep was structurally blind to the class: it compared whole formatted tokens,
 * and `@f8of` vs `@f008of` differ in LENGTH, so they can never be equal however
 * the checksum lands. The test excluded the class outright with the comment "not
 * a legal seq rendering" — which was false, since `\d{1,4}` made it legal.
 *
 * Today the DB lookup is an exact string match on the typed token, so such a
 * token missed rather than resolving to the wrong object — I verified that
 * (`resolveAlias('@f008of')` returned null, NOT the seq-8 id, so A.S.A.G.I's
 * stated consequence did not reproduce). But that made the whole wrong-target
 * defence rest on an undocumented property of one SQL statement: anyone
 * "normalising" the lookup to `WHERE kind = ? AND seq = ?` would turn all 49
 * pairs into instant wrong-target resolutions. Closing it in the grammar removes
 * the landmine instead of relying on the lookup to keep catching it.
 *
 * `[1-9]\d{0,3}` cannot reject a token that was ever ISSUED: `formatHandle`
 * renders with `String(seq)`, which never emits a leading zero. Verified against
 * production — all 18 live rows, zero matching `@[a-z]0*`.
 */
const HANDLE_RE = /^@([a-z])([1-9]\d{0,3})([a-z]{2})$/;
/** Grandfathered Phase-1 grammar: `@f` + digits, no checksum. Ends in a DIGIT,
 *  so it cannot collide with the current grammar (which ends in two letters).
 *  Same leading-zero rejection: a legacy token has no checksum at all, so a
 *  normalising typo there would be caught by NOTHING but the exact-token lookup. */
const LEGACY_RE = /^@([a-z])([1-9]\d{0,3})$/;

export interface ParsedHandle {
  kind:   AliasKind;
  seq:    number;
  /** true when the token came from the checksum-less Phase-1 grammar. */
  legacy: boolean;
  /** Canonical lowercase token, as stored in `id_aliases.alias`. */
  token:  string;
}

/**
 * Parse and VALIDATE a handle. Returns null unless the token is well-formed,
 * names a known kind, and — for the current grammar — carries the correct
 * checksum.
 *
 * WHERE THE TYPO PROTECTION ACTUALLY COMES FROM. Not from this branch. The
 * checksum defends by being PART OF THE STORED TOKEN, which is the lookup key:
 * a slipped digit in `@t847qd` yields `@t857qd`, and seq 857's real row is
 * `@t857<its own checksum>`, so the exact-match lookup MISSES. Mutation-tested
 * — deleting this validation leaves every safety test green, whereas degrading
 * the checksum to a constant reds five, because then the neighbour token
 * becomes a legitimate key.
 *
 * So this branch is a fast-path (reject before touching the DB) and the hook
 * for a "did you mean" error message. The load-bearing invariant is that the
 * checksum stays in the TOKEN — never drop it from `formatHandle` on the
 * grounds that "validation covers it", because it is the other way round.
 */
export function parseHandle(value: unknown): ParsedHandle | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();

  const m = HANDLE_RE.exec(v);
  if (m) {
    const kind = BY_LETTER[m[1]];
    if (!kind) return null;
    const seq = Number(m[2]);
    if (!Number.isInteger(seq) || seq < 1) return null;
    if (handleChecksum(m[1], seq) !== m[3]) return null;   // typo -> safe miss
    return { kind, seq, legacy: false, token: v };
  }

  const lm = LEGACY_RE.exec(v);
  if (lm) {
    const kind = BY_LETTER[lm[1]];
    // Only `file` was ever issued without a checksum. Accepting a legacy-shaped
    // token for a kind introduced AFTER the checksum became mandatory would
    // hand that kind an unchecksummed grammar it never had.
    if (kind !== 'file') return null;
    const seq = Number(lm[2]);
    if (!Number.isInteger(seq) || seq < 1) return null;
    return { kind, seq, legacy: true, token: v };
  }

  return null;
}

/** True when `v` is a VALID handle (grammar + checksum + known kind). Says
 *  nothing about whether it resolves in any particular scope. */
export function isAlias(v: unknown): v is string {
  return parseHandle(v) !== null;
}

export interface AliasRow {
  scope:         string;
  alias:         string;
  kind:          AliasKind;
  seq:           number;
  /** Concrete id for non-file kinds. */
  target_id:     string | null;
  /** File kind only — see FileFacet. */
  attachment_id: string | null;
  upload_id:     string | null;
  label:         string;
  created_at:    number;
}

/** The namespace a kind's handles live in, or null when it is unavailable
 *  (a session-scoped kind with no session). */
export function scopeFor(kind: AliasKind, sessionId: string | null | undefined): string | null {
  return KIND_SPECS[kind].scope === 'global' ? GLOBAL_SCOPE : (sessionId || null);
}

export interface EnsureAliasInput {
  kind:          AliasKind;
  /** Concrete id for non-file kinds. */
  targetId?:     string | null;
  /** File kind only. */
  attachmentId?: string | null;
  uploadId?:     string | null;
  label:         string;
  /** Required for session-scoped kinds; ignored for global ones. */
  sessionId?:    string | null;
}

/**
 * Idempotently get-or-create the handle for one object.
 *
 * IDEMPOTENCY IS BY CONCRETE ID, NOT BY LABEL. Re-listing the same document
 * must return the existing handle rather than mint a second one for an object
 * the model already knows as `@d3kq`. Every mint point is a LIST or a CREATE,
 * so this runs on every render — without id-keyed idempotency a 10-document
 * library would mint 10 fresh handles per listing and the numbers would march
 * upward forever.
 *
 * For files the same bytes arrive twice (upload first, attachment later); the
 * second call BACKFILLS the missing id onto the SAME row instead of allocating
 * a second handle for one file.
 */
export function ensureAlias(input: EnsureAliasInput): string | null {
  const { kind, label } = input;
  const spec = KIND_SPECS[kind];
  if (!spec) return null;

  const targetId     = input.targetId ?? null;
  const attachmentId = input.attachmentId ?? null;
  const uploadId     = input.uploadId ?? null;
  const scope        = scopeFor(kind, input.sessionId);
  if (!scope) return null;
  if (kind === 'file' ? (!attachmentId && !uploadId) : !targetId) return null;

  try {
    const db = getDb();

    // Idempotency lookup, keyed on the concrete id(s) for this kind.
    const existing = kind === 'file'
      ? db.prepare(`
          SELECT * FROM id_aliases
           WHERE scope = ? AND kind = 'file'
             AND ( (? IS NOT NULL AND attachment_id = ?)
                OR (? IS NOT NULL AND upload_id     = ?) )
           LIMIT 1
        `).get(scope, attachmentId, attachmentId, uploadId, uploadId) as AliasRow | undefined
      : db.prepare('SELECT * FROM id_aliases WHERE scope = ? AND kind = ? AND target_id = ? LIMIT 1')
          .get(scope, kind, targetId) as AliasRow | undefined;

    if (existing) {
      if (kind === 'file') {
        // Backfill only the id this call knows and the row lacks. Guarded in the
        // WHERE so a second file can never overwrite an id already bound here.
        if (attachmentId && !existing.attachment_id) {
          db.prepare('UPDATE id_aliases SET attachment_id = ? WHERE scope = ? AND alias = ? AND attachment_id IS NULL')
            .run(attachmentId, scope, existing.alias);
        }
        if (uploadId && !existing.upload_id) {
          db.prepare('UPDATE id_aliases SET upload_id = ? WHERE scope = ? AND alias = ? AND upload_id IS NULL')
            .run(uploadId, scope, existing.alias);
        }
      }
      return existing.alias;
    }

    // Allocate from the monotonic per-(scope, kind) counter. See contract rule 5.
    // One transaction so two concurrent mints cannot be handed the same number.
    const alloc = db.transaction((): string => {
      const cur = db.prepare('SELECT next_seq FROM id_alias_seq WHERE scope = ? AND kind = ?')
        .get(scope, kind) as { next_seq: number } | undefined;
      // Seed from live rows so a scope that predates this counter cannot restart
      // numbering at 1 on top of handles that already exist.
      const seq = cur?.next_seq ?? (() => {
        const m = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM id_aliases WHERE scope = ? AND kind = ?')
          .get(scope, kind) as { m: number };
        return m.m + 1;
      })();
      db.prepare('INSERT INTO id_alias_seq (scope, kind, next_seq) VALUES (?, ?, ?) ' +
                 'ON CONFLICT(scope, kind) DO UPDATE SET next_seq = ?')
        .run(scope, kind, seq + 1, seq + 1);
      const alias = formatHandle(kind, seq);
      db.prepare(`
        INSERT INTO id_aliases (scope, alias, kind, seq, target_id, attachment_id, upload_id, label, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(scope, alias, kind, seq, targetId, attachmentId, uploadId, label, Date.now());
      return alias;
    });
    return alloc();
  } catch (err) {
    // Never block the underlying operation because the handle layer failed.
    // Callers fall back to the raw UUID, which is exactly today's behaviour.
    logger.warn('id-alias: ensureAlias failed', { kind, error: (err as Error).message });
    return null;
  }
}

export interface ResolveOptions {
  sessionId?: string | null;
  /** File kind only — which registration the calling tool expects back. */
  facet?:     FileFacet;
}

/**
 * Resolve a handle to a concrete id, or null.
 *
 * `accept` is the set of kinds the CALLING PARAMETER will take. A valid handle
 * of a kind outside that set returns null rather than substituting — so a file
 * handle in a notebook slot refuses instead of quietly injecting the wrong id.
 * That type check is strictly safer than Phase 1, where a handle in a declared
 * param resolved unconditionally.
 */
export function resolveAlias(
  value: string,
  accept: readonly AliasKind[],
  opts: ResolveOptions = {},
): string | null {
  const parsed = parseHandle(value);
  if (!parsed) return null;                        // bad grammar / bad checksum
  if (!accept.includes(parsed.kind)) return null;  // wrong kind for this param

  const scope = scopeFor(parsed.kind, opts.sessionId);
  if (!scope) return null;

  try {
    // THE LOOKUP KEY IS THE WHOLE TYPED TOKEN, CHECKSUM INCLUDED — do not
    // "normalise" this to `WHERE kind = ? AND seq = ?`.
    //
    // That rewrite looks equivalent and is not. It would discard the checksum at
    // exactly the point it does its work: a typo'd token that still parses would
    // then resolve on its DECODED seq and land on a real, different object. The
    // leading-zero class (see HANDLE_RE) was precisely that shape — 49 pairs
    // where ck(k,108) === ck(k,8) — and the only reason none of them resolved to
    // the wrong row was this statement comparing `@f008of` against the stored
    // `@f8of` and missing. The grammar now rejects that class outright, so there
    // are two independent defences; keep both.
    const row = getDb().prepare('SELECT * FROM id_aliases WHERE scope = ? AND alias = ?')
      .get(scope, parsed.token) as AliasRow | undefined;
    if (!row) return null;

    if (row.kind !== 'file') return row.target_id ?? null;

    // A row lacking the requested facet falls back to the other: an id of the
    // wrong facet still lands the caller on the RIGHT FILE, and the downstream
    // tool reports a facet mismatch far more usefully than a bare not-found.
    const primary = opts.facet === 'upload' ? row.upload_id : row.attachment_id;
    const other   = opts.facet === 'upload' ? row.attachment_id : row.upload_id;
    return primary ?? other ?? null;
  } catch (err) {
    logger.warn('id-alias: resolveAlias failed', { error: (err as Error).message });
    return null;
  }
}

/** Every handle issued for one kind in its scope, oldest first. Drives context
 *  blocks and not-found error text. */
export function listAliases(kind: AliasKind, sessionId?: string | null): AliasRow[] {
  const scope = scopeFor(kind, sessionId);
  if (!scope) return [];
  try {
    return getDb().prepare('SELECT * FROM id_aliases WHERE scope = ? AND kind = ? ORDER BY seq ASC')
      .all(scope, kind) as AliasRow[];
  } catch {
    return [];
  }
}

/** Reverse lookup: the handle already issued for a concrete id, or null. Used
 *  when rendering a list whose rows were aliased by an earlier turn. */
export function aliasForTarget(
  kind: AliasKind,
  id: string,
  opts: { sessionId?: string | null; facet?: FileFacet } = {},
): string | null {
  if (!id) return null;
  const scope = scopeFor(kind, opts.sessionId);
  if (!scope) return null;
  try {
    const db = getDb();
    if (kind !== 'file') {
      const row = db.prepare('SELECT alias FROM id_aliases WHERE scope = ? AND kind = ? AND target_id = ? LIMIT 1')
        .get(scope, kind, id) as { alias: string } | undefined;
      return row?.alias ?? null;
    }
    const col = opts.facet === 'upload' ? 'upload_id' : 'attachment_id';
    const row = db.prepare(`SELECT alias FROM id_aliases WHERE scope = ? AND kind = 'file' AND ${col} = ? LIMIT 1`)
      .get(scope, id) as { alias: string } | undefined;
    return row?.alias ?? null;
  } catch {
    return null;
  }
}

/** Back-compat shim for Phase 1 callers that used the file-only signature. */
export function aliasForId(sessionId: string, id: string, facet: FileFacet): string | null {
  return aliasForTarget('file', id, { sessionId, facet });
}

/**
 * Outbound half: attach a `handle` field to a row the model is about to read,
 * minting on first sight.
 *
 * Called from LIST and CREATE handlers — i.e. everywhere an id is rendered into
 * the model's context. That is the Phase 1 pattern (mint at the point the id
 * becomes visible, never by scanning output) and it is why `ensureAlias` must be
 * idempotent by concrete id: these run on EVERY listing, so a label-keyed or
 * unkeyed mint would allocate a fresh handle per render and the numbers would
 * march upward forever.
 *
 * `handle: null` on failure is deliberate and non-fatal — the row still carries
 * its real `id`, so the caller degrades to exactly today's behaviour.
 */
export function withHandle<T extends { id: string }>(
  kind: AliasKind,
  row: T,
  label: string,
  sessionId?: string | null,
): T & { handle: string | null } {
  const handle = ensureAlias({ kind, targetId: row.id, label, sessionId });
  return { ...row, handle };
}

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
  // Hashed over the ZERO-PADDED rendering, not the bare number. See SEQ_DIGITS:
  // a variable-length body let a digit DELETION produce another seq's exact
  // token, and the hash cannot distinguish lengths it never sees.
  const body = `${kindLetter}${padSeq(seq)}`;
  let acc = 7;
  for (let i = 0; i < body.length; i++) {
    acc = (acc * 33 + body.charCodeAt(i) * (i + 3)) % CK_SPACE;
  }
  return CK_ALPHA[Math.floor(acc / CK_ALPHA.length)] + CK_ALPHA[acc % CK_ALPHA.length];
}

/**
 * The seq field is FIXED WIDTH, and that is the only thing that makes a short
 * handle safe against a length-changing typo.
 *
 * A variable-width seq cannot be defended by ANY 2-letter checksum. Measured on
 * the previous format: `@f126al` (seq 126) and `@f12al` (seq 12) are both real,
 * independently minted tokens that share the checksum `al` — so dropping the
 * middle digit of one produces the OTHER one character-for-character. The exact
 * token lookup then finds a row and returns the wrong object, silently. 171
 * deletion pairs and 171 insertion pairs across the three kinds.
 *
 * That class is not fixable by picking a luckier checksum. ~114,000 length
 * changing variants against 676 checksum values gives ~169 expected collisions
 * for any hash; a search for a zero-collision 2-letter checksum over that class
 * is looking for something that almost certainly does not exist.
 *
 * Fixing the width removes the class STRUCTURALLY instead: a deletion yields 3
 * digits and an insertion yields 5, and the grammar accepts neither — so such a
 * token cannot parse, let alone reach a lookup. Every surviving typo is then a
 * same-length substitution or transposition, and those are provably safe here
 * (the hash multiplies by 33, coprime to 676, and weights by position, so a
 * single-digit delta can never be ≡0 mod 676 for |delta| ≤ 9). Measured over
 * the padded format: 1,079,784 substitutions and 81,000 transpositions, zero
 * collisions; deletion and insertion yield no legal variant at all.
 *
 * Found by A.S.A.G.I at the phase-2a re-review, after it had already caught the
 * leading-zero class — which this supersedes, since under fixed width a leading
 * zero is MANDATORY rather than forbidden, and `0108`->`0008` is an ordinary
 * same-length substitution that the sweep above covers.
 *
 * Cost of the width: a handle is 8 characters instead of 5-7. Still 4.5x shorter
 * than the UUID it replaces, and the premise of this whole layer is that short
 * is safe to retype — which it is not, if the short form can be mistyped into
 * another valid name.
 */
const SEQ_DIGITS = 4;
/** Largest seq the fixed-width grammar can express. */
export const SEQ_MAX = 10 ** SEQ_DIGITS - 1;

function padSeq(seq: number): string {
  return String(seq).padStart(SEQ_DIGITS, '0');
}

/** Build the canonical token for a (kind, seq). */
export function formatHandle(kind: AliasKind, seq: number): string {
  const { letter } = KIND_SPECS[kind];
  // Above SEQ_MAX the padding is a no-op and the token would be 5 digits, which
  // the grammar rejects — i.e. it would mint a handle that can never resolve.
  // Refuse loudly here rather than hand back a dead token; `ensureAlias` turns
  // this into a null and the caller falls back to the raw UUID.
  if (!Number.isInteger(seq) || seq < 1 || seq > SEQ_MAX) {
    throw new Error(`id-alias: seq ${seq} is outside 1..${SEQ_MAX}; the fixed-width grammar cannot express it`);
  }
  return `@${letter}${padSeq(seq)}${handleChecksum(letter, seq)}`;
}

/**
 * Current grammar: `@` + kind letter + EXACTLY 4 digits + 2 checksum letters.
 *
 * THE DIGIT COUNT IS LOAD-BEARING. `\d{4}` rather than `\d{1,4}` is what makes a
 * digit deletion or insertion unparseable, which is the only defence that works
 * against those classes — see SEQ_DIGITS for the measurements and why no choice
 * of 2-letter checksum can cover them.
 *
 * This supersedes an earlier `[1-9]\d{0,3}` form that rejected LEADING ZEROS.
 * That was aimed at a real but narrower problem: with a variable-width field,
 * `Number('008') === 8`, so a 1->0 slip changed the decoded seq while leaving
 * the digit count the checksum covered unchanged — 49 colliding pairs, e.g.
 * `ck(f,108) === ck(f,8)`, so `@f008of` validated as seq 8. Under fixed width a
 * leading zero is MANDATORY, and `0108` -> `0008` is an ordinary same-length
 * substitution, which the sweep proves collision-free. So the narrower rule is
 * not merely unnecessary now, it would be wrong.
 *
 * Both classes were found by A.S.A.G.I at review, and both were invisible to my
 * own "exhaustive, zero collisions" sweep for the SAME reason: it compared whole
 * formatted tokens, so any variant with a different digit count differed in
 * length and could never compare equal, however the checksum landed. A sweep
 * that holds length fixed cannot see a length-changing typo. That is the lesson
 * worth keeping, not the specific regex.
 *
 * Cannot reject a token that was ever issued: `formatHandle` pads to exactly
 * SEQ_DIGITS and refuses outside 1..SEQ_MAX. Live Phase-1 rows are unaffected —
 * they are all LEGACY_RE tokens, verified against production (18 rows, all
 * `@fN`, max seq 5).
 */
const HANDLE_RE = /^@([a-z])(\d{4})([a-z]{2})$/;
/**
 * Grandfathered Phase-1 grammar: `@f` + digits, no checksum. Ends in a DIGIT, so
 * it cannot collide with the current grammar (which ends in two letters).
 *
 * KNOWN GAP, PRE-EXISTING AND MEASURED AS UNREACHABLE. A legacy token carries no
 * checksum, so it has NO typo protection of any kind — `@f12` with the `2`
 * dropped is `@f1`, and if both were ever issued in one session that resolves to
 * the wrong file. This is a property of Phase 1 (34f58623) and is precisely why
 * the checksum was added; it is not introduced here.
 *
 * Not reachable today and shrinking: no legacy token is ever minted again, the
 * live set is frozen at 18 rows across 8 sessions, and the maximum live seq is
 * 5 — so no two-digit legacy token exists to be mis-deleted into a one-digit
 * one. Verified against production, not assumed. Accepted rather than revoked
 * because a model may be holding `@f1` in an open session right now; revoking
 * would break a live hold to close a gap that cannot currently be hit.
 *
 * Leading zeros stay rejected HERE even though the current grammar now requires
 * them, because no legacy token was ever rendered with one and accepting the
 * shape would only widen an unchecksummed surface.
 */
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
    // `\d{4}` already bounds this at SEQ_MAX; the explicit check documents the
    // coupling so widening SEQ_DIGITS cannot silently admit an unmintable seq.
    if (!Number.isInteger(seq) || seq < 1 || seq > SEQ_MAX) return null;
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
 * the model already knows as `@d0003qi`. Every mint point is a LIST or a CREATE,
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

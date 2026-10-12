// Recovery of GARBLED resource ids (attachment / upload) within a single session.
//
// THE PROBLEM
// Attachment and upload ids are `crypto.randomUUID()` — 36 characters a model
// has to reproduce byte-perfect from somewhere earlier in its context. Small
// and local models frequently don't: they drop a segment, transpose a pair,
// swap a digit, or emit a non-hex character. The document plainly exists and
// belongs to the caller, but the lookup misses and the turn dies.
//
// WHY NOT A FIXED EDIT-DISTANCE CUTOFF
// The first cut of this used `distance <= 3`. That number is wrong in both
// directions at once:
//   - TOO STRICT for the failures that actually happen. A dropped UUID segment
//     is 8-13 edits; a truncated id is worse. Real, obvious garbling of a real
//     id sailed straight past a 3-edit gate and the self-heal never fired —
//     which is the whole reason it existed.
//   - NOT THE RIGHT QUESTION anyway. Tightening a distance threshold is an
//     attempt to infer "was this a typo?" from how far apart two strings are,
//     when the decisive fact is available directly: a well-formed UUID and a
//     malformed string are categorically different inputs.
//
// THE RULE INSTEAD — gate on STRUCTURE, not distance
//   1. If the requested id IS a well-formed UUIDv4, it is a real id shape. A
//      miss then means it genuinely is not in this session — it may be a live
//      id belonging to ANOTHER session, or one that has expired. We must not
//      guess: silently serving a different document would make the agent report
//      on a file nobody asked for. Return null and let the caller's error list
//      the valid ids.
//   2. If the requested id is NOT well-formed, it cannot be a real id anywhere
//      in the system, so there is nothing it could be legitimately referring
//      to. Matching it to the nearest id in the CALLER'S OWN session is safe
//      and is almost certainly what was meant.
//
// This is strictly safer than the distance cutoff it replaces: recovery now
// requires proof that the input is not a real identifier, where before any
// input within 3 edits — including a well-formed UUID differing by one digit,
// i.e. a plausible pointer at someone else's document — was eligible.
//
// Candidate sets passed in here must ALREADY be scoped to the caller's session;
// this module cannot and does not enforce that. Authorization still runs on
// whatever record the caller resolves.

/** Canonical `crypto.randomUUID()` output: 8-4-4-4-12 hex, version nibble `4`,
 *  variant nibble in [89ab]. Deliberately strict — the point is to recognise
 *  the exact shape this system mints, not UUIDs in general. */
export const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** True when `id` is a syntactically valid id of the form this system issues.
 *  A `true` here means "a miss is a real miss"; `false` means "this string
 *  cannot be anyone's id, so in-session recovery is safe". */
export function isWellFormedId(id: string): boolean {
  return UUID_V4_RE.test(id.trim());
}

export interface IdRecovery {
  id: string;
  distance: number;
  /** 1 - distance/len(candidate). Reported so callers can log how big a
   *  correction they accepted rather than just that one happened. */
  similarity: number;
}

/** A malformed id must still resemble its match this much to be accepted.
 *  0.5 tolerates a dropped UUID segment or a mangled half (the observed
 *  failures) while rejecting noise — an empty string, a stray word, or a
 *  hallucinated id bearing no relation to anything in the session. */
const MIN_SIMILARITY = 0.5;

/**
 * Best in-session match for a garbled id, or null.
 *
 * Returns null when:
 *   - `requested` is a well-formed id (rule 1 above — a real miss),
 *   - nothing clears MIN_SIMILARITY,
 *   - or the winner is TIED with another candidate. An ambiguous correction is
 *     a coin flip over which of the user's documents to serve; refusing and
 *     letting the caller list the real ids costs one turn and cannot be wrong.
 */
export function recoverGarbledId(requested: string, candidates: string[]): IdRecovery | null {
  const want = String(requested ?? '').trim();
  if (!want || candidates.length === 0) return null;
  if (isWellFormedId(want)) return null;

  let best: IdRecovery | null = null;
  let tied = false;
  for (const c of candidates) {
    const distance = levenshtein(want.toLowerCase(), c.toLowerCase());
    const similarity = c.length > 0 ? 1 - distance / c.length : 0;
    if (similarity < MIN_SIMILARITY) continue;
    if (!best || distance < best.distance) {
      best = { id: c, distance, similarity };
      tied = false;
    } else if (distance === best.distance) {
      tied = true;
    }
  }
  return best && !tied ? best : null;
}

/** Iterative Levenshtein over a single rolling row — O(min(m,n)) memory. */
export function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return dp[n];
}

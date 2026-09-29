/**
 * Structural recovery for TRUNCATED model JSON.
 *
 * WHY THIS EXISTS (2026-09-29)
 * ----------------------------
 * `dream-cycle` lost ~14% of its nightly session analyses to
 * `Unterminated string in JSON at position N`. Unlike `memory-extractor` —
 * which lives in the same directory and calls the same background lane — it had
 * no repair and no diagnostics at all: two bare `JSON.parse(raw)` calls whose
 * only failure signal was the parser's own message.
 *
 * That silence mattered because the failure is NOT self-healing. A failed
 * analysis leaves the session watermark where it is, so the session is retried
 * IN FULL the next night. Measured over 7 days of production logs, the same
 * sessions failed repeatedly (one 5x, one 4x, three 3x): the retry re-truncated
 * at the same place, paid for another LLM call, and — because the unanalyzed
 * backlog keeps growing — made the NEXT truncation *more* likely. A
 * degenerating loop, not a transient blip.
 *
 * WHY THE EXISTING HELPERS WERE NOT ENOUGH
 * ----------------------------------------
 * `memory-extractor.repairTruncatedTail` is SHAPE-SPECIFIC: it knows
 * `entities`/`relationships` are the last two keys of *its* prompt's schema and
 * drops them. dream-cycle's two response shapes have different trailing keys,
 * so that helper cannot be pointed at them. This module is the shape-agnostic
 * form: it recovers the longest parseable PREFIX of a truncated JSON object by
 * closing whatever containers were still open.
 *
 * The two are deliberately NOT merged yet. The shape-specific version drops a
 * known-optional tail and keeps everything before it; this one truncates at the
 * last provably-complete token. On memory-extractor's schema the former
 * recovers strictly more, so replacing it would be a downgrade. Merging is a
 * follow-on that needs its own evidence, not a drive-by.
 *
 * SAFETY — WHY A PARTIAL OBJECT IS ACCEPTABLE
 * -------------------------------------------
 * Both dream-cycle parse sites already coerce every field defensively
 * (`Array.isArray(x) ? x.slice(...) : []`, `String(x ?? '')`), so a recovered
 * prefix missing its tail keys degrades to empty arrays. Recovery can yield
 * FEWER findings; it cannot yield corrupt ones.
 *
 * A caller that does NOT hold that property must validate a `truncated` result
 * before trusting it — `mode` is returned precisely so this is a decision and
 * not an assumption.
 *
 * Dependency-free leaf, so it can be imported from anywhere without risking an
 * import cycle.
 */

/**
 * How many candidate cut-points to walk back through before giving up.
 *
 * Each step back discards one more token, so the first success is the longest
 * recoverable prefix. Bounded because every attempt costs a full `JSON.parse`
 * of the prefix — unbounded backtracking is O(n^2) on adversarial input. 200
 * tokens is far past the point where anything useful survives: real truncations
 * resolve within a handful of steps (a dangling key plus its enclosing values).
 */
const MAX_BACKTRACK = 200;

/** Closing brackets for the currently-open containers, innermost first. */
function closersFor(stack: string[]): string {
  let out = '';
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i];
  return out;
}

export interface RepairedJson {
  value: unknown;
  /** Characters discarded from the tail to reach a parseable prefix. */
  droppedChars: number;
}

/**
 * Recover the longest parseable prefix of a truncated JSON object.
 *
 * Walks the text once, recording every position at which the document could
 * legally be closed, then replays those candidates newest-first and lets
 * `JSON.parse` arbitrate. Using the parser as the oracle is what makes the
 * key/value ambiguity a non-problem: cutting after a dangling KEY produces
 * `{"a":1,"b"}`, which throws, so the walk simply steps back to `{"a":1}`.
 *
 * Returns null when nothing is salvageable.
 */
export function repairTruncatedJson(raw: string): RepairedJson | null {
  const start = raw.indexOf('{');
  if (start === -1) return null;
  const s = raw.slice(start);

  const cands: Array<{ end: number; closers: string }> = [];
  const stack: string[] = [];
  let inString = false;
  let escaped  = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];

    // Inside a string literal NOTHING is structural — a `{` or `"` in prose is
    // just text. Getting this wrong is the classic way a hand-rolled JSON
    // walker corrupts otherwise-valid input, and model output is full of both.
    if (inString) {
      if (escaped)    { escaped = false; continue; }
      if (c === '\\') { escaped = true;  continue; }
      if (c === '"')  { inString = false; cands.push({ end: i + 1, closers: closersFor(stack) }); }
      continue;
    }

    if (c === '"') { inString = true; continue; }
    if (c === '{') { stack.push('}'); continue; }
    if (c === '[') { stack.push(']'); continue; }

    if (c === '}' || c === ']') {
      stack.pop();
      cands.push({ end: i + 1, closers: closersFor(stack) });
      continue;
    }

    // A comma proves the value before it was complete. `end: i` is exclusive,
    // so the comma itself is dropped — which is also how a trailing comma from
    // a mid-write truncation gets cleaned up for free.
    if (c === ',') { cands.push({ end: i, closers: closersFor(stack) }); continue; }
  }

  const floor = Math.max(0, cands.length - MAX_BACKTRACK);
  for (let k = cands.length - 1; k >= floor; k--) {
    const { end, closers } = cands[k];
    const attempt = s.slice(0, end) + closers;
    try {
      return { value: JSON.parse(attempt), droppedChars: s.length - end };
    } catch {
      // This cut-point was mid-construct (a dangling key, a `:` with no value).
      // Step back one token and try again.
    }
  }
  return null;
}

/** How a value was obtained, so a caller can decide how much to trust it. */
export type JsonParseMode = 'clean' | 'fenced' | 'trailing' | 'truncated';

export interface ParsedLlmJson {
  value:        unknown;
  mode:         JsonParseMode;
  /** Characters of the raw response discarded to reach `value`. */
  droppedChars: number;
}

/**
 * Parse model JSON, escalating through recovery strategies only as needed.
 *
 * Ordered cheapest-and-most-faithful first, so a well-formed response costs a
 * single `JSON.parse` and is reported as `clean`. Each later mode discards
 * strictly more of the response, which is why `mode` and `droppedChars` are
 * returned rather than hidden: a caller that silently treats `truncated` as
 * `clean` is how partial data becomes indistinguishable from complete data.
 *
 * Returns null when no strategy yields a value.
 */
export function parseLlmJson(raw: string): ParsedLlmJson | null {
  if (!raw || !raw.trim()) return null;

  try {
    return { value: JSON.parse(raw), mode: 'clean', droppedChars: 0 };
  } catch { /* escalate */ }

  // ```json … ``` fences. Only matches when the CLOSING fence arrived, so a
  // truncated fenced response correctly falls through to the structural repair
  // rather than being mistaken for a complete one.
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    const inner = fenced[1].trim();
    try {
      return { value: JSON.parse(inner), mode: 'fenced', droppedChars: raw.length - inner.length };
    } catch { /* escalate */ }
  }

  const start = raw.indexOf('{');
  if (start === -1) return null;

  // Prose wrapped around a COMPLETE object. Deliberately attempted before the
  // structural repair: it preserves the whole object, where the repair would
  // only guarantee a prefix.
  const end = raw.lastIndexOf('}');
  if (end > start) {
    const slice = raw.slice(start, end + 1);
    try {
      return { value: JSON.parse(slice), mode: 'trailing', droppedChars: raw.length - slice.length };
    } catch { /* escalate */ }
  }

  // Note this runs against the raw tail, NOT the `lastIndexOf('}')` slice
  // above: on a truncated response that brace usually belongs to a nested
  // object, so slicing there would throw away whole sibling keys that the
  // structural walk can still recover.
  const repaired = repairTruncatedJson(raw);
  if (!repaired) return null;
  return { value: repaired.value, mode: 'truncated', droppedChars: repaired.droppedChars };
}

// Hermes/Grok request-size guard.
//
// WHY THIS EXISTS
// ---------------
// The local `hermes proxy` binary hard-rejects any request body larger than
// 1 MiB:
//
//   413 Maximum request body size 1048576 exceeded, actual body size 1310222
//
// That limit lives inside the compiled binary — `hermes proxy start` exposes
// only --provider/--host/--port, so it cannot be raised from our side.
//
// Two distinct paths blow it, and BOTH were unguarded:
//
//   1. PREFLIGHT — a long conversation. The system prompt + accumulated history
//      crosses 1 MiB before the first token is generated.
//
//   2. MID-LOOP  — a single fat tool result. Observed live on Maria Naruse:
//      `turn failed {"message":"413 ... actual body size 1310222","toolCalls":1}`
//      — the tool CALL succeeded, then the follow-up request carrying its result
//      died. This is the "Grok calls a tool then nothing happens" symptom.
//
// Why a guard and not error-recovery: `classifyProviderError` already maps 413 →
// context_overflow{shouldCompress:true}, but `shouldCompress` is DEAD CODE —
// nothing in the codebase reads it (only the unit tests). And the main chat path
// has no candidate-fallback loop, so `ok:false` ends the turn outright: the run
// is marked error and the user's message row is deleted. One 413 = one silently
// lost reply. Preventing the oversize request is therefore strictly better than
// reacting to it.
//
// NOTE ON CONTEXT: grok-4.3 advertises a 1M-token context, but 1 MiB of JSON is
// only ~250-300k tokens. The proxy — not the model — is the binding constraint,
// so these budgets are expressed in BYTES, not tokens.
import { config } from '../config';
import { logger } from '../utils/logger';

/** Hard limit enforced by the hermes proxy binary. Not configurable upstream. */
export const HERMES_BODY_CAP_BYTES = 1_048_576;

/**
 * Byte budget we allow the history to occupy, after reserving headroom for the
 * parts that are hard to measure from the call site (the Agents-SDK request
 * envelope, the serialized tool schemas, streaming params) plus the assistant
 * turn's own tool-call payloads.
 */
function historyBudgetBytes(): number {
  const cap    = config.hermes.bodyCapBytes;
  const margin = Math.min(0.9, Math.max(0.1, config.hermes.bodyMarginPct));
  return Math.floor(cap * (1 - margin));
}

/** UTF-8 byte length of an arbitrary JSON-serializable value. */
export function jsonBytes(v: unknown): number {
  try { return Buffer.byteLength(JSON.stringify(v ?? ''), 'utf8'); }
  catch { return 0; }
}

export interface HermesTrimResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  history:     any[];
  dropped:     number;
  bytesBefore: number;
  bytesAfter:  number;
  trimmed:     boolean;
}

/**
 * PREFLIGHT guard. Drop OLDEST history entries until the serialized
 * systemPrompt + history fits the byte budget.
 *
 * Invariants:
 *  - The final message is NEVER dropped. It is the actual user request; a turn
 *    without it is worse than a truncated one.
 *  - Trims oldest-first so recent context (which the model actually needs) is
 *    preserved.
 *  - Pure: returns a new array, never mutates the caller's history. The caller
 *    passes the per-request copy, so the persisted session history is untouched
 *    and a later turn (after compaction) still sees the full record.
 */
export function trimHistoryForHermes(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  history: any[],
  systemPrompt: string,
): HermesTrimResult {
  const budget      = historyBudgetBytes();
  const promptBytes = Buffer.byteLength(systemPrompt ?? '', 'utf8');
  const bytesBefore = jsonBytes(history);

  // System prompt alone can exceed the budget (that was the 2,826-skill dump).
  // We can't trim it here — it's the agent's identity — but we can still hand
  // back as much history as the remainder allows, and log loudly.
  const avail = budget - promptBytes;
  if (avail <= 0) {
    logger.error('hermes-guard: system prompt alone exceeds the request budget', {
      promptBytes, budget, cap: config.hermes.bodyCapBytes,
    });
    const tail = history.length > 0 ? [history[history.length - 1]] : [];
    return {
      history: tail, dropped: Math.max(0, history.length - tail.length),
      bytesBefore, bytesAfter: jsonBytes(tail), trimmed: history.length > tail.length,
    };
  }

  if (bytesBefore <= avail) {
    return { history, dropped: 0, bytesBefore, bytesAfter: bytesBefore, trimmed: false };
  }

  // Drop from the front, always keeping at least the final message.
  let start = 0;
  let kept  = history;
  while (start < history.length - 1) {
    start += 1;
    kept = history.slice(start);
    if (jsonBytes(kept) <= avail) break;
  }

  const bytesAfter = jsonBytes(kept);
  logger.warn('hermes-guard: trimmed history to fit the 1MiB proxy cap', {
    dropped: start, kept: kept.length, promptBytes, bytesBefore, bytesAfter, budget,
  });
  return { history: kept, dropped: start, bytesBefore, bytesAfter, trimmed: true };
}

/**
 * MID-LOOP guard. Cap a single tool result before it enters the conversation.
 *
 * This is the fix for the observed `toolCalls:1` → 413 failure: one large result
 * (a file read, a web scrape, a verbose command) is enough to push the NEXT
 * request over the cap, killing the turn right after the tool succeeded.
 *
 * Truncation is explicit and self-describing so the model understands it got a
 * partial result and can narrow its query — silently handing back a clipped
 * blob invites it to reason over data it never received.
 */
export function capToolResultForHermes(name: string, result: string): string {
  const cap = config.hermes.toolResultCapBytes;
  if (cap <= 0) return result;
  const bytes = Buffer.byteLength(result ?? '', 'utf8');
  if (bytes <= cap) return result;

  // Slice on characters (cheap) then hard-clamp bytes, since multi-byte chars
  // mean chars <= bytes is not guaranteed by a char-count slice alone.
  let head = (result ?? '').slice(0, cap);
  while (Buffer.byteLength(head, 'utf8') > cap && head.length > 0) {
    head = head.slice(0, Math.floor(head.length * 0.95));
  }

  logger.warn('hermes-guard: truncated oversized tool result', { tool: name, bytes, cap });
  return (
    head +
    `\n\n[…truncated by hermes-guard: this result was ${bytes} bytes, over the ${cap}-byte ` +
    `per-result limit for the Grok proxy. You received the first ${Buffer.byteLength(head, 'utf8')} bytes. ` +
    `Re-run with a narrower query (filter, grep, smaller range, or pagination) if you need the rest.]`
  );
}

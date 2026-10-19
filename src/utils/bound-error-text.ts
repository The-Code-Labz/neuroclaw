/**
 * Bound a provider-shaped error string before it is relayed to a human or
 * persisted as a row value.
 *
 * WHY THIS EXISTS — MEASURED, 2026-10-19 09:58:29, agent Yui:
 * a local model (media-llm/qwen-abliterated) was asked to reproduce a 36-char
 * upload UUID inside a tool-call argument and entered an unbounded
 * self-correction loop, emitting ~24,000 columns of repeating digits and
 * dashes without ever closing the JSON string. LiteLLM rejected the call and
 * returned its parse error WITH THE ENTIRE 24KB OFFENDING ARGUMENT EMBEDDED.
 *
 * That single failure was then relayed verbatim to Discord, where
 * chunkForDiscord() split it across ~13 messages. The operator reported it as
 * "Yui spammed this error". It was ONE error with a pathological payload — the
 * relay turned one failure into a wall of text, which is both a usability
 * defect and an active obstacle to diagnosis.
 *
 * HEAD-PRESERVING IS THE CORRECT TRUNCATION HERE, not a tail or a middle
 * elision. Provider errors put the diagnosis first (error class, then the
 * parse position) and the offending payload last — the Yui error is fully
 * diagnosable from its first ~270 characters. Keeping the head also keeps the
 * leading fragment of the offending value, which identifies WHICH id the model
 * was choking on.
 *
 * NOTHING IS LOST FORENSICALLY. The untruncated error is already written by
 * openai-agents-backbone.ts's `logger.error('…turn failed', { message })` before
 * any relay happens, so the log remains the complete record. This helper bounds
 * only the human-facing and row-facing copies.
 *
 * WHY A SHARED HELPER RATHER THAN TWO INLINE EXPRESSIONS:
 * db.ts's interrupted-run marker already did exactly this, inline, with a
 * comment reading "error_text is provider-shaped and occasionally enormous" —
 * and the sibling live-failure relay in alfred.ts did not. One path bounded,
 * one unbounded, same hazard, no connection between them. Two independent
 * derivations of one rule is how they drifted in the first place.
 *
 * The CAP stays per-call-site on purpose: the compact run marker wants a short
 * parenthetical, the live notice wants enough room to be actionable. The cap is
 * a legitimate per-site choice; the normalization is not.
 */

/** Default for human-facing relays: comfortably inside one Discord message
 *  (2000 chars) even after a prefix, while still carrying a full provider
 *  diagnosis (~270 chars for the measured LiteLLM case). */
export const ERROR_RELAY_MAX_CHARS = 600;

/**
 * Normalize and bound an error string: collapse all whitespace runs to single
 * spaces (a multi-line provider dump becomes one line), trim, and clip to
 * `max`, appending an explicit marker so a reader can tell truncation from a
 * naturally short message.
 */
export function boundErrorText(reason: unknown, max = ERROR_RELAY_MAX_CHARS): string {
  const raw = typeof reason === 'string' ? reason : reason == null ? '' : String(reason);
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}… [truncated ${flat.length - max} chars — full error in logs]`;
}

/**
 * Reasoning-block sanitizer for hybrid-reasoning model output.
 *
 * WHY THIS EXISTS (2026-09-23 outage, spec 2026-09-23-typed-decision-decomposer):
 * MiniMax-M3 — the model behind `preferMinimax` (decomposer, review-service tier1,
 * evaluateSpawn) — is a hybrid reasoning model that emits a `<think>…</think>`
 * preamble before its actual answer. Nothing stripped it, so:
 *
 *   - every `JSON.parse(raw)` threw  → decomposer `isComplex` always false,
 *                                      evaluateSpawn `shouldSpawn` always false,
 *                                      review-service tier1 FAILED OPEN (rubber-stamped)
 *   - `answer.startsWith('yes')`     → structurally unreachable (content starts with `<think>`)
 *
 * Note that request-side flags do NOT solve this: the OpenAI-compat shim silently
 * ignores both `think:false` (see commit b456998d) and `response_format:json_object`
 * (verified 2026-09-23). Sanitize-and-extract is the only reliable path on this lane.
 *
 * This module is a dependency-free leaf so it can be imported from the
 * `bgChatCompletion` choke point without risking an import cycle.
 *
 * Previously this logic lived in `system/doc-notebooks.ts` and a weaker variant was
 * reinvented in `system/sub-agent-runner.ts`. Both are now thin re-exports of this —
 * consumer-side copies have already demonstrably drifted in this codebase, which is
 * why the canonical implementation lives here and is applied centrally.
 */

/** Tag families that wrap chain-of-thought, matched with optional attributes. */
const TAG_NAMES = ['think', 'reasoning', 'thinking', 'antThinking'] as const;

/** Balanced <tag …>…</tag> pairs, plus fenced and special-delimiter variants. */
const BALANCED: RegExp[] = [
  ...TAG_NAMES.map(t => new RegExp(`<${t}\\b[^>]*>[\\s\\S]*?<\\/${t}\\b[^>]*>`, 'gi')),
  /```\s*thinking\s*[\s\S]*?```/gi,
  /```\s*reasoning\s*[\s\S]*?```/gi,
  /<\|begin_of_thought\|>[\s\S]*?<\|end_of_thought\|>/gi,
  /<\|start_header_id\|>reasoning<\|end_header_id\|>[\s\S]*?(?=<\|start_header_id\|>|$)/gi,
];

/** Any opener — used for the dangling-open (truncated response) case. */
const ANY_OPEN = new RegExp(`<(?:${TAG_NAMES.join('|')})\\b[^>]*>`, 'i');
/** Any closer — used for the orphan-close case. */
const ANY_CLOSE_G = new RegExp(`<\\/(?:${TAG_NAMES.join('|')})\\b[^>]*>`, 'gi');

/** Cheap probe so the sanitizer is a true no-op for non-reasoning models. */
export function hasReasoningMarkers(text: string): boolean {
  if (!text) return false;
  return /<\/?(?:think|reasoning|thinking|antThinking)\b/i.test(text)
      || /<\|(?:begin_of_thought|start_header_id)\|>/i.test(text)
      || /```\s*(?:thinking|reasoning)\s/i.test(text);
}

/**
 * Remove reasoning / chain-of-thought artifacts, keeping only the real answer.
 *
 * Handles, in order (order matters — see the tests):
 *   1. balanced pairs, fenced blocks, special delimiters (looped until stable)
 *   2. ORPHAN-CLOSE  — `…preamble</think>answer` with no opener. Everything up to
 *      and including the LAST closer is preamble. Seen when a provider strips the
 *      opening tag but not the closing one.
 *   3. DANGLING-OPEN — `<think>preamble…` with no closer. This is the `finish=length`
 *      truncation shape: the budget was consumed by the preamble and the answer was
 *      never emitted. Yields '' by design — an honest empty beats a caller parsing
 *      chain-of-thought as if it were the answer.
 *
 * Idempotent, and returns the input unchanged when no markers are present.
 */
export function stripReasoningTags(text: string): string {
  if (!hasReasoningMarkers(text)) return text;

  let prev = text;
  for (let i = 0; i < 5; i++) {
    let next = prev;
    for (const re of BALANCED) next = next.replace(re, '');
    next = next.trim();
    if (next === prev) break;
    prev = next;
  }

  // 2. Orphan close — keep only what follows the last unmatched closer.
  const closes = [...prev.matchAll(ANY_CLOSE_G)];
  if (closes.length) {
    const last = closes[closes.length - 1];
    prev = prev.slice((last.index ?? 0) + last[0].length).trim();
  }

  // 3. Dangling open — the answer was never generated; drop the partial preamble.
  const open = prev.match(ANY_OPEN);
  if (open) prev = prev.slice(0, open.index ?? 0).trim();

  return prev;
}

/**
 * Extract a yes/no decision from a (sanitized) model answer.
 *
 * Replaces `answer.startsWith('yes')`, which was unreachable while `<think>`
 * preambles were unstripped and remains brittle afterwards — a model that
 * replies "Based on the above, yes" is a correct answer that prefix-matching
 * discards. Scans for the first standalone yes/no token instead.
 *
 * Returns null when neither token is present, so callers choose their own
 * default rather than inheriting a silent `false`.
 */
export function extractYesNo(text: string): boolean | null {
  const m = stripReasoningTags(text ?? '').match(/\b(yes|no)\b/i);
  if (!m) return null;
  return m[1].toLowerCase() === 'yes';
}

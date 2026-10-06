// Universal per-tool-result ceiling.
//
// WHY THIS IS NOT IN hermes-guard.ts
// ----------------------------------
// It used to be — `capToolResultForHermes`, gated on `providerKey === 'hermes'`.
// That gate was wrong in both directions:
//
//   1. It conflated TWO unrelated limits. The hermes proxy rejects request
//      BODIES over a byte ceiling (a TRANSPORT fact about one proxy binary).
//      Every model separately has a context WINDOW measured in tokens. A cap
//      sized for the first does nothing for the second, and the second applies
//      to every provider that exists.
//
//   2. It left every other backbone lane completely uncapped — and those lanes
//      carry the SMALLEST windows in the fleet. Measured 2026-10-06 against the
//      live catalog: litellm/bumblebee/qwen-abliterated-longform = 49,152
//      tokens, bumblebee/qwen3-8b = 12,288. Meanwhile the hermes cap that DID
//      apply is 120,000 bytes ≈ 30,000 tokens — 62% of a 49k window, or 2.4x an
//      entire 12k window, in a SINGLE tool result.
//
// So the effective cap is the MINIMUM of two independently-derived limits:
//
//   - CONTEXT  — proportional to the model's declared window. Applies to every
//                lane. Because it scales, it is a no-op on large-window models
//                (a 1M-token window yields a ~1 MB cap that never fires) and
//                only actually bites where the window is genuinely small. That
//                is what makes this safe to enable by default.
//   - TRANSPORT — a byte ceiling imposed by a proxy in front of the model.
//                Still hermes-only, because it is still a fact about that one
//                proxy and not about any model.
//
// FAIL-OPEN. An unknown model yields NO context cap rather than an invented
// one. Fabricating a window to cap against would risk over-truncation — which
// destroys data the model needs and is strictly worse than the status quo —
// so only a real resolution (catalog / specific / catch-all) changes behaviour.
// Operators of unlisted local models can still set an explicit floor via
// TOOL_RESULT_CAP_FALLBACK_BYTES.
import { config } from '../config';
import { logger } from '../utils/logger';
import { classifyContextWindow, type CtxResolution } from '../memory/context-compactor';

/** Sentinel for "no ceiling applies". */
export const UNCAPPED = Number.POSITIVE_INFINITY;

// Same ~4-chars-per-token approximation used by utils/token-guard.estimateTokens
// and system/langfuse.estimateTokens. Kept as a named constant so the three
// places that assume it are greppable together.
export const BYTES_PER_TOKEN_EST = 4;

// Space held back from the head slice so the truncation marker fits INSIDE the
// cap. Without it the returned string exceeds the cap by the marker's length,
// which makes the cap a lie — material on a 12k-byte budget.
const MARKER_RESERVE_BYTES = 320;

export interface ToolResultCapResolution {
  /** Effective ceiling in UTF-8 bytes, or UNCAPPED. */
  capBytes:     number;
  /** Which limit bound. 'none' = uncapped. */
  source:       'context' | 'transport' | 'none';
  /** Declared window in tokens, when we actually resolved one. */
  windowTokens: number | null;
  /** How the window was resolved — null when no model was supplied. */
  windowKind:   CtxResolution['kind'] | null;
}

/**
 * Derive the per-result ceiling for one (model, provider) pair.
 *
 * Pure and cheap: a Map lookup plus arithmetic. Safe to call per tool call,
 * which is what the two call sites do.
 */
export function resolveToolResultCapBytes(
  model?: string,
  providerKey?: string,
): ToolResultCapResolution {
  // Normalise BOTH knobs before any arithmetic. Naively multiplying by the raw
  // value inverts the documented semantics in two ways that are catastrophic
  // rather than merely wrong:
  //
  //   pct = 0   ⇒ floor(window * 4 * 0) = 0  ⇒  a ZERO-byte cap, i.e. every
  //               tool result truncated to nothing — and because we take the
  //               min, it would override hermes' transport cap too. The config
  //               documents 0 as "disables"; it must mean UNCAPPED, matching
  //               the `0 disables` convention already used for the byte caps.
  //   pct = NaN ⇒ (a typo'd env value) propagates through min() and makes
  //               `bytes <= cap` false for every input ⇒ truncates everything,
  //               silently, with NaN in the log.
  //
  // Both resolve to "no context cap" — the fail-open direction.
  const rawPct   = config.toolResultCap.windowPct;
  const pct      = Number.isFinite(rawPct) && rawPct > 0 ? Math.min(1, rawPct) : 0;
  const rawFb    = config.toolResultCap.fallbackBytes;
  const fallback = Number.isFinite(rawFb) && rawFb > 0 ? Math.floor(rawFb) : 0;

  // ── Context limit ────────────────────────────────────────────────────────
  // classifyContextWindow, NOT resolveContextWindow: the latter feeds the
  // weak-resolution drift detector, and this runs on EVERY tool call. Driving
  // a fleet-health counter from a hot path would bury the real signal. Same
  // reasoning as openai-agents-backbone's usage-ceiling check.
  //
  // Fallback 0 is deliberate — it makes "unresolved" distinguishable from a
  // real window, instead of silently adopting someone else's default.
  let contextCap   = UNCAPPED;
  let windowTokens: number | null = null;
  let windowKind:   CtxResolution['kind'] | null = null;

  if (model) {
    const res  = classifyContextWindow(model, 0);
    windowKind = res.kind;
    if (res.kind !== 'fallback' && res.window > 0) {
      windowTokens = res.window;
      // pct === 0 means the operator disabled the context half; leave UNCAPPED
      // rather than computing a 0-byte ceiling (see the note above).
      if (pct > 0) contextCap = Math.floor(res.window * BYTES_PER_TOKEN_EST * pct);
    }
  }
  // Unresolved window: no cap unless the operator declared a floor.
  if (contextCap === UNCAPPED && fallback > 0) contextCap = fallback;

  // ── Transport limit (hermes proxy body ceiling) ──────────────────────────
  const transportCap = providerKey === 'hermes' && config.hermes.toolResultCapBytes > 0
    ? config.hermes.toolResultCapBytes
    : UNCAPPED;

  const capBytes = Math.min(contextCap, transportCap);
  const source: ToolResultCapResolution['source'] =
    capBytes === UNCAPPED        ? 'none'
    : transportCap <= contextCap ? 'transport'
    :                              'context';

  return { capBytes, source, windowTokens, windowKind };
}

/**
 * Cap a single tool result before it enters the conversation.
 *
 * MID-LOOP guard. One large result (a file read, a web scrape, a verbose
 * command) is enough to (a) push the next request past a proxy's body ceiling,
 * killing the turn right AFTER the tool succeeded — observed live on Maria
 * Naruse as `413 ... {"toolCalls":1}` — or (b) consume most of a small model's
 * context window, which produces the same lost turn with no error at all.
 *
 * Truncation is explicit and self-describing, and names the binding constraint,
 * so the model understands it received a partial result and can narrow its
 * query. Silently handing back a clipped blob invites it to reason over data it
 * never received, which is the fabrication failure mode in a different coat.
 *
 * Callers MUST feed the UNCAPPED string to any error/streak accounting — those
 * paths parse the dispatcher's JSON error envelope, and truncation can corrupt
 * valid JSON into a false "clean" result.
 */
export function capToolResult(
  name: string,
  result: string,
  res: ToolResultCapResolution,
): string {
  if (res.capBytes === UNCAPPED) return result;
  if (!result) return result;

  const cap   = res.capBytes;
  const bytes = Buffer.byteLength(result, 'utf8');
  if (bytes <= cap) return result;

  // Reserve room for the marker so the RETURNED string honours the cap. Only
  // when the cap is comfortably larger than the reserve — otherwise a tiny cap
  // would leave no payload at all.
  const headBudget = cap > MARKER_RESERVE_BYTES * 3 ? cap - MARKER_RESERVE_BYTES : cap;

  // Slice on characters (cheap) then clamp bytes, since a char-count slice does
  // not bound byte length when multi-byte characters are present.
  let head = result.slice(0, headBudget);
  while (Buffer.byteLength(head, 'utf8') > headBudget && head.length > 0) {
    head = head.slice(0, Math.floor(head.length * 0.95));
  }
  const keptBytes = Buffer.byteLength(head, 'utf8');

  // Percentage derived from the cap we ACTUALLY applied rather than re-read
  // from config, so the explanation can never disagree with the enforcement
  // (the config value is normalised/clamped before use).
  const pctShown = res.windowTokens
    ? Math.round((cap / (res.windowTokens * BYTES_PER_TOKEN_EST)) * 100)
    : null;
  const reason = res.source === 'transport'
    ? `the ${cap}-byte per-result transport limit for this provider's proxy`
    : `the ${cap}-byte per-result limit` +
      (pctShown !== null
        ? ` (${pctShown}% of this model's ${res.windowTokens}-token context window)`
        : '');

  logger.warn('tool-result-cap: truncated oversized tool result', {
    tool: name, bytes, cap, keptBytes,
    source: res.source, windowTokens: res.windowTokens, windowKind: res.windowKind,
  });

  return (
    head +
    `\n\n[…truncated by tool-result-cap: this result was ${bytes} bytes, over ${reason}. ` +
    `You received the first ${keptBytes} bytes. Re-run with a narrower query — a filter, ` +
    `grep, a smaller range, or pagination — if you need the rest.]`
  );
}

// Structured provider-error classification. Maps any thrown error to a
// FailoverReason + recovery hints. Duck-typed (reads err.status / err.message)
// so it needs no provider SDK import and is trivially testable.

export type FailoverReason =
  | 'auth' | 'auth_permanent' | 'billing' | 'rate_limit'
  | 'overloaded' | 'server_error' | 'timeout'
  | 'context_overflow' | 'content_blocked' | 'model_not_found' | 'unknown';

export interface ClassifiedError {
  reason:         FailoverReason;
  httpStatus:     number | null;
  retryable:      boolean;
  shouldCompress: boolean;
  shouldFallback: boolean;
  message:        string;
}

const BILLING_RE   = /insufficient|\bcredits?\b|quota.*exceed|billing|top ?up|payment required/i;

/**
 * Billing language that is UNAMBIGUOUS on a 401/403.
 *
 * Deliberately NARROWER than BILLING_RE: that pattern matches a bare
 * "insufficient", which on a 403 is far more likely to mean "insufficient
 * permissions/scope/privileges" — a genuine auth fault — than a spend block.
 * Reusing it here would invert the bug it is meant to fix (a real credential
 * problem would get a 60m billing cooldown and be reported as a payment issue).
 * So every alternative below must name money, credits, or a plan.
 *
 * Real-world hits this must catch:
 *   xAI/hermes 403 "personal-team-blocked:spending-limit ... run out of credits
 *                   or need a Grok subscription"
 * Real-world misses it must preserve:
 *   403 "forbidden" / "insufficient permissions" / 401 "invalid api key"
 */
const BILLING_ON_AUTH_RE =
  /insufficient (credit|fund|balance|quota)|\bcredits?\b|out of credit|spending[-_ ]?limit|\bbilling\b|top ?up|payment required|usage balance|need a[^.]{0,24}subscription|upgrade[^.]{0,24}(plan|subscription)/i;

/**
 * Generic moderation-refusal phrasing that ships as a 401/403 on some
 * providers (confirmed: xAI/hermes returns bare `403 "I can't help with that
 * request."` for a content-safety refusal — no "content policy"/"safety
 * filter" wording at all, so BLOCKED_RE below never matches it).
 *
 * Without this, a moderation refusal on this status code falls straight
 * through to 'auth' (see the 401/403 branch), which:
 *   - sets a 5-minute cooldown on the WHOLE provider (computeCooldownMs),
 *     degrading every other agent sharing it, over content that was never
 *     a credential problem;
 *   - reports the refusal to the user as an empty reply with no explanation,
 *     since 'auth' carries no distinct message the caller can surface.
 * 'content_blocked' is request-specific and deliberately does NOT poison
 * provider health (provider-health.ts computeCooldownMs default: null).
 *
 * Kept narrow — only first-person refusal phrasing, not any use of "help"
 * or "assist" in a message, to avoid swallowing unrelated auth failures that
 * happen to mention those words.
 */
const REFUSAL_ON_AUTH_RE =
  /\bi (can'?t|cannot|won'?t|will not) (help|assist) with that\b|\bi'?m not able to (help|assist) with that\b/i;
const RATELIMIT_RE = /rate limit|too many requests|throttl/i;
const BLOCKED_RE   = /content (policy|filter)|safety (filter|system)|flagged by/i;
const TIMEOUT_RE   = /timeout|timed out|etimedout|econnreset|socket hang up|network error|enotfound/i;
const CONTEXT_RE   = /context length|maximum context|context window|prompt is too long|input is too long|token.*exceed|reduce the (length|number of tokens)/i;

// Client-side cancellation. NOT a provider fault — WE stopped the call.
const ABORT_RE = /\babort(ed|error)?\b|\bcancell?ed\b|operation was aborted|request was aborted/i;

/**
 * True when a failure tells us NOTHING about provider health — i.e. we
 * cancelled the request ourselves (runaway hard-stop, /api/chat/stop, a
 * per-task timeout firing, or a caller AbortSignal).
 *
 * Health breakers must treat these as INCONCLUSIVE and never penalise the
 * provider: otherwise every runaway interrupt we fire cools down a provider
 * that was working perfectly. Borrowed from OmniRoute's tri-state probe model
 * (ok | fail | inconclusive), where only conclusive failures count.
 *
 * Deliberately narrow — it must never swallow a real server-side failure. A
 * server-sent 499/timeout still classifies normally; only an explicit local
 * abort signature matches.
 */
export function isInconclusiveError(err: unknown): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyErr: any = err ?? {};
  if (anyErr?.name === 'AbortError' || anyErr?.code === 'ABORT_ERR') return true;
  // An OpenAI-SDK APIUserAbortError carries no status; a real HTTP failure does.
  if (typeof anyErr?.status === 'number' && anyErr.status > 0) return false;
  const message: string =
    err instanceof Error ? err.message
    : typeof anyErr.message === 'string' ? anyErr.message
    : String(err);
  return ABORT_RE.test(message);
}

export function classifyProviderError(err: unknown): ClassifiedError {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyErr: any = err ?? {};
  const status: number | null =
    typeof anyErr.status === 'number' ? anyErr.status
    : typeof anyErr.httpStatus === 'number' ? anyErr.httpStatus
    : null;
  const message: string =
    err instanceof Error ? err.message
    : typeof anyErr.message === 'string' ? anyErr.message
    : String(err);
  const lower = message.toLowerCase();

  const make = (reason: FailoverReason, over: Partial<ClassifiedError> = {}): ClassifiedError => ({
    reason, httpStatus: status, message,
    retryable: false, shouldCompress: false, shouldFallback: false,
    ...over,
  });

  // Status-code first (most reliable).
  // 401/403 default to auth, but inspect the BODY first: providers routinely
  // return 403 for a spend block (xAI: "personal-team-blocked:spending-limit").
  // Classifying that as auth gives it a 5m cooldown instead of 60m, so we
  // re-probe a hard-blocked account every 5 minutes forever AND report a
  // payment problem as a credential problem. Mirrors the 429 branch below.
  if (status === 401 || status === 403) {
    if (BILLING_ON_AUTH_RE.test(lower)) return make('billing', { shouldFallback: true });
    if (REFUSAL_ON_AUTH_RE.test(lower)) return make('content_blocked', { retryable: false });
    return make('auth', { shouldFallback: true });
  }
  if (status === 402)                    return make('billing',         { shouldFallback: true });
  if (status === 404)                    return make('model_not_found', { shouldFallback: true });
  if (status === 413)                    return make('context_overflow',{ shouldCompress: true, retryable: true });
  if (status === 429) {
    if (BILLING_RE.test(lower)) return make('billing', { shouldFallback: true });
    return make('rate_limit', { retryable: true, shouldFallback: true });
  }
  if (status === 500 || status === 502)  return make('server_error', { retryable: true, shouldFallback: true });
  if (status === 503 || status === 529)  return make('overloaded',   { retryable: true, shouldFallback: true });

  // Message-pattern fallback (missing or non-standard status).
  if (RATELIMIT_RE.test(lower)) return make('rate_limit',      { retryable: true, shouldFallback: true });
  if (BILLING_RE.test(lower))   return make('billing',         { shouldFallback: true });
  if (BLOCKED_RE.test(lower))   return make('content_blocked', { retryable: false });
  if (TIMEOUT_RE.test(lower))   return make('timeout',         { retryable: true, shouldFallback: true });
  if (CONTEXT_RE.test(lower))   return make('context_overflow',{ shouldCompress: true, retryable: true });

  return make('unknown', { retryable: true, shouldFallback: true });
}

export type LegacyLlmAction = 'llm_auth_error' | 'llm_rate_limit' | 'llm_server_error' | 'llm_error';

/** Map a FailoverReason to the legacy hive-mind action string used by alfred.ts logging. */
export function reasonToLegacyAction(reason: FailoverReason): LegacyLlmAction {
  switch (reason) {
    case 'auth':
    case 'auth_permanent':
      return 'llm_auth_error';
    case 'rate_limit':
      return 'llm_rate_limit';
    case 'server_error':
    case 'overloaded':
    case 'timeout':
      return 'llm_server_error';
    default:
      return 'llm_error';
  }
}

/**
 * Exponential backoff with additive jitter (0–50% of the capped delay), in ms.
 * attempt is 0-based. Decorrelates concurrent retries against the same provider.
 */
export function jitteredBackoff(attempt: number, baseMs = 250, maxMs = 8000): number {
  const capped = Math.min(baseMs * 2 ** attempt, maxMs);
  const jitter = Math.random() * 0.5 * capped;
  return Math.round(capped + jitter);
}

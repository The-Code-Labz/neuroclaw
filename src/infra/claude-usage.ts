// src/infra/claude-usage.ts
import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger';
import { getAnthropicAuthStatus } from '../agent/anthropic-auth';
import type { ProviderLimits, LimitWindow } from './provider-limits';

const OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';
const DEFAULT_TIMEOUT_MS = 12_000;
const CACHE_TTL_MS = 60_000; // the usage endpoint itself is rate-limited

let cache: { at: number; value: ProviderLimits } | null = null;

/**
 * Drop the cached result so the next read hits the API.
 *
 * Called after an interactive sign-in (infra/claude-login.ts). Without it a
 * successful login would keep showing the cached *failure* for up to
 * CACHE_TTL_MS — a success that looks like it did nothing.
 */
export function invalidateClaudeUsageCache(): void {
  cache = null;
}

type Window = { utilization?: number | null; resets_at?: string | null } | null;
type UsageResponse = {
  five_hour?: Window;
  seven_day?: Window;
  seven_day_sonnet?: Window;
  seven_day_opus?: Window;
};

/**
 * Reads ONLY the bearer token. Expiry judgement is deliberately NOT done here —
 * it is delegated to getAnthropicAuthStatus() (src/agent/anthropic-auth.ts), the
 * single source of truth.
 *
 * History: this function used to carry its own copy of the expiry check against
 * `expiresAt` — the 8-HOUR access token, which the CLI silently auto-refreshes.
 * That made the Usage tab report "OAuth token expired — run `claude` to refresh"
 * roughly 3x/day on perfectly healthy auth (verified 2026-07-27: access token
 * stale by 2.8h while the refresh token still had 25.7 days). Duplicating the
 * check is exactly why the bug survived being fixed elsewhere — don't re-add it.
 */
function readClaudeOauthToken(): string | null {
  try {
    const f = path.join(os.homedir(), '.claude', '.credentials.json');
    if (!fs.existsSync(f)) return null;
    const parsed = JSON.parse(fs.readFileSync(f, 'utf-8')) as {
      claudeAiOauth?: { accessToken?: string };
    };
    // The CLI BLANKS these fields in place when the refresh token dies — it does
    // not delete the file (observed 2026-08-22: accessToken:'', refreshToken:'',
    // expiresAt:0, while scopes/subscriptionType survived). So an empty string is
    // the real "logged out" signal, not a missing file. Normalise it to null here
    // rather than relying on every caller's falsiness check.
    const t = parsed.claudeAiOauth?.accessToken?.trim();
    return t && t.length > 0 ? t : null;
  } catch {
    return null;
  }
}

/**
 * Component C's long-lived fallback (broker SHARED_CLAUDE_CODE_OAUTH_TOKEN →
 * CLAUDE_CODE_OAUTH_TOKEN, hydrated at boot). It is what keeps AGENTS running
 * across the ~28d interactive logout.
 *
 * Verified 2026-08-22 that the usage endpoint genuinely AUTHENTICATES it: a
 * garbage token returns 401, this one returns 429 rate_limit_error — i.e. it
 * gets past auth and is throttled, it is not rejected. So it is a legitimate
 * credential here and worth one request before declaring the panel dead.
 */
function readLongLivedFallbackToken(): string | null {
  const t = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  return t && t.length > 0 ? t : null;
}

const HEAL_BACKOFF_MS = 5 * 60_000;
let healInflight: Promise<boolean> | null = null;
let lastHealAt = 0;

/**
 * Repair a stale 8h access token instead of asking a human to type one command.
 *
 * This is a purely mechanical fix with zero judgement in it, so it should not
 * require a click. Guarded two ways: single-flight (one dashboard load fans out
 * several provider fetches at once, and provider-health polls independently), and
 * a backoff so a genuinely-dead session cannot spawn a subprocess on every request.
 *
 * Cost is bounded: at most one tiny haiku call per backoff window, and ZERO while
 * the token is fresh — the caller only reaches here when it is already stale.
 */
async function healStaleAccessToken(): Promise<boolean> {
  if (healInflight) return healInflight;                       // collapse concurrent callers
  if (Date.now() - lastHealAt < HEAL_BACKOFF_MS) return false; // recently tried and failed

  healInflight = (async () => {
    lastHealAt = Date.now();
    try {
      // Imported lazily: claude-cli pulls in the Agent SDK, the MCP server and db,
      // none of which this module should drag in just to read a usage endpoint.
      const { refreshClaudeCredentials } = await import('../providers/claude-cli');
      const r = await refreshClaudeCredentials();
      if (!r.ok) {
        logger.warn('claude-usage: access-token auto-heal failed', { error: r.error });
        return false;
      }
      logger.info('claude-usage: refreshed stale Claude access token');
      return true;
    } catch (err) {
      logger.warn('claude-usage: access-token auto-heal threw', { error: (err as Error).message });
      return false;
    }
  })();

  try {
    return await healInflight;
  } finally {
    healInflight = null;
  }
}

function toWindow(label: string, w: Window): LimitWindow | null {
  if (!w || w.utilization == null) return null;
  return {
    label,
    usedPercent: Math.min(100, Math.max(0, Math.round(w.utilization))),
    resetAt: w.resets_at ? Date.parse(w.resets_at) : undefined,
  };
}

export async function fetchClaudeUsage(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ProviderLimits> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;

  // Two credential sources, in descending fidelity:
  //   1. ~/.claude/.credentials.json — the interactive session. Reports real
  //      subscription windows, but dies at the ~28d refresh-token boundary.
  //   2. CLAUDE_CODE_OAUTH_TOKEN — the long-lived fallback (see above).
  //
  // Previously this returned a bare "No Claude OAuth token — run `claude` to log
  // in" the moment (1) went blank. That message was actively misleading: agents
  // were still running fine on (2), so it read as a total outage when only usage
  // REPORTING was down. Try (2) before failing, and if it also fails, say plainly
  // that agents are unaffected.
  const fallbackToken = readLongLivedFallbackToken();
  let token: string | null = readClaudeOauthToken();
  let usingFallback = false;

  if (token) {
    let auth = getAnthropicAuthStatus();

    // 8h access token past due but the session is still valid. TRANSIENT and repairable
    // with no human judgement involved, so repair it rather than surface a chore: drive
    // one CLI invocation, which refreshes the token and writes it back (verified
    // 2026-07-27 — stale 2.8h -> fresh in a single command, scopes and refresh token
    // untouched). Pointless once the refresh token itself is dead, so skip it then.
    if (auth.accessTokenStale && !auth.expired) {
      if (await healStaleAccessToken()) {
        token = readClaudeOauthToken() ?? token;
        auth  = getAnthropicAuthStatus();   // resolveAuth() re-reads the file — no cache to bust
      }
    }

    // Session dead (~28d boundary) or the heal did not take. A human must
    // eventually re-login — but do NOT fail while the fallback is armed.
    if (auth.expired || auth.accessTokenStale) {
      if (fallbackToken) {
        token = fallbackToken;
        usingFallback = true;
      } else if (auth.expired) {
        return {
          ok: false, provider: 'claude', windows: [],
          error: 'Session expired — run `claude auth login` to re-authenticate',
        };
      } else {
        const days = auth.daysUntilReauth;
        const suffix = days != null ? ` — session valid ${days}d, no re-login needed` : '';
        return {
          ok: false, provider: 'claude', windows: [],
          error: `Access token stale — auto-refresh did not take; run any \`claude\` command${suffix}`,
        };
      }
    }
  } else if (fallbackToken) {
    token = fallbackToken;
    usingFallback = true;
  }

  if (!token) {
    return {
      ok: false, provider: 'claude', windows: [],
      error: 'No Claude OAuth token — run `claude auth login` to sign in',
    };
  }

  const doFetch = (bearer: string) =>
    fetch(OAUTH_USAGE_URL, {
      headers: { Authorization: `Bearer ${bearer}`, 'anthropic-beta': OAUTH_BETA, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

  let res: Response;
  try {
    res = await doFetch(token);
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    logger.warn('claude-usage: fetch failed', { error: message });
    return { ok: false, provider: 'claude', windows: [], error: `Network error: ${message}` };
  }

  // On the fallback we are already past the interactive logout, so the useful
  // signal is NOT "you are broken" — it is "reporting is down, your agents are
  // not". Say that explicitly; the old wording sent people chasing an outage
  // that was not happening.
  const fallbackNote = ' — agents unaffected (running on the long-lived token); run `claude auth login` to restore reporting';

  if (res.status === 401 || res.status === 403) {
    // Our local staleness check already said this token looked fine (we only
    // get here when !auth.expired && !auth.accessTokenStale above), but
    // Anthropic rejected it live anyway. Observed cause: multiple concurrent
    // `claude` CLI subprocesses sharing one ~/.claude/.credentials.json with
    // no cross-process refresh lock — a refresh-token rotation from one
    // process can invalidate the access token another just read as "fresh".
    // Previously this branch just reported failure with zero visibility and
    // no retry, even though a forced refresh usually clears it immediately.
    if (!usingFallback) {
      logger.warn('claude-usage: live 401/403 despite local token looking fresh — forcing refresh + retry', {
        status: res.status,
      });
      if (await healStaleAccessToken()) {
        const fresh = readClaudeOauthToken();
        if (fresh) {
          try {
            const retryRes = await doFetch(fresh);
            if (retryRes.ok) {
              res = retryRes;
              token = fresh;
            } else {
              logger.warn('claude-usage: retry after forced refresh still failed', { status: retryRes.status });
            }
          } catch (err) {
            logger.warn('claude-usage: retry fetch after forced refresh threw', { error: (err as Error).message });
          }
        }
      }
    }
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false, provider: 'claude', windows: [],
      error: usingFallback
        ? `Usage reporting unavailable (${res.status})${fallbackNote}`
        : `Auth error (${res.status}) — token may be expired`,
    };
  }
  if (!res.ok) {
    return {
      ok: false, provider: 'claude', windows: [],
      error: usingFallback ? `Usage reporting unavailable (HTTP ${res.status})${fallbackNote}` : `HTTP ${res.status}`,
    };
  }

  let data: UsageResponse;
  try {
    data = (await res.json()) as UsageResponse;
  } catch {
    return { ok: false, provider: 'claude', windows: [], error: 'Failed to parse response JSON' };
  }

  const windows = [
    toWindow('5h', data.five_hour ?? null),
    toWindow('Weekly', data.seven_day ?? null),
    toWindow('Weekly (Sonnet)', data.seven_day_sonnet ?? null),
    toWindow('Weekly (Opus)', data.seven_day_opus ?? null),
  ].filter((w): w is LimitWindow => w !== null);

  const value: ProviderLimits = { ok: true, provider: 'claude', windows };
  cache = { at: Date.now(), value };
  return value;
}

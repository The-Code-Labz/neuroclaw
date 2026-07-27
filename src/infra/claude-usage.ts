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
    return parsed.claudeAiOauth?.accessToken ?? null;
  } catch {
    return null;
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

  const token = readClaudeOauthToken();
  if (!token) return { ok: false, provider: 'claude', windows: [], error: 'No Claude OAuth token — run `claude` to log in' };

  const auth = getAnthropicAuthStatus();

  // Refresh token dead (~28d boundary) → a human genuinely must re-login.
  if (auth.expired) {
    return {
      ok: false, provider: 'claude', windows: [],
      error: 'Session expired — run `claude auth login` to re-authenticate',
    };
  }

  // 8h access token past due but the session is still valid. This is TRANSIENT and
  // self-healing: any `claude` invocation refreshes it and writes it back (verified
  // 2026-07-27 — a single `claude --print` took the token from stale to fresh, scopes
  // and refresh token untouched). Say so, instead of implying the session died.
  if (auth.accessTokenStale) {
    const days = auth.daysUntilReauth;
    const suffix = days != null ? ` — session valid ${days}d, no re-login needed` : '';
    return {
      ok: false, provider: 'claude', windows: [],
      error: `Access token stale — run any \`claude\` command to refresh${suffix}`,
    };
  }

  let res: Response;
  try {
    res = await fetch(OAUTH_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': OAUTH_BETA, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    logger.warn('claude-usage: fetch failed', { error: message });
    return { ok: false, provider: 'claude', windows: [], error: `Network error: ${message}` };
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, provider: 'claude', windows: [], error: `Auth error (${res.status}) — token may be expired` };
  }
  if (!res.ok) return { ok: false, provider: 'claude', windows: [], error: `HTTP ${res.status}` };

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

import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger';

// ── Types ──────────────────────────────────────────────────────────────────

type CodexUsageResponse = {
  rate_limit?: {
    limit_reached?: boolean;
    primary_window?: {
      limit_window_seconds?: number;
      used_percent?: number;
      reset_at?: number;
      reset_after_seconds?: number;
    };
    secondary_window?: {
      limit_window_seconds?: number;
      used_percent?: number;
      reset_at?: number;
      reset_after_seconds?: number;
    };
  };
  plan_type?: string;
  credits?: { balance?: number | string | null };
};

export type CodexUsageWindow = {
  label: string;        // e.g. "3h", "Day", "Week"
  usedPercent: number;  // 0–100
  resetAt?: number;     // unix ms
};

export type CodexUsageSnapshot = {
  ok: boolean;
  provider: 'codex';
  windows: CodexUsageWindow[];
  plan?: string;         // e.g. "plus", "pro ($12.50)"
  error?: string;
  tokenExpired?: boolean;
};

// ── Helpers ────────────────────────────────────────────────────────────────

function clampPercent(n: number): number {
  return Math.min(100, Math.max(0, Math.round(n)));
}

// If the secondary reset_at is > 3 days after the primary, it's a weekly window.
const WEEKLY_RESET_GAP_SECONDS = 3 * 24 * 60 * 60;

function resolveSecondaryWindowLabel(params: {
  windowHours: number;
  secondaryResetAt?: number;
  primaryResetAt?: number;
}): string {
  if (params.windowHours >= 168) return 'Week';
  if (params.windowHours < 24) return `${params.windowHours}h`;
  if (
    typeof params.secondaryResetAt === 'number' &&
    typeof params.primaryResetAt === 'number' &&
    params.secondaryResetAt - params.primaryResetAt >= WEEKLY_RESET_GAP_SECONDS
  ) {
    return 'Week';
  }
  return 'Day';
}

export function codexAuthPath(): string {
  return path.join(os.homedir(), '.codex', 'auth.json');
}

function readCodexAuthToken(): string | null {
  try {
    const authFile = codexAuthPath();
    if (!fs.existsSync(authFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(authFile, 'utf-8')) as {
      tokens?: string | { access_token?: string } | null;
    };
    // tokens may be a raw string or an object with access_token
    if (typeof parsed.tokens === 'string') return parsed.tokens || null;
    if (typeof parsed.tokens === 'object' && parsed.tokens !== null) {
      // Blank-in-place is a real logged-out shape (Claude's CLI does exactly
      // this), so coerce '' to null rather than relying on incidental falsiness.
      return (parsed.tokens as { access_token?: string }).access_token || null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Cheap local read of "is there a credential on disk". Used by the login flow's
 * exit handler, which must trust the credential FILE rather than the CLI's exit
 * code — the whole point of the flow is that auth.json exists again.
 */
export function codexAuthState(): { ok: boolean; reason?: string } {
  const file = codexAuthPath();
  if (!fs.existsSync(file)) return { ok: false, reason: 'no auth.json' };
  return readCodexAuthToken()
    ? { ok: true }
    : { ok: false, reason: 'auth.json present but carries no access token' };
}

/**
 * A 401 body distinguishes two very different situations, and conflating them
 * sends the user down the wrong path:
 *   - token_revoked  → the token is still within its exp window but was
 *                      invalidated server-side. Only a fresh sign-in fixes it.
 *   - expired/other  → normal lifetime end.
 * Both need the button, but the wording should not claim "expired" when the
 * token demonstrably is not (verified live: exp ~18h out, code token_revoked).
 */
function describeAuthFailure(status: number, body: string): string {
  const lower = body.toLowerCase();
  if (lower.includes('token_revoked') || lower.includes('invalidated oauth token')) {
    return 'Session revoked (signed in elsewhere, or a new login was started) — sign in again';
  }
  if (lower.includes('expired')) return 'Session expired — sign in again';
  if (lower.includes('could not parse your authentication token')) {
    return 'Stored token rejected — sign in again';
  }
  return `Auth error (${status}) — sign in again`;
}

// ── Main fetcher ───────────────────────────────────────────────────────────

const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const DEFAULT_TIMEOUT_MS = 8_000;

export async function fetchCodexUsage(
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<CodexUsageSnapshot> {
  const token = readCodexAuthToken();

  if (!token) {
    return {
      ok: false,
      provider: 'codex',
      windows: [],
      error: 'Not signed in to Codex — sign in to restore usage reporting',
      tokenExpired: true,
    };
  }

  let res: Response;
  try {
    res = await fetch(WHAM_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    logger.warn('codex-usage: fetch failed', { error: message });
    return { ok: false, provider: 'codex', windows: [], error: `Network error: ${message}` };
  }

  // Read the body ONCE as text. res.json() would consume the stream and leave
  // nothing to diagnose with, which is exactly how a real failure surfaced as a
  // bare "Failed to parse response JSON" with no clue what actually came back.
  let body = '';
  try {
    body = await res.text();
  } catch { /* body unreadable; handled by the branches below */ }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      provider: 'codex',
      windows: [],
      error: describeAuthFailure(res.status, body),
      tokenExpired: true,
    };
  }

  if (!res.ok) {
    return { ok: false, provider: 'codex', windows: [], error: `HTTP ${res.status}` };
  }

  let data: CodexUsageResponse;
  try {
    data = JSON.parse(body) as CodexUsageResponse;
  } catch {
    // A 2xx that isn't JSON is almost always an interstitial (bot-wall/login
    // HTML) or an empty body. Say which, and include a snippet — an unqualified
    // parse error tells the user nothing they can act on.
    const snippet = body.trim().slice(0, 80).replace(/\s+/g, ' ');
    const looksHtml = /^\s*<(?:!doctype|html)/i.test(body);
    const detail = !body.trim()
      ? 'empty response body'
      : looksHtml
        ? 'received an HTML page instead of JSON (session interstitial?)'
        : `unexpected response: ${snippet}`;
    logger.warn('codex-usage: non-JSON 200', { contentType: res.headers.get('content-type'), snippet });
    return {
      ok: false,
      provider: 'codex',
      windows: [],
      error: `Usage reporting unavailable — ${detail}`,
    };
  }

  const windows: CodexUsageWindow[] = [];

  if (data.rate_limit?.primary_window) {
    const pw = data.rate_limit.primary_window;
    const windowHours = Math.round((pw.limit_window_seconds ?? 10800) / 3600);
    windows.push({
      label: `${windowHours}h`,
      usedPercent: clampPercent(pw.used_percent ?? 0),
      resetAt: pw.reset_at ? pw.reset_at * 1000 : undefined,
    });
  }

  if (data.rate_limit?.secondary_window) {
    const sw = data.rate_limit.secondary_window;
    const windowHours = Math.round((sw.limit_window_seconds ?? 86400) / 3600);
    const label = resolveSecondaryWindowLabel({
      windowHours,
      primaryResetAt: data.rate_limit?.primary_window?.reset_at,
      secondaryResetAt: sw.reset_at,
    });
    windows.push({
      label,
      usedPercent: clampPercent(sw.used_percent ?? 0),
      resetAt: sw.reset_at ? sw.reset_at * 1000 : undefined,
    });
  }

  // Build plan string — include credit balance if present
  let plan = data.plan_type;
  if (data.credits?.balance != null) {
    const balance =
      typeof data.credits.balance === 'number'
        ? data.credits.balance
        : parseFloat(String(data.credits.balance)) || 0;
    plan = plan ? `${plan} ($${balance.toFixed(2)})` : `$${balance.toFixed(2)}`;
  }

  return {
    ok: true,
    provider: 'codex',
    windows,
    ...(plan ? { plan } : {}),
  };
}

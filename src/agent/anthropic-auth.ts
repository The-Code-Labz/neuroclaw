import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../config';

interface CliCredentials {
  claudeAiOauth: {
    accessToken:            string;
    refreshToken:           string;
    expiresAt:              number;
    refreshTokenExpiresAt?: number;   // ~28d — the real logout boundary (may be absent in old files)
    scopes?:                string[];  // inference-only vs full — informational
    subscriptionType:       string;
    rateLimitTier:          string;
  };
}

const CREDENTIALS_PATH = path.join(os.homedir(), '.claude', '.credentials.json');

const DAY_MS = 86_400_000;

export type AnthropicAuthSource = 'api_key' | 'cli_oauth' | 'none';

export interface AnthropicAuthStatus {
  source:            AnthropicAuthSource;
  subscriptionType?: string;
  expiresAt?:        number;              // access token — 8h, silently auto-refreshed by the CLI
  refreshExpiresAt?: number;             // refresh token — ~28d, the boundary a human must re-login at
  expired?:          boolean;             // true ONLY when a human re-login is required (refresh token dead)
  accessTokenStale?: boolean;             // 8h token past due; CLI auto-refreshes — informational, NOT a logout
  daysUntilReauth?:  number | null;      // whole days until the refresh token expires (null if unknown)
  scopes?:           string[];            // OAuth scopes granted to the CLI credential
  /**
   * A long-lived (1-year) CLAUDE_CODE_OAUTH_TOKEN is present in the environment.
   * Verified 2026-07-26: healthy credentials take precedence, and the CLI only falls
   * through to this token once ~/.claude/.credentials.json can no longer refresh — so
   * this is a durability fallback, not an override. Reported so an operator can see the
   * safety net is armed BEFORE the monthly logout, and so silently-running-on-fallback
   * (which would end in a far worse surprise a year later) is visible, not invisible.
   */
  fallbackTokenPresent?: boolean;
}

/**
 * Pure status computation from a decoded credentials blob.
 * Extracted so the redefined `expired` semantics are unit-testable with synthetic inputs.
 *
 * `expired` means "a human must run `claude auth login` again" — it is keyed off the
 * ~28-day refresh token, NOT the 8-hour access token (which the CLI refreshes silently).
 * The old code keyed it off the 8h token, so it false-alarmed ~3×/day on healthy auth.
 */
export function computeCliAuthStatus(
  creds: CliCredentials['claudeAiOauth'],
  now: number = Date.now(),
): AnthropicAuthStatus {
  const refreshExpiresAt = creds.refreshTokenExpiresAt;
  const accessTokenStale = now > creds.expiresAt;

  // Fail toward the louder signal: if the file predates refreshTokenExpiresAt, fall back
  // to the old access-token check rather than silently report healthy.
  const expired = refreshExpiresAt != null
    ? now > refreshExpiresAt
    : now > creds.expiresAt;

  const daysUntilReauth = refreshExpiresAt != null
    ? Math.max(0, Math.floor((refreshExpiresAt - now) / DAY_MS))
    : null;

  return {
    source:           'cli_oauth',
    subscriptionType: creds.subscriptionType,
    expiresAt:        creds.expiresAt,
    refreshExpiresAt,
    expired,
    accessTokenStale,
    daysUntilReauth,
    scopes:           creds.scopes,
  };
}

function readCliCredentials(): CliCredentials['claudeAiOauth'] | null {
  try {
    const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as CliCredentials;
    return parsed.claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

export function resolveAuth(): { token: string; status: AnthropicAuthStatus } {
  // Read the env here rather than inside computeCliAuthStatus so that function stays
  // pure and unit-testable with synthetic credential blobs.
  const fallbackTokenPresent = !!process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim();

  if (config.anthropic.apiKey) {
    return { token: config.anthropic.apiKey, status: { source: 'api_key', fallbackTokenPresent } };
  }
  const cliCreds = readCliCredentials();
  if (cliCreds?.accessToken) {
    return {
      token:  cliCreds.accessToken,
      status: { ...computeCliAuthStatus(cliCreds), fallbackTokenPresent },
    };
  }
  return { token: '', status: { source: 'none', fallbackTokenPresent } };
}

export function getAnthropicAuthStatus(): AnthropicAuthStatus {
  return resolveAuth().status;
}

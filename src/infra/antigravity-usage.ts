// src/infra/antigravity-usage.ts
// Antigravity subscription quota — the two weekly pools agy actually meters.
//
// WHY NOT THE HTTP API: this used to POST cloudcode-pa.googleapis.com
// /v1internal:retrieveUserQuota, but that is *Gemini Code Assist* — a different
// product. Verified live 2026-07-29: it returns 4 stale buckets
// (gemini-2.5-flash, 2.5-flash-lite, 2.5-pro, 3.1-flash-lite), none of which
// appear in `agy models`, and every one reports remainingFraction: 1. So the
// tile rendered "0% used" forever for models you cannot even select, and showed
// nothing at all for Claude/GPT. It also depended on ANTIGRAVITY_OAUTH_CLIENT_ID
// /_SECRET, whose absence produced a permanent "OAuth refresh failed" false alarm.
//
// Antigravity's own quota lives behind FetchQuotaStatus on businessaicode
// .googleapis.com and arrives over a TLS gRPC gateway straight into TUI memory:
// the values are never logged (even at CODEIUM_VMODULE=quota_manager=3) and the
// CLI's two loopback ports 400 on every quota path. The only readable surface is
// the TUI itself, so we drive `/usage` in tmux and parse the pane — the same
// pattern already shipped for the Grok CLI. Verified live 2026-07-29 (agy 1.1.8):
//
//   GEMINI MODELS
//     Models within this group: Gemini Flash, Gemini Pro
//     Weekly Limit
//       [████████████████████████████████████████████████░░] 96.97%
//       97% remaining · Refreshes in 167h 38m
//   CLAUDE AND GPT MODELS
//     Models within this group: Claude Opus, Claude Sonnet, GPT-OSS
//     Weekly Limit
//       [█████████████████████████░░░░░░░░░░░░░░░░░░░░░░░░░] 50.24%
//       50% remaining · Refreshes in 118h 5m
//
// NOTE the percentage is REMAINING, not used (the "N% remaining" line below the
// bar is the rounded confirmation) — so usedPercent = 100 - value.
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger';
import { resolveCliBinary } from '../providers/antigravity';
import type { ProviderLimits, LimitWindow } from './provider-limits';

const pexec = promisify(execFile);

const CACHE_TTL_MS = 15 * 60_000; // weekly windows barely move; poll gently
const DEFAULT_TIMEOUT_MS = 75_000; // agy TUI boot is ~15-20s, then the overlay
const SESSION = 'nc-agy-usage';

let cache: { at: number; value: ProviderLimits } | null = null;
let inflight: Promise<ProviderLimits> | null = null;

function tokenFilePath(): string {
  return process.env.ANTIGRAVITY_OAUTH_TOKEN_FILE?.trim()
    || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function tmux(args: string[], timeoutMs = 8_000): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await pexec('tmux', args, { timeout: timeoutMs });
    return { ok: true, out: stdout ?? '' };
  } catch (err) {
    return { ok: false, out: (err as { stdout?: string }).stdout ?? '' };
  }
}

/** Fail fast when agy has never been signed in — otherwise the TUI just sits at a login prompt. */
function authState(): { ok: boolean; error?: string } {
  if (!fs.existsSync(tokenFilePath())) {
    return { ok: false, error: 'Antigravity signed out — run `agy` once to sign in with Google' };
  }
  return { ok: true };
}

// "GEMINI MODELS" -> "Gemini" ; "CLAUDE AND GPT MODELS" -> "Claude & GPT"
function prettyGroup(raw: string): string {
  return raw
    .replace(/\s*MODELS\s*$/i, '')
    .trim()
    .split(/\s+/)
    .map(w => (w === 'AND' ? '&' : w.length <= 3 ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(' ');
}

export interface AntigravityQuotaParse {
  windows: LimitWindow[];
  plan?: string;
  note?: string;
}

/**
 * Parse the `/usage` overlay out of a captured tmux pane.
 * Exported for unit testing — the pane text is the only contract we have.
 */
export function parseAntigravityUsagePane(pane: string, now = Date.now()): AntigravityQuotaParse {
  const lines = pane.split('\n').map(l => l.replace(/\s+$/, ''));
  const windows: LimitWindow[] = [];
  const members: string[] = [];
  let plan: string | undefined;

  for (const line of lines) {
    // Banner: "user@example.com (Antigravity Starter Quota)"
    if (!plan) {
      const m = line.match(/\(([^)]*Quota)\)/i);
      if (m) plan = m[1].trim();
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].trim().match(/^([A-Z][A-Z0-9 &]*MODELS)$/);
    if (!header) continue;
    const label = prettyGroup(header[1]);

    // Scan the group body until the next group header (or a bounded lookahead).
    let remaining: number | undefined;
    let resetAt: number | undefined;
    let groupMembers: string | undefined;
    for (let j = i + 1; j < lines.length && j < i + 12; j++) {
      const body = lines[j].trim();
      if (/^[A-Z][A-Z0-9 &]*MODELS$/.test(body)) break; // next group

      if (groupMembers === undefined) {
        const mm = body.match(/^Models within this group:\s*(.+)$/i);
        if (mm) groupMembers = mm[1].trim();
      }
      if (remaining === undefined) {
        // The bar line carries the precise value: "[████░░] 96.97%"
        const pm = body.match(/([\d.]+)\s*%/);
        if (pm) {
          const v = parseFloat(pm[1]);
          if (Number.isFinite(v)) remaining = v;
        }
      }
      if (resetAt === undefined) {
        const rm = body.match(/Refreshes in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
        if (rm && (rm[1] || rm[2] || rm[3])) {
          const d = parseInt(rm[1] ?? '0', 10);
          const h = parseInt(rm[2] ?? '0', 10);
          const mnt = parseInt(rm[3] ?? '0', 10);
          resetAt = now + ((d * 24 + h) * 3600 + mnt * 60) * 1000;
        }
      }
    }

    if (remaining === undefined) continue; // header without a readable bar — skip
    windows.push({
      label,
      usedPercent: Math.min(100, Math.max(0, Math.round(100 - remaining))),
      resetAt,
    });
    if (groupMembers) members.push(`${label}: ${groupMembers}`);
  }

  return { windows, plan, note: members.length ? members.join(' · ') : undefined };
}

/**
 * Drive `/usage` in a throwaway tmux agy session and parse the quota overlay.
 * Cached for CACHE_TTL_MS; concurrent callers collapse onto one PTY drive.
 */
export async function fetchAntigravityUsage(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ProviderLimits> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  if (inflight) return inflight;
  inflight = (async (): Promise<ProviderLimits> => {
    const auth = authState();
    if (!auth.ok) return { ok: false, provider: 'antigravity', windows: [], error: auth.error };

    const bin = resolveCliBinary();
    if (!bin) {
      return { ok: false, provider: 'antigravity', windows: [], error: 'agy binary not found — install the Antigravity CLI' };
    }

    const deadline = Date.now() + timeoutMs;
    await tmux(['kill-session', '-t', SESSION]); // best-effort cleanup

    const started = await tmux(['new-session', '-d', '-s', SESSION, '-x', '200', '-y', '50', bin]);
    if (!started.ok) {
      return { ok: false, provider: 'antigravity', windows: [], error: 'could not start tmux agy session' };
    }

    try {
      // 1) Wait for the TUI banner, then let it settle before sending keys.
      let booted = false;
      while (Date.now() < deadline) {
        const pane = await tmux(['capture-pane', '-pt', SESSION]);
        if (pane.ok && /Antigravity CLI|Models & Quota|^\s*>\s*$/m.test(pane.out)) { booted = true; break; }
        await sleep(1_000);
      }
      if (!booted) return { ok: false, provider: 'antigravity', windows: [], error: 'agy TUI did not boot in time' };
      await sleep(3_000);

      // 2) Open the quota overlay.
      await tmux(['send-keys', '-t', SESSION, '/usage', 'Enter']);

      // 3) Poll the pane until both groups render.
      let lastPane = '';
      while (Date.now() < deadline) {
        await sleep(1_500);
        const pane = await tmux(['capture-pane', '-pt', SESSION]);
        if (!pane.ok) continue;
        lastPane = pane.out;
        const parsed = parseAntigravityUsagePane(lastPane);
        if (parsed.windows.length > 0) {
          const value: ProviderLimits = { ok: true, provider: 'antigravity', windows: parsed.windows };
          if (parsed.plan) (value as { plan?: string }).plan = parsed.plan;
          if (parsed.note) value.note = parsed.note;
          cache = { at: Date.now(), value };
          return value;
        }
      }

      // Distinguish "signed out" from "slow" so the tile says something useful.
      if (/sign in|log in|authenticate|login/i.test(lastPane)) {
        return { ok: false, provider: 'antigravity', windows: [], error: 'Antigravity signed out — run `agy` once to sign in with Google' };
      }
      return { ok: false, provider: 'antigravity', windows: [], error: 'timed out reading the /usage overlay' };
    } catch (err) {
      logger.warn('antigravity-usage: drive failed', { error: (err as Error).message });
      return { ok: false, provider: 'antigravity', windows: [], error: (err as Error).message };
    } finally {
      await tmux(['kill-session', '-t', SESSION]);
    }
  })();

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

let warmTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Keep the cache hot. A cold PTY drive is 30-45s but the dashboard aborts every
 * request at 10s (NC_API FETCH_TIMEOUT_MS), so an on-demand cold call is
 * *guaranteed* to render "fetch failed" — exactly the bug this pattern hit on
 * the Grok tile. Warming out-of-band under the TTL keeps the endpoint <5ms.
 * No-op when signed out or agy isn't installed, so it's safe to always call.
 */
export function startAntigravityUsageWarmer(): void {
  if (warmTimer) return;
  if (!authState().ok || !resolveCliBinary()) return;
  const warm = () => {
    fetchAntigravityUsage().then(
      r => { if (!r.ok) logger.debug('antigravity-usage warmer: not ready', { error: r.error }); },
      err => logger.debug('antigravity-usage warmer: failed', { error: (err as Error).message }),
    );
  };
  setTimeout(warm, 12_000);                   // let boot settle, then prime
  warmTimer = setInterval(warm, 14 * 60_000); // refresh before the 15-min TTL lapses
  warmTimer.unref?.();
  logger.info('antigravity-usage: cache warmer started (prime in 12s, refresh every 14m)');
}

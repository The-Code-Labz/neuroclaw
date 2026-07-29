// src/infra/grok-login.ts
// Headless device-code login for the Grok CLI (SuperGrok subscription).
//
// WHY A DEDICATED FLOW (and not an auto-heal like Claude's):
// Claude's usage panel self-heals because its 8h access token is *stale*, not
// dead — a valid 28d refresh token just needs poking. A Grok logout is terminal:
// when xAI rejects the refresh token the CLI logs `auth.permanent_failure.set`
// and DELETES ~/.grok/auth.json outright ("disk_mutation: file deleted"). There
// is nothing left to refresh, so re-auth *requires* a human approving in a
// browser. No code can substitute for that — hence a button, not a healer.
//
// The good news: `grok login --device-auth` needs no PTY. As a plain subprocess
// it prints an authorize URL, then polls and self-completes on approval — so no
// tmux, no terminal scraping, and no paste-back (the user_code is embedded in
// the URL). Verified live 2026-07-28.
//
// GOTCHAS (both verified live, both would have silently broken this):
//   1. The CLI writes the URL block to **stderr**. stdout is empty for the
//      entire flow — reading stdout alone hangs forever with no URL.
//   2. Output carries ANSI colour codes, so match on the URL shape, not on
//      surrounding prose.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger';
import { grokAuthState } from './grok-usage';

// Device codes are short-lived upstream; bound our own flow just under that so
// a stale pending state can't wedge the button.
const FLOW_TTL_MS = 10 * 60_000;
// How long to wait for the CLI to emit its authorize URL before calling it dead.
const URL_WAIT_MS = 20_000;

export type GrokLoginStatus = 'idle' | 'pending' | 'complete' | 'failed' | 'expired';

export type GrokLoginState = {
  status: GrokLoginStatus;
  url?: string;
  code?: string;
  error?: string;
  startedAt?: number;
  expiresAt?: number;
};

type Flow = {
  status: GrokLoginStatus;
  url?: string;
  code?: string;
  error?: string;
  startedAt: number;
  expiresAt: number;
  child?: ReturnType<typeof spawn>;
  timer?: ReturnType<typeof setTimeout>;
};

let current: Flow | null = null;

function grokBin(): string {
  return process.env.GROK_CLI_BIN?.trim() || path.join(os.homedir(), '.grok', 'bin', 'grok');
}

// Matches the CLI's authorize line and captures the user_code in one shot:
//   https://accounts.x.ai/oauth2/device?user_code=WV3B-B9QN
const DEVICE_URL_RE = /(https:\/\/\S*accounts\.x\.ai\/oauth2\/device\?user_code=([A-Za-z0-9-]+))/;

function isLive(f: Flow | null): f is Flow {
  return !!f && f.status === 'pending' && Date.now() < f.expiresAt;
}

function finish(f: Flow, status: GrokLoginStatus, error?: string): void {
  if (f.status !== 'pending') return; // first terminal state wins
  f.status = status;
  if (error) f.error = error;
  if (f.timer) { clearTimeout(f.timer); f.timer = undefined; }
  try { f.child?.kill(); } catch { /* already gone */ }
  f.child = undefined;
}

/**
 * Public view of the current flow. Lazily ages a pending flow past its TTL so a
 * caller that never polls can't leave the button stuck on "pending" forever.
 */
export function getGrokLoginState(): GrokLoginState {
  const f = current;
  if (!f) return { status: 'idle' };
  if (f.status === 'pending' && Date.now() >= f.expiresAt) {
    finish(f, 'expired', 'device code expired — start again');
  }
  return {
    status: f.status,
    url: f.url,
    code: f.code,
    error: f.error,
    startedAt: f.startedAt,
    expiresAt: f.expiresAt,
  };
}

/**
 * Start (or rejoin) a device-code login. Single-flight: a second call while a
 * flow is live returns the *same* URL rather than spawning a competing login —
 * a double-clicked button must not orphan a half-finished device flow.
 */
export async function startGrokLogin(): Promise<GrokLoginState> {
  if (isLive(current)) return getGrokLoginState(); // rejoin, don't duplicate

  const bin = grokBin();
  if (!fs.existsSync(bin)) {
    return { status: 'failed', error: 'Grok CLI binary not found (~/.grok/bin/grok)' };
  }

  const startedAt = Date.now();
  const flow: Flow = { status: 'pending', startedAt, expiresAt: startedAt + FLOW_TTL_MS };
  current = flow;

  const child = spawn(bin, ['login', '--device-auth'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  flow.child = child;

  // Hard stop at TTL so an unapproved flow can never linger as a live child.
  flow.timer = setTimeout(() => finish(flow, 'expired', 'device code expired — start again'), FLOW_TTL_MS);
  flow.timer.unref?.();

  return await new Promise<GrokLoginState>((resolve) => {
    let settled = false;
    let buf = '';
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve(getGrokLoginState());
    };

    const onChunk = (chunk: Buffer) => {
      // GOTCHA #1: the URL arrives on stderr. We watch both streams anyway so a
      // future CLI version that moves it to stdout doesn't silently break us.
      buf += chunk.toString();
      if (flow.url) return;
      const m = buf.match(DEVICE_URL_RE);
      if (m) {
        flow.url = m[1];
        flow.code = m[2];
        logger.info('grok-login: device code issued');
        settle(); // hand the URL back immediately; child keeps polling
      }
    };
    child.stderr?.on('data', onChunk);
    child.stdout?.on('data', onChunk);

    child.on('error', (err) => {
      finish(flow, 'failed', `could not start grok login: ${err.message}`);
      settle();
    });

    child.on('exit', (code) => {
      // Exit only means "the CLI stopped". Trust the credential file, not the
      // status code: the whole point of the flow is that auth.json exists again.
      if (code === 0 && grokAuthState().ok) {
        finish(flow, 'complete');
        logger.info('grok-login: authenticated');
        // The usage warmer no-ops at boot when logged out, so prime it now —
        // otherwise the first panel read pays a cold 15-40s PTY drive and the
        // client's 10s fetch aborts, showing a failure right after a success.
        import('./grok-usage')
          .then(m => m.startGrokUsageWarmer())
          .catch(() => { /* warmer is best-effort */ });
      } else if (flow.status === 'pending') {
        const tail = buf.trim().split('\n').filter(Boolean).pop()?.slice(0, 200);
        finish(flow, 'failed', tail || `grok login exited with code ${code}`);
      }
      settle(); // covers an exit that beats the URL (e.g. instant failure)
    });

    // No URL in a reasonable window => something is wrong; don't hang the caller.
    const guard = setTimeout(() => {
      if (settled) return;
      finish(flow, 'failed', 'timed out waiting for the authorize URL');
      settle();
    }, URL_WAIT_MS);
    guard.unref?.();
  });
}

/** Abandon a pending flow (safe: an unapproved device code just expires upstream). */
export function cancelGrokLogin(): GrokLoginState {
  if (current && current.status === 'pending') finish(current, 'idle');
  return getGrokLoginState();
}

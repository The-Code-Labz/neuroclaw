// src/infra/codex-login.ts
// Headless device-code login for the Codex CLI (ChatGPT subscription).
//
// WHY A BUTTON (and not an auto-heal like Claude's):
// Claude's panel self-heals because its short access token is merely *stale* —
// a live refresh token just needs poking. Codex has a refresh_token on disk but
// nothing local consumes it on demand: `codex login status` reports "Logged in"
// without touching the file (verified — auth.json hash unchanged), so the
// dashboard cannot refresh on the panel's behalf. When the stored token stops
// being accepted, a human browser approval is the only way back.
//
// ⚠️ STARTING THIS FLOW IS DESTRUCTIVE AND IRREVERSIBLE. Verified live 2026-09-21:
//   1. `codex login --device-auth` DELETES ~/.codex/auth.json the moment it
//      starts — before any code is approved.
//   2. Worse, it also REVOKES the previous session server-side. Restoring the
//      byte-identical auth.json afterwards still returns
//      401 {"code":"token_revoked","message":"Encountered invalidated oauth
//      token for user"} — on a token whose `exp` was still ~18h away.
// So a backup/restore strategy does NOT work, and an abandoned flow does not
// leave you where you started: it leaves you logged out. That is why the tile
// confirms before starting (see `confirm` in the page-usage provider config) —
// a transient panel error must not tempt a click that nukes a working session.
//
// The flow itself needs no PTY. As a plain subprocess it prints a static
// authorize URL plus a separate one-time code, then polls and self-completes on
// approval — so no tmux, no terminal scraping, and no paste-back.
//
// GOTCHAS (verified live, each would have silently broken this):
//   1. Codex writes the block to **stdout** — the inverse of grok-login.ts,
//      which uses stderr. Both streams are watched either way.
//   2. Output is ANSI-coloured (`\x1b[94m…\x1b[0m`) and the code sits on its own
//      line, so strip ANSI *first* and match on the cleaned text.
//   3. Unlike Grok, the code is NOT embedded in the URL — the URL is static
//      (auth.openai.com/codex/device) and the user types the code there. Both
//      values must reach the UI or the flow is uncompletable.
import { spawn } from 'child_process';
import fs from 'fs';
import { logger } from '../utils/logger';
import { codexAuthState } from './codex-usage';

// The CLI states "expires in 15 minutes"; bound our own flow just under that so
// a stale pending state can't wedge the button past the code's real lifetime.
const FLOW_TTL_MS = 14 * 60_000;
// How long to wait for the CLI to emit its authorize block before calling it dead.
const URL_WAIT_MS = 20_000;

export type CodexLoginStatus = 'idle' | 'pending' | 'complete' | 'failed' | 'expired';

export type CodexLoginState = {
  status: CodexLoginStatus;
  url?: string;
  code?: string;
  error?: string;
  startedAt?: number;
  expiresAt?: number;
};

type Flow = {
  status: CodexLoginStatus;
  url?: string;
  code?: string;
  error?: string;
  startedAt: number;
  expiresAt: number;
  child?: ReturnType<typeof spawn>;
  timer?: ReturnType<typeof setTimeout>;
};

let current: Flow | null = null;

function codexBin(): string {
  return process.env.CODEX_CLI_BIN?.trim() || 'codex';
}

// GOTCHA #2: strip ANSI before matching — the URL and code are both wrapped in
// colour escapes, so naive prose-adjacent patterns miss them.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const DEVICE_URL_RE = /https:\/\/auth\.openai\.com\/codex\/device\S*/;
// Anchor to the CLI's own prose so we capture the one-time code rather than any
// dash-separated token that happens to appear in the banner.
const CODE_ANCHORED_RE = /one-time code[^\n]*\n\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})/i;
const CODE_LOOSE_RE = /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$/m;

function isLive(f: Flow | null): f is Flow {
  return !!f && f.status === 'pending' && Date.now() < f.expiresAt;
}

function finish(f: Flow, status: CodexLoginStatus, error?: string): void {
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
export function getCodexLoginState(): CodexLoginState {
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
 * flow is live returns the *same* URL and code rather than spawning a competing
 * login. That matters more here than elsewhere — each spawn revokes the session
 * again, so a double-clicked button must never start a second flow.
 */
export async function startCodexLogin(): Promise<CodexLoginState> {
  if (isLive(current)) return getCodexLoginState(); // rejoin, don't duplicate

  const startedAt = Date.now();
  const flow: Flow = { status: 'pending', startedAt, expiresAt: startedAt + FLOW_TTL_MS };
  current = flow;

  // Strip any ambient key so the CLI can't consider itself already authenticated
  // and skip writing the credential this flow exists to restore. Delete the keys
  // rather than assigning undefined — a spawn env can stringify that to
  // "undefined", which is a *present* value and worse than absent.
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.OPENAI_API_KEY;
  delete childEnv.CODEX_ACCESS_TOKEN;

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(codexBin(), ['login', '--device-auth'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });
  } catch (err) {
    finish(flow, 'failed', `could not start codex login: ${(err as Error).message}`);
    return getCodexLoginState();
  }
  flow.child = child;

  // Hard stop at TTL so an unapproved flow can never linger as a live child.
  flow.timer = setTimeout(() => finish(flow, 'expired', 'device code expired — start again'), FLOW_TTL_MS);
  flow.timer.unref?.();

  return await new Promise<CodexLoginState>((resolve) => {
    let settled = false;
    let buf = '';
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve(getCodexLoginState());
    };

    const onChunk = (chunk: Buffer) => {
      // GOTCHA #1: the block arrives on stdout (Grok uses stderr). Watch both so
      // a future CLI version that moves it can't silently break us.
      buf += chunk.toString();
      if (flow.url && flow.code) return;
      const clean = buf.replace(ANSI_RE, '');

      if (!flow.url) {
        const m = clean.match(DEVICE_URL_RE);
        if (m) flow.url = m[0];
      }
      if (!flow.code) {
        const m = clean.match(CODE_ANCHORED_RE) ?? clean.match(CODE_LOOSE_RE);
        if (m) flow.code = m[1];
      }
      // GOTCHA #3: the URL alone is useless — it's static, and the user needs the
      // code to type into it. Only hand back once BOTH are known.
      if (flow.url && flow.code) {
        logger.info('codex-login: device code issued');
        settle(); // child keeps polling in the background
      }
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.on('error', (err) => {
      finish(flow, 'failed', `could not start codex login: ${err.message}`);
      settle();
    });

    child.on('exit', (code) => {
      // Exit only means "the CLI stopped". Trust the credential FILE, not the
      // status code: the point of the flow is that auth.json exists again.
      if (codexAuthState().ok) {
        finish(flow, 'complete');
        logger.info('codex-login: authenticated');
      } else if (flow.status === 'pending') {
        const tail = buf.replace(ANSI_RE, '').trim().split('\n').filter(Boolean).pop()?.slice(0, 200);
        finish(flow, 'failed', tail || `codex login exited with code ${code}`);
      }
      settle(); // covers an exit that beats the URL (e.g. instant failure)
    });

    // No authorize block in a reasonable window => something is wrong; don't
    // hang the caller behind a child that may never print.
    const guard = setTimeout(() => {
      if (settled) return;
      finish(flow, 'failed', 'timed out waiting for the authorize code');
      settle();
    }, URL_WAIT_MS);
    guard.unref?.();
  });
}

/**
 * Abandon a pending flow.
 *
 * NOTE: unlike Grok's, this does NOT restore the previous state — the session
 * was already revoked server-side the instant the flow started (see the header).
 * Cancelling only stops the child; completing the sign-in is still the only way
 * back to a working credential. Surfaced as an explicit error so the tile says
 * so rather than quietly returning to "idle" and implying nothing happened.
 */
export function cancelCodexLogin(): CodexLoginState {
  if (current && current.status === 'pending') {
    const stillAuthed = codexAuthState().ok;
    finish(current, 'failed',
      stillAuthed
        ? 'sign-in cancelled'
        : 'sign-in cancelled — Codex is now signed out; start again to restore access');
  }
  return getCodexLoginState();
}

/** True when a credential is present on disk (cheap; no network). */
export function isCodexSignedIn(): boolean {
  return codexAuthState().ok;
}

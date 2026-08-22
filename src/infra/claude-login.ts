// src/infra/claude-login.ts
// Headless browser login for the Claude CLI (Anthropic subscription).
//
// WHY THIS EXISTS, GIVEN AGENTS ALREADY SURVIVE A LOGOUT:
// Component C (broker SHARED_CLAUDE_CODE_OAUTH_TOKEN -> CLAUDE_CODE_OAUTH_TOKEN,
// a 1-year setup-token) keeps every AGENT running straight through the ~28d
// refresh-token expiry. That is proven and unchanged by this module.
//
// The *usage panel* is the gap. It reads ~/.claude/.credentials.json directly,
// and the long-lived token cannot substitute: the reporting endpoint
// authenticates it but then persistently rate-limits it. Verified 2026-08-22
// with a discriminator, three attempts, spaced:
//     deliberately-invalid token -> HTTP 401   (auth genuinely rejected)
//     real long-lived token      -> HTTP 429   (auth passed, then throttled)
// So the token is a valid credential there, just permanently throttled — no
// amount of retrying makes it report. Restoring the panel requires real
// interactive credentials, i.e. a human approving in a browser.
//
// WHY NO PTY (this is the important one):
// An earlier design assumed this needed tmux, which dragged in two blocking
// bugs (the REPL-chevron wait never fires for a non-REPL flow; the interactive
// reaper kills zero-activity panes). Both are moot: `claude auth login` works as
// a PLAIN SUBPROCESS. Verified live 2026-08-22 — URL emitted in 901ms, and a
// code written to a *piped* stdin is consumed and acted on. No TTY required.
//
// GOTCHAS (each verified live; each would have silently broken this):
//   1. Claude emits the authorize URL on **stdout** — the INVERSE of the sibling
//      grok-login.ts, where it is stderr. Both streams are watched so neither
//      module is wrong when a CLI moves it.
//   2. Unlike Grok's device flow, this does NOT self-complete: the CLI blocks on
//      "Paste code here if prompted >" and needs the code written back to stdin.
//      Hence submitClaudeLoginCode() — a step the Grok button has no equivalent of.
//   3. CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY are stripped from the child.
//      Leaving them risks the CLI treating itself as already authenticated and
//      never writing the credentials file this flow exists to restore.
//   4. Exit code is NOT trusted as success. The credential file is the contract
//      (same discipline as grok-login) — a bogus code exits 1 with
//      "Login failed: Request failed with status code 400".
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger';
import { getAnthropicAuthStatus } from '../agent/anthropic-auth';

// OAuth authorization codes are short-lived upstream; bound our own flow just
// under that so an abandoned attempt can't wedge the button indefinitely.
const FLOW_TTL_MS = 10 * 60_000;
// How long to wait for the CLI to emit its authorize URL before calling it dead.
const URL_WAIT_MS = 20_000;
// How long to wait after submitting the code before giving up on the exchange.
const EXCHANGE_WAIT_MS = 45_000;

export type ClaudeLoginStatus = 'idle' | 'pending' | 'exchanging' | 'complete' | 'failed' | 'expired';

export type ClaudeLoginState = {
  status: ClaudeLoginStatus;
  url?: string;
  /** True once the CLI is blocked on its paste prompt and will accept a code. */
  awaitingCode?: boolean;
  error?: string;
  startedAt?: number;
  expiresAt?: number;
};

type Flow = {
  status: ClaudeLoginStatus;
  url?: string;
  awaitingCode?: boolean;
  error?: string;
  startedAt: number;
  expiresAt: number;
  child?: ReturnType<typeof spawn>;
  timer?: ReturnType<typeof setTimeout>;
  buf: string;
};

let current: Flow | null = null;

function claudeBin(): string {
  return process.env.CLAUDE_CLI_BIN?.trim() || path.join(os.homedir(), '.local', 'bin', 'claude');
}

// Matches the CLI's authorize line, e.g.
//   https://claude.com/cai/oauth/authorize?code=true&client_id=...&scope=...
const AUTH_URL_RE = /(https:\/\/\S*claude\.com\/\S*oauth\/authorize\?\S+)/;
// The CLI's paste prompt: "Paste code here if prompted > "
const PASTE_PROMPT_RE = /paste code here/i;

function strip(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

/**
 * The CLI's paste prompt has no trailing newline, so the error it prints lands
 * on the SAME line ("Paste code here if prompted > Login failed: ..."). Drop the
 * prompt so the tile shows the actual reason, not our own prompt echoed back.
 */
function lastMeaningfulLine(buf: string): string | undefined {
  return strip(buf)
    .split('\n')
    .map(l => l.replace(PASTE_PROMPT_RE_PREFIX, '').trim())
    .filter(Boolean)
    .pop()
    ?.slice(0, 200);
}
const PASTE_PROMPT_RE_PREFIX = /^.*paste code here[^>]*>\s*/i;

function isLive(f: Flow | null): f is Flow {
  return !!f && (f.status === 'pending' || f.status === 'exchanging') && Date.now() < f.expiresAt;
}

/** Refresh token alive again == the human re-login actually landed. */
function credentialsRestored(): boolean {
  try {
    const st = getAnthropicAuthStatus();
    return st.source === 'cli_oauth' && st.expired !== true;
  } catch {
    return false;
  }
}

function finish(f: Flow, status: ClaudeLoginStatus, error?: string): void {
  if (f.status !== 'pending' && f.status !== 'exchanging') return; // first terminal state wins
  f.status = status;
  f.awaitingCode = false;
  if (error) f.error = error;
  if (f.timer) { clearTimeout(f.timer); f.timer = undefined; }
  try { f.child?.kill(); } catch { /* already gone */ }
  f.child = undefined;
}

/**
 * Public view of the current flow. Lazily ages a live flow past its TTL so a
 * caller that never polls can't leave the button stuck on "pending" forever.
 */
export function getClaudeLoginState(): ClaudeLoginState {
  const f = current;
  if (!f) return { status: 'idle' };
  if ((f.status === 'pending' || f.status === 'exchanging') && Date.now() >= f.expiresAt) {
    finish(f, 'expired', 'authorization code expired — start again');
  }
  return {
    status: f.status,
    url: f.url,
    awaitingCode: f.awaitingCode,
    error: f.error,
    startedAt: f.startedAt,
    expiresAt: f.expiresAt,
  };
}

/**
 * Start (or rejoin) an interactive login. Single-flight: a second call while a
 * flow is live returns the *same* URL rather than spawning a competing login.
 * Two concurrent `claude auth login` children would race to write the same
 * credentials file, and the loser's PKCE verifier would be orphaned.
 */
export async function startClaudeLogin(): Promise<ClaudeLoginState> {
  if (isLive(current)) return getClaudeLoginState(); // rejoin, don't duplicate

  const bin = claudeBin();
  if (!fs.existsSync(bin)) {
    return { status: 'failed', error: 'Claude CLI binary not found (~/.local/bin/claude)' };
  }

  const startedAt = Date.now();
  const flow: Flow = { status: 'pending', startedAt, expiresAt: startedAt + FLOW_TTL_MS, buf: '' };
  current = flow;

  // GOTCHA #3: strip pre-existing credentials so the CLI actually performs the
  // interactive exchange instead of short-circuiting on an env token.
  const env = { ...process.env };
  delete (env as NodeJS.ProcessEnv).CLAUDE_CODE_OAUTH_TOKEN;
  delete (env as NodeJS.ProcessEnv).ANTHROPIC_API_KEY;

  const child = spawn(bin, ['auth', 'login'], {
    stdio: ['pipe', 'pipe', 'pipe'], // stdin piped: the code is written back here
    env,
  });
  flow.child = child;

  flow.timer = setTimeout(
    () => finish(flow, 'expired', 'authorization code expired — start again'),
    FLOW_TTL_MS,
  );
  flow.timer.unref?.();

  return await new Promise<ClaudeLoginState>((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve(getClaudeLoginState());
    };

    // GOTCHA #1: Claude puts the URL on stdout (Grok uses stderr). Watch both.
    const onChunk = (chunk: Buffer) => {
      flow.buf += chunk.toString();
      const clean = strip(flow.buf);
      if (!flow.url) {
        const m = clean.match(AUTH_URL_RE);
        if (m) {
          flow.url = m[1];
          logger.info('claude-login: authorize URL issued');
        }
      }
      if (!flow.awaitingCode && PASTE_PROMPT_RE.test(clean)) flow.awaitingCode = true;
      // Hand back as soon as the user has something actionable.
      if (flow.url) settle();
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.on('error', (err) => {
      finish(flow, 'failed', `could not start claude auth login: ${err.message}`);
      settle();
    });

    child.on('exit', (code) => {
      // GOTCHA #4: trust the credential file, not the exit code.
      if (credentialsRestored()) {
        finish(flow, 'complete');
        logger.info('claude-login: authenticated — credentials restored');
        // The usage fetcher caches for 60s, so without this the panel would keep
        // showing the *failure* for up to a minute after a successful sign-in.
        import('./claude-usage')
          .then(m => m.invalidateClaudeUsageCache())
          .catch(() => { /* best-effort */ });
      } else if (flow.status === 'pending' || flow.status === 'exchanging') {
        const tail = lastMeaningfulLine(flow.buf);
        finish(flow, 'failed', tail || `claude auth login exited with code ${code}`);
      }
      settle(); // covers an exit that beats the URL (e.g. instant failure)
    });

    const guard = setTimeout(() => {
      if (settled) return;
      finish(flow, 'failed', 'timed out waiting for the authorize URL');
      settle();
    }, URL_WAIT_MS);
    guard.unref?.();
  });
}

/**
 * GOTCHA #2: the step Grok's device flow does not need. The CLI is blocked on
 * its paste prompt; write the code the hosted callback page displayed, then wait
 * for the exchange to land (or fail) rather than returning an optimistic
 * "pending" the UI would have to guess about.
 */
export async function submitClaudeLoginCode(code: string): Promise<ClaudeLoginState> {
  const f = current;
  if (!isLive(f)) return { status: 'idle', error: 'no login in progress — start again' };

  const trimmed = (code || '').trim();
  if (!trimmed) return { ...getClaudeLoginState(), error: 'no code provided' };
  if (!f.child?.stdin?.writable) {
    finish(f, 'failed', 'login process is no longer accepting input — start again');
    return getClaudeLoginState();
  }

  f.status = 'exchanging';
  f.awaitingCode = false;
  const mark = f.buf.length;
  try {
    f.child.stdin.write(`${trimmed}\n`);
  } catch (err) {
    finish(f, 'failed', `could not submit code: ${(err as Error).message}`);
    return getClaudeLoginState();
  }

  // Wait for a terminal outcome. The child's exit handler above owns success;
  // this only bounds how long the caller blocks.
  const deadline = Date.now() + EXCHANGE_WAIT_MS;
  while (Date.now() < deadline) {
    if (f.status !== 'exchanging') return getClaudeLoginState();
    await new Promise(r => setTimeout(r, 400));
  }
  // Still running with nothing decided: surface whatever the CLI last said
  // rather than an opaque timeout.
  const tail = lastMeaningfulLine(f.buf.slice(mark));
  return { ...getClaudeLoginState(), error: tail || 'still exchanging — poll status' };
}

/** Abandon a live flow (safe: an unused authorization code just expires upstream). */
export function cancelClaudeLogin(): ClaudeLoginState {
  if (current && (current.status === 'pending' || current.status === 'exchanging')) {
    finish(current, 'idle');
  }
  return getClaudeLoginState();
}

/**
 * claude-cli.ts — main-checkout git coordination-lock shim (Phase 2 WS-A gap
 * close, 2026-11-01 Oracle finding "git-shim gap on claude-cli/hermes-cli").
 *
 * WHY THIS EXISTS: codex-cli.ts, opencode-cli.ts, claude-interactive.ts and
 * antigravity-session.ts all route their child env through
 * prepareProviderGitEnv (src/system/nc-git-env.ts) so a git write issued by
 * the spawned process — including the Agent SDK's native Bash tool — goes
 * through scripts/nc-git.sh (snapshot-before-clean, real attribution) when
 * cwd is the guarded main checkout. claude-cli.ts built its `query()` child
 * env from a raw `{ ...process.env }` copy with no shim and no attribution
 * stamp, so `git clean -fd` run via the native Bash tool in the main
 * checkout bypassed the lock entirely, and every git write from this lane
 * was unattributed (NC_AGENT/NC_SESSION absent).
 *
 * Run with:
 *   npx tsx --test src/providers/claude-cli-git-shim.test.ts
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';

const TEST_DB = '/tmp/claude-cli-git-shim-test.db';
process.env.DB_PATH = TEST_DB;

// A dedicated fake "main checkout" root — isMainCheckout's fast path
// (path.resolve(cwd) === repoRoot) matches it by equality with zero git
// calls, so the test needs no real repository on disk.
const FAKE_MAIN_CHECKOUT = '/tmp/nc-git-shim-test-main-checkout';
const FAKE_WORKTREE      = '/tmp/nc-git-shim-test-worktree-not-a-repo';
process.env.NC_GIT_REPO_ROOT = FAKE_MAIN_CHECKOUT;
const SHIM_DIR = path.join(FAKE_MAIN_CHECKOUT, 'scripts', 'git-shim');

// Capture whatever options.env / options.cwd claude-cli.ts hands to the
// Agent SDK's query(), then yield a synthetic terminal result so the
// generator in streamClaudeCliChat finishes.
let lastOptions: any = null;
mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query: (args: any) => {
      lastOptions = args.options;
      return (async function* () {
        yield { type: 'result', subtype: 'success', usage: {}, total_cost_usd: 0 };
      })();
    },
  },
});

// Pass-through broker — irrelevant to the shim/attribution assertions.
mock.module('../broker/subprocessSecrets', {
  namedExports: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    buildAgentScopedEnv: async (_agentId: any, _purpose: any, baseEnv: any) => ({
      env: baseEnv, resolved: {}, denied: [],
    }),
  },
});

let streamClaudeCliChat: typeof import('./claude-cli').streamClaudeCliChat;

test.before(async () => {
  ({ streamClaudeCliChat } = await import('./claude-cli'));
});

async function drain(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iter) { /* no-op */ }
}

test('refuses to run against a non-test database', async () => {
  const { config } = await import('../config');
  assert.equal(config.db.path, TEST_DB,
    `resolved DB is ${config.db.path}, not the test DB. Refusing.`);
});

// ── AC1 ──────────────────────────────────────────────────────────────────────
test('AC1: cwd=main checkout -> child env PATH begins with the git shim dir', async () => {
  await drain(streamClaudeCliChat({
    prompt: 'hi', noMcp: true, cwd: FAKE_MAIN_CHECKOUT,
    agentId: 'asagi', sessionId: 'sess-1',
  }));
  assert.ok(lastOptions, 'query() must have been called');
  const pathVal: string = lastOptions.env.PATH ?? '';
  assert.ok(pathVal.startsWith(SHIM_DIR + path.delimiter),
    `PATH must be shim-first in the main checkout. Got: ${pathVal.slice(0, 120)}`);
  assert.equal(lastOptions.env.NC_GIT_REAL_GIT, '/usr/bin/git',
    'the shim must pin the real git binary to avoid PATH-resolution recursion');
});

// ── AC2 (regression guard — worktrees must stay exempt) ─────────────────────
test('AC2: cwd=worktree (not the main checkout) -> child env PATH does NOT contain the shim', async () => {
  await drain(streamClaudeCliChat({
    prompt: 'hi', noMcp: true, cwd: FAKE_WORKTREE,
    agentId: 'asagi', sessionId: 'sess-2',
  }));
  assert.ok(lastOptions, 'query() must have been called');
  const pathVal: string = lastOptions.env.PATH ?? '';
  assert.ok(!pathVal.includes(SHIM_DIR),
    `worktree cwd must stay unwrapped — serializing /home/nclaw-worktrees/* would deadlock parallel agents. Got: ${pathVal.slice(0, 160)}`);
});

// ── AC3 ──────────────────────────────────────────────────────────────────────
test('AC3: NC_AGENT / NC_SESSION are stamped onto the child env when ids are supplied', async () => {
  await drain(streamClaudeCliChat({
    prompt: 'hi', noMcp: true, cwd: FAKE_MAIN_CHECKOUT,
    agentId: 'asagi', sessionId: 'sess-3',
  }));
  assert.ok(lastOptions, 'query() must have been called');
  assert.equal(lastOptions.env.NC_AGENT, 'asagi');
  assert.equal(lastOptions.env.NC_SESSION, 'sess-3');
});

test('AC3b: stamping happens even outside the main checkout (attribution is unconditional, the shim is not)', async () => {
  await drain(streamClaudeCliChat({
    prompt: 'hi', noMcp: true, cwd: FAKE_WORKTREE,
    agentId: 'asagi', sessionId: 'sess-4',
  }));
  assert.equal(lastOptions.env.NC_AGENT, 'asagi');
  assert.equal(lastOptions.env.NC_SESSION, 'sess-4');
});

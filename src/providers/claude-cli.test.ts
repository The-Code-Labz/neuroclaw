/**
 * claude-cli.ts — Anthropic prompt-cache telemetry.
 *
 * WHY THIS EXISTS: the Agent SDK's terminal `result` message carries
 * cache_read_input_tokens / cache_creation_input_tokens on m.usage, but the
 * onUsage forwarder at the bottom of runQuery only read input_tokens,
 * output_tokens and total_cost_usd — silently discarding both cache fields on
 * every claude-cli call. Downstream, model_spend.cached_input_tokens is
 * `?? 0`, so the Anthropic plane reported a permanent, structurally
 * impossible 0% cache-hit rate regardless of real cache behavior.
 *
 * Run with:
 *   npx tsx --test src/providers/claude-cli.test.ts
 * (needs --experimental-test-module-mocks on Node < 22.3; this box is 22.23.)
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// DB isolation — MUST be an unconditional assignment at module scope, before
// anything imports ../config or ../db. The repo's .env pins DB_PATH to the
// live production database, and dotenv does not override an already-set env
// var — so this line, executed first, is what keeps claude-cli.ts's getAgentById
// import (and whatever it eagerly touches) off the live ledger. See the
// identical guard + postmortem in ../system/bg-spend-wiring.test.ts.
const TEST_DB = '/tmp/claude-cli-cache-telemetry-test.db';
process.env.DB_PATH = TEST_DB;

// ── Mock the Agent SDK BEFORE claude-cli.ts is imported ─────────────────────
// A single synthetic terminal `result` message, shaped like the real SDK:
// disjoint (uncached-only) input_tokens, plus both cache fields.
const SYNTHETIC_RESULT = {
  type:    'result',
  subtype: 'success',
  usage: {
    input_tokens:                50,     // uncached delta only (Anthropic semantics)
    output_tokens:                120,
    cache_read_input_tokens:    9000,    // a cache HIT
    cache_creation_input_tokens: 400,    // a cache WRITE (not a hit)
  },
  total_cost_usd: 0.012,
};

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query: (_args: any) => (async function* () { yield SYNTHETIC_RESULT; })(),
  },
});

// Bypass the real secret broker entirely — buildAgentScopedEnv's underlying
// storage call is network/DB-backed and irrelevant to usage-forwarding. A
// trivial pass-through keeps this a unit test of claude-cli.ts, not an
// integration test of the broker.
mock.module('../broker/subprocessSecrets', {
  namedExports: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    buildAgentScopedEnv: async (_agentId: any, _purpose: any, baseEnv: any) => ({
      env: baseEnv, resolved: {}, denied: [],
    }),
  },
});

let streamClaudeCliChat: typeof import('./claude-cli').streamClaudeCliChat;
let claudeCliUsageToSpend: typeof import('./claude-cli').claudeCliUsageToSpend;

test.before(async () => {
  ({ streamClaudeCliChat, claudeCliUsageToSpend } = await import('./claude-cli'));
});

test('refuses to run against a non-test database', async () => {
  const { config } = await import('../config');
  assert.equal(config.db.path, TEST_DB,
    `resolved DB is ${config.db.path}, not the test DB. Refusing — this suite drives ` +
    'the real claude-cli.ts import chain and must not touch the live ledger.');
});

// ── AC1 ──────────────────────────────────────────────────────────────────────
// Fails on the pre-fix tree: ClaudeCliUsage had no cached_input_tokens /
// cache_creation_input_tokens field, and the onUsage call at the bottom of
// runQuery never read m.usage.cache_read_input_tokens — this assertion would
// see `undefined` for both.
test('AC1: onUsage receives cache_read_input_tokens + cache_creation_input_tokens from a synthetic SDK result message', async () => {
  const received: Array<{ input_tokens?: number; output_tokens?: number; cached_input_tokens?: number; cache_creation_input_tokens?: number }> = [];
  for await (const _chunk of streamClaudeCliChat({
    prompt: 'hi',
    noMcp:  true,
    onUsage: (u) => received.push(u),
  })) {
    // no text chunks expected from a bare result message
  }
  assert.equal(received.length, 1, 'onUsage must fire exactly once, for the terminal result message');
  assert.equal(received[0].input_tokens, 50);
  assert.equal(received[0].output_tokens, 120);
  assert.equal(received[0].cached_input_tokens, 9000,
    'cache_read_input_tokens must be forwarded as cached_input_tokens — this is the previously-dropped field');
  assert.equal(received[0].cache_creation_input_tokens, 400,
    'cache_creation_input_tokens must also be forwarded, separately from the hit figure');
});

// ── claudeCliUsageToSpend — the model_spend convention boundary ─────────────
test('claudeCliUsageToSpend: total = uncached + cache_read + cache_creation; cached_input_tokens = cache_read ONLY', () => {
  const spend = claudeCliUsageToSpend({
    input_tokens:                100,   // uncached
    output_tokens:                 50,
    cached_input_tokens:         9000,  // cache_read (hit) — forwarded verbatim from claude-cli.ts's onUsage
    cache_creation_input_tokens:  400,  // cache_creation (write, NOT a hit)
  });
  assert.equal(spend.input_tokens, 9500,
    'total prompt tokens must fold in both cache_read and cache_creation (Anthropic input_tokens is disjoint, not total)');
  assert.equal(spend.output_tokens, 50);
  assert.equal(spend.cached_input_tokens, 9000,
    'cached_input_tokens (the hit-rate metric) must exclude cache_creation — a cache WRITE is billed at a premium, not a discount, and is not a hit');
});

// ── AC4 — absent cache fields must record 0, never NaN/undefined/throw ──────
test('AC4: claudeCliUsageToSpend never throws on missing fields and records 0, not NaN/undefined', () => {
  const spend = claudeCliUsageToSpend({ input_tokens: 62, output_tokens: 23000 });
  assert.equal(spend.input_tokens, 62);
  assert.equal(spend.output_tokens, 23000);
  assert.equal(spend.cached_input_tokens, 0);
  assert.ok(Number.isFinite(spend.input_tokens) && Number.isFinite(spend.cached_input_tokens));

  const empty = claudeCliUsageToSpend({});
  assert.deepEqual(empty, { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 });
});

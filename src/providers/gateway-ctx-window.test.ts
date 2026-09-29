/**
 * Guard: the Claude-CLI gateway lane must declare each model's TRUE context
 * window, and must never treat Claude Code's unknown-model NOTICE as a failure.
 *
 * Why this exists — a real incident (2026-09-04..20, Jarvis/Lala/Liese/Jibril
 * on kimi-for-coding, Honoka/Joker/Lisa/... on MiniMax-M3):
 *
 *   1. Claude Code only knows the context window of models it ships support
 *      for. For any other id it prints
 *        [claude-code:unrecognized_model] {"model":"...","query_source":"sdk"}
 *      and then ENFORCES AN ASSUMED 200k WINDOW client-side. This lane also
 *      sets DISABLE_AUTOCOMPACT/DISABLE_MICROCOMPACT, so there is no compaction
 *      available to satisfy that ceiling — the turn dies instead. kimi-for-coding
 *      actually carries 1,048,576 tokens, so agents were being cut off at ~19%
 *      of the real window, mid-task, after minutes of successful work.
 *
 *   2. Worse, the error path matched on that stderr line to decide "the provider
 *      rejected the model". But the line is printed on EVERY request for an
 *      unknown id — including ones that exit 0 with correct output (verified
 *      live 2026-09-20). So it matched on every gateway failure of any kind —
 *      timeout, stall, subprocess death — and relabelled all of them as a model
 *      rejection, ending the run with advice that did not apply and hiding the
 *      real cause.
 *
 * Both halves are guarded here: window values must exceed the assumed-200k
 * ceiling for every model an agent can actually be configured with, and the
 * overflow matcher must NOT fire on the unconditional notice.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveContextWindow, classifyContextWindow } from '../memory/context-compactor';
import { applyGatewayEnv } from './claude-cli';

/** The window Claude Code assumes — and enforces — for an id it doesn't know. */
const ASSUMED_WINDOW = 200_000;

const TARGET = { baseURL: 'https://example.invalid/anthropic', apiKey: 'k' };

/** Model ids actually reachable on the native-gateway lane today. */
const GATEWAY_MODELS = [
  'kimi-for-coding',
  'kimi-for-coding-highspeed',
  'kimi-k2.6',
  'k3',
  'k3-256k',
  'MiniMax-M3',
  'MiniMax-M2.7',
];

test('every gateway model resolves a window ABOVE the assumed 200k ceiling', () => {
  for (const m of GATEWAY_MODELS) {
    const w = resolveContextWindow(m, 0);
    assert.ok(w > 0, `${m}: no context window declared — Claude Code would assume ${ASSUMED_WINDOW} and enforce it`);
    assert.ok(
      w > ASSUMED_WINDOW,
      `${m}: declared window ${w} does not clear the assumed ${ASSUMED_WINDOW} ceiling, so enforcement still bites`,
    );
  }
});

test('verified windows match what the providers actually report', () => {
  // Measured live from each provider's own catalogue, 2026-09-20.
  assert.equal(resolveContextWindow('kimi-for-coding', 0), 1_048_576);
  assert.equal(resolveContextWindow('kimi-for-coding-highspeed', 0), 262_144);
  assert.equal(resolveContextWindow('k3', 0), 1_048_576);
  // MiniMax-M3 advertises "up to 1M, GUARANTEED MINIMUM 512K" — we take the
  // guaranteed floor so we can never overshoot a real provider limit.
  assert.equal(resolveContextWindow('MiniMax-M3', 0), 512_000);
});

test('longest-prefix wins so specific ids override the catch-alls', () => {
  // 'kimi-for-coding-highspeed' must NOT inherit plain 'kimi-for-coding' (1M).
  assert.notEqual(
    resolveContextWindow('kimi-for-coding-highspeed', 0),
    resolveContextWindow('kimi-for-coding', 0),
  );
  // 'MiniMax-M3' must NOT fall back to the conservative 'minimax' catch-all.
  assert.ok(resolveContextWindow('MiniMax-M3', 0) > resolveContextWindow('MiniMax-M2.7', 0));
});

// 2026-09-29 rename regression. 'k3-256k' starts with 'k3', so before it had its
// own row longest-prefix handed a 262,144-token model the 1,048,576 window. That
// is the OVERSHOOT direction, which applyGatewayEnv turns into a hard upstream
// 400 (it asserts the number as CLAUDE_CODE_MAX_CONTEXT_TOKENS with autocompact
// DISABLED, so there is no compaction available to stay under the real wall).
// It also resolved as kind 'specific', so the drift detector stayed silent —
// the same way grok-4.7 ran on the grok-4 catch-all for three days.
test('k3-256k does not inherit the 1M k3 window (overshoot = hard 400)', () => {
  assert.equal(resolveContextWindow('k3-256k', 0), 262_144);
  assert.ok(
    resolveContextWindow('k3-256k', 0) < resolveContextWindow('k3', 0),
    'k3-256k must resolve BELOW k3 — inheriting the 1M window overshoots a 256k model',
  );
  assert.equal(applyGatewayEnv({}, TARGET, 'k3-256k').CLAUDE_CODE_MAX_CONTEXT_TOKENS, '262144');
});

test('unknown k3-* variants warn as catch-all instead of silently taking 1M', () => {
  // 'k3' is registered as a family catch-all, so an id extending past it is
  // reported as WEAK rather than passing as 'specific' with a wrong number.
  assert.equal(classifyContextWindow('k3-future-variant', 0).kind, 'catch-all');
  // ...while the exact 'k3' row is the best knowledge we have, not drift.
  assert.equal(classifyContextWindow('k3', 0).kind, 'specific');
});

test('applyGatewayEnv declares the true window on the child env', () => {
  const env = applyGatewayEnv({}, TARGET, 'kimi-for-coding');
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '1048576');
  // The rest of the gateway contract must survive.
  assert.equal(env.ANTHROPIC_BASE_URL, TARGET.baseURL);
  assert.equal(env.ANTHROPIC_API_KEY, TARGET.apiKey);
  assert.equal(env.DISABLE_AUTOCOMPACT, '1');
});

test('an UNKNOWN model asserts no window rather than inventing one', () => {
  // Guessing a number here could overshoot a real provider limit and turn a
  // client-side ceiling into a hard upstream 400. Silence is the safe default.
  const env = applyGatewayEnv({}, TARGET, 'some-model-we-have-never-seen');
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  const noModel = applyGatewayEnv({}, TARGET, undefined);
  assert.equal(noModel.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
});

test('the overflow matcher does NOT fire on the unconditional unknown-model notice', () => {
  // THE original bug. This line accompanies successful calls too, so matching
  // on it mislabels every gateway failure as a model rejection.
  const notice = '[claude-code:unrecognized_model] {"model":"kimi-for-coding","query_source":"sdk"}';
  const src = readSelfSource();
  const re = extractOverflowRe(src);
  assert.equal(re.test(notice), false, 'overflow matcher must ignore the unknown-model notice');
  // Nor should it fire on unrelated failures that used to be swallowed by it.
  for (const unrelated of [
    'AbortError: The operation was aborted',
    'Claude CLI ended with subtype=error_during_execution',
    'spawn ENOENT',
    'Claude CLI error: overloaded',
  ]) {
    assert.equal(re.test(unrelated), false, `overflow matcher must ignore: ${unrelated}`);
  }
});

test('the overflow matcher DOES fire on real provider overflow wording', () => {
  const src = readSelfSource();
  const re = extractOverflowRe(src);
  for (const real of [
    // Measured live on Kimi with a 600k-token prompt, 2026-09-20.
    'exceeded model token limit: 1048576',
    'context_length_exceeded',
    'prompt is too long: 1200000 tokens > 1048576 maximum',
    "This model's maximum context length is 1048576 tokens",
  ]) {
    assert.equal(re.test(real), true, `overflow matcher must catch: ${real}`);
  }
});

// ── helpers ───────────────────────────────────────────────────────────────────
// CONTEXT_OVERFLOW_RE is module-private by design (it is an implementation
// detail of the error path, not API). Read it out of the source so the guard
// tracks the shipped literal instead of a copy that can silently drift.
function readSelfSource(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  return fs.readFileSync(path.join(__dirname, 'claude-cli.ts'), 'utf-8');
}

function extractOverflowRe(src: string): RegExp {
  const m = src.match(/const CONTEXT_OVERFLOW_RE\s*=\s*\n?\s*\/(.+?)\/([a-z]*);/s);
  assert.ok(m, 'CONTEXT_OVERFLOW_RE not found in claude-cli.ts — did it get renamed?');
  return new RegExp(m![1], m![2]);
}

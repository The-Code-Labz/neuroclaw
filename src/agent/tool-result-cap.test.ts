// Per-tool-result ceiling — behaviour + wiring. Run with:
//   npm run test:tool-result-cap
//
// WHY THIS EXISTS. From 2026-08-06 to 2026-10-06 the mid-loop tool-result cap
// was gated on `providerKey === 'hermes'`:
//
//     const result = providerKey === 'hermes'
//       ? capToolResultForHermes(t.function.name, raw)
//       : raw;
//
// That gate was written to defend the hermes proxy's request-BODY ceiling — a
// transport fact about one binary. It was then the ONLY per-result guard in the
// system, so every other backbone lane ran uncapped. Measured against the live
// catalog on 2026-10-06, those lanes hold the smallest windows in the fleet:
//
//     litellm/bumblebee/qwen-abliterated-longform   49,152 tokens  (Kuroka)
//     bumblebee/qwen3-8b                            12,288 tokens
//
// while the hermes cap that DID apply is 120,000 bytes ~= 30,000 tokens: 62% of
// a 49k window, or 2.4x an entire 12k window, in ONE tool result. A single
// web_search could therefore consume a small model's whole context with no
// error anywhere — the same lost turn as the 413, minus the diagnostic.
//
// The two halves of this file prove different things:
//   - BEHAVIOUR: the min(transport, context) arithmetic and the truncation
//     contract, exercised directly against the pure functions.
//   - WIRING: that the call sites actually reach them. Entering the execute()
//     closure needs a live SDK run, so those are source-structure assertions —
//     brittle to refactors BY DESIGN. Nine features in this repo have shipped
//     correct-but-unreachable; a grep for a symbol's PRESENCE survives making
//     it unreachable, so these pin the guard EXPRESSION and reject a
//     constant-false short-circuit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { setCatalogContextWindows } from '../memory/context-compactor';
import {
  resolveToolResultCapBytes,
  capToolResult,
  UNCAPPED,
  BYTES_PER_TOKEN_EST,
} from './tool-result-cap';

const SRC = join(__dirname, '..');
const read = (p: string) => readFileSync(join(SRC, p), 'utf8');
// Strip line + block comments so prose ABOUT the old gate cannot satisfy an
// assertion about the live code. (This file's own header names it verbatim.)
const code = (p: string) =>
  read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// Injected rather than DB-read — the documented seam. Keeps the suite free of
// sqlite and makes the expected windows explicit instead of ambient.
setCatalogContextWindows([
  ['bumblebee/qwen-abliterated-longform', 49_152],   // Kuroka, live 2026-10-06
  ['bumblebee/qwen3-8b',                  12_288],
  ['grok-4.5',                           500_000],
  ['huge-model',                       1_000_000],
]);

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) { prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]!; }
  try { fn(); } finally {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]!;
    }
  }
}

// ── Resolution ─────────────────────────────────────────────────────────────

test('THE BUG: a small-window local model on a non-hermes lane is now capped', () => {
  const r = resolveToolResultCapBytes('bumblebee/qwen-abliterated-longform', 'litellm');
  assert.notEqual(r.capBytes, UNCAPPED, 'litellm was the lane with NO guard — it must be capped now');
  assert.equal(r.source, 'context');
  assert.equal(r.windowTokens, 49_152);
  // 25% of 49,152 tokens at 4 bytes/token.
  assert.equal(r.capBytes, Math.floor(49_152 * BYTES_PER_TOKEN_EST * 0.25));
});

test('a tiny window yields a proportionally tiny cap', () => {
  const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'ollama');
  assert.equal(r.capBytes, 12_288);
  assert.equal(r.source, 'context');
});

test('NO REGRESSION: a large window yields a cap so large it cannot fire in practice', () => {
  const r = resolveToolResultCapBytes('huge-model', 'openrouter');
  assert.equal(r.capBytes, 1_000_000);
  // The property that matters: a realistically large result passes untouched.
  const big = 'x'.repeat(400_000);
  assert.equal(capToolResult('read_file', big, r), big);
});

test('NO REGRESSION: hermes still binds on its transport cap, unchanged', () => {
  const r = resolveToolResultCapBytes('grok-4.5', 'hermes');
  // min(120_000 transport, 500_000 context) — transport wins, same as before.
  assert.equal(r.capBytes, 120_000);
  assert.equal(r.source, 'transport');
});

test('the transport cap is hermes-only — it must not leak onto other lanes', () => {
  const other = resolveToolResultCapBytes('grok-4.5', 'litellm');
  assert.equal(other.source, 'context');
  assert.equal(other.capBytes, 500_000, 'a non-hermes lane gets the context cap, not 120k');
});

test('FAIL-OPEN: an unresolved window yields NO cap rather than an invented one', () => {
  const r = resolveToolResultCapBytes('some-model-nobody-has-heard-of-xyz', 'ollama');
  assert.equal(r.capBytes, UNCAPPED);
  assert.equal(r.source, 'none');
  assert.equal(r.windowTokens, null);
  assert.equal(r.windowKind, 'fallback');
  const s = 'y'.repeat(5_000_000);
  assert.equal(capToolResult('t', s, r), s, 'uncapped must be byte-identical passthrough');
});

test('FAIL-OPEN: an absent model yields no context cap, but hermes keeps transport', () => {
  assert.equal(resolveToolResultCapBytes(undefined, 'ollama').capBytes, UNCAPPED);
  assert.equal(resolveToolResultCapBytes(undefined, 'hermes').capBytes, 120_000);
});

/**
 * REGRESSION (2026-11-08): bonsai-2:9b was live on the litellm lane with NO
 * per-result ceiling. LiteLLM declares max_input_tokens=null for the alias, so
 * there was no 'catalog' row; it was also absent from MODEL_CTX_WINDOWS, so
 * classifyContextWindow returned 'fallback' and the context cap failed open —
 * on the model with the SMALLEST window in the fleet. One fat tool result could
 * consume the whole window and lose the turn silently.
 *
 * Deliberately asserted WITHOUT a catalog injection: that is what pins the
 * STATIC table row and keeps this honest if the live catalog ever goes empty.
 */
test('REGRESSION: bonsai-2:9b resolves a real window and does not fail open', () => {
  const r = resolveToolResultCapBytes('bonsai-2:9b', 'litellm');
  assert.notEqual(r.capBytes, UNCAPPED,
    'bonsai-2:9b must carry a per-result ceiling — a 9B window with no cap is the original bug');
  assert.equal(r.source, 'context');
  assert.equal(r.windowKind, 'specific', 'must match its OWN row, not a catch-all or the fallback');
  assert.equal(r.windowTokens, 65_536,
    'registered below the measured ~90K throughput ceiling on purpose — 90K is VRAM-tight');
  assert.equal(r.capBytes, Math.floor(65_536 * BYTES_PER_TOKEN_EST * 0.25));
});

test('REGRESSION: the bonsai window is keyed to the 9B, not inherited by the 27B', () => {
  // The provider-prefixed form must resolve identically (prefix is stripped).
  assert.equal(resolveToolResultCapBytes('litellm/bonsai-2:9b', 'litellm').windowTokens, 65_536);
  // The 27B is a DENSE Qwen3.8-27B derivative with none of the 9B's ~4:1
  // attention-layer KV discount. It must NOT silently inherit the 9B's window.
  const dense = resolveToolResultCapBytes('bonsai-2:27b', 'litellm');
  assert.notEqual(dense.windowTokens, 65_536, 'the 27B must not inherit the 9B window by prefix');
  assert.equal(dense.windowKind, 'fallback', 'unmeasured sizes must stay unresolved, not guess');
});

test('an operator can declare a floor for models absent from every table', () => {
  withEnv({ TOOL_RESULT_CAP_FALLBACK_BYTES: '8000' }, () => {
    const r = resolveToolResultCapBytes('totally-unknown-model-abc', 'ollama');
    assert.equal(r.capBytes, 8_000);
    assert.equal(r.source, 'context');
  });
});

test('windowPct=0 means DISABLED, not a zero-byte cap that truncates everything', () => {
  // Caught a real inversion during development: `floor(window * 4 * 0)` is 0,
  // and because the effective cap is a min(), a 0 there would also have
  // overridden hermes' transport cap — truncating every result on every lane.
  withEnv({ TOOL_RESULT_CAP_WINDOW_PCT: '0' }, () => {
    const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm');
    assert.equal(r.capBytes, UNCAPPED, '0 must disable the context half, not zero it');
    const s = 'z'.repeat(50_000);
    assert.equal(capToolResult('t', s, r), s);
    // hermes still protected by its own transport ceiling.
    assert.equal(resolveToolResultCapBytes('grok-4.5', 'hermes').capBytes, 120_000);
  });
});

test('a non-numeric windowPct fails OPEN rather than NaN-truncating everything', () => {
  // NaN propagates through min(); `bytes <= NaN` is false for every input, so
  // an unnormalised NaN cap silently truncates 100% of tool results.
  withEnv({ TOOL_RESULT_CAP_WINDOW_PCT: 'not-a-number' }, () => {
    const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm');
    assert.equal(r.capBytes, UNCAPPED);
    const s = 'z'.repeat(50_000);
    assert.equal(capToolResult('t', s, r), s);
  });
});

test('windowPct > 1 is clamped — one result may never exceed the whole window', () => {
  withEnv({ TOOL_RESULT_CAP_WINDOW_PCT: '4' }, () => {
    const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm');
    assert.equal(r.capBytes, 12_288 * BYTES_PER_TOKEN_EST, 'clamped to 100% of the window');
  });
});

// ── Truncation contract ────────────────────────────────────────────────────

test('a result under the cap is returned byte-identical', () => {
  const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm');
  const s = JSON.stringify({ ok: true, rows: [1, 2, 3] });
  assert.equal(capToolResult('search_log_lines', s, r), s);
});

test('an oversized result is truncated and the RETURN stays within the cap', () => {
  const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm'); // 12,288
  const out = capToolResult('web_search', 'z'.repeat(60_000), r);
  assert.ok(out.length < 60_000, 'must actually truncate');
  // The marker reserve exists precisely so the cap is not a lie.
  assert.ok(
    Buffer.byteLength(out, 'utf8') <= r.capBytes,
    `returned ${Buffer.byteLength(out, 'utf8')} bytes, cap is ${r.capBytes} — marker must fit INSIDE`,
  );
});

test('the marker names the CONTEXT constraint so the model can act on it', () => {
  const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm');
  const out = capToolResult('web_search', 'z'.repeat(60_000), r);
  assert.match(out, /truncated by tool-result-cap/);
  assert.match(out, /context window/, 'a context-bound truncation must say so');
  assert.match(out, /12288-token/, 'and name the real window');
  assert.match(out, /narrower query/, 'and tell the model what to do next');
});

test('the marker names the TRANSPORT constraint on hermes instead', () => {
  const r = resolveToolResultCapBytes('grok-4.5', 'hermes');
  const out = capToolResult('bash_run', 'z'.repeat(200_000), r);
  assert.match(out, /transport limit/);
  assert.doesNotMatch(out, /context window/, 'must not blame the window for a proxy limit');
});

test('truncation is byte-bounded, not char-bounded, under multi-byte UTF-8', () => {
  const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm');
  // 4-byte astral chars: a char-count slice would blow the byte budget ~4x.
  const out = capToolResult('read_file', '🐾'.repeat(20_000), r);
  assert.ok(
    Buffer.byteLength(out, 'utf8') <= r.capBytes,
    `multi-byte slice overflowed: ${Buffer.byteLength(out, 'utf8')} > ${r.capBytes}`,
  );
});

test('empty and falsy results pass straight through', () => {
  const r = resolveToolResultCapBytes('bumblebee/qwen3-8b', 'litellm');
  assert.equal(capToolResult('t', '', r), '');
  assert.equal(capToolResult('t', undefined as unknown as string, r), undefined);
});

// ── Wiring ─────────────────────────────────────────────────────────────────

test('WIRING: the backbone tool path no longer gates the cap on hermes', () => {
  const src = code('agent/openai-agents-tools.ts');
  assert.match(src, /capToolResult\(\s*t\.function\.name\s*,\s*raw\s*,\s*cap\s*\)/,
    'execute() must call the universal cap unconditionally');
  assert.doesNotMatch(src, /capToolResultForHermes/, 'the vendor-gated helper must be gone');
  assert.doesNotMatch(src, /providerKey\s*===\s*'hermes'\s*\?\s*capToolResult/,
    'the cap must not be re-gated on a single vendor');
  // A dead wire would keep every identifier greppable while disabling the
  // feature. Reject the shapes that do that.
  assert.doesNotMatch(src, /(false|0)\s*&&[^\n]*capToolResult/);
  assert.doesNotMatch(src, /const\s+cap\s*=\s*\{\s*capBytes:\s*(UNCAPPED|Infinity)/);
  assert.match(src, /resolveToolResultCapBytes\(\s*model\s*,\s*providerKey\s*\)/,
    'the cap must be resolved from the real model + provider');
});

test('WIRING: the backbone passes the MODEL through — without it there is no context cap', () => {
  const src = code('agent/openai-agents-backbone.ts');
  assert.match(
    src,
    /buildAgentsSdkTools\(\s*opts\.ctx\s*,\s*opts\.providerKey\s*,\s*onToolResult\s*,\s*opts\.model\s*\)/,
    'omitting opts.model silently degrades every lane back to no context cap',
  );
});

test('WIRING: the sub-agent plane caps BOTH dispatch sites', () => {
  const src = code('system/sub-agent-runner.ts');
  const calls = src.match(/capToolResult\(tc\.function\.name,\s*raw,\s*resultCap\)/g) ?? [];
  assert.equal(calls.length, 2, 'the normal loop AND the forced-retry path both append results');
  assert.match(src, /resolveToolResultCapBytes\(model,\s*route\.family\)/);
  assert.doesNotMatch(src, /(false|0)\s*&&[^\n]*capToolResult/);
});

test('INVARIANT: the fail-streak folds the UNCAPPED text, never the truncated one', () => {
  const src = code('system/sub-agent-runner.ts');
  const folds = src.match(/foldStreak\(failStreak,\s*results\.map\(r\s*=>\s*r\.(\w+)\)\)/g) ?? [];
  assert.equal(folds.length, 2, 'both dispatch sites fold a streak');
  for (const f of folds) {
    assert.match(f, /r\.raw/,
      'foldStreak parses the dispatcher JSON error envelope — truncating mid-JSON would score a real failure as clean',
    );
  }
  assert.doesNotMatch(src, /foldStreak\(failStreak,\s*results\.map\(r\s*=>\s*r\.content\)\)/);
});

test('INVARIANT: the backbone observer also sees the UNCAPPED result', () => {
  const src = code('agent/openai-agents-tools.ts');
  assert.match(src, /onToolResult\?\.\(t\.function\.name,\s*raw\)/,
    'the give-up counter parses the error envelope — it must not see truncated JSON');
});

test('INVARIANT: the capped string is what reaches the model, raw is not leaked', () => {
  const src = code('system/sub-agent-runner.ts');
  // The `raw` field is carried alongside for accounting and must be stripped
  // before the message array is sent back to the provider.
  assert.match(src, /messages\.push\(\.\.\.results\.map\(\(\{\s*raw: _raw,\s*\.\.\.m\s*\}\)\s*=>\s*m\)\)/,
    'raw must be dropped from the wire payload or the cap achieves nothing');
});

test('hermes-guard keeps only its transport concern', () => {
  const src = read('agent/hermes-guard.ts');
  assert.match(src, /trimHistoryForHermes/, 'the preflight history trim genuinely is hermes-specific');
  assert.doesNotMatch(code('agent/hermes-guard.ts'), /export function capToolResultForHermes/,
    'the per-result cap moved out — leaving a vendor-named copy invites the gate back');
});

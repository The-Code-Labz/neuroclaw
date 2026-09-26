/**
 * Guard: the LiteLLM backbone gate must report the cause that ACTUALLY refused,
 * and the native-tools allowlist must never carry a blanket vendor prefix.
 *
 * Why this exists — a real incident (2026-09-25):
 *   Two DISTINCT causes reach the "not routed to the agent backbone" handler:
 *     1. provider_not_enabled  — the provider is absent from OPENAI_AGENTS_PROVIDERS
 *     2. per_model_allowlist   — the provider IS enabled; the per-model gate refused
 *
 *   The handler could only see "not routed", so it ALWAYS blamed cause 1 and told
 *   the operator to add the provider to OPENAI_AGENTS_PROVIDERS. For every LiteLLM
 *   agent that was already enabled, that remediation was not merely useless — it
 *   was false.
 *
 *   That text is surfaced to the user AND ingested by the memory extractor. The
 *   false fix became a stored "fact" and outvoted the correct one 2:1, so agents
 *   searching memory were confidently told to change a setting that was already
 *   set. Applying it reproduced the error, which got extracted again. A
 *   self-reinforcing loop driven by our own error string.
 *
 *   A wrong remediation is worse than none: it is machine-readable misinformation.
 *
 * Also pinned here:
 *   - The gate comment must not claim refused models "fall through to the legacy
 *     loop". That harness was deleted in Phase 4.3 — they hard-fail. Believing
 *     otherwise is what made this look cosmetic.
 *   - config.litellm must not regrow toolsEnabled / textToolsEnabled. Both had
 *     ZERO consumers, and LITELLM_TOOLS_ENABLED=false READ as "tools off for
 *     litellm" while the full tool array was still being sent.
 *   - No allowlist entry may be a bare vendor prefix (e.g. `optimus/`). The gate
 *     is a SUBSTRING match, so a bare prefix blanket-allowlists every model on
 *     that host — unmeasured by construction. `optimus/` shipped exactly that,
 *     admitting the DRIFTING optimus/qwen3:1.7b.
 *
 * Run: npm run test:litellm-gate
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const ALFRED = readFileSync('src/agent/alfred.ts', 'utf8');
const CONFIG = readFileSync('src/config.ts', 'utf8');

/** Strip comments so an assertion can never be satisfied by prose ABOUT the code. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

test('gate distinguishes per_model_allowlist from provider_not_enabled', () => {
  const code = codeOnly(ALFRED);
  assert.match(code, /per_model_allowlist/,
    'the per-model gate reason is gone — the handler can only blame OPENAI_AGENTS_PROVIDERS again');
  assert.match(code, /provider_not_enabled/,
    'the provider-not-enabled reason is gone');
  // Assert the WRITE and the READ separately. Merely grepping the identifier is a
  // toothless proxy: it survives removal of the assignment (mutation-verified).
  assert.match(code, /perModelGateRejection\s*=\s*\{/,
    'the gate no longer ASSIGNS perModelGateRejection — it records nothing, so the handler '
    + 'falls back to always blaming OPENAI_AGENTS_PROVIDERS (the original bug)');
  assert.match(code, /perModelGateRejection\s*\r?\n?\s*\?/,
    'the remediation no longer BRANCHES on perModelGateRejection — both causes collapse to '
    + 'one message again');
});

test('per-model remediation explicitly refuses the OPENAI_AGENTS_PROVIDERS fix', () => {
  // The exact string that poisoned memory. The per-model branch must actively
  // warn against it, not merely omit it.
  assert.match(ALFRED, /do NOT add it to OPENAI_AGENTS_PROVIDERS/,
    'the per-model remediation no longer warns against the false fix — the memory-poisoning '
    + 'loop can restart (that text is ingested by the memory extractor as fact)');
  assert.match(ALFRED, /OPENAI_AGENTS_LITELLM_NATIVE_MODELS/,
    'the remediation must name the env var that ACTUALLY gates, not just the provider list');
});

test('per-model remediation warns that allowlisting a blind model fabricates results', () => {
  // Scope to the `remediation` assignment. Grepping the whole file passed while the
  // user-facing string had been gutted, because the word also appears in the gate
  // COMMENT above (mutation-verified). An assertion satisfied by prose ABOUT the code
  // is not an assertion about the code.
  const r = ALFRED.indexOf('const remediation =');
  assert.ok(r > 0, 'remediation assignment not found — did the handler move?');
  const block = ALFRED.slice(r, r + 1200);
  assert.match(block, /fabricate/i,
    'the remediation no longer states that a tool-blind model silently fabricates tool results. '
    + 'Without it the obvious "fix" is to allowlist the failing model — which is WORSE than '
    + 'refusing it, because the gate refusing a model is usually CORRECT.');
});

test('gate comment does not claim a legacy-loop fallback (deleted in Phase 4.3)', () => {
  // Read only the gate region, and only real code+comment there — a stale claim
  // elsewhere in a 2k-line file is not this invariant.
  const i = ALFRED.indexOf('Per-model gate for `litellm`');
  assert.ok(i > 0, 'gate comment block not found — did the gate move?');
  const region = ALFRED.slice(i, i + 1400);
  assert.ok(
    !/fall through to the legacy loop/.test(region),
    'the gate comment claims refused models fall through to the legacy loop. That harness was '
    + 'deleted in Phase 4.3 — they HARD-FAIL. This claim is what made live breakage look cosmetic.',
  );
  assert.match(region, /HARD-FAIL|hard-fail/,
    'the gate comment must state that a refused model hard-fails the turn');
});

test('config.litellm has not regrown the dead tool flags', () => {
  const code = codeOnly(CONFIG);
  assert.ok(!/toolsEnabled:\s*process\.env\.LITELLM_TOOLS_ENABLED/.test(code),
    'config.litellm.toolsEnabled is back. It had ZERO consumers and READ as "tools off for '
    + 'litellm" while the full tool array was still sent — actively misleading during a '
    + 'tool-drift investigation. The real gate is OPENAI_AGENTS_LITELLM_NATIVE_MODELS.');
  assert.ok(!/textToolsEnabled:\s*process\.env\.LITELLM_TEXT_TOOLS_ENABLED/.test(code),
    'config.litellm.textToolsEnabled is back. The text-tool harness it gated was deleted in '
    + 'Phase 4.3, so it can only mislead.');
});

test('native-tools allowlist carries no blanket vendor prefix and no LiteLLM MiniMax pin', () => {
  if (!existsSync('.env')) {
    // Deployed-config invariant; nothing to assert without the deployed file.
    return;
  }
  const line = readFileSync('.env', 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .find((l) => l.startsWith('OPENAI_AGENTS_LITELLM_NATIVE_MODELS='));
  if (!line) return; // unset == empty allowlist == nothing routes. Safe.

  const entries = line.slice(line.indexOf('=') + 1)
    .split(',').map((s) => s.trim()).filter(Boolean);

  for (const e of entries) {
    assert.ok(!e.endsWith('/'),
      `allowlist entry '${e}' is a bare vendor prefix. The gate is a SUBSTRING match, so this `
      + `blanket-allowlists EVERY model on that host — unmeasured by construction. 'optimus/' `
      + `shipped exactly this and admitted the DRIFTING optimus/qwen3:1.7b. List measured models.`);
    assert.ok(!/minimax/i.test(e),
      `allowlist entry '${e}' pins MiniMax through LiteLLM. MiniMax runs NATIVE via `
      + `MINIMAX_ANTHROPIC_* (Anthropic gateway); 'MiniMax-M2.7' was never registered on this `
      + `LiteLLM key, so the entry was dead weight that made the allowlist look populated.`);
  }
});

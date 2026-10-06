/**
 * claude-cli-cache-spend.test.ts — the claude-cli → model_spend cache pipeline.
 *
 * Companion to src/providers/claude-cli.test.ts (which proves the SDK's
 * cache_read_input_tokens / cache_creation_input_tokens reach onUsage). This
 * file proves the OTHER half of the pipeline: that a claude-cli usage object
 * carrying those fields lands a model_spend row with a non-zero
 * cached_input_tokens (AC2), and that every onUsage consumer in alfred.ts that
 * drives streamClaudeCliChat actually routes through the conversion + forwards
 * the field (AC3) — so a future refactor that drops one reverts silently to
 * the 0%-cache-hit-rate bug this change fixes, instead of breaking a test.
 *
 * alfred.ts cannot be imported into a unit test (DB, providers, heartbeat all
 * run at import time) — following the repo's own precedent in
 * compaction-model-thread.test.ts, AC3 is a source-structure assertion.
 *
 * Run with:
 *   npx tsx --test src/system/claude-cli-cache-spend.test.ts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// DB isolation — unconditional, before any import of ../config or ../db.
// See the identical guard + postmortem in ./bg-spend-wiring.test.ts.
const TEST_DB = '/tmp/claude-cli-cache-spend-test.db';
process.env.DB_PATH = TEST_DB;

describe('AC2: claude-cli usage with cache fields lands a non-zero cached_input_tokens row', () => {
  test('refuses to run against a non-test database', async () => {
    const { config } = await import('../config');
    assert.equal(config.db.path, TEST_DB,
      `resolved DB is ${config.db.path}, not the test DB. Refusing — this suite writes ` +
      'to model_spend and must not touch the live ledger.');
  });

  test('claudeCliUsageToSpend output, logged via logSpend, produces a non-zero cached_input_tokens row', async () => {
    const { claudeCliUsageToSpend } = await import('../providers/claude-cli');
    const { logSpend } = await import('./model-spend');
    const { getDb } = await import('../db');
    const db = getDb();

    // Exactly the shape claude-cli.ts's onUsage now forwards (see
    // providers/claude-cli.test.ts AC1): disjoint uncached input, a cache
    // HIT, and a cache WRITE.
    const spend = claudeCliUsageToSpend({
      input_tokens:                 62,     // the real-world symptom this bug produced
      output_tokens:                23000,
      cached_input_tokens:          9400,   // cache_read_input_tokens (hit)
      cache_creation_input_tokens:  300,    // cache_creation_input_tokens (write)
    });

    db.prepare("DELETE FROM model_spend WHERE caller = 't:claude-cli-cache-ac2'").run();
    logSpend({
      provider:      'anthropic',
      model_id:      'claude-sonnet-5',
      input_tokens:  spend.input_tokens,
      output_tokens: spend.output_tokens,
      cached_input_tokens: spend.cached_input_tokens,
      caller:        't:claude-cli-cache-ac2',
    });

    const row = db.prepare(
      "SELECT input_tokens, output_tokens, cached_input_tokens FROM model_spend WHERE caller = 't:claude-cli-cache-ac2'",
    ).get() as { input_tokens: number; output_tokens: number; cached_input_tokens: number } | undefined;

    assert.ok(row, 'no model_spend row was written');
    assert.equal(row!.output_tokens, 23000);
    // The whole point of this fix: input_tokens must be the FULL prompt
    // (uncached + cache_read + cache_creation = 62 + 9400 + 300), not the
    // disjoint 62 Anthropic reports as "input_tokens" on its own.
    assert.equal(row!.input_tokens, 9762,
      'model_spend.input_tokens must be total prompt tokens, not Anthropic\'s disjoint uncached figure');
    assert.ok(row!.cached_input_tokens > 0,
      'cached_input_tokens is 0 — this is exactly the bug (permanent 0% cache-hit rate) this change fixes');
    assert.equal(row!.cached_input_tokens, 9400, 'cached_input_tokens must be the cache_read (hit) figure only');
  });
});

describe('AC3: every alfred.ts onUsage consumer of streamClaudeCliChat forwards the cache field', () => {
  const ALFRED = readFileSync(join(__dirname, '../agent/alfred.ts'), 'utf8');

  /** Extract a balanced-brace object-literal argument starting right after `needle`. */
  function extractCallArg(src: string, needle: string): string {
    const start = src.indexOf(needle);
    assert.notEqual(start, -1, `could not find \`${needle}\` in alfred.ts — refactor moved/renamed the call site; update this guard`);
    let i = start + needle.length;
    let depth = 1; // needle ends just after the opening brace
    const from = i;
    while (depth > 0 && i < src.length) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
      i++;
    }
    return src.slice(from, i);
  }

  test('exactly two streamClaudeCliChat call sites exist (chatStreamClaudeCli + chatStreamPlainAnthropic)', () => {
    const calls = [...ALFRED.matchAll(/streamClaudeCliChat\(\{/g)];
    assert.equal(calls.length, 2,
      `expected 2 streamClaudeCliChat call sites, found ${calls.length} — a lane was added/removed; ` +
      'update this guard AND verify the new/removed lane\'s onUsage forwards the cache field');
  });

  test('both streamClaudeCliChat call sites route usage through claudeCliUsageToSpend', () => {
    const calls = [...ALFRED.matchAll(/streamClaudeCliChat\(\{/g)];
    const needle = 'streamClaudeCliChat({';
    for (const m of calls) {
      const callBody = extractCallArg(ALFRED.slice(m.index), needle);
      assert.ok(callBody.includes('onUsage'),
        `streamClaudeCliChat call at offset ${m.index} has no onUsage handler — ` +
        'usage (including cache fields) is silently dropped for this lane');
      assert.ok(callBody.includes('claudeCliUsageToSpend('),
        `streamClaudeCliChat call at offset ${m.index}'s onUsage does not call claudeCliUsageToSpend() — ` +
        'it will log Anthropic\'s disjoint input_tokens as if it were the total, and drop the cache-hit figure entirely');
    }
  });

  test('claudeCliUsageToSpend is imported from ../providers/claude-cli', () => {
    assert.match(ALFRED, /import\s*\{[^}]*\bclaudeCliUsageToSpend\b[^}]*\}\s*from\s*'\.\.\/providers\/claude-cli'/,
      'claudeCliUsageToSpend is used in alfred.ts but not imported from the claude-cli provider module');
  });

  test('the chatStreamClaudeCli logSpend write forwards cached_input_tokens (not just input/output)', () => {
    // chatStreamClaudeCli owns the FIRST streamClaudeCliChat call and spends
    // via `spendProvider` (gateway-aware attribution) a little further down.
    const fnStart = ALFRED.indexOf('async function chatStreamClaudeCli');
    assert.notEqual(fnStart, -1, 'chatStreamClaudeCli not found — renamed/moved; update this guard');
    const fnEnd = ALFRED.indexOf('\nasync function chatStreamCodexCli', fnStart);
    assert.notEqual(fnEnd, -1, 'could not bound chatStreamClaudeCli — next function marker not found; update this guard');
    const body = ALFRED.slice(fnStart, fnEnd);
    const logSpendIdx = body.indexOf('logSpend({');
    assert.notEqual(logSpendIdx, -1, 'chatStreamClaudeCli has no logSpend call');
    const logSpendCall = extractCallArg(body.slice(logSpendIdx), 'logSpend({');
    assert.ok(/cached_input_tokens:\s*realCachedTokens/.test(logSpendCall),
      'chatStreamClaudeCli\'s logSpend call does not forward realCachedTokens as cached_input_tokens — ' +
      'this reverts the Anthropic plane to a permanent 0% reported cache-hit rate');
  });

  test('the chatStreamPlainAnthropic logSpend write forwards spend.cached_input_tokens', () => {
    const fnStart = ALFRED.indexOf('async function chatStreamPlainAnthropic');
    assert.notEqual(fnStart, -1, 'chatStreamPlainAnthropic not found — renamed/moved; update this guard');
    const fnEnd = ALFRED.indexOf('\nexport async function chatStream', fnStart);
    assert.notEqual(fnEnd, -1, 'could not bound chatStreamPlainAnthropic — next function marker not found; update this guard');
    const body = ALFRED.slice(fnStart, fnEnd);
    const logSpendIdx = body.indexOf('logSpend({');
    assert.notEqual(logSpendIdx, -1, 'chatStreamPlainAnthropic has no logSpend call');
    const logSpendCall = extractCallArg(body.slice(logSpendIdx), 'logSpend({');
    assert.ok(/cached_input_tokens:\s*spend\.cached_input_tokens/.test(logSpendCall),
      'chatStreamPlainAnthropic\'s logSpend call does not forward spend.cached_input_tokens');
  });
});

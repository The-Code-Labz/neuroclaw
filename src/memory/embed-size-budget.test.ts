// Tests for the SIZE-SCALED local embedding budget and the host-vs-row
// failure distinction.
//
// THE DEFECT
// ----------
// The local lane's single-embed timeout was a flat 6s, and the batch timeout
// scaled with input COUNT only. Embedding cost is dominated by tokens, so a
// single long row cost far more than a 64-input batch of short ones:
//
//     1 input, 16,521 chars -> 5,484ms      (budget 6,000ms — marginal)
//     1 input, 32,000 chars -> 12,576ms     (budget 6,000ms — impossible)
//    64 inputs, 5,760 chars ->  3,121ms     (budget 14,300ms — 4.6x slack)
//
// Reproduced end to end on the live corpus: rows 0-15 of a sample embedded on
// Preceptor in 174-484ms; row 16 was 16,521 chars, took 7,046ms, timed out,
// and tripped the 60s lane breaker — after which rows 17-23 silently came back
// from OpenAI in ~200ms. After the fix, the same sample is 24/24 on Preceptor
// with row 16 taking 6,864ms inside a 14,917ms budget.
//
// WHY IT WAS A MIGRATION DEADLOCK, NOT A SLOWDOWN
// -----------------------------------------------
// reembed-memory-corpus.ts (correctly) refuses to write a batch whose lane
// fell back. One oversized row therefore costs ~60s of skipped batches, and
// the oversized row ITSELF can never succeed, so coverage never reaches 100%
// and the promote step refuses a partial migration.
//
// The calibration test is table-driven off the real measurements rather than
// asserting a formula, because the claim worth protecting is "the budget
// covers what the hardware actually does", not "the arithmetic is what I
// typed".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localTimeoutMs, localFailureIsHostLevel } from './embeddings';
import { config } from '../config';

const SRC = readFileSync(join(__dirname, 'embeddings.ts'), 'utf8');

/** Measured on Preceptor (gte-Qwen2-1.5B-instruct Q4_K_M) 2026-11-19. */
const MEASURED: Array<{ inputs: number; chars: number; actualMs: number }> = [
  { inputs: 1,  chars:    100, actualMs:   313 },
  { inputs: 1,  chars:   1000, actualMs:   450 },
  { inputs: 1,  chars:   2000, actualMs:   760 },
  { inputs: 1,  chars:   4000, actualMs:  1395 },
  { inputs: 1,  chars:   8000, actualMs:  2670 },
  { inputs: 1,  chars:  16521, actualMs:  5484 },
  { inputs: 1,  chars:  32000, actualMs: 12576 },
  { inputs: 64, chars:   5760, actualMs:  3121 },
];

test('the budget covers every measured real request', () => {
  for (const m of MEASURED) {
    const budget = localTimeoutMs(m.inputs, m.chars);
    assert.ok(
      budget > m.actualMs,
      `${m.inputs}x${m.chars}ch: budget ${budget}ms must exceed measured ${m.actualMs}ms`,
    );
  }
});

test('the budget keeps at least 2x headroom over measured cost', () => {
  // Not just "covers" — a budget that only just covers the fit will abort the
  // moment the box is contended, which is the failure this replaces. 2x is the
  // margin the coefficients were chosen for.
  for (const m of MEASURED) {
    const ratio = localTimeoutMs(m.inputs, m.chars) / m.actualMs;
    assert.ok(ratio >= 2, `${m.inputs}x${m.chars}ch: headroom ${ratio.toFixed(2)}x < 2x`);
  }
});

test('the budget is the thing that fixes the reproduced row', () => {
  // The specific row that broke the migration: 16,521 chars, measured 5,484ms
  // (7,046ms under load). The OLD rule gave it the flat config ceiling.
  const flat = config.embeddings.local.timeoutMs;
  const now  = localTimeoutMs(1, 16521);
  assert.ok(flat <= 7046, 'precondition: the flat ceiling really was too small for this row');
  assert.ok(now  >  7046, `budget ${now}ms must cover the observed 7,046ms, not just the clean 5,484ms`);
});

test('the budget scales with characters, not only with input count', () => {
  // This is the whole defect: scaling on n alone priced a long row like a
  // short one.
  const short = localTimeoutMs(1, 200);
  const long  = localTimeoutMs(1, 32000);
  assert.ok(long > short, 'a 32k-char row must get more budget than a 200-char row');
  // And a single long row must out-budget a batch of many short ones, because
  // that is the actual cost ordering on the hardware.
  assert.ok(
    localTimeoutMs(1, 32000) > localTimeoutMs(64, 5760),
    'one 32k-char row costs more than 64 short rows and must be budgeted so',
  );
});

test('the budget still scales with input count', () => {
  // The original n-scaling was correct as far as it went; adding chars must
  // not remove it, or a 64-input batch of tiny strings loses its slack.
  const chars = 64 * 20;
  assert.ok(localTimeoutMs(64, chars) > localTimeoutMs(1, chars));
});

test('ordinary small requests are unchanged (config floor respected)', () => {
  // A regression here would alter behaviour for the ~99.86% of rows that are
  // under 4k chars, which this change has no business touching.
  const floor = config.embeddings.local.timeoutMs;
  for (const chars of [0, 50, 300, 556]) {
    assert.equal(localTimeoutMs(1, chars), floor, `${chars} chars must stay at the config floor`);
  }
});

test('the absolute cap still bounds a pathological request', () => {
  // Without this a 10MB input would hand a worker a multi-minute timeout.
  assert.equal(localTimeoutMs(1, 10_000_000), 60_000);
  assert.equal(localTimeoutMs(100_000, 0), 60_000);
});

test('the budget is monotonic in both dimensions', () => {
  let prev = 0;
  for (const c of [0, 1000, 5000, 20000, 80000, 10_000_000]) {
    const v = localTimeoutMs(1, c);
    assert.ok(v >= prev, `non-monotonic in chars at ${c}`);
    prev = v;
  }
  prev = 0;
  for (const n of [1, 8, 64, 512, 100_000]) {
    const v = localTimeoutMs(n, 50_000);
    assert.ok(v >= prev, `non-monotonic in inputs at ${n}`);
    prev = v;
  }
});

// ── host-level vs row-level failure ─────────────────────────────────────────

test('a connection failure is host-level and must trip the breaker', () => {
  const base = config.embeddings.local.timeoutMs;
  for (const msg of ['connect ECONNREFUSED 100.89.249.110:8083', 'getaddrinfo ENOTFOUND', 'socket hang up']) {
    assert.equal(localFailureIsHostLevel(new Error(msg), base), true, msg);
    // Still host-level even on an enlarged budget — the box is simply absent.
    assert.equal(localFailureIsHostLevel(new Error(msg), 40_000), true, `${msg} @enlarged`);
  }
});

test('a timeout on the BASE budget is host-level', () => {
  // A small request timing out does genuinely mean the box is struggling, and
  // the 6.4s->0.2s breaker saving is worth having.
  const base = config.embeddings.local.timeoutMs;
  assert.equal(localFailureIsHostLevel(new Error('Request timed out.'), base), true);
});

test('a timeout on an ENLARGED budget is row-level and must NOT trip the breaker', () => {
  // The core claim. This is what converts one bad row into ~1,280 abandoned
  // ones when it is classified wrongly.
  const big = localTimeoutMs(1, 32000);
  assert.ok(big > config.embeddings.local.timeoutMs, 'precondition: budget was enlarged');
  assert.equal(localFailureIsHostLevel(new Error('Request timed out.'), big), false);
});

test('a non-timeout failure is host-level regardless of budget', () => {
  // Fail CLOSED on classification: anything not recognisably a timeout counts
  // as the host, so an unfamiliar error still gets the protective cooldown.
  assert.equal(localFailureIsHostLevel(new Error('empty local embedding response'), 40_000), true);
  assert.equal(localFailureIsHostLevel(new Error('local lane returned dim 768, expected 1536'), 40_000), true);
  assert.equal(localFailureIsHostLevel(undefined, 40_000), true);
  assert.equal(localFailureIsHostLevel(new Error(''), 40_000), true);
});

test('the SDK timeout error class is recognised, not just the message', () => {
  const big = localTimeoutMs(1, 32000);
  const e = new Error('whatever the SDK says');
  e.name = 'APIConnectionTimeoutError';
  assert.equal(localFailureIsHostLevel(e, big), false);
});

// ── wiring ──────────────────────────────────────────────────────────────────

test('both local call sites pass a size-scaled budget, not the flat config value', () => {
  assert.match(SRC, /localTimeoutMs\(1,\s*trimmed\.length\)/, 'single embed scales on its own text');
  assert.match(SRC, /localTimeoutMs\(sendTxt\.length,\s*localChars\)/, 'batch scales on total chars');
  assert.match(SRC, /sendTxt\.reduce\(\(acc, t\) => acc \+ t\.length, 0\)/, 'batch must SUM characters');
  // The old count-only helper must be gone, not merely unused.
  assert.ok(!/localBatchTimeoutMs/.test(SRC), 'the count-only budget helper must be removed');
  assert.ok(
    !/\{\s*timeout:\s*config\.embeddings\.local\.timeoutMs\s*,\s*maxRetries/.test(SRC),
    'no local request may still use the flat config timeout directly',
  );
});

test('noteLocalFailure is told the budget, and both call sites pass theirs', () => {
  // Re-deriving the budget inside the catch would be a second source of truth
  // that could disagree with the value the request actually ran under —
  // silently reclassifying a row-level failure as host-level.
  assert.match(SRC, /function noteLocalFailure\(err: unknown, budgetMs: number\)/);
  assert.match(SRC, /noteLocalFailure\(err, localBudget\)/);
  assert.equal((SRC.match(/noteLocalFailure\(err, localBudget\)/g) ?? []).length, 2,
    'both the single and batch lanes must report their own budget');
  assert.ok(!/noteLocalFailure\(err\)\s*;/.test(SRC), 'no call site may omit the budget');
});

test('the breaker trip is gated on the classifier, and returns early otherwise', () => {
  // A source guard cannot see reachability, so pin the GATE and its early
  // return rather than the mere presence of the classifier.
  assert.match(SRC, /if \(!localFailureIsHostLevel\(err, budgetMs\)\)/);
  const gate = SRC.indexOf('if (!localFailureIsHostLevel(err, budgetMs))');
  const trip = SRC.indexOf('localDownUntil = Date.now() + LOCAL_COOLDOWN_MS');
  assert.ok(gate > 0 && trip > gate, 'the classifier must gate the trip, not follow it');
  assert.match(SRC, /lane kept UP/, 'the row-level branch must be observable in the log');
});

test('a row the local lane cannot serve is still logged, not swallowed', () => {
  // Such a row gets written by the FALLBACK, i.e. in the other metric space.
  // That must never be silent.
  assert.match(SRC, /oversized request[\s\S]{0,80}lane kept UP/);
});

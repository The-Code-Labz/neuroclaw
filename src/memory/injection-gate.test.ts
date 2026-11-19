// Tests for the local-model injection relevance gate.
//
// The claims worth testing here are all SAFETY claims, not quality ones. Whether
// qwen3.5-9b picks the right memories is a measurement (see the live probe), not
// an assertion — it varies by corpus and model. What must hold unconditionally is
// that a gate failure can never empty the memory block, never drop rank 1, and
// never throw into prompt build. Those are the tests.
//
// `parseGateVerdict`'s null/[] distinction gets the most coverage because it is
// the single point where a broken gate could silently become a working-looking
// one that injects nothing.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseGateVerdict, applyGateVerdict, buildGatePrompt,
  isInjectionGateEnabled, gateModel, gateTimeoutMs,
  gateInjectionCandidates, recordGateOutcome, isGateCircuitOpen, resetGateCircuit,
  GATE_BREAKER_THRESHOLD, GATE_BREAKER_COOLDOWN_MS, GATE_DEFAULT_TIMEOUT_MS,
  GATE_MAX_CANDIDATES, GATE_SYSTEM_PROMPT, gateMinKeep, GATE_DEFAULT_MIN_KEEP,
  type GateCandidate,
} from './injection-gate';

const ENV_KEYS = [
  'MEMORY_INJECT_GATE_MIN_KEEP',
  'MEMORY_INJECT_GATE', 'MEMORY_INJECT_GATE_MODEL', 'MEMORY_INJECT_GATE_TIMEOUT_MS',
];
function clearEnv() { for (const k of ENV_KEYS) delete process.env[k]; }
function arm(model = 'bumblebee/qwen3.5-9b') {
  process.env.MEMORY_INJECT_GATE = 'true';
  process.env.MEMORY_INJECT_GATE_MODEL = model;
}

const C = (title: string, summary = 'x'.repeat(50), type = 'insight'): GateCandidate =>
  ({ type, title, summary });
const FIVE = [C('a'), C('b'), C('c'), C('d'), C('e')];

// ── parseGateVerdict: the null vs [] contract ───────────────────────────────

describe('parseGateVerdict — null means FAIL OPEN, [] means "none relevant"', () => {
  test('parses the documented shape', () => {
    assert.deepEqual(parseGateVerdict('{"keep":[1,3]}', 5), [0, 2]);
  });

  test('an explicit empty keep is a REAL verdict, not a failure', () => {
    const v = parseGateVerdict('{"keep":[]}', 5);
    assert.notEqual(v, null, 'collapsing [] into null would make "nothing relevant" impossible');
    assert.deepEqual(v, []);
  });

  test('unparseable output fails open (null), never []', () => {
    for (const raw of ['', 'I think memories 1 and 2 are relevant.', 'null', '{oops']) {
      assert.equal(parseGateVerdict(raw, 5), null, `expected fail-open for ${JSON.stringify(raw)}`);
    }
  });

  test('wrong-shaped JSON fails open', () => {
    for (const raw of ['{"relevant":[1]}', '{"keep":"1,2"}', '{"keep":{"a":1}}', '42']) {
      assert.equal(parseGateVerdict(raw, 5), null, `expected fail-open for ${raw}`);
    }
  });

  test('a verdict whose indices are ALL out of range fails open', () => {
    // A model that answered about a list it did not see. Treating this as
    // "nothing relevant" would drop every memory on a confident-looking reply.
    assert.equal(parseGateVerdict('{"keep":[9,10,11]}', 5), null);
    assert.equal(parseGateVerdict('{"keep":[0]}', 5), null, '0 is out of range: prompt is 1-based');
  });

  test('a verdict with SOME valid indices keeps those and ignores the strays', () => {
    assert.deepEqual(parseGateVerdict('{"keep":[2,99,-4]}', 5), [1]);
  });

  test('accepts a bare array and a verdict buried in prose', () => {
    assert.deepEqual(parseGateVerdict('[1,2]', 5), [0, 1]);
    assert.deepEqual(parseGateVerdict('Sure! {"keep":[4]} done', 5), [3]);
    assert.deepEqual(parseGateVerdict('```json\n{"keep":[5]}\n```', 5), [4]);
  });

  test('coerces numeric strings, dedupes, and sorts', () => {
    assert.deepEqual(parseGateVerdict('{"keep":["3",1,3,"1"]}', 5), [0, 2]);
  });

  test('empty candidate list fails open rather than dividing by zero', () => {
    assert.equal(parseGateVerdict('{"keep":[1]}', 0), null);
  });
});

// ── applyGateVerdict: the rank-1 floor ──────────────────────────────────────

describe('applyGateVerdict — rank 1 is never droppable (floor at its minimum)', () => {
  test('null passes the list through untouched (identity, not a copy-equal)', () => {
    const out = applyGateVerdict(FIVE, null, 1);
    assert.equal(out, FIVE, 'fail-open must not even rebuild the array');
  });

  test('keeps exactly the named indices', () => {
    assert.deepEqual(applyGateVerdict(FIVE, [0, 2, 4], 1).map(h => h.title), ['a', 'c', 'e']);
  });

  test('re-adds rank 1 when the model dropped it', () => {
    assert.deepEqual(applyGateVerdict(FIVE, [3], 1).map(h => h.title), ['a', 'd']);
  });

  test('an empty verdict still yields rank 1 — never an empty block', () => {
    const out = applyGateVerdict(FIVE, [], 1);
    assert.equal(out.length, 1, 'an empty block is indistinguishable from "no memories recalled"');
    assert.equal(out[0].title, 'a');
  });

  test('preserves input order regardless of verdict order', () => {
    assert.deepEqual(applyGateVerdict(FIVE, [4, 1], 1).map(h => h.title), ['a', 'b', 'e']);
  });

  test('a floor of 0 or negative still cannot empty the block', () => {
    // The guarantee comes from the unconditional rank-1 add, NOT from clamping
    // the floor — a negative control showed the clamp was dead code and it was
    // removed. This test therefore pins the real mechanism.
    for (const f of [0, -3]) {
      assert.equal(applyGateVerdict(FIVE, [], f).length, 1,
        `floor ${f} must still yield rank 1`);
    }
  });
});

describe('applyGateVerdict — the minKeep floor bounds over-aggression', () => {
  test('tops a too-small verdict up to the floor', () => {
    // Held-out measurement: one query retained 4 of 20 and dropped a row whose
    // title was nearly the query. Rank 1 alone permits 1-of-20.
    assert.deepEqual(applyGateVerdict(FIVE, [4], 3).map(h => h.title), ['a', 'b', 'e']);
  });

  test('tops up from RANK order, never from the tail', () => {
    const out = applyGateVerdict(FIVE, [], 3).map(h => h.title);
    assert.deepEqual(out, ['a', 'b', 'c'], 'the floor must add the best-ranked declined rows');
  });

  test('is additive — it never displaces a row the model chose', () => {
    const out = applyGateVerdict(FIVE, [3, 4], 3).map(h => h.title);
    assert.ok(out.includes('d') && out.includes('e'), 'model picks must survive the top-up');
    assert.equal(out.length, 3);
  });

  test('rank 1 is still added even when the floor is already satisfied', () => {
    // The two guarantees are independent: satisfying the floor does not excuse
    // dropping rank 1. Measured 6/6 that the gate keeps rank 1 anyway, so this
    // is a backstop rather than a live correction.
    assert.deepEqual(applyGateVerdict(FIVE, [1, 2, 3, 4], 3).map(h => h.title),
      ['a', 'b', 'c', 'd', 'e']);
  });

  test('the floor never grows a verdict past what rank 1 + picks require', () => {
    assert.equal(applyGateVerdict(FIVE, [1, 2], 3).length, 3,
      'rank 1 plus two picks already meets a floor of 3 — no extra row');
  });

  test('cannot invent rows beyond the candidate list', () => {
    const two = [C('a'), C('b')];
    assert.equal(applyGateVerdict(two, [], 9).length, 2);
  });

  test('default floor comes from config and defaults to 3', () => {
    clearEnv();
    assert.equal(gateMinKeep(), GATE_DEFAULT_MIN_KEEP);
    assert.equal(GATE_DEFAULT_MIN_KEEP, 3);
    for (const v of ['0', '-1', 'abc', '']) {
      process.env.MEMORY_INJECT_GATE_MIN_KEEP = v;
      assert.equal(gateMinKeep(), GATE_DEFAULT_MIN_KEEP, `junk ${JSON.stringify(v)} must not weaken the floor`);
    }
    process.env.MEMORY_INJECT_GATE_MIN_KEEP = '5';
    assert.equal(gateMinKeep(), 5);
    clearEnv();
  });
});

// ── Config gates ────────────────────────────────────────────────────────────

describe('config — default OFF, explicit true only', () => {
  test('disarmed by default', () => {
    clearEnv();
    assert.equal(isInjectionGateEnabled(), false);
    assert.equal(gateModel(), undefined);
  });

  test('only an explicit true arms it', () => {
    for (const v of ['1', 'yes', 'on', 'false', '']) {
      process.env.MEMORY_INJECT_GATE = v;
      assert.equal(isInjectionGateEnabled(), false, `${JSON.stringify(v)} must not arm the gate`);
    }
    process.env.MEMORY_INJECT_GATE = ' TRUE ';
    assert.equal(isInjectionGateEnabled(), true, 'trimmed/case-folded true is accepted');
    clearEnv();
  });

  test('timeout defaults well below a cold model load and rejects junk', () => {
    clearEnv();
    assert.equal(gateTimeoutMs(), GATE_DEFAULT_TIMEOUT_MS);
    assert.ok(GATE_DEFAULT_TIMEOUT_MS < 42_000,
      'must be far under the 42-55s measured cold llama-swap load, or it holds the first token');
    for (const v of ['0', '-5', 'abc', '']) {
      process.env.MEMORY_INJECT_GATE_TIMEOUT_MS = v;
      assert.equal(gateTimeoutMs(), GATE_DEFAULT_TIMEOUT_MS, `junk ${JSON.stringify(v)} must not disable the bound`);
    }
    process.env.MEMORY_INJECT_GATE_TIMEOUT_MS = '1500';
    assert.equal(gateTimeoutMs(), 1500);
    clearEnv();
  });
});

// ── Circuit breaker ─────────────────────────────────────────────────────────

describe('circuit breaker — bounds the single-seat GPU cascade', () => {
  test('opens only after the threshold of CONSECUTIVE failures', () => {
    resetGateCircuit();
    const t = 1_000_000;
    for (let i = 1; i < GATE_BREAKER_THRESHOLD; i++) {
      recordGateOutcome(false, t);
      assert.equal(isGateCircuitOpen(t), false, `must stay closed after ${i} failure(s)`);
    }
    recordGateOutcome(false, t);
    assert.equal(isGateCircuitOpen(t), true);
  });

  test('a single success closes it immediately — one clean call proves the seat is free', () => {
    resetGateCircuit();
    const t = 2_000_000;
    for (let i = 0; i < GATE_BREAKER_THRESHOLD; i++) recordGateOutcome(false, t);
    assert.equal(isGateCircuitOpen(t), true);
    recordGateOutcome(true, t);
    assert.equal(isGateCircuitOpen(t), false);
  });

  test('a success resets the streak, so scattered failures never open it', () => {
    resetGateCircuit();
    const t = 3_000_000;
    for (let i = 0; i < GATE_BREAKER_THRESHOLD * 3; i++) {
      recordGateOutcome(false, t);
      recordGateOutcome(true, t);
    }
    assert.equal(isGateCircuitOpen(t), false);
  });

  test('reopens for the cooldown window and expires on its own', () => {
    resetGateCircuit();
    const t = 4_000_000;
    for (let i = 0; i < GATE_BREAKER_THRESHOLD; i++) recordGateOutcome(false, t);
    assert.equal(isGateCircuitOpen(t + GATE_BREAKER_COOLDOWN_MS - 1), true);
    assert.equal(isGateCircuitOpen(t + GATE_BREAKER_COOLDOWN_MS), false);
    resetGateCircuit();
  });
});

// ── Orchestrator: every short-circuit, and the no-throw guarantee ───────────

describe('gateInjectionCandidates — fails open on every path', () => {
  test('disabled: passes through without consulting anything', async () => {
    clearEnv(); resetGateCircuit();
    const r = await gateInjectionCandidates('q', FIVE);
    assert.equal(r.ran, false);
    assert.equal(r.reason, 'disabled');
    assert.equal(r.kept, FIVE);
  });

  test('armed but no model: fails open rather than throwing from the lane', async () => {
    clearEnv(); resetGateCircuit();
    process.env.MEMORY_INJECT_GATE = 'true';
    const r = await gateInjectionCandidates('q', FIVE);
    assert.equal(r.reason, 'no-model');
    assert.equal(r.kept, FIVE);
    clearEnv();
  });

  test('fewer than 2 candidates: nothing to filter', async () => {
    arm(); resetGateCircuit();
    for (const items of [[], [C('only')]]) {
      const r = await gateInjectionCandidates('q', items);
      assert.equal(r.reason, 'too-few', `len ${items.length} should short-circuit`);
      assert.equal(r.ran, false);
    }
    clearEnv();
  });

  test('over the candidate backstop: skips rather than overflow the prompt', async () => {
    arm(); resetGateCircuit();
    const big = Array.from({ length: GATE_MAX_CANDIDATES + 1 }, (_, i) => C(`t${i}`));
    const r = await gateInjectionCandidates('q', big);
    assert.equal(r.reason, 'too-many');
    assert.equal(r.kept.length, big.length, 'a too-large block must inject whole, not truncated');
    clearEnv();
  });

  test('blank query: skips', async () => {
    arm(); resetGateCircuit();
    const r = await gateInjectionCandidates('   ', FIVE);
    assert.equal(r.reason, 'no-query');
    clearEnv();
  });

  test('breaker open: skips without calling the backend', async () => {
    arm();
    resetGateCircuit();
    for (let i = 0; i < GATE_BREAKER_THRESHOLD; i++) recordGateOutcome(false);
    const r = await gateInjectionCandidates('q', FIVE);
    assert.equal(r.reason, 'breaker-open');
    assert.equal(r.kept, FIVE);
    resetGateCircuit(); clearEnv();
  });

  test('a dead lane endpoint fails open and never throws', async () => {
    // Points the local lane at a closed port: exercises the real catch path in
    // gateInjectionCandidates through the real bgChatCompletion local lane.
    clearEnv(); resetGateCircuit();
    const savedBase = process.env.LITELLM_BASE_URL;
    const savedKey  = process.env.LITELLM_API_KEY;
    process.env.LITELLM_BASE_URL = 'http://127.0.0.1:1/v1';
    process.env.LITELLM_API_KEY  = 'test';
    process.env.MEMORY_INJECT_GATE_TIMEOUT_MS = '2500';
    arm();
    const r = await gateInjectionCandidates('does the gate survive a dead backend', FIVE);
    assert.equal(r.ran, false, 'a dead backend must not count as a verdict');
    assert.equal(r.kept.length, FIVE.length, 'fail open = inject everything');
    assert.ok(['error', 'timeout'].includes(r.reason ?? ''), `unexpected reason ${r.reason}`);
    if (savedBase === undefined) delete process.env.LITELLM_BASE_URL;
    else process.env.LITELLM_BASE_URL = savedBase;
    if (savedKey === undefined) delete process.env.LITELLM_API_KEY;
    else process.env.LITELLM_API_KEY = savedKey;
    resetGateCircuit(); clearEnv();
  });
});

// ── Prompt shape ────────────────────────────────────────────────────────────

describe('buildGatePrompt', () => {
  test('numbers from 1, matching what parseGateVerdict decrements', () => {
    const p = buildGatePrompt('hello', [C('first'), C('second')]);
    assert.match(p, /^1\. \[insight\] first/m);
    assert.match(p, /^2\. \[insight\] second/m);
    assert.ok(!/^0\./m.test(p), '0-based numbering would silently shift every verdict by one');
  });

  test('truncates summaries to the SAME 160 chars the injected block renders', () => {
    const long = 'y'.repeat(400);
    const p = buildGatePrompt('q', [C('t', long)]);
    const body = p.slice(p.indexOf('t — ') + 4);
    assert.equal(body.replace(/\n[\s\S]*$/, '').length, 160,
      'the gate must judge the text the agent is actually shown');
  });

  test('carries the user message so relevance is judged against THIS turn', () => {
    assert.ok(buildGatePrompt('what is the dream cycle', FIVE).includes('what is the dream cycle'));
  });

  test('system prompt demands JSON and documents the empty verdict', () => {
    assert.match(GATE_SYSTEM_PROMPT, /"keep"/);
    assert.match(GATE_SYSTEM_PROMPT, /\{"keep":\[\]\}/,
      'the model must be told how to say "none" or it will emit prose instead');
  });
});

// ── Source guards: the wiring, which behaviour here cannot observe ──────────

describe('wiring — memory-tools injection path', () => {
  const src = readFileSync(
    join(__dirname, 'memory-tools.ts'), 'utf8');
  const inner = src.slice(
    src.indexOf('function _buildMemoryContextBlockInner'),
    src.indexOf('export function prefetchMemoryContext'));

  test('the gate is actually CALLED in the preinject path', () => {
    assert.ok(inner.includes('gateInjectionCandidates('),
      'gate module can be perfect and inert — an unreached call site is the whole hazard');
  });

  test('it runs AFTER the arithmetic filters, not before', () => {
    const cap  = inner.indexOf('applyExemptCap');
    const gate = inner.indexOf('gateInjectionCandidates(');
    assert.ok(cap > 0 && gate > cap,
      'an LLM call must not precede the free filters that would have removed its input');
  });

  test('the gate is fed SCORE-ranked candidates, so the rank-1 floor is real', () => {
    assert.match(inner, /sort\(\(a, b\) => \(b\.score \?\? 0\) - \(a\.score \?\? 0\)\)/,
      'group order would protect the first procedure, not the top hit');
  });

  test('only a verdict that RAN may replace the survivor set', () => {
    assert.match(inner, /if \(verdict\.ran\)/,
      'applying a fail-open result would let a dead gate shrink the block');
  });

  test('the call site is itself wrapped, so prompt build cannot throw', () => {
    const gate = inner.indexOf('gateInjectionCandidates(');
    const tryIdx = inner.lastIndexOf('try {', gate);
    assert.ok(tryIdx > 0 && gate - tryIdx < 600, 'gate call must sit inside a try block');
  });
});

// Tests for the judge normalizer's probability handling, and for the arming
// gate that reads it.
//
// WHY A SEPARATE SUITE. cognition.test.ts asserts `probabilities: 0.91` — a
// SCALAR. Neither backend returns that: both the Kev pool and the d1 node return
// the full vector as an OBJECT (captured live 2026-11-19, verbatim below). So
// the old `num(a.probabilities)` was `parseFloat` of an object = NaN,
// `probability` was undefined on every answer, and the arming gate compared
// `0 >= 0.8` forever. A green suite over a gate that could not fire is exactly
// what a fixture invented from the spec rather than the wire produces — hence
// these tests run the REAL payloads through the REAL functions.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeAnswers } from './judge';
import { probAtLeast, stripAnswersToVerdict } from './worker';
import type { JudgeResult } from './types';

// ── Verbatim captures, 2026-11-19, via the HAProxy decision balancer ────────

/** POST /kev/v1/systemone — bumblebee node. */
const KEV_LIVE = {
  model: '/home/dlynton/ai/models/sysone/Kev-4B-Q4_K_M.gguf',
  answers: {
    MEMTYPE: {
      type: 'choice', choice: 'episodic',
      probabilities: { episodic: 0.9070853242849902, procedural: 0.09291467571500982 },
      confidence: 0.8141706485699804,
    },
  },
  usage: { input_tokens: 50, output_tokens: 0 },
};

/** POST /d1/v1/systemone — kubuntu node. Same object-vector shape. */
const D1_LIVE = {
  model: 'd1-3B-Q4_K_M.gguf',
  answers: {
    MEMTYPE: {
      type: 'choice', choice: 'episodic',
      probabilities: { episodic: 0.5723292601021046, procedural: 0.4276707398978955 },
      confidence: 0.14465852020420922,
    },
  },
  usage: { input_tokens: 40, output_tokens: 0 },
};

test('1. the live Kev payload yields a DEFINED probability and margin', () => {
  const r = normalizeAnswers(KEV_LIVE);
  const a = r.answers.MEMTYPE;
  assert.equal(a.value, 'episodic');
  assert.notEqual(a.probability, undefined,
    'REGRESSION: probability is undefined again — every armed mutation is dead');
  assert.ok(Math.abs(a.probability! - 0.9070853242849902) < 1e-12, 'probability must be the TOP entry');
  assert.notEqual(a.margin, undefined, 'REGRESSION: margin undefined — the arming gate cannot fire');
  assert.ok(Math.abs(a.margin! - (0.9070853242849902 - 0.09291467571500982)) < 1e-12);
});

test('2. the full vector is carried through, not collapsed', () => {
  const a = normalizeAnswers(KEV_LIVE).answers.MEMTYPE;
  assert.deepEqual(Object.keys(a.probabilities ?? {}).sort(), ['episodic', 'procedural']);
});

test('3. the d1 payload normalizes identically — both dialects return an object', () => {
  const a = normalizeAnswers(D1_LIVE).answers.MEMTYPE;
  assert.notEqual(a.margin, undefined);
  assert.ok(Math.abs(a.margin! - (0.5723292601021046 - 0.4276707398978955)) < 1e-12);
});

test('4. confidence is preserved but is NOT the margin once n > 2', () => {
  // At n=2 the endpoint's confidence (top - mean of rest) coincides with the
  // margin, which is why a 2-option probe cannot reveal the divergence. At n=3
  // with a concentrated runner-up they come apart, and that is the case the gate
  // exists for.
  const a = normalizeAnswers({
    answers: { Q: { choice: 'a', probabilities: { a: 0.5, b: 0.45, c: 0.05 }, confidence: 0.25 } },
  }).answers.Q;
  assert.ok(Math.abs(a.margin! - 0.05) < 1e-12, 'margin is top - runner_up');
  assert.equal(a.confidence, 0.25);
  assert.ok(a.confidence! > a.margin!, 'confidence overstates separation — this is why it is not the gate');
});

test('5. a single-entry vector has NO margin (not a margin of zero)', () => {
  const a = normalizeAnswers({ answers: { Q: { choice: 'only', probabilities: { only: 1 } } } }).answers.Q;
  assert.equal(a.margin, undefined, 'one option is not a decision');
  assert.equal(a.probability, 1);
});

test('6. a scalar probabilities field degrades, it does not throw', () => {
  // A future dialect reporting only the top probability must not be misfiled as
  // a backend fault by the circuit breaker.
  const a = normalizeAnswers({ answers: { Q: { choice: 'a', probabilities: 0.91 } } }).answers.Q;
  assert.equal(a.probability, 0.91);
  assert.equal(a.margin, undefined, 'no vector means no measurable separation');
  assert.equal(a.probabilities, undefined);
});

test('7. score answers also carry the vector fields', () => {
  const a = normalizeAnswers({
    answers: { S: { score: 4, probabilities: { '4': 0.7, '3': 0.2, '5': 0.1 } } },
  }).answers.S;
  assert.equal(a.value, 4);
  assert.ok(Math.abs(a.margin! - 0.5) < 1e-12);
});

test('8. non-finite vector entries are dropped rather than poisoning the margin', () => {
  const a = normalizeAnswers({
    answers: { Q: { choice: 'a', probabilities: { a: 0.8, b: 'NaN', c: 0.2 } } },
  }).answers.Q;
  assert.ok(Math.abs(a.margin! - 0.6) < 1e-12, 'a junk entry must not become the runner-up');
});

// ── The gate ────────────────────────────────────────────────────────────────

function verdict(answer: Record<string, unknown>): JudgeResult {
  return normalizeAnswers({ answers: { type_correct: answer } });
}

test('9. the gate reads MARGIN, so a concentrated runner-up does not arm', () => {
  // top probability 0.95 would sail past a 0.8 threshold; separation is 0.05.
  const v = verdict({ choice: 'should_decay', probabilities: { should_decay: 0.95, correct: 0.9 } });
  assert.equal(probAtLeast(v, 'type_correct', 'should_decay', 0.8), false,
    'gated on top probability instead of margin');
  assert.equal(probAtLeast(v, 'type_correct', 'should_decay', 0.04), true,
    'the gate must still fire when the threshold is genuinely below the margin');
});

test('10. the gate fires on the live payload — proving it is no longer constant-false', () => {
  const v = verdict({ choice: 'should_decay', probabilities: { should_decay: 0.907, correct: 0.093 } });
  assert.equal(probAtLeast(v, 'type_correct', 'should_decay', 0.8), true,
    'the whole point of the fix: an 0.81 separation must clear an 0.8 bar');
});

test('11. absent margin is NOT decisive', () => {
  const v = verdict({ choice: 'should_decay', probabilities: 0.99 });
  assert.equal(probAtLeast(v, 'type_correct', 'should_decay', 0.8), false,
    '"no separation measurable" must not read as "maximally separated"');
  assert.equal(probAtLeast(v, 'type_correct', 'should_decay', 0), false,
    'a zero threshold must not let an unmeasurable answer through either');
});

test('12. the gate still requires the VALUE to match, not just a big margin', () => {
  const v = verdict({ choice: 'correct', probabilities: { correct: 0.95, should_decay: 0.05 } });
  assert.equal(probAtLeast(v, 'type_correct', 'should_decay', 0.5), false,
    'a decisive answer of the WRONG value armed a mutation');
});

test('13b. the stored verdict records MARGIN — the statistic the gate reads', () => {
  const v = normalizeAnswers(KEV_LIVE);
  const stripped = stripAnswersToVerdict(v) as Record<string, Record<string, unknown>>;
  assert.notEqual(stripped.MEMTYPE.margin, undefined,
    'the shadow corpus omits margin, so no arming threshold can ever be derived from it');
  // C4 still holds: numbers and the chosen value only, no prose.
  assert.deepEqual(Object.keys(stripped.MEMTYPE).sort(),
    ['confidence', 'margin', 'probability', 'value']);
});

test('13. a missing answer id is not decisive', () => {
  const v = verdict({ choice: 'should_decay', probabilities: { should_decay: 0.95, correct: 0.05 } });
  assert.equal(probAtLeast(v, 'absent_question', 'should_decay', 0.5), false);
});

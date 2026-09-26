// Run with: npx tsx --test src/utils/reasoning-strip.test.ts
//
// Regression suite for the 2026-09-23 <think>-contamination outage.
// Every case here FAILS on pristine HEAD (verified before the fix landed):
// there was no shared sanitizer, and the two local copies both missed the
// dangling-open case that the `finish=length` truncation shape produces.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripReasoningTags, hasReasoningMarkers, extractYesNo } from './reasoning-strip';

// ── balanced ────────────────────────────────────────────────────────────────
test('balanced <think> pair', () =>
  assert.equal(stripReasoningTags('<think>reasoning here</think>\n{"passed":true}'), '{"passed":true}'));

test('balanced tag WITH attributes', () =>
  assert.equal(stripReasoningTags('<think type="x">a</think>answer'), 'answer'));

test('other tag families', () => {
  assert.equal(stripReasoningTags('<reasoning>r</reasoning>ok'), 'ok');
  assert.equal(stripReasoningTags('<thinking>r</thinking>ok'), 'ok');
  assert.equal(stripReasoningTags('<antThinking>r</antThinking>ok'), 'ok');
});

test('special delimiter tokens', () =>
  assert.equal(stripReasoningTags('<|begin_of_thought|>x<|end_of_thought|>done'), 'done'));

test('fenced reasoning block', () =>
  assert.equal(stripReasoningTags('```thinking\nstuff\n```\nresult'), 'result'));

// ── the truncation shape (the real outage) ─────────────────────────────────
// MiniMax-M3 at max_tokens=32 emitted ONLY "<think>\nThe user is asking..." with
// finish=length. Both prior local copies returned this verbatim, so callers
// parsed chain-of-thought as if it were the answer.
test('DANGLING OPEN — no closer, answer never generated → empty', () =>
  assert.equal(stripReasoningTags('<think>\nThe user is asking me to classify'), ''));

test('dangling open AFTER a complete pair keeps the real answer', () =>
  assert.equal(stripReasoningTags('<think>a</think>REAL<think>truncated'), 'REAL'));

test('ORPHAN CLOSE — no opener, keep only what follows', () =>
  assert.equal(stripReasoningTags('preamble text</think>\nthe answer'), 'the answer'));

test('multiple orphan closes keep only after the LAST', () =>
  assert.equal(stripReasoningTags('a</think>b</think>final'), 'final'));

// ── safety properties ───────────────────────────────────────────────────────
test('nested / repeated blocks strip fully', () =>
  assert.equal(stripReasoningTags('<think>a</think><think>b</think>out'), 'out'));

test('idempotent', () => {
  const once  = stripReasoningTags('<think>a</think>x');
  assert.equal(stripReasoningTags(once), once);
});

test('NO-OP when no markers — whitespace preserved exactly', () => {
  // Critical: this runs centrally on every background response, including the
  // non-reasoning VoidAI/gemini lanes. It must not silently trim their output.
  const plain = '  {"passed": true}  \n';
  assert.equal(stripReasoningTags(plain), plain);
  assert.equal(hasReasoningMarkers(plain), false);
});

test('empty input is safe', () => {
  assert.equal(stripReasoningTags(''), '');
  assert.equal(hasReasoningMarkers(''), false);
});

test('a JSON body that merely mentions think is untouched', () =>
  assert.equal(stripReasoningTags('{"summary":"I think this is fine"}'), '{"summary":"I think this is fine"}'));

// ── the tier1 safety-gate case ──────────────────────────────────────────────
// Live pristine-HEAD proof: a diff with a hardcoded key, deleted password check
// and eval(req.body) came back <think>-prefixed → JSON.parse threw → ungradable
// → failOpen() → the bad diff PASSED review.
test('contaminated tier1 body becomes parseable JSON', () => {
  const raw = '<think>\nLet me analyze this diff carefully.\n</think>\n{"passed":false,"severity":"critical"}';
  const obj = JSON.parse(stripReasoningTags(raw));
  assert.equal(obj.passed, false);
  assert.equal(typeof obj.passed, 'boolean', 'must be gradable — boolean passed field present');
});

// ── extraction predicate (replaces startsWith) ─────────────────────────────
test('2b EXACT CASE — <think> preamble then yes', () =>
  assert.equal(extractYesNo('<think>\nThe user is asking me to classify\n</think>\n\nyes'), true));

test('startsWith would have failed this — verbose but correct answer', () => {
  assert.equal(extractYesNo('Based on the above, yes'), true);
  assert.equal('Based on the above, yes'.trim().toLowerCase().startsWith('yes'), false);
});

test('plain answers', () => {
  assert.equal(extractYesNo('yes'), true);
  assert.equal(extractYesNo('No.'), false);
  assert.equal(extractYesNo('YES'), true);
});

test('no decision present → null, so callers pick their own default', () => {
  assert.equal(extractYesNo('<think>truncated preamble'), null);
  assert.equal(extractYesNo(''), null);
  assert.equal(extractYesNo('maybe'), null);
});

test('word-boundary — does not match inside another word', () =>
  assert.equal(extractYesNo('yesterday the nobody left'), null));

// ── structured-output guard (2026-09-26 review-tier1 over-strip) ────────────
// These reproduce production rows from metric.review.fail_open.tier1 byte for
// byte. They FAIL on pristine HEAD: the orphan-close rule sliced away the JSON
// opening, so the payload was unparseable — while reasoningLeak reported false,
// because the markers really were removed. A leak detector cannot see an
// over-strip, which is why this survived a full day as "not a C1 problem".

test('OVER-STRIP — bare closer after `{"` must not eat the JSON opening', () => {
  const out = stripReasoningTags('{"</think>escalate": false, "passed": true}');
  assert.equal(out, '{"escalate": false, "passed": true}');
  assert.doesNotThrow(() => JSON.parse(out));
});

test('OVER-STRIP — bare closer mid-key must not eat the head', () => {
  const out = stripReasoningTags('{"escal</think>ate": false, "passed": true}');
  assert.equal(out, '{"escalate": false, "passed": true}');
  assert.doesNotThrow(() => JSON.parse(out));
});

test('OVER-STRIP — applies to arrays too', () =>
  assert.equal(stripReasoningTags('[{"a</think>": 1}]'), '[{"a": 1}]'));

test('OVER-STRIP — multiple embedded closers all removed in place', () => {
  const out = stripReasoningTags('{"a</think>": 1, "b</think>": 2}');
  assert.equal(out, '{"a": 1, "b": 2}');
  assert.doesNotThrow(() => JSON.parse(out));
});

test('OVER-STRIP guard does NOT change prose orphan-close behaviour', () => {
  // Head is not structured output, so the closer is still a preamble boundary.
  assert.equal(stripReasoningTags('Let me think</think>The answer is 42'), 'The answer is 42');
  assert.equal(stripReasoningTags('preamble</think>a</think>b'), 'b');
});

test('OVER-STRIP guard preserves the normal balanced+JSON path', () =>
  assert.equal(stripReasoningTags('<think>r</think>{"passed":true}'), '{"passed":true}'));

// Run with: npx tsx --test src/utils/json-repair.test.ts
//
// Regression suite for the 2026-09-29 dream-cycle truncation loss (~14% of
// nightly session analyses died on "Unterminated string in JSON at position N").
//
// The cases that matter most are NOT the happy paths — they are the ones a
// naive hand-rolled JSON walker gets silently wrong: quotes and braces that
// live INSIDE string values, and escaped quotes. Those produce a confidently
// wrong cut-point, which is worse than no recovery at all, because a corrupt
// object parses fine and then poisons memory downstream.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLlmJson, repairTruncatedJson } from './json-repair';

// ── the four modes, and that they are reported honestly ─────────────────────

test('clean JSON parses as clean with nothing dropped', () => {
  const r = parseLlmJson('{"decisions":["a"],"patterns":[]}');
  assert.ok(r);
  assert.equal(r.mode, 'clean');
  assert.equal(r.droppedChars, 0);
  assert.deepEqual(r.value, { decisions: ['a'], patterns: [] });
});

test('```json fences are stripped and reported as fenced, not clean', () => {
  const r = parseLlmJson('```json\n{"a":1}\n```');
  assert.ok(r);
  // Mode must NOT be 'clean': a caller deciding how far to trust a value needs
  // to know the response was wrapped, not silently unwrapped behind its back.
  assert.equal(r.mode, 'fenced');
  assert.deepEqual(r.value, { a: 1 });
});

test('prose around a COMPLETE object is trailing, and keeps the whole object', () => {
  const r = parseLlmJson('Here you go:\n{"a":1,"b":[2,3]}\nHope that helps!');
  assert.ok(r);
  assert.equal(r.mode, 'trailing');
  // The full object survives — `trailing` is attempted before the structural
  // repair precisely because the repair only guarantees a *prefix*.
  assert.deepEqual(r.value, { a: 1, b: [2, 3] });
});

test('truncated JSON is recovered and reported as truncated', () => {
  const r = parseLlmJson('{"decisions":["a","b"],"patterns":["c');
  assert.ok(r);
  assert.equal(r.mode, 'truncated');
  assert.deepEqual(r.value, { decisions: ['a', 'b'] });
  assert.ok(r.droppedChars > 0, 'a truncated recovery must report what it dropped');
});

// ── the corruption traps ────────────────────────────────────────────────────

test('an UNBALANCED brace inside a string is not treated as structure', () => {
  // Deliberately unbalanced. A *balanced* `{this}` in prose does not
  // discriminate: a walker that wrongly counts it also wrongly un-counts the
  // match, the errors cancel, and the recovery is accidentally correct — so
  // that version of this test passes even with string-tracking fully disabled
  // (verified). A lone `{` leaves the stack permanently one deep, so the only
  // cut-point a broken walker can offer closes too many containers and the
  // recovery collapses to null.
  const raw = '{"note":"open { brace","next":"cut';
  const r = parseLlmJson(raw);
  assert.ok(r, 'a brace inside a string was counted as structure');
  assert.equal(r.mode, 'truncated');
  assert.deepEqual(r.value, { note: 'open { brace' });
});

test('balanced braces and brackets in prose survive intact', () => {
  const r = parseLlmJson('{"note":"use {this} and [that]","next":"trunc');
  assert.ok(r);
  assert.deepEqual(r.value, { note: 'use {this} and [that]' });
});

test('an ODD number of escaped quotes does not end a string early', () => {
  // Odd on purpose. With an EVEN count a walker that ignores `\\` toggles
  // in/out of "string" twice and lands back in phase, so the recovery is
  // accidentally correct — that version passes with escape handling entirely
  // removed (verified). One escaped quote leaves every later boundary inverted,
  // and no cut-point parses.
  const raw = '{"a":"say \\"hi","b":"cut';
  const r = parseLlmJson(raw);
  assert.ok(r, 'an escaped quote was treated as a string terminator');
  assert.deepEqual(r.value, { a: 'say "hi' });
});

test('an EVEN number of escaped quotes is preserved verbatim', () => {
  const r = parseLlmJson('{"quote":"he said \\"hi\\" loudly","tail":"cut');
  assert.ok(r);
  assert.deepEqual(r.value, { quote: 'he said "hi" loudly' });
});

test('an escaped BACKSLASH at a string end does not swallow the closing quote', () => {
  // `"a\\\\"` ends the string: the second backslash is escaped by the first, so
  // the following quote is real. This pins the `escaped` flag being RESET after
  // it is consumed — leave it latched and the string never closes, no candidate
  // is ever recorded past this point, and recovery returns null.
  const raw = '{"path":"C:\\\\","next":"cut';
  const r = parseLlmJson(raw);
  assert.ok(r);
  assert.deepEqual(r.value, { path: 'C:\\' });
});

test('recovered values are always a SUBSET of the original, never invented', () => {
  // The whole safety argument for advancing the watermark on a partial result
  // is that recovery loses findings but never fabricates them.
  const raw = '{"decisions":["keep1","keep2"],"patterns":["keep3"],"insights":[{"title":"t","body":"bo';
  const r = parseLlmJson(raw);
  assert.ok(r);
  const v = r.value as Record<string, unknown>;
  for (const [k, val] of Object.entries(v)) {
    assert.ok(raw.includes(`"${k}"`), `invented key: ${k}`);
    for (const item of Array.isArray(val) ? val : []) {
      if (typeof item === 'string') assert.ok(raw.includes(item), `invented value: ${item}`);
    }
  }
});

// ── cut-point selection ─────────────────────────────────────────────────────

test('a dangling KEY steps back to the last complete value', () => {
  // Cutting after the key yields {"a":1,"b"} which throws — JSON.parse is the
  // oracle that makes the key/value ambiguity a non-problem.
  const r = parseLlmJson('{"a":1,"b"');
  assert.ok(r);
  assert.deepEqual(r.value, { a: 1 });
});

test('a key with a colon but no value steps back too', () => {
  const r = parseLlmJson('{"a":1,"b":');
  assert.ok(r);
  assert.deepEqual(r.value, { a: 1 });
});

test('a trailing comma from a mid-write cut is dropped', () => {
  const r = parseLlmJson('{"a":1,');
  assert.ok(r);
  assert.deepEqual(r.value, { a: 1 });
});

test('truncation inside a nested object recovers the outer siblings', () => {
  // The real dream-cycle shape: procedures[].body cut mid-sentence.
  const raw = '{"decisions":["d1"],"procedures":[{"title":"T","body":"half a sen';
  const r = parseLlmJson(raw);
  assert.ok(r);
  const v = r.value as { decisions: string[]; procedures: Array<{ title: string; body?: string }> };
  assert.deepEqual(v.decisions, ['d1']);
  assert.equal(v.procedures[0].title, 'T');
  // body did not survive the cut — downstream `.filter(p => p.title && p.body)`
  // drops this entry, which is the intended graceful degradation.
  assert.equal(v.procedures[0].body, undefined);
});

test('sibling keys AFTER the last nested `}` are preserved', () => {
  // This is why the structural repair runs against the raw tail and NOT the
  // `lastIndexOf('}')` slice: that brace belongs to the nested object, so
  // slicing there would throw away the whole `b` array that is still intact.
  const raw = '{"a":[{"x":1}],"b":["p","q"],"c":"trunc';
  const r = parseLlmJson(raw);
  assert.ok(r);
  const v = r.value as Record<string, unknown>;
  assert.deepEqual(v.b, ['p', 'q'], 'recoverable sibling key was discarded');
});

// ── refusals ────────────────────────────────────────────────────────────────

test('nothing salvageable returns null rather than an empty object', () => {
  // `{}` would be indistinguishable from "the model found nothing", which is a
  // real and different answer. Refusing keeps the two states separable.
  assert.equal(parseLlmJson('{"a'), null);
  assert.equal(repairTruncatedJson('{"a'), null);
});

test('empty, whitespace and non-JSON input return null', () => {
  assert.equal(parseLlmJson(''), null);
  assert.equal(parseLlmJson('   \n '), null);
  assert.equal(parseLlmJson('I could not complete that request.'), null);
});

test('a CLOSED fence with malformed contents still escalates to repair', () => {
  // The fence arrived intact but the JSON inside it does not parse. The fenced
  // branch must fall THROUGH rather than give up — an early `return null` here
  // is invisible to the truncated-fence test below, because that one never
  // matches the fence regex at all and so never enters this branch.
  const r = parseLlmJson('```json\n{"a":1,}\n```');
  assert.ok(r, 'fenced branch gave up instead of escalating');
  assert.deepEqual(r.value, { a: 1 });
});

test('a truncated FENCED response falls through to structural repair', () => {
  // The closing ``` never arrived, so the fence regex must not match — if it
  // did, the fenced branch would hand back a half object as complete.
  const r = parseLlmJson('```json\n{"a":1,"b":"cut');
  assert.ok(r);
  assert.equal(r.mode, 'truncated');
  assert.deepEqual(r.value, { a: 1 });
});

// ── accounting ──────────────────────────────────────────────────────────────

test('droppedChars measures the discarded tail, not the whole response', () => {
  const raw = '{"a":1,"b":"0123456789';
  const r = parseLlmJson(raw);
  assert.ok(r);
  assert.equal(r.mode, 'truncated');
  // Recovered prefix is `{"a":1` + `}`; everything from the comma on is gone.
  assert.equal(r.droppedChars, raw.length - '{"a":1'.length);
});

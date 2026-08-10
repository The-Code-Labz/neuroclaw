// Regression tests for the shared text-range resolver.
//
// These cover the behaviours that make Library reads *verbatim and bounded*:
//   - section addressing stops at the next same-or-shallower heading
//   - the absolute ceiling cannot be exceeded by a caller
//   - "truncated" semantics distinguish "you got everything you asked for"
//     from "there is more document past this window"
//
// Pure functions, no network, no DB — safe to run anywhere.

import { test } from 'node:test';
import assert from 'node:assert';
import {
  resolveTextRange,
  findSectionHeading,
  findSectionEnd,
  findPageSpan,
  ABSOLUTE_CHAR_LIMIT,
  DEFAULT_CHAR_LIMIT,
} from './doc-range';

const BOOK = [
  '# Book Title',
  '',
  'Intro paragraph.',
  '',
  '## Chapter 1',
  '',
  'Chapter one body text.',
  '',
  '### Subsection A',
  '',
  'Nested content that belongs to chapter one.',
  '',
  '## Chapter 7',
  '',
  'Softness is not weakness.',
  '',
  '## Chapter 8',
  '',
  'Chapter eight body.',
].join('\n');

test('findSectionHeading locates a heading case-insensitively', () => {
  const idx = findSectionHeading(BOOK, 'Chapter 7');
  assert.notStrictEqual(idx, -1);
  assert.ok(BOOK.slice(idx).startsWith('## Chapter 7'));

  assert.notStrictEqual(findSectionHeading(BOOK, 'chapter 7'), -1, 'should be case-insensitive');
  assert.strictEqual(findSectionHeading(BOOK, 'Chapter 99'), -1, 'missing heading returns -1');
});

test('findSectionEnd stops at the next same-or-shallower heading', () => {
  const start = findSectionHeading(BOOK, 'Chapter 7');
  const end = findSectionEnd(BOOK, start);
  const section = BOOK.slice(start, end);

  assert.ok(section.includes('Softness is not weakness.'), 'includes its own body');
  assert.ok(!section.includes('Chapter 8'), 'must not bleed into the next chapter');
});

test('findSectionEnd swallows deeper subsections but not siblings', () => {
  const start = findSectionHeading(BOOK, 'Chapter 1');
  const section = BOOK.slice(start, findSectionEnd(BOOK, start));

  assert.ok(section.includes('Subsection A'), 'a deeper ### belongs to this section');
  assert.ok(section.includes('Nested content'), 'and so does its body');
  assert.ok(!section.includes('Chapter 7'), 'a sibling ## terminates the section');
});

test('section addressing returns only that section, not the rest of the document', () => {
  const r = resolveTextRange(BOOK, { section: 'Chapter 7' });
  const text = BOOK.slice(r.charOffset, r.charOffset + r.charLimit);

  assert.ok(text.includes('Softness is not weakness.'));
  assert.ok(!text.includes('Chapter 8'), 'section read must be bounded');
});

test('char_limit is hard-clamped to the absolute ceiling', () => {
  const huge = 'x'.repeat(200_000);
  const r = resolveTextRange(huge, { char_limit: 999_999 });

  assert.strictEqual(r.charLimit, ABSOLUTE_CHAR_LIMIT, 'a caller cannot request an unbounded dump');
  assert.strictEqual(r.limitSource, 'clamped');
  assert.strictEqual(r.clamped, true);
});

test('default limit applies when the caller gives no range', () => {
  const huge = 'x'.repeat(200_000);
  const r = resolveTextRange(huge, {});
  assert.strictEqual(r.charLimit, DEFAULT_CHAR_LIMIT);
  assert.strictEqual(r.limitSource, 'default');
});

test('an explicit char_offset wins over section addressing', () => {
  const r = resolveTextRange(BOOK, { section: 'Chapter 7', char_offset: 0 });
  assert.strictEqual(r.charOffset, 0, 'explicit offset is the most specific instruction');
});

test('negative and overflowing offsets are clamped, never thrown', () => {
  assert.strictEqual(resolveTextRange(BOOK, { char_offset: -50 }).charOffset, 0);
  assert.strictEqual(resolveTextRange(BOOK, { char_offset: 10_000_000 }).charOffset, BOOK.length);
  assert.strictEqual(resolveTextRange(BOOK, { char_limit: -5 }).charLimit, 0);
});

test('findPageSpan returns null when the document has no page markers', () => {
  assert.strictEqual(findPageSpan(BOOK, 1, 3), null, 'must not invent a range');
});

test('findPageSpan locates a page range when markers exist', () => {
  const paged = [
    '[page 1]', 'first page body',
    '[page 2]', 'second page body',
    '[page 3]', 'third page body',
  ].join('\n');

  const span = findPageSpan(paged, 2, 2);
  assert.ok(span, 'expected a span for page 2');
  const text = paged.slice(span.start, span.end);
  assert.ok(text.includes('second page body'));
  assert.ok(!text.includes('third page body'), 'page range must be bounded');
});

// ── PostgREST filter-injection guard (Nightwing gate, P1) ───────────────────
// `.or()` builds a filter EXPRESSION; a raw `,` or `)` in caller input breaks
// out of the clause and appends arbitrary predicates. Low impact today (fixed
// column list, no row ACL) but it defeats the session_id filter the moment a
// per-row ACL is added — fix while it is cheap.
import { sanitizeFilterValue } from './doc-library';

test('sanitizeFilterValue strips PostgREST filter metacharacters', () => {
  const attack = 'x,or(session_id.eq.victim)';
  const safe = sanitizeFilterValue(attack);

  assert.ok(!safe.includes(','), 'comma terminates an .or() clause');
  assert.ok(!safe.includes('('), 'paren opens a nested filter group');
  assert.ok(!safe.includes(')'), 'paren closes the clause');
  assert.strictEqual(safe, 'xorsession_id.eq.victim');
});

test('sanitizeFilterValue strips wildcards and escapes, and bounds length', () => {
  assert.ok(!sanitizeFilterValue('a%b*c\\d').match(/[%*\\]/), 'no ilike wildcards or escapes survive');
  assert.strictEqual(sanitizeFilterValue('y'.repeat(500)).length, 200, 'length is bounded');
});

test('sanitizeFilterValue preserves ordinary search text', () => {
  assert.strictEqual(sanitizeFilterValue('  Behavior Modification  '), 'Behavior Modification');
});

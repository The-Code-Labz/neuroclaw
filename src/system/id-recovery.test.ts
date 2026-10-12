/**
 * Garbled-id recovery — the structural gate that replaced a `distance <= 3` cutoff.
 *
 * The two assertions that carry the whole fix:
 *   1. A dropped UUID segment (the failure actually observed from local models)
 *      IS recovered. The old 3-edit cutoff rejected it — 12 edits — so the
 *      self-heal never fired on the case it was written for.
 *   2. A well-formed UUID is NEVER recovered, however close it sits. Under the
 *      old rule a real id differing by one digit was eligible, which meant a
 *      plausible pointer at another session's document could be silently
 *      answered with this session's. Structure, not distance, decides.
 *
 * Pure module — no DB, no env. Nothing here touches a database file.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWellFormedId, recoverGarbledId, levenshtein, UUID_V4_RE } from './id-recovery';

const REAL  = '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2d';
const OTHER = 'a1b2c3d4-e5f6-4a7b-9c8d-0e1f2a3b4c5d';

// ───────────────────────── structural recognition ──────────────────────────

test('canonical randomUUID output is well-formed', () => {
  assert.ok(isWellFormedId(REAL));
  assert.ok(isWellFormedId(OTHER));
  assert.ok(isWellFormedId(REAL.toUpperCase()), 'case must not matter');
  assert.ok(isWellFormedId(`  ${REAL}  `), 'surrounding whitespace is trimmed');
});

test('the shapes models actually emit are NOT well-formed', () => {
  for (const bad of [
    '',
    '   ',
    '3f2a1b8c-9d4e-4f1a-8b2c',                      // truncated
    '3f2a1b8c9d4e4f1a8b2c7e6d5a4b3c2d',             // dashes stripped
    '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2',          // one char short
    '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2dd',        // one char long
    '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3cZd',         // non-hex
    '3f2a1b8c-9d4e-1f1a-8b2c-7e6d5a4b3c2d',         // wrong version nibble
    '3f2a1b8c-9d4e-4f1a-fb2c-7e6d5a4b3c2d',         // wrong variant nibble
    'attachment_id',
  ]) {
    assert.equal(isWellFormedId(bad), false, `expected malformed: ${bad}`);
  }
});

// ─────────────────────── rule 1: well-formed ⇒ never guess ─────────────────

test('a well-formed id is never recovered, even one digit away', () => {
  // Differs from REAL in a single character and is itself a valid v4 — exactly
  // the input the old `<=3` cutoff would have happily rewritten.
  const nearMiss = '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2e';
  assert.ok(isWellFormedId(nearMiss));
  assert.equal(levenshtein(nearMiss, REAL), 1, 'guard: these are 1 edit apart');
  assert.equal(recoverGarbledId(nearMiss, [REAL]), null);
});

test('a well-formed id is not recovered even when the session holds one document', () => {
  assert.equal(recoverGarbledId(OTHER, [REAL]), null);
});

// ──────────────────── rule 2: malformed ⇒ recover in-session ───────────────

test('a dropped UUID segment IS recovered (the old <=3 cutoff missed this)', () => {
  const garbled = '3f2a1b8c-9d4e-4f1a-8b2c';           // last segment gone
  assert.equal(levenshtein(garbled, REAL), 13, 'guard: far outside a 3-edit gate');
  const got = recoverGarbledId(garbled, [REAL, OTHER]);
  assert.equal(got?.id, REAL);
});

test('stripped dashes, wrong digit and non-hex noise all recover', () => {
  for (const garbled of [
    '3f2a1b8c9d4e4f1a8b2c7e6d5a4b3c2d',
    '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2',
    '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3cZd',
    '3F2A1B8C-9D4E-4F1A-8B2C-7E6D5A4B3C2D'.replace('2D', 'XX'),
  ]) {
    assert.equal(recoverGarbledId(garbled, [REAL, OTHER])?.id, REAL, `failed on ${garbled}`);
  }
});

test('reports how large a correction was accepted', () => {
  const got = recoverGarbledId('3f2a1b8c-9d4e-4f1a-8b2c', [REAL]);
  assert.ok(got);
  assert.equal(got.distance, 13);
  assert.ok(got.similarity > 0.5 && got.similarity < 1);
});

// ─────────────────────────── refusals that matter ──────────────────────────

test('noise bearing no relation to any candidate is refused', () => {
  for (const noise of ['', '   ', 'abc', 'the-document', '0000']) {
    assert.equal(recoverGarbledId(noise, [REAL, OTHER]), null, `expected refusal: ${noise}`);
  }
});

test('an empty candidate set is refused', () => {
  assert.equal(recoverGarbledId('3f2a1b8c-9d4e-4f1a-8b2c', []), null);
});

test('an ambiguous tie is refused rather than coin-flipped', () => {
  // Equidistant from both candidates: they differ only in the final char, and
  // the garbled form drops exactly that char.
  const a = '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2a';
  const b = '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2b';
  const garbled = '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2';
  assert.equal(levenshtein(garbled, a), levenshtein(garbled, b), 'guard: truly tied');
  assert.equal(recoverGarbledId(garbled, [a, b]), null);
});

test('the closest candidate wins when the winner is unambiguous', () => {
  const garbled = 'a1b2c3d4-e5f6-4a7b-9c8d';   // clearly OTHER, not REAL
  assert.equal(recoverGarbledId(garbled, [REAL, OTHER])?.id, OTHER);
});

// ───────────────────────────── levenshtein sanity ──────────────────────────

test('levenshtein edge cases', () => {
  assert.equal(levenshtein('', ''), 0);
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('abc', ''), 3);
  assert.equal(levenshtein('abc', 'abc'), 0);
  assert.equal(levenshtein('kitten', 'sitting'), 3);
});

test('UUID_V4_RE is anchored — no substring matches', () => {
  assert.equal(UUID_V4_RE.test(`prefix${REAL}`), false);
  assert.equal(UUID_V4_RE.test(`${REAL}suffix`), false);
});

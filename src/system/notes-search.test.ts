/**
 * Notes-tab search (2026-10-03).
 *
 * Why server-side at all: `listNotes` carries only a 240-char preview, and on
 * the live corpus 345 of 347 notes are longer than that — a browser-side
 * filter over the list payload would be blind to ~99% of the content the
 * notepad exists to hold. So search runs in SQL against `content`.
 *
 * The bug class these tests exist for is LIKE wildcard leakage, measured
 * against the real corpus BEFORE the fix:
 *   `100%` unescaped -> 100 of 347 notes matched (the `%` acting as a
 *                       wildcard); escaped -> 30, the true count.
 *   `_`    unescaped -> all 347 matched; escaped -> 167.
 * A wrong result here is not an error, it is a plausible-looking list — which
 * is exactly why it needs pinning rather than eyeballing.
 *
 * Runs against a throwaway DB — never the real one. Follows the same
 * unconditional-DB_PATH-assignment + hard-refusal pattern as
 * db-fk-pragma-restore.test.ts (2026-09-25 data-loss incident): a conditional
 * assignment would let an inherited .env DB_PATH silently point this test at
 * the production database.
 */
process.env.DB_PATH = '/tmp/notes-search.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `notes-search.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { getDb, initSchema } from '../db';
import { escapeLikeQuery, searchNotes, createNote } from './notes-store';

const HUGE = 'x'.repeat(50_000);

before(() => {
  rmSync('/tmp/notes-search.test.db', { force: true });
  rmSync('/tmp/notes-search.test.db-wal', { force: true });
  rmSync('/tmp/notes-search.test.db-shm', { force: true });
  initSchema(getDb());
  getDb().prepare('DELETE FROM agent_notes').run();

  createNote({ title: 'Budget review', content: 'We hit 100% of the quota and then some.', author: 'T' });
  // The decoy that makes the wildcard test able to fail: contains "100" but NOT
  // "100%". An unescaped `%100%%` matches it (the `%` swallowing "0 requests");
  // the escaped `%100\%%` must not. Without this row the escaping test passes
  // vacuously — which it did, until a negative control caught it.
  createNote({ title: 'Throughput decoy', content: 'We reached 1000 requests per minute.', author: 'T' });
  createNote({ title: 'Snake_case guide', content: 'Prefer snake_case for column names.', author: 'T' });
  createNote({ title: 'Totally unrelated', content: 'Nothing numeric in here at all.', author: 'T' });
  createNote({ title: 'GEMINI routing', content: 'Body says nothing about the model.', author: 'T' });
  createNote({ title: 'Deep match', content: `${HUGE} NEEDLE_TOKEN ${HUGE}`, author: 'T' });
  createNote({ title: 'Archived thing', content: 'needle_token lives here too.', author: 'T' });
  getDb().prepare(`UPDATE agent_notes SET archived = 1 WHERE title = 'Archived thing'`).run();
  createNote({ title: 'Pinned note', content: 'needle_token pinned copy.', author: 'T', pinned: true });
});

const ids = (hits: { title: string }[]) => hits.map(h => h.title).sort();

// ── The wildcard-leak bug, pinned in both directions ──────────────────────

test('[unit] escapeLikeQuery escapes the three LIKE metacharacters', () => {
  assert.equal(escapeLikeQuery('100%'), '100\\%');
  assert.equal(escapeLikeQuery('snake_case'), 'snake\\_case');
  assert.equal(escapeLikeQuery('a\\b'), 'a\\\\b');
  assert.equal(escapeLikeQuery('plain'), 'plain', 'must not touch ordinary text');
});

test('[unit] a query containing % matches literally, not as a wildcard', () => {
  const hits = searchNotes({ query: '100%' });
  assert.deepEqual(ids(hits), ['Budget review'],
    'unescaped, `100%` would also drag in every note containing "100" or anything after it');
});

test('[unit] a bare _ matches a literal underscore, not any single character', () => {
  const hits = searchNotes({ query: 'snake_case' });
  assert.deepEqual(ids(hits), ['Snake_case guide'],
    'unescaped, `_` is a single-char wildcard and would match "snake case", "snakeXcase", …');
  // The degenerate case: a lone `_` must not become "match everything".
  const lone = searchNotes({ query: '_c' });
  assert.ok(!lone.some(h => h.title === 'Totally unrelated'),
    'a note with no underscore must not match an underscore query');
});

test('[unit] the snippet offset uses the RAW query, not the LIKE-escaped one', () => {
  // instr() matches literally. Feeding it the escaped `100\%` would search for
  // a backslash, return offset 0, and silently degrade to "no snippet" on any
  // query containing % or _ — a plausible-looking result, not an error.
  const [hit] = searchNotes({ query: '100%' });
  assert.ok(hit.snippet, 'expected a body snippet, got none — instr likely received the escaped form');
  assert.match(hit.snippet!, /100% of the quota/);
});

// ── Snippets ───────────────────────────────────────────────────────────────

test('[unit] a title-only hit reports titleMatch and emits no snippet', () => {
  const [hit] = searchNotes({ query: 'gemini' });
  assert.equal(hit.title, 'GEMINI routing');
  assert.equal(hit.titleMatch, true);
  assert.equal(hit.snippet, null,
    'offset 0 means "not in the body" — emitting a window sliced from an untrusted offset would be worse than none');
});

test('[unit] a deep body hit is found and its snippet is bounded, not the whole note', () => {
  const hit = searchNotes({ query: 'NEEDLE_TOKEN' }).find(h => h.title === 'Deep match');
  assert.ok(hit, 'a match 50k chars into a 100k note must still be found');
  assert.ok(hit!.snippet!.includes('NEEDLE_TOKEN'), 'the snippet must contain the term it matched');
  assert.ok(hit!.snippet!.length < 400,
    `snippet must stay bounded regardless of note size, got ${hit!.snippet!.length} chars`);
  assert.ok(hit!.chars > 100_000, 'precondition: this note really is large');
});

test('[unit] search is case-insensitive for ASCII', () => {
  assert.equal(searchNotes({ query: 'needle_token' }).length,
               searchNotes({ query: 'NEEDLE_TOKEN' }).length);
  assert.ok(searchNotes({ query: 'nEeDlE_tOkEn' }).length > 0);
});

// ── Contracts the list view depends on ─────────────────────────────────────

test('[unit] a blank or too-short query returns [] so callers fall back to listNotes', () => {
  assert.deepEqual(searchNotes({ query: '' }), []);
  assert.deepEqual(searchNotes({ query: '   ' }), []);
  assert.deepEqual(searchNotes({ query: 'a' }), [], 'single char is below the floor');
});

test('[unit] archived notes are excluded by default and included on request', () => {
  const plain = searchNotes({ query: 'needle_token' });
  assert.ok(!plain.some(h => h.title === 'Archived thing'), 'archived must be hidden by default');
  const withArchived = searchNotes({ query: 'needle_token', includeArchived: true });
  assert.ok(withArchived.some(h => h.title === 'Archived thing'), 'archived must appear when asked for');
});

test('[unit] pinned notes float to the top, matching listNotes ordering', () => {
  const hits = searchNotes({ query: 'needle_token', includeArchived: true });
  assert.equal(hits[0].title, 'Pinned note');
});

test('[unit] limit is clamped to a sane range', () => {
  assert.equal(searchNotes({ query: 'needle_token', includeArchived: true, limit: 1 }).length, 1);
  assert.ok(searchNotes({ query: 'needle_token', includeArchived: true, limit: 0 }).length >= 1,
    'limit 0 must clamp up to 1, not return nothing');
});

// ── Source guards ──────────────────────────────────────────────────────────
// The two forms of the query are not interchangeable and a mix-up produces a
// plausible result, so pin the call shape as well as the behaviour.

const storeSrc = readFileSync(join(__dirname, 'notes-store.ts'), 'utf8');
const routesSrc = readFileSync(join(__dirname, '..', 'dashboard', 'routes.ts'), 'utf8');

test('[guard] every LIKE in the notes search carries an ESCAPE clause', () => {
  const body = storeSrc.slice(storeSrc.indexOf('export function searchNotes'));
  // Per-occurrence, not a line regex: both predicates sit on ONE line, so a
  // greedy `[^\n]*` match would swallow the second and pass vacuously.
  const offsets = [...body.matchAll(/LIKE \?/g)].map(m => m.index!);
  assert.ok(offsets.length >= 2, `expected >=2 LIKE predicates in searchNotes, found ${offsets.length}`);
  for (const at of offsets) {
    const tail = body.slice(at, at + 24);
    assert.match(tail, /ESCAPE/,
      `LIKE without an adjacent ESCAPE — wildcards in user input will leak: ${tail.trim()}`);
  }
});

test('[guard] the search route does not fetch-then-filter in the handler', () => {
  const handler = routesSrc.slice(
    routesSrc.indexOf(`app.get('/api/notes',`),
    routesSrc.indexOf(`app.get('/api/notes/:id'`),
  );
  assert.ok(handler.includes('searchAgentNotes'),
    'the route must delegate to the SQL search; filtering listAgentNotes() output in JS only sees the 240-char preview');
  assert.ok(!/listAgentNotes\([^)]*\)\s*\.\s*filter/.test(handler),
    'post-filtering the summary list would silently miss ~99% of note content');
});

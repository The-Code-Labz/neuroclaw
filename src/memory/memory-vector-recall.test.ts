// Guards the query-side embedding floor.
//
// WHY A SOURCE GUARD AND NOT A BEHAVIOURAL ONE: when the vector pass silently
// returns nothing, retrieve() still returns a plausible, non-empty, correctly
// ordered list — the lexical FTS pass covers for it. There is no observable
// failure to assert on. A fixture asserting "N hits for query Q" passes
// identically whether semantic recall is alive or dead, which is exactly how
// this defect survived in production against an 81,644-row corpus with 98.2%
// embedding coverage: "hybrid" search had degraded to keyword-only and every
// test still went green.
//
// So the invariant is pinned at the source: every QUERY-side embedText call must
// pass an explicit low floor. config.embeddings.minChars (default 30) is a
// WRITE-side guard and must never be the effective floor for a search query.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');
const read = (p: string) => readFileSync(join(SRC, p), 'utf8');

/** Query-side embed call sites: file -> the call expressions that must be floored. */
const QUERY_SIDE: Array<{ file: string; fn: string }> = [
  { file: 'memory/memory-retriever.ts', fn: 'embedText' },
  { file: 'kb/kb-search.ts',            fn: 'embedKbText' },
];

test('memory-retriever passes an explicit low floor to embedText (not config minChars)', () => {
  const src = read('memory/memory-retriever.ts');

  // The bug shape: a bare embedText(query) with no second argument falls back to
  // config.embeddings.minChars (30) and kills the vector pass for short queries.
  const bare = /embedText\(\s*query\s*\)/.exec(src);
  assert.equal(
    bare, null,
    'memory-retriever.ts calls embedText(query) with NO minChars override. That inherits ' +
    'the WRITE-side floor (MEMORY_EMBEDDING_MIN_CHARS, default 30) and silently disables ' +
    'the vector pass for every query under 30 chars — i.e. nearly every real search, since ' +
    'memory-tools.ts asks agents for "2-8 keywords". Pass QUERY_MIN_CHARS.',
  );

  assert.match(
    src, /embedText\(\s*query\s*,\s*QUERY_MIN_CHARS\s*\)/,
    'the vector pass must call embedText(query, QUERY_MIN_CHARS)',
  );
});

test('QUERY_MIN_CHARS is low enough for keyword queries but still rejects blank', async () => {
  const { QUERY_MIN_CHARS } = await import('./memory-retriever');

  assert.ok(
    QUERY_MIN_CHARS >= 1,
    'must be >= 1 so a blank/whitespace-only query short-circuits without an API call',
  );
  // 8 chars covers the shortest realistic keyword query ("Bumblebee" is 9).
  assert.ok(
    QUERY_MIN_CHARS <= 8,
    `QUERY_MIN_CHARS=${QUERY_MIN_CHARS} is too high — it would re-disable the vector pass ` +
    'for short keyword queries, which is the defect this constant exists to prevent.',
  );
});

test('no query-side caller inherits the write-side embedding floor', () => {
  for (const { file, fn } of QUERY_SIDE) {
    const src = read(file);
    // Find every call to the embed fn and require a second argument.
    const calls = [...src.matchAll(new RegExp(`\\b${fn}\\(([^()]*(?:\\([^()]*\\))?[^()]*)\\)`, 'g'))];
    const queryCalls = calls.filter(m => /\b(query|q|hyde)\b/.test(m[1]));
    assert.ok(
      queryCalls.length > 0,
      `${file}: expected at least one query-side ${fn}(...) call — did the file move? ` +
      'A vacuously-passing guard is worse than none.',
    );
    for (const m of queryCalls) {
      assert.ok(
        m[1].includes(','),
        `${file}: ${fn}(${m[1].trim()}) has no minChars argument, so it inherits the ` +
        'write-side floor (default 30) and drops the vector pass for short queries.',
      );
    }
  }
});

test('the write-side floor is still sourced from config (not hardcoded away)', () => {
  const src = read('memory/embeddings.ts');
  assert.match(
    src, /minChars\s*\?\?\s*config\.embeddings\.minChars/,
    'embedText must still default to config.embeddings.minChars when no override is passed — ' +
    'the write path relies on that guard to avoid embedding trivially short memories. ' +
    'The fix is per-call-site, NOT lowering the global default.',
  );
});

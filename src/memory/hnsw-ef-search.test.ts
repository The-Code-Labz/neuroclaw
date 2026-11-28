// Guards for pgvector's hnsw.ef_search setting on the vector match RPCs.
//
// WHAT THE BUG WAS. `hnsw.ef_search` defaults to 40 and is NOT a performance
// knob — it is a hard CAP on how many candidates an HNSW-planned scan will ever
// return. Measured against live memory_index (87k rows, HNSW Index Scan) on
// 2026-11-24: request 20 -> 20, request 40 -> 40, request 50 -> 40, request
// 100 -> 40. Meanwhile memory-retriever computes its pool as
// max(limit, 3*limit, RERANK_FLOOR=50) and therefore ALWAYS asks for >= 50, so
// the reranker's "pool of 50" had never once actually been 50.
//
// WHY THIS NEEDS A SOURCE GUARD AT ALL. The failure is doubly invisible:
//
//   1. At runtime there is nothing to assert on. You get 40 perfectly
//      well-ordered rows, no error, no log line, and the lexical pass covers
//      for the shortfall — so a behavioural test on result quality passes in
//      both the capped and uncapped state.
//   2. The fix is destroyed by an unrelated action. CREATE OR REPLACE FUNCTION
//      RESETS pg_proc.proconfig to NULL (verified empirically 2026-11-24:
//      ALTER -> {hnsw.ef_search=100}, then CREATE OR REPLACE -> NULL). So an
//      `ALTER FUNCTION ... SET` applied out-of-band is silently wiped the next
//      time anyone re-applies the schema file. This is the same shape as the
//      `failure_marked` incident, where correctly-written code shipped and a
//      later migration's explicit column list quietly dropped the column while
//      every source test stayed green.
//
// So the durable form is an INLINE `set hnsw.ef_search` in the function
// definition, and these guards pin that the inline form is present AND
// positioned before `as $$` — because after `as` it is a syntax error, which
// would make a schema re-apply fail rather than silently regress. Position is
// part of the claim, not cosmetics.
//
// Source guards are a known-weak instrument: a regex cannot see whether the
// setting actually takes effect, and it cannot see a value someone lowered back
// to 40. These pin the clause and its value. The live catalog is verified
// separately in sql/2026-11-24-hnsw-ef-search.sql's documented check query.
//
// Deliberately NOT asserted: that ef_search changes row counts on kb_pages or
// doc_chunks. It does not, and asserting it would encode a false belief. Those
// tables are small enough that the planner picks an exact Seq Scan and ignores
// the index entirely (kb_pages 71 rows; doc_chunks 4.7k rows, where forcing the
// index costs 21244 vs 1008 for the seq scan). The setting is inert there and
// becomes correct only when the table grows enough for the planner to flip —
// a flip that emits no signal, which is why it is pre-placed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SQL_DIR = join(__dirname, '..', '..', 'sql');
const read = (f: string) => readFileSync(join(SQL_DIR, f), 'utf8');

// Strip SQL line comments before matching. Without this a guard happily matches
// the prose that DOCUMENTS the rule instead of the executable statement that
// IMPLEMENTS it — a trap that has already produced two false-green guards in
// this repo (the docs env-var guard and the promote-reindex guard).
function stripComments(sql: string): string {
  return sql.split('\n').filter(l => !l.trimStart().startsWith('--')).join('\n');
}

/**
 * Pull the header of every `create or replace function` in a SQL file: the text
 * from the function name up to (and excluding) the `as $$` body delimiter. The
 * inline SET clause must live in that window.
 */
function functionHeaders(sql: string): Array<{ name: string; header: string }> {
  const out: Array<{ name: string; header: string }> = [];
  const re = /create\s+or\s+replace\s+function\s+neuroclaw_kb\.(\w+)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const rest = sql.slice(m.index);
    const asAt = rest.search(/\bas\s+\$\$/i);
    // A function with no `as $$` body (e.g. language sql one-liners quoted
    // differently) is not a candidate; skip rather than mis-slice.
    if (asAt < 0) continue;
    out.push({ name: m[1], header: rest.slice(0, asAt) });
  }
  return out;
}

/** A vector match RPC is one whose header declares a `vector` parameter. */
const isVectorRpc = (h: { header: string }) => /vector\s*(\(\s*\d+\s*\))?/i.test(h.header);

// ── 1. every vector match RPC carries the inline setting ─────────────────────
for (const file of ['mem-schema.sql', 'kb-schema.sql']) {
  test(`${file}: every vector match RPC sets hnsw.ef_search inline`, () => {
    const sql = stripComments(read(file));
    const vectorFns = functionHeaders(sql).filter(isVectorRpc);

    // Vacuity guard. If the header parser silently matches nothing, the loop
    // below asserts nothing and the test is green while testing zero functions.
    assert.ok(
      vectorFns.length > 0,
      `${file}: found no vector match RPCs — the header parser or the file ` +
      `layout changed, so this guard is asserting nothing. Fix the parser.`,
    );

    for (const fn of vectorFns) {
      assert.match(
        fn.header,
        /set\s+hnsw\.ef_search\s*=\s*\d+/i,
        `${file}: ${fn.name}() has a vector parameter but no inline ` +
        `'set hnsw.ef_search' before its 'as $$' body. pgvector caps an ` +
        `HNSW-planned scan at ef_search (default 40) candidates SILENTLY, and ` +
        `an out-of-band ALTER FUNCTION is wiped by CREATE OR REPLACE. The ` +
        `clause must be in the definition itself.`,
      );
    }
  });
}

// ── 2. the value must not be silently lowered back under the request size ────
test('ef_search values are >= the largest pool any caller requests', () => {
  // memory-retriever's RERANK_FLOOR is 50 and doc-rag's RAG_RERANK_CANDIDATES
  // is settable up to 500; 100 clears the former with headroom. The point of
  // pinning a floor is that someone "tidying" this to 40 restores the bug.
  const MIN = 50;
  for (const file of ['mem-schema.sql', 'kb-schema.sql']) {
    const sql = stripComments(read(file));
    const found = [...sql.matchAll(/set\s+hnsw\.ef_search\s*=\s*(\d+)/gi)];
    assert.ok(found.length > 0, `${file}: no ef_search setting found at all`);
    for (const m of found) {
      const v = Number(m[1]);
      assert.ok(
        v >= MIN,
        `${file}: hnsw.ef_search=${v} is below ${MIN}. The retriever pool floor ` +
        `is 50, so anything under that silently truncates the reranker's ` +
        `candidate pool with no error and no log line.`,
      );
    }
  }
});

// ── 3. the clause must not be relocated into the function BODY ───────────────
// This is deliberately a different claim from guard 1, not a restatement of it.
// Guard 1 asks "is the clause in the header"; asserting the same window twice
// gives a test that cannot fail on its own — the first negative control here
// reddened both, which is how that redundancy was caught. The independently
// reachable mistake is moving the clause INSIDE the body, where a reader may
// assume it behaves like a runtime statement. As a bare `set` that is a plpgsql
// syntax error, and as `set local` it would scope to the calling transaction
// instead of the function, reintroducing the cap for anyone who does not wrap
// the call. Either way the header loses it and the cap silently returns.
test('ef_search is not relocated into the function body', () => {
  for (const file of ['mem-schema.sql', 'kb-schema.sql']) {
    const sql = stripComments(read(file));
    // Bodies are the $$ ... $$ spans; the header never contains one.
    const bodies = [...sql.matchAll(/\bas\s+\$\$([\s\S]*?)\$\$/gi)].map(m => m[1]);
    assert.ok(
      bodies.length > 0,
      `${file}: found no $$-quoted function bodies — the body parser changed, ` +
      `so this guard is asserting nothing.`,
    );
    for (const body of bodies) {
      assert.doesNotMatch(
        body,
        /set\s+(local\s+)?hnsw\.ef_search/i,
        `${file}: an ef_search SET appears inside a function BODY. It belongs ` +
        `in the header (before 'as $$'). A bare SET there is a plpgsql syntax ` +
        `error, and 'set local' scopes to the caller's transaction rather than ` +
        `the function — both silently restore the 40-candidate cap.`,
      );
    }
  }
});

// ── 4. the stale-overload hazard on match_memories stays documented ──────────
test('mem-schema.sql warns that match_memories diverges from production', () => {
  // The repo definition is the 2-arg form; live is 3-arg with the p_source
  // metric-space filter. Overloads key on the argument list, so applying this
  // file CREATES A SECOND 2-arg function beside the live one rather than
  // replacing it — and a 2-arg caller then bypasses the space filter entirely,
  // ranking across two orthogonal embedding spaces (cross-space cosine ~0.03)
  // with no error. Until the definition is reconciled, the warning IS the
  // mitigation, so losing it is a real regression.
  const raw = read('mem-schema.sql');
  assert.match(
    raw, /DANGER/i,
    'mem-schema.sql lost its stale-definition warning on match_memories. The ' +
    'repo is the 2-arg form and production is 3-arg (p_source); re-applying ' +
    'adds a second overload that silently skips the metric-space filter.',
  );
  assert.match(
    raw, /p_source/,
    'mem-schema.sql no longer names p_source. The warning must say WHICH ' +
    'argument is missing, or a reader cannot tell the forms apart.',
  );
});

// ── 5. the idempotent catch-up migration covers every live function ──────────
test('the ef_search migration covers all seven live vector RPCs', () => {
  const sql = stripComments(read('2026-11-24-hnsw-ef-search.sql'));
  const expected = [
    'match_memories',
    'match_pages',
    'match_code_examples',
    'doc_chunks_search',
    'doc_chunks_search_hybrid',
    'doc_chunks_search_notebook',
    'doc_chunks_search_notebook_hybrid',
  ];
  for (const name of expected) {
    // Require an actual ALTER targeting it, not a bare mention in prose.
    const re = new RegExp(`alter\\s+function\\s+neuroclaw_kb\\.${name}\\s*\\(`, 'i');
    assert.match(
      sql, re,
      `the ef_search migration does not ALTER ${name}(). All seven live vector ` +
      `RPCs must be covered or that one keeps the silent 40-candidate cap.`,
    );
  }
  // doc_chunks_search would also match doc_chunks_search_hybrid as a prefix;
  // assert the count so a missing distinct overload cannot hide behind one.
  const alters = [...sql.matchAll(/alter\s+function\s+neuroclaw_kb\.(\w+)\s*\(/gi)];
  const names = new Set(alters.map(m => m[1]));
  assert.equal(
    names.size, expected.length,
    `expected ${expected.length} distinct ALTER FUNCTION targets, got ` +
    `${names.size}: ${[...names].sort().join(', ')}`,
  );
});

// ── 6. the migration must preserve, not replace, existing proconfig ──────────
test('the migration documents that SET appends and search_path survives', () => {
  const raw = read('2026-11-24-hnsw-ef-search.sql');
  // The four doc_chunks_* functions carry a load-bearing
  // search_path=neuroclaw_kb,extensions,public in proconfig. Verified that
  // ALTER ... SET appends per-parameter rather than rewriting the array; a
  // future editor reaching for a wholesale proconfig rewrite would break
  // unqualified table resolution inside those bodies.
  assert.match(
    raw, /search_path/,
    'the ef_search migration no longer mentions search_path. The four ' +
    'doc_chunks_* functions depend on it in proconfig, and anyone rewriting ' +
    'proconfig wholesale instead of using SET would silently break them.',
  );
});

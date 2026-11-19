// Tests for the embedding SPACE migration tooling: the corpus re-embed script
// and the embedding_source label backfill.
//
// What is worth testing here is narrow and deliberate. Whether Preceptor
// retrieves better than OpenAI is a MEASUREMENT (see the live A/B), not an
// assertion — it moves with the corpus and the queries. What must hold
// unconditionally is that neither tool can quietly produce a corpus that LOOKS
// migrated and is not:
//
//   - the re-embed must never write a vector from the wrong lane, and must
//     never spend a run skipping every batch because the lane was merely cold;
//   - the label backfill must never stamp a space it has not measured, because
//     a WRONG label is worse than a NULL one (reembed/promote treat a labelled
//     row as known-good, so a mislabelled row is stranded forever and looks
//     fine while being unretrievable).
//
// Several of these are source guards. That is a known-weak instrument — a
// regex cannot see reachability, which is how an `if (false)` once left a
// correctly-written pass completely dead with every presence test green. So
// the guards here pin the GATE CONDITIONS and their ordering, not just the
// presence of the code, and the one genuinely behavioural claim (that the
// shared text helper is not interchangeable with an inline copy) is tested
// against the real function.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { memoryEmbedSource, EMBED_SOURCE, EMBED_DIM } from './embeddings';
import { isMissingRpcOverload } from './memory-store-supabase';

const SCRIPTS = join(__dirname, '..', '..', 'scripts');
const REEMBED  = readFileSync(join(SCRIPTS, 'reembed-memory-corpus.ts'), 'utf8');
const BACKFILL = readFileSync(join(SCRIPTS, 'backfill-embedding-source.ts'), 'utf8');
const STORE    = readFileSync(join(__dirname, 'memory-store-supabase.ts'), 'utf8');
const PROMOTE  = readFileSync(join(__dirname, '..', '..', 'sql', '2026-11-12-embedding-promote.sql'), 'utf8');

// ── the shared text helper ──────────────────────────────────────────────────

test('memoryEmbedSource is NOT interchangeable with an inline template', () => {
  // This is the whole justification for the re-embed script calling the shared
  // helper. If the two forms were provably identical for all inputs, sharing
  // it would be cosmetic and should be described that way.
  const inline = (t: string | null, s: string | null) => `${t ?? ''}\n${s ?? ''}`.trim();

  // Interior-adjacent whitespace is where they part: .trim() on the JOINED
  // string cannot reach whitespace that ends up in the middle.
  assert.equal(memoryEmbedSource('a ', ' b'), 'a\nb');
  assert.equal(inline('a ', ' b'), 'a \n b');
  assert.notEqual(memoryEmbedSource('a ', ' b'), inline('a ', ' b'));

  // A trailing newline on the title is the other case: inline yields a BLANK
  // line between the two fields.
  assert.equal(memoryEmbedSource('a\n', 'b'), 'a\nb');
  assert.equal(inline('a\n', 'b'), 'a\n\nb');
});

test('memoryEmbedSource agrees with the inline form on the shapes real rows have', () => {
  // Measured 2026-11-19: 0 of the newest 12,000 live rows diverge. These are
  // the shapes that actually occur, and the helper must not change them --
  // otherwise swapping the migration over to it would silently re-embed the
  // corpus from different text than the one claim says.
  const inline = (t: string | null, s: string | null) => `${t ?? ''}\n${s ?? ''}`.trim();
  for (const [t, s] of [
    ['title', 'summary'], ['title', null], [null, 'summary'],
    ['title', ''], ['', 'summary'], ['', ''],
  ] as Array<[string | null, string | null]>) {
    assert.equal(memoryEmbedSource(t, s), inline(t, s), `diverged on ${JSON.stringify([t, s])}`);
  }
});

test('a missing field leaves no stray newline', () => {
  // A leading/trailing newline would make "title only" embed a different
  // string than the bare title, which is the same class of silent mismatch.
  assert.equal(memoryEmbedSource('only-title', null), 'only-title');
  assert.equal(memoryEmbedSource(null, 'only-summary'), 'only-summary');
  assert.equal(memoryEmbedSource(null, null), '');
});

// ── re-embed script ─────────────────────────────────────────────────────────

test('re-embed builds its text from the shared helper, not a local copy', () => {
  assert.match(REEMBED, /memoryEmbedSource\(r\.title,\s*r\.summary\)/,
    'must call the shared helper');
  assert.ok(
    !/`\$\{r\.title[^`]*\}\\n\$\{r\.summary[^`]*\}`/.test(REEMBED),
    'the inline `${r.title}\\n${r.summary}` template must be gone, not merely shadowed',
  );
  assert.match(REEMBED, /memoryEmbedSource/, 'helper must be imported');
});

test('re-embed refuses to run unless the local lane is primary', () => {
  // Without this it would cheerfully fill the shadow column with the OLD
  // space, producing a "complete" migration that changed nothing.
  assert.match(REEMBED, /config\.embeddings\.primary\s*!==\s*'local'/);
  assert.match(REEMBED, /refusing to run[\s\S]{0,200}MEMORY_EMBEDDING_PRIMARY/);
});

test('re-embed keeps the per-batch source guard', () => {
  // The load-bearing write guard: a mid-run fallback must be skipped, never
  // written. My own A/B harness lacked this and silently measured OpenAI
  // vectors as if they were Preceptor's.
  assert.match(REEMBED, /res\.source\s*!==\s*targetSource/);
  assert.match(REEMBED, /continue;/, 'a mismatched batch must be skipped');
  // Anchored on the WRITE CALL, not on a column name: anchoring on
  // `embedding_shadow:` made this test fire when the write target changed,
  // which is test 8's job. A guard should red for its own reason only.
  assert.ok(
    REEMBED.indexOf('res.source !== targetSource') < REEMBED.indexOf('.update({'),
    'the source check must precede the row write, not follow it',
  );
});

test('re-embed warms and PROVES the lane before the row loop', () => {
  assert.match(REEMBED, /warmup|warm/i, 'a warmup must exist');
  assert.match(REEMBED, /_resetEmbedBreakers/, 'a warmup stumble must not be inherited by the run');
  assert.match(REEMBED, /refusing to run[\s\S]{0,260}warmup attempts/,
    'an unwarmable lane must abort with a reason, not start and skip everything');
  // Ordering is the claim: warming AFTER the loop starts would be pointless.
  const warmAt = REEMBED.indexOf('warmup attempts');
  const loopAt = REEMBED.indexOf('Resume-safe selection');
  assert.ok(warmAt > 0 && loopAt > 0 && warmAt < loopAt,
    'the warmup gate must come before the page loop');
});

test('re-embed writes ONLY the shadow column, never the live vector', () => {
  // `embedding` must stay authoritative for the whole run, or retrieval is
  // served from a half-migrated mixed-space table.
  assert.match(REEMBED, /embedding_shadow:/);
  assert.match(REEMBED, /embedding_shadow_source:/);
  assert.ok(
    !/\.update\(\{\s*embedding:/.test(REEMBED),
    'must never update the live `embedding` column',
  );
});

test('re-embed selection is resume-safe and width-checked', () => {
  assert.match(REEMBED, /\.is\('embedding_shadow',\s*null\)/, 'resume on shadow-is-null');
  assert.match(REEMBED, /vec\.length\s*!==\s*EMBED_DIM/, 'a wrong-width vector is never stored');
});

// ── label backfill ──────────────────────────────────────────────────────────

test('backfill is dry-run unless --apply is passed', () => {
  assert.match(BACKFILL, /const apply\s*=\s*process\.argv\.includes\('--apply'\)/);
  assert.match(BACKFILL, /if \(!apply\)[\s\S]{0,200}DRY RUN/);
  // The dry run must return BEFORE the write stage.
  assert.ok(
    BACKFILL.indexOf('DRY RUN') < BACKFILL.indexOf('labelled += ids.length'),
    'the dry-run return must precede the labelling loop',
  );
});

test('backfill aborts outright if any sampled row is in the local space', () => {
  // One local-side row falsifies the premise ("no local lane was deployed in
  // the gap window"). Labelling anyway would strand those rows in a space
  // nothing re-embeds, while making them look verified.
  assert.match(BACKFILL, /if \(wrongSpace > 0\)/);
  assert.match(BACKFILL, /refusing to label[\s\S]{0,220}PRECEPTOR space/);
  assert.ok(
    BACKFILL.indexOf('if (wrongSpace > 0)') < BACKFILL.indexOf('if (!apply)'),
    'the falsification check must run before the apply branch',
  );
});

test('backfill requires BOTH an absolute floor and a margin, not just "closer"', () => {
  // A 0.31-vs-0.29 win is not evidence of a metric space. Requiring only
  // `cOai > cLoc` would pass a row whose text drifted after it was embedded
  // and which matches neither space.
  assert.match(BACKFILL, /MIN_SELF_COSINE/);
  assert.match(BACKFILL, /MIN_MARGIN/);
  assert.match(BACKFILL, /cOai >= MIN_SELF_COSINE && cOai - cLoc >= MIN_MARGIN/,
    'both conditions must be ANDed');
  // And the thresholds must be meaningful values, not 0.
  const floor  = /MIN_SELF_COSINE\s*=\s*([0-9.]+)/.exec(BACKFILL);
  const margin = /MIN_MARGIN\s*=\s*([0-9.]+)/.exec(BACKFILL);
  assert.ok(floor && Number(floor[1]) >= 0.5, 'self-cosine floor must be a real bound');
  assert.ok(margin && Number(margin[1]) >= 0.2, 'margin must be a real bound');
});

test('backfill trusts the REPORTED source, not the requested lane', () => {
  // Setting MEMORY_EMBEDDING_PRIMARY does not guarantee which lane answered:
  // a cold or busy local box falls back to OpenAI. Comparing two vectors that
  // both came from OpenAI would "verify" every row for the wrong reason --
  // which is exactly how my first A/B harness produced two identical arms.
  assert.match(BACKFILL, /\.source === EMBED_SOURCE\.openai/);
  assert.match(BACKFILL, /\.source === EMBED_SOURCE\.preceptor/);
  assert.match(BACKFILL, /if \(!oaiOk \|\| !locOk\)/, 'an un-comparable row must be skipped');
});

test('backfill never overwrites an existing label', () => {
  // The predicate is repeated inside the UPDATE, not just in the SELECT, so a
  // concurrent writer that labels a row between the page read and the write
  // is not clobbered.
  assert.match(BACKFILL, /\.update\(\{ embedding_source: TARGET \}\)[\s\S]{0,120}\.is\('embedding_source',\s*null\)/);
});

test('backfill samples both ends of the gap window with an explicit order', () => {
  // An unordered postgres range query has no stable order at all -- that cost
  // 37% of a corpus scan once. And sampling one end only would miss a lane
  // change that happened partway through the window.
  assert.match(BACKFILL, /\.order\('created_at',\s*\{ ascending: asc \}\)/);
  assert.match(BACKFILL, /pick\(true\)/);
  assert.match(BACKFILL, /pick\(false\)/);
});

test('backfill refuses a sample that is mostly ambiguous', () => {
  assert.match(BACKFILL, /verified \/ comparable < 0\.8/);
  assert.match(BACKFILL, /if \(comparable === 0\)/, 'zero comparable rows must abort, not divide by zero');
});

test('backfill labels with the shared constant, never a string literal', () => {
  assert.match(BACKFILL, /const TARGET = EMBED_SOURCE\.openai/);
  assert.ok(
    !/embedding_source: '[a-z]/.test(BACKFILL),
    'no hardcoded source string -- that is the job-worker bug this whole change undoes',
  );
  // Sanity: the constants the script relies on are the ones production uses.
  assert.equal(EMBED_SOURCE.openai, 'openai-3-small');
  assert.equal(EMBED_DIM, 1536);
});

// ── the reader filter ───────────────────────────────────────────────────────
//
// The database gained an optional p_source parameter on 2026-11-12 and the only
// caller never passed it, so the metric-space guard sat in the schema doing
// nothing for a week. These pin that it is engaged, and — more importantly —
// that the one path which deliberately DROPS the filter can only be reached by
// a missing-overload error and nothing else.

test('matchByVector passes the source filter, from config not a literal', () => {
  assert.match(STORE, /rpc\('match_memories',\s*\{\s*\.\.\.args,\s*p_source:\s*config\.embeddings\.corpusSource\s*\}\)/);
  assert.ok(
    !/p_source:\s*['"]/.test(STORE),
    'a hardcoded space would let the reader disagree with the boot interlock that cleared the cutover',
  );
});

test('the unfiltered retry is reachable ONLY via a missing-overload error', () => {
  // The whole safety argument rests on this: an unfiltered call ranks across
  // spaces and returns confident nonsense. Any OTHER error must fall through to
  // the fail-soft `return []`, not silently re-open that hole.
  const retry = /if \(error && isMissingRpcOverload\(error\)\) \{[\s\S]*?\}\s*\n\s*if \(error\) \{ logger\.warn\('mem: match_memories failed'/;
  assert.match(STORE, retry);
  // ...and the fallback really is the 2-arg shape, i.e. filter dropped.
  assert.match(STORE, /\(\{ data, error \} = await getSupabase\(\)\.rpc\('match_memories', args\)\)/);
});

test('the degraded-mode warning fires once per process, not once per recall', () => {
  assert.match(STORE, /if \(!warnedNoSourceFilter\) \{\s*\n\s*warnedNoSourceFilter = true;/);
});

test('isMissingRpcOverload matches PostgREST\'s no-such-overload code', () => {
  assert.equal(isMissingRpcOverload({ code: 'PGRST202', message: 'anything at all' }), true);
});

test('isMissingRpcOverload matches the message form only when p_source is named', () => {
  // A client that surfaces text without a code still has to be handled...
  assert.equal(isMissingRpcOverload({
    message: 'Could not find the function neuroclaw_kb.match_memories(match_count, p_source, query_embedding) in the schema cache',
  }), true);
  // ...but "function missing" WITHOUT the new parameter means match_memories
  // itself is absent. That is a real fault to surface, not one to retry around
  // — the retry would fail identically and the warning would blame the wrong
  // thing.
  assert.equal(isMissingRpcOverload({
    message: 'Could not find the function neuroclaw_kb.match_memories(match_count, query_embedding) in the schema cache',
  }), false);
});

test('isMissingRpcOverload does NOT swallow real failures', () => {
  // Each of these previously had to NOT drop the metric-space filter. A
  // timeout that read as "no such overload" would silently serve cross-space
  // results for the duration of an outage.
  for (const err of [
    { code: '57014', message: 'canceling statement due to statement timeout' },
    { code: 'PGRST301', message: 'JWT expired' },
    { code: '42501', message: 'permission denied for table memory_index' },
    { code: 'XX000', message: 'internal server error' },
    { message: 'fetch failed' },
    { message: '' },
  ]) {
    assert.equal(isMissingRpcOverload(err), false, `must not match: ${JSON.stringify(err)}`);
  }
  assert.equal(isMissingRpcOverload(null), false);
  assert.equal(isMissingRpcOverload(undefined), false);
});

// ── the label backfill's write budget ───────────────────────────────────────

test('the label page starts inside BOTH measured ceilings', () => {
  const m = BACKFILL.match(/let page = (\d+);/);
  assert.ok(m, 'page size must be a named variable, not inline in .limit()');
  const page = parseInt(m![1], 10);
  // Two limits, and the tighter one is not the obvious one. URI length caps at
  // ~200 ids (250 -> "URI too long"), but the statement timeout caps far
  // lower: 50 rows took 6.2s and 100 was cancelled outright, because every
  // UPDATE here rewrites a row carrying a 1536-dim vector plus its pgvector
  // index entry. Both failures appeared ONLY on --apply; the dry run returns
  // before Stage 2 and could never have caught either.
  assert.ok(page <= 50, `page ${page} exceeds the measured timeout ceiling (100 was cancelled, 50 took 6.2s)`);
  assert.ok(page > 0);
});

test('the page shrinks on a size-bound failure instead of aborting the run', () => {
  assert.match(BACKFILL, /page = Math\.max\(1, Math\.floor\(page \/ 2\)\)/);
  // `continue`, not `throw` — the whole point is finishing unattended.
  assert.match(BACKFILL, /retrying at \$\{page\}`\); continue; \}/);
});

test('shrink-and-retry is reserved for size-bound errors only', () => {
  // A permissions or schema error fails identically at page 1, so halving
  // through it would burn ~25 pointless round trips and then report the same
  // message with a misleading page size attached. Pin the GATE, not the retry.
  assert.match(BACKFILL, /const sizeBound = \/statement timeout\|URI too long\|canceling statement\/i\.test\(uErr\.message\)/);
  assert.match(BACKFILL, /if \(sizeBound && page > 1\)/);
  assert.match(BACKFILL, /throw new Error\(`update: \$\{uErr\.message\}`\)/);
});

test('the label update still repeats its predicate after the page shrink', () => {
  // Shrinking the page must not have cost the never-overwrite guarantee.
  assert.match(BACKFILL, /\.in\('id', ids\)\.is\('embedding_source', null\)/);
});

// ── the promote step's lock profile ─────────────────────────────────────────

test('promote refuses a partial migration', () => {
  assert.match(PROMOTE, /refusing to promote: % embedded rows have no shadow vector yet/);
  assert.match(PROMOTE, /where embedding is not null\s*\n\s*and embedding_shadow is null/);
});

test('promote keeps the old vectors recoverable', () => {
  assert.match(PROMOTE, /add column if not exists embedding_openai_archive vector\(1536\)/);
  // The copy must happen BEFORE the swap, or it archives the new vectors.
  const archiveAt = PROMOTE.indexOf('set embedding_openai_archive = embedding');
  const swapAt    = PROMOTE.indexOf('set embedding        = embedding_shadow');
  assert.ok(archiveAt > 0 && swapAt > 0 && archiveAt < swapAt, 'archive copy must precede the swap');
});

test('promote contains NO table-wide reindex', () => {
  // Measured 2026-11-19: memory_index carries a 677 MB HNSW index, and the
  // PostgREST role has lock_timeout=8s. A non-CONCURRENT `reindex table` holds
  // ACCESS EXCLUSIVE for the whole rebuild, so every memory read HARD FAILS
  // for its duration -- plausibly hours, since maintenance_work_mem is 64 MB
  // against a graph needing ~600 MB. And it is not needed for correctness: an
  // UPDATE to a vector column is maintained incrementally by HNSW.
  //
  // Strip `--` comments FIRST. The removal is documented in that very file, so
  // a guard reading the prose trips on the explanation of its own rule — which
  // is exactly how this failed on its first run. What matters is what postgres
  // EXECUTES, so that is what gets inspected.
  const exec = PROMOTE.replace(/--[^\n]*/g, '');
  assert.ok(
    !/^\s*reindex\s+table/im.test(exec),
    'a table-wide reindex here is an hours-long hard outage on memory recall',
  );
  // Any reindex that actually RUNS must be concurrent, and index-scoped.
  for (const m of exec.match(/reindex[^;\n]*/gim) ?? []) {
    assert.match(m, /reindex index concurrently/i, `non-concurrent reindex: ${m}`);
  }
  // Sanity: the stripper must not have eaten the whole file and made this vacuous.
  assert.match(exec, /update neuroclaw_kb\.memory_index/);
});

test('promote does not try to run CONCURRENTLY inside its transaction', () => {
  // CONCURRENTLY is illegal in a transaction block, so a well-meant fix that
  // simply added the keyword in place would fail at paste time.
  const body = PROMOTE.slice(PROMOTE.indexOf('begin;'), PROMOTE.indexOf('commit;'));
  assert.ok(!/concurrently/i.test(body), 'CONCURRENTLY cannot run between begin; and commit;');
});

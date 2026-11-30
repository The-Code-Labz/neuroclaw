/**
 * Retrieval dilution P0 — relevance floor + exempt preinject cap.
 * Spec: docs/specs/2026-10-28-memory-retrieval-dilution-p0.md §5 (test plan).
 *
 * Run with:  npx tsx --test --experimental-test-module-mocks \
 *              src/memory/memory-retrieval-dilution.test.ts
 * (mock.module needs that flag — same requirement as the pre-existing
 *  compactor-summary-upsert.test.ts and compactor-relevance.test.ts.)
 *
 * ── WHY THIS FILE IS SHAPED THE WAY IT IS ──
 *
 * Both changes here have a failure mode that unit tests CANNOT see, and it is
 * the same one that let the echo guard ship inert: the pure function works, the
 * call site ignores it, and a suite of unit tests on the pure function stays
 * green while the feature is dead in production. So every behaviour is pinned
 * twice, on two separate planes:
 *
 *   • the FILTER plane — passesRelevanceFloor / applyExemptCap in isolation.
 *     Proves the rule is right. Proves nothing about whether it runs.
 *   • the WIRING plane — a seeded fake store driven end-to-end through
 *     searchStore() and the real preinject composer, asserting on the OUTPUT
 *     (hit list, emitted block string). Proves the rule runs, and — for the
 *     floor — that it runs in the one position that matters.
 *
 * The floor's position is load-bearing, not stylistic. Applied PRE-blend it
 * stops a popular decay-exempt row from being admitted. Applied POST-blend the
 * same row's 0.4*baseline has already been added, so it clears the floor and
 * the defect survives untouched. The junk fixture below is arithmetically
 * constructed so that a post-blend floor READMITS it — see JUNK_POSTBLEND.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/* ─────────────────────────────── fake store ──────────────────────────────── */

type FakeRow = {
  id: string; type: string; title: string; summary: string | null; tags: string | null;
  importance: number; salience: number; agent_id: string | null; session_id: string | null;
  vault_note_id: null; vault_path: null; created_at: string; last_accessed: null;
  similarity?: number;
};

const NOW = new Date().toISOString();

function row(p: Partial<FakeRow> & { id: string; type: string; title: string }): FakeRow {
  return {
    summary: `${p.title} summary body`, tags: null,
    importance: 0.9, salience: 0.9, agent_id: null, session_id: null,
    vault_note_id: null, vault_path: null, created_at: NOW, last_accessed: null,
    ...p,
  };
}

/** Rows the VECTOR pass returns, each with a forced cosine. Mutated per test. */
let vectorRows: FakeRow[] = [];
/** Rows the LEXICAL pass returns. Mutated per test. */
let lexicalRows: FakeRow[] = [];
/** When false, embedText() returns null and the vector pass never runs. */
let embeddingsAvailable = true;

mock.module('./memory-store', {
  namedExports: {
    getMemoryStore: async () => ({
      matchByVector:      async () => vectorRows,
      searchMemoryIndex:  async () => lexicalRows,
      listSupersededIds:  async () => [] as string[],
      touchMemoryAccess:  async () => {},
    }),
    resetMemoryStore: () => {},
  },
});

mock.module('./embeddings', {
  namedExports: {
    embedText: async () => (embeddingsAvailable ? { vector: new Float32Array([1, 0, 0]), model: 'fake' } : null),
    packVector:   (v: Float32Array) => Buffer.from(v.buffer),
    unpackVector: () => null,
    cosine:       () => 0,
  },
});

mock.module('./memory-service', {
  namedExports: {
    // retrieve() fires this per hit. Stubbed so the probe of a filter can never
    // be the thing that writes to the store it is filtering.
    touchMemoryAccess: async () => {},
    indexMemory:       async () => ({}),
    listMemoryIndex:   async () => [],
  },
});

beforeEach(() => {
  vectorRows = [];
  lexicalRows = [];
  embeddingsAvailable = true;
  delete process.env.MEMORY_RELEVANCE_FLOOR;
  delete process.env.MEMORY_PREINJECT_EXEMPT_MAX;
  // Pin the rerank stage OFF: this file tests the relevance floor and preinject
  // cap planes. With RAG_RERANK_ENABLED left to the environment, the fixtures
  // below (fake rows with fake text) would be rescored by the real cross-encoder
  // service and gated by the logit floor — this suite has no reranker mock, and
  // its assertions would silently test the rerank plane instead of the floor
  // plane. The rerank stage's own plane is memory-rerank.test.ts.
  delete process.env.RAG_RERANK_ENABLED;
  process.env.MEMORY_PREINJECT_MAX     = '3';
  process.env.MEMORY_MMR_LAMBDA        = '1';   // disable MMR: it reorders, and
                                                // this file is testing admission
  process.env.MEMORY_SUPERSEDE_EXCLUDE = 'false';
});

/* ───────────── the two fixtures the wiring tests are built around ────────── */

/**
 * JUNK: a decay-exempt row with maximal popularity and near-zero relevance.
 * This is the defect in a single row — procedural type (never decays), salience
 * and importance both 0.95, cosine pinned at matchByVector's own 0.30 cutoff.
 */
const JUNK = row({
  id: 'junk-1', type: 'procedural', title: 'Immortal Popular Procedure',
  salience: 0.95, importance: 0.95, similarity: 0.30,
});

/** REAL: an ordinary episodic row that actually answers the query. */
const REAL = row({
  id: 'real-1', type: 'episodic', title: 'Actual Answer To The Question',
  salience: 0.70, importance: 0.70, similarity: 0.72,
});

const FLOOR = 0.40;

/**
 * The arithmetic that makes the mutation test possible, asserted rather than
 * assumed. JUNK's blended composite is
 *   0.6*0.30 + 0.4*rankScore(0.95, 0.95, now, 'procedural') = 0.18 + ~0.38
 * which is comfortably ABOVE the 0.40 floor, while its relevance TERM (0.30) is
 * below it. So:
 *   floor pre-blend  -> JUNK is skipped        (correct)
 *   floor post-blend -> JUNK clears it, 0.56+  (the defect, undetected)
 * If a future change to rankScore breaks this inequality the mutation test
 * silently stops catching anything, so it is pinned here as its own assertion.
 */
test('JUNK_POSTBLEND: the fixture actually distinguishes pre- from post-blend', async () => {
  const { rankScore } = await import('./memory-scorer');
  const baseline = rankScore({ salience: 0.95, importance: 0.95, created_at: NOW, type: 'procedural' });
  const composite = 0.6 * 0.30 + 0.4 * baseline;

  assert.ok(
    0.30 < FLOOR,
    'JUNK relevance term must be BELOW the floor, or the pre-blend filter has nothing to do',
  );
  assert.ok(
    composite > FLOOR,
    `JUNK composite ${composite.toFixed(3)} must be ABOVE the floor (${FLOOR}), or a post-blend ` +
    'floor would also reject it and the mutation test could not tell the two placements apart. ' +
    'This is the inequality the whole dilution defect lives in: popularity carrying an ' +
    'irrelevant row over an admission threshold.',
  );
});

/* ═══════════════════════ 1. passesRelevanceFloor (filter plane) ═══════════ */

test('1. passesRelevanceFloor — floor disabled admits everything', async () => {
  const { passesRelevanceFloor } = await import('./memory-retriever');
  for (const rel of [0, 0.01, 0.3, 0.99, 1]) {
    assert.equal(passesRelevanceFloor(rel, 0), true, `floor 0 must admit relevance ${rel}`);
  }
  // A negative or NaN floor is "disabled" too — a misconfigured env value must
  // not be able to empty recall.
  assert.equal(passesRelevanceFloor(0.1, -1), true);
  assert.equal(passesRelevanceFloor(0.1, NaN), true);
});

test('1. passesRelevanceFloor — boundary is inclusive, below is rejected', async () => {
  const { passesRelevanceFloor } = await import('./memory-retriever');
  assert.equal(passesRelevanceFloor(0.40, 0.40), true,  'relevance EQUAL to the floor is admitted');
  assert.equal(passesRelevanceFloor(0.41, 0.40), true);
  assert.equal(passesRelevanceFloor(0.3999, 0.40), false);
  assert.equal(passesRelevanceFloor(0, 0.40), false);
});

test('1. passesRelevanceFloor — unknowable relevance fails OPEN at any floor', async () => {
  const { passesRelevanceFloor } = await import('./memory-retriever');
  for (const floor of [0.01, 0.4, 0.9, 1]) {
    assert.equal(
      passesRelevanceFloor(null, floor), true,
      'null means UNKNOWABLE, not zero. Rejecting it would turn a query FTS cannot parse ' +
      'from degraded ranking into no results at all.',
    );
    assert.equal(passesRelevanceFloor(NaN, floor), true, 'NaN must fail open, not delete recall');
    assert.equal(passesRelevanceFloor(Infinity, floor), true);
  }
});

/* ═════════════════ 2. vector pass — wiring plane (OUTPUT assertion) ═══════ */

test('2. floor ON — popular irrelevant row is absent from search_memory output', async () => {
  process.env.MEMORY_RELEVANCE_FLOOR = String(FLOOR);
  vectorRows = [JUNK, REAL];
  const { searchMemoryTool } = await import('./memory-tools');

  const res = await searchMemoryTool({ query: 'vector floor on probe' });
  const titles = [...res.memory, ...res.procedures, ...res.insights, ...res.preferences].map(h => h.title);

  assert.ok(
    titles.includes(REAL.title),
    'the genuinely relevant row must survive the floor — a floor that drops real hits is a ' +
    'recall regression dressed as a fix',
  );
  assert.ok(
    !titles.includes(JUNK.title),
    'the popular decay-exempt row with 0.30 relevance must NOT be admitted. If it is here, ' +
    'either searchStore discards passesRelevanceFloor\'s result, or it applies the floor AFTER ' +
    'blending — where 0.4*baseline has already carried the row over. This assertion is the ' +
    'whole point of the change; the unit tests above cannot see it.',
  );
});

test('2. floor OFF — both rows present (kill switch is byte-identical)', async () => {
  process.env.MEMORY_RELEVANCE_FLOOR = '0';
  vectorRows = [JUNK, REAL];
  const { searchMemoryTool } = await import('./memory-tools');

  const res = await searchMemoryTool({ query: 'vector floor off probe' });
  const titles = [...res.memory, ...res.procedures, ...res.insights, ...res.preferences].map(h => h.title);

  assert.ok(titles.includes(REAL.title));
  assert.ok(
    titles.includes(JUNK.title),
    'MEMORY_RELEVANCE_FLOOR=0 is the documented kill switch and must restore pre-floor ' +
    'behaviour exactly — including re-admitting the junk row',
  );
});

test('2. floor applies to search_memory, not only preinject (spec §10 Q1 ruling)', async () => {
  // Pinned separately because the alternative design discussed in the spec —
  // passing the floor as a retrieve() option — would have made the tool path
  // unfiltered while preinject was clean, and nothing else in this suite would
  // have noticed.
  process.env.MEMORY_RELEVANCE_FLOOR = String(FLOOR);
  vectorRows = [JUNK];
  const { searchMemoryTool } = await import('./memory-tools');
  const res = await searchMemoryTool({ query: 'tool path floor probe' });
  assert.equal(
    res.total, 0,
    'search_memory must be filtered by the same floor. Junk surfacing in the tool is the same ' +
    'disease as junk surfacing in preinject.',
  );
});

/* ═════════════════ 3. lexical pass — symmetry and fail-open ═══════════════ */

test('3. lexical pass — the floor rejects a low-coverage popular row', async () => {
  process.env.MEMORY_RELEVANCE_FLOOR = '0.50';   // above LEXICAL_MATCH_FLOOR (0.35)
  embeddingsAvailable = false;                   // lexical-only path
  // Zero query-token coverage => lexicalRelevanceFor clamps to LEXICAL_MATCH_FLOOR
  // (0.35), which is below this floor. Popularity is maximal, so only a
  // RELEVANCE-term floor can reject it.
  lexicalRows = [row({
    id: 'lex-junk', type: 'preference', title: 'Unrelated Immortal Preference',
    summary: 'nothing to do with the query at all', salience: 0.95, importance: 0.95,
  })];
  const { searchMemoryTool } = await import('./memory-tools');

  const res = await searchMemoryTool({ query: 'zqxwv kryptonite flangle' });
  assert.equal(
    res.total, 0,
    'the lexical pass must apply the SAME floor as the vector pass — the two passes are merged ' +
    'and sorted on one list, so a floor on only one of them re-creates the incomparable-scales ' +
    'defect D5 fixed',
  );
});

test('3. lexical pass — a well-covered row survives the same floor', async () => {
  process.env.MEMORY_RELEVANCE_FLOOR = '0.50';
  embeddingsAvailable = false;
  lexicalRows = [row({
    id: 'lex-real', type: 'episodic', title: 'Proxmox virtio display fix',
    summary: 'proxmox virtio display fix details', salience: 0.6, importance: 0.6,
  })];
  const { searchMemoryTool } = await import('./memory-tools');

  const res = await searchMemoryTool({ query: 'proxmox virtio display fix' });
  assert.equal(res.total, 1, 'full query-token coverage scores ~1.0 relevance and must be admitted');
});

test('3. lexical baseline-only fallback — floor fails OPEN on unknowable relevance', async () => {
  process.env.MEMORY_RELEVANCE_FLOOR = '0.99';   // maximal floor
  process.env.MEMORY_LEXICAL_RELEVANCE_ENABLED = 'false';  // forces qTokens empty
  embeddingsAvailable = false;
  lexicalRows = [row({ id: 'lex-fallback', type: 'semantic', title: 'Baseline Only Row' })];
  try {
    const { searchMemoryTool } = await import('./memory-tools');
    const res = await searchMemoryTool({ query: 'baseline only fallback probe' });
    assert.equal(
      res.total, 1,
      'with the lexical relevance term disabled, relevance is UNKNOWABLE and the floor must not ' +
      'apply — even at 0.99. Dropping these would make an unparseable query return nothing ' +
      'instead of ranking poorly, which is a worse failure than the one the floor fixes.',
    );
  } finally {
    delete process.env.MEMORY_LEXICAL_RELEVANCE_ENABLED;
  }
});

/* ═════════ 4. mutation guard — the floor must be PRE-blend, in both passes ═ */

test('4. mutation guard — floor is applied to the relevance term, not the blend', () => {
  const src = readFileSync(join(__dirname, 'memory-retriever.ts'), 'utf8');

  // Source-level companion to the behavioural test above. Behaviour catches a
  // post-blend floor on THIS fixture; this catches the family of placements
  // where the floor is handed something other than the raw relevance term.
  // `!passesRelevanceFloor(` rather than a bare name match: the exported
  // declaration in this same file would otherwise count as a third "call site"
  // (its parameter list reads `relevance: number | null,`), and the count below
  // would be off by one forever.
  const calls = [...src.matchAll(/!passesRelevanceFloor\(\s*([^,]+),/g)].map(m => m[1].trim());
  assert.equal(
    calls.length, 2,
    `expected exactly 2 passesRelevanceFloor call sites (vector + lexical), found ${calls.length}. ` +
    'Both retrieval passes must be gated, or the ungated one re-admits everything the other ' +
    'rejects — the two lists are merged.',
  );
  for (const arg of calls) {
    assert.ok(
      /similarity|lexRel/.test(arg),
      `passesRelevanceFloor(${arg}, ...) is not being passed a relevance TERM. It must receive ` +
      'row.similarity (vector) or lexRel (lexical). Passing a blended/composite score is the ' +
      'defect: the blend is where 0.4*baseline enters, so a floor downstream of it still lets ' +
      'popularity admit an irrelevant row.',
    );
    assert.ok(
      !/0\.6|0\.4|blend|scored|composite/.test(arg),
      `passesRelevanceFloor(${arg}, ...) looks like a post-blend score, not a relevance term`,
    );
  }

  // `continue`, not a score adjustment: the skip has to happen before the row
  // enters `merged`, or it still consumes a slot / reaches rowSink / gets
  // touched by retrieve().
  assert.match(
    src, /if \(!passesRelevanceFloor\([^)]*\)\) \{ flooredOut\+\+; continue; \}/,
    'each floor check must SKIP the candidate outright (continue), not demote its score',
  );
});

/* ═══════════════════════ 5. applyExemptCap (filter plane) ═════════════════ */

const decayClass = (t: string) => (['procedural', 'procedure', 'preference', 'user_model', 'agent'].includes(t)
  ? 'exempt' as const : 'full' as const);

const h = (type: string, title: string, score: number) => ({ type, title, score });

test('5. applyExemptCap — cap off returns the input unchanged, by reference', async () => {
  const { applyExemptCap } = await import('./memory-tools');
  const hits = [h('procedural', 'a', 0.9), h('preference', 'b', 0.8), h('episodic', 'c', 0.7)];
  for (const cap of [0, -1, NaN]) {
    const r = applyExemptCap(hits, cap, decayClass);
    assert.equal(r.kept, hits, `cap=${cap} must return the SAME array reference (byte-identical path)`);
    assert.equal(r.dropped, 0);
  }
});

test('5. applyExemptCap — at or under the cap is untouched', async () => {
  const { applyExemptCap } = await import('./memory-tools');
  const hits = [h('procedural', 'a', 0.9), h('episodic', 'c', 0.7)];
  const r = applyExemptCap(hits, 1, decayClass);
  assert.equal(r.kept, hits, 'exactly-at-cap must not copy or reorder');
  assert.equal(r.dropped, 0);
});

test('5. applyExemptCap — keeps top-cap exempt by score, drops the rest', async () => {
  const { applyExemptCap } = await import('./memory-tools');
  const hits = [
    h('procedural', 'exempt-high', 0.90),
    h('episodic',   'plain-1',     0.85),
    h('preference', 'exempt-mid',  0.70),
    h('user_model', 'exempt-low',  0.60),
    h('semantic',   'plain-2',     0.50),
  ];
  const r = applyExemptCap(hits, 1, decayClass);
  assert.equal(r.dropped, 2);
  assert.deepEqual(r.kept.map(x => x.title), ['exempt-high', 'plain-1', 'plain-2'],
    'highest-scoring exempt survives; the other two exempt rows drop; NON-exempt rows are ' +
    'never dropped by this cap and keep their original relative order');

  const r2 = applyExemptCap(hits, 2, decayClass);
  assert.equal(r2.dropped, 1);
  assert.deepEqual(r2.kept.map(x => x.title), ['exempt-high', 'plain-1', 'exempt-mid', 'plain-2']);
});

test('5. applyExemptCap — user_model/agent count as exempt (they land in Other)', async () => {
  const { applyExemptCap } = await import('./memory-tools');
  // The per-group bug this guards: these two types are exempt but categorize()
  // files them under `Other`, so a cap scoped to Procedures/Preferences would
  // report compliance on a block that is entirely immortal.
  const hits = [h('user_model', 'um', 0.9), h('agent', 'ag', 0.8), h('episodic', 'ep', 0.7)];
  const r = applyExemptCap(hits, 1, decayClass);
  assert.equal(r.dropped, 1);
  assert.deepEqual(r.kept.map(x => x.title), ['um', 'ep']);
});

test('5. applyExemptCap — missing score treated as 0, ties resolve by input order', async () => {
  const { applyExemptCap } = await import('./memory-tools');
  const hits = [
    { type: 'procedural', title: 'first-tie',  score: 0.5 },
    { type: 'procedural', title: 'second-tie', score: 0.5 },
    { type: 'preference', title: 'no-score' } as { type: string; title: string; score?: number },
  ];
  const r = applyExemptCap(hits, 1, decayClass);
  assert.deepEqual(r.kept.map(x => x.title), ['first-tie'],
    'equal scores must resolve deterministically to the earlier (better-ranked) row, and an ' +
    'absent score must not win');
  assert.equal(r.dropped, 2);
});

test('5. applyExemptCap — duplicate titles do not smuggle extra rows through', async () => {
  const { applyExemptCap } = await import('./memory-tools');
  // Dream-cycle merging mints near-identical titles, so a title-keyed keep-set
  // would keep BOTH of these and under-drop exactly where capping matters most.
  const hits = [
    h('procedural', 'Novel Chapter Length', 0.9),
    h('procedural', 'Novel Chapter Length', 0.8),
    h('procedural', 'Novel Chapter Length', 0.7),
  ];
  const r = applyExemptCap(hits, 1, decayClass);
  assert.equal(r.kept.length, 1, 'identity-keyed, not title-keyed');
  assert.equal(r.dropped, 2);
});

/* ═══════════ 6. preinject block — wiring plane (OUTPUT assertion) ═════════ */

/** The emitted block, driven end-to-end through the real retriever. */
async function block(query: string): Promise<string> {
  const { buildMemoryContextBlock } = await import('./memory-tools');
  return buildMemoryContextBlock({ query, agentId: null });
}

const THREE_EXEMPT = [
  row({ id: 'e1', type: 'procedural', title: 'Exempt Alpha', salience: 0.95, importance: 0.95, similarity: 0.90 }),
  row({ id: 'e2', type: 'preference', title: 'Exempt Beta',  salience: 0.90, importance: 0.90, similarity: 0.85 }),
  row({ id: 'e3', type: 'user_model', title: 'Exempt Gamma', salience: 0.85, importance: 0.85, similarity: 0.80 }),
];

test('6. cap=1 — a 3-exempt block emits exactly one exempt line', async () => {
  process.env.MEMORY_PREINJECT_EXEMPT_MAX = '1';
  process.env.MEMORY_PREINJECT_MIN_SCORE  = '0';
  vectorRows = THREE_EXEMPT;

  const out = await block('cap one three exempt probe');
  const bullets = out.split('\n').filter(l => l.startsWith('- **'));
  assert.equal(
    bullets.length, 1,
    `expected 1 exempt line, got ${bullets.length}:\n${out}\n\nIf this is 3, the cap was ` +
    'computed and then ORPHANED — applyExemptCap\'s own unit tests all still pass in that ' +
    'state, which is exactly why this assertion exists on the emitted string.',
  );
  assert.match(bullets[0], /Exempt Alpha/, 'the highest-scoring exempt row is the survivor');
  assert.ok(!out.includes('Exempt Beta') && !out.includes('Exempt Gamma'));
});

test('6. cap=2 — boundary emits exactly two', async () => {
  process.env.MEMORY_PREINJECT_EXEMPT_MAX = '2';
  process.env.MEMORY_PREINJECT_MIN_SCORE  = '0';
  vectorRows = THREE_EXEMPT;

  const out = await block('cap two three exempt probe');
  assert.equal(out.split('\n').filter(l => l.startsWith('- **')).length, 2);
  assert.ok(out.includes('Exempt Alpha') && out.includes('Exempt Beta'));
  assert.ok(!out.includes('Exempt Gamma'));
});

test('6. cap=0 — emitted block is byte-identical to the pre-change output', async () => {
  process.env.MEMORY_PREINJECT_EXEMPT_MAX = '0';
  process.env.MEMORY_PREINJECT_MIN_SCORE  = '0';
  vectorRows = THREE_EXEMPT;

  const out = await block('cap zero golden probe');
  // Golden string, not a line count: the kill switch promises byte-identical
  // output, and group order / blank lines / the trailing instruction are all
  // part of that promise. A count assertion would pass while the two-phase
  // rewrite silently reordered groups.
  assert.equal(out, [
    '',
    '---',
    '## Relevant long-term memory',
    '',
    '### Procedures',
    '- **Exempt Alpha** — Exempt Alpha summary body',
    '',
    '### Preferences',
    '- **Exempt Beta** — Exempt Beta summary body',
    '',
    '### Other',
    '- **Exempt Gamma** — Exempt Gamma summary body',
    '',
    'Cite these by title when they apply. Prefer reusing existing procedures over re-deriving them. ' +
      'Call `search_memory` / `write_vault_note` for things this preview missed.',
  ].join('\n'));
});

test('6. cap counts across groups, not within them', async () => {
  // Exempt Gamma is user_model -> `Other`. A per-group cap of 1 would emit all
  // three (one per group) and look correct to any count-based assertion.
  process.env.MEMORY_PREINJECT_EXEMPT_MAX = '1';
  process.env.MEMORY_PREINJECT_MIN_SCORE  = '0';
  vectorRows = THREE_EXEMPT;

  const out = await block('cap cross group probe');
  assert.equal(out.split('\n').filter(l => l.startsWith('### ')).length, 1,
    'only the surviving line\'s group heading should be emitted');
  assert.ok(!out.includes('### Other'), 'the exempt user_model row in Other must be capped too');
});

test('6. cap never drops a non-exempt line', async () => {
  process.env.MEMORY_PREINJECT_EXEMPT_MAX = '1';
  process.env.MEMORY_PREINJECT_MIN_SCORE  = '0';
  vectorRows = [
    ...THREE_EXEMPT,
    row({ id: 'p1', type: 'episodic', title: 'Plain Episodic', salience: 0.5, importance: 0.5, similarity: 0.75 }),
  ];
  process.env.MEMORY_PREINJECT_MAX = '4';

  const out = await block('cap keeps non exempt probe');
  assert.ok(
    out.includes('Plain Episodic'),
    'this cap may only ever remove exempt lines — it exists to make ROOM for time-ranked ' +
    'recall, so dropping a non-exempt line would invert its purpose',
  );
  assert.equal(out.split('\n').filter(l => l.startsWith('- **')).length, 2);
});

/* ════════ 7. mutation guard — cap result must be APPLIED, not computed ════ */

test('7. mutation guard — the cap result reaches the rendered lines', () => {
  const src = readFileSync(join(__dirname, 'memory-tools.ts'), 'utf8');

  assert.match(src, /applyExemptCap\(/, 'the preinject composer must call applyExemptCap');
  // The orphan shape: `const cap = applyExemptCap(...)` with nothing downstream
  // consuming `cap.kept`. Every unit test in section 5 passes in that state.
  assert.match(
    src, /new Set\(cap\.kept\)/,
    'applyExemptCap\'s `kept` must be turned into the survivor set the renderer filters on. ' +
    'If this is missing the cap is computed and discarded — inert in production with a fully ' +
    'green filter-plane suite, which is how the echo guard shipped dead (345d1e05).',
  );
  assert.match(
    src, /\.filter\(h => survivors\.has\(h\)\)/,
    'the render loop must filter by the survivor set',
  );
  // Group order feeds the cap's tie-break, so the flatten must happen over the
  // declared groupBy order rather than an ad-hoc re-sort.
  assert.match(src, /groups\.flatMap\(g => g\.arr\)/, 'cap input must be the groups flattened in group order');
});

/* ═════════════════════════ 8. harness structure ═══════════════════════════ */

test('8. probe harness — ships the report sections the spec requires', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'scripts', 'memory-recall-probe.ts'), 'utf8');

  // Structure, not numbers: the corpus drifts every night, so asserting a
  // measured value here would make this test a tripwire on vault growth. The
  // numbers live in config comments, where they are dated.
  for (const section of [
    'Relevance-term distribution', 'Arm comparison', 'Per-pass provenance',
    'recall@1', 'recall@5', 'block recall', 'exempt share of top-3', 'exempt share of top-5',
    'junk max composite',
  ]) {
    assert.ok(src.includes(section), `probe report must include the "${section}" section (spec §3)`);
  }

  assert.ok(
    !/\bretrieve\(\{/.test(src),
    'the harness must never call retrieve() — it fires touchMemoryAccess() per hit, so probing ' +
    'through it would stamp last_accessed across thousands of rows and make the instrument ' +
    'write to what it measures',
  );
  for (const forbidden of ['indexMemory(', 'updateMemory(', 'deleteMemory(', 'reinforceMemory(', 'writeVaultNote']) {
    assert.ok(!src.includes(forbidden), `harness must be read-only — found ${forbidden}`);
  }
});

test('8. probe harness — ground-truth and junk sets meet the spec minimums', async () => {
  // Imported from the SET module, not the script: the script has a top-level
  // main() and importing it ran a full 41-query probe against this file's mocks
  // (and reported 0% recall, loudly, in the middle of the suite).
  const { GROUND_TRUTH, JUNK_QUERIES, PROBE_SET_VERSION } = await import('./memory-recall-probe-set');
  assert.ok(GROUND_TRUTH.length >= 25, `spec §3 requires >=25 ground-truth queries, got ${GROUND_TRUTH.length}`);
  assert.ok(JUNK_QUERIES.length >= 12, `spec §3 requires >=12 junk queries, got ${JUNK_QUERIES.length}`);
  assert.ok(PROBE_SET_VERSION.length > 0, 'probe set must be versioned so a result can be traced to its inputs');

  for (const g of GROUND_TRUTH) {
    assert.ok(g.expect.length > 0, `"${g.query}" has no expected titles — it can never be scored`);
    // A query that repeats its own answer measures the lexical pass against its
    // own input and reports high recall however broken semantic recall is.
    for (const e of g.expect) {
      assert.notEqual(
        g.query.toLowerCase().trim(), e.toLowerCase().trim(),
        `"${g.query}" is its own expected title — a self-fulfilling fixture`,
      );
    }
  }
  assert.equal(new Set(JUNK_QUERIES).size, JUNK_QUERIES.length, 'junk queries must be distinct');
  assert.equal(new Set(GROUND_TRUTH.map(g => g.query)).size, GROUND_TRUTH.length,
    'ground-truth queries must be distinct — a duplicate silently double-weights one fact');
  assert.ok(GROUND_TRUTH.some(g => g.tier === 'v1') && GROUND_TRUTH.some(g => g.tier === 'v2'),
    'both tiers must be populated — the harness reports them separately');
});

test('8b. probe harness — tier v2 queries do not leak their answer tokens', async () => {
  // WHY THIS EXISTS AS A MEASURED BOUND AND NOT AN EQUALITY CHECK. §8 only
  // asserts query !== title, which is almost no constraint. Measured against
  // the live corpus on 2026-11-27, 10 of the 27 v1 probes share >0.34 token
  // Jaccard with the title they are supposed to retrieve, and two reach 0.833
  // ("how many rows in the memory defense pattern table" vs "Memory defense
  // pattern table is 22 rows, not 21"). At that overlap the probe is partly
  // scoring the LEXICAL pass against its own input, so it reports high recall
  // however broken semantic recall is — the self-fulfilling fixture the set's
  // own header warns about, waved through by the equality check.
  //
  // v1 is GRANDFATHERED, not rewritten: changing those queries would
  // invalidate every result already recorded against the old probe version.
  // Every probe added from 2026-11-27 must clear the bound instead.
  //
  // 0.40 is the measured max of the v2 curation, not a round guess. Three
  // entries land at 0.375-0.400 because the answer is a proper noun the query
  // cannot avoid naming ("build123d", "dream cycle") — irreducible leak, and
  // the reason the bound is not tighter.
  const { GROUND_TRUTH } = await import('./memory-recall-probe-set');
  const STOP = new Set(['the','a','an','is','are','was','were','do','does','did','how','what','why','which','when','where','to','for','of','in','on','at','and','or','it','i','my','we','us','that','this','be','been','should','can','not','no','own','from','before','after','with','by','more','than','even']);
  const toks = (s: string) => new Set(
    s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w)),
  );
  const jaccard = (a: Set<string>, b: Set<string>) => {
    let inter = 0; for (const x of a) if (b.has(x)) inter++;
    const union = a.size + b.size - inter;
    return union ? inter / union : 0;
  };
  const BOUND = 0.40;
  const v2 = GROUND_TRUTH.filter(x => x.tier === 'v2');
  assert.ok(v2.length >= 30, `v2 tier should carry the statistical weight, got ${v2.length}`);
  for (const g of v2) {
    for (const e of g.expect) {
      const j = jaccard(toks(g.query), toks(e));
      assert.ok(j <= BOUND,
        `v2 probe leaks its answer (jaccard ${j.toFixed(3)} > ${BOUND}): "${g.query}" ~ "${e}"`);
    }
  }
});

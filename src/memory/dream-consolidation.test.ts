/**
 * Regression tests for the dream-cycle consolidation SCOPE defects.
 *
 * Both steps that DELETE rows were scoped so they could not act on the corpus
 * they guard. Measured on the live store 2026-09-28 (81,308 rows, 2026-05-01 ->
 * 2026-09-29):
 *
 *   dedupe() was fed the newest 1000 rows across ALL types — a 1.7-DAY window,
 *   i.e. narrower than the 7-day write-time dedupe it backstops. Duplicates
 *   spread over weeks were never co-resident, so they were uncatchable
 *   ("[domain] software development" x42, Jul 8 -> Sep 25, survived every run).
 *
 *   prune() fetched the NEWEST 10,000 rows and then filtered for rows OLDER
 *   than 7d. Those 10,000 spanned 7.77 days, so only a ~0.77-day sliver was
 *   even eligible. memoriesPruned: 0 on every observed run.
 *
 * Neither bug throws, logs, or fails a typecheck — the only symptom is a
 * counter reading ~0 in a nightly summary nobody diffs. So the scope wiring is
 * pinned here explicitly: a future refactor that re-narrows either window must
 * fail a test rather than silently stop collecting.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { dedupBlockKey, dedupePairs, toCandidates } from './dream-cycle';
import { decayClassFor } from './memory-scorer';
import type { MemoryIndexRow } from './memory-service';

const SRC = readFileSync('src/memory/dream-cycle.ts', 'utf8');

/** Strip comments before asserting on source.
 *  MANDATORY here, not hygiene: these fixes are heavily commented and the
 *  comments QUOTE the very tokens under test (the prune comment contains the
 *  literal "order:'asc'"). Without stripping, an assertion passes on the prose
 *  explaining the fix even after the fix itself is reverted — verified by
 *  mutation: flipping prune to order:'desc' left the suite fully green. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/** Extract a function body robustly.
 *  NOT `indexOf('\n}')` from the name: these signatures span multiple lines and
 *  end with `): Promise<X> {`, so that lands on the PARAMETER-object close and
 *  the assertion then inspects a type declaration instead of any code — a test
 *  that can never fail. Brace-match from the body's opening brace instead. */
function bodyOf(src: string, decl: string): string {
  const at = src.indexOf(decl);
  assert.ok(at >= 0, `declaration not found: ${decl}`);
  // First '{' that opens the BODY = the one whose depth returns to 0 after the
  // parameter list closes.
  let i = at + decl.length, depth = 0, bodyStart = -1;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '{' && depth === 0) { bodyStart = i; break; }
  }
  assert.ok(bodyStart > 0, `body brace not found for: ${decl}`);
  let brace = 0;
  for (i = bodyStart; i < src.length; i++) {
    if (src[i] === '{') brace++;
    else if (src[i] === '}') { brace--; if (brace === 0) return src.slice(bodyStart, i + 1); }
  }
  assert.fail(`unbalanced body for: ${decl}`);
}

const row = (o: Partial<MemoryIndexRow> & { id: string }): MemoryIndexRow => ({
  type: 'episodic', title: '', summary: '', tags: null,
  importance: 0.5, salience: 0.5, agent_id: null, session_id: null,
  vault_note_id: null, vault_path: null, created_at: '2026-09-01T00:00:00Z',
  last_accessed: null, embedding_model: null, ...o,
} as unknown as MemoryIndexRow);

function fakeStore() {
  const deleted: string[] = [];
  const updated: Array<{ id: string; patch: Record<string, unknown> }> = [];
  return {
    deleted, updated,
    store: {
      deleteMemory: async (id: string) => { deleted.push(id); },
      updateMemory: async (id: string, patch: Record<string, unknown>) => { updated.push({ id, patch }); },
    } as never,
  };
}

// ── blocking key ─────────────────────────────────────────────────────────────

test('block key normalises case and whitespace so title variants collide', () => {
  const a = dedupBlockKey(row({ id: 'a', title: '[domain] Software Development' }));
  const b = dedupBlockKey(row({ id: 'b', title: '  [DOMAIN]   software   development  ' }));
  assert.equal(a, b, 'case/whitespace variants of one title must share a block');
});

test('block key separates genuinely different titles', () => {
  assert.notEqual(
    dedupBlockKey(row({ id: 'a', title: 'memory retrieval overload' })),
    dedupBlockKey(row({ id: 'b', title: 'provider health wiring' })),
  );
});

test('untitled rows produce an empty key (callers must skip, not group them)', () => {
  // Every untitled row would otherwise land in ONE giant block and be compared
  // against every other untitled row.
  assert.equal(dedupBlockKey(row({ id: 'a', title: '' })), '');
  assert.equal(dedupBlockKey(row({ id: 'b', title: '   ' })), '');
});

// ── merge core ───────────────────────────────────────────────────────────────

const DUP = 'indexed standards library register hook procedure';

test('merges a duplicate pair, keeping the higher salience+importance row', async () => {
  const f = fakeStore();
  const cands = toCandidates([
    row({ id: 'lo', type: 'episodic', title: DUP, summary: DUP, salience: 0.1, importance: 0.1 }),
    row({ id: 'hi', type: 'episodic', title: DUP, summary: DUP, salience: 0.9, importance: 0.9 }),
  ]);
  const n = await dedupePairs(f.store, cands, 10, new Set(), false);
  assert.equal(n, 1);
  assert.deepEqual(f.deleted, ['lo'], 'the LOWER-scoring row must be the one deleted');
});

test('rows of different types are never merged', async () => {
  const f = fakeStore();
  const cands = toCandidates([
    row({ id: 'a', type: 'episodic',   title: DUP, summary: DUP }),
    row({ id: 'b', type: 'procedural', title: DUP, summary: DUP }),
  ]);
  assert.equal(await dedupePairs(f.store, cands, 10, new Set(), false), 0);
  assert.deepEqual(f.deleted, []);
});

test('dissimilar rows below the Jaccard threshold are never merged', async () => {
  const f = fakeStore();
  const cands = toCandidates([
    row({ id: 'a', title: 'provider health cooldown wiring', summary: 'circuit breaker ordering' }),
    row({ id: 'b', title: 'discord voice synthesis chunking', summary: 'audio pacing limits' }),
  ]);
  assert.equal(await dedupePairs(f.store, cands, 10, new Set(), false), 0);
});

// ── the salience-ratchet guard (previously-fixed defect, new door) ───────────

test('decay-EXEMPT types receive NO salience bump on merge', async () => {
  // Precondition: if this classification ever changes, fail HERE with a clear
  // message rather than silently voiding the guard below.
  assert.equal(decayClassFor('procedural'), 'exempt', 'procedural must be decay-exempt for this guard to matter');

  const f = fakeStore();
  const cands = toCandidates([
    row({ id: 'lo', type: 'procedural', title: DUP, summary: DUP, salience: 0.1, importance: 0.1 }),
    row({ id: 'hi', type: 'procedural', title: DUP, summary: DUP, salience: 0.9, importance: 0.9 }),
  ]);
  await dedupePairs(f.store, cands, 10, new Set(), false);

  assert.deepEqual(f.deleted, ['lo'], 'the merge itself must still happen');
  assert.equal(
    f.updated.filter(u => 'salience' in u.patch).length, 0,
    'nothing erodes a bump on an exempt type, so a recurring merge target would ' +
    'ratchet monotonically to 1.0 with no path back down',
  );
});

test('decaying types DO receive the salience bump', async () => {
  assert.equal(decayClassFor('episodic'), 'full', 'episodic must decay for this contrast to hold');

  const f = fakeStore();
  const cands = toCandidates([
    row({ id: 'lo', type: 'episodic', title: DUP, summary: DUP, salience: 0.1, importance: 0.1 }),
    row({ id: 'hi', type: 'episodic', title: DUP, summary: DUP, salience: 0.2, importance: 0.9 }),
  ]);
  await dedupePairs(f.store, cands, 10, new Set(), false);

  const bump = f.updated.find(u => u.id === 'hi');
  assert.ok(bump, 'the surviving decaying row must be bumped');
  assert.ok((bump!.patch.salience as number) > 0.2, 'salience must increase');
});

// ── destruction bounds ───────────────────────────────────────────────────────

test('budget caps DELETIONS, not just work', async () => {
  // With ~16.8k exact duplicates present when this landed, an uncapped first
  // corrected run would delete them all in a single night.
  const f = fakeStore();
  const cands = toCandidates(
    ['a', 'b', 'c', 'd'].map(id => row({ id, title: DUP, summary: DUP, salience: 0.5, importance: 0.5 })),
  );
  const n = await dedupePairs(f.store, cands, 1, new Set(), false);
  assert.equal(n, 1, 'budget of 1 must stop after one merge');
  assert.equal(f.deleted.length, 1, 'and must not delete more rows than the budget');
});

test('dry run reports what would merge and deletes nothing', async () => {
  const f = fakeStore();
  const cands = toCandidates([
    row({ id: 'lo', title: DUP, summary: DUP, salience: 0.1, importance: 0.1 }),
    row({ id: 'hi', title: DUP, summary: DUP, salience: 0.9, importance: 0.9 }),
  ]);
  const n = await dedupePairs(f.store, cands, 10, new Set(), true);
  assert.equal(n, 1, 'dry run must still COUNT the merge');
  assert.deepEqual(f.deleted, [], 'dry run must not delete');
  assert.deepEqual(f.updated, [], 'dry run must not mutate salience');
});

test('rows already consumed by an earlier pass are skipped', async () => {
  // The exact-title pass and the near-dupe window pass share one skip set; a row
  // dropped by the first must not be folded into a winner by the second.
  const f = fakeStore();
  const skip = new Set<string>(['lo']);
  const cands = toCandidates([
    row({ id: 'lo', title: DUP, summary: DUP, salience: 0.1, importance: 0.1 }),
    row({ id: 'hi', title: DUP, summary: DUP, salience: 0.9, importance: 0.9 }),
  ]);
  assert.equal(await dedupePairs(f.store, cands, 10, skip, false), 0);
  assert.deepEqual(f.deleted, [], 'an already-dropped row must not be deleted twice');
});

// ── scope wiring (the two defects) ───────────────────────────────────────────

test('prune fetches OLDEST-first — it selects for age', () => {
  const body = stripComments(bodyOf(SRC, 'async function prune()'));
  assert.ok(body.includes('isStale'), 'sanity: extracted the real body (code, not comments)');
  assert.match(
    body, /order:\s*'asc'/,
    "prune must fetch order:'asc'. Newest-first (the store default) hands an " +
    'age filter precisely the rows least likely to qualify — measured: the ' +
    'newest 10,000 spanned 7.77d against a 7d cutoff, and it degrades further ' +
    'as write volume rises.',
  );
});

test('dedupe fetches its own candidates per TYPE — never a pre-fetched slice', () => {
  assert.match(
    stripComments(SRC), /async function dedupe\(\)\s*:\s*Promise<DedupStats>/,
    'dedupe() must take NO parameters. Accepting a caller-supplied row list is ' +
    'the original defect: it was handed the newest-1000 across all types, a ' +
    '1.7-day window dominated by whichever type wrote most that day.',
  );
  const body = stripComments(bodyOf(SRC, 'async function dedupe()'));
  assert.match(body, /listMemoryIndex\(\{\s*type/, 'dedupe must fetch PER TYPE');
  assert.match(body, /countByType\(\)/, 'dedupe must enumerate types rather than sampling globally');
});

test('the pairwise scan uses a Set for skip membership, not an array scan', () => {
  const body = stripComments(bodyOf(SRC, 'async function dedupePairs'));
  assert.ok(body.includes('skip.has('), 'skip membership must be a Set lookup');
  assert.ok(
    !body.includes('.includes('),
    'a linear .includes() inside a quadratic loop is what made the old 1000-row ' +
    'cap load-bearing; the scan is now fed whole types',
  );
});

test('listMemoryIndex still defaults to newest-first for every other caller', () => {
  const sqlite = readFileSync('src/memory/memory-store-sqlite.ts', 'utf8');
  assert.match(sqlite, /opts\.order === 'asc' \? 'ASC' : 'DESC'/, 'sqlite must default to DESC');
  const supa = readFileSync('src/memory/memory-store-supabase.ts', 'utf8');
  assert.match(supa, /ascending:\s*opts\.order === 'asc'/, 'supabase must default to descending');
});

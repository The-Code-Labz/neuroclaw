/**
 * Guards the vault integrity P0 write guards and retrieval exclusion.
 * Spec: docs/specs/2026-10-25-memory-vault-integrity-p0.md, test plan 1-5.
 *
 * WHY THIS FILE EXISTS — the incident it encodes. One confabulated conversation
 * about a fictional "LiteRouter slider" subsystem was distilled into EIGHTEEN
 * mutually-corroborating memory rows across `procedural`, `insight` and
 * `preference`. They outranked live in-session evidence, caused an agent to
 * answer a question nobody asked, and nearly produced a duplicate bug report
 * against a bug that was already fixed. Three structural properties made that
 * possible, and each is pinned below:
 *
 *   1. No dedup on the CLAIM — only on exact (type, title) within 7 days, which
 *      18 differently-worded retellings of one claim sail straight through.
 *   2. `procedural`/`preference` never decay, and nothing distinguished a true
 *      procedure from a confabulated one.
 *   3. No supersede mechanism, so a fixed bug and its fix coexisted unlinked
 *      and retrieval picked between them by score.
 *
 * The embedding provider is injected (see the seam note on decideDedup) so the
 * similarity arithmetic is REAL — the fake store computes genuine cosine over
 * deterministic vectors rather than returning a canned score. A test that
 * stubbed the similarity would pass against a guard that ignored it entirely.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  claimCore, classifySimilarity, novelTrigramRatio, applyTypeGuard,
  extractSourceRefs, isSafeRepoPath, verifySource, normalizeClaimIds, truthy,
  isSuperseded, mentionsArchitecture, DEFAULT_DEDUP_THRESHOLDS, MAX_SOURCE_REFS,
  resetIntegrityCaches,
} from './memory-integrity';
import { decideDedup, withMemoryIntegrity, type Embedder } from './memory-integrity-store';
import { applySupersedeFilter, isHistoryQuery, type RetrievalHit } from './memory-retriever';
import type { MemoryStore } from './memory-store';
import type { MemoryIndexInput, MemoryIndexRow } from './memory-service';

/* ------------------------------------------------------------------ fixtures */

/**
 * Deterministic embedder: a unit vector derived from the token set of the input.
 *
 * Token-set based ON PURPOSE. Two retellings of one claim share almost all
 * tokens and land at high cosine; two genuinely different claims share few and
 * land low. That is the same property a real embedder has for this input class,
 * which is what makes the thresholds meaningful here instead of arbitrary.
 */
const DIMS = 64;
const fakeEmbed: Embedder = async (text: string) => {
  const v = new Float32Array(DIMS);
  for (const tok of text.split(' ').filter(Boolean)) {
    let h = 0;
    for (let i = 0; i < tok.length; i++) h = (h * 31 + tok.charCodeAt(i)) | 0;
    v[Math.abs(h) % DIMS] += 1;
  }
  let n = 0;
  for (let i = 0; i < DIMS; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < DIMS; i++) v[i] /= n;
  return { vector: v, model: 'fake-test-embedder' };
};

function cos(a: Float32Array, b: Float32Array): number {
  let d = 0;
  for (let i = 0; i < DIMS; i++) d += a[i] * b[i];
  return d;
}

interface FakeStore extends MemoryStore {
  rows: Map<string, MemoryIndexRow>;
  vectors: Map<string, Float32Array>;
  inserts: MemoryIndexInput[];
  reinforced: string[];
}

function makeFakeStore(): FakeStore {
  const rows = new Map<string, MemoryIndexRow>();
  const vectors = new Map<string, Float32Array>();
  const inserts: MemoryIndexInput[] = [];
  const reinforced: string[] = [];
  let seq = 0;

  const notImpl = () => { throw new Error('not used by these tests'); };

  const store: FakeStore = {
    rows, vectors, inserts, reinforced,

    async indexMemory(input: MemoryIndexInput) {
      inserts.push(input);
      const id = `row-${++seq}`;
      const row: MemoryIndexRow = {
        id, type: input.type, title: input.title, summary: input.summary ?? null,
        tags: input.tags ? JSON.stringify(input.tags) : null,
        importance: input.importance ?? 0.5, salience: input.salience ?? 0.5,
        agent_id: input.agent_id ?? null, session_id: input.session_id ?? null,
        vault_note_id: null, vault_path: null,
        created_at: new Date().toISOString(), last_accessed: null,
        verified_source: input.verified_source ?? null,
        unverified_architecture_claim: input.unverified_architecture_claim ?? false,
        related_claim_ids: input.related_claim_ids ?? null,
        degraded_reason: input.degraded_reason ?? null,
        access_count: 0, superseded_by_id: null,
      };
      rows.set(id, row);
      // Index on the CLAIM CORE, exactly as the guard probes it.
      const emb = await fakeEmbed(claimCore(input.summary ?? ''));
      if (emb) vectors.set(id, emb.vector);
      return row;
    },

    async matchByVector(queryVector: number[], limit: number) {
      const q = new Float32Array(queryVector);
      const scored: Array<MemoryIndexRow & { similarity: number }> = [];
      for (const [id, v] of vectors) {
        const row = rows.get(id);
        if (row) scored.push({ ...row, similarity: cos(q, v) });
      }
      scored.sort((a, b) => b.similarity - a.similarity);
      return scored.slice(0, limit);
    },

    async getMemoryIndexById(id: string) { return rows.get(id) ?? null; },
    async reinforceMemory(id: string) {
      reinforced.push(id);
      const r = rows.get(id);
      if (r) r.access_count = (r.access_count ?? 0) + 1;
    },
    async linkSupersede(oldId: string, newId: string) {
      const o = rows.get(oldId), n = rows.get(newId);
      if (!o || !n || oldId === newId) return false;
      o.superseded_by_id = newId;
      n.supersedes_id = oldId;
      return true;
    },
    async listSupersededIds(limit: number) {
      return [...rows.values()].filter(isSuperseded).slice(0, limit).map(r => r.id);
    },
    async markDegraded(id: string, reason: string, newType: string) {
      const r = rows.get(id);
      if (r) { r.type = newType; r.degraded_reason = reason; }
    },
    async listIntegrityAuditRows(limit: number) {
      return [...rows.values()]
        .filter(r => r.type === 'procedural' || r.type === 'preference' || truthy(r.unverified_architecture_claim))
        .slice(0, limit);
    },

    updateMemory: notImpl, deleteMemory: notImpl, touchMemoryAccess: notImpl,
    detachSession: notImpl, attachMemoryGraph: notImpl, searchMemoryIndex: notImpl,
    listEmbeddedMemoryIndex: notImpl, listMemoryIndex: notImpl, findDuplicateId: notImpl,
    getStats: notImpl, countByType: notImpl, findMemoriesByEntity: notImpl,
    findRelationshipsForEntity: notImpl, topEntities: notImpl,
  } as unknown as FakeStore;

  return store;
}

const THRESHOLDS = DEFAULT_DEDUP_THRESHOLDS;

/* ------------------------------------------------------------- claimCore */

test('claimCore flattens the digits a confabulation fleet mutates as it spreads', () => {
  // These are the same CLAIM. The 18 live rows differed mostly in their numbers.
  assert.equal(
    claimCore('LiteRouter slider should be set to 5'),
    claimCore('LiteRouter slider should be set to 3'),
  );
  assert.equal(
    claimCore('Measured on 2026-10-24 the slider was 5'),
    claimCore('Measured on 2026-10-25 the slider was 9'),
  );
});

test('claimCore replaces numbers rather than deleting them', () => {
  // "retry N times" must stay distinguishable from "retry times" — deleting
  // digits instead of substituting would collapse those into one claim.
  assert.notEqual(claimCore('retry 3 times'), claimCore('retry times'));
});

test('claimCore matches dates BEFORE bare numbers', () => {
  // Order dependency: `\b\d+\b` would otherwise eat 2026 out of the date first
  // and the date branch could never fire.
  // 'D' stays uppercase: the lowercasing happens BEFORE substitution, so the
  // placeholders are the only uppercase tokens a claim core can contain —
  // which is also what keeps them from colliding with real words.
  assert.equal(claimCore('shipped 2026-10-25'), 'shipped D');
  assert.ok(!claimCore('shipped 2026-10-25').includes('N N N'));
});

test('claimCore is total on empty/garbage input', () => {
  assert.equal(claimCore(''), '');
  assert.equal(claimCore(undefined as unknown as string), '');
});

/* --------------------------------------------------- similarity classification */

test('classifySimilarity buckets on the configured thresholds', () => {
  assert.equal(classifySimilarity(0.95, THRESHOLDS), 'replication');
  assert.equal(classifySimilarity(0.92, THRESHOLDS), 'replication');   // inclusive
  assert.equal(classifySimilarity(0.85, THRESHOLDS), 'related');
  assert.equal(classifySimilarity(0.80, THRESHOLDS), 'related');       // inclusive
  assert.equal(classifySimilarity(0.79, THRESHOLDS), 'distinct');
});

test('classifySimilarity fails OPEN on a malformed score', () => {
  // A guard that classified NaN as 'replication' would SUPPRESS writes whenever
  // its input was broken — memory capture silently going dark, which is a worse
  // outcome than a duplicate row.
  assert.equal(classifySimilarity(NaN, THRESHOLDS), 'distinct');
  assert.equal(classifySimilarity(Infinity as unknown as number, THRESHOLDS), 'distinct');
});

/* --------------------------------------------------------- the 18-row replay */

test('spec test 1: 18 retellings of one confabulated claim produce ONE row', async () => {
  const store = makeFakeStore();
  const guarded = withMemoryIntegrity(store, { embed: fakeEmbed });

  // The shape of the real thing: one fictional subsystem, eighteen slightly
  // different retellings, differing in wording and in the numbers.
  const sliderClaims = [
    'The LiteRouter slider controls provider weighting and should be set to 5',
    'The LiteRouter slider controls provider weighting and should be set to 3',
    'The LiteRouter slider controls provider weighting and should be set to 7',
    'The LiteRouter slider controls provider weighting and should be set to 2',
    'The LiteRouter slider controls provider weighting and should be set to 9',
    'The LiteRouter slider controls provider weighting and should be set to 4',
    'The LiteRouter slider controls provider weighting and should be set to 6',
    'The LiteRouter slider controls provider weighting and should be set to 8',
    'The LiteRouter slider controls provider weighting and should be set to 1',
    'The LiteRouter slider controls provider weighting and should be set to 10',
    'The LiteRouter slider controls provider weighting and should be set to 11',
    'The LiteRouter slider controls provider weighting and should be set to 12',
    'The LiteRouter slider controls provider weighting and should be set to 13',
    'The LiteRouter slider controls provider weighting and should be set to 14',
    'The LiteRouter slider controls provider weighting and should be set to 15',
    'The LiteRouter slider controls provider weighting and should be set to 16',
    'The LiteRouter slider controls provider weighting and should be set to 17',
    'The LiteRouter slider controls provider weighting and should be set to 18',
  ];
  assert.equal(sliderClaims.length, 18, 'the incident was 18 rows; keep the replay honest');

  process.env.MEMORY_DEDUP_ENABLED = 'true';
  process.env.MEMORY_DEDUP_ENFORCE = 'true';
  try {
    for (const summary of sliderClaims) {
      await guarded.indexMemory({ type: 'procedural', title: 'LiteRouter slider', summary });
    }
  } finally {
    delete process.env.MEMORY_DEDUP_ENFORCE;
    delete process.env.MEMORY_DEDUP_ENABLED;
  }

  assert.equal(store.inserts.length, 1, `expected exactly 1 insert, got ${store.inserts.length}`);
  assert.equal(store.reinforced.length, 17, `expected 17 reinforcements, got ${store.reinforced.length}`);
  // All 17 reinforcements must land on the ONE surviving row.
  assert.equal(new Set(store.reinforced).size, 1);
  assert.equal(store.rows.size, 1);
  assert.equal([...store.rows.values()][0].access_count, 17);
});

test('shadow mode (the shipping default) records the decision and inserts anyway', async () => {
  const store = makeFakeStore();
  const guarded = withMemoryIntegrity(store, { embed: fakeEmbed });
  // MEMORY_DEDUP_ENFORCE defaults to false: the 0.92/0.80 thresholds are
  // placeholders until calibrated, and enforcing on unvalidated numbers would
  // start suppressing real writes.
  process.env.MEMORY_DEDUP_ENABLED = 'true';
  delete process.env.MEMORY_DEDUP_ENFORCE;

  for (let i = 0; i < 5; i++) {
    await guarded.indexMemory({
      type: 'procedural', title: 'LiteRouter slider',
      summary: `The LiteRouter slider controls provider weighting and should be set to ${i}`,
    });
  }
  delete process.env.MEMORY_DEDUP_ENABLED;

  assert.equal(store.inserts.length, 5, 'shadow mode must not suppress writes');
  assert.equal(store.reinforced.length, 0, 'shadow mode must not reinforce');
});

test('a genuinely distinct claim is never suppressed', async () => {
  const store = makeFakeStore();
  const guarded = withMemoryIntegrity(store, { embed: fakeEmbed });
  process.env.MEMORY_DEDUP_ENABLED = 'true';
  process.env.MEMORY_DEDUP_ENFORCE = 'true';
  try {
    await guarded.indexMemory({
      type: 'insight', title: 'a',
      summary: 'The dream cycle prunes memories older than the retention window each night',
    });
    await guarded.indexMemory({
      type: 'insight', title: 'b',
      summary: 'Discord stream pacing throttles outbound edits to avoid rate limits',
    });
  } finally {
    delete process.env.MEMORY_DEDUP_ENFORCE;
    delete process.env.MEMORY_DEDUP_ENABLED;
  }
  assert.equal(store.inserts.length, 2);
  assert.equal(store.reinforced.length, 0);
});

test('spec test 5: a superseded row is not a valid dedup/reinforcement target', async () => {
  const store = makeFakeStore();
  const guarded = withMemoryIntegrity(store, { embed: fakeEmbed });

  const summary = 'The LiteRouter slider controls provider weighting and should be set to 5';
  const bug = await store.indexMemory({ type: 'procedural', title: 'slider', summary });
  const fix = await store.indexMemory({ type: 'procedural', title: 'slider fixed', summary: 'unrelated replacement claim about caching' });
  assert.ok(await store.linkSupersede(bug.id, fix.id));

  process.env.MEMORY_DEDUP_ENABLED = 'true';
  process.env.MEMORY_DEDUP_ENFORCE = 'true';
  try {
    const before = store.reinforced.length;
    const decision = await decideDedup(
      store, { type: 'procedural', title: 'slider', summary }, THRESHOLDS, 5, fakeEmbed,
    );
    // Reinforcing a retired claim would RESURRECT it; treating it as a dedup
    // match would suppress the row that replaces it. Both are wrong.
    assert.notEqual(decision.action, 'reinforce');
    assert.notEqual(decision.targetId, bug.id);
    assert.equal(store.reinforced.length, before);
  } finally {
    delete process.env.MEMORY_DEDUP_ENFORCE;
    delete process.env.MEMORY_DEDUP_ENABLED;
  }
});

test('an insight near-duplicate that adds real information inserts LINKED, not orphaned', async () => {
  const store = makeFakeStore();
  const base = 'the compactor rewrites session summaries on every pass after the first';
  await store.indexMemory({ type: 'insight', title: 'compactor', summary: base });

  const decision = await decideDedup(
    store,
    {
      type: 'insight', title: 'compactor',
      summary: `${base} and it re-embeds the row so vector recall stays aligned with the new text`,
    },
    THRESHOLDS, 5, fakeEmbed,
  );
  if (decision.action === 'insert-linked') {
    assert.ok((decision.relatedIds ?? []).length > 0, 'a linked insert must carry its neighbours');
  } else {
    // Either outcome is defensible for this pair; what must NOT happen is an
    // orphaned insert that loses the relationship entirely.
    assert.equal(decision.action, 'reinforce');
  }
});

/* ------------------------------------------------------------- novelty ratio */

test('novelTrigramRatio is 0 for a restatement and high for added content', () => {
  const a = 'the dream cycle prunes old memories every night';
  assert.equal(novelTrigramRatio(a, a), 0);
  assert.ok(novelTrigramRatio('completely different subject matter entirely here now', a) > 0.9);
});

/* ---------------------------------------------------------------- Type Guard */

test('spec test 2: an unverifiable architecture claim is downgraded and flagged', () => {
  resetIntegrityCaches();
  const r = applyTypeGuard(
    'procedural',
    'LiteRouter slider',
    'The config slider for LiteRouter is recommended at 5/3 for best throughput',
  );
  assert.equal(r.type, 'insight', 'must not be allowed into the decay-exempt tier');
  assert.equal(r.downgradedFrom, 'procedural');
  assert.equal(r.unverifiedArchitectureClaim, true);
  assert.equal(r.verifiedSource, null);
});

test('spec test 3: a claim naming a real config key stays procedural, source stamped', () => {
  resetIntegrityCaches();
  const r = applyTypeGuard(
    'procedural',
    'embedding floor',
    'Set MEMORY_EMBEDDING_MIN_CHARS=30 so short memories do not burn an embedding call',
  );
  assert.equal(r.type, 'procedural', 'a VERIFIABLE architecture claim keeps decay exemption');
  assert.equal(r.downgradedFrom, null);
  assert.equal(r.unverifiedArchitectureClaim, false);
  assert.equal(r.verifiedSource, 'config_key:MEMORY_EMBEDDING_MIN_CHARS');
});

test('a claim naming a real code path stays procedural', () => {
  resetIntegrityCaches();
  const r = applyTypeGuard(
    'procedural', 'defense decorator',
    'All memory_index content writes are scanned in the module at src/memory/memory-defense-store.ts',
  );
  assert.equal(r.type, 'procedural');
  assert.equal(r.verifiedSource, 'code_path:src/memory/memory-defense-store.ts');
});

test('a claim naming a code path that does NOT exist is downgraded', () => {
  resetIntegrityCaches();
  const r = applyTypeGuard(
    'procedural', 'imaginary module',
    'The routing weights live in the config module at src/literouter/slider-weights.ts',
  );
  assert.equal(r.type, 'insight');
  assert.equal(r.unverifiedArchitectureClaim, true);
});

test('a FABRICATED config key is gated even with no architecture word in the prose', () => {
  // REGRESSION. Found while writing these tests, in the guard itself.
  // `\bslider\b` does not match inside the identifier LITEROUTER_SLIDER_WEIGHT,
  // so the lexical heuristic alone scored this non-architectural, the gate
  // never engaged, and a confabulated config key walked into the decay-exempt
  // tier untouched — the precise failure this guard exists to prevent.
  resetIntegrityCaches();
  const r = applyTypeGuard(
    'procedural', 'routing',
    'Set LITEROUTER_SLIDER_WEIGHT=5 for best throughput',
  );
  assert.equal(r.type, 'insight', 'a key that resolves nowhere must not be immortal');
  assert.equal(r.unverifiedArchitectureClaim, true);
  assert.equal(r.downgradedFrom, 'procedural');
});

test('a resolved source is stamped even when the prose is not architectural', () => {
  // REGRESSION. Only STAMPED rows are re-confirmable by the weekly audit, so
  // discarding an already-resolved source (as the non-architectural branch
  // originally did) silently made those rows permanently un-auditable while
  // looking completely correct.
  resetIntegrityCaches();
  const r = applyTypeGuard(
    'procedural', 'embedding floor',
    'Set MEMORY_EMBEDDING_MIN_CHARS=30 so short memories do not burn an embedding call',
  );
  assert.equal(r.type, 'procedural');
  assert.equal(r.verifiedSource, 'config_key:MEMORY_EMBEDDING_MIN_CHARS');
});

test('the gate is VERIFIABILITY, not truth — a non-architectural preference is untouched', () => {
  // This is the property that keeps the Type Guard from eating the vault: a
  // genuine standing preference names nothing architectural, so it never enters
  // the gate and keeps its decay exemption.
  resetIntegrityCaches();
  for (const [type, summary] of [
    ['preference', 'The user prefers concise answers with no preamble'],
    ['procedural', 'Always ask before taking a destructive action'],
  ] as const) {
    const r = applyTypeGuard(type, 'x', summary);
    assert.equal(r.type, type, `${summary} must keep type ${type}`);
    assert.equal(r.unverifiedArchitectureClaim, false);
    assert.equal(r.downgradedFrom, null);
  }
});

test('the downgrade stamp records the REQUESTED type so promotion can restore it', () => {
  resetIntegrityCaches();
  // memory-integrity-audit.ts::requestedTypeFromReason parses this string. The
  // format is asserted here because the two are coupled across files.
  const r = applyTypeGuard('preference', 'x', 'the slider setting should be 5');
  assert.equal(r.downgradedFrom, 'preference');
  assert.match(
    `type_guard: unverifiable architecture claim, requested ${r.downgradedFrom}`,
    /requested (procedural|preference)\b/,
  );
});

test('mentionsArchitecture is word-boundary matched', () => {
  assert.ok(mentionsArchitecture('change the config'));
  assert.ok(mentionsArchitecture('add a column'));
  assert.ok(mentionsArchitecture('two flags'));
  // "flagship"/"scheming" must not trip "flag"/"schema".
  assert.ok(!mentionsArchitecture('our flagship product'));
  assert.ok(!mentionsArchitecture('he was scheming again'));
});

/* ------------------------------------------------- source extraction + safety */

test('path traversal cannot forge a verified source', () => {
  // A claim is attacker-influenced text. existsSync() on an arbitrary string
  // would happily "verify" /etc/passwd and stamp a confabulated claim as
  // sourced — turning the Type Guard into a laundering mechanism for exactly
  // what it exists to catch.
  for (const bad of [
    '../../../../etc/passwd', '/etc/passwd', 'src/../../../etc/passwd',
    '/home/neuroclaw-v1/.env', 'node_modules/typescript/package.json', '',
  ]) {
    assert.equal(isSafeRepoPath(bad), false, `${bad} must be refused`);
    assert.equal(verifySource({ kind: 'code_path', value: bad }), false);
  }
  assert.equal(isSafeRepoPath('src/memory/memory-integrity.ts'), true);
});

test('extractSourceRefs is bounded and prefers strong refs when the cap bites', () => {
  const many = Array.from({ length: 60 }, (_, i) => `deadbee${i.toString(16)}`).join(' ');
  const refs = extractSourceRefs(`KEY_ONE=1 src/memory/memory-store.ts ${many}`);
  assert.ok(refs.length <= MAX_SOURCE_REFS, `cap breached: ${refs.length}`);
  // SHAs are the weakest signal and are extracted last precisely so the cap
  // drops them rather than a config key or a path.
  assert.ok(refs.some(r => r.kind === 'config_key'));
  assert.ok(refs.some(r => r.kind === 'code_path'));
});

test('a bare commit SHA does not satisfy the gate in v1 (needs a git spawn)', () => {
  // Stated, not silently false: the spec's efficiency bound forbids subprocess
  // spawns on this path, and confirming a SHA requires `git cat-file`.
  assert.equal(verifySource({ kind: 'commit_sha', value: 'b389dc7d' }), false);
});

/* ------------------------------------------------- supersede retrieval (test 4) */

function hit(id: string, title: string): RetrievalHit {
  return { source: 'sqlite', type: 'insight', title, summary: title, score: 0.9, memory_id: id };
}

test('spec test 4: default recall omits a superseded row; history mode keeps it LABELLED', () => {
  const retired = new Set(['bug-1']);

  const normal = new Map([['bug-1', hit('bug-1', 'X is broken')], ['fix-1', hit('fix-1', 'X was fixed')]]);
  applySupersedeFilter(normal, retired, false);
  assert.deepEqual([...normal.keys()], ['fix-1'], 'a fixed bug must never come back as an open one');

  const history = new Map([['bug-1', hit('bug-1', 'X is broken')], ['fix-1', hit('fix-1', 'X was fixed')]]);
  applySupersedeFilter(history, retired, true);
  assert.deepEqual([...history.keys()].sort(), ['bug-1', 'fix-1']);
  assert.equal(history.get('bug-1')?.status, 'superseded', 'history mode must LABEL, not just include');
  assert.equal(history.get('fix-1')?.status, undefined, 'live rows carry no status (zero token cost)');
});

test('isHistoryQuery catches the history phrasings and not ordinary questions', () => {
  for (const q of [
    'what is the history of this bug', 'show me the timeline',
    'was this ever broken', 'has it ever been an issue',
    'what did we previously do', 'that used to fail', 'before the fix',
  ]) assert.ok(isHistoryQuery(q), `should be history-mode: ${q}`);

  for (const q of [
    'how do I configure the router', 'what is the current slider value',
    'why was the build failing',       // "was" alone must NOT trigger history mode
    'fix the memory leak',
  ]) assert.ok(!isHistoryQuery(q), `should NOT be history-mode: ${q}`);
});

test('the filter runs BEFORE selection, so a retired row cannot eat a result slot', () => {
  // Filtering after MMR/slice would let a superseded row consume one of the
  // `limit` slots and then vanish — silently returning fewer results, and on a
  // top-1 question returning nothing where a live answer sat one rank down.
  const src = readFileSync(join(__dirname, 'memory-retriever.ts'), 'utf8');
  const filterIdx = src.indexOf('applySupersedeFilter(merged,');
  const rankIdx   = src.indexOf('const ranked = Array.from(merged.values())');
  const mmrIdx    = src.indexOf('return mmrSelect(ranked,');
  assert.ok(filterIdx > 0 && rankIdx > 0 && mmrIdx > 0);
  assert.ok(filterIdx < rankIdx, 'supersede filter must precede ranking');
  assert.ok(rankIdx < mmrIdx);
});

/* --------------------------------------------------------- tolerant readers */

test('normalizeClaimIds reads both backend representations', () => {
  assert.deepEqual(normalizeClaimIds(['a', 'b']), ['a', 'b']);          // pg text[]
  assert.deepEqual(normalizeClaimIds('["a","b"]'), ['a', 'b']);         // sqlite JSON string
  for (const junk of [null, undefined, '', 'not json', 42, {}]) {
    assert.deepEqual(normalizeClaimIds(junk), [], `junk must degrade to []: ${String(junk)}`);
  }
});

test('truthy reads sqlite INTEGER booleans and pg booleans alike', () => {
  for (const t of [true, 1, '1', 'true']) assert.equal(truthy(t), true);
  for (const f of [false, 0, '0', 'false', null, undefined, '']) assert.equal(truthy(f), false);
});

test('isSuperseded ignores empty strings, not just null', () => {
  assert.equal(isSuperseded({ superseded_by_id: 'row-2' }), true);
  for (const v of [null, undefined, '', '   ']) {
    assert.equal(isSuperseded({ superseded_by_id: v as unknown as string }), false);
  }
});

/* ------------------------------------------- wiring guards (source assertions) */
//
// Source guards, deliberately — same rationale as memory-defense-store.test.ts:
// exercising the composition for real means importing a live adapter,
// initialising a schema and mutating process-wide module singletons, which makes
// the test slow and order-dependent on the rest of the suite. What these pin is
// cheap, side-effect-free, and catches the specific regressions that would make
// the guards silently inert.

const STORE_SRC = readFileSync(join(__dirname, 'memory-store.ts'), 'utf8');

test('the integrity guards are applied to EVERY store, defense on or off', () => {
  // The pre-P0 factory returned the raw adapter when defense was disabled. On
  // the new structure that would have silently stripped the integrity guards
  // too for anyone running MEMORY_DEFENSE_ENABLED=false.
  const body = STORE_SRC.slice(STORE_SRC.indexOf('export async function getMemoryStore'));
  assert.ok(body.includes('withMemoryIntegrity(base)'), 'integrity decorator not wired');
  assert.ok(
    !/if \(!config\.memory\.defenseEnabled\) return base;/.test(body),
    'an early return on defenseEnabled=false would bypass the integrity guards',
  );
});

test('defense wraps OUTSIDE integrity, so claim identity matches what is stored', () => {
  // If integrity ran first it would embed pre-redaction text while the row (and
  // the row's own embedding job) carries post-redaction text — dedup would
  // silently degrade on exactly the rows containing credentials.
  const body = STORE_SRC.slice(STORE_SRC.indexOf('export async function getMemoryStore'));
  const integrityIdx = body.indexOf('withMemoryIntegrity(base)');
  const defenseIdx   = body.indexOf('withMemoryDefense(store)');
  assert.ok(integrityIdx > 0 && defenseIdx > 0, 'both decorators must be wired');
  assert.ok(integrityIdx < defenseIdx, 'integrity must be constructed INSIDE defense');
});

test('bypassDefense still returns before the guarded slot (pinned by memory-defense too)', () => {
  const body = STORE_SRC.slice(STORE_SRC.indexOf('export async function getMemoryStore'));
  assert.ok(body.indexOf('if (opts.bypassDefense) return base;') < body.indexOf('cachedGuarded'));
});

test('C2 decorrupt pin: the bypassDefense path enqueues NO cognition job', () => {
  // THE SINGLE MOST DANGEROUS FUTURE REGRESSION in the cognition worker
  // (spec §6 test 14, security condition C2).
  //
  // broker/memoryDecorrupt.ts is the one sanctioned bypassDefense caller in
  // the tree: it RESTORES text an earlier scrub mangled, writing back
  // DE-REDACTED title/summary. If that path ever reached the cognition enqueue
  // site, the worker would ship the de-redacted prose — the original
  // credentials, reconstructed — to the judge host. The C1b payload scrub
  // could not save it, because the whole point of decorrupt is to undo
  // redaction.
  //
  // Two independent properties make that impossible, and BOTH are asserted —
  // either alone is one refactor away from being the only thing standing
  // between a credential sweep and an egress path:
  //
  //   1. the enqueue lives INSIDE withMemoryIntegrity, and
  //   2. the bypass returns `base` BEFORE withMemoryIntegrity is applied.
  const body = STORE_SRC.slice(STORE_SRC.indexOf('export async function getMemoryStore'));
  const bypassIdx    = body.indexOf('if (opts.bypassDefense) return base;');
  const integrityIdx = body.indexOf('withMemoryIntegrity(base)');
  assert.ok(bypassIdx > 0 && integrityIdx > 0);
  assert.ok(bypassIdx < integrityIdx,
    'the bypass must return the RAW adapter before the integrity decorator is constructed — '
    + 'decorrupt writes de-redacted text and must never reach a judge payload');

  // Property 1: the enqueue site is in the decorator module, and ONLY there.
  const integritySrc = readFileSync(join(__dirname, 'memory-integrity-store.ts'), 'utf8');
  assert.match(integritySrc, /enqueueExtractionJudge\(/,
    'the extraction_judge enqueue belongs to the integrity decorator (inside defense, post-redaction)');
  assert.ok(!/enqueueExtractionJudge\(/.test(STORE_SRC),
    'getMemoryStore() itself must NOT enqueue — memory-store.ts sits OUTSIDE defense, so an '
    + 'enqueue there would see pre-redaction text and defeat C1b for every write, not just decorrupt');

  // And decorrupt genuinely still uses the bypass, so this pin guards a live
  // path rather than a hypothetical one.
  const decorruptSrc = readFileSync(join(__dirname, '..', 'broker', 'memoryDecorrupt.ts'), 'utf8');
  assert.match(decorruptSrc, /getMemoryStore\(\s*\{\s*bypassDefense:\s*true\s*\}\s*\)/,
    'decorrupt must still take the bypass — if it stopped, this pin needs rewriting, not deleting');
  assert.ok(!/enqueue(ExtractionJudge|CognitionJob|VerdictBackfill)/.test(decorruptSrc),
    'the decorrupt sweep must never enqueue a cognition job directly either');
});

test('every new MemoryStore method is classified in the defense exhaustiveness gate', () => {
  // `satisfies Record<keyof MemoryStore, …>` makes this a compile error, so tsc
  // is the real enforcement. This asserts the CLASSIFICATION, which the type
  // cannot: silently marking a content write as 'other' would pass tsc and
  // write unscanned text.
  const src = readFileSync(join(__dirname, 'memory-defense-store.ts'), 'utf8');
  const block = src.slice(src.indexOf('const METHOD_CLASS'), src.indexOf('} as const satisfies'));
  for (const m of ['reinforceMemory', 'linkSupersede', 'markDegraded', 'listSupersededIds', 'listIntegrityAuditRows']) {
    assert.match(block, new RegExp(`${m}:\\s*'other'`), `${m} must be classified`);
  }
  assert.match(block, /indexMemory:\s*'content-write'/);
  assert.match(block, /updateMemory:\s*'content-write'/);
});

test('the supabase migration uses text, not uuid, for the supersede columns', () => {
  // memory_index.id is `text primary key`. The spec drafted these as `uuid`,
  // which postgres rejects outright: a uuid column cannot reference a text PK.
  const sql = readFileSync(join(__dirname, '..', '..', 'sql', '2026-10-25-memory-integrity-p0.sql'), 'utf8');
  assert.match(sql, /supersedes_id\s+text references/);
  assert.match(sql, /superseded_by_id\s+text references/);
  assert.match(sql, /related_claim_ids\s+text\[\]/);
  assert.ok(!/\buuid\b/.test(sql.replace(/--.*$/gm, '')), 'no uuid types outside comments');
});

test('the migration does NOT redefine match_memories', () => {
  // Deliberate deviation from the spec: redefining a hand-pasted RPC on a
  // fail-soft call path couples recall availability to SQL-paste ordering, and
  // the filter it would add is duplicative (sqlite needs the JS filter anyway).
  const sql = readFileSync(join(__dirname, '..', '..', 'sql', '2026-10-25-memory-integrity-p0.sql'), 'utf8');
  assert.ok(
    !/create or replace function\s+\S*match_memories/i.test(sql),
    'match_memories must keep its live signature — see the rationale block in the migration',
  );
});

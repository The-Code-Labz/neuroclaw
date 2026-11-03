/**
 * Cognition Change 4 (§4.6) — the injection verdict FILTER.
 * Spec: docs/specs/2026-11-01-memory-cognition-worker-p0.md §6 tests 22–25, 27.
 *
 * Run with:  npx tsx --test --experimental-test-module-mocks \
 *              src/memory/memory-cognition-inject.test.ts
 * (mock.module needs that flag — same requirement as memory-retrieval-dilution.test.ts,
 *  whose shape this file deliberately copies.)
 *
 * ── WHY THIS FILE IS SHAPED THE WAY IT IS ──
 *
 * This change has the exact failure mode the Echo Guard shipped with and the
 * dilution P0 was built to prevent: the rule is correct, the call site ignores
 * it, and a suite of unit tests on the rule stays green while the feature is
 * dead in production. A verdict filter that is computed and then orphaned
 * injects every condemned row forever, silently. So nothing here tests the
 * filter in isolation — every assertion is on the EMITTED BLOCK STRING,
 * produced by driving the real `buildMemoryContextBlock` end-to-end over a
 * seeded fake store and a seeded verdict table.
 *
 * Two properties are load-bearing and each gets its own hostile fixture:
 *
 *   1. POSITION. The filter runs BEFORE applyExemptCap. Run it after, and a
 *      condemned exempt row burns a scarce cap slot that a legitimate exempt
 *      row needed — the condemned row vanishes from the output either way, so
 *      a test that only checks "the condemned row is gone" CANNOT TELL THE TWO
 *      PLACEMENTS APART. Test 24 is constructed so the post-cap placement
 *      emits one line and the correct placement emits two.
 *
 *   2. DIRECTION OF FAILURE. This filter fails OPEN, which is the inverse of
 *      the usual posture and is stated here so review does not "fix" it: a
 *      verdict-fetch fault must degrade to today's behavior, never to an empty
 *      memory block. A filter that empties an agent's context on a db hiccup
 *      is a worse outage than one that occasionally injects a noisy row.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Throwaway db, set before anything resolves config/getDb.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nc-cog-inject-')), 'test.db');
process.env.MEMORY_BACKEND = 'sqlite';
process.env.MEMORY_DEFENSE_SALT = 'cog-inject-salt';
process.env.MEMORY_COGNITION_ENABLED = 'false';

/* ─────────────────────────────── fake store ──────────────────────────────── */
// Same seam as memory-retrieval-dilution.test.ts: mock the STORE, not the
// retriever, so the real composite scoring, grouping, floor and cap all run.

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

let vectorRows: FakeRow[] = [];
/** Counts every outbound network attempt made during a block build (test 27). */
let fetchCalls: string[] = [];

mock.module('./memory-store', {
  namedExports: {
    getMemoryStore: async () => ({
      matchByVector:      async () => vectorRows,
      searchMemoryIndex:  async () => [],
      listSupersededIds:  async () => [] as string[],
      touchMemoryAccess:  async () => {},
    }),
    resetMemoryStore: () => {},
  },
});

mock.module('./embeddings', {
  namedExports: {
    embedText: async () => ({ vector: new Float32Array([1, 0, 0]), model: 'fake' }),
    packVector:   (v: Float32Array) => Buffer.from(v.buffer),
    unpackVector: () => null,
    cosine:       () => 0,
  },
});

mock.module('./memory-service', {
  namedExports: {
    touchMemoryAccess: async () => {},
    indexMemory:       async () => ({}),
    listMemoryIndex:   async () => [],
  },
});

import { getDb } from '../db';
import { upsertCognitionVerdict } from './cognition/store';
import type { InjectValue } from './cognition/types';

/** The emitted block, driven end-to-end through the real composer. */
async function block(query: string): Promise<string> {
  const { buildMemoryContextBlock } = await import('./memory-tools');
  return buildMemoryContextBlock({ query, agentId: null });
}

function bullets(out: string): string[] {
  return out.split('\n').filter(l => l.startsWith('- **'));
}

function verdict(memoryId: string, value: InjectValue, confidence: number): void {
  upsertCognitionVerdict({ memory_id: memoryId, inject_value: value, confidence, judge_backend: 'kev' });
}

beforeEach(() => {
  getDb().prepare('DELETE FROM memory_cognition_verdicts').run();
  vectorRows = [];
  fetchCalls = [];
  // The filter is ARMED for this file. Its kill-switch behavior is test 25,
  // which turns it off explicitly — so the default here is "on", otherwise
  // every test below would pass against a filter that never runs.
  process.env.MEMORY_COGNITION_ARM_INJECT = 'true';
  process.env.MEMORY_COGNITION_INJECT_MIN_CONFIDENCE = '0.8';
  process.env.MEMORY_PREINJECT_MIN_SCORE = '0';
  process.env.MEMORY_PREINJECT_MAX = '6';
  process.env.MEMORY_MMR_LAMBDA = '1';          // disable MMR: it reorders, and
                                                // this file tests ADMISSION
  process.env.MEMORY_SUPERSEDE_EXCLUDE = 'false';
  delete process.env.MEMORY_PREINJECT_EXEMPT_MAX;
  // Pin the rerank stage OFF (same pin main added to
  // memory-retrieval-dilution.test.ts): this file tests the verdict-filter
  // admission plane over fake rows with fake text. With RAG_RERANK_ENABLED
  // inherited from the environment, the fixtures would be rescored by the
  // real cross-encoder and gated at the logit floor — every assertion would
  // silently test the rerank plane instead. The rerank plane is
  // memory-rerank.test.ts. Post-merge regression: pre-merge this env var was
  // inert on this branch, so the suite passed without the pin.
  delete process.env.RAG_RERANK_ENABLED;
});

/* ═════════════════════════ test 22 — the filter itself ════════════════════ */

test('22. never_inject and context_only are dropped; worth_injecting and verdict-less pass', async () => {
  vectorRows = [
    row({ id: 'v-never',  type: 'episodic', title: 'Condemned Never Inject', similarity: 0.95 }),
    row({ id: 'v-ctx',    type: 'episodic', title: 'Condemned Context Only',  similarity: 0.94 }),
    row({ id: 'v-worth',  type: 'episodic', title: 'Blessed Worth Injecting', similarity: 0.93 }),
    row({ id: 'v-absent', type: 'episodic', title: 'Unjudged No Verdict Row', similarity: 0.92 }),
  ];
  verdict('v-never', 'never_inject',    0.95);
  verdict('v-ctx',   'context_only',    0.95);
  verdict('v-worth', 'worth_injecting', 0.95);
  // v-absent deliberately has NO row — an absent verdict IS the fail-open state.

  const out = await block('verdict filter four classes probe');
  assert.ok(!out.includes('Condemned Never Inject'), 'never_inject must not reach ambient context');
  assert.ok(!out.includes('Condemned Context Only'),
    'context_only is vault-worthy and searchable, but must not be injected unprompted');
  assert.ok(out.includes('Blessed Worth Injecting'), 'worth_injecting must pass');
  assert.ok(out.includes('Unjudged No Verdict Row'),
    'a row with no verdict must pass — the filter governs new rows only until backfilled');
  assert.equal(bullets(out).length, 2, `expected exactly 2 lines, got:\n${out}`);
});

test('22b. a hit with NO memory_id passes — verdict-unknown is not verdict-condemned', async () => {
  // RetrievalHit.memory_id is optional. A hit that arrives without one cannot
  // be looked up, and the only safe reading of "cannot look up" is "pass".
  // The local Hit alias in memory-tools.ts narrowed memory_id away entirely
  // before this change; if someone narrows it again, `h.memory_id` becomes
  // undefined for EVERY hit and this test keeps passing while test 22 fails —
  // which is the right way round for a fail-open filter.
  vectorRows = [row({ id: 'v-idless', type: 'episodic', title: 'Hit Without An Id', similarity: 0.9 })];
  // Condemn a DIFFERENT id, so the table is non-empty and the lookup runs.
  verdict('someone-else', 'never_inject', 0.99);
  const out = await block('verdict filter idless probe');
  assert.ok(out.includes('Hit Without An Id'));
});

test('22c. low confidence passes — the threshold is inclusive at the boundary', async () => {
  vectorRows = [
    row({ id: 'v-low',   type: 'episodic', title: 'Below Threshold Survives', similarity: 0.95 }),
    row({ id: 'v-exact', type: 'episodic', title: 'Exactly At Threshold Drops', similarity: 0.94 }),
  ];
  verdict('v-low',   'never_inject', 0.79);   // just under 0.8
  verdict('v-exact', 'never_inject', 0.80);   // exactly 0.8
  const out = await block('verdict filter confidence boundary probe');
  assert.ok(out.includes('Below Threshold Survives'),
    'an uncertain verdict must not silence a memory — fail open');
  assert.ok(!out.includes('Exactly At Threshold Drops'),
    'confidence EQUAL to the floor drops (>=), matching the minScore floor\'s own convention');
});

/* ═════════════════════════ test 23 — fail-open ════════════════════════════ */

test('23. FAIL-OPEN: a verdict-fetch fault still builds the block with every survivor', async () => {
  vectorRows = [
    row({ id: 'fo-a', type: 'episodic', title: 'Survivor Alpha', similarity: 0.95 }),
    row({ id: 'fo-b', type: 'episodic', title: 'Survivor Beta',  similarity: 0.94 }),
  ];
  verdict('fo-a', 'never_inject', 0.99);

  // Break the lookup the only way that is honest: remove the table. The
  // getVerdictsFor contract THROWS on a db fault rather than returning an
  // empty map, precisely so "db down" and "no verdicts" are distinguishable —
  // and the call site's catch is what turns that into fail-open.
  const db = getDb();
  db.prepare('ALTER TABLE memory_cognition_verdicts RENAME TO memory_cognition_verdicts_hidden').run();
  try {
    const out = await block('verdict filter fail open probe');
    assert.ok(out.includes('Survivor Alpha'),
      'a verdict-fetch fault must degrade to TODAY\'S BEHAVIOR — the condemned row is injected, not the block emptied');
    assert.ok(out.includes('Survivor Beta'));
    assert.equal(bullets(out).length, 2);
  } finally {
    db.prepare('ALTER TABLE memory_cognition_verdicts_hidden RENAME TO memory_cognition_verdicts').run();
  }
});

test('23b. an unknown verdict value in the table is ignored, not treated as condemnation', async () => {
  vectorRows = [row({ id: 'junkval', type: 'episodic', title: 'Unknown Verdict Value Passes', similarity: 0.9 })];
  // A future enum member, or a corrupted row. Either way the filter must only
  // act on values it positively recognizes as condemning.
  getDb().prepare(`INSERT INTO memory_cognition_verdicts
      (memory_id, inject_value, confidence, judge_backend) VALUES (?, ?, ?, ?)`)
    .run('junkval', 'some_future_class', 0.99, 'kev');
  const out = await block('verdict filter unknown value probe');
  assert.ok(out.includes('Unknown Verdict Value Passes'));
});

/* ═════════════════════════ test 24 — ORDERING ═════════════════════════════ */

test('24. ORDERING: the filter runs BEFORE the exempt cap, so a condemned row burns no slot', async () => {
  // THE FIXTURE THAT DISTINGUISHES THE TWO PLACEMENTS.
  //
  // cap = 1, and the top TWO hits are both decay-exempt. The top one is
  // condemned.
  //
  //   filter BEFORE cap (correct): the condemned row is gone before the cap
  //     counts, so the cap sees ONE exempt row, keeps it → "Exempt Runner Up"
  //     is emitted. One line, and it is the legitimate row.
  //   filter AFTER cap (the defect): the cap counts TWO exempt rows, keeps the
  //     highest-scoring one — the CONDEMNED one — and drops the runner up. The
  //     filter then removes the condemned survivor. Result: ZERO lines. The
  //     condemned row's cap slot was wasted and the legitimate row is gone.
  //
  // So the two placements differ in the emitted output, which is the only way
  // a test can tell them apart. Asserting merely "the condemned row is absent"
  // would pass in both worlds.
  process.env.MEMORY_PREINJECT_EXEMPT_MAX = '1';
  vectorRows = [
    row({ id: 'ex-condemned', type: 'procedural', title: 'Exempt Condemned Top', salience: 0.99, importance: 0.99, similarity: 0.99 }),
    row({ id: 'ex-legit',     type: 'procedural', title: 'Exempt Runner Up',     salience: 0.90, importance: 0.90, similarity: 0.90 }),
  ];
  verdict('ex-condemned', 'never_inject', 0.95);

  const out = await block('verdict filter ordering before cap probe');
  const lines = bullets(out);
  assert.ok(!out.includes('Exempt Condemned Top'), 'the condemned row is dropped either way');
  assert.ok(
    out.includes('Exempt Runner Up'),
    `the second exempt row MUST survive — it did not, which means the verdict filter ran AFTER\n`
    + `applyExemptCap and the condemned row consumed the only cap slot. Emitted block was:\n${out}`,
  );
  assert.equal(lines.length, 1, 'exactly one exempt line, and it is the legitimate one');
});

/* ═════════════════════════ test 25 — KILL SWITCH ══════════════════════════ */

test('25. KILL SWITCH: ARM_INJECT=false emits a BYTE-IDENTICAL block with condemned verdicts present', async () => {
  const fixture = [
    row({ id: 'ks-a', type: 'procedural', title: 'Kill Switch Alpha', similarity: 0.95 }),
    row({ id: 'ks-b', type: 'insight',    title: 'Kill Switch Beta',  similarity: 0.94 }),
    row({ id: 'ks-c', type: 'preference', title: 'Kill Switch Gamma', similarity: 0.93 }),
  ];

  // Baseline: the filter off, and NO verdicts in the table at all — today's
  // behavior before Change 4 existed.
  process.env.MEMORY_COGNITION_ARM_INJECT = 'false';
  vectorRows = fixture;
  const baseline = await block('kill switch baseline probe');
  assert.ok(bullets(baseline).length === 3, 'precondition: all three rows inject today');

  // Now seed condemnations for EVERY row and keep the filter off. The table is
  // full of rows that would each be dropped if the filter ran. The emitted
  // block must be byte-identical — not merely "similar", not "same count".
  verdict('ks-a', 'never_inject', 1.0);
  verdict('ks-b', 'never_inject', 1.0);
  verdict('ks-c', 'context_only', 1.0);
  vectorRows = fixture;
  const withVerdicts = await block('kill switch verdicts present probe');

  assert.equal(
    withVerdicts.replace('kill switch verdicts present probe', ''),
    baseline.replace('kill switch baseline probe', ''),
    'with ARM_INJECT=false the emitted block must be BYTE-IDENTICAL to today\'s, even with '
    + 'every row condemned in the verdict table. Anything else means the kill switch is '
    + 'advisory rather than structural.',
  );

  // And the control: arm it, same fixture, same verdicts → everything drops.
  // Without this half the test above would pass against a filter that is
  // permanently broken.
  process.env.MEMORY_COGNITION_ARM_INJECT = 'true';
  vectorRows = fixture;
  const armed = await block('kill switch armed control probe');
  assert.equal(armed, '', 'armed, with every row condemned, the block is empty — the filter does work');
});

/* ═════════════════════════ test 27 — ZERO NETWORK ═════════════════════════ */

test('27. READ-PATH ZERO-NETWORK: building a block makes no outbound call', async () => {
  // Engineering guard on the §3 invariant ("judge once at birth, filter
  // forever"), not a security gate. The failure it prevents is a future
  // refactor that makes the verdict read call the judge on a cache miss —
  // which would put a ~1.3s model call inside every agent turn and would show
  // up as "the assistant got slower", not as an error.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    fetchCalls.push(String(input));
    throw new Error('network call during preinject — the verdict read must be local only');
  }) as typeof globalThis.fetch;
  try {
    vectorRows = [
      row({ id: 'zn-a', type: 'episodic', title: 'Zero Network Alpha', similarity: 0.95 }),
      row({ id: 'zn-b', type: 'episodic', title: 'Zero Network Beta',  similarity: 0.94 }),
    ];
    verdict('zn-a', 'never_inject', 0.95);
    const out = await block('zero network probe');
    assert.ok(out.includes('Zero Network Beta'), 'precondition: the block built');
    assert.ok(!out.includes('Zero Network Alpha'), 'precondition: the filter actually ran');
    assert.deepEqual(fetchCalls, [],
      `the verdict read must be a LOCAL lookup. Outbound calls observed: ${fetchCalls.join(', ')}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ═══════════════ wiring plane: the filter is not orphaned ═════════════════ */

test('wiring: the Hit alias carries memory_id, and the filter precedes the cap in SOURCE order', async () => {
  // A source-shape assertion, deliberately, on top of the behavioral tests
  // above. Behaviour tests prove the filter runs TODAY; this one fails loudly
  // on the specific refactor that would silently break test 24's guarantee
  // while leaving a plausible-looking diff — moving the filter below the cap.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(__dirname, 'memory-tools.ts'), 'utf8');
  const body = src.slice(src.indexOf('function _buildMemoryContextBlockInner'));
  assert.match(body, /type Hit = \{[^}]*memory_id\?: string/,
    'the local Hit alias must keep memory_id — narrowing it away makes h.memory_id undefined for '
    + 'every hit, which fails OPEN and so disables the filter without failing an obvious test');
  const filterIdx = body.indexOf('loadCondemnedMemoryIds');
  const capIdx    = body.indexOf('applyExemptCap(');
  assert.ok(filterIdx > 0 && capIdx > 0, 'both the filter and the cap must be wired');
  assert.ok(filterIdx < capIdx,
    'the verdict filter must appear BEFORE applyExemptCap — see test 24 for why the order is '
    + 'load-bearing rather than stylistic');
});

/* ═══ cross-plane: rerank ON × preinject — the production configuration ═══ */

test('28. rerank ON × preinject: all-below-floor logits ABSTAIN — composite survivors still reach the block', async () => {
  // Finding B coverage (Oracle, 2026-11-03): production runs
  // RAG_RERANK_ENABLED=true (.env), yet every admission-plane suite pinned the
  // stage OFF, so rerank ON × preinject had zero coverage. This is the missing
  // cross-plane pin: rerank ON with a DETERMINISTIC STUB reranker (not
  // deleted, not real) whose every logit falls below the -8 floor. The stage
  // must abstain to the composite path — the block still carries the rows the
  // composite admitted. Pre-guard this test emptied the block entirely, which
  // is the live-fire proof that Finding A was a production risk, not a test
  // artifact.
  vectorRows = [
    row({ id: 'x-alpha', type: 'episodic', title: 'Rerank Abstain Alpha', similarity: 0.95 }),
    row({ id: 'x-beta',  type: 'episodic', title: 'Rerank Abstain Beta',  similarity: 0.93 }),
  ];
  process.env.RAG_RERANK_ENABLED = 'true';
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/health')) return new Response('ok', { status: 200 });
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify(
        (body.memories as string[]).map((t: string) => ({ text: t, score: -11 })),
      ), { status: 200 });
    }) as typeof fetch;
    const out = await block('rerank abstain cross-plane probe');
    assert.ok(out.includes('Rerank Abstain Alpha'),
      'total disagreement must not silence a composite-admitted row');
    assert.ok(out.includes('Rerank Abstain Beta'));
    assert.equal(bullets(out).length, 2, `expected exactly 2 lines, got:\n${out}`);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RAG_RERANK_ENABLED;
  }
});

test('29. rerank ON × preinject: above-floor logits REORDER the block — the stage is alive, not just abstaining', async () => {
  // Finding B's residual (Oracle, P3): test 28 asserts abstention, which is
  // green whether the stage works or is dead. This is the tighten-direction
  // net: composite order is Alpha-then-Beta, the stub cross-encoder prefers
  // Beta by six logit points, and the emitted block must follow RERANK order —
  // proving the stage actually reorders the preinject plane in production
  // configuration, not merely failing soft around it.
  vectorRows = [
    row({ id: 't-alpha', type: 'episodic', title: 'Composite First Alpha',  similarity: 0.96 }),
    row({ id: 't-beta',  type: 'episodic', title: 'Rerank Preferred Beta',  similarity: 0.90 }),
  ];
  process.env.RAG_RERANK_ENABLED = 'true';
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/health')) return new Response('ok', { status: 200 });
      const body = JSON.parse(String(init?.body));
      // Best-first, as the service sorts: Beta (-2.0) ahead of Alpha (-5.0).
      // Both clear the -8 floor; the ORDER is what this test pins.
      const scored = (body.memories as string[])
        .map((t: string) => ({ text: t, score: t.includes('Beta') ? -2.0 : -5.0 }))
        .sort((a, b) => b.score - a.score);
      return new Response(JSON.stringify(scored), { status: 200 });
    }) as typeof fetch;
    const out = await block('rerank reorder cross-plane probe');
    const lines = bullets(out);
    assert.equal(lines.length, 2, `expected exactly 2 lines, got:\n${out}`);
    assert.ok(lines[0].includes('Rerank Preferred Beta'),
      'the block must follow rerank order, not composite order — the stage tightens the plane it serves');
    assert.ok(lines[1].includes('Composite First Alpha'));
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.RAG_RERANK_ENABLED;
  }
});

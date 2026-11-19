/**
 * DREAM_TRANSFORM_ENABLED self-gate for dream-cycle's Step 3 (transform()).
 *
 * Phase 2 (Rossweisse's exact-title taxonomy merge, procedure→procedural)
 * needs to turn transform() off for its DML window, because transform()'s
 * type-rewrite on promotion (episodic -> semantic/procedural) can race the
 * merge's own type rewrite. Same self-gate shape as dedup.enabled/prune.enabled
 * already use in this file — checked BEFORE getMemoryStore() so disabling the
 * step touches no store at all, not just "promotes nothing".
 *
 * Default MUST be enabled=true: transform() already runs today, and this flag
 * must not change current behaviour until Phase 2 explicitly flips it off.
 *
 * Run with:  npx tsx --test --experimental-test-module-mocks \
 *              src/memory/dream-transform-gate.test.ts
 * (mock.module needs that flag — same requirement as compactor-summary-upsert
 *  .test.ts / compactor-relevance.test.ts / memory-retrieval-dilution.test.ts.)
 */
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import type { MemoryIndexRow } from './memory-service';

let storeCalls = 0;
const updated: Array<{ id: string; patch: Record<string, unknown> }> = [];

mock.module('./memory-store', {
  namedExports: {
    getMemoryStore: async () => {
      storeCalls++;
      return {
        updateMemory: async (id: string, patch: Record<string, unknown>) => { updated.push({ id, patch }); },
      };
    },
  },
});

let transform: (memories: MemoryIndexRow[]) => Promise<{ promoted: number; bumped: number }>;

before(async () => {
  const mod = await import('./dream-cycle');
  transform = mod.transform;
});

beforeEach(() => {
  storeCalls = 0;
  updated.length = 0;
});

function row(o: Partial<MemoryIndexRow> & { id: string }): MemoryIndexRow {
  return {
    type: 'episodic', title: 'login flow broke on stale token', summary: 'retried and it worked',
    tags: null, importance: 0.5, salience: 0.5, agent_id: null, session_id: null,
    vault_note_id: null, vault_path: null, created_at: '2026-09-01T00:00:00Z',
    last_accessed: null, embedding_model: null, ...o,
  } as unknown as MemoryIndexRow;
}

// A 3+ recurring-signature group — the exact shape transform() promotes to
// 'procedural' when the gate is open, so the no-op case below is a genuine
// behavioural proof, not a vacuous "empty input" check.
const PROMOTABLE_GROUP: MemoryIndexRow[] = [
  row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' }),
];

test('DREAM_TRANSFORM_ENABLED=false — transform() no-ops and never touches the store', async () => {
  process.env.DREAM_TRANSFORM_ENABLED = 'false';
  const out = await transform(PROMOTABLE_GROUP);
  assert.deepEqual(out, { promoted: 0, bumped: 0 });
  assert.equal(storeCalls, 0, 'getMemoryStore() must not be called when the gate is closed');
  assert.equal(updated.length, 0, 'no memory row may be mutated when the gate is closed');
});

test('default (flag unset) — transform() still runs, matching pre-flag behaviour', async () => {
  delete process.env.DREAM_TRANSFORM_ENABLED;
  const out = await transform(PROMOTABLE_GROUP);
  assert.equal(out.promoted, 1, 'the 3-row recurring group is promoted exactly like before the flag existed');
  assert.ok(storeCalls > 0, 'getMemoryStore() must be called when the gate is open');
  assert.ok(updated.some(u => u.id === 'a' && u.patch.type === 'procedural'));
});

test('DREAM_TRANSFORM_ENABLED=true — explicit opt-in behaves the same as default', async () => {
  process.env.DREAM_TRANSFORM_ENABLED = 'true';
  const out = await transform(PROMOTABLE_GROUP);
  assert.equal(out.promoted, 1);
  assert.ok(storeCalls > 0);
});

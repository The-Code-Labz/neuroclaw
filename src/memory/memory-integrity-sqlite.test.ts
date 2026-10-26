/**
 * Exercises the vault-integrity P0 SQL against a REAL sqlite database.
 *
 * WHY THIS IS SEPARATE from memory-integrity.test.ts, which uses an in-memory
 * fake store: that suite tests the DECISIONS (thresholds, claim identity, the
 * type gate) and a fake is the right tool for it. But a fake store cannot catch
 * a typo in a column list, a mismatched placeholder count, or the `NULL + 1`
 * arithmetic trap — those only surface against a real engine. Both of the
 * genuine defects found during implementation of this change were of exactly
 * that kind, so the SQL gets its own coverage.
 *
 * sqlite is the DEFAULT backend (config.ts: MEMORY_BACKEND ?? 'sqlite'), so
 * this is the path most instances actually run.
 */

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Throwaway db, and NO embeddings — set before anything resolves config/getDb.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nc-integrity-sqlite-')), 'test.db');
process.env.MEMORY_BACKEND = 'sqlite';
process.env.EMBEDDINGS_ENABLED = 'false';

import { sqliteStore as store } from './memory-store-sqlite';
import { getDb } from '../db';
import { normalizeClaimIds, truthy, isSuperseded } from './memory-integrity';
import type { MemoryIndexRow } from './memory-service';

before(() => { getDb(); });   // force migrations

test('the migration lands every integrity column plus the audit-log table', () => {
  const cols = (getDb().prepare('PRAGMA table_info(memory_index)').all() as Array<{ name: string }>)
    .map(c => c.name);
  for (const c of [
    'supersedes_id', 'superseded_by_id', 'verified_source', 'verified_at',
    'access_count', 'related_claim_ids', 'unverified_architecture_claim', 'degraded_reason',
  ]) assert.ok(cols.includes(c), `memory_index is missing ${c}`);

  const log = getDb().prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memory_integrity_log'`,
  ).get();
  assert.ok(log, 'memory_integrity_log was not created');
});

test('indexMemory persists the guard verdict in the SAME insert', async () => {
  // Stamped at insert, not by a follow-up update: a row that is live and
  // retrievable but not yet stamped is, on the procedural path, a decay-exempt
  // unverified claim — the hole the Type Guard exists to close.
  const row = await store.indexMemory({
    type: 'procedural', title: 'A', summary: 'claim A',
    verified_source: 'config_key:MEMORY_EMBEDDING_MIN_CHARS',
    unverified_architecture_claim: true,
    related_claim_ids: ['x', 'y'],
    degraded_reason: 'type_guard: unverifiable architecture claim, requested procedural',
  });

  assert.equal(row.verified_source, 'config_key:MEMORY_EMBEDDING_MIN_CHARS');
  assert.equal(truthy(row.unverified_architecture_claim), true);
  assert.deepEqual(normalizeClaimIds(row.related_claim_ids), ['x', 'y']);
  assert.ok(row.verified_at, 'verified_at must be stamped when a source resolved');
  assert.match(row.degraded_reason ?? '', /requested procedural/);
});

test('verified_at stays NULL when no source resolved', async () => {
  // A null must read as "never verified", not "verified at an unknown time".
  const row = await store.indexMemory({ type: 'insight', title: 'B', summary: 'claim B' });
  assert.equal(row.verified_source ?? null, null);
  assert.equal(row.verified_at ?? null, null);
  assert.equal(truthy(row.unverified_architecture_claim), false);
});

test('reinforceMemory survives the NULL + 1 trap on pre-migration rows', async () => {
  const row = await store.indexMemory({ type: 'procedural', title: 'C', summary: 'claim C' });

  // Force the pre-migration shape: every row that predates the ALTER holds NULL
  // here, and `NULL + 1` is NULL in SQL — so a bare `access_count + 1` would be
  // a permanent silent no-op on exactly the oldest rows, which are the most
  // likely reinforcement targets.
  getDb().prepare('UPDATE memory_index SET access_count = NULL WHERE id = ?').run(row.id);

  await store.reinforceMemory(row.id);
  await store.reinforceMemory(row.id);

  const after = await store.getMemoryIndexById(row.id);
  assert.equal(after?.access_count, 2, 'COALESCE(access_count, 0) + 1 must count from NULL');
  assert.ok(after?.last_accessed, 'reinforcement must also refresh last_accessed');
});

test('linkSupersede sets BOTH halves, atomically', async () => {
  const bug = await store.indexMemory({ type: 'insight', title: 'bug', summary: 'X is broken' });
  const fix = await store.indexMemory({ type: 'insight', title: 'fix', summary: 'X was fixed' });

  assert.equal(await store.linkSupersede(bug.id, fix.id), true);
  const b = await store.getMemoryIndexById(bug.id);
  const f = await store.getMemoryIndexById(fix.id);
  assert.equal(b?.superseded_by_id, fix.id);
  assert.equal(f?.supersedes_id, bug.id);
  assert.equal(isSuperseded(b as MemoryIndexRow), true);
  assert.equal(isSuperseded(f as MemoryIndexRow), false);
});

test('linkSupersede refuses a link it cannot prove, and reports false', async () => {
  const real = await store.indexMemory({ type: 'insight', title: 'real', summary: 'r' });

  // SQLite cannot add a foreign key by ALTER TABLE, so referential integrity on
  // these two columns is enforced HERE. A half-written link is worse than none:
  // superseded_by_id set without a valid target hides the row from recall with
  // no trail to its replacement.
  assert.equal(await store.linkSupersede(real.id, 'does-not-exist'), false);
  assert.equal(await store.linkSupersede('does-not-exist', real.id), false);
  assert.equal(await store.linkSupersede(real.id, real.id), false, 'self-supersede must be refused');
  assert.equal(await store.linkSupersede('', ''), false);

  const after = await store.getMemoryIndexById(real.id);
  assert.equal(after?.superseded_by_id ?? null, null, 'a refused link must leave NO partial write');
  assert.equal(after?.supersedes_id ?? null, null);
});

test('listSupersededIds returns exactly the retired rows', async () => {
  const ids = await store.listSupersededIds(100);
  const all = getDb().prepare(
    'SELECT id FROM memory_index WHERE superseded_by_id IS NOT NULL',
  ).all() as Array<{ id: string }>;
  assert.deepEqual([...ids].sort(), all.map(r => r.id).sort());
  assert.ok(ids.length > 0, 'the supersede test above should have retired one row');
});

test('markDegraded retypes and records the reason in one statement', async () => {
  const row = await store.indexMemory({
    type: 'procedural', title: 'D', summary: 'claim D',
    verified_source: 'code_path:src/gone.ts',
  });
  await store.markDegraded(row.id, 'audit: source no longer resolves', 'semantic');

  const after = await store.getMemoryIndexById(row.id);
  assert.equal(after?.type, 'semantic', 'a downgraded row must begin decaying');
  assert.equal(after?.degraded_reason, 'audit: source no longer resolves');
});

test('listIntegrityAuditRows returns the decay-exempt tier AND flagged rows', async () => {
  // Construct the flagged non-immortal row HERE rather than relying on a row
  // another test happened to leave behind — this is exactly what a Type Guard
  // downgrade produces: type 'insight', flag set, requested type recorded.
  const flagged = await store.indexMemory({
    type: 'insight', title: 'downgraded claim', summary: 'the slider should be 5',
    unverified_architecture_claim: true,
    degraded_reason: 'type_guard: unverifiable architecture claim, requested procedural',
  });

  const rows = await store.listIntegrityAuditRows(500);
  assert.ok(rows.some(r => r.id === flagged.id), 'the flagged row must be in the candidate set');
  // Every returned row must be in scope: immortal type, or carrying the flag.
  for (const r of rows) {
    assert.ok(
      r.type === 'procedural' || r.type === 'preference' || truthy(r.unverified_architecture_claim),
      `out-of-scope row returned: ${r.id} (${r.type})`,
    );
  }
  // The flagged-but-downgraded row from the first test qualifies via the flag
  // even though its type is no longer immortal — that is the promotion path's
  // candidate set, and losing it would make promotion unreachable.
  assert.ok(
    rows.some(r => truthy(r.unverified_architecture_claim) && !['procedural', 'preference'].includes(r.type)),
    'a flagged non-immortal row must still be audited (promotion candidate)',
  );
});

test('audit rows come back OLDEST first', async () => {
  // The audit filters on AGE, so newest-first would hand it exactly the rows
  // that cannot qualify. Same inversion documented on listMemoryIndex.
  const rows = await store.listIntegrityAuditRows(500);
  const times = rows.map(r => Date.parse(r.created_at)).filter(Number.isFinite);
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i] >= times[i - 1], 'listIntegrityAuditRows must be ascending by created_at');
  }
});

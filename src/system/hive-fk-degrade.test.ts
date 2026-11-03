// logHive must degrade ATTRIBUTION, never the EVENT.
//
// `hive_mind` carries two foreign keys — `agent_id REFERENCES agents(id)` and
// `run_id REFERENCES runs(id)` — and FK enforcement is forced ON for the life of
// the process (db.ts restores the pragma after migrations). Because logHive is
// fire-and-forget behind a bare `catch {}`, an id naming no registered row used
// to reject the INSERT and take the whole event with it, silently.
//
// That made telemetry lossy in precisely the cases where it is load-bearing:
// distinguishing "this never ran" from "this ran and wasn't recorded". It is how
// a per-agent cap trip could fire correctly and leave no trace, and it is the
// same class of defect as reading a wrong-column query's empty result as proof
// of absence.
//
// The non-vacuity guard here is the FK pragma precondition below. With
// enforcement OFF every assertion in this file passes against the UNFIXED code,
// because the offending INSERT simply succeeds. Never weaken or skip it.

process.env.DB_PATH = '/tmp/hive-fk-degrade.test.db';

// Refuse to run against anything that is not a throwaway path — this test
// unlinks its DB file, so a wrong path here is unrecoverable data loss.
// NEVER make the assignment above conditional.
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `hive-fk-degrade.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'fs';
import { randomUUID } from 'crypto';

before(() => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
});

// Static imports are safe despite the DB_PATH assignment above: getDb() opens
// the connection lazily on first call, not at module load.
import { getDb } from '../db';
import { logHive } from './hive-mind';

interface Row {
  id: string;
  agent_id: string | null;
  run_id: string | null;
  metadata: string | null;
}

function readBack(action: string): Row[] {
  return getDb()
    .prepare('SELECT id, agent_id, run_id, metadata FROM hive_mind WHERE action = ?')
    .all(action) as Row[];
}

/** A registered agent, so the control cases have valid attribution to keep. */
function makeAgent(): string {
  const id = randomUUID();
  getDb().prepare('INSERT INTO agents (id, name) VALUES (?, ?)').run(id, `fk-test-${id.slice(0, 8)}`);
  return id;
}

// ── Precondition: the whole suite is vacuous without FK enforcement ──────────

test('precondition: FK enforcement is ON (without it every case below passes unfixed)', () => {
  assert.equal(
    getDb().pragma('foreign_keys', { simple: true }), 1,
    'FK enforcement is OFF — the rejecting INSERT would succeed and every assertion in this file would pass against the unfixed code',
  );
});

test('precondition: the offending INSERT genuinely rejects', () => {
  // Proves the hazard is real in this fixture rather than assumed. If this ever
  // stops throwing, the tests below are measuring nothing.
  assert.throws(
    () => getDb()
      .prepare('INSERT INTO hive_mind (id, agent_id, action, summary) VALUES (?, ?, ?, ?)')
      .run(randomUUID(), 'agent-a', 'fk_probe', 'raw insert'),
    /FOREIGN KEY constraint failed/,
  );
});

// ── The defect ───────────────────────────────────────────────────────────────

test('unregistered agent_id: event is retained with NULL attribution', () => {
  logHive('tool_error' as never, 'cap tripped', 'agent-a', { cap: 5 });

  const rows = readBack('tool_error');
  assert.equal(rows.length, 1, 'event must land — this is the row that used to vanish');
  assert.equal(rows[0].agent_id, null, 'unresolvable attribution is nulled, not kept');

  const meta = JSON.parse(rows[0].metadata!);
  assert.equal(meta.cap, 5, 'caller metadata survives the degrade');
  assert.equal(meta.attribution_degraded, true, 'the row says so, so a later reader is not misled');
  assert.equal(meta.original_agent_id, 'agent-a', 'the id we could not honour is preserved');
});

test('unregistered run_id: event is retained with NULL attribution', () => {
  const agentId = makeAgent();
  logHive('tool_error' as never, 'bad run', agentId, undefined, 'run-does-not-exist');

  const row = readBack('tool_error').find(r => r.id && JSON.parse(r.metadata ?? '{}').original_run_id);
  assert.ok(row, 'event must land even though only run_id was invalid');
  assert.equal(row!.run_id, null);
  // SQLite never names the offending column, so both FK columns are nulled —
  // the valid agent_id is collateral. Pinned deliberately: an event with unknown
  // provenance beats no event, and preserving both originals loses nothing.
  assert.equal(row!.agent_id, null);
  assert.equal(JSON.parse(row!.metadata!).original_run_id, 'run-does-not-exist');
});

test('non-plain-object metadata is nested, not spread', () => {
  // Spreading an array would turn it into numeric keys; spreading a primitive
  // would discard it entirely. Either way the caller's payload is lost.
  logHive('llm_error' as never, 'array meta', 'agent-a', [1, 2, 3]);

  const meta = JSON.parse(readBack('llm_error')[0].metadata!);
  assert.deepEqual(meta.original_metadata, [1, 2, 3]);
  assert.equal(meta.attribution_degraded, true);
});

// ── Controls: the fix must not fire on healthy events ────────────────────────

test('registered agent_id keeps its attribution and is not marked degraded', () => {
  const agentId = makeAgent();
  logHive('agy_respond' as never, 'normal', agentId, { ok: true });

  const rows = readBack('agy_respond');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent_id, agentId, 'valid attribution must survive untouched');

  const meta = JSON.parse(rows[0].metadata!);
  assert.equal(meta.ok, true);
  assert.equal(meta.attribution_degraded, undefined, 'healthy events carry no degrade marker');
  assert.equal(meta.original_agent_id, undefined);
});

test('no attribution at all is unchanged (NULL satisfies the FK)', () => {
  logHive('vision_triage' as never, 'systemic', undefined, { n: 1 });

  const rows = readBack('vision_triage');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent_id, null);
  assert.equal(JSON.parse(rows[0].metadata!).attribution_degraded, undefined);
});

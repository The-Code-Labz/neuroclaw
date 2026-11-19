// Tests for the deterministic heartbeat fleet-down floor.
// Run with:
//   npx tsx --test src/system/heartbeat-fleet-down.test.ts
//
// Covers the failure mode that let a 36h total fleet outage run silent:
// sweeps arriving on schedule while failing 100%. Asserts one incident +
// one notification per outage, restart-safe dedup, and that an all-skipped
// sweep is not mistaken for recovery.

process.env.DB_PATH = '/tmp/heartbeat-fleet-down.test.db';

// Refuse to run against anything that is not a throwaway path. This test
// unlinks its DB file, so a wrong path here is unrecoverable data loss.
// NEVER make the assignment above conditional.
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `heartbeat-fleet-down.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';

import { checkFleetDown } from './heartbeat';
import { getOpenDowntimeEvent, getDb } from '../db';

before(() => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  getDb(); // force schema init
});

// The consecutive-sweep streak is module-level process state by design (it has
// to survive across sweeps). Clear the rows FIRST, then drive one ok sweep
// through the real API to zero the streak — no incident is open at that point,
// so it is a no-op with no alert side effect.
function reset(): void {
  getDb().prepare(`DELETE FROM downtime_events WHERE type = 'heartbeat_fleet_down'`).run();
  checkFleetDown(1, 0, 1);
}

test('a single all-fail sweep does not alert — transient blips stay quiet', () => {
  reset();
  assert.equal(checkFleetDown(0, 28, 28), 'pending');
  assert.equal(getOpenDowntimeEvent('heartbeat_fleet_down'), null);
});

test('two consecutive all-fail sweeps open exactly one incident', () => {
  reset();
  assert.equal(checkFleetDown(0, 28, 28), 'pending');
  assert.equal(checkFleetDown(0, 28, 28), 'opened');
  const open = getOpenDowntimeEvent('heartbeat_fleet_down');
  assert.ok(open, 'expected an open incident');
  assert.equal(open.severity, 'critical');
});

test('a sustained outage never re-notifies — the open incident is the dedup key', () => {
  // This is the regression: the old per-agent path went silent forever instead,
  // and this path must not swing to the opposite failure and storm.
  for (let i = 0; i < 50; i++) {
    assert.equal(checkFleetDown(0, 28, 28), 'suppressed');
  }
  const rows = getDb().prepare(
    `SELECT COUNT(*) AS n FROM downtime_events WHERE type = 'heartbeat_fleet_down'`,
  ).get() as { n: number };
  assert.equal(rows.n, 1, 'expected exactly one incident for the whole outage');
});

test('an all-skipped sweep is not recovery — incident stays open', () => {
  // ok=0, fail=0 happens when every agent is skipped (CLI/subscription
  // providers) or the roster is empty. Must not close a live outage.
  assert.equal(checkFleetDown(0, 0, 0), 'none');
  assert.ok(getOpenDowntimeEvent('heartbeat_fleet_down'), 'incident must survive a skipped sweep');
});

test('first successful ping closes the incident with a duration', () => {
  assert.equal(checkFleetDown(28, 0, 28), 'closed');
  assert.equal(getOpenDowntimeEvent('heartbeat_fleet_down'), null);
  const row = getDb().prepare(
    `SELECT ended_at, duration_minutes FROM downtime_events WHERE type = 'heartbeat_fleet_down'`,
  ).get() as { ended_at: string | null; duration_minutes: number | null };
  assert.ok(row.ended_at, 'expected ended_at to be set');
  assert.ok(row.duration_minutes !== null, 'expected a duration');
});

test('partial failure is not a fleet outage — one ok is enough to stay quiet', () => {
  reset();
  assert.equal(checkFleetDown(1, 27, 28), 'none');
  assert.equal(checkFleetDown(1, 27, 28), 'none');
  assert.equal(getOpenDowntimeEvent('heartbeat_fleet_down'), null);
});

test('streak resets on recovery, so a later outage still needs two sweeps', () => {
  reset();
  assert.equal(checkFleetDown(0, 28, 28), 'pending');
  assert.equal(checkFleetDown(28, 0, 28), 'none');   // recovered before opening
  assert.equal(checkFleetDown(0, 28, 28), 'pending'); // streak restarted, not carried
  assert.equal(getOpenDowntimeEvent('heartbeat_fleet_down'), null);
});

/**
 * Regression test for the dormant FK-pragma-restore bug (spec §3.1.1 of
 * 2026-09-28-traces-tab-run-steps.md; filed separately per that spec).
 *
 * Three migration sites in db.ts did:
 *   pragma('foreign_keys = OFF'); exec(...); pragma('foreign_keys = ON');
 * with the re-enable on the happy path only. A throw from `exec` — whether
 * uncaught (tasks failure_count migration) or caught by an outer try/catch
 * that only `logger.warn`s (runs status-check / tasks blocked-cancelled
 * migrations) — left `foreign_keys` enforcement OFF for the rest of the
 * process lifetime, silently.
 *
 * Runs against a throwaway DB — never the real one. Follows the same
 * unconditional-DB_PATH-assignment + hard-refusal pattern as
 * dual-model-db.test.ts (2026-09-25 data-loss incident): a conditional
 * assignment here would let an inherited .env DB_PATH silently point this
 * test at the production database.
 */
process.env.DB_PATH = '/tmp/db-fk-pragma-restore.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `db-fk-pragma-restore.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}.`,
  );
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { initSchema, runMigrations, withForeignKeysSuspended } from './db';

function freshDb(): Database.Database {
  const database = new Database(':memory:');
  initSchema(database);
  return database;
}

test('[unit] withForeignKeysSuspended restores the PRIOR value via finally, even when fn throws uncaught', () => {
  const database = freshDb();
  assert.equal(database.pragma('foreign_keys', { simple: true }), 1, 'precondition: FK enforcement starts ON');

  assert.throws(
    () => withForeignKeysSuspended(database, () => {
      // Mid-body assertion: while fn runs, FK really is suspended (proves the
      // fix isn't a no-op — the pragma genuinely toggles, matching the spec's
      // "confirmed this is not run inside a transaction" finding).
      assert.equal(database.pragma('foreign_keys', { simple: true }), 0, 'FK must be OFF while the migration body runs');
      throw new Error('simulated migration failure (uncaught shape — mirrors the tasks failure_count site)');
    }),
    /simulated migration failure/,
  );

  assert.equal(
    database.pragma('foreign_keys', { simple: true }),
    1,
    'FK enforcement must be restored to its prior value even though fn threw',
  );
});

test('[unit] withForeignKeysSuspended restores OFF (not hardcoded ON) if that was the prior value', () => {
  const database = freshDb();
  database.pragma('foreign_keys = OFF');

  withForeignKeysSuspended(database, () => { /* no-op migration body */ });

  assert.equal(
    database.pragma('foreign_keys', { simple: true }),
    0,
    'must restore the value the caller actually had, not assume ON',
  );
});

test('[regression] a real migration site (runs status-check) that throws during exec() leaves FK enforcement ON, not OFF — FAILS on current main', () => {
  const database = freshDb();
  assert.equal(database.pragma('foreign_keys', { simple: true }), 1, 'precondition: FK enforcement starts ON');

  // initSchema's `runs` table CHECK omits 'paused', so the runs status-check
  // migration site is guaranteed to fire on a fresh DB. Force its exec() to
  // throw partway through, mirroring a real migration failure (e.g. a
  // constraint violation on the INSERT ... SELECT copy).
  const realExec = database.exec.bind(database);
  (database as unknown as { exec: typeof database.exec }).exec = ((sql: string) => {
    if (sql.includes('CREATE TABLE runs_v2')) {
      throw new Error('simulated exec failure inside the runs status-check migration');
    }
    return realExec(sql);
  }) as typeof database.exec;

  // This migration site is wrapped in try/catch that only logger.warn's, so
  // runMigrations() itself must NOT throw here — the bug is that it silently
  // leaves FK enforcement off, not that it crashes.
  assert.doesNotThrow(() => runMigrations(database));

  assert.equal(
    database.pragma('foreign_keys', { simple: true }),
    1,
    'FK enforcement must still be ON after a migration failure that was caught and only warned about',
  );
});

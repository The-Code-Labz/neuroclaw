// Regression tests for the unclaimable-pending orphan leak.
//
// Production symptom: 5 job_queue rows sat in 'pending' with
// attempts == max_attempts == 3, oldest 110 days — unclaimable by the worker
// (claimNextJob filters attempts < max_attempts) and un-failable by anything.
// These tests pin the leak source (recoverStaleClaims resurrecting an exhausted
// claim) and the sweeper backstop.
//
// Run: npx tsx --test src/system/orphaned-job-sweeper.test.ts

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

type Row = { id: string; status: string; attempts: number; error: string | null };

// Mirrors the production job_queue shape for the columns under test.
function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE job_queue (
      id            TEXT PRIMARY KEY,
      status        TEXT NOT NULL DEFAULT 'pending',
      attempts      INTEGER NOT NULL DEFAULT 0,
      max_attempts  INTEGER NOT NULL DEFAULT 3,
      created_at    TEXT NOT NULL,
      claimed_at    TEXT,
      completed_at  TEXT,
      error         TEXT
    );
  `);
  return db;
}

function insert(
  db: Database.Database,
  id: string,
  status: string,
  attempts: number,
  opts: { claimedAt?: string | null; maxAttempts?: number; error?: string | null } = {},
): void {
  db.prepare(
    `INSERT INTO job_queue (id, status, attempts, max_attempts, created_at, claimed_at, error)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, status, attempts,
    opts.maxAttempts ?? 3,
    new Date().toISOString(),
    opts.claimedAt ?? null,
    opts.error ?? null,
  );
}

const get = (db: Database.Database, id: string): Row =>
  db.prepare('SELECT id, status, attempts, error FROM job_queue WHERE id = ?').get(id) as Row;

const strandedCount = (db: Database.Database): number =>
  (db.prepare(
    `SELECT COUNT(*) AS n FROM job_queue WHERE status = 'pending' AND attempts >= max_attempts`,
  ).get() as { n: number }).n;

// ── the production predicates, verbatim ─────────────────────────────────────

/** claimNextJob's eligibility filter — why an exhausted row is invisible. */
const CLAIMABLE = `status = 'pending' AND attempts < max_attempts`;

/** failExhaustedPendingJobs (db.ts) */
function sweep(db: Database.Database): number {
  return db.prepare(`
    UPDATE job_queue
    SET status = 'failed', completed_at = ?,
        error = COALESCE(error, 'orphaned-job-sweeper: pending with retry budget exhausted — unclaimable, terminated')
    WHERE status = 'pending' AND attempts >= max_attempts
  `).run(new Date().toISOString()).changes;
}

/** recoverStaleClaims (db.ts) — budget-split version */
function recoverStaleClaims(db: Database.Database, staleAfterMs = 60_000): number {
  const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
  const nowIso = new Date().toISOString();
  let requeued = 0;
  db.transaction(() => {
    db.prepare(`
      UPDATE job_queue
      SET status = 'failed', completed_at = ?,
          error = COALESCE(error, 'job-worker: claim went stale on final attempt (worker died mid-run); retry budget exhausted')
      WHERE status = 'claimed' AND claimed_at < ? AND attempts >= max_attempts
    `).run(nowIso, cutoff);
    requeued = db.prepare(`
      UPDATE job_queue SET status = 'pending', claimed_at = NULL
      WHERE status = 'claimed' AND claimed_at < ? AND attempts < max_attempts
    `).run(cutoff).changes;
  }).immediate();
  return requeued;
}

/** requeueJobWithoutAttemptIncrement (job-worker.ts) — budget-guarded version */
function quotaRequeue(db: Database.Database, id: string): 'requeued' | 'failed' {
  const requeued = db.prepare(
    `UPDATE job_queue SET claimed_at = NULL, status = 'pending'
     WHERE id = ? AND attempts < max_attempts`,
  ).run(id).changes;
  if (requeued > 0) return 'requeued';
  db.prepare(
    `UPDATE job_queue
     SET status = 'failed', claimed_at = NULL, completed_at = ?,
         error  = COALESCE(error, 'job-worker: quota fallback hit with retry budget exhausted')
     WHERE id = ?`,
  ).run(new Date().toISOString(), id);
  return 'failed';
}

describe('orphaned job sweeper', () => {
  let db: Database.Database;
  beforeEach(() => { db = makeDb(); });

  it('an exhausted pending row is invisible to claimNextJob (the leak)', () => {
    insert(db, 'orphan', 'pending', 3, { maxAttempts: 3 });
    const claimable = db.prepare(`SELECT id FROM job_queue WHERE ${CLAIMABLE}`).all();
    assert.equal(claimable.length, 0); // unclaimable forever — nothing would ever fail it
  });

  it('terminates pending rows whose retry budget is spent', () => {
    insert(db, 'orphan', 'pending', 3, { maxAttempts: 3 });
    assert.equal(sweep(db), 1);
    assert.equal(get(db, 'orphan').status, 'failed');
  });

  it('never touches a pending row that still has budget', () => {
    insert(db, 'live', 'pending', 1, { maxAttempts: 3 });
    assert.equal(sweep(db), 0);
    assert.equal(get(db, 'live').status, 'pending');
  });

  it('never touches a claimed (running) row, even when exhausted', () => {
    insert(db, 'running', 'claimed', 3, { maxAttempts: 3, claimedAt: new Date().toISOString() });
    assert.equal(sweep(db), 0);
    assert.equal(get(db, 'running').status, 'claimed');
  });

  it('preserves an error already written by the failed run', () => {
    insert(db, 'orphan', 'pending', 3, { error: 'This operation was aborted' });
    sweep(db);
    assert.equal(get(db, 'orphan').error, 'This operation was aborted');
  });

  it('writes a diagnostic error when the row has none', () => {
    insert(db, 'orphan', 'pending', 3);
    sweep(db);
    assert.match(String(get(db, 'orphan').error), /retry budget exhausted/);
  });

  it('is idempotent — a second sweep is a no-op', () => {
    insert(db, 'orphan', 'pending', 3);
    assert.equal(sweep(db), 1);
    assert.equal(sweep(db), 0);
  });

  it('agent_task headroom (max_attempts 25) is not swept at attempt 3', () => {
    insert(db, 'agent', 'pending', 3, { maxAttempts: 25 });
    assert.equal(sweep(db), 0);
    assert.equal(get(db, 'agent').status, 'pending');
  });

  it('clears the exact production shape: 5 exhausted pending rows', () => {
    for (let i = 0; i < 5; i++) insert(db, `prod-${i}`, 'pending', 3, { maxAttempts: 3 });
    assert.equal(strandedCount(db), 5);
    assert.equal(sweep(db), 5);
    assert.equal(strandedCount(db), 0);
  });
});

describe('recoverStaleClaims no longer resurrects exhausted claims', () => {
  let db: Database.Database;
  beforeEach(() => { db = makeDb(); });
  const stale = () => new Date(Date.now() - 120_000).toISOString();

  it('fails an exhausted stale claim instead of re-pending it', () => {
    insert(db, 'dead', 'claimed', 3, { maxAttempts: 3, claimedAt: stale() });
    assert.equal(recoverStaleClaims(db), 0);        // not counted as requeued
    assert.equal(get(db, 'dead').status, 'failed'); // and NOT left pending
  });

  it('still re-pends a stale claim that has budget left', () => {
    insert(db, 'retry', 'claimed', 1, { maxAttempts: 3, claimedAt: stale() });
    assert.equal(recoverStaleClaims(db), 1);
    assert.equal(get(db, 'retry').status, 'pending');
  });

  it('leaves a fresh claim (live heartbeat) alone', () => {
    insert(db, 'fresh', 'claimed', 3, { maxAttempts: 3, claimedAt: new Date().toISOString() });
    assert.equal(recoverStaleClaims(db), 0);
    assert.equal(get(db, 'fresh').status, 'claimed');
  });

  it('recovery + sweep leaves nothing stranded, and spares legitimate retries', () => {
    insert(db, 'a', 'claimed', 3, { maxAttempts: 3, claimedAt: stale() });
    insert(db, 'b', 'claimed', 1, { maxAttempts: 3, claimedAt: stale() });
    recoverStaleClaims(db);
    sweep(db);
    assert.equal(strandedCount(db), 0);
    assert.equal(get(db, 'b').status, 'pending'); // legitimate retry survives
  });
});

describe('quota requeue is budget-guarded', () => {
  let db: Database.Database;
  beforeEach(() => { db = makeDb(); });

  it('re-pends without spending an attempt when budget remains', () => {
    insert(db, 'q', 'claimed', 1, { maxAttempts: 3, claimedAt: new Date().toISOString() });
    assert.equal(quotaRequeue(db, 'q'), 'requeued');
    const row = get(db, 'q');
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1); // attempts genuinely unchanged
  });

  it('refuses to re-pend an exhausted job — fails it instead of orphaning it', () => {
    insert(db, 'q', 'claimed', 3, { maxAttempts: 3, claimedAt: new Date().toISOString() });
    assert.equal(quotaRequeue(db, 'q'), 'failed');
    assert.equal(get(db, 'q').status, 'failed');
    assert.equal(strandedCount(db), 0);
  });
});

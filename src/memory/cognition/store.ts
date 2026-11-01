// Queue + results store for the memory cognition worker — local sqlite, same
// treatment as memory_integrity_log (lives in the LOCAL db even when
// MEMORY_BACKEND=supabase; see memory-integrity-audit.ts for the reasoning).
//
// Storage discipline (Nightwing C3/C4/C5): payload_json holds scrubbed vault
// prose and is PURGED after MEMORY_COGNITION_PAYLOAD_RETENTION_DAYS once a job
// is terminal — the verdicts + ids in memory_cognition_results are the
// calibration corpus and are never pruned. verdict_json carries verdict + ids
// only, never prose. last_error is the ONE place external text (a judge 400
// echoing the request body) touches a column, so it is truncated and scrubbed
// at the single write site below (failCognitionJob) — there is no other path
// that writes it.

import { randomUUID } from 'crypto';
import { getDb } from '../../db';
import { scrubForEgress } from '../memory-defense';
import { logger } from '../../utils/logger';
import type { CognitionJobRow, CognitionJobType, CognitionResultRow } from './types';

export function enqueueCognitionJob(
  jobType: CognitionJobType,
  payload: Record<string, unknown>,
  shadow: boolean,
): string | null {
  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO memory_cognition_jobs (id, job_type, payload_json, shadow)
    VALUES (?, ?, ?, ?)
  `).run(id, jobType, JSON.stringify(payload), shadow ? 1 : 0);
  return id;
}

/**
 * Atomically claim the oldest pending job. Single-worker design; the
 * UPDATE...WHERE id=(SELECT...) is one statement, so two ticks can never
 * claim the same row. attempt_count increments here, at claim, so a crash
 * mid-run still counts the attempt.
 *
 * ORDER MATTERS: created_at is millisecond-precision and batch enqueues tie
 * on it constantly; without a tiebreak SQLite resolves ties by plan order
 * (observed: alphabetical job_type via the pending index) instead of FIFO.
 * rowid is insertion order — the deterministic FIFO tiebreak.
 */
export function claimNextCognitionJob(): CognitionJobRow | null {
  const row = getDb().prepare(`
    UPDATE memory_cognition_jobs
       SET status = 'running', attempt_count = attempt_count + 1, last_error = NULL
     WHERE id = (
       SELECT id FROM memory_cognition_jobs
        WHERE status = 'pending'
        ORDER BY created_at ASC, rowid ASC LIMIT 1
     )
     RETURNING *
  `).get() as CognitionJobRow | undefined;
  return row ?? null;
}

export function completeCognitionJob(id: string, resultJson: string): void {
  getDb().prepare(`
    UPDATE memory_cognition_jobs
       SET status = 'done', result_json = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?
  `).run(resultJson, id);
}

/**
 * C5: the only writer of last_error. A judge 400 echoes the request body, so
 * an unscrubbed error string is a quiet channel for full payload prose —
 * truncate to 512 chars and run the egress scrubber. If the scrub itself
 * faults (defense disabled / credential-scan failure) the error is WITHHELD,
 * not written: a vague failure beats a leaked secret.
 *
 * Requeues as 'pending' (bounded by maxAttempts at the call site) until
 * terminal, where the job lands on 'failed'.
 */
export function failCognitionJob(id: string, rawError: string, terminal: boolean): void {
  let safe: string;
  try {
    safe = scrubForEgress(String(rawError), 'last_error').slice(0, 512);
  } catch {
    safe = '[error withheld: defense scrub unavailable]';
  }
  if (terminal) {
    getDb().prepare(`
      UPDATE memory_cognition_jobs
         SET status = 'failed', last_error = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?
    `).run(safe, id);
  } else {
    getDb().prepare(`
      UPDATE memory_cognition_jobs
         SET status = 'pending', last_error = ?
       WHERE id = ?
    `).run(safe, id);
  }
}

export function recordCognitionResult(r: Omit<CognitionResultRow, 'id' | 'created_at'>): void {
  getDb().prepare(`
    INSERT INTO memory_cognition_results (id, job_id, job_type, memory_id, arm_state, status, verdict_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), r.job_id, r.job_type, r.memory_id, r.arm_state, r.status, r.verdict_json);
}

/**
 * C3: purge payload prose on terminal jobs older than `days`. Keeps the
 * verdict and ids (in result_json / memory_cognition_results) — those are the
 * calibration corpus; the prose is not. Runs at most once a day from the
 * worker tick; safe to run more often (idempotent, no-op when nothing expired).
 */
export function purgeExpiredCognitionPayloads(days: number): number {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const res = getDb().prepare(`
    UPDATE memory_cognition_jobs
       SET payload_json = '{}'
     WHERE status IN ('done', 'failed')
       AND completed_at IS NOT NULL
       AND completed_at < ?
       AND payload_json != '{}'
  `).run(cutoff);
  const n = res.changes;
  if (n > 0) logger.info('cognition: purged expired job payloads', { purged: n, retentionDays: days });
  return n;
}

/** Crash recovery: a job left 'running' by a dead process goes back to 'pending'. */
export function recoverStaleCognitionJobs(olderThanMs: number): number {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const res = getDb().prepare(`
    UPDATE memory_cognition_jobs SET status = 'pending'
     WHERE status = 'running' AND created_at < ?
  `).run(cutoff);
  return res.changes;
}

/** Aggregate counts by verdict class only (Nightwing §9.3 ruling — no prose). */
export function cognitionResultCounts(): Array<{ job_type: string; status: string; arm_state: number; n: number }> {
  return getDb().prepare(`
    SELECT job_type, status, arm_state, COUNT(*) AS n
      FROM memory_cognition_results
     GROUP BY job_type, status, arm_state
  `).all() as Array<{ job_type: string; status: string; arm_state: number; n: number }>;
}

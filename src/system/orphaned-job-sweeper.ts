// Terminates job_queue rows stranded in the unclaimable dead state:
//   status = 'pending' AND attempts >= max_attempts
//
// WHY THIS EXISTS
// claimNextJob bumps `attempts` when it claims, and only ever selects
// `attempts < max_attempts`. Any writer that pushes a job back to 'pending'
// without checking the budget therefore creates a row that the worker can never
// claim and that nothing will ever mark failed. It sits in 'pending' forever:
// invisible to every failure view, permanently inflating queue depth, and (for
// task-bearing jobs) leaving the task with no live job behind it.
//
// Two writers did exactly that until this change — recoverStaleClaims() on
// worker death, and the quota-fallback requeue. Both are now budget-guarded at
// the source. This sweep stays as the backstop: it clears the rows those bugs
// already produced (5 in production, oldest 110 days) and catches any FUTURE
// writer within one tick instead of letting a row leak for months.
//
// SAFETY
// No heartbeat guess, no grace period, no race. `max_attempts` is written only
// at enqueue time and never UPDATEd, so a row matching the predicate is
// provably unclaimable and provably not running. Failing it cannot interrupt
// live work — which is why this sweeper needs no liveness check, unlike
// stale-run-sweeper.

import { failExhaustedPendingJobs } from '../db';
import { logger } from '../utils/logger';
import { logHive } from './hive-mind';

const TICK_MS = 300_000; // 5 min — orphans are permanent, so detection latency is cheap

let timer: NodeJS.Timeout | null = null;
let sweepInProgress = false;

export interface OrphanSweepSummary {
  swept: number;
  ids:   string[];
}

export function runOrphanedJobSweep(): OrphanSweepSummary {
  if (sweepInProgress) {
    logger.info('orphaned-job-sweeper: sweep already in progress — skipping tick');
    return { swept: 0, ids: [] };
  }
  sweepInProgress = true;
  try {
    const { swept, ids } = failExhaustedPendingJobs();
    if (swept > 0) {
      logger.warn('orphaned-job-sweeper: terminated unclaimable pending job(s)', { swept, ids });
      logHive(
        'jobs_swept',
        `orphaned-job-sweeper: terminated ${swept} unclaimable pending job(s) (retry budget exhausted)`,
        undefined,
        { ids },
      );
    }
    return { swept, ids };
  } catch (err) {
    logger.error('orphaned-job-sweeper: sweep threw', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { swept: 0, ids: [] };
  } finally {
    sweepInProgress = false;
  }
}

export function startOrphanedJobSweeper(): void {
  if (timer) return;
  // Immediate sweep on boot: a crash-induced orphan should not wait a full tick.
  runOrphanedJobSweep();
  timer = setInterval(runOrphanedJobSweep, TICK_MS);
  if (typeof timer.unref === 'function') timer.unref();
  logger.info('orphaned-job-sweeper: started', { tickMs: TICK_MS });
}

export function stopOrphanedJobSweeper(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

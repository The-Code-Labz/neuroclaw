// Single source of truth for "is this task actively being worked on right now".
// A task is LIVE if ANY of three already-maintained signals is fresh:
//   L1  active job  — a job_queue row for this task is pending, or claimed with
//                     a fresh claimed_at (the 20s job-worker heartbeat).
//   L2  busy agent  — there is a runs row for THIS TASK (matched via the task's
//                     work session) whose last_heartbeat_at is fresh.
//   L3  task beat   — tasks.last_heartbeat_at is fresh (stamped by job-worker).
// Monitors MUST treat a live task as untouchable. Mirrors the heartbeat-age
// pattern already used by stale-run-sweeper.ts.

import { getDb } from '../db';

const LIVENESS_WINDOW_MS =
  Math.max(1, Number(process.env.TASK_LIVENESS_WINDOW_MIN ?? '3')) * 60_000;
const JOB_CLAIM_FRESH_MS = 60_000; // matches recoverStaleClaims default

export interface LivenessInput {
  id:                 string;
  agent_id:           string | null;
  session_id:         string | null;
  last_heartbeat_at:  number | null; // epoch-ms
}

export function isTaskLive(task: LivenessInput, now: number = Date.now()): boolean {
  // L3 — explicit task heartbeat (epoch-ms)
  if (task.last_heartbeat_at && now - task.last_heartbeat_at < LIVENESS_WINDOW_MS) {
    return true;
  }

  const db = getDb();

  // L1 — active job for this task
  const job = db.prepare(`
    SELECT claimed_at FROM job_queue
    WHERE status IN ('pending','claimed')
      AND json_extract(payload,'$.taskId') = ?
    LIMIT 1
  `).get(task.id) as { claimed_at: string | null } | undefined;
  if (job) {
    if (!job.claimed_at) return true;                          // pending = queued to run
    if (now - Date.parse(job.claimed_at) < JOB_CLAIM_FRESH_MS) return true;
  }

  // L2 — task-scoped run heartbeat. _runAgentTask creates a dedicated work
  // session and stores it on tasks.session_id; chatStream then writes the run
  // with that same session_id. A busy agent working on SOME OTHER task must NOT
  // keep THIS task alive (the immortal-live bug). If the task has no session_id
  // we fall back to matching an unscoped run for the same agent — narrower than
  // the old agent-only check, but it still protects legacy in-flight rows.
  if (task.agent_id) {
    const conditions = [
      'initiating_agent_id = ?',
      'last_heartbeat_at IS NOT NULL',
    ];
    const params: unknown[] = [task.agent_id];

    if (task.session_id) {
      conditions.push('session_id = ?');
      params.push(task.session_id);
    } else {
      conditions.push('session_id IS NULL');
    }

    const run = db.prepare(`
      SELECT last_heartbeat_at FROM runs
      WHERE ${conditions.join(' AND ')}
      ORDER BY last_heartbeat_at DESC LIMIT 1
    `).get(...params) as { last_heartbeat_at: string | null } | undefined;

    if (run?.last_heartbeat_at && now - Date.parse(run.last_heartbeat_at) < LIVENESS_WINDOW_MS) {
      return true;
    }
  }

  return false;
}

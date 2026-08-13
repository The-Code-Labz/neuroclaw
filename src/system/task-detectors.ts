// ── Task Detectors — pure, read-only findings about task health ──────────────
//
// WHY THIS EXISTS (spec: .planning/specs/2026-08-11-mission-control-rewrite.md, P3)
//
// P1 gave every status write a single audited path. P2 gave the board an owner
// for `todo → doing`. What remained was the *structural* defect: SEVEN
// background loops independently scanned the same rows on unrelated timers,
// each with its own definition of "stale", "orphan" and "dead", and several of
// them wrote. Nothing arbitrated between them.
//
// THE DUPLICATE, VERBATIM (measured 2026-08-13):
//
//   task-watchdog.recoverOrphanedTasks()   every 600s
//   sentinel.processStaleTask() @ L758     every  60s
//
// Same predicate (`status='doing'` + agent inactive/deleted), same write
// (`status='todo', agent_id=null, assignee='User'`), and both emit the SAME
// hive action `orphaned_doing_task_requeued`. Two loops, ten minutes apart,
// racing to perform an identical recovery — and a third (`task-health`) reading
// the same rows to alert on them.
//
// The overlap is not merely orphans. A dead `doing` task older than 2h with
// task_source='dashboard' matches BOTH sentinel's stale predicate (>15m) AND
// watchdog's stuck predicate (>2h). Sentinel escalates it up its ladder while
// watchdog independently resets it to `todo` and bumps failure_count.
//
// WHY IT HASN'T BURNED US YET — and why that changes now. Until P2 there was no
// auto-dispatch, so the board sat empty and these loops had almost nothing to
// race over (the P1 audit trail is empty for exactly this reason). P2 turned
// dispatch on. Throughput rising is precisely what activates a latent race, so
// arbitration has to land now rather than after the first incident.
//
// THE FIX — separate FINDING from ACTING:
//
//   detectors (this file)  pure, read-only, return Finding[]
//   supervisor             arbitrates (ONE finding per task per tick) and applies
//
// Two loops can no longer act on one task in the same window, because acting is
// no longer something a loop does. Predicates are lifted VERBATIM from their
// origin loops (spec §7: "P3 preserves detector predicates verbatim") — this is
// a refactor of *where* the decision is applied, never of *what* is detected.

import { getDb } from '../db';
import { isTaskLive } from './task-liveness';
import type { TaskStatus } from './task-manager';

/** What a detector observed. Ordering of the union carries no meaning — see
 *  `SEVERITY` for arbitration weight. */
export type FindingKind =
  | 'orphaned'   // owner agent is inactive/deleted; task can never progress
  | 'stuck';     // in `doing` well past threshold, not live, no queued job

export interface Finding {
  taskId:   string;
  title:    string;
  kind:     FindingKind;
  /** Which detector produced this. Flows into the transition audit `actor`
   *  so a recovery is always traceable to the predicate that caused it. */
  detector: string;
  /** Human-readable why. Becomes the transition `reason` (and, for
   *  failed/blocked, satisfies I2's non-empty `last_error` requirement). */
  reason:   string;
  /** What the detector proposes. The supervisor decides whether to apply it —
   *  a detector never writes. */
  proposed: {
    to?:         TaskStatus;
    agentId?:    string | null;
    assignee?:   string;
    lastError?:  string | null;
    /** Re-enqueue an `agent_task` after the transition (stuck-retry path). */
    reDispatch?: boolean;
    /** Bump failure_count as part of applying (stuck-retry path). */
    bumpFailure?: boolean;
  };
}

/**
 * Arbitration weight. Higher wins when several detectors flag one task.
 *
 * `orphaned` outranks `stuck` deliberately: an orphan's owner no longer exists,
 * so the retry-budget accounting `stuck` performs would charge a failure to a
 * task that never had a chance to run. Recovering ownership first is both
 * cheaper and more accurate.
 */
const SEVERITY: Record<FindingKind, number> = {
  orphaned: 20,
  stuck:    10,
};

/** watchdog's 2h stuck threshold, preserved verbatim. */
const STUCK_THRESHOLD_MS = 2 * 60 * 60 * 1000;

interface OrphanRow {
  id: string; title: string; previous_agent_id: string;
}

/**
 * Tasks in `doing` whose owning agent is inactive or deleted.
 *
 * Predicate lifted verbatim from `task-watchdog.recoverOrphanedTasks()`, which
 * is itself a duplicate of sentinel's L758 branch. Consolidating both here is
 * the point: one predicate, one place, one applier.
 */
export function detectOrphaned(): Finding[] {
  const rows = getDb().prepare(`
    SELECT t.id, t.title, t.agent_id AS previous_agent_id
      FROM tasks t
      LEFT JOIN agents a ON a.id = t.agent_id
     WHERE t.status    = 'doing'
       AND t.archived  = 0
       AND t.agent_id IS NOT NULL
       AND (a.id IS NULL OR a.status != 'active')
  `).all() as OrphanRow[];

  return rows.map((r) => ({
    taskId:   r.id,
    title:    r.title,
    kind:     'orphaned' as const,
    detector: 'detector:orphaned',
    reason:   `owning agent ${r.previous_agent_id} is inactive/deleted — returning task to the board`,
    proposed: { to: 'todo' as TaskStatus, agentId: null, assignee: 'User' },
  }));
}

interface StuckRow {
  id: string; title: string; agent_id: string | null; session_id: string | null;
  assignee: string; failure_count: number; max_retries: number | null;
  last_heartbeat_at: number | null;
}

/**
 * Tasks wedged in `doing` past the stuck threshold with no queued job and no
 * heartbeat.
 *
 * Predicate lifted verbatim from `task-watchdog.recoverStuckTasks()`, including
 * two non-obvious properties that are load-bearing and must not be "cleaned up":
 *
 *  1. Age math lives in SQL via `julianday()`. `tasks` carries BOTH timestamp
 *     formats ('YYYY-MM-DD HH:MM:SS' and ISO-T/Z); a JS string comparison
 *     matched every space-format row instantly (space sorts below 'T'), yanking
 *     fresh tasks back to `todo` and force-failing them after 3 cycles.
 *  2. The `NOT EXISTS` job_queue clause. A task with a pending/claimed job is
 *     waiting on the queue, not wedged.
 *
 * `isTaskLive` then drops anything still heartbeating — a busy task is not a
 * dead one (the immortal-live lesson).
 */
export function detectStuck(): Finding[] {
  const rows = getDb().prepare(`
    SELECT t.id, t.title, t.agent_id, t.session_id, t.assignee,
           t.failure_count, t.max_retries, t.last_heartbeat_at
      FROM tasks t
     WHERE t.status   = 'doing'
       AND t.archived = 0
       AND (julianday('now') - julianday(t.updated_at)) * 86400000 >= ?
       AND NOT EXISTS (
         SELECT 1 FROM job_queue jq
          WHERE jq.status IN ('pending', 'claimed')
            AND json_extract(jq.payload, '$.taskId') = t.id
       )
  `).all(STUCK_THRESHOLD_MS) as StuckRow[];

  const dead = rows.filter((t) => !isTaskLive({
    id: t.id, agent_id: t.agent_id, session_id: t.session_id,
    last_heartbeat_at: t.last_heartbeat_at,
  }));

  return dead.map((t) => {
    // Retry budget uses the SAME comparison as holdout-reviewer (retry while
    // failure_count < max_retries, fail at/over) so a given failure_count
    // resolves identically regardless of which path touches the task.
    const maxRetries = t.max_retries ?? 3;
    const exhausted  = t.failure_count >= maxRetries;

    return exhausted
      ? {
          taskId:   t.id,
          title:    t.title,
          kind:     'stuck' as const,
          detector: 'detector:stuck',
          reason:   `Stuck: exceeded recovery limit after ${maxRetries} attempts`,
          proposed: {
            to:        'failed' as TaskStatus,
            lastError: `Stuck: exceeded recovery limit after ${maxRetries} attempts`,
          },
        }
      : {
          taskId:   t.id,
          title:    t.title,
          kind:     'stuck' as const,
          detector: 'detector:stuck',
          reason:   `stuck in 'doing' past ${STUCK_THRESHOLD_MS / 60000}m with no heartbeat and no queued job — returning to the board`,
          proposed: {
            to:          'todo' as TaskStatus,
            bumpFailure: true,
            reDispatch:  true,
          },
        };
  });
}

/**
 * Run every detector and arbitrate to AT MOST ONE finding per task.
 *
 * This is the function that makes the race structurally impossible. Two
 * detectors may legitimately flag the same row — an orphan past 2h is both
 * `orphaned` and `stuck` — but only the highest-severity finding survives, so
 * exactly one transition is proposed per task per tick. Previously that
 * arbitration did not exist anywhere: each loop simply acted.
 *
 * Detectors are isolated: one throwing must not blind the others, or a single
 * malformed row would silently disable recovery for the whole board.
 */
export function collectFindings(): Finding[] {
  const all: Finding[] = [];
  const detectors: Array<[string, () => Finding[]]> = [
    ['orphaned', detectOrphaned],
    ['stuck',    detectStuck],
  ];

  for (const [name, fn] of detectors) {
    try { all.push(...fn()); }
    catch (err) {
      // Deliberately swallowed and surfaced by the caller's logger: a detector
      // fault degrades coverage, it must never abort the supervisor tick.
      all.push({
        taskId: `__detector_error__:${name}`,
        title:  name,
        kind:   'stuck',
        detector: `detector:${name}`,
        reason: `detector threw: ${(err as Error).message}`,
        proposed: {},
      });
    }
  }

  const errors = all.filter((f) => f.taskId.startsWith('__detector_error__'));
  const real   = all.filter((f) => !f.taskId.startsWith('__detector_error__'));

  const best = new Map<string, Finding>();
  for (const f of real) {
    const cur = best.get(f.taskId);
    if (!cur || SEVERITY[f.kind] > SEVERITY[cur.kind]) best.set(f.taskId, f);
  }
  return [...errors, ...best.values()];
}

/** Exposed for the supervisor's error reporting and for tests. */
export function isDetectorError(f: Finding): boolean {
  return f.taskId.startsWith('__detector_error__');
}

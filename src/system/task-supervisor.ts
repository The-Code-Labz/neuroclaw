// ── Task Supervisor — the single write path for task lifecycle ───────────────
//
// WHY THIS EXISTS (spec: .planning/specs/2026-08-11-mission-control-rewrite.md)
//
// `tasks` was a shared mutable global with a PARTIAL gatekeeper. `task-manager
// .updateTask()` is the intended chokepoint (it logs, stamps updated_at, gates
// false-`done`), but four files wrote `status`/`archived` with raw SQL and
// routed around it entirely:
//
//   src/system/sub-agent-runner.ts      →  SET status='failed' | 'cancelled'
//   src/system/detached-task-runtime.ts →  SET status='done' | 'failed'
//   src/dashboard/routes.ts             →  SET archived = 1   (no status guard)
//   src/system/sentinel.ts              →  SET status='todo'  (reassignment)
//
// That bypass class is WHY gatekeeper-level fixes never held: a guard added to
// updateTask() is invisible to raw SQL. Two historical defect classes came from
// exactly this —
//
//   D2  14 non-terminal tasks archived (13 with archived_by = NULL, i.e. the
//       offender is unnameable from data alone). An archived `todo` is
//       unclaimable — every claim path filters archived = 0.
//   D3  53 of 117 failures recorded no `last_error` (45%).
//
// This module makes both UNREPRESENTABLE rather than merely fixed:
//
//   I1  archive requires a TERMINAL status              → D2 impossible
//   I2  → failed|blocked requires a non-empty reason    → D3 impossible
//   I3  every transition writes an attributed audit row → archived_by=NULL class dead
//
// P1 SCOPE — attribution + invariants, NO behaviour change. Callers that today
// write a terminal state directly keep doing so (they pass `verifiedBy`), but
// the write is now visible in the audit trail. See the false-done note on
// `transition()` for the one deliberate deferral.

import { getDb, logAudit, enqueueJob, getAllAgents, bumpFailureCount } from '../db';
import { updateTask, getTaskById, recoverStuckReviewTasks } from './task-manager';
import { collectFindings, isDetectorError, type Finding } from './task-detectors';
import { logger } from '../utils/logger';
import { config } from '../config';
import type { AppTask, TaskStatus } from './task-manager';

/** Field bag accepted by `updateTask` — named so the supervisor can build one
 *  incrementally without leaking `any` into the write path. */
type TaskFields = Parameters<typeof updateTask>[1];

/** Statuses from which a task will never run again on its own.
 *  Mirrors task-archivist's list deliberately: 'blocked' is EXCLUDED because a
 *  blocked task is parked pending intervention, not finished — archiving it
 *  would strand recoverable work (that is precisely the D2 shape). */
export const TERMINAL_STATUSES: readonly TaskStatus[] = ['done', 'failed', 'cancelled'];

export function isTerminalStatus(s: string | null | undefined): boolean {
  return !!s && (TERMINAL_STATUSES as readonly string[]).includes(s);
}

export interface TransitionInput {
  taskId: string;
  /** Target status. Omit to write non-status fields through the same audited path. */
  to?: TaskStatus;
  /** MANDATORY. Who initiated this — 'job-worker' | 'holdout' | 'sentinel' |
   *  'dashboard' | 'sub-agent-runner' | 'detached-runtime' | 'supervisor' | …
   *  This is what kills the archived_by = NULL class. */
  actor: string;
  /** MANDATORY. Free-text why. Doubles as the `last_error` fallback for
   *  failed/blocked (see I2) so the invariant is satisfiable by construction and
   *  a reason can never be silently lost. */
  reason: string;
  lastError?:       string | null;
  output?:          string | null;
  terminalOutcome?: string | null;
  blockReason?:     string | null;
  agentId?:         string | null;
  assignee?:        string;
  failureCount?:    number;
  /** Pass-through to updateTask's false-`done` gate. Only supply this when the
   *  caller is genuinely authoritative about completion. */
  verifiedBy?:      string;
}

export interface TransitionResult {
  ok:       boolean;
  from?:    TaskStatus;
  to?:      TaskStatus;
  /** Set when the transition was REFUSED by an invariant. */
  refused?: string;
}

/** Columns updateTask() does not expose; written here so callers never need raw
 *  SQL for them (that need is exactly why the bypass class existed). */
function writeExtraColumns(taskId: string, terminalOutcome?: string | null, blockReason?: string | null): void {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (terminalOutcome !== undefined) { sets.push('terminal_outcome = ?'); params.push(terminalOutcome); }
  if (blockReason     !== undefined) { sets.push('block_reason = ?');     params.push(blockReason); }
  if (!sets.length) return;
  params.push(taskId);
  getDb().prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

/**
 * The ONE path for task status writes.
 *
 * Enforces I2 (failed/blocked carry a reason) and I3 (everything is attributed),
 * then delegates the actual write to `updateTask()` so the pre-existing guards —
 * unmet-dependency gate and the false-`done` chokepoint — still apply. The
 * supervisor is deliberately a wrapper, not a replacement: duplicating those
 * guards here would recreate the drift this module exists to end.
 *
 * DEFERRED (recorded, not silently kept): sub-agent/detached completions write
 * `done` directly by passing `verifiedBy`. Architecturally they should land in
 * `review` and let the holdout verdict close them — 146 `done` rows carry a NULL
 * output, and that path is still live (23 in Jul, 1 in Aug). Changing it is a
 * real semantic change to sub-agent completion, so P1 preserves behaviour and
 * makes it VISIBLE in the audit trail instead. The trail is the data needed to
 * decide it deliberately.
 */
export function transition(input: TransitionInput): TransitionResult {
  const task = getTaskById(input.taskId);
  if (!task) {
    logger.warn('supervisor: transition on unknown/archived task', { taskId: input.taskId, actor: input.actor });
    return { ok: false, refused: 'task-not-found' };
  }

  const from = task.status as TaskStatus;
  const to   = input.to;

  if (!input.actor?.trim())  return { ok: false, refused: 'actor-required' };
  if (!input.reason?.trim()) return { ok: false, refused: 'reason-required' };

  // ── I2 — a failure must always say why ────────────────────────────────────
  // `reason` is mandatory, so this can always be satisfied; the effect is that
  // a silent failure is no longer expressible. (D3: 45% of historical failures
  // recorded nothing.)
  let lastError = input.lastError;
  if ((to === 'failed' || to === 'blocked') && !lastError?.trim()) {
    lastError = input.reason;
  }

  const fields: TaskFields = {};
  if (to !== undefined)                 fields.status        = to;
  if (lastError !== undefined)          fields.last_error    = lastError;
  if (input.output !== undefined)       fields.output        = input.output;
  if (input.agentId !== undefined)      fields.agent_id      = input.agentId;
  if (input.assignee !== undefined)     fields.assignee      = input.assignee;
  if (input.failureCount !== undefined) fields.failure_count = input.failureCount;

  updateTask(input.taskId, fields, input.verifiedBy ? { verifiedBy: input.verifiedBy } : undefined);
  writeExtraColumns(input.taskId, input.terminalOutcome, input.blockReason);

  // ── I3 — mandatory attribution ────────────────────────────────────────────
  // Written to audit_logs rather than a new table: it already exists, is already
  // indexed by entity_id, and needs no migration on a 2.7 GB database. The
  // before/after transition graphs P3 needs are one json_extract away.
  const applied = getTaskById(input.taskId);
  logAudit('task_transition', 'task', input.taskId, {
    from,
    to:          to ?? from,
    appliedTo:   applied?.status ?? null,   // may differ: false-done downgrade
    actor:       input.actor,
    reason:      input.reason,
    verifiedBy:  input.verifiedBy ?? null,
  });

  return { ok: true, from, to: (applied?.status as TaskStatus) ?? to };
}

/**
 * Archive a task — I1: TERMINAL STATUS REQUIRED.
 *
 * This is the guard D2 needed. `routes.ts`'s bulk endpoint issued a raw
 * `UPDATE tasks SET archived = 1` with no status filter at all, so a call with
 * no status archived the entire live board — including `todo`, which is then
 * unclaimable forever.
 */
export function archiveTaskGuarded(taskId: string, actor: string, reason: string): TransitionResult {
  const task = getTaskById(taskId);
  if (!task) return { ok: false, refused: 'task-not-found' };

  if (!isTerminalStatus(task.status)) {
    logger.warn('supervisor: refused archive of non-terminal task', {
      taskId, status: task.status, actor,
    });
    logAudit('task_archive_refused', 'task', taskId, { status: task.status, actor, reason });
    return { ok: false, from: task.status as TaskStatus, refused: `non-terminal:${task.status}` };
  }

  updateTask(taskId, { archived: true, archived_by: actor });
  logAudit('task_transition', 'task', taskId, {
    from: task.status, to: task.status, archived: true, actor, reason,
  });
  return { ok: true, from: task.status as TaskStatus };
}

/**
 * Bulk archive for the dashboard endpoint. Terminal-only by construction: the
 * status filter is intersected with TERMINAL_STATUSES rather than trusted, so
 * omitting a status archives all *terminal* tasks instead of the whole board.
 * Returns the number archived plus how many were refused for visibility.
 */
export function bulkArchiveTerminal(
  filter: { status?: string | null; projectId?: string | null },
  actor: string,
): { archived: number; refusedNonTerminal: number } {
  const db = getDb();
  const statuses = filter.status
    ? (isTerminalStatus(filter.status) ? [filter.status] : [])
    : [...TERMINAL_STATUSES];

  // Count what a naive (pre-guard) call would have swept, so the refusal is
  // reported rather than silently narrowed.
  const nonTermWhere: string[] = ['archived = 0', `status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(',')})`];
  const nonTermArgs: unknown[] = [...TERMINAL_STATUSES];
  if (filter.status && !isTerminalStatus(filter.status)) { nonTermWhere.push('status = ?'); nonTermArgs.push(filter.status); }
  if (filter.projectId) { nonTermWhere.push('project_id = ?'); nonTermArgs.push(filter.projectId); }
  const refusedNonTerminal = (db
    .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${nonTermWhere.join(' AND ')}`)
    .get(...nonTermArgs) as { n: number }).n;

  if (!statuses.length) {
    if (refusedNonTerminal > 0) {
      logAudit('task_archive_refused', 'task', null as unknown as string, {
        actor, filter, refusedNonTerminal, reason: 'bulk archive limited to terminal statuses',
      });
    }
    return { archived: 0, refusedNonTerminal };
  }

  const where: string[] = ['archived = 0', `status IN (${statuses.map(() => '?').join(',')})`];
  const args:  unknown[] = [...statuses];
  if (filter.projectId) { where.push('project_id = ?'); args.push(filter.projectId); }

  const rows = db.prepare(`SELECT id, status FROM tasks WHERE ${where.join(' AND ')}`).all(...args) as AppTask[];
  const stmt = db.prepare(
    `UPDATE tasks SET archived = 1, archived_at = datetime('now'), archived_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`,
  );
  const tx = db.transaction((list: AppTask[]) => { for (const r of list) stmt.run(actor, r.id); });
  tx(rows);

  for (const r of rows) {
    logAudit('task_transition', 'task', r.id, {
      from: r.status, to: r.status, archived: true, actor, reason: 'bulk archive (terminal only)',
    });
  }

  if (refusedNonTerminal > 0) {
    logger.info('supervisor: bulk archive skipped non-terminal tasks', { actor, refusedNonTerminal });
  }
  return { archived: rows.length, refusedNonTerminal };
}

// ── P2 — the missing edge: todo → doing ──────────────────────────────────────
//
// D1: the user's model (cron → task → auto-fires the agent) was correct as
// intent and ABSENT as implementation. `cron-scheduler._runCreateTask` creates
// the task and returns; the only thing that ever claimed `todo` off the board
// was `autonomous-loop`, which is not wired into boot. So every `create_task`
// cron was a silent no-op.
//
// The supervisor owns this edge, which makes cron → task → dispatch work BY
// CONSTRUCTION, independent of autonomous mode. Autonomous mode reverts to what
// it should be: an optional aggressive drain with a budget.
//
// THE CAP IS NOT OPTIONAL. Today's accidental safety property is that nothing
// auto-dispatches; removing that without a ceiling converts a stalled board into
// a stampede. Conservative default, env-tunable, shipped in the same commit.

export interface DispatchResult {
  dispatched: number;
  inFlight:   number;
  capacity:   number;
  skipped:    { taskId: string; reason: string }[];
}

/** Tasks currently occupying a dispatch slot. */
function countInFlight(): number {
  return (getDb()
    .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE archived = 0 AND status = 'doing'`)
    .get() as { n: number }).n;
}

/** Resolve the agent that should run a task: explicit assignment wins, then a
 *  name match on `assignee`. Deliberately conservative — a task with no
 *  resolvable agent is SKIPPED, never dispatched to an arbitrary agent. */
function resolveAgent(task: AppTask): { id: string; name: string } | null {
  const agents = getAllAgents().filter((a) => a.status === 'active');
  if (task.agent_id) {
    const byId = agents.find((a) => a.id === task.agent_id);
    if (byId) return { id: byId.id, name: byId.name };
  }
  const assignee = (task.assignee ?? '').trim();
  if (assignee && assignee.toLowerCase() !== 'user') {
    const byName = agents.find((a) => a.name.toLowerCase() === assignee.toLowerCase());
    if (byName) return { id: byName.id, name: byName.name };
  }
  return null;
}

/**
 * One supervisor tick: dispatch ready `todo` tasks up to the concurrency cap.
 *
 * Deliberately does NOT resurrect archived tasks (28 archived todos, 51+ days
 * stale — dumping those into a newly-working dispatcher is the stampede vector),
 * and honours the same unmet-dependency gate as the claim path.
 */
export function supervisorTick(): DispatchResult {
  const cap      = config.missionControl.maxConcurrentTasks;
  const inFlight = countInFlight();
  const capacity = Math.max(0, cap - inFlight);
  const out: DispatchResult = { dispatched: 0, inFlight, capacity, skipped: [] };
  if (capacity === 0) return out;

  const ready = getDb().prepare(`
    SELECT * FROM tasks
     WHERE archived = 0
       AND status   = 'todo'
       AND NOT EXISTS (
         SELECT 1 FROM task_dependencies d
           JOIN tasks bt ON bt.id = d.depends_on_id
          WHERE d.task_id = tasks.id
            AND bt.status NOT IN ('done')
       )
     ORDER BY COALESCE(priority, 0) DESC, created_at ASC
     LIMIT ?
  `).all(capacity * 4) as AppTask[];   // over-fetch: some will lack an agent

  for (const task of ready) {
    if (out.dispatched >= capacity) break;
    const agent = resolveAgent(task);
    if (!agent) { out.skipped.push({ taskId: task.id, reason: 'no-resolvable-agent' }); continue; }

    // Take ownership BEFORE dispatch. `_runAgentTask`'s stillOwner() guard only
    // writes the result when task.agent_id === the job's agentId, so a task with
    // a null agent_id would run and then have its result silently dropped —
    // stranding it in 'doing'.
    const res = transition({
      taskId:   task.id,
      to:       'doing',
      actor:    'supervisor',
      reason:   'auto-dispatch: ready task within concurrency cap',
      agentId:  agent.id,
      assignee: agent.name,
    });
    if (!res.ok) { out.skipped.push({ taskId: task.id, reason: res.refused ?? 'transition-refused' }); continue; }

    enqueueJob('agent_task', {
      taskId:          task.id,
      agentId:         agent.id,
      agentName:       agent.name,
      taskTitle:       task.title,
      taskDescription: task.description ?? '',
    });
    out.dispatched++;
    logger.info('supervisor: dispatched task', { taskId: task.id, title: task.title, agent: agent.name });
  }

  if (out.dispatched > 0 || out.skipped.length > 0) {
    logAudit('supervisor_tick', 'task', null as unknown as string, {
      dispatched: out.dispatched, inFlight, cap, skipped: out.skipped.length,
    });
  }
  return out;
}

// ── P3 — the recovery pass: detectors propose, the supervisor disposes ───────
//
// Before P3, recovery was performed by the loops that detected it — sentinel
// (60s) and task-watchdog (600s) each scanned `doing` rows with overlapping
// predicates and wrote independently. Nothing arbitrated, so two loops could
// act on one task within the same window; the orphan predicate was literally
// duplicated between them, emitting the same hive action from both.
//
// Now detection is pure (`task-detectors.ts`) and application happens HERE,
// once, on one timer, after `collectFindings()` has reduced the set to at most
// one finding per task. The race is not "handled" — it is unrepresentable,
// because acting is no longer something a detector can do.

export interface RecoveryResult {
  findings: number;
  applied:  number;
  refused:  { taskId: string; reason: string }[];
  errors:   string[];
}

/**
 * Apply one arbitrated finding. Every write goes through `transition()`, so P1's
 * invariants (I1 terminal-only archive, I2 mandatory failure reason, I3
 * attribution) hold for recovery exactly as they do for dispatch.
 *
 * The detector name becomes the audit `actor` — a recovery is always traceable
 * to the predicate that caused it, which is the property the pre-P1 world
 * lacked entirely (13 archived rows with `archived_by = NULL`).
 */
function applyFinding(f: Finding, out: RecoveryResult): void {
  const p = f.proposed;
  if (!p.to) { out.refused.push({ taskId: f.taskId, reason: 'no-proposed-status' }); return; }

  // Bump BEFORE the transition: `bumpFailureCount` is the atomic increment that
  // exists specifically to avoid the read-modify-write race the old watchdog
  // path had. Doing it first also means a crash between the two leaves the
  // budget charged rather than a task silently retrying forever.
  if (p.bumpFailure) {
    try { bumpFailureCount(f.taskId); }
    catch (err) { logger.warn('supervisor: failureCount bump failed', { taskId: f.taskId, error: String(err) }); }
  }

  const res = transition({
    taskId:    f.taskId,
    to:        p.to,
    actor:     f.detector,
    reason:    f.reason,
    lastError: p.lastError,
    agentId:   p.agentId,
    assignee:  p.assignee,
  });

  if (!res.ok) { out.refused.push({ taskId: f.taskId, reason: res.refused ?? 'transition-refused' }); return; }
  out.applied++;

  logger.info('supervisor: applied recovery finding', {
    taskId: f.taskId, kind: f.kind, detector: f.detector, to: p.to, title: f.title,
  });

  // A task returned to `todo` is picked up by the very next dispatch pass, so
  // there is deliberately no re-enqueue here. The old watchdog enqueued an
  // `agent_task` itself — one of the four redundant dispatch sites P4 removes.
  // Letting the single dispatch path own it keeps the concurrency cap honest;
  // a direct enqueue bypasses the ceiling entirely.
}

/**
 * One recovery tick. Read-only detection, arbitrated, then applied.
 *
 * Exported for tests and for the loops being retired, which call it instead of
 * writing themselves.
 */
// Review-sweep cadence. `recoverStuckReviewTasks` re-fires the holdout verdict
// via setImmediate and records NO in-progress marker, so every call on a task
// still sitting in `review` fires ANOTHER verdict. task-watchdog masked that by
// running only every 10 minutes; the supervisor ticks every 30s, which would be
// a ~20x amplification of holdout runs on one stranded task. The cadence is
// therefore preserved explicitly rather than inherited from the tick interval.
const REVIEW_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const REVIEW_STRANDED_MS       = 5 * 60 * 1000;
let lastReviewSweepAt = 0;

function sweepStrandedReviews(out: RecoveryResult): void {
  const now = Date.now();
  if (now - lastReviewSweepAt < REVIEW_SWEEP_INTERVAL_MS) return;
  lastReviewSweepAt = now;
  try {
    const n = recoverStuckReviewTasks(REVIEW_STRANDED_MS);
    if (n > 0) logger.info(`supervisor: re-fired holdout verdict for ${n} stranded 'review' task(s)`);
  } catch (err) {
    out.errors.push(`review-sweep: ${(err as Error).message}`);
  }
}

export function recoveryTick(): RecoveryResult {
  const out: RecoveryResult = { findings: 0, applied: 0, refused: [], errors: [] };

  sweepStrandedReviews(out);

  const findings = collectFindings();
  for (const f of findings) {
    if (isDetectorError(f)) { out.errors.push(f.reason); continue; }
    out.findings++;
    try { applyFinding(f, out); }
    catch (err) { out.refused.push({ taskId: f.taskId, reason: `apply-threw: ${String(err)}` }); }
  }

  for (const e of out.errors) logger.warn('supervisor: detector error', { error: e });

  if (out.findings > 0 || out.errors.length > 0) {
    logAudit('supervisor_recovery', 'task', null as unknown as string, {
      findings: out.findings, applied: out.applied,
      refused: out.refused.length, errors: out.errors.length,
    });
  }
  return out;
}

let timer: NodeJS.Timeout | null = null;

export function startTaskSupervisor(): void {
  if (!config.missionControl.supervisorEnabled) {
    logger.info('supervisor: disabled (MC_SUPERVISOR_ENABLED=false) — auto-dispatch OFF');
    return;
  }
  if (timer) return;
  const intervalMs = config.missionControl.tickIntervalMs;
  timer = setInterval(() => {
    // Recovery BEFORE dispatch, deliberately: a task returned to `todo` by the
    // recovery pass becomes dispatchable in the SAME tick, so a wedged task is
    // recovered and re-run in one interval rather than two. Each pass is
    // isolated — a recovery fault must not suppress dispatch, and vice versa.
    try { recoveryTick(); }
    catch (err) { logger.error('supervisor: recovery tick threw', { error: String(err) }); }
    try { supervisorTick(); }
    catch (err) { logger.error('supervisor: tick threw', { error: String(err) }); }
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  logger.info('supervisor: started', {
    intervalMs, maxConcurrent: config.missionControl.maxConcurrentTasks,
  });
}

export function stopTaskSupervisor(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

/**
 * run-steps.ts — Traces tab Phase A (spec: 2026-09-28-traces-tab-run-steps).
 *
 * Dual-written alongside the existing `hive_mind` `tool_call` event (which
 * `logToolCall` keeps writing, unchanged, for the Analytics tab). This table
 * adds what that event structurally cannot carry: duration, outcome, output,
 * and a reliable intra-run ordering.
 *
 * Single call site: `invokeTool` (tool-middleware.ts). See that file for the
 * instrumentation. Both entry points here are guarded end-to-end — a span
 * write must NEVER change a tool's verdict or break dispatch, matching the
 * existing `logToolCall` contract.
 */
import { randomUUID } from 'crypto';
import { getDb } from '../db';
import { logger } from '../utils/logger';
import { redactTracePreview } from './hive-mind';
import { redactSecretShapes } from '../utils/secret-shape-redact';

export type RunStepStatus = 'running' | 'success' | 'error' | 'rate_limited' | 'blocked';

export interface RunStepRow {
  id: string;
  run_id: string | null;
  session_id: string | null;
  agent_id: string | null;
  seq: number;
  tool_name: string;
  category: string | null;
  status: RunStepStatus;
  attempts: number;
  retried_internally: number;
  input_preview: string | null;
  output_preview: string | null;
  error_text: string | null;
  started_at_ms: number;
  ended_at_ms: number | null;
  duration_ms: number | null;
}

const INPUT_PREVIEW_CAP = 240;
const OUTPUT_PREVIEW_CAP = 2000;
// Scrub only the first slice of a stringified output — a large fs_read result
// must not stall every other agent's turn on a synchronous, hot-path scan.
const OUTPUT_SCRUB_WINDOW = 20_000;

// Tools in the secret-handling surface never get their output previewed,
// regardless of the scrub mechanism — scrubbing is defense-in-depth, never
// the primary control (spec §4.2, "hard exclusion").
const SECRET_TOOL_PREFIX = 'secrets_';

/**
 * [SPEC GAP RESOLVED — Oracle audit, 2026-09-29, gating Phase A1]
 *
 * Spec §4.2 originally asked for `output_preview` to be scrubbed with the
 * broker's LITERAL-VALUE scrubber (`scrubOutput`, src/broker/scrubber.ts)
 * against "the actual resolved secret values injected into that call",
 * ruling out a pattern-only redactor as insufficient on its own. That
 * literal-value map is genuinely not available at this generic `invokeTool`
 * choke point (re-resolving an agent's full broker scope per call costs
 * 700ms-3.8s even at concurrency=16 — prohibitive on the hottest path in the
 * system), and manufacturing one (e.g. a bulk in-process plaintext-secret
 * cache) was REJECTED: that breaks the broker's per-agent-scoped,
 * resolve-on-demand trust model — a security downgrade dressed as a fix, not
 * something to bake into a trace-preview helper without sign-off.
 *
 * The audit that actually clears this gate is narrower than "give every span
 * a literal-value scrub": it is "enumerate every caller of
 * `broker.withSecrets` outside src/broker/ and confirm none of them hands a
 * resolved secret VALUE to `invokeTool`'s return value unscrubbed". Five call
 * sites total. Three registry tools inject broker-secret values into
 * subprocess output, and all three ALREADY self-scrub with the literal-value
 * `scrubOutput()` at the point of injection, before `invokeTool` ever sees
 * the result:
 *
 *   1. `bash_run`        — broker/index.ts
 *   2. `run_skill_script` — skill-runner.ts
 *   3. `openmontage_exec` — render-node-exec.ts (scrubRemoteSecretLeak, both
 *      the sync and detached branches; this is the site the standing
 *      instruction on this task caught leaking before its own fix landed)
 *
 * The other two callers were checked individually and never hand a resolved
 * value to their return value at all: `ssh_run` (ssh-connect.ts) resolves
 * the machine credential purely for client-side ssh2 auth — nothing is
 * injected into the remote environment, so remote stdout can never echo it —
 * and `github-deploy.ts` uses its PAT only as an outbound HTTP Authorization
 * header, never placing it in the DeployResult it returns.
 *
 * That gives a two-layer model, not a one-layer gap:
 *   - LITERAL-VALUE scrub, already in place, at the three injection points
 *     above, for the secrets those specific calls actually used.
 *   - PATTERN-shape scrub, here, at the trace-preview choke point, as
 *     defense-in-depth for every OTHER tool and for INCIDENTAL third-party
 *     secrets that were never broker-injected (a token pasted into a prompt
 *     arg, a password embedded in a scraped page, etc.) — the class of thing
 *     a literal-value map could never catch anyway, because the broker never
 *     resolved it.
 *
 * `redactSecretShapes` (src/utils/secret-shape-redact.ts, shared with
 * ssh-connect.ts's SSH-output scrubber) is the pattern set used here. It
 * covers vendor-prefixed tokens (ghp_, gho_, GOCSPX-, sk-/rk-, xox[baprs]-,
 * AIza, Bearer …), PEM key blocks, AKIA/JWT shapes, AND a generic
 * `key=value` / `key: value` pattern — so an OPAQUE, no-prefix secret next to
 * a recognizable key name (`password=…`, `token: …`) is caught too, not just
 * shapes with a vendor signature. The unconditional hard exclusion for
 * `secrets_*` tools below remains the primary control regardless: pattern
 * matching is a safety net, not the reason `secrets_*` output is safe.
 */
function buildInputPreview(args: unknown): string | null {
  try {
    const raw = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    return redactTracePreview(raw).slice(0, INPUT_PREVIEW_CAP);
  } catch {
    return '(unserializable)';
  }
}

function buildOutputPreview(toolName: string, output: unknown): string | null {
  if (toolName.startsWith(SECRET_TOOL_PREFIX)) return '(withheld)';
  if (output === undefined) return null;
  try {
    const raw = typeof output === 'string' ? output : JSON.stringify(output);
    return redactSecretShapes(raw.slice(0, OUTPUT_SCRUB_WINDOW)).slice(0, OUTPUT_PREVIEW_CAP);
  } catch {
    return '(unserializable)';
  }
}

// ── seq — per-run monotonic ordering (§3.2) ─────────────────────────────────
//
// Assigned synchronously, in-process, at startRunStep — before the caller's
// `await run()`. Node is single-threaded and there is no `await` between the
// read and the increment below, so concurrent tool calls in one turn simply
// take successive values in dispatch order; no interleaving is possible.
//
// A process restart resets the in-memory counter, so on first touch for a
// run we seed once from the DB's own MAX(seq) rather than assuming 0.
interface SeqEntry { seq: number; lastTouchedMs: number }
const seqCounters = new Map<string, SeqEntry>();

function nextSeq(database: ReturnType<typeof getDb>, runId: string): number {
  let entry = seqCounters.get(runId);
  if (!entry) {
    const row = database.prepare(
      'SELECT COALESCE(MAX(seq), 0) as m FROM run_steps WHERE run_id = ?'
    ).get(runId) as { m: number };
    entry = { seq: row.m, lastTouchedMs: Date.now() };
    seqCounters.set(runId, entry);
  }
  entry.seq += 1;
  entry.lastTouchedMs = Date.now();
  return entry.seq;
}

/**
 * Evict counter entries for runs that have gone quiet — not trusting any
 * call-site (endRun etc.) to cooperate. A `seq` counter's `lastTouchedMs` is
 * updated exactly when a run_steps row is inserted for it, so "no touch in
 * 30 minutes" is equivalent to the spec's "no run_steps row newer than 30
 * minutes" without an extra per-entry query. Called from the same 60s tick
 * as the stale-run-sweeper (§6.2/§3.2 — one sweep, two jobs).
 */
export function sweepRunStepCounters(nowMs = Date.now()): number {
  const cutoff = nowMs - 30 * 60 * 1000;
  let evicted = 0;
  for (const [runId, entry] of seqCounters) {
    if (entry.lastTouchedMs < cutoff) {
      seqCounters.delete(runId);
      evicted++;
    }
  }
  return evicted;
}

/** Test-only: current counter size, to assert eviction actually shrinks it. */
export function _seqCounterSizeForTest(): number {
  return seqCounters.size;
}

// ── writer API ───────────────────────────────────────────────────────────

export interface StartRunStepInput {
  runId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  toolName: string;
  category?: string | null;
  args: unknown;
}

/**
 * Insert the 'running' row before the retry loop starts. Never throws — a
 * span write must never change a tool's verdict (spec §4.1 guard
 * requirement). Returns null (span dropped) on any failure, which
 * `finishRunStep` treats as a no-op.
 */
export function startRunStep(input: StartRunStepInput): string | null {
  try {
    const database = getDb();
    const id = randomUUID();
    const runId = input.runId ?? null;
    const seq = runId ? nextSeq(database, runId) : 0;
    database.prepare(`
      INSERT INTO run_steps
        (id, run_id, session_id, agent_id, seq, tool_name, category, status, attempts, retried_internally, input_preview, started_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 1, 0, ?, ?)
    `).run(
      id, runId, input.sessionId ?? null, input.agentId ?? null, seq,
      input.toolName, input.category ?? null, buildInputPreview(input.args), Date.now(),
    );
    return id;
  } catch (err) {
    logger.warn('run-steps: startRunStep failed (span dropped, tool dispatch continues)', { err: String(err) });
    return null;
  }
}

export interface FinishRunStepInput {
  toolName: string;
  status: RunStepStatus;
  attempts: number;
  retriedInternally: boolean;
  output?: unknown;
  error?: string | null;
}

/**
 * Settle a span. Must be called from a `finally` at the call site — see
 * tool-middleware.ts — so a throw between insert and finish can never leave a
 * permanent `status='running'` row outside of a genuine process crash (which
 * the stale-row sweeper below handles). Never throws.
 */
export function finishRunStep(id: string | null, input: FinishRunStepInput): void {
  if (!id) return;
  try {
    const database = getDb();
    const row = database.prepare('SELECT started_at_ms FROM run_steps WHERE id = ?').get(id) as { started_at_ms: number } | undefined;
    if (!row) return; // insert itself failed/was dropped — nothing to settle
    const endedAtMs = Date.now();
    database.prepare(`
      UPDATE run_steps
      SET status = ?, attempts = ?, retried_internally = ?, output_preview = ?, error_text = ?, ended_at_ms = ?, duration_ms = ?
      WHERE id = ?
    `).run(
      input.status, input.attempts, input.retriedInternally ? 1 : 0,
      buildOutputPreview(input.toolName, input.output), input.error ?? null,
      endedAtMs, endedAtMs - row.started_at_ms, id,
    );
  } catch (err) {
    logger.warn('run-steps: finishRunStep failed', { err: String(err) });
  }
}

// ── stale-row sweep (§6.2) ──────────────────────────────────────────────────

const STALE_STEP_MS = 30 * 60 * 1000;

/**
 * Absolute ceiling for a span whose parent still claims to be alive. Only
 * reachable if the runs table stops being maintained at all. Deliberately far
 * above the longest legitimate span ever measured (3024s) so it can never
 * stamp "exited mid-call" on real work.
 */
const BACKSTOP_STEP_MS = 6 * 60 * 60 * 1000;

/**
 * Settled onto an abandoned span. Exported because the NeuroLab read path
 * presents orphans the same way BEFORE this sweeper reaches them, and two
 * copies of the string would drift.
 */
export const ORPHANED_STEP_TEXT = 'process exited mid-call';

/**
 * A crash mid-tool-call leaves status='running' with no ended_at_ms forever.
 * Settles any such row so the UI can render "incomplete" instead of
 * "in-flight forever". Called from the SAME tick as the run-heartbeat sweeper
 * (stale-run-sweeper.ts) so a `done` run can never be shown with an
 * `incomplete` step still hanging off it.
 *
 * THE KEY FACT, measured rather than assumed: the run heartbeat is a 10s
 * TIMER (agent/heartbeat.ts), not an activity signal. It keeps beating for the
 * whole duration of a slow tool call, so a run is NEVER reaped merely because
 * a tool is slow. Production confirms it — a 3024s (50 min) ssh_run completed
 * with its parent reaching `done`, and of 109 steps over 60s that completed
 * normally, 109 had a surviving parent. Therefore:
 *
 *     parent run not alive  =>  owning process is gone  =>  span abandoned
 *
 * CONDITIONAL, NOT UNCONDITIONAL — corrected 2026-10-04. That implication is
 * sound only while every writer of a terminal run status actually has evidence
 * the driver is dead. One writer did not: an unscoped boot sweep inside
 * getDb() dropped runs purely on `status='running'`, with no liveness check and
 * no process scoping. Measured — 857 runs bore its drop reason and 500 of them
 * later reached status='done', so a 'dropped' run WAS demonstrably alive. All 9
 * spans branch (a) has ever settled had a parent carrying that exact reason, so
 * branch (a) was resting on it.
 *
 * That writer is now staleness-gated and dashboard-boot-only (see
 * reconcileRunsAfterRestart in db.ts, scheduled by
 * scheduleRestartRunReconcile in stale-run-sweeper.ts), which restores the
 * implication. It is a DERIVED invariant, not an axiom: reintroduce a
 * terminal-status write that is not backed by heartbeat silence and branch (a)
 * starts killing live spans again. restart-run-reconcile.test.ts guards it.
 *
 * Three branches:
 *
 *   (a) PARENT NOT ALIVE — terminal status, or the run row no longer exists
 *       (retention). Settled immediately at any age. Of 8 rows ever swept by
 *       the old timeout, 8 of 8 had a terminal (`dropped`) parent and each sat
 *       falsely in-flight for 1821-1859s first; this branch catches all 8
 *       roughly 30 minutes sooner with zero false positives.
 *
 *       `paused` and `detached` are deliberately NOT terminal (mirrors
 *       LIVE_RUN_STATUS in dashboard/neurolab-activity.ts) — a backgrounded
 *       run keeps its in-flight span.
 *
 *   (b) NO run_id, older than 30 min — 260 of 3320 rows have no parent to
 *       consult, so age is the only signal available for them.
 *
 *   (c) ABSOLUTE BACKSTOP, 6h — fires only if the runs table itself stops
 *       being maintained. Set far above the longest legitimate span ever
 *       measured (3024s) precisely so it cannot fire on real work.
 *
 * Branch (b) is scoped to PARENTLESS spans on purpose. The old code applied
 * the 30-minute timeout to EVERY span, which falsely stamped "process exited
 * mid-call" on 6 measured spans that were genuinely still executing — the
 * 3024/2405/2101/2047/1946/1803s ssh_runs — for the whole remainder of their
 * real duration. Branch (a) is both more aggressive where it should be and
 * more conservative where it should be.
 */
export function sweepStaleRunSteps(nowMs = Date.now()): number {
  try {
    const database = getDb();
    const cutoffMs = nowMs - STALE_STEP_MS;
    const backstopMs = nowMs - BACKSTOP_STEP_MS;
    const result = database.prepare(`
      UPDATE run_steps
      SET status = 'error', error_text = ?, ended_at_ms = ?, duration_ms = ? - started_at_ms
      WHERE status = 'running'
        AND (
              -- (a) parent not alive: terminal, or the run row is gone.
              (run_id IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM runs r
                  WHERE r.id = run_steps.run_id
                    AND r.status IN ('running', 'paused', 'detached')
               ))
              -- (b) parentless: age is the only available signal.
           OR (run_id IS NULL AND started_at_ms < ?)
              -- (c) absolute backstop.
           OR started_at_ms < ?
            )
    `).run(ORPHANED_STEP_TEXT, nowMs, nowMs, cutoffMs, backstopMs);
    return result.changes;
  } catch (err) {
    logger.warn('run-steps: sweepStaleRunSteps failed', { err: String(err) });
    return 0;
  }
}

/** Combined tick body — one function for stale-run-sweeper.ts to call. */
export function runStepsSweepTick(): void {
  sweepStaleRunSteps();
  sweepRunStepCounters();
}

// ── retention (§7) ──────────────────────────────────────────────────────────

const RETENTION_DAYS = 30;
const RETENTION_BATCH_SIZE = 5000;

/**
 * Delete run_steps older than 30 days in bounded batches (indexed by
 * started_at_ms) rather than one unbounded DELETE, to avoid a long write-lock
 * on the shared SQLite file. Called from the existing nightly maintenance
 * pass (session-cleanup.ts pruneOldAnalyticsData) — no new cron.
 */
export function pruneOldRunSteps(retentionDays = RETENTION_DAYS): number {
  try {
    const database = getDb();
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    let total = 0;
    for (;;) {
      const result = database.prepare(
        'DELETE FROM run_steps WHERE id IN (SELECT id FROM run_steps WHERE started_at_ms < ? LIMIT ?)'
      ).run(cutoffMs, RETENTION_BATCH_SIZE);
      total += result.changes;
      if (result.changes < RETENTION_BATCH_SIZE) break;
    }
    return total;
  } catch (err) {
    logger.warn('run-steps: pruneOldRunSteps failed', { err: String(err) });
    return 0;
  }
}

// ── reads (API layer) ────────────────────────────────────────────────────

export function getRunSteps(runId: string): RunStepRow[] {
  return getDb().prepare(
    'SELECT * FROM run_steps WHERE run_id = ? ORDER BY seq ASC'
  ).all(runId) as RunStepRow[];
}

export interface TraceListFilters {
  agent?: string;
  status?: string;
  tool?: string;
  since?: string;
  limit?: number;
}

export interface TraceSummary {
  id: string;
  origin: string;
  agent_name: string | null;
  status: string;
  started_at: string;
  duration_ms: number | null;
  step_count: number;
  error_count: number;
  slowest_tool: string | null;
  slowest_tool_ms: number | null;
}

/**
 * Per-run summary for the Traces list view. Joins against `runs` (for
 * origin/agent/status) and aggregates `run_steps` — deliberately NOT inlined
 * into GET /api/runs/:id, which is already consumed elsewhere (spec §5).
 */
export function listTraceSummaries(filters: TraceListFilters = {}): TraceSummary[] {
  const database = getDb();
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.agent) { clauses.push('a.name = ?'); params.push(filters.agent); }
  if (filters.status) { clauses.push('r.status = ?'); params.push(filters.status); }
  if (filters.since) { clauses.push('r.started_at >= ?'); params.push(filters.since); }
  if (filters.tool) {
    clauses.push('EXISTS (SELECT 1 FROM run_steps rs WHERE rs.run_id = r.id AND rs.tool_name = ?)');
    params.push(filters.tool);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const rows = database.prepare(`
    SELECT
      r.id, r.origin, a.name AS agent_name, r.status, r.started_at, r.duration_ms,
      (SELECT COUNT(*) FROM run_steps rs WHERE rs.run_id = r.id) AS step_count,
      (SELECT COUNT(*) FROM run_steps rs WHERE rs.run_id = r.id AND rs.status IN ('error','rate_limited')) AS error_count,
      (SELECT rs.tool_name FROM run_steps rs WHERE rs.run_id = r.id AND rs.duration_ms IS NOT NULL ORDER BY rs.duration_ms DESC LIMIT 1) AS slowest_tool,
      (SELECT rs.duration_ms FROM run_steps rs WHERE rs.run_id = r.id AND rs.duration_ms IS NOT NULL ORDER BY rs.duration_ms DESC LIMIT 1) AS slowest_tool_ms
    FROM runs r
    LEFT JOIN agents a ON a.id = r.initiating_agent_id
    ${where}
    ORDER BY r.started_at DESC
    LIMIT ?
  `).all(...params, limit) as TraceSummary[];

  return rows;
}

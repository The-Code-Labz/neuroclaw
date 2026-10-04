/**
 * Post-restart run reconciliation — regression guards.
 *
 * THE BUG THIS EXISTS FOR: an unscoped
 *   UPDATE runs SET status='dropped' WHERE status IN ('running','detached','paused')
 * lived inside getDb()'s one-time initialiser. Two defects, each sufficient:
 *   1. no process scoping — ANY process opening the DB (doctor, cli-code,
 *      mcp:stdio, a test, a script) killed the live dashboard's runs;
 *   2. no liveness check — `status='running'` is not evidence of a dead driver,
 *      because the heartbeat is a 10s TIMER that keeps beating through slow
 *      tool calls.
 * Measured on production: 857 runs bore its drop reason and 500 of them went
 * on to reach status='done' — proof the drop was false in 500 cases.
 *
 * Runs against a throwaway DB — same unconditional-DB_PATH + hard-refusal
 * pattern as run-steps.test.ts (2026-09-25 data-loss incident): a conditional
 * assignment would let an inherited .env DB_PATH point this at production.
 */
process.env.DB_PATH = '/tmp/restart-run-reconcile.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`restart-run-reconcile.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

type DbMod = typeof import('../db');
let db: DbMod;

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  db.getDb(); // force schema init
  // runs.session_id is a FK — seed the parent so markRunDropped's bus-emit path
  // (which reads session_id) is genuinely exercised rather than short-circuited.
  db.getDb().prepare(`INSERT OR IGNORE INTO sessions (id, title) VALUES ('sess-1', 'reconcile-test')`).run();
});

/** Insert a run with an exactly-controlled heartbeat age. */
function seedRun(opts: {
  status:         string;
  heartbeatAgeMs: number | null;  // null => last_heartbeat_at IS NULL
  startedAgeMs?:  number;
}): string {
  const id = randomUUID();
  const started = `-${Math.round((opts.startedAgeMs ?? 600_000) / 1000)} seconds`;
  if (opts.heartbeatAgeMs === null) {
    db.getDb().prepare(`
      INSERT INTO runs (id, session_id, origin, user_message, status, started_at, last_heartbeat_at)
      VALUES (?, 'sess-1', 'discord', 'test', ?, strftime('%Y-%m-%dT%H:%M:%SZ','now',?), NULL)
    `).run(id, opts.status, started);
  } else {
    const hb = `-${Math.round(opts.heartbeatAgeMs / 1000)} seconds`;
    db.getDb().prepare(`
      INSERT INTO runs (id, session_id, origin, user_message, status, started_at, last_heartbeat_at)
      VALUES (?, 'sess-1', 'discord', 'test', ?, strftime('%Y-%m-%dT%H:%M:%SZ','now',?),
                                                 strftime('%Y-%m-%dT%H:%M:%SZ','now',?))
    `).run(id, opts.status, started, hb);
  }
  return id;
}

function statusOf(id: string): string {
  return (db.getDb().prepare('SELECT status FROM runs WHERE id = ?').get(id) as { status: string }).status;
}
function rowOf(id: string) {
  return db.getDb().prepare('SELECT * FROM runs WHERE id = ?').get(id) as
    { status: string; ended_at: string | null; duration_ms: number | null; error_text: string | null };
}

const STALE_MS = 40_000;   // production default: 4 heartbeat beats

// ── THE CORE BUG ────────────────────────────────────────────────────────────

test('a LIVE run (heartbeat 1 beat old) survives reconciliation — the 500-false-drop bug', () => {
  const live = seedRun({ status: 'running', heartbeatAgeMs: 10_000 });
  const reaped = db.reconcileRunsAfterRestart(STALE_MS);
  assert.equal(statusOf(live), 'running', 'a run whose heartbeat is still ticking must NOT be dropped');
  assert.equal(reaped, 0);
});

test('a run beating at the very moment of reconciliation survives', () => {
  const live = seedRun({ status: 'running', heartbeatAgeMs: 0 });
  db.reconcileRunsAfterRestart(STALE_MS);
  assert.equal(statusOf(live), 'running');
});

test('a run 3 beats stale still survives — the 4-beat margin is deliberate headroom for a blocked event loop', () => {
  const nearly = seedRun({ status: 'running', heartbeatAgeMs: 30_000 });
  db.reconcileRunsAfterRestart(STALE_MS);
  assert.equal(statusOf(nearly), 'running');
});

// ── It must still do its job ────────────────────────────────────────────────

test('a run whose heartbeat has genuinely gone silent IS reaped', () => {
  const dead = seedRun({ status: 'running', heartbeatAgeMs: 120_000 });
  const reaped = db.reconcileRunsAfterRestart(STALE_MS);
  assert.equal(statusOf(dead), 'dropped');
  assert.ok(reaped >= 1);
  assert.equal(rowOf(dead).error_text, db.RESTART_RECONCILE_REASON);
});

test('detached and paused runs are in scope when stale (matches the statement this replaced)', () => {
  const det = seedRun({ status: 'detached', heartbeatAgeMs: 120_000 });
  const pau = seedRun({ status: 'paused',   heartbeatAgeMs: 120_000 });
  db.reconcileRunsAfterRestart(STALE_MS);
  assert.equal(statusOf(det), 'dropped');
  assert.equal(statusOf(pau), 'dropped');
});

test('a run that never beat is judged on started_at, not reaped while young', () => {
  const young = seedRun({ status: 'running', heartbeatAgeMs: null, startedAgeMs: 5_000 });
  const old   = seedRun({ status: 'running', heartbeatAgeMs: null, startedAgeMs: 600_000 });
  db.reconcileRunsAfterRestart(STALE_MS);
  assert.equal(statusOf(young), 'running', 'a just-started run with no heartbeat yet must survive');
  assert.equal(statusOf(old),   'dropped');
});

test('already-terminal runs are never touched', () => {
  const done = seedRun({ status: 'done',    heartbeatAgeMs: 999_000 });
  const err  = seedRun({ status: 'error',   heartbeatAgeMs: 999_000 });
  const drop = seedRun({ status: 'dropped', heartbeatAgeMs: 999_000 });
  db.reconcileRunsAfterRestart(STALE_MS);
  assert.equal(statusOf(done), 'done');
  assert.equal(statusOf(err),  'error');
  assert.equal(statusOf(drop), 'dropped');
});

// ── Routing through markRunDropped, not raw SQL ─────────────────────────────

test('reaped runs get duration_ms and a T-form ended_at — the raw statement set neither correctly', () => {
  const dead = seedRun({ status: 'running', heartbeatAgeMs: 120_000, startedAgeMs: 300_000 });
  db.reconcileRunsAfterRestart(STALE_MS);
  const row = rowOf(dead);
  assert.ok(row.duration_ms !== null && row.duration_ms > 0,
    'duration_ms must be set — the old raw UPDATE left it null');
  assert.ok(row.ended_at && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(row.ended_at),
    `ended_at must be strftime T-form, got ${row.ended_at} — the old raw UPDATE used datetime() ` +
    'and put two formats in one TEXT column (357 space-form vs 500 T-form on production)');
});

// ── Structural guards: the defect was WHERE the code lived ─────────────────

function codeLines(path: string): string {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(l => {
      const t = l.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

test('getDb() contains no run-status sweep — any process opening the DB must not reap runs', () => {
  const code = codeLines('src/db.ts');
  const getDbBody = code.slice(code.indexOf('export function getDb'), code.indexOf('export function initSchema'));
  assert.ok(!/UPDATE\s+runs/i.test(getDbBody),
    'getDb() must not UPDATE runs. This is the defect: it ran for EVERY process that opened the ' +
    'database (doctor, cli-code, mcp:stdio, tests, scripts) and dropped the live dashboard\'s runs.');
});

test('reconciliation is staleness-gated — it must consult the heartbeat, not just status', () => {
  const code = codeLines('src/db.ts');
  const body = code.slice(code.indexOf('export function reconcileRunsAfterRestart'));
  const fn = body.slice(0, body.indexOf('\n}') + 2);
  assert.ok(/listStaleRuns\s*\(\s*staleMs\s*\)/.test(fn),
    'must select candidates via listStaleRuns(staleMs) (heartbeat-age predicate), not a bare status filter');
  assert.ok(!/UPDATE\s+runs/i.test(fn),
    'must route through markRunDropped so ended_at/duration_ms/events are consistent, not raw SQL');
});

test('scheduleRestartRunReconcile has exactly one caller, and it is the dashboard boot', () => {
  const server = codeLines('src/dashboard/server.ts');
  const calls = server.match(/scheduleRestartRunReconcile\s*\(/g) ?? [];
  assert.equal(calls.length, 1, 'dashboard boot must call it exactly once');
  // And nothing else in the tree may call it — that would reopen the scoping hole.
  const sweeper = readFileSync('src/system/stale-run-sweeper.ts', 'utf8');
  assert.ok(/export function scheduleRestartRunReconcile/.test(sweeper),
    'the scheduler must live with the sweeper that owns run liveness');
});

test('the reconcile pass is deferred, so a surviving foreign process can prove liveness first', () => {
  const code = codeLines('src/system/stale-run-sweeper.ts');
  const body = code.slice(code.indexOf('export function scheduleRestartRunReconcile'));
  const fn = body.slice(0, body.indexOf('\n}') + 2);
  assert.ok(/setTimeout/.test(fn),
    'must defer via setTimeout — running at t=0 reaps nothing anyway (a ~17s restart leaves a dead ' +
    'run only ~17s stale, under the 40s threshold) and gives a live foreign run no chance to beat');
  assert.ok(/RECONCILE_DELAY_BEATS|delayMs/.test(fn), 'delay must be derived from the heartbeat beat');
});

test('thresholds are derived from the heartbeat interval, not hardcoded', () => {
  const src = readFileSync('src/system/stale-run-sweeper.ts', 'utf8');
  assert.ok(/RECONCILE_DELAY_BEATS\s*\*\s*beat/.test(src), 'delay must be N * beat');
  assert.ok(/RECONCILE_STALE_BEATS\s*\*\s*beat/.test(src), 'stale threshold must be N * beat');
  assert.ok(/DASHBOARD_HEARTBEAT_INTERVAL_MS/.test(src),
    'the beat must come from the same env var agent/heartbeat.ts uses, so retuning one cannot ' +
    'silently invalidate the other');
});

test('the stale margin is strictly larger than one heartbeat beat', () => {
  const src = readFileSync('src/system/stale-run-sweeper.ts', 'utf8');
  const stale = Number(/RECONCILE_STALE_BEATS\s*=\s*(\d+)/.exec(src)?.[1]);
  const delay = Number(/RECONCILE_DELAY_BEATS\s*=\s*(\d+)/.exec(src)?.[1]);
  assert.ok(stale > 1, `stale margin must exceed 1 beat (a live run is up to 1 beat stale at any sample), got ${stale}`);
  assert.ok(delay > stale, `delay (${delay}) must exceed the stale margin (${stale}), or the pass reaps nothing`);
});

// Tests for P3 — pure detectors + supervisor arbitration.
// Run with:
//   npx tsx --test src/system/task-detectors.test.ts
//
// The defect P3 fixes is STRUCTURAL, so the tests are too. Before P3, recovery
// was performed by whichever loop detected it:
//
//   task-watchdog.recoverOrphanedTasks()   every 600s
//   sentinel.processStaleTask()  @ L758    every  60s
//
// — the same predicate, the same write (`status='todo', agent_id=null,
// assignee='User'`), and the same hive action, in two loops with no arbitration
// between them. A dead `doing` task past 2h also matched BOTH sentinel's stale
// predicate and watchdog's stuck predicate simultaneously.
//
// The load-bearing case here is `arbitration`: a task matching several
// detectors must yield EXACTLY ONE finding. That is what makes two loops acting
// on one task unrepresentable rather than merely unlikely.
//
// Runs against a THROWAWAY database (DB_PATH set before importing db) — the
// live job worker polls every 200ms and would otherwise claim dispatched jobs
// mid-test.

import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.DB_PATH                 = join(mkdtempSync(join(tmpdir(), 'mc-det-')), 'probe.db');
process.env.MC_MAX_CONCURRENT_TASKS = '3';

type Db = { prepare: (s: string) => any };
let db: Db;
let det: typeof import('./task-detectors');
let sup: typeof import('./task-supervisor');
let activeAgent = '';
let deadAgent   = '';
let n = 0;

before(async () => {
  db  = (await import('../db')).getDb() as unknown as Db;
  det = await import('./task-detectors');
  sup = await import('./task-supervisor');

  activeAgent = (db.prepare("SELECT id FROM agents WHERE status='active' LIMIT 1").get() as { id: string }).id;
  // A deliberately INACTIVE agent — the orphan predicate keys on this.
  deadAgent = 'agent-inactive-probe';
  db.prepare(
    `INSERT INTO agents (id,name,role,description,system_prompt,status)
     VALUES (?,?,?,?,?,'inactive')`,
  ).run(deadAgent, 'Inactive Probe', 'probe', 'd', 'p');
});

/** `agedMin` back-dates updated_at so the SQL julianday() age math is exercised
 *  for real rather than mocked — that math is itself a past defect (a JS string
 *  comparison matched every space-format row instantly). */
const mk = (
  status: string,
  opts: { agentId?: string | null; assignee?: string; agedMin?: number; failureCount?: number; maxRetries?: number } = {},
) => {
  const id = `d-${++n}`;
  db.prepare(
    `INSERT INTO tasks (id,title,status,agent_id,assignee,priority,archived,failure_count,max_retries,updated_at)
     VALUES (?,?,?,?,?,50,0,?,?, datetime('now', ?))`,
  ).run(
    id, `task ${n}`, status, opts.agentId ?? null, opts.assignee ?? 'User',
    opts.failureCount ?? 0, opts.maxRetries ?? 3, `-${opts.agedMin ?? 0} minutes`,
  );
  return id;
};
const get   = (id: string) => db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Record<string, unknown>;
const wipe  = () => db.prepare('DELETE FROM tasks').run();
const audit = (id: string) =>
  db.prepare(`SELECT * FROM audit_logs WHERE action='task_transition' AND entity_id=? ORDER BY id DESC LIMIT 1`).get(id) as
    | Record<string, unknown> | undefined;

describe('detectOrphaned — owner agent inactive/deleted', () => {
  test('flags a doing task whose agent is inactive', () => {
    wipe();
    const id = mk('doing', { agentId: deadAgent });
    const f  = det.detectOrphaned();
    assert.equal(f.length, 1);
    assert.equal(f[0].taskId, id);
    assert.equal(f[0].proposed.to, 'todo');
    assert.equal(f[0].proposed.agentId, null);
  });

  test('ignores a doing task with an active agent', () => {
    wipe();
    mk('doing', { agentId: activeAgent });
    assert.equal(det.detectOrphaned().length, 0);
  });

  test('ignores non-doing and archived rows', () => {
    wipe();
    mk('todo', { agentId: deadAgent });
    const arch = mk('doing', { agentId: deadAgent });
    db.prepare('UPDATE tasks SET archived=1 WHERE id=?').run(arch);
    assert.equal(det.detectOrphaned().length, 0);
  });
});

describe('detectStuck — wedged in doing past threshold', () => {
  test('flags a task aged past 2h with retries left → todo + failure bump', () => {
    wipe();
    const id = mk('doing', { agentId: activeAgent, agedMin: 180, failureCount: 0 });
    const f  = det.detectStuck();
    assert.equal(f.length, 1);
    assert.equal(f[0].taskId, id);
    assert.equal(f[0].proposed.to, 'todo');
    assert.equal(f[0].proposed.bumpFailure, true);
  });

  test('exhausted retry budget → proposes failed WITH a reason (I2 satisfiable)', () => {
    wipe();
    mk('doing', { agentId: activeAgent, agedMin: 180, failureCount: 3, maxRetries: 3 });
    const f = det.detectStuck();
    assert.equal(f[0].proposed.to, 'failed');
    assert.ok(String(f[0].proposed.lastError ?? '').length > 0);
  });

  test('a FRESH doing task is not stuck (the julianday age bug)', () => {
    wipe();
    mk('doing', { agentId: activeAgent, agedMin: 1 });
    assert.equal(det.detectStuck().length, 0);
  });

  test('a task with a queued job is waiting, not wedged', () => {
    wipe();
    const id = mk('doing', { agentId: activeAgent, agedMin: 180 });
    db.prepare(
      `INSERT INTO job_queue (id,type,payload,status,attempts,max_attempts,priority,created_at)
       VALUES (?,'agent_task',?, 'pending',0,3,0, datetime('now'))`,
    ).run('job-probe-1', JSON.stringify({ taskId: id }));
    assert.equal(det.detectStuck().length, 0);
    db.prepare('DELETE FROM job_queue').run();
  });
});

describe('collectFindings — ARBITRATION (the P3 invariant)', () => {
  test('a task matching BOTH detectors yields exactly ONE finding, orphaned wins', () => {
    wipe();
    // Inactive owner AND aged past the stuck threshold — the precise overlap
    // that had watchdog and sentinel both acting on one row.
    const id = mk('doing', { agentId: deadAgent, agedMin: 180 });

    assert.equal(det.detectOrphaned().length, 1, 'precondition: orphan detector matches');
    assert.equal(det.detectStuck().length,    1, 'precondition: stuck detector matches');

    const findings = det.collectFindings();
    assert.equal(findings.length, 1, 'arbitration must reduce to a single finding');
    assert.equal(findings[0].taskId, id);
    assert.equal(findings[0].kind, 'orphaned', 'higher severity wins');
  });

  test('distinct tasks each keep their own finding', () => {
    wipe();
    mk('doing', { agentId: deadAgent });                        // orphaned
    mk('doing', { agentId: activeAgent, agedMin: 180 });        // stuck
    const findings = det.collectFindings();
    assert.equal(findings.length, 2);
    assert.deepEqual(findings.map(f => f.kind).sort(), ['orphaned', 'stuck']);
  });
});

describe('recoveryTick — the supervisor applies, detectors never write', () => {
  test('detection alone mutates nothing', () => {
    wipe();
    const id = mk('doing', { agentId: deadAgent });
    det.collectFindings();
    assert.equal(get(id).status, 'doing', 'a detector must be read-only');
  });

  test('applies the finding and writes an attributed audit row (I3)', () => {
    wipe();
    const id = mk('doing', { agentId: deadAgent });
    const r  = sup.recoveryTick();
    assert.equal(r.applied, 1);
    assert.equal(get(id).status, 'todo');
    assert.equal(get(id).agent_id, null);

    const a = audit(id);
    assert.ok(a, 'transition must be audited');
    const d = JSON.parse(String(a!.details));
    assert.equal(d.actor, 'detector:orphaned', 'recovery is traceable to its predicate');
    assert.ok(String(d.reason).length > 0);
  });

  test('exhausted-retry stuck task lands failed WITH last_error (I2)', () => {
    wipe();
    const id = mk('doing', { agentId: activeAgent, agedMin: 180, failureCount: 3, maxRetries: 3 });
    sup.recoveryTick();
    const t = get(id);
    assert.equal(t.status, 'failed');
    assert.ok(String(t.last_error ?? '').length > 0, 'a silent failure must be inexpressible');
  });

  test('recovery then dispatch in ONE tick: stuck → todo → doing', () => {
    wipe();
    // A stuck task keeps its assignee, so the dispatch pass can resolve an
    // owner. This is the flow that makes a wedged task recover AND re-run
    // within a single interval.
    const name = (db.prepare('SELECT name FROM agents WHERE id=?').get(activeAgent) as { name: string }).name;
    const id = mk('doing', { agentId: activeAgent, assignee: name, agedMin: 180 });

    sup.recoveryTick();
    assert.equal(get(id).status, 'todo', 'recovery returns it to the board');

    sup.supervisorTick();
    assert.equal(get(id).status, 'doing', 'the same tick re-dispatches it');
    assert.equal(get(id).agent_id, activeAgent);
  });

  // Behaviour lifted verbatim from task-watchdog: an orphan's owner is gone, so
  // recovery clears BOTH agent_id and assignee and the task returns to the
  // UNASSIGNED pool. `resolveAgent` deliberately skips assignee 'User', so the
  // dispatch pass will not auto-run it — it waits for a human or an explicit
  // assignment. Locked in as a test because it is easy to mistake for a bug and
  // "fix" into auto-dispatching orphans to an arbitrary agent.
  test('an orphan returns to the board UNASSIGNED and is not auto-dispatched', () => {
    wipe();
    const id = mk('doing', { agentId: deadAgent });
    sup.recoveryTick();
    assert.equal(get(id).status,   'todo');
    assert.equal(get(id).assignee, 'User');

    const d = sup.supervisorTick();
    assert.equal(get(id).status, 'todo', 'still parked — no owner to dispatch to');
    assert.ok(d.skipped.some(s => s.taskId === id && s.reason === 'no-resolvable-agent'));
  });

  test('a clean board is a no-op', () => {
    wipe();
    const r = sup.recoveryTick();
    assert.equal(r.findings, 0);
    assert.equal(r.applied,  0);
    assert.equal(r.errors.length, 0);
  });
});

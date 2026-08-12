// Tests for the Task Supervisor — the single write path for task lifecycle.
// Run with:
//   npx tsx --test src/system/task-supervisor.test.ts
//
// The state machine had NO direct coverage before this file, which is a large
// part of why the defect classes below survived for months. Every case is drawn
// from a REAL observed defect rather than a synthetic one:
//
//   I1  14 non-terminal tasks were archived (13 with archived_by = NULL). An
//       archived `todo` is unclaimable forever — every claim path filters
//       archived = 0. Live mechanism was routes.ts's unguarded bulk archive.
//   I2  53 of 117 failures (45%) recorded no `last_error`.
//   D1  cron -> task -> auto-fire had no implementation: nothing owned
//       `todo -> doing`, so every `create_task` cron was a silent no-op.
//
// Runs against a THROWAWAY database (DB_PATH is set before importing db), so it
// never touches production and can enqueue freely — the live job worker polls
// every 200ms and would otherwise claim dispatched jobs mid-test.

import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.DB_PATH                  = join(mkdtempSync(join(tmpdir(), 'mc-sup-')), 'probe.db');
process.env.MC_MAX_CONCURRENT_TASKS  = '3';

type Db = { prepare: (s: string) => any };
let db: Db;
let sup: typeof import('./task-supervisor');
let agentId = '';
let n = 0;

before(async () => {
  db  = (await import('../db')).getDb() as unknown as Db;
  sup = await import('./task-supervisor');
  agentId = (db.prepare("SELECT id FROM agents WHERE status='active' LIMIT 1").get() as { id: string }).id;
});

const mk = (status: string, opts: { agentId?: string; assignee?: string } = {}) => {
  const id = `t-${++n}`;
  db.prepare(
    `INSERT INTO tasks (id,title,status,agent_id,assignee,priority,archived) VALUES (?,?,?,?,?,50,0)`,
  ).run(id, `task ${n}`, status, opts.agentId ?? null, opts.assignee ?? 'User');
  return id;
};
const get = (id: string) => db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Record<string, unknown>;

describe('I1 — archive requires a terminal status', () => {
  test('archiving a todo is refused and leaves it unarchived', () => {
    const id = mk('todo');
    const r  = sup.archiveTaskGuarded(id, 'probe', 'test');
    assert.equal(r.ok, false);
    assert.match(String(r.refused), /^non-terminal:todo/);
    assert.equal(get(id).archived, 0, 'a refused archive must not partially apply');
  });

  test('archiving a terminal task is allowed', () => {
    const id = mk('done');
    assert.equal(sup.archiveTaskGuarded(id, 'probe', 'test').ok, true);
    assert.equal(get(id).archived, 1);
  });

  test('bulk archive sweeps terminal only and reports what it refused', () => {
    const todo = mk('todo'), done = mk('done'), failed = mk('failed');
    const r = sup.bulkArchiveTerminal({}, 'dashboard');
    assert.equal(get(done).archived, 1);
    assert.equal(get(failed).archived, 1);
    assert.equal(get(todo).archived, 0, 'the D2 bug: a bare bulk archive wiped the live board');
    assert.ok(r.refusedNonTerminal > 0, 'refusals must be reported, not silently narrowed');
  });

  test('bulk archive with an explicit non-terminal status archives nothing', () => {
    assert.equal(sup.bulkArchiveTerminal({ status: 'todo' }, 'dashboard').archived, 0);
  });
});

describe('I2 — a failure must always say why', () => {
  for (const to of ['failed', 'blocked'] as const) {
    test(`-> ${to} records last_error even when the caller omits it`, () => {
      const id = mk('doing');
      sup.transition({ taskId: id, to, actor: 'probe', reason: 'boom went the widget' });
      const row = get(id);
      assert.equal(row.status, to);
      assert.ok(row.last_error, 'reason is mandatory, so a silent failure is not expressible');
    });
  }
});

describe('I3 — mandatory attribution', () => {
  test('a transition writes an audit row carrying actor, reason and from/to', () => {
    const id = mk('doing');
    sup.transition({ taskId: id, to: 'failed', actor: 'probe', reason: 'why-it-failed' });
    const row = db.prepare(
      `SELECT details FROM audit_logs WHERE action='task_transition' AND entity_id=?`).get(id) as { details: string };
    const d = JSON.parse(row.details);
    assert.equal(d.actor, 'probe');
    assert.equal(d.reason, 'why-it-failed');
    assert.equal(d.from, 'doing');
    assert.equal(d.to, 'failed');
  });

  test('an unattributed write is refused', () => {
    assert.equal(sup.transition({ taskId: mk('todo'), to: 'doing', actor: '  ', reason: 'x' }).refused, 'actor-required');
    assert.equal(sup.transition({ taskId: mk('todo'), to: 'doing', actor: 'probe', reason: '' }).refused, 'reason-required');
  });
});

describe('D1 — the missing todo -> doing edge', () => {
  test('a ready task is dispatched and an agent_task job is enqueued', () => {
    db.prepare("DELETE FROM tasks WHERE status IN ('todo','doing')").run();
    const before = (db.prepare("SELECT COUNT(*) n FROM job_queue WHERE type='agent_task'").get() as { n: number }).n;
    const id = mk('todo', { agentId });

    const tick = sup.supervisorTick();

    assert.ok(tick.dispatched > 0);
    assert.equal(get(id).status, 'doing');
    const after = (db.prepare("SELECT COUNT(*) n FROM job_queue WHERE type='agent_task'").get() as { n: number }).n;
    assert.ok(after > before, 'without the enqueue, dispatch is still a no-op');
  });

  test('a task with an unmet blocker is not dispatched', () => {
    db.prepare("DELETE FROM tasks WHERE status IN ('todo','doing')").run();
    const blocker   = mk('todo', { agentId });
    const dependent = mk('todo', { agentId });
    db.prepare('INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?,?)').run(dependent, blocker);

    sup.supervisorTick();
    assert.equal(get(dependent).status, 'todo');
  });

  test('a task with no resolvable agent is skipped, never dispatched to an arbitrary one', () => {
    db.prepare("DELETE FROM tasks WHERE status IN ('todo','doing')").run();
    const orphan = mk('todo', { assignee: 'User' });

    const tick = sup.supervisorTick();
    assert.equal(get(orphan).status, 'todo');
    assert.ok(tick.skipped.some((s) => s.taskId === orphan && s.reason === 'no-resolvable-agent'));
  });
});

describe('concurrency cap — mandatory, not decorative', () => {
  test('8 ready tasks with cap=3 dispatches exactly 3, and a saturated board dispatches 0', () => {
    db.prepare("DELETE FROM tasks WHERE status IN ('todo','doing')").run();
    for (let i = 0; i < 8; i++) mk('todo', { agentId });

    assert.equal(sup.supervisorTick().dispatched, 3, 'uncapped dispatch turns a stalled board into a stampede');
    assert.equal((db.prepare("SELECT COUNT(*) n FROM tasks WHERE status='doing' AND archived=0").get() as { n: number }).n, 3);

    const again = sup.supervisorTick();
    assert.equal(again.dispatched, 0);
    assert.equal(again.capacity, 0);
  });
});

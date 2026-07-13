// Runtime verification for isTaskLive(). Uses a throwaway DB so it never
// touches the real one. Run: npx tsx scripts/task-liveness-check.ts
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.DB_PATH = join(tmpdir(), `liveness-check-${randomUUID()}.db`);
process.env.TASK_LIVENESS_WINDOW_MIN = '3';

// Wrapped in async IIFE because the project is CommonJS (top-level await unsupported).
(async () => {
  const { getDb } = await import('../src/db');
  const { isTaskLive } = await import('../src/system/task-liveness');

  // getDb() calls initSchema + runMigrations internally on first call
  const db = getDb();
  const now = Date.now();
  let failures = 0;
  function check(name: string, cond: boolean): void {
    if (cond) { console.log(`  ok  ${name}`); }
    else { console.error(`FAIL  ${name}`); failures++; }
  }

  function iso(msOffset: number): string {
    return new Date(now + msOffset).toISOString();
  }

  function insertRun(params: {
    sessionId: string | null;
    agentId: string;
    heartbeatOffsetMs: number;
  }): void {
    db.prepare(`INSERT INTO runs (
      id, session_id, origin, user_message, initiating_agent_id,
      status, started_at, last_heartbeat_at
    ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`).run(
      randomUUID(),
      params.sessionId,
      'chat',
      'test message',
      params.agentId,
      iso(0),
      iso(params.heartbeatOffsetMs),
    );
  }

  // Case A: fresh task heartbeat → live (L3)
  check('fresh task heartbeat is live',
    isTaskLive({ id: 'a', agent_id: null, session_id: null, last_heartbeat_at: now - 30_000 }, now) === true);

  // Case B: stale task heartbeat, no job, no run → dead
  check('stale heartbeat with nothing else is dead',
    isTaskLive({ id: 'b', agent_id: null, session_id: null, last_heartbeat_at: now - 10 * 60_000 }, now) === false);

  // Case C: claimed job with fresh claimed_at → live (L1)
  const taskC = 'c';
  db.prepare(`INSERT INTO job_queue (id, type, payload, status, claimed_at, attempts, max_attempts, created_at)
              VALUES (?, 'agent_task', ?, 'claimed', ?, 0, 3, ?)`)
    .run(randomUUID(), JSON.stringify({ taskId: taskC }), iso(-10_000), iso(0));
  check('claimed fresh job is live',
    isTaskLive({ id: taskC, agent_id: null, session_id: null, last_heartbeat_at: null }, now) === true);

  // Case D: claimed job with STALE claimed_at, no heartbeat → dead
  const taskD = 'd';
  db.prepare(`INSERT INTO job_queue (id, type, payload, status, claimed_at, attempts, max_attempts, created_at)
              VALUES (?, 'agent_task', ?, 'claimed', ?, 0, 3, ?)`)
    .run(randomUUID(), JSON.stringify({ taskId: taskD }), iso(-5 * 60_000), iso(0));
  check('claimed stale job is dead',
    isTaskLive({ id: taskD, agent_id: null, session_id: null, last_heartbeat_at: null }, now) === false);

  // ── L2: task-scoped run heartbeat ───────────────────────────────────────────

  // Case E: the agent has a fresh run in the task's work session → live
  const agentE = randomUUID();
  const sessionE = randomUUID();
  db.prepare(`INSERT INTO agents (id, name) VALUES (?, 'TestAgentE')`).run(agentE);
  db.prepare(`INSERT INTO sessions (id, status) VALUES (?, 'active')`).run(sessionE);
  insertRun({ sessionId: sessionE, agentId: agentE, heartbeatOffsetMs: -20_000 });
  check('task with fresh run in its own work session is live',
    isTaskLive({ id: 'e', agent_id: agentE, session_id: sessionE, last_heartbeat_at: null }, now) === true);

  // Case F: the agent is busy in sessionE, but task F lives in sessionF with no
  // fresh run. This is the immortal-live bug — it must be DEAD.
  const sessionF = randomUUID();
  db.prepare(`INSERT INTO sessions (id, status) VALUES (?, 'active')`).run(sessionF);
  check('stranded task in a different session is dead even when agent is busy elsewhere',
    isTaskLive({ id: 'f', agent_id: agentE, session_id: sessionF, last_heartbeat_at: null }, now) === false);

  // Case G: legacy fallback — task and run both have NULL session_id but same agent.
  // Insert an unscoped run newer than the sessionE one so the agent is "busy" on an
  // untracked/ad-hoc turn.
  insertRun({ sessionId: null, agentId: agentE, heartbeatOffsetMs: -15_000 });
  check('legacy task with no session_id and an unscoped run for the same agent is live',
    isTaskLive({ id: 'g', agent_id: agentE, session_id: null, last_heartbeat_at: null }, now) === true);

  // Case H: stale heartbeat in the task's session does not keep it alive
  const sessionH = randomUUID();
  db.prepare(`INSERT INTO sessions (id, status) VALUES (?, 'active')`).run(sessionH);
  insertRun({ sessionId: sessionH, agentId: agentE, heartbeatOffsetMs: -10 * 60_000 });
  check('stale run heartbeat in the task session is dead',
    isTaskLive({ id: 'h', agent_id: agentE, session_id: sessionH, last_heartbeat_at: null }, now) === false);

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})();

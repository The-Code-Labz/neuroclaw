// Live smoke test for the Sentinel liveness overhaul.
// Usage: npx tsx scripts/sentinel-smoke.ts <setup|report|cleanup>
// setup  — seed two synthetic [SMOKE] tasks (A=live, B=dead-orphan)
// report — print current status of both tasks + any sentinel_task_state rows
// cleanup — delete the synthetic tasks + their sentinel state
import { getDb } from '../src/db';

const A = 'smoke-live-task';
const B = 'smoke-dead-task';
const cmd = process.argv[2] ?? 'report';
const db = getDb();

function row(id: string): any {
  return db.prepare('SELECT id, status, agent_id, task_source, updated_at, last_heartbeat_at FROM tasks WHERE id = ?').get(id);
}
function state(id: string): any {
  return db.prepare('SELECT escalation_level, reminders_sent FROM sentinel_task_state WHERE task_id = ?').get(id);
}

if (cmd === 'setup') {
  // Pick a real active non-orchestrator agent for the LIVE task.
  const agent = db.prepare(`SELECT id, name FROM agents WHERE status='active' AND role != 'orchestrator' ORDER BY created_at LIMIT 1`).get() as { id: string; name: string } | undefined;
  const liveAgentId = agent?.id ?? null;
  const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  db.prepare('DELETE FROM tasks WHERE id IN (?, ?)').run(A, B);
  db.prepare('DELETE FROM sentinel_task_state WHERE task_id IN (?, ?)').run(A, B);

  // Task A — LIVE: 30min stale by updated_at, but heartbeat is fresh (now).
  db.prepare(`INSERT INTO tasks (id, title, description, status, task_source, agent_id, updated_at, created_at, last_heartbeat_at)
              VALUES (?, '[SMOKE] live task (fresh heartbeat)', 'should be filtered as live', 'doing', 'dashboard', ?, ?, ?, ?)`)
    .run(A, liveAgentId, thirtyMinAgo, thirtyMinAgo, Date.now());

  // Task B — DEAD: 30min stale, no heartbeat, no agent (agentless dead task).
  // Hits the agentless-reset path: reset to todo, delete state — no LLM, no alert.
  db.prepare(`INSERT INTO tasks (id, title, description, status, task_source, agent_id, updated_at, created_at, last_heartbeat_at)
              VALUES (?, '[SMOKE] dead task (no heartbeat, no agent)', 'should be detected + reset', 'doing', 'dashboard', NULL, ?, ?, NULL)`)
    .run(B, thirtyMinAgo, thirtyMinAgo);

  console.log('SEEDED:');
  console.log('  A (live):', JSON.stringify(row(A)), `liveAgent=${agent?.name ?? 'none'}`);
  console.log('  B (dead):', JSON.stringify(row(B)));
} else if (cmd === 'cleanup') {
  db.prepare('DELETE FROM tasks WHERE id IN (?, ?)').run(A, B);
  db.prepare('DELETE FROM sentinel_task_state WHERE task_id IN (?, ?)').run(A, B);
  console.log('CLEANED UP smoke tasks + state.');
} else {
  console.log('REPORT:');
  console.log('  A (live):', JSON.stringify(row(A)), 'state=', JSON.stringify(state(A) ?? null));
  console.log('  B (dead):', JSON.stringify(row(B)), 'state=', JSON.stringify(state(B) ?? null));
}
process.exit(0);

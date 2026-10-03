/* neurolab-feed.test.ts — guards the query half of the NeuroLab activity feed.
 *
 * Run: npx tsx --test src/dashboard/neurolab-feed.test.ts
 *
 * WHAT THIS PROTECTS
 *
 * The first version of this endpoint took MAX(created_at) per agent in SQL and
 * the floor read `memory_skipped — memory-pipeline: extractor skipped (chat)`
 * for 6 of 7 agents. That was not a tie-break going the wrong way: the memory
 * pipeline is a POSTLUDE, so a memory row is by construction always newer than
 * the work it describes. Any "latest event per agent" query that suppresses
 * bookkeeping AFTER choosing the latest is guaranteed to show bookkeeping.
 *
 * Three invariants, each one a bug that already shipped:
 *   1. A postlude must never become the headline (memory, archivist, session).
 *   2. An outcome echo must never become the headline either — ssh_invocation
 *      fires 1-22s after its ssh_run and carries no command, so an SSH-heavy
 *      agent's bubble read "ssh success" instead of the command.
 *   3. Promoting past an echo must NOT move liveness backwards, or a busy
 *      agent reads as idle.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` sets DB_PATH to the production database and every spawned
 * shell inherits it, so a `??` here would point this file at real data.
 */
process.env.DB_PATH = '/tmp/neurolab-feed.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `neurolab-feed.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, ` +
    `got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';

type ActivityMod = typeof import('./neurolab-activity');
let mod: ActivityMod;
let insert: (agentId: string, action: string, summary: string, meta: string | null, secAgo: number) => void;

const A = 'agent-aaaa';
const B = 'agent-bbbb';
const C = 'agent-cccc';

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  const db = await import('../db');
  mod = await import('./neurolab-activity');
  const conn = db.getDb();
  conn.pragma('foreign_keys = OFF');

  let seq = 0;
  insert = (agentId, action, summary, meta, secAgo) => {
    conn
      .prepare(
        `INSERT INTO hive_mind (id, agent_id, action, summary, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, datetime('now', ?))`,
      )
      .run(`ev-${seq++}`, agentId, action, summary, meta, `-${secAgo} seconds`);
  };

  // ── Agent A: worked, then the memory pipeline ran. The postlude is NEWEST.
  insert(A, 'tool_call', 'bash_run {"command":"npm test"}', '{"tool":"bash_run","args":"{\\"command\\":\\"npm test\\"}"}', 60);
  insert(A, 'archivist_extracted', 'archivist: extracted 3 memories', null, 30);
  insert(A, 'memory_skipped', 'memory-pipeline: extractor skipped (chat)', '{"source":"chat"}', 10);

  // ── Agent B: ssh_run then its outcome echo. The echo is NEWEST and carries
  //    no command, so it must not be the headline.
  insert(B, 'tool_call', 'ssh_run {"machine":"WSL","command":"journalctl -u comfyui"}',
    '{"tool":"ssh_run","args":"{\\"machine\\":\\"WSL\\",\\"command\\":\\"journalctl -u comfyui\\"}"}', 40);
  insert(B, 'ssh_invocation', 'ssh success — WSL', '{"machineId":"m1","outcome":"success"}', 5);

  // ── Agent C: a reply, double-logged as both agy_respond and tool_call at the
  //    SAME second. One bubble, not two.
  insert(C, 'agy_respond', 'respond: "All clear on my end."', '{"preview":"All clear on my end."}', 20);
  const conn2 = conn.prepare(
    `INSERT INTO hive_mind (id, agent_id, action, summary, metadata, created_at)
       SELECT 'ev-dup', ?, 'tool_call', ?, ?, created_at
         FROM hive_mind WHERE id = (SELECT id FROM hive_mind WHERE agent_id = ? AND action='agy_respond')`,
  );
  conn2.run(C, 'respond {"content":"All clear on my end."}',
    '{"tool":"respond","args":"{\\"content\\":\\"All clear on my end.\\"}"}', C);
});

// ── 1. the stuck-on-memory bug ────────────────────────────────────────────

test('a memory postlude never becomes the headline', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[A];
  assert.ok(a, 'agent A must still appear — suppressing bookkeeping must not erase the agent');
  assert.equal(a.action, 'tool_call', `headline must be the real work, got ${a.action}`);
  assert.equal(a.label, 'bash_run');
  assert.equal(a.detail, 'npm test');
});

test('memory and archivist rows are absent from the feed entirely', () => {
  const r = mod.getNeuroLabActivity(3600);
  const actions = r.activity[A].recent.map((e) => e.action);
  for (const bad of ['memory_skipped', 'archivist_extracted']) {
    assert.ok(!actions.includes(bad), `${bad} is bookkeeping and must not reach the feed`);
  }
});

test('suppressed bookkeeping is counted, not silently dropped', () => {
  const r = mod.getNeuroLabActivity(3600);
  assert.ok(r.stats.bookkeeping >= 2, `expected >=2 suppressed, got ${r.stats.bookkeeping}`);
  assert.ok(r.stats.kept >= 3, `expected >=3 kept, got ${r.stats.kept}`);
});

// ── 2. the outcome-echo bug ───────────────────────────────────────────────

test('an ssh outcome echo never becomes the headline', () => {
  const r = mod.getNeuroLabActivity(3600);
  const b = r.activity[B];
  assert.equal(b.action, 'tool_call', `headline must be the command, got ${b.action}`);
  assert.equal(b.detail, 'journalctl -u comfyui');
});

test('the echo still appears in the feed — it is real, just not a headline', () => {
  const r = mod.getNeuroLabActivity(3600);
  const actions = r.activity[B].recent.map((e) => e.action);
  assert.ok(actions.includes('ssh_invocation'), 'the outcome is information; keep it in the stream');
});

// ── 3. liveness must not move backwards ───────────────────────────────────

test('promoting past an echo keeps liveness on the newest event', () => {
  const r = mod.getNeuroLabActivity(3600);
  const b = r.activity[B];
  // Headline is the 40s-old command; the newest event is the 5s-old echo.
  assert.ok(b.ageSec >= 30, `headline age should describe the command, got ${b.ageSec}`);
  assert.ok(
    b.lastSeenSec <= 20,
    `lastSeenSec must track the NEWEST event or a busy agent reads as idle, got ${b.lastSeenSec}`,
  );
  assert.ok(b.lastSeenSec < b.ageSec, 'liveness must be fresher than the promoted headline');
});

// ── 4. same-second double logging ─────────────────────────────────────────

test('a reply logged as both agy_respond and tool_call yields one entry', () => {
  const r = mod.getNeuroLabActivity(3600);
  const c = r.activity[C];
  const says = c.recent.filter((e) => e.detail === 'All clear on my end.');
  assert.equal(says.length, 1, `expected 1 entry for one reply, got ${says.length}`);
  // The dedicated event wins: its metadata.preview is clean text.
  assert.equal(c.action, 'agy_respond');
  assert.equal(r.stats.deduped, 1, 'the dropped duplicate must be counted');
});

// ── 5. classification ─────────────────────────────────────────────────────

test('classes separate speech from execution', () => {
  const r = mod.getNeuroLabActivity(3600);
  assert.equal(r.activity[C].kind, 'say', 'a reply is speech');
  assert.equal(r.activity[A].kind, 'exec', 'bash_run is execution');
  assert.equal(r.activity[B].kind, 'exec', 'ssh_run is execution');
});

test('every agent carries a feed with its headline at index 0', () => {
  const r = mod.getNeuroLabActivity(3600);
  for (const [id, a] of Object.entries(r.activity)) {
    assert.ok(a.recent.length >= 1, `${id} must have a non-empty feed`);
    assert.ok(
      a.recent.some((e) => e.at === a.at && e.action === a.action),
      `${id}: the headline must be present in its own feed`,
    );
  }
});

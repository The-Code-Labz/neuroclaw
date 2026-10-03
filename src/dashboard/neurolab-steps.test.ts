/* neurolab-steps.test.ts — guards the run_steps tracer source.
 *
 * Run: npx tsx --test src/dashboard/neurolab-steps.test.ts
 *
 * WHY THIS FILE EXISTS
 *
 * NeuroLab was reading `hive_mind.tool_call` — the LOSSY dual-write of the
 * same events `run_steps` records with structure. Measured over 24h: 631 hive
 * tool_call rows vs 628 run_steps rows, same middleware, but hive carries one
 * truncated TEXT summary (76% cut mid-JSON) with no duration, no outcome and
 * no ordering, while run_steps carries tool_name / status / duration_ms /
 * seq / input_preview / error_text and is 100% agent-attributed.
 *
 * THE BUG THAT MOTIVATED IT, reproduced in test 1: `startRunStep` inserts
 * status='running' BEFORE the tool executes. So a long call IS visible in the
 * database the whole time it runs — but nothing read it, which is why a live
 * run rendered the dead bubble "run is live and has not logged a step yet"
 * while an ssh_run was 40s deep. Measured in 24h: 131 steps ran >5s, 50 ran
 * >30s, max 919s. That is a frequently-occupied window, not an edge case.
 *
 * THE TRAP, guarded by test 5: an in-flight step's elapsed time is LARGE by
 * definition on exactly the calls that matter. Folding it into the liveness
 * clock (`lastSeenSec`) would age a busy agent into idle on its own evidence —
 * re-creating the false-idle bug the field exists to fix. inFlight may feed
 * `working`/`stale`, never `lastSeenSec`.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` points DB_PATH at the production database and every spawned
 * shell inherits it, so a `??` here would run this file against real data and
 * then unlink it.
 */
process.env.DB_PATH = '/tmp/neurolab-steps.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `neurolab-steps.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, ` +
    `got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';

type ActivityMod = typeof import('./neurolab-activity');
let mod: ActivityMod;

/** INFLIGHT: live run, one step dispatched 240s ago and still running. */
const INFLIGHT = 'agent-inflight';
/** LONGCALL: the false-idle case — step running 1200s, no hive row at all. */
const LONGCALL = 'agent-longcall-step';
/** SETTLED: finished steps only, with a real error among them. */
const SETTLED = 'agent-settled';
/** STEPONLY: traced steps but NO hive rows and NO live run. */
const STEPONLY = 'agent-steponly';
/** BOTHSRC: has both a hive event and an in-flight step — precedence check. */
const BOTHSRC = 'agent-bothsrc';

const RUN_INFLIGHT = 'run-inflight';
const RUN_LONG = 'run-longstep';
const RUN_SETTLED = 'run-settled';
const RUN_BOTH = 'run-bothsrc';

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  const db = await import('../db');
  mod = await import('./neurolab-activity');
  const conn = db.getDb();
  conn.pragma('foreign_keys = OFF');

  const nowMs = Date.now();
  let n = 0;

  const run = (id: string, agentId: string, status: string, startedSecAgo: number) => {
    conn.prepare(
      `INSERT INTO runs (id, session_id, origin, initiating_agent_id, user_message, status, started_at)
       VALUES (?, ?, 'discord', ?, 'test', ?, datetime('now', ?))`,
    ).run(id, `sess-${id}`, agentId, status, `-${startedSecAgo} seconds`);
  };

  const ev = (agentId: string, action: string, summary: string, secAgo: number, runId: string | null) => {
    conn.prepare(
      `INSERT INTO hive_mind (id, agent_id, action, summary, metadata, run_id, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, datetime('now', ?))`,
    ).run(`sv-${n++}`, agentId, action, summary, runId, `-${secAgo} seconds`);
  };

  /** Insert a run_steps row. `durationMs=null` means still running. */
  const step = (
    agentId: string, runId: string | null, seq: number, tool: string,
    status: string, startedSecAgo: number, durationMs: number | null,
    input: string | null, error: string | null = null, attempts = 1,
  ) => {
    const startedAtMs = nowMs - startedSecAgo * 1000;
    conn.prepare(
      `INSERT INTO run_steps
         (id, run_id, session_id, agent_id, seq, tool_name, category, status,
          attempts, retried_internally, input_preview, output_preview, error_text,
          started_at_ms, ended_at_ms, duration_ms)
       VALUES (?, ?, NULL, ?, ?, ?, NULL, ?, ?, 0, ?, NULL, ?, ?, ?, ?)`,
    ).run(
      `st-${n++}`, runId, agentId, seq, tool, status, attempts, input, error,
      startedAtMs,
      durationMs === null ? null : startedAtMs + durationMs,
      durationMs,
    );
  };

  // ── INFLIGHT: live run; ssh_run dispatched 240s ago, NOT settled. ─────────
  // The whole point: this is visible in the DB for the entire 240s.
  run(RUN_INFLIGHT, INFLIGHT, 'running', 300);
  step(INFLIGHT, RUN_INFLIGHT, 1, 'bash_run', 'success', 280, 1200, '{"command":"ls -la"}');
  step(INFLIGHT, RUN_INFLIGHT, 2, 'ssh_run', 'running', 240, null,
    '{"machine":"netbird","command":"journalctl -u traefik -n 200"}');

  // ── LONGCALL: the FALSE-IDLE case. A 1200s step, zero hive rows, and the
  // parent run already reaped to 'dropped' — so recency AND run status both
  // say idle. Only the step says otherwise, and the step is right.
  run(RUN_LONG, LONGCALL, 'dropped', 1800);
  step(LONGCALL, RUN_LONG, 1, 'ssh_run', 'running', 1200, null, '{"command":"rsync -av /big /dest"}');

  // ── SETTLED: three finished steps including a real error. ─────────────────
  run(RUN_SETTLED, SETTLED, 'done', 900);
  step(SETTLED, RUN_SETTLED, 1, 'web_search', 'success', 800, 3400, '{"query":"traefik 403"}');
  step(SETTLED, RUN_SETTLED, 2, 'ssh_run', 'error', 700, 26356,
    '{"command":"systemctl restart comfyui"}', 'Job for comfyui.service failed', 2);
  step(SETTLED, RUN_SETTLED, 3, 'bash_run', 'success', 600, 234, '{"command":"echo done"}');

  // ── STEPONLY: traced steps, no hive rows, no run row at all. ─────────────
  // run_steps is 100% agent-attributed where hive_mind is not, so this agent
  // has the highest-fidelity evidence available and must not vanish.
  step(STEPONLY, null, 0, 'write_vault_note', 'success', 400, 88, '{"title":"a lesson"}');

  // ── BOTHSRC: a hive say-event 30s ago AND a step in flight 150s ago. ─────
  // An in-flight step outranks a newer hive event: "what it IS doing" beats
  // "what it last said".
  run(RUN_BOTH, BOTHSRC, 'running', 400);
  ev(BOTHSRC, 'agent_responded', 'replied to user', 30, RUN_BOTH);
  step(BOTHSRC, RUN_BOTH, 1, 'bash_run', 'running', 150, null, '{"command":"npm run build"}');
});

// ── 1. in-flight is read at all ─────────────────────────────────────────────

test('a step still running surfaces as the agent inFlight, with elapsed time', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[INFLIGHT];
  assert.ok(a, 'agent with an in-flight step must appear');
  assert.ok(a.inFlight, 'inFlight must be populated — this is the dead-bubble fix');
  assert.equal(a.inFlight.tool, 'ssh_run');
  assert.equal(a.inFlight.status, 'running');
  assert.equal(a.inFlight.inFlight, true);
  assert.equal(a.inFlight.durationMs, null, 'an unsettled step has no duration');
  // Elapsed is the "so far", and it is the only number that makes a long call
  // legible. Allow a second of clock drift during the test run.
  assert.ok(a.inFlight.elapsedSec >= 239 && a.inFlight.elapsedSec <= 245,
    `elapsed should be ~240s, got ${a.inFlight.elapsedSec}`);
});

test('the in-flight step becomes the headline, replacing the dead bubble', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[INFLIGHT];
  assert.equal(a.label, 'ssh_run', 'headline must name the tool actually executing');
  assert.equal(a.kind, 'exec');
  assert.equal(a.action, 'tool_running', 'a distinct action so the UI can render "now", not "last"');
  // The human-readable half: the command, not a JSON blob.
  assert.ok(a.detail && a.detail.includes('journalctl'),
    `detail should carry the command, got ${a.detail}`);
});

// ── 2. the false-idle case ──────────────────────────────────────────────────

test('a long in-flight step keeps an agent working when recency AND run status say idle', () => {
  const r = mod.getNeuroLabActivity(900);
  const a = r.activity[LONGCALL];
  assert.ok(a, 'agent whose ONLY evidence is a long step must appear');
  // Both older signals are exhausted here: no hive row at all, and the run was
  // already reaped to 'dropped'. This is the gap the tracer closes.
  assert.equal(a.liveRunCount, 0, 'fixture intends a reaped run — no live lane');
  assert.equal(a.working, true, 'an executing tool means the agent is working, full stop');
  assert.equal(a.stale, false, 'nothing in flight can be stale');
});

test('an in-flight step is read even when older than the window', () => {
  // A 1200s step would be dropped by a 900s window at exactly the moment the
  // agent had been stuck longest. Age is the interesting part, so 'running'
  // rows ignore the cutoff. run-steps.ts sweeps abandoned rows to 'error'
  // after 30 min, so this cannot accumulate crash debris.
  const r = mod.getNeuroLabActivity(300);
  const a = r.activity[LONGCALL];
  assert.ok(a?.inFlight, 'in-flight must survive a window far shorter than its age');
  assert.ok(a.inFlight.elapsedSec > 1000, `expected a long elapsed, got ${a.inFlight.elapsedSec}`);
});

// ── 3. outcome fidelity ─────────────────────────────────────────────────────

test('settled steps carry real durations, ordering and error text', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[SETTLED];
  assert.ok(a, 'agent with settled steps must appear');
  const lane = a.lanes.find((l) => l.runId === RUN_SETTLED);
  assert.ok(lane, 'settled run must have its own lane');
  assert.equal(lane.steps.length, 3);
  assert.equal(lane.inFlight, null, 'nothing running in this lane');

  // Newest-first, so seq descends. The hive feed could not order these at all.
  assert.deepEqual(lane.steps.map((s) => s.seq), [3, 2, 1]);

  const failed = lane.steps.find((s) => s.status === 'error');
  assert.ok(failed, 'an error step must be distinguishable — the hive feed flattens these to "executing"');
  assert.equal(failed.tool, 'ssh_run');
  assert.equal(failed.durationMs, 26356, 'real wall time, not an estimate');
  assert.ok(failed.error?.includes('failed'), 'error text must survive to the UI');
  assert.equal(failed.attempts, 2, 'retry count is visible');
});

test('output is withheld, not fabricated — the upstream scrub gap is honest', () => {
  // run-steps.ts deliberately withholds output_preview pending a literal-
  // secret scrub source. Carrying the field as null keeps the UI contract
  // stable when that lands; inventing a value here would hide the gap.
  const r = mod.getNeuroLabActivity(3600);
  const lane = r.activity[SETTLED].lanes.find((l) => l.runId === RUN_SETTLED);
  assert.ok(lane);
  for (const s of lane.steps) assert.equal(s.output, null);
});

// ── 4. agents visible only through the tracer ───────────────────────────────

test('an agent with traced steps but no hive rows and no run still appears', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[STEPONLY];
  assert.ok(a, 'run_steps is 100% attributed where hive_mind is not — do not drop these');
  assert.equal(a.label, 'write_vault_note');
  assert.ok(a.detail?.includes('a lesson'), `expected the title in detail, got ${a.detail}`);
  assert.ok(r.stats.stepOnlyAgents >= 1, 'the diagnostic must count them');
});

// ── 5. THE TRAP: in-flight must not pollute the liveness clock ──────────────

test('in-flight elapsed never leaks into lastSeenSec', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[BOTHSRC];
  assert.ok(a);
  // The hive event is 30s old; the in-flight step is 150s old. lastSeenSec is
  // the liveness clock and belongs to the NEWEST row of any kind. If the
  // in-flight headline's elapsed were adopted into it, a long call would age
  // a demonstrably busy agent toward idle — the exact false-idle bug the
  // tracer exists to fix, re-introduced from the inside.
  assert.ok(a.lastSeenSec <= 40,
    `lastSeenSec must track the newest row (~30s), got ${a.lastSeenSec}`);
  assert.ok(a.inFlight && a.inFlight.elapsedSec >= 140,
    'fixture intends the step to be much older than the event');
  assert.notEqual(a.lastSeenSec, a.inFlight.elapsedSec);
});

test('an in-flight step outranks a newer hive event for the headline', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[BOTHSRC];
  // "What it IS doing" beats "what it last said", even though the say-event
  // is newer. Without this, an agent mid-build reads as idle chatter.
  assert.equal(a.action, 'tool_running');
  assert.equal(a.label, 'bash_run');
  assert.ok(a.detail?.includes('npm run build'), `got ${a.detail}`);
});

// ── 6. lane ordering ────────────────────────────────────────────────────────

test('a lane with a tool in flight sorts ahead of other lanes', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[INFLIGHT];
  assert.ok(a.lanes.length >= 1);
  assert.ok(a.lanes[0].inFlight, 'the executing lane is the one a human needs to read first');
});

// ── 7. diagnostics ──────────────────────────────────────────────────────────

test('stats report traced steps and how many are in flight', () => {
  const r = mod.getNeuroLabActivity(3600);
  assert.ok(r.stats.steps >= 7, `expected the fixture steps to be counted, got ${r.stats.steps}`);
  assert.equal(r.stats.inFlightSteps, 3, 'INFLIGHT + LONGCALL + BOTHSRC');
});

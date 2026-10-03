/* neurolab-lanes.test.ts — guards concurrency and authoritative liveness.
 *
 * Run: npx tsx --test src/dashboard/neurolab-lanes.test.ts
 *
 * TWO BUGS THIS PROTECTS AGAINST
 *
 * 1. NO PARALLELISM. Activity was keyed by agent id alone, so an agent running
 *    N concurrent runs showed ONE headline and interleaved all N event streams
 *    into a single `recent` list. Measured over 7 days, Oracle peaks at 10
 *    simultaneous runs across 6 distinct sessions — ten parallel conversations
 *    rendered as one agent doing a baffling sequence.
 *
 *    The lane key is run_id, not session_id, and both reasons are measured:
 *    session_id is NULL on chat-origin runs, and runs WITHIN one session
 *    overlap in time, so session cannot separate them.
 *
 * 2. STUCK LIVENESS. "Working" was inferred from event recency, which fails
 *    both ways:
 *      - FALSE IDLE: an agent inside a long bash/ssh call logs nothing for
 *        minutes, crosses the threshold and drops to Idle while working.
 *      - FALSE BUSY: an agent that finished minutes ago still renders as
 *        Working with a frozen stale action presented as current.
 *    runs.status answers it as a fact (and is reaped by startStaleRunSweeper),
 *    so liveness is `live run OR recent event`.
 *
 *    It must stay a UNION. 86% of Alfred's real events carry no run_id at all,
 *    so run-ONLY liveness would show those agents permanently idle — the same
 *    bug from the other side. Test 6 is that guard.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` points DB_PATH at the production database and every spawned
 * shell inherits it, so a `??` here would run this file against real data.
 */
process.env.DB_PATH = '/tmp/neurolab-lanes.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `neurolab-lanes.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, ` +
    `got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';

type ActivityMod = typeof import('./neurolab-activity');
let mod: ActivityMod;

/** PARALLEL: two concurrent discord runs in two different sessions. */
const PAR = 'agent-parallel';
/** LONG: a live run that has logged nothing for 20 min (false-idle case). */
const LONG = 'agent-longcall';
/** FRESH: a live run seconds old with zero hive rows (run-only case). */
const FRESH = 'agent-freshrun';
/** DONE: finished 20 min ago, no live run (false-busy / stale case). */
const DONE = 'agent-finished';
/** NORUN: active right now but every event lacks run_id (the union guard). */
const NORUN = 'agent-norunid';
/**
 * MIXED: one LIVE run and one FINISHED run, where the finished run's last
 * event is NEWER than the live run's. Reproduces the production case where
 * the desk showed a dropped run's `list_skills` while a running lane was
 * active: the agent-level scan takes the newest ROW and knows nothing about
 * run status, so "most recent action" and "what it is doing NOW" diverge.
 */
const MIXED = 'agent-mixedruns';

const RUN_A = 'run-aaaa';
const RUN_B = 'run-bbbb';
const RUN_LONG = 'run-long';
const RUN_FRESH = 'run-fresh';
const RUN_DONE = 'run-done';
const RUN_MIX_LIVE = 'run-mix-live';
const RUN_MIX_DEAD = 'run-mix-dead';

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  const db = await import('../db');
  mod = await import('./neurolab-activity');
  const conn = db.getDb();
  conn.pragma('foreign_keys = OFF');

  let seq = 0;
  const ev = (
    agentId: string, action: string, summary: string,
    meta: string | null, secAgo: number, runId: string | null,
  ) => {
    conn
      .prepare(
        `INSERT INTO hive_mind (id, agent_id, action, summary, metadata, run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now', ?))`,
      )
      .run(`lv-${seq++}`, agentId, action, summary, meta, runId, `-${secAgo} seconds`);
  };

  const run = (
    id: string, agentId: string, origin: string, status: string,
    sessionId: string | null, startedSecAgo: number,
  ) => {
    conn
      .prepare(
        `INSERT INTO runs (id, session_id, origin, initiating_agent_id, user_message, status, started_at)
         VALUES (?, ?, ?, ?, 'test', ?, datetime('now', ?))`,
      )
      .run(id, sessionId, origin, agentId, status, `-${startedSecAgo} seconds`);
  };

  const tool = (name: string, arg: string) =>
    `{"tool":"${name}","args":"{\\"x\\":\\"${arg}\\"}"}`;

  // ── PAR: two live discord runs, DIFFERENT sessions, both logging. ─────────
  run(RUN_A, PAR, 'discord', 'running', 'sess-one', 300);
  run(RUN_B, PAR, 'discord', 'running', 'sess-two', 200);
  ev(PAR, 'tool_call', 'bash_run {"x":"alpha"}', tool('bash_run', 'alpha'), 90, RUN_A);
  ev(PAR, 'tool_call', 'web_search {"x":"alpha2"}', tool('web_search', 'alpha2'), 30, RUN_A);
  ev(PAR, 'tool_call', 'fs_read {"x":"beta"}', tool('fs_read', 'beta'), 60, RUN_B);
  ev(PAR, 'tool_call', 'fs_write {"x":"beta2"}', tool('fs_write', 'beta2'), 10, RUN_B);

  // ── LONG: live run, last event 1200s ago. Recency alone => idle. ──────────
  run(RUN_LONG, LONG, 'chat', 'running', null, 1500);
  ev(LONG, 'tool_call', 'bash_run {"x":"render"}', tool('bash_run', 'render'), 1200, RUN_LONG);

  // ── FRESH: live run 5s old, ZERO hive rows. Must still appear. ────────────
  run(RUN_FRESH, FRESH, 'discord', 'running', 'sess-fresh', 5);

  // ── DONE: run finished; last event 1200s ago => stale, not working. ───────
  run(RUN_DONE, DONE, 'discord', 'done', 'sess-done', 2000);
  ev(DONE, 'tool_call', 'bash_run {"x":"old"}', tool('bash_run', 'old'), 1200, RUN_DONE);

  // ── NORUN: active 20s ago, no run_id anywhere, no run row at all. ─────────
  ev(NORUN, 'tool_call', 'bash_run {"x":"now"}', tool('bash_run', 'now'), 20, null);

  // ── MIXED: live run logged 400s ago; a DROPPED run logged 100s ago. ───────
  // The newest ROW belongs to the dead run, so the agent-level scan picks it.
  // The desk must show the LIVE lane instead.
  run(RUN_MIX_LIVE, MIXED, 'discord', 'running', 'sess-live', 900);
  run(RUN_MIX_DEAD, MIXED, 'discord', 'dropped', 'sess-dead', 3000);
  ev(MIXED, 'tool_call', 'fs_write {"x":"current"}', tool('fs_write', 'current'), 400, RUN_MIX_LIVE);
  ev(MIXED, 'tool_call', 'list_skills {"x":"abandoned"}', tool('list_skills', 'abandoned'), 100, RUN_MIX_DEAD);
});

// ── 1. parallelism ──────────────────────────────────────────────────────────

test('concurrent runs become separate lanes, not one collapsed headline', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[PAR];
  assert.ok(a, 'agent with concurrent runs must appear');
  assert.equal(a.lanes.length, 2,
    `two concurrent runs must yield two lanes, got ${a.lanes.length} — ` +
    `keying activity by agent alone is the bug this guards`);
  assert.equal(a.liveRunCount, 2, 'both runs are live');

  const ids = a.lanes.map(l => l.runId).sort();
  assert.deepEqual(ids, [RUN_A, RUN_B].sort(), 'lanes must be keyed by run id');
});

test('each lane carries its own event stream, never interleaved', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[PAR];
  for (const lane of a.lanes) {
    assert.ok(lane.recent.length > 0, `lane ${lane.runId} must have events`);
    for (const e of lane.recent) {
      assert.equal(e.runId, lane.runId,
        `lane ${lane.runId} contains an event from run ${e.runId} — ` +
        `cross-contaminated lanes are worse than no lanes`);
    }
  }
  const laneA = a.lanes.find(l => l.runId === RUN_A)!;
  const laneB = a.lanes.find(l => l.runId === RUN_B)!;
  assert.equal(laneA.headline?.label, 'web_search', 'lane A headline is its own newest event');
  assert.equal(laneB.headline?.label, 'fs_write', 'lane B headline is its own newest event');
});

test('lanes carry the conversation they belong to', () => {
  const r = mod.getNeuroLabActivity(3600);
  const sessions = (r.activity[PAR].lanes.map(l => l.sessionId).filter(Boolean) as string[]).sort();
  assert.deepEqual(sessions, ['sess-one', 'sess-two'],
    'a lane without its session cannot be labelled, which defeats splitting them');
  for (const lane of r.activity[PAR].lanes) {
    assert.equal(lane.origin, 'discord', 'origin must be carried for display');
  }
});

// ── 2. authoritative liveness ───────────────────────────────────────────────

test('a live run keeps an agent working through a long silent call (false idle)', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[LONG];
  assert.ok(a, 'agent must appear');
  assert.ok(a.lastSeenSec > r.activeSec,
    'precondition: last event must be older than the activity window');
  assert.equal(a.working, true,
    'an agent with a live run is working even when it has logged nothing for ' +
    `${a.lastSeenSec}s — inferring idle from event recency is the stuck bug`);
  assert.equal(a.stale, false, 'a live run is never a stale headline');
  assert.equal(a.liveRunCount, 1);
});

test('a just-started run with no events still puts the agent on the floor', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[FRESH];
  assert.ok(a,
    'a run seconds old has ZERO hive rows, so without seeding from ' +
    'runs.initiating_agent_id the agent is absent at exactly the moment it ' +
    'starts working');
  assert.equal(a.working, true);
  assert.equal(a.liveRunCount, 1);
  assert.equal(a.lanes.length, 1);
  assert.equal(a.lanes[0].headline, null, 'no events yet is honest, not an error');
  assert.equal(r.stats.runOnlyAgents, 1, 'counted as present on run evidence alone');
});

test('a finished run with an old event is stale, not working (false busy)', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[DONE];
  assert.ok(a, 'agent must still appear — history is information');
  assert.equal(a.working, false,
    'no live run and the last event is older than the window: not working');
  assert.equal(a.stale, true,
    'the UI must label this "last did", not render a frozen action as current');
  assert.equal(a.liveRunCount, 0);
  assert.equal(a.lanes[0].live, false, 'a done run is not a live lane');
});

test('liveness is a UNION: recent events keep run-less agents working', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[NORUN];
  assert.ok(a, 'agent must appear');
  assert.equal(a.liveRunCount, 0, 'precondition: no run row at all');
  assert.equal(a.working, true,
    '86% of Alfred\'s real events carry no run_id, so run-ONLY liveness would ' +
    'show those agents permanently idle — the same bug from the other side');
  assert.equal(a.stale, false);
});

// ── 3. unscoped-event handling ──────────────────────────────────────────────

test('unscoped events merge into a sole live run but never guess between many', () => {
  const r = mod.getNeuroLabActivity(3600);

  // LONG has exactly one live run, so its run-less events belong to it.
  const long = r.activity[LONG];
  assert.equal(long.lanes.length, 1,
    'one live run must not also produce a separate unscoped lane');

  // PAR has two live runs; an unscoped event there must NOT be filed under
  // either, because a wrong attribution is worse than an honest unknown.
  const par = r.activity[PAR];
  assert.ok(!par.lanes.some(l => l.runId === null),
    'no unscoped events were seeded for PAR, so no unscoped lane should exist');
});

test('lanes sort live-first so the running work reads top', () => {
  const r = mod.getNeuroLabActivity(3600);
  for (const a of Object.values(r.activity)) {
    let seenDead = false;
    for (const lane of a.lanes) {
      if (!lane.live) seenDead = true;
      else assert.ok(!seenDead,
        `agent ${a.agentId}: a live lane sorted after a dead one — ` +
        'the lane you need to read is the one that is running');
    }
  }
});

test('activeSec is served so the client cannot drift from server liveness', () => {
  const r = mod.getNeuroLabActivity(3600);
  assert.equal(typeof r.activeSec, 'number');
  assert.equal(r.activeSec, mod.NEUROLAB_ACTIVE_SEC,
    'the threshold the server used for `working` must be the one it reports');
});

// ── 4. cross-file structural invariants ─────────────────────────────────────
//
// These guard the FRONTEND against re-deriving liveness from event recency,
// which is the bug itself. Assertions run against code with comments stripped,
// because the comments necessarily quote the pattern they forbid.

import * as fs from 'node:fs';
import * as path from 'node:path';

const REPO_ROOT = process.cwd();
const PAGE = 'src/dashboard/v2/src/page-neurolab.jsx';

function readCode(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

test('the floor never decides placement from event age alone', () => {
  const code = readCode(PAGE);
  assert.ok(
    !/<=\s*NL_ACTIVE_SEC/.test(code) || /nlWorking\s*\(/.test(code),
    'a bare `<= NL_ACTIVE_SEC` comparison is the false-idle/false-busy bug: ' +
    'an agent inside a long silent tool call reads as idle while working. ' +
    'Placement must go through nlWorking(), which prefers the server fact.',
  );
  assert.ok(/nlWorking\s*\(/.test(code), 'nlWorking must exist and be used');
});

test('nlWorking prefers the server fact over re-deriving it', () => {
  const code = readCode(PAGE);
  const fn = code.slice(code.indexOf('function nlWorking'));
  assert.ok(
    /typeof\s+act\.working\s*===\s*'boolean'/.test(fn.slice(0, 400)),
    'nlWorking must return the server `working` flag when present — recomputing ' +
    'it client-side reintroduces the drift the field exists to remove',
  );
});

test('the desk and detail panel both render lanes, not one merged stream', () => {
  const code = readCode(PAGE);
  assert.ok(/nlLanes\s*\(/.test(code),
    'the detail panel must render per-lane streams: an agent running N ' +
    'conversations at once shown as one interleaved list is the parallelism bug');
  assert.ok(/nlLiveRuns\s*\(/.test(code),
    'the desk must surface the parallel run count — without it, an agent ' +
    'running 10 runs looks identical to one running 1');
});

test('a stale headline is labelled, never shown as current', () => {
  const code = readCode(PAGE);
  assert.ok(/act\?\.stale|\.stale\b/.test(code),
    'the server flags a finished action as stale; an unlabelled frozen bubble ' +
    'is exactly what "stuck" looks like to someone reading the floor');
});

test('the backend serves liveness and lanes the frontend depends on', () => {
  const code = readCode('src/dashboard/neurolab-activity.ts');
  for (const field of ['working', 'stale', 'lanes', 'liveRunCount', 'activeSec']) {
    assert.ok(new RegExp(`\\b${field}\\b`).test(code),
      `endpoint must serve \`${field}\` — the frontend degrades without it`);
  }
  assert.ok(/status IN \('running', 'paused', 'detached'\)/.test(code),
    'liveness must come from runs.status, which is reaped by the stale-run ' +
    'sweeper, rather than being inferred from event recency');
  assert.ok(/initiating_agent_id/.test(code),
    'a run seconds old has zero hive rows, so participation must seed from ' +
    'runs.initiating_agent_id or a just-started agent is absent from the floor');
});

// ── 3. the desk headline must be the LIVE lane ──────────────────────────────

test('desk headline comes from the live lane, not the newest dead-run row', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[MIXED];
  assert.ok(a, 'agent with a live and a finished run must appear');
  assert.equal(a.liveRunCount, 1, 'exactly one run is live');

  // The abandoned run logged MORE RECENTLY. A newest-row headline picks it.
  assert.equal(a.label, 'fs_write',
    `desk headline is "${a.label}" — it must be the LIVE lane's action. ` +
    `Picking the newest row surfaces a dropped run's last action and ` +
    `presents finished work as current, which reads as "stuck".`);
  assert.equal(a.runId, RUN_MIX_LIVE,
    'headline must carry the live run id, so the desk and the detail panel agree');
});

test('adopting the lane headline does not age liveness', () => {
  const r = mod.getNeuroLabActivity(3600);
  const a = r.activity[MIXED];
  // Newest row is 100s old; the adopted headline is 400s old. lastSeenSec is
  // liveness and must track the NEWEST row, otherwise promoting a headline
  // backwards would flip a busy agent to idle on its own evidence.
  assert.ok(a.lastSeenSec < a.ageSec,
    `lastSeenSec (${a.lastSeenSec}s) must stay on the newest row even though ` +
    `the headline was taken from an older live-lane event (${a.ageSec}s) — ` +
    `conflating them re-introduces the false-idle bug`);
  assert.equal(a.working, true, 'a live run means working regardless of headline age');
  assert.equal(a.stale, false, 'a live run is never stale');
});

test('the live lane sorts first so the desk and panel cannot disagree', () => {
  const r = mod.getNeuroLabActivity(3600);
  const lanes = r.activity[MIXED].lanes;
  assert.equal(lanes.length, 2, 'both runs produce lanes');
  assert.equal(lanes[0].live, true,
    'live lane must sort first — the desk headline is taken from the lead lane');
  assert.equal(lanes[0].runId, RUN_MIX_LIVE);
  assert.equal(lanes[1].status, 'dropped', 'the finished run is kept, just demoted');
});

/**
 * A failed turn must not erase the user's request — regression guards.
 *
 * THE BUG THIS EXISTS FOR. The OpenAI-Agents backbone failure branch in
 * chatStream() used to do exactly two things when a turn failed:
 *
 *     if (ownsRun) endRun(activeRunId, { status: 'error', ... });
 *     if (!suppressUserMessage) deleteLastUserMessage(sessionId);
 *
 * Both are wrong on the dominant path, and they compound:
 *
 *   1. `ownsRun` is `!runId`, and the dashboard chat route ALWAYS passes a
 *      runId — so the error write is dead code for every route-driven turn.
 *   2. The delete is NOT gated the same way, so it always fired.
 *   3. The branch then `return`s rather than throwing, so the route's
 *      unconditional `endRun(status:'done', final_output)` lands next and
 *      stamps the run a delivered success.
 *
 * Net effect: no user row, no assistant row, status='done', delivered=1. The
 * request was deleted and nothing recorded that it had ever been made.
 *
 * MEASURED on production (2026-10-05, session 57c9eb3d, agent Maria Naruse):
 * two consecutive user requests vanished this way. The agent, reading a
 * transcript in which they had never existed, answered the previous question
 * instead — and the symptom was diagnosed from outside as a memory fault.
 * 14 occurrences in 14 days; every one invisible to every dashboard.
 *
 * WHY THESE TESTS ARE SHAPED THIS WAY. Two halves need different coverage:
 *
 *   * The endRun guard is pure state transition — covered behaviourally below
 *     against a real DB, because the thing that matters is which status
 *     survives, not which branch ran.
 *   * The alfred.ts branch sits ~500 lines into chatStream() behind provider
 *     resolution, prompt tiers, a capability gate and a live backbone call.
 *     Reaching it in-process means faking all of that, and a harness that
 *     elaborate tests the harness. It gets source-level guards instead — the
 *     claims are structural ("this branch does not call the delete"), which is
 *     exactly what a source assertion can prove and a behavioural one cannot
 *     without fabricating the world around it.
 *
 * Runs against a throwaway DB — same unconditional-DB_PATH + hard-refusal
 * pattern as run-error-text-integrity.test.ts (2026-09-25 data-loss incident):
 * a conditional assignment would let an inherited .env DB_PATH point this at
 * production.
 */
process.env.DB_PATH = '/tmp/turn-failure-erasure.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`turn-failure-erasure.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { runEvents, type RunTerminalEvent } from './event-bus';

type DbMod = typeof import('../db');
let db: DbMod;

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  db.getDb(); // force schema init
  // runs.session_id is a FK — seed the parent so endRun's bus-emit path (which
  // reads session_id) is genuinely exercised rather than short-circuited.
  db.getDb().prepare(`INSERT OR IGNORE INTO sessions (id, title) VALUES ('sess-1', 'erasure-test')`).run();
});

function seedRun(status: string, errorText: string | null): string {
  const id = randomUUID();
  db.getDb().prepare(`
    INSERT INTO runs (id, session_id, origin, user_message, status, error_text, started_at)
    VALUES (?, 'sess-1', 'discord', 'add this manga next', ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now','-600 seconds'))
  `).run(id, status, errorText);
  return id;
}

function rowOf(id: string) {
  return db.getDb().prepare(
    'SELECT status, error_text, final_output, ended_at, duration_ms FROM runs WHERE id = ?',
  ).get(id) as {
    status: string; error_text: string | null; final_output: string | null;
    ended_at: string | null; duration_ms: number | null;
  };
}

// ── THE CORE BUG ────────────────────────────────────────────────────────────

test('a blind endRun(done) cannot relabel a run that already recorded an error', () => {
  // Exactly the production sequence: the agent loop reported the failure, then
  // the dashboard route's unconditional success-stamp landed on top.
  const id = seedRun('running', null);
  db.endRun(id, { status: 'error', error_text: 'backbone error: tool loop exhausted' });
  db.endRun(id, { status: 'done', final_output: 'progress narration with no answer' });

  const row = rowOf(id);
  assert.equal(row.status, 'error', 'a recorded failure must survive a blind success-stamp');
  assert.equal(row.error_text, 'backbone error: tool loop exhausted', 'the diagnostic must survive too');
});

test('the downgraded call still applies its non-status fields', () => {
  // The guard must not discard the whole UPDATE. The streamed text is a real
  // artifact of the attempt and is often the only clue what the turn was doing;
  // refusing it would trade one blind spot for another.
  const id = seedRun('running', null);
  db.endRun(id, { status: 'error', error_text: 'backbone error' });
  db.endRun(id, { status: 'done', final_output: 'the narration', total_output_tokens: 77 });

  const row = rowOf(id);
  assert.equal(row.status, 'error');
  assert.equal(row.final_output, 'the narration', 'streamed text must still be persisted');
  assert.ok(row.ended_at, 'ended_at must still be written');
  const tok = db.getDb().prepare('SELECT total_output_tokens t FROM runs WHERE id = ?').get(id) as { t: number };
  assert.equal(tok.t, 77);
});

test('the guard fires on the implicit default status too (caller omits status)', () => {
  // Much of the happy path calls endRun with no status at all. A guard keyed off
  // patch.status instead of the derived default would miss every one of them.
  const id = seedRun('running', null);
  db.endRun(id, { status: 'error', error_text: 'backbone error' });
  db.endRun(id, { final_output: 'narration' });

  assert.equal(rowOf(id).status, 'error');
});

test('only ONE terminal event fires across the error write and the refused done', () => {
  // The suppression exists so watchers do not see two terminal events for one
  // run. Without it the downgraded call re-emits, and a resuming client renders
  // the failure twice.
  const id = seedRun('running', null);
  const seen: RunTerminalEvent[] = [];
  const onTerminal = (e: RunTerminalEvent) => { if (e.runId === id) seen.push(e); };
  runEvents.on('run:terminal', onTerminal);
  try {
    db.endRun(id, { status: 'error', error_text: 'backbone error' });
    db.endRun(id, { status: 'done', final_output: 'narration' });
  } finally {
    runEvents.off('run:terminal', onTerminal);
  }

  assert.equal(seen.length, 1, 'exactly one terminal event per run');
  assert.equal(seen[0].status, 'error');
});

// ── THE TRANSITIONS THAT MUST STILL WORK ────────────────────────────────────
// The guard is scoped to a prior 'error' for a reason. These three are the
// legitimate promotions, and blocking any of them would resurrect the 504-row
// done+error_text contradiction that run-error-text-integrity.test.ts covers.

test("a falsely-'dropped' run that completes STILL promotes to done and clears its reason", () => {
  // The stale-heartbeat sweep / restart reconcile wrote the row off; the run was
  // in fact alive and finished. This is recovery, not a contradiction.
  const id = seedRun('dropped', db.RESTART_RECONCILE_REASON);
  db.endRun(id, { status: 'done', final_output: 'the real answer' });

  const row = rowOf(id);
  assert.equal(row.status, 'done', "'dropped' must still promote — it is not a loop-reported verdict");
  assert.equal(row.error_text, null, 'and the stale drop reason must still be cleared');
});

test("a user-'stopped' run that completes STILL promotes to done", () => {
  const id = seedRun('stopped', 'user requested stop');
  db.endRun(id, { status: 'done', final_output: 'finished anyway' });

  assert.equal(rowOf(id).status, 'done');
});

test('an ordinary running -> done finish is untouched', () => {
  const id = seedRun('running', null);
  db.endRun(id, { status: 'done', final_output: 'a real answer' });

  const row = rowOf(id);
  assert.equal(row.status, 'done');
  assert.equal(row.error_text, null);
  assert.equal(row.final_output, 'a real answer');
});

test('an explicit error_text opts out of the guard — a deliberate verdict still wins', () => {
  // A caller passing error_text is making a statement about THIS run's outcome
  // rather than blind-stamping a default, so it is allowed to overrule. The
  // explicit-value-always-wins rule from the error_text guard, kept consistent.
  const id = seedRun('running', null);
  db.endRun(id, { status: 'error', error_text: 'first verdict' });
  db.endRun(id, { status: 'done', final_output: 'recovered', error_text: null });

  const row = rowOf(id);
  assert.equal(row.status, 'done', 'an explicit error_text marks a deliberate caller');
  assert.equal(row.error_text, null);
});

test('a prior error re-stamped as error stays error (idempotent, no downgrade needed)', () => {
  const id = seedRun('error', 'first');
  db.endRun(id, { status: 'error', error_text: 'second' });

  const row = rowOf(id);
  assert.equal(row.status, 'error');
  assert.equal(row.error_text, 'second');
});

// ── SOURCE GUARDS: the alfred.ts failure branch ─────────────────────────────
// Structural claims about a branch ~500 lines inside chatStream(). See the
// header for why these are source assertions rather than behavioural ones.

const ALFRED = path.join(__dirname, '..', 'agent', 'alfred.ts');

/**
 * Isolate the backbone failure branch: from the `} else {` that follows the
 * success branch's finalizeBackboneTurn call, up to the Langfuse NOTE that
 * closes the block. Anchored on code, never on comment prose — a previous guard
 * in this repo matched its own explanatory comment and passed vacuously.
 *
 * ANCHOR DELIBERATELY LOOSE. It was `const failReason = result.error ?? `,
 * which pinned the ASSIGNED EXPRESSION as well as the declaration — so when
 * that expression was wrapped in boundErrorText() (an unrelated, purely
 * cosmetic change to the same line) all three guards below failed with
 * "anchor not found" rather than with anything about the behaviour they exist
 * to protect. A locator that breaks on edits it does not care about trains
 * whoever hits it to edit the test, which is how a real guard gets weakened.
 *
 * `const failReason = ` is unique in this file and names only the declaration,
 * so it survives any change to the right-hand side. The THREE assertions below
 * are untouched — only the locator was widened.
 */
function backboneFailureBranch(): string {
  const src = readFileSync(ALFRED, 'utf8');
  const start = src.indexOf('const failReason = ');
  assert.notEqual(start, -1, 'backbone failure branch not found — did the anchor move?');
  const end = src.indexOf('// NOTE: Langfuse tracing is still not wired', start);
  assert.notEqual(end, -1, 'end anchor not found — did the block move?');
  assert.ok(end > start, 'anchors out of order');
  return src.slice(start, end);
}

test('the backbone failure branch does NOT delete the user message', () => {
  // The erasure itself. This is the single assertion that would have caught the
  // production incident.
  const branch = backboneFailureBranch();
  assert.ok(
    !/deleteLastUserMessage/.test(branch),
    'a failed turn must not delete the user\'s request',
  );
});

test('alfred.ts no longer imports deleteLastUserMessage at all', () => {
  // Stronger than the branch check and cheap: with no import, the erasure
  // cannot be reintroduced anywhere in this file without a visible edit to the
  // import list. (db.ts still exports it — mcp-backed-agent.ts is a separate
  // path with its own ownership rules and is out of scope here.)
  const src = readFileSync(ALFRED, 'utf8');
  assert.ok(
    !/deleteLastUserMessage/.test(src),
    'alfred.ts must not reference deleteLastUserMessage',
  );
});

test('the failure branch persists a visible assistant turn', () => {
  // This is what keeps history alternating WITHOUT deleting the user row, and
  // what lets the next turn see that this one failed instead of inferring the
  // request was never made.
  const branch = backboneFailureBranch();
  assert.ok(
    /saveMessage\(\s*sessionId\s*,\s*'assistant'/.test(branch),
    'the failure must be persisted as the assistant turn',
  );
  assert.ok(
    /history\.push\(\s*\{\s*role:\s*'assistant'/.test(branch),
    'live in-memory history must stay alternating too, not just the DB',
  );
  assert.ok(
    /onChunk\(/.test(branch),
    'the failure must reach the user live, not only the transcript',
  );
});

test('the failure branch records the run error UNCONDITIONALLY, not gated on ownsRun', () => {
  // The original gate is why this was invisible: the dashboard route always
  // passes a runId, so `if (ownsRun)` made the error write dead code on every
  // route-driven turn.
  const branch = backboneFailureBranch();
  const endRunCall = /endRun\(\s*activeRunId\s*,\s*\{\s*status:\s*'error'/.exec(branch);
  assert.ok(endRunCall, 'the failure branch must record an error status on the run');
  // Assert on the statement itself rather than the branch as a whole: `ownsRun`
  // may legitimately appear elsewhere nearby, and a whole-branch scan would then
  // pass or fail for the wrong reason.
  const lineStart = branch.lastIndexOf('\n', endRunCall.index) + 1;
  const stmt = branch.slice(lineStart, endRunCall.index + endRunCall[0].length);
  assert.ok(
    !/\bownsRun\b/.test(stmt),
    `the error write must not be gated on ownsRun — got: ${stmt.trim()}`,
  );
});

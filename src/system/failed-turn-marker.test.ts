/* failed-turn-marker.test.ts — guards the failed-turn transcript marker.
 *
 * Run: npx tsx --test src/system/failed-turn-marker.test.ts
 *
 * WHY THIS FILE EXISTS
 *
 * A turn that dies produces no assistant message. The user's request stays in
 * `messages` with nothing after it, so the agent's NEXT turn cannot distinguish
 * "I was asked this and the attempt died" from "I was never asked this". A
 * follow-up like "did you finish it" then resolves "it" to the most recent topic
 * the agent ACTUALLY answered — a different, earlier request — and the agent
 * confidently reports on the wrong task.
 *
 * Measured live 2026-10-16 on agent Asagi, session 9bf1541b: instruction given
 * at 18:01:10Z, run fd9f2fcf aborted ('Claude Code process aborted by user'), and
 * at 18:58:55Z the follow-up "where you able to fininsh it" was answered with a
 * 2-day-old hardware-audit topic. The transcript shows two user messages
 * back-to-back with no assistant row between them — twice that afternoon,
 * because the retry aborted the same way.
 *
 * THE DEFECT THIS REPLACES: run-delivery.ts persisted an interrupted notice, but
 * ONLY on its non-Discord branch. The Discord branch posts to the channel and
 * returns without touching `messages`; discord-placeholder-monitor.ts (the second
 * Discord delivery path) likewise. Worse, the monitor sets delivered=1 at start
 * specifically so deliverRun() bails — so on the common Discord path NEITHER
 * writer ran. Measured over 30 days: 90 failed Discord-origin runs, 0 persisted
 * notices. Delivery is conditional on the user's surface; the transcript
 * obligation is not, which is why the write now lives in the run lifecycle.
 *
 * THE TRAP, guarded by test 7: do NOT put partial_output in the marker. Streamed
 * progress narration reads as a result ("Found it —", "got both checks done") and
 * is exactly what misled the agent above. The user already saw it on Discord.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` points DB_PATH at the production database and every spawned
 * shell inherits it, so a `??` here would run this file against real data.
 */
process.env.DB_PATH = '/tmp/failed-turn-marker.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `failed-turn-marker.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}. This test writes and unlinks its DB.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

type DbMod = typeof import('../db');
let db: DbMod;

const AGENT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

/** Fresh session + run, both wired to AGENT_ID. */
function newRun(userMessage = 'test the abliterated qwen model on the 3070') {
  const sessionId = db.createSession(AGENT_ID, 'marker test', 'test', 'user');
  const runId = db.startRun({
    origin:            'discord',
    sessionId,
    initiatingAgentId: AGENT_ID,
    userMessage,
  });
  db.saveMessage(sessionId, 'user', userMessage, AGENT_ID);
  return { sessionId, runId };
}

function assistantRows(sessionId: string) {
  return db.getSessionMessages(sessionId).filter(m => m.role === 'assistant');
}

function markers(sessionId: string) {
  return assistantRows(sessionId).filter(m => /turn failed before I could answer/i.test(m.content));
}

before(async () => {
  try { unlinkSync(process.env.DB_PATH!); } catch { /* first run */ }
  db = await import('../db');
  // sessions.agent_id references agents(id); create the row directly so the
  // test does not depend on the agent-seeding path.
  db.getDb().prepare(
    `INSERT OR IGNORE INTO agents (id, name, role, description, system_prompt)
     VALUES (?, 'MarkerTest', 'specialist', 'test agent', 'test')`,
  ).run(AGENT_ID);
});

/* ────────────────────────── behaviour ────────────────────────── */

test('1. endRun(error) writes exactly one transcript marker', () => {
  const { sessionId, runId } = newRun();
  assert.equal(markers(sessionId).length, 0, 'no marker before the run ends');

  db.endRun(runId, { status: 'error', error_text: 'Claude Code process aborted by user' });

  const found = markers(sessionId);
  assert.equal(found.length, 1, 'exactly one marker after a failed run');
  assert.equal(found[0].role, 'assistant', 'marker must occupy the assistant slot');
});

test('2. a second endRun(error) does not write a second marker (exactly-once)', () => {
  const { sessionId, runId } = newRun();
  db.endRun(runId, { status: 'error', error_text: 'first failure' });
  db.endRun(runId, { status: 'error', error_text: 'second failure' });
  db.endRun(runId, { status: 'error', error_text: 'third failure' });

  assert.equal(markers(sessionId).length, 1, 'the claim must suppress repeat writes');
});

test('3. the done-over-error downgrade does not add a second marker', () => {
  // The dashboard route calls endRun(status:'done') unconditionally after the
  // agent call returns. db.ts downgrades that back to 'error'. That second pass
  // must not re-mark: the original endRun(error) already wrote the marker.
  const { sessionId, runId } = newRun();
  db.endRun(runId, { status: 'error', error_text: 'loop reported failure' });
  db.endRun(runId, { status: 'done', final_output: 'blind success stamp' });

  assert.equal(markers(sessionId).length, 1, 'downgraded call must not double-mark');
  const row = db.getRun(runId);
  assert.equal(row?.status, 'error', 'the downgrade guard itself must still hold');
});

test('4. markRunDropped writes a marker (the restart-killed-turn case)', () => {
  const { sessionId, runId } = newRun();
  db.markRunDropped(runId, 'stale heartbeat — process restarted');

  const found = markers(sessionId);
  assert.equal(found.length, 1, 'a dropped run also leaves the request unanswered');
  assert.match(found[0].content, /stale heartbeat/, 'reason should carry through');
});

test('5. a successful run writes NO marker', () => {
  const { sessionId, runId } = newRun();
  db.endRun(runId, { status: 'done', final_output: 'here is your answer' });
  assert.equal(markers(sessionId).length, 0, 'done must never be marked as failed');
});

test('6. a user-stopped run writes NO marker', () => {
  // The user stopped it deliberately — they know. run-delivery skips posting for
  // 'stopped' for the same reason; the transcript should agree.
  const { sessionId, runId } = newRun();
  db.endRun(runId, { status: 'stopped', error_text: 'user requested stop' });
  assert.equal(markers(sessionId).length, 0, 'stopped is not a failure to report');
});

test('7. the marker does NOT echo partial_output (anti-narration invariant)', () => {
  // THE TRAP. Confident progress prose reads as a result and is what made the
  // agent recap the wrong topic. The user already saw it on Discord.
  const { sessionId, runId } = newRun();
  const narration = 'Found it — got both checks done, Blender is hogging the 3070 VRAM';
  db.getDb().prepare('UPDATE runs SET partial_output = ? WHERE id = ?').run(narration, runId);

  db.endRun(runId, { status: 'error', error_text: 'aborted' });

  const found = markers(sessionId);
  assert.equal(found.length, 1);
  assert.ok(
    !found[0].content.includes(narration),
    'marker must not carry streamed narration into the transcript',
  );
  assert.ok(
    !/Blender|both checks done/i.test(found[0].content),
    'no fragment of the partial output may appear',
  );
});

test('8. the marker states the request was not fulfilled and anchors the reference', () => {
  // This wording is the actual fix: it tells the next turn how to resolve "it".
  const { sessionId, runId } = newRun();
  db.endRun(runId, { status: 'error', error_text: 'aborted' });
  const content = markers(sessionId)[0].content;

  assert.match(content, /NOT fulfilled/, 'must say the request was not fulfilled');
  assert.match(content, /no conclusions were reached/i, 'must deny having reached conclusions');
  assert.match(content, /not any earlier topic/i, 'must forbid resolving to an earlier topic');
});

test('9. the marker is attributed to the initiating agent', () => {
  const { sessionId, runId } = newRun();
  db.endRun(runId, { status: 'error', error_text: 'aborted' });
  assert.equal(
    markers(sessionId)[0].agent_id, AGENT_ID,
    'in a multi-agent session the marker must belong to the agent that failed',
  );
});

test('10. a run with no session does not throw and still consumes its claim', () => {
  const runId = db.startRun({ origin: 'discord', sessionId: null, userMessage: 'background work' });
  assert.doesNotThrow(() => db.endRun(runId, { status: 'error', error_text: 'boom' }));
  const row = db.getDb().prepare('SELECT failure_marked FROM runs WHERE id = ?').get(runId) as
    { failure_marked: number } | undefined;
  assert.equal(
    row?.failure_marked, 1,
    'the claim must be taken even with no transcript, so a later call cannot write nowhere',
  );
});

test('11. the long-reason case is bounded, not unbounded', () => {
  const { sessionId, runId } = newRun();
  db.endRun(runId, { status: 'error', error_text: 'E'.repeat(5000) });
  const content = markers(sessionId)[0].content;
  assert.ok(content.length < 1200, `marker should stay bounded, got ${content.length} chars`);
});

test('12. alternation is restored — no two user rows left adjacent', () => {
  // The observable symptom in session 9bf1541b. After a failed turn plus the
  // user's follow-up, the transcript must not read [user, user].
  const { sessionId, runId } = newRun('instruction A');
  db.endRun(runId, { status: 'error', error_text: 'aborted' });
  db.saveMessage(sessionId, 'user', 'were you able to finish it', AGENT_ID);

  const roles = db.getSessionMessages(sessionId).map(m => m.role);
  const adjacent = roles.some((r, i) => i > 0 && r === 'user' && roles[i - 1] === 'user');
  assert.ok(!adjacent, `expected no adjacent user rows, got ${roles.join(',')}`);
});

/* ───────────────────────── source guards ───────────────────────── */
/* The behaviour above proves the marker works where it is wired. These prove it
 * stays wired, and that the redundant writer is not reinstated — a regression
 * there is silent by construction: delivery still succeeds, the user still sees
 * the notice, and only the transcript (which nothing asserts on) goes empty. */

const SRC_DIR = join(__dirname, '..');
const dbSrc       = readFileSync(join(SRC_DIR, 'db.ts'), 'utf8');
const deliverySrc = readFileSync(join(SRC_DIR, 'system/run-delivery.ts'), 'utf8');

test('13. endRun wires the marker on the error path', () => {
  const start = dbSrc.indexOf('export function endRun(');
  assert.ok(start > 0, 'endRun must exist');
  const body = dbSrc.slice(start, start + 9000);
  assert.match(
    body, /finalStatus === 'error'[\s\S]{0,120}recordFailedTurnMarker\(/,
    'endRun must call recordFailedTurnMarker when it writes an error status',
  );
});

test('14. markRunDropped wires the marker inside its exactly-once guard', () => {
  const start = dbSrc.indexOf('export function markRunDropped(');
  assert.ok(start > 0, 'markRunDropped must exist');
  const body = dbSrc.slice(start, start + 2500);
  const changesAt = body.indexOf('res.changes > 0');
  const callAt    = body.indexOf('recordFailedTurnMarker(');
  assert.ok(callAt > 0, 'markRunDropped must call recordFailedTurnMarker');
  assert.ok(
    changesAt > 0 && callAt > changesAt,
    'the call must sit inside the changes>0 guard, not before it — otherwise a ' +
    'no-op drop on an already-terminal run would still mark the transcript',
  );
});

test('15. the claim is conditional — an unconditional UPDATE breaks exactly-once', () => {
  const start = dbSrc.indexOf('export function recordFailedTurnMarker(');
  assert.ok(start > 0, 'recordFailedTurnMarker must exist');
  const body = dbSrc.slice(start, start + 3500);
  assert.match(
    body, /UPDATE runs SET failure_marked = 1 WHERE id = \? AND failure_marked = 0/,
    'the claim must be guarded on failure_marked = 0',
  );
  assert.match(
    body, /claim\.changes === 0[\s\S]{0,40}return/,
    'a lost claim must return without writing',
  );
});

test('16. run-delivery must not persist its own notice (no double-write)', () => {
  assert.ok(
    !/saveMessage\(/.test(deliverySrc),
    'run-delivery must not write messages — the lifecycle marker owns that write. ' +
    'Reinstating it double-writes for dashboard runs and was the original bug for ' +
    'every other origin.',
  );
});

test('17. the failure_marked column is migrated', () => {
  assert.match(
    dbSrc, /ALTER TABLE runs ADD COLUMN failure_marked INTEGER NOT NULL DEFAULT 0/,
    'the claim column must be created at init or every claim silently throws',
  );
});

test('18. the column actually EXISTS at runtime on a fresh database', () => {
  // Guard 17 is not sufficient and this test is why. The ALTER above really is
  // in the source — but the v3.2 runs_v2 rebuild fires on a FRESH install (its
  // initial CREATE lacks 'paused', so the guard passes) and its INSERT..SELECT
  // has an explicit column list, which silently dropped the ALTER-only column.
  // Measured 2026-10-16: guard 17 passed while every claim threw 'no such
  // column: failure_marked' and was swallowed by the fail-safe catch — i.e. the
  // feature was completely inert with a green source test. A source grep cannot
  // see what a later migration destroys; only a live PRAGMA can.
  const cols = db.getDb().prepare('PRAGMA table_info(runs)').all() as { name: string }[];
  assert.ok(
    cols.some(c => c.name === 'failure_marked'),
    'runs.failure_marked missing at runtime — a later migration is dropping it',
  );
});

test('19. the rebuild mirrors the column so fresh installs keep it', () => {
  const start = dbSrc.indexOf('CREATE TABLE runs_v2');
  assert.ok(start > 0, 'the runs_v2 rebuild must exist');
  const body = dbSrc.slice(start, start + 3000);
  assert.match(
    body, /failure_marked\s+INTEGER NOT NULL DEFAULT 0/,
    'runs_v2 CREATE must declare failure_marked, or fresh installs lose it',
  );
  const insertAt = body.indexOf('INSERT INTO runs_v2');
  assert.ok(insertAt > 0, 'the rebuild must copy rows forward');
  assert.match(
    body.slice(insertAt), /notify_attempts,[\s\S]{0,400}\n\s*0\n/,
    'the INSERT..SELECT must supply a value for failure_marked, or the rebuild ' +
    'throws on a column-count mismatch',
  );
});

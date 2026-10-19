/**
 * runs.error_text integrity — regression guards.
 *
 * THE BUG THIS EXISTS FOR: endRun() only touched error_text when the caller
 * explicitly supplied one. So the sequence
 *     (1) a non-clean writer stamps a reason  — restart reconcile,
 *         stale-heartbeat drop, or /api/chat/stop's raw UPDATE
 *     (2) the run turns out to be alive and finishes normally
 *     (3) endRun(status:'done') lands with no error_text
 * left the row at status='done' AND error_text='interrupted: server restarted'
 * forever — a successful run that reads as a failed one.
 *
 * Measured on production: 567 rows carried the contradiction (504 restart
 * reconcile, 37 stale-heartbeat, 19 user-stop, 7 grace-period). No caller in
 * the tree ever pairs error_text with a non-error status, so 'done' +
 * error_text is ALWAYS stale rather than sometimes meaningful.
 *
 * Runs against a throwaway DB — same unconditional-DB_PATH + hard-refusal
 * pattern as run-steps.test.ts (2026-09-25 data-loss incident): a conditional
 * assignment would let an inherited .env DB_PATH point this at production.
 */
process.env.DB_PATH = '/tmp/run-error-text-integrity.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`run-error-text-integrity.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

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
  db.getDb().prepare(`INSERT OR IGNORE INTO sessions (id, title) VALUES ('sess-1', 'errtext-test')`).run();
});

/** Insert a terminal-or-live run carrying a pre-existing error_text. */
function seedRun(status: string, errorText: string | null): string {
  const id = randomUUID();
  db.getDb().prepare(`
    INSERT INTO runs (id, session_id, origin, user_message, status, error_text, started_at)
    VALUES (?, 'sess-1', 'discord', 'test', ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now','-600 seconds'))
  `).run(id, status, errorText);
  return id;
}

function rowOf(id: string) {
  return db.getDb().prepare('SELECT status, error_text, final_output FROM runs WHERE id = ?').get(id) as
    { status: string; error_text: string | null; final_output: string | null };
}

// ── THE CORE BUG ────────────────────────────────────────────────────────────

test('a falsely-dropped run that completes clears its stale error_text — the 504-row bug', () => {
  // Exactly the production sequence: restart reconcile stamped the row, the run
  // was actually alive, and it finished normally.
  const id = seedRun('dropped', db.RESTART_RECONCILE_REASON);
  db.endRun(id, { status: 'done', final_output: 'the real answer' });
  const row = rowOf(id);
  assert.equal(row.status, 'done');
  assert.equal(row.error_text, null, 'a successful run must not claim an error');
  assert.equal(row.final_output, 'the real answer');
});

test('the clear also fires on the implicit default status (caller omits status entirely)', () => {
  // Most endRun callers on the happy path pass no status at all. If the clear
  // keyed off patch.status instead of the derived finalStatus, this row would
  // land at status='done' with the stale text still attached.
  const id = seedRun('dropped', db.RESTART_RECONCILE_REASON);
  db.endRun(id, { final_output: 'ok' });
  const row = rowOf(id);
  assert.equal(row.status, 'done', 'omitted status must still default to done');
  assert.equal(row.error_text, null);
});

test('a stale-heartbeat drop reason is cleared the same way', () => {
  const id = seedRun('dropped', 'heartbeat stale 180000ms');
  db.endRun(id, { status: 'done' });
  assert.equal(rowOf(id).error_text, null);
});

test("a user-stop reason is cleared when the run completes anyway", () => {
  // /api/chat/stop writes 'user requested stop' by raw SQL. If the turn lands
  // before the stop takes effect, status='done' is the truth and the stop note
  // is misleading.
  const id = seedRun('stopped', 'user requested stop');
  db.endRun(id, { status: 'done' });
  assert.equal(rowOf(id).error_text, null);
});

// ── EXPLICIT CALLER INTENT WINS ─────────────────────────────────────────────

test('an explicit error_text is written even on a clean terminal', () => {
  const id = seedRun('running', null);
  db.endRun(id, { status: 'done', error_text: 'partial degradation worth recording' });
  assert.equal(rowOf(id).error_text, 'partial degradation worth recording',
    'the clear must not stomp a value the caller deliberately passed');
});

test('an explicit null is honoured on a non-clean terminal too', () => {
  const id = seedRun('dropped', 'something old');
  db.endRun(id, { status: 'error', error_text: null });
  assert.equal(rowOf(id).error_text, null);
});

// ── SCOPING: NON-CLEAN TERMINALS MUST KEEP THEIR DIAGNOSTIC ─────────────────

test('status=error with no explicit error_text PRESERVES the earlier reason', () => {
  // Blanket-clearing on every endRun would destroy the only diagnostic a
  // failed run has whenever the failing caller forgot to pass one.
  const id = seedRun('dropped', 'heartbeat stale 180000ms');
  db.endRun(id, { status: 'error' });
  const row = rowOf(id);
  assert.equal(row.status, 'error');
  assert.equal(row.error_text, 'heartbeat stale 180000ms', 'a failed run must keep its reason');
});

test('status=stopped with no explicit error_text PRESERVES the earlier reason', () => {
  const id = seedRun('stopped', 'user requested stop');
  db.endRun(id, { status: 'stopped' });
  assert.equal(rowOf(id).error_text, 'user requested stop');
});

test('status=dropped with no explicit error_text PRESERVES the earlier reason', () => {
  const id = seedRun('dropped', db.RESTART_RECONCILE_REASON);
  db.endRun(id, { status: 'dropped' });
  assert.equal(rowOf(id).error_text, db.RESTART_RECONCILE_REASON);
});

test('status=paused (not terminal) PRESERVES the earlier reason', () => {
  const id = seedRun('running', 'some prior note');
  db.endRun(id, { status: 'paused' });
  const row = rowOf(id);
  assert.equal(row.status, 'paused');
  assert.equal(row.error_text, 'some prior note');
});

// ── HISTORICAL BACKFILL (runMigrations) ─────────────────────────────────────

test('runMigrations clears stale error_text from already-done rows', () => {
  // These rows predate the endRun guard, so no endRun call will ever revisit
  // them — only the migration can repair them.
  const a = seedRun('done', db.RESTART_RECONCILE_REASON);
  const b = seedRun('done', 'heartbeat stale 180000ms');
  db.runMigrations(db.getDb());
  assert.equal(rowOf(a).error_text, null);
  assert.equal(rowOf(b).error_text, null);
});

test('runMigrations does NOT touch non-done rows', () => {
  // The migration must repair the contradiction, not erase legitimate failure
  // records. A 'dropped'/'error' row carrying a reason is correct, not stale.
  const dropped = seedRun('dropped', db.RESTART_RECONCILE_REASON);
  const errored = seedRun('error', 'gateway model_not_found: k9');
  const stopped = seedRun('stopped', 'user requested stop');
  const running = seedRun('running', 'in-flight note');
  db.runMigrations(db.getDb());
  assert.equal(rowOf(dropped).error_text, db.RESTART_RECONCILE_REASON);
  assert.equal(rowOf(errored).error_text, 'gateway model_not_found: k9');
  assert.equal(rowOf(stopped).error_text, 'user requested stop');
  assert.equal(rowOf(running).error_text, 'in-flight note');
});

test('runMigrations is idempotent — a second pass changes nothing', () => {
  const id = seedRun('done', db.RESTART_RECONCILE_REASON);
  db.runMigrations(db.getDb());
  assert.equal(rowOf(id).error_text, null);
  db.runMigrations(db.getDb());
  assert.equal(rowOf(id).error_text, null);
});

// ── THE INVARIANT ───────────────────────────────────────────────────────────

test('after any endRun, no run in the DB is both done and carrying error_text', () => {
  // The whole point, stated as the invariant rather than as a sequence.
  const n = (db.getDb().prepare(
    `SELECT COUNT(*) c FROM runs WHERE status = 'done' AND error_text IS NOT NULL`,
  ).get() as { c: number }).c;
  assert.equal(n, 0, 'status=done implies error_text IS NULL');
});

// ── STRUCTURAL GUARDS ───────────────────────────────────────────────────────

function dbSource(): string {
  return readFileSync(path.join(__dirname, '..', 'db.ts'), 'utf8');
}
/** Executable lines only — comments quote the very patterns being guarded. */
function codeLines(src: string): string {
  return src.split('\n')
    .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');
}

test('[structural] endRun derives finalStatus ONCE, before building the UPDATE', () => {
  // The clear and the event emit must agree about what status was written. Two
  // independent `patch.status ?? 'done'` derivations is how they drift.
  const code = codeLines(dbSource());
  const derivations = (code.match(/patch\.status \?\? 'done'/g) ?? []).length;
  assert.equal(derivations, 1, `expected exactly one finalStatus derivation, found ${derivations}`);
  assert.ok(!/sets\.push\("status = 'done'"\)/.test(code),
    'the literal status default must be gone — status is now a bound param off finalStatus');
});

test('[structural] the error_text clear is scoped to the clean terminal only', () => {
  const code = codeLines(dbSource());
  assert.ok(/finalStatus === 'done'[\s\S]{0,400}?error_text = NULL/.test(code),
    "the 'error_text = NULL' clause must sit behind a finalStatus === 'done' check");
  assert.ok(!/^\s*sets\.push\('error_text = NULL'\);\s*$/m.test(
    code.replace(/\} else if \(finalStatus === 'done'\) \{[\s\S]*?\n  \}/, ''),
  ), 'there must be no unconditional error_text clear');
});

test('[structural] the backfill is scoped to done rows, not all rows', () => {
  const code = codeLines(dbSource());
  assert.ok(/UPDATE runs SET error_text = NULL WHERE status = 'done' AND error_text IS NOT NULL/.test(code),
    'the backfill must filter on status=done — an unscoped clear would erase real failure records');
});

// ───────────────── error_text is BOUNDED at the single writer ──────────────

test('BOUNDED: endRun clips a pathological error_text — measured max was 43,795 chars', () => {
  // endRun is the only writer of runs.error_text, so bounding here is what makes
  // the guarantee complete: the agentBus 'error' emit, the /api/chat/resume
  // snapshot relay and the reconnect poll all read this value back. Patching
  // those three readers instead would leave the next reader unguarded.
  const id = seedRun('running', null);
  const huge = `500 litellm.InternalServerError: parse error at line 1, column 23977: ${'3443445-34554-'.repeat(2000)}`;
  assert.ok(huge.length > 20000, 'fixture must reproduce the real scale');

  db.endRun(id, { status: 'error', error_text: huge });
  const r = rowOf(id);
  assert.equal(r.status, 'error');
  assert.ok(r.error_text!.length < 1000, `must be bounded, got ${r.error_text!.length}`);
  // Head-preserving: the diagnosis must survive the clip.
  assert.match(r.error_text!, /parse error at line 1, column 23977/);
  assert.match(r.error_text!, /truncated \d+ chars/);
});

test('BOUNDED: a normal-length error is stored byte-identical', () => {
  // 97.7% of real values are <=200 chars (measured 1137/1164). The bound must be
  // invisible for them, or it degrades every ordinary failure to fix a rare one.
  const id = seedRun('running', null);
  const normal = 'Claude CLI returned 429 rate limit';
  db.endRun(id, { status: 'error', error_text: normal });
  assert.equal(rowOf(id).error_text, normal, 'an ordinary error must not be rewritten at all');
});

test('BOUNDED: null and undefined survive as themselves, NOT as empty string', () => {
  // The trap: boundErrorText(null) returns ''. Writing '' would satisfy
  // "error_text IS NOT NULL" and so reintroduce the done+error_text
  // contradiction this whole file exists to prevent — while looking bounded.
  const cleared = seedRun('running', 'stale reason');
  db.endRun(cleared, { status: 'error', error_text: null });
  assert.equal(rowOf(cleared).error_text, null, 'explicit null must clear to NULL, not to \'\'');

  const untouched = seedRun('running', 'pre-existing reason');
  db.endRun(untouched, { status: 'error' });               // no error_text key at all
  assert.equal(rowOf(untouched).error_text, 'pre-existing reason',
    'omitting the key must leave the column alone');
});

test('BOUNDED: the done-means-success clear still wins over the bound', () => {
  // Ordering guard. The clear and the bound both touch this column; if the bound
  // ran after the clear it would resurrect a cleared value.
  const id = seedRun('running', 'interrupted: server restarted');
  db.endRun(id, { status: 'done', final_output: 'ok' });
  const r = rowOf(id);
  assert.equal(r.status, 'done');
  assert.equal(r.error_text, null, 'a clean finish must still clear a stale reason');
});

test('STRUCTURAL: endRun bounds at the write, and its readers inherit it', () => {
  const src = readFileSync(path.join(__dirname, '..', 'db.ts'), 'utf8');
  const code = src.split('\n')
    .filter(l => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
    .join('\n');
  assert.match(code, /const boundedErrorText\s*=/, 'endRun must derive a bounded value');
  assert.match(code, /params\.push\(boundedErrorText\)/, 'the SQL write must use it');
  assert.match(code, /message: boundedErrorText \?\?/, 'the agentBus emit must use it too');
  // The raw value must not reach either of those two.
  assert.doesNotMatch(code, /params\.push\(patch\.error_text\)/, 'raw value must not be written');
  assert.doesNotMatch(code, /message: patch\.error_text \?\?/, 'raw value must not be emitted');
  // recordFailedTurnMarker is the deliberate exception — it applies its own
  // tighter 200 bound and wants the true length for its truncation count.
  assert.match(code, /recordFailedTurnMarker\(runId, patch\.error_text \?\? null\)/,
    'the marker path keeps the raw value on purpose');
});

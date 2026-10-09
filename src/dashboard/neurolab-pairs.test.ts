/* neurolab-pairs.test.ts — guards per-conversation truth in Conversations cells.
 *
 * Run: npx tsx --test src/dashboard/neurolab-pairs.test.ts
 *
 * THE BUG THIS PROTECTS AGAINST
 *
 * A pair cell rendered each agent's agent-GLOBAL activity headline. An agent
 * that messaged three peers therefore produced three cells carrying the
 * IDENTICAL bubble — reading as "this one tool call went to all three" when in
 * fact three different messages went to three different agents. Observed in
 * production 2026-10-09: Rem sent 5 messages to 4 peers inside one 15-minute
 * window with 5 distinct contents, and the floor drew the same `Bash` command
 * in every cell.
 *
 * The fix serves the MESSAGE per cell. A run/lane join cannot substitute:
 * session_id identifies the SENDER'S TURN, not the conversation — 87 of 199
 * sessions span more than one recipient (one spans 16) and all five of Rem's
 * messages share a single session_id, so joining on it fans one lane across
 * every cell and reproduces the bug exactly.
 *
 * SECOND BUG: `response` is a SHARED column. 'failed' rows store an
 * infrastructure string in it — all 86 measured, reading "Claude CLI returned
 * 429 (rate limit)", "Claude Code process aborted by user", "Hand-off to X
 * produced no recoverable peer output". Served as one nullable field, the floor
 * renders a rate-limit notice in the same style as something an agent said.
 * Status discriminates cleanly (0 responded rows carry hand-off error text), so
 * the split happens server-side where a renderer cannot undo it.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` points DB_PATH at the production database and every spawned
 * shell inherits it, so a `??` here would run this file against real data.
 */
process.env.DB_PATH = '/tmp/neurolab-pairs.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `neurolab-pairs.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, ` +
    `got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import path from 'node:path';

type ActivityMod = typeof import('./neurolab-activity');
let mod: ActivityMod;

/** The fan-out sender: one agent, three peers, three different asks. */
const FAN = 'agent-fanout';
const PEER_A = 'agent-peer-a';
const PEER_B = 'agent-peer-b';
const PEER_C = 'agent-peer-c';
/** Outcome fixtures: a real reply, an infrastructure failure, and no answer. */
const OUT = 'agent-outcomes';
const OUT_OK = 'agent-out-ok';
const OUT_FAIL = 'agent-out-fail';
const OUT_WAIT = 'agent-out-wait';
/** Redaction fixtures. */
const SEC = 'agent-secrets';
const SEC_PEER = 'agent-sec-peer';

/**
 * A key placed so that CLIPPING FIRST would sever it below its pattern's
 * minimum length. `sk-` needs 12+ trailing chars to match; clipping to
 * PAIR_MSG_MAX (160) leaves only 8, so a clip-then-redact implementation
 * emits a recognisable partial key and matches nothing. This is the only
 * arrangement where the two orderings differ — a secret near the START is
 * redacted either way, so it would pass against the broken order.
 *
 * The space before `sk-` is load-bearing, not formatting. The pattern is
 * `\b`-anchored, and `\b` needs a non-word character to its left: glued
 * directly to the padding ("yyysk-AAAA…") there is no boundary and NOTHING is
 * redacted in either ordering, so the test would assert nothing. That is a
 * real property of shape redaction, documented in secret-shape-redact.ts.
 */
const SEVERED_KEY = `${'y'.repeat(147)} sk-${'A'.repeat(20)}`;
/** A SHAPELESS secret: caught only by the generic key=value pattern. */
const SHAPELESS = 'password=hunter2trombone — please use it to log in';

const INFRA_ERROR = 'Claude CLI returned 429 (rate limit)';
const REAL_REPLY = 'pong — standing by';

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  const db = await import('../db');
  mod = await import('./neurolab-activity');
  const conn = db.getDb();
  conn.pragma('foreign_keys = OFF');

  let seq = 0;
  const msg = (
    fromId: string, toId: string, content: string,
    status: string, response: string | null, secAgo: number,
    sessionId: string | null = null,
  ) => {
    conn
      .prepare(
        `INSERT INTO agent_messages
           (id, from_agent_id, from_name, to_agent_id, to_name,
            content, response, status, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', ?))`,
      )
      .run(
        `pm-${seq++}`, fromId, `N:${fromId}`, toId, `N:${toId}`,
        content, response, status, sessionId, `-${secAgo} seconds`,
      );
  };

  // ── FAN-OUT: three peers, three DIFFERENT asks, ONE shared session. ───────
  // The shared session is the point: it is what a lane join would key on, and
  // it is identical across all three, so a lane join cannot separate them.
  msg(FAN, PEER_A, 'Please audit the backup schedule on nexus-1', 'responded', 'on it', 300, 'sess-fan');
  msg(FAN, PEER_B, 'What is the current Redis ACL state?', 'responded', 'locked', 200, 'sess-fan');
  msg(FAN, PEER_C, 'Summarise the orphaned job sweep results', 'responded', 'five swept', 100, 'sess-fan');

  // ── OUTCOMES: reply vs infrastructure failure vs still waiting. ───────────
  msg(OUT, OUT_OK, 'ping for a diagnostic check', 'responded', REAL_REPLY, 400);
  msg(OUT, OUT_FAIL, 'please produce the incident report', 'failed', INFRA_ERROR, 350);
  msg(OUT, OUT_WAIT, 'standing by for the ledger fields', 'delivered', null, 250);

  // ── REDACTION: a severed-prefix key and a shapeless key=value secret. ─────
  msg(SEC, SEC_PEER, SEVERED_KEY, 'delivered', null, 120);
  msg(SEC, SEC_PEER, SHAPELESS, 'responded', `reply also carries ${SHAPELESS}`, 60);
});

const pairsFor = (fromId: string) =>
  mod.getNeuroLabActivity(3600).pairs.filter((p) => p.fromId === fromId);

// ── 1. the bug: one sender, many peers, DISTINCT content per cell ───────────

test('a sender messaging three peers yields three cells with distinct content', () => {
  const ps = pairsFor(FAN);
  assert.equal(ps.length, 3, 'one cell per conversation');

  const contents = ps.map((p) => p.content);
  assert.equal(
    new Set(contents).size, 3,
    'each cell must carry ITS OWN message; identical content across cells is the ' +
    'agent-global-headline bug, which read as one call sent to all three peers',
  );
  // And each content must belong to the right recipient.
  const byPeer = Object.fromEntries(ps.map((p) => [p.toId, p.content]));
  assert.match(byPeer[PEER_A], /backup schedule/);
  assert.match(byPeer[PEER_B], /Redis ACL/);
  assert.match(byPeer[PEER_C], /orphaned job sweep/);
});

test('the shared session_id is NOT used to separate conversations', () => {
  const ps = pairsFor(FAN);
  // All three were seeded with one session. If a future change keys cells off
  // session, these three collapse to one — the original bug.
  assert.equal(ps.length, 3, 'three conversations in one session stay three cells');
  assert.equal(new Set(ps.map((p) => p.toId)).size, 3, 'three distinct recipients');
});

test('each cell carries a stable row id for React keying', () => {
  const ps = pairsFor(FAN);
  for (const p of ps) {
    assert.ok(p.id, 'row id must be served — an index key makes React reuse a cell for a different conversation on re-sort');
  }
  assert.equal(new Set(ps.map((p) => p.id)).size, 3, 'ids must be unique per cell');
});

// ── 2. reply vs infrastructure failure ─────────────────────────────────────

test('a real reply lands in `response` and leaves `error` null', () => {
  const p = pairsFor(OUT).find((x) => x.toId === OUT_OK);
  assert.ok(p, 'responded exchange must appear');
  assert.equal(p.response, REAL_REPLY);
  assert.equal(p.error, null);
});

test('an infrastructure failure lands in `error`, never in `response`', () => {
  const p = pairsFor(OUT).find((x) => x.toId === OUT_FAIL);
  assert.ok(p, 'failed exchange must appear');
  assert.equal(
    p.response, null,
    '"Claude CLI returned 429" is not something the peer said; serving it as a ' +
    'reply makes the floor render an infrastructure notice as speech',
  );
  assert.equal(p.error, INFRA_ERROR, 'the failure reason is still served, just labelled honestly');
});

test('an undelivered exchange reports neither a reply nor an error', () => {
  const p = pairsFor(OUT).find((x) => x.toId === OUT_WAIT);
  assert.ok(p, 'delivered-but-unanswered exchange must appear');
  assert.equal(p.response, null);
  assert.equal(p.error, null, '"no reply yet" must be distinguishable from "it failed"');
});

test('no exchange ever carries both a reply and an error', () => {
  const all = mod.getNeuroLabActivity(3600).pairs;
  const both = all.filter((p) => p.response && p.error);
  assert.equal(both.length, 0, 'the two fields are mutually exclusive by construction');
});

// ── 3. redaction happens BEFORE clipping ───────────────────────────────────

test('redaction runs before clipping, so a long message cannot sever a key', () => {
  const p = pairsFor(SEC).find((x) => x.content.startsWith('y'));
  assert.ok(p, 'the severed-key message must appear');
  assert.ok(
    !p.content.includes('sk-'),
    'clipping first severs this key below its pattern minimum, so the redactor ' +
    'matches nothing and a recognisable partial key reaches the floor',
  );
  assert.match(p.content, /API_KEY/, 'the redaction marker proves the pattern fired');
});

test('a shapeless secret is redacted in both the message and the reply', () => {
  const p = pairsFor(SEC).find((x) => x.content.startsWith('password'));
  assert.ok(p, 'the shapeless-secret message must appear');
  assert.ok(!p.content.includes('hunter2trombone'), 'generic key=value secret must be scrubbed from content');
  assert.ok(p.response, 'this fixture has a reply');
  assert.ok(!p.response.includes('hunter2trombone'), 'the REPLY is a second untrusted field and needs the same scrub');
});

// ── 4. age is computed server-side ─────────────────────────────────────────

test('age is served as a number so the client never parses a SQLite datetime', () => {
  const p = pairsFor(OUT).find((x) => x.toId === OUT_OK);
  assert.ok(p);
  assert.equal(typeof p.ageSec, 'number', 'a bare "YYYY-MM-DD HH:MM:SS" is read as LOCAL time by every JS engine');
  assert.ok(Number.isFinite(p.ageSec) && p.ageSec >= 0, 'age must never be negative or NaN');
  assert.ok(p.ageSec >= 380 && p.ageSec <= 460, `seeded 400s ago, got ${p.ageSec}`);
});

// ── 5. structural guards on the renderer ───────────────────────────────────

const JSX = readFileSync(
  path.join(__dirname, 'v2', 'src', 'page-neurolab.jsx'), 'utf8',
);

/** The pair-cell component body, so a match elsewhere cannot satisfy a guard. */
function pairCellBody(): string {
  const start = JSX.indexOf('const NLPairCell');
  assert.ok(start > 0, 'NLPairCell must exist');
  const end = JSX.indexOf('\nconst NLSection', start);
  assert.ok(end > start, 'NLPairCell body must be delimited');
  return JSX.slice(start, end);
}

test('both desks in a pair cell suppress the agent-global activity block', () => {
  const body = pairCellBody();
  const suppressed = body.match(/showActivity=\{false\}/g) || [];
  assert.equal(
    suppressed.length, 2,
    'BOTH desks must suppress it. The activity text is an agent-level claim; ' +
    'rendered inside a per-conversation cell it reads as a claim about THAT ' +
    'conversation, which is how one bubble came to appear in three cells',
  );
});

test('the pair cell renders the message, not an activity headline', () => {
  const body = pairCellBody();
  assert.match(body, /pair\.content/, 'the message is the cell subject');
  assert.match(body, /pair\.error/, 'a failure must be renderable as a failure');
});

test('a failure is styled as an error, not as speech', () => {
  // Scoped to the FAILURE BRANCH, not the whole cell. An unscoped match passes
  // on the status label's error colour alone, so stripping the error style off
  // the message line — the actual regression — would not be caught. Verified
  // by mutation: the unscoped version of this test did not fire.
  const body = pairCellBody();
  const start = body.indexOf(': failed ? (');
  assert.ok(start > 0, 'the failure branch must exist and be distinct from the reply branch');
  const end = body.indexOf(') : (', start);
  assert.ok(end > start, 'the failure branch must be delimited');
  const branch = body.slice(start, end);

  assert.match(branch, /pair\.error/, 'the failure branch renders the error text');
  assert.match(
    branch, /NL_STEP_STATUS\.error\.color/,
    'the failure line must use the error COLOUR; sharing the muted reply style ' +
    'is what dressed "429 (rate limit)" up as something an agent said',
  );
  assert.match(
    branch, /NL_STEP_STATUS\.error\.glyph/,
    'and the error GLYPH, so it does not read as an inbound "←" reply',
  );
});

test('the renderer does not parse the raw SQL timestamp', () => {
  const body = pairCellBody();
  assert.ok(
    !/new Date\(\s*pair\.at/.test(body),
    'pair.at is UTC with no zone marker — parsing it client-side shifts every ' +
    'conversation by the host offset. Use the server-computed ageSec.',
  );
  assert.match(body, /pair\.ageSec/, 'age must come from the server');
});

test('pair cells are keyed on the row id, not the array index', () => {
  // The list re-sorts by recency every poll, so an index key makes React reuse
  // a mounted cell for a DIFFERENT conversation.
  assert.match(
    JSX, /<NLPairCell key=\{p\.id/,
    'the row id must be the primary key source',
  );
});

test('no undefined helper is called from the pair cell', () => {
  // `nlPairAgo` was called but never defined — a ReferenceError at render,
  // which white-screens the whole tab rather than degrading one cell.
  const called = new Set(Array.from(JSX.matchAll(/\b(nl[A-Z]\w*)\s*\(/g), (m) => m[1]));
  for (const fn of called) {
    assert.match(
      JSX, new RegExp(`(?:function|const)\\s+${fn}\\b`),
      `${fn}() is called but never defined — a render-time ReferenceError takes down the whole tab`,
    );
  }
});

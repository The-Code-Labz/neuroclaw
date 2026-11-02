/**
 * Meta-tool retrieval tracing.
 *
 * A `search_tools` call is the observable signature of a retrieval MISS: the
 * agent wanted a capability that was not in its upfront tool offer. Before this
 * change neither search_tools nor get_tool_schema emitted a trace, so a miss was
 * indistinguishable from a direct call — the follow-up call_tool logs the INNER
 * tool name. Measured on the live store: 17,809 traced tool calls over 14 days,
 * ZERO meta-tool rows. That reads as "nobody searches" when it actually means
 * "nothing counts", which is what made per-agent core_tools_allowlist rollout
 * unjudgeable.
 *
 * Runs against a throwaway DB — same unconditional-DB_PATH + hard-refusal
 * pattern as run-steps.test.ts (2026-09-25 data-loss incident): a conditional
 * assignment would let an inherited .env DB_PATH silently point this test at
 * the production database.
 */
process.env.DB_PATH = '/tmp/meta-tool-trace.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`meta-tool-trace.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolContext } from './context';

type DbMod   = typeof import('../db');
type MetaMod = typeof import('./meta-tools');

let db: DbMod;
let meta: MetaMod;

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  db.getDb();              // force schema init
  meta = await import('./meta-tools');
});

function src(rel: string): string {
  return readFileSync(path.join(__dirname, rel), 'utf8');
}

/** agentId stays null: hive_mind.agent_id carries an FK to agents(id). */
function ctx(sessionId = 'sess-trace'): ToolContext {
  return { runId: null, sessionId, agentId: null } as unknown as ToolContext;
}

/** Read back the raw tool_call rows this test produced. */
function traced(sessionId: string): Array<{ tool: string; args: string }> {
  const rows = db.getDb().prepare(`
    SELECT metadata FROM hive_mind
    WHERE action = 'tool_call' AND session_id = ?
    ORDER BY rowid ASC
  `).all(sessionId) as Array<{ metadata: string | null }>;
  return rows.map(r => {
    const m = JSON.parse(r.metadata ?? '{}');
    return { tool: String(m.tool ?? ''), args: String(m.args ?? '') };
  });
}

// ── behavioural: the row actually lands ────────────────────────────────────
// These are the load-bearing tests. A source-regex guard proves the call is
// WRITTEN, not that it WRITES — the failure_marked incident (2026-10-31) shipped
// a correctly-coded column that a later migration silently dropped, with the
// source guard green the whole time.

test('[B1] handleSearchTools emits a tool_call trace row', async () => {
  const s = 'sess-b1';
  await meta.handleSearchTools({ query: 'ssh into a remote host', limit: 5 }, ctx(s));
  const rows = traced(s);
  assert.equal(rows.length, 1, 'expected exactly one trace row for one search');
  assert.equal(rows[0].tool, 'search_tools');
});

test('[B2] the traced args carry the QUERY — the miss is useless without knowing what was wanted', async () => {
  const s = 'sess-b2';
  await meta.handleSearchTools({ query: 'generate an anime image', limit: 3 }, ctx(s));
  const rows = traced(s);
  assert.equal(rows.length, 1);
  assert.match(rows[0].args, /generate an anime image/,
    'the query must survive into the trace preview or a miss cannot be attributed to a capability');
});

test('[B3] handleGetToolSchema emits a tool_call trace row naming the tool requested', async () => {
  const s = 'sess-b3';
  await meta.handleGetToolSchema({ name: 'bash_run' }, ctx(s));
  const rows = traced(s);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool, 'get_tool_schema');
  assert.match(rows[0].args, /bash_run/,
    'the requested tool name is the actionable datum — it says WHICH tool a tier is missing');
});

test('[B4] get_tool_schema traces even when the tool does not exist', async () => {
  // A schema lookup for a nonexistent tool is a DIFFERENT defect (stale guidance
  // or a hallucinated name). Logging after resolution would discard exactly the
  // rows that diagnose it.
  const s = 'sess-b4';
  const out = await meta.handleGetToolSchema({ name: 'totally_not_a_real_tool' }, ctx(s)) as { ok?: boolean };
  assert.equal(out.ok, false, 'precondition: this name must be unresolvable');
  const rows = traced(s);
  assert.equal(rows.length, 1, 'an unresolvable schema lookup must still be traced');
  assert.equal(rows[0].tool, 'get_tool_schema');
});

test('[B5] a full miss sequence is reconstructable: search → schema → (call)', async () => {
  const s = 'sess-b5';
  await meta.handleSearchTools({ query: 'read a file from disk' }, ctx(s));
  await meta.handleGetToolSchema({ name: 'fs_read' }, ctx(s));
  const rows = traced(s);
  assert.deepEqual(rows.map(r => r.tool), ['search_tools', 'get_tool_schema'],
    'ordered reconstruction is the whole point — one row per step, in order');
});

test('[B6] search traces are per-call, not deduplicated — N searches in a turn means N misses', async () => {
  const s = 'sess-b6';
  await meta.handleSearchTools({ query: 'first attempt' }, ctx(s));
  await meta.handleSearchTools({ query: 'second attempt' }, ctx(s));
  await meta.handleSearchTools({ query: 'third attempt' }, ctx(s));
  const rows = traced(s);
  assert.equal(rows.length, 3,
    'repeated reworded searches are the signature of a BAD retrieval result, and collapsing them hides it');
});

test('[B7] tracing never breaks the handler contract — results still return', async () => {
  const s = 'sess-b7';
  const hits = await meta.handleSearchTools({ query: 'memory', limit: 4 }, ctx(s)) as Array<{ name: string }>;
  assert.ok(Array.isArray(hits), 'search must still return its result array');
  assert.ok(hits.length > 0, 'precondition: "memory" must match at least one registered tool');
  const schema = await meta.handleGetToolSchema({ name: 'search_memory' }, ctx(s)) as { name?: string };
  assert.equal(schema.name, 'search_memory', 'schema lookup must still return the schema');
});

// ── structural: placement, which behaviour cannot see ──────────────────────

test('[S1] the trace lives INSIDE the handlers, not in dispatchMetaTool', () => {
  // claude-sdk.ts calls handleSearchTools / handleGetToolSchema DIRECTLY and
  // never passes through dispatchMetaTool. A trace in the dispatcher would be
  // green on the backbone and silently blind for every claude-cli agent — and
  // claude-cli is the plane most agents run on. This is the same reason the
  // pre-existing call_tool trace sits in handleCallTool.
  const body = src('./meta-tools.ts');

  const atSearchFn = body.indexOf('export async function handleSearchTools');
  const atSchemaFn = body.indexOf('export async function handleGetToolSchema');
  const atCallFn   = body.indexOf('export async function handleCallTool');
  const atDispatch = body.indexOf('export async function dispatchMetaTool');
  assert.ok(atSearchFn > -1 && atSchemaFn > -1 && atCallFn > -1 && atDispatch > -1,
    'precondition: all three handlers and the dispatcher must exist');

  // Each handler body = from its own declaration to the next landmark.
  const searchBody = body.slice(atSearchFn, atSchemaFn);
  const schemaBody = body.slice(atSchemaFn, atCallFn);

  assert.match(searchBody, /logToolCall\(\s*'search_tools'/,
    'handleSearchTools must emit its own trace');
  assert.match(schemaBody, /logToolCall\(\s*'get_tool_schema'/,
    'handleGetToolSchema must emit its own trace');
});

test('[S2] claude-sdk really does bypass dispatchMetaTool — the premise S1 rests on', () => {
  // If this ever becomes false, S1's reasoning is obsolete and the placement
  // argument must be re-derived rather than assumed.
  const sdk = src('./adapters/claude-sdk.ts');
  assert.match(sdk, /handleSearchTools/,  'claude-sdk must call the handler directly');
  assert.match(sdk, /handleGetToolSchema/, 'claude-sdk must call the handler directly');
  assert.doesNotMatch(sdk, /dispatchMetaTool/,
    'claude-sdk must NOT route through dispatchMetaTool — if it starts to, move the trace and delete S1');
});

test('[S3] the backbone plane reaches the same handlers via dispatchMetaTool', () => {
  // Both planes must be covered by ONE trace site. The dispatcher delegating to
  // the handlers is what makes handler-level placement sufficient rather than
  // merely sufficient-for-claude-cli.
  const body = src('./meta-tools.ts');
  const atDispatch = body.indexOf('export async function dispatchMetaTool');
  const dispatchBody = body.slice(atDispatch);
  assert.match(dispatchBody, /handleSearchTools\(/,  'dispatcher must delegate to the traced handler');
  assert.match(dispatchBody, /handleGetToolSchema\(/, 'dispatcher must delegate to the traced handler');
});

test('[S4] logToolCall itself is untouched — the Analytics top-tools chart depends on its shape', () => {
  // Deliberate scope fence. This change adds CALL SITES only. Reshaping
  // logToolCall to tag meta-tools differently would alter every existing row's
  // contract (AC7, run-steps.test.ts) for a cosmetic gain.
  const hive = src('../system/hive-mind.ts');
  assert.match(hive, /export function logToolCall\(name: string, args: unknown, ctx: ToolTraceCtx\): void/,
    'logToolCall signature must be unchanged');
});

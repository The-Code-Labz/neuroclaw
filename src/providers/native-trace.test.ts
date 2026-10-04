/**
 * Native-plane tracing — the Claude Agent SDK's own tool calls (Bash/Read/
 * Write/Edit/Grep/Glob/Task + external MCP servers) had never produced a single
 * run_steps row, because the only tracer writer was tool-middleware.ts and
 * those tools bypass it entirely.
 *
 * These run against the REAL tracer on a throwaway DB — no mocks — so seq
 * assignment, status transitions and duration are exercised for real.
 *
 * Unconditional DB_PATH + hard refusal: same pattern as run-steps.test.ts
 * (2026-09-25 data-loss incident). A conditional assignment would let an
 * inherited .env DB_PATH silently point this test at production.
 */
process.env.DB_PATH = '/tmp/native-trace.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`native-trace.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

type DbMod = typeof import('../db');
type NtMod = typeof import('./native-trace');

let db: DbMod;
let nt: NtMod;

const AGENT = 'agent-native-trace';

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  db.getDb().pragma('foreign_keys = OFF'); // no real runs/agents rows in this fixture
  nt = await import('./native-trace');
});

interface Row {
  seq: number; tool_name: string; category: string | null; status: string;
  duration_ms: number | null; input_preview: string | null; error_text: string | null;
  agent_id: string | null; output_preview: string | null;
}
function rowsForRun(runId: string): Row[] {
  return db.getDb()
    .prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY seq ASC')
    .all(runId) as Row[];
}

// ── the gap this closes ─────────────────────────────────────────────────────

test('a native SDK tool produces a run_steps span — the gap that left this plane with 0 rows', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'tu1', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{"command":"ls"}' });

  const mid = rowsForRun(runId);
  assert.equal(mid.length, 1, 'Bash must be traced — it never was before this change');
  assert.equal(mid[0].tool_name, 'Bash');
  assert.equal(mid[0].status, 'running', 'span must be open while the tool executes');
  assert.equal(mid[0].agent_id, AGENT);
  assert.match(mid[0].input_preview ?? '', /ls/, 'the command must be visible in the preview');

  assert.equal(t.settle('tu1', false, 'file-a\nfile-b', {}), true);
  const done = rowsForRun(runId);
  assert.equal(done[0].status, 'success');
  assert.ok(done[0].duration_ms !== null && done[0].duration_ms >= 0, 'duration must be measured');
});

test('in-flight is observable for the real execution window, not just after the fact', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'slow', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{"command":"sleep 600"}' });
  // Nothing settles it: this is what a long call looks like mid-flight. The
  // activity floor reads exactly this row to say "running · Nm".
  assert.equal(rowsForRun(runId)[0].status, 'running');
  assert.equal(t.openCount, 1);
});

// ── dedup: the one rule that matters ───────────────────────────────────────

test('mcp__neuroclaw__* is NOT traced here — invokeTool already opens a span, dual-writing one call is the bug', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'tu-mcp', toolName: 'mcp__neuroclaw__bash_run', agentId: AGENT, runId, argsPreview: '{}' });
  assert.equal(rowsForRun(runId).length, 0, 'registry tools must be traced exactly once, by the middleware');
  assert.equal(t.openCount, 0);
  assert.equal(nt.shouldTraceNativeTool('mcp__neuroclaw__bash_run'), false);
});

test('an EXTERNAL mcp server IS traced — nothing else traces it, and it is tagged apart from native', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'tu-ext', toolName: 'mcp__perplexity__perplexity_search', agentId: AGENT, runId, argsPreview: '{}' });
  const rows = rowsForRun(runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].category, 'external-mcp');
  assert.equal(nt.nativeSpanCategory('Bash'), 'native');
});

// ── parallel correlation ───────────────────────────────────────────────────

test('PARALLEL tool calls each get their own span and settle independently by tool_use_id', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  // One assistant message, three tool_use blocks — routine for this plane.
  t.open({ toolUseId: 'p1', toolName: 'Read',  agentId: AGENT, runId, argsPreview: '{"a":1}' });
  t.open({ toolUseId: 'p2', toolName: 'Grep',  agentId: AGENT, runId, argsPreview: '{"b":2}' });
  t.open({ toolUseId: 'p3', toolName: 'Bash',  agentId: AGENT, runId, argsPreview: '{"c":3}' });
  assert.equal(t.openCount, 3);

  const open = rowsForRun(runId);
  assert.equal(open.length, 3);
  assert.deepEqual(open.map(r => r.seq), [1, 2, 3], 'each parallel call takes its own seq');

  // Settle out of order — the middle one first.
  assert.equal(t.settle('p2', false, 'ok', {}), true);
  assert.equal(t.openCount, 2, 'settling one must not settle the others');

  const mixed = rowsForRun(runId);
  assert.equal(mixed.find(r => r.tool_name === 'Grep')!.status, 'success');
  assert.equal(mixed.find(r => r.tool_name === 'Read')!.status, 'running');
  assert.equal(mixed.find(r => r.tool_name === 'Bash')!.status, 'running');

  t.settle('p1', false, 'ok', {});
  t.settle('p3', true,  'exit 1', {});
  const end = rowsForRun(runId);
  assert.equal(end.find(r => r.tool_name === 'Bash')!.status, 'error', 'the failing call must be the one marked error');
  assert.equal(end.find(r => r.tool_name === 'Read')!.status, 'success');
});

// ── failure + secret handling ──────────────────────────────────────────────

test('is_error settles as error and the body is kept as diagnostic text', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'e1', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{}' });
  t.settle('e1', true, 'bash: nope: command not found', {});
  const r = rowsForRun(runId)[0];
  assert.equal(r.status, 'error');
  assert.match(r.error_text ?? '', /command not found/);
});

test('an error with an empty body still says WHY it is an error rather than storing null', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'e2', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{}' });
  t.settle('e2', true, '', {});
  assert.match(rowsForRun(runId)[0].error_text ?? '', /no body/);
});

// Two layers, asserted independently. The first mutation-check of this file
// used an `sk-`-prefixed secret, which redactTracePreview matches on shape — so
// deleting the literal scrub entirely left the test GREEN. A shapeless value is
// the only thing that can prove the literal layer is load-bearing, and it is
// also the realistic case: half the broker's entries are plain passwords and
// endpoint URLs with no secret-looking shape at all.
test('a SHAPELESS literal broker secret is scrubbed from error_text — only the literal-value layer can catch this', () => {
  const runId = randomUUID();
  const secret = 'Tr0mbone-Hillside-47';   // deliberately matches no pattern in redactTracePreview
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 's1', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{}' });
  t.settle('s1', true, `ssh auth failed with password ${secret} — permission denied`, { SHARED_PW: secret });
  const stored = rowsForRun(runId)[0].error_text ?? '';
  assert.ok(!stored.includes(secret), `error_text must not carry the literal secret, got: ${stored}`);
  assert.match(stored, /permission denied/, 'the diagnostic value must survive the scrub');
});

test('a secret-SHAPED token not in the broker map is still redacted — the pattern layer is defence in depth', () => {
  const runId = randomUUID();
  const pasted = 'sk-live-NATIVETRACE-9f3a2bcdef';   // never resolved for this turn, so no literal entry
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 's2', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{}' });
  t.settle('s2', true, `request rejected for ${pasted} — 401`, {});
  const stored = rowsForRun(runId)[0].error_text ?? '';
  assert.ok(!stored.includes(pasted), `a key-shaped token must be redacted even with an empty secret map, got: ${stored}`);
  assert.match(stored, /401/);
});

test('output is never previewed — run-steps fails closed, so a placeholder must not be written per row', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'o1', toolName: 'Read', agentId: AGENT, runId, argsPreview: '{}' });
  t.settle('o1', false, 'a very long file body '.repeat(50), {});
  assert.equal(rowsForRun(runId)[0].output_preview, null);
});

// ── settle-on-abort ────────────────────────────────────────────────────────

test('settleAll closes spans an aborted turn left open — no row is left permanently running', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'a1', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{}' });
  t.open({ toolUseId: 'a2', toolName: 'Read', agentId: AGENT, runId, argsPreview: '{}' });
  t.settle('a1', false, 'ok', {});

  assert.equal(t.settleAll(), 1, 'only the still-open span is settled');
  assert.equal(t.openCount, 0);

  const rows = rowsForRun(runId);
  assert.equal(rows.filter(r => r.status === 'running').length, 0, 'an aborted turn must leave nothing in flight');
  const aborted = rows.find(r => r.tool_name === 'Read')!;
  assert.equal(aborted.status, 'error');
  assert.equal(aborted.error_text, nt.TURN_ENDED_TEXT);
  assert.equal(rows.find(r => r.tool_name === 'Bash')!.status, 'success', 'an already-settled span is not overwritten');
});

// ── guards ─────────────────────────────────────────────────────────────────

test('no agentId → no span: the activity reader filters agent_id IS NOT NULL, so it would be invisible write cost', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'n1', toolName: 'Bash', agentId: null, runId, argsPreview: '{}' });
  assert.equal(rowsForRun(runId).length, 0);
});

test('a span with no runId is still traced — the reader buckets it as an unscoped lane', () => {
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'u1', toolName: 'Bash', agentId: AGENT, runId: null, argsPreview: '{}' });
  const n = db.getDb()
    .prepare("SELECT COUNT(*) c FROM run_steps WHERE run_id IS NULL AND agent_id = ? AND tool_name = 'Bash'")
    .get(AGENT) as { c: number };
  assert.equal(n.c, 1);
  t.settleAll();
});

test('a repeated tool_use_id does not open a second span', () => {
  const runId = randomUUID();
  const t = new nt.NativeSpanTracker();
  t.open({ toolUseId: 'dup', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{}' });
  t.open({ toolUseId: 'dup', toolName: 'Bash', agentId: AGENT, runId, argsPreview: '{}' });
  assert.equal(rowsForRun(runId).length, 1);
  assert.equal(t.openCount, 1);
  t.settleAll();
});

test('settling an unknown id is a no-op and never throws', () => {
  const t = new nt.NativeSpanTracker();
  assert.equal(t.settle('never-opened', true, 'x', {}), false);
  assert.equal(t.settle('', false, 'x', {}), false);
});

// ── structural: the wiring in claude-cli.ts ────────────────────────────────
//
// The tracker is driven from a closure inside runQuery that a test cannot
// reach, so these assert the three call sites exist. Without the finally-site
// in particular, every aborted turn leaks a permanently-running row.

test('claude-cli drives the tracker at all three sites, and settles in a finally', () => {
  const src = readFileSync(path.join(__dirname, 'claude-cli.ts'), 'utf8');
  assert.match(src, /new NativeSpanTracker\(\)/, 'tracker must be instantiated per turn');
  assert.match(src, /nativeTrace\.open\(/,    'tool_use must open a span');
  assert.match(src, /nativeTrace\.settle\(/,  'tool_result must settle it');
  assert.match(src, /nativeTrace\.settleAll\(\)/, 'open spans must be closed on every bail path');

  const fin = src.slice(src.lastIndexOf('} finally {'));
  assert.match(fin, /nativeTrace\.settleAll\(\)/, 'settleAll must live in the finally, not a happy path');
});

test('claude-cli does not write run_steps directly — the dedup rule lives in one place', () => {
  const src = readFileSync(path.join(__dirname, 'claude-cli.ts'), 'utf8');
  const code = src.split('\n').filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n');
  assert.ok(!/\bstartRunStep\s*\(/.test(code),  'claude-cli must not call startRunStep directly');
  assert.ok(!/\bfinishRunStep\s*\(/.test(code), 'claude-cli must not call finishRunStep directly');
});

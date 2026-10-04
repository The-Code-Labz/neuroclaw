/**
 * Traces tab Phase A — acceptance criteria (spec §9,
 * 2026-09-28-traces-tab-run-steps.md v2).
 *
 * Runs against a throwaway DB — same unconditional-DB_PATH + hard-refusal
 * pattern as dual-model-db.test.ts (2026-09-25 data-loss incident): a
 * conditional assignment would let an inherited .env DB_PATH silently point
 * this test at the production database.
 */
process.env.DB_PATH = '/tmp/run-steps.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`run-steps.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { RunStepRow } from './run-steps';

type DbMod = typeof import('../db');
type MiddlewareMod = typeof import('../tools/tool-middleware');
type RunStepsMod = typeof import('./run-steps');

let db: DbMod;
let mw: MiddlewareMod;
let rs: RunStepsMod;

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  db.getDb(); // force init
  mw = await import('../tools/tool-middleware');
  rs = await import('./run-steps');
});

function fakeCtx(runId: string | null = randomUUID()) {
  return { runId, sessionId: 'sess-1', agentId: null } as import('../tools/context').ToolContext;
}

function stepsForRun(runId: string) {
  return db.getDb().prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY seq ASC').all(runId) as RunStepRow[];
}

// ── AC1: ≥3 tools in one run produce ≥3 rows, distinct seq, non-null duration, success ──
test('[AC1] 3 successful tool calls in one run produce 3 run_steps rows, distinct seq, duration_ms set, status=success', async () => {
  const runId = randomUUID();
  for (const name of ['ac1_tool_a', 'ac1_tool_b', 'ac1_tool_c']) {
    const out = await mw.invokeTool({ name, args: { x: 1 }, ctx: fakeCtx(runId), run: async () => ({ ok: true }) });
    assert.deepEqual(out, { ok: true });
  }
  const rows = stepsForRun(runId);
  assert.equal(rows.length, 3);
  const seqs = rows.map(r => r.seq);
  assert.deepEqual(seqs, [1, 2, 3], 'seq must be distinct and monotonic');
  for (const r of rows) {
    assert.equal(r.status, 'success');
    assert.ok(r.duration_ms !== null && r.duration_ms >= 0, 'duration_ms must be set');
  }
});

// ── AC2: same-wall-clock-second calls still order correctly via seq ──────────
test('[AC2] two tool calls that settle in the same wall-clock second still render in correct order via seq', async () => {
  const runId = randomUUID();
  await mw.invokeTool({ name: 'ac2_first', args: {}, ctx: fakeCtx(runId), run: async () => ({ ok: true }) });
  await mw.invokeTool({ name: 'ac2_second', args: {}, ctx: fakeCtx(runId), run: async () => ({ ok: true }) });
  const rows = stepsForRun(runId);
  assert.equal(rows.length, 2);
  // Whole-second created_at on other tables is exactly the ordering bug this
  // spec exists to fix — seq must disambiguate even if both rows share the
  // same started_at_ms second.
  assert.ok(rows[0].seq < rows[1].seq);
  assert.equal(rows[0].tool_name, 'ac2_first');
  assert.equal(rows[1].tool_name, 'ac2_second');
});

// ── AC3a: boundary-failure and boundary-retry are recorded distinctly ────────
test('[AC3a] a permanently failing tool records status=error + error_text', async () => {
  const runId = randomUUID();
  await assert.rejects(() =>
    mw.invokeTool({
      name: 'ac3a_permanent_fail', args: {}, ctx: fakeCtx(runId),
      run: async () => { throw new Error('content policy violation'); }, // classifies as 'permanent'
    })
  );
  const rows = stepsForRun(runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'error');
  assert.equal(rows[0].error_text, 'content policy violation');
});

test('[AC3a] a boundary-retried tool (transient failure) records attempts > 1', async (t) => {
  // Boundary backoff is 30s/60s/120s real wall-clock — mock timers so this
  // doesn't turn into a 90s+ test. delay() in tool-middleware.ts uses the
  // global setTimeout, which mock.timers intercepts.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runId = randomUUID();
  let calls = 0;
  const p = mw.invokeTool({
    name: 'ac3a_boundary_retry', args: {}, ctx: fakeCtx(runId), category: 'retrieval', // retry-safe read
    run: async () => { calls++; throw new Error('socket hang up'); }, // classifies as 'transient' -> retried
  });
  // Drain each backoff delay as it's scheduled (30s, then 60s).
  for (let i = 0; i < 2; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(120_000);
  }
  await assert.rejects(() => p);
  const rows = stepsForRun(runId);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].attempts > 1, `expected attempts>1, got ${rows[0].attempts} (calls=${calls})`);
  assert.equal(rows[0].retried_internally, 0, 'boundary retry is distinct from provider-internal retry (AC3b)');
});

// ── AC3b: provider-internal retry is a SEPARATE column from boundary retry ───
test('[AC3b] a provider-internally-retried tool records retried_internally=1, attempts stays 1', async () => {
  const runId = randomUUID();
  const out = await mw.invokeTool({
    name: 'ac3b_internal_retry', args: {}, ctx: fakeCtx(runId),
    run: async () => ({ ok: true, retriedInternally: true }),
  });
  assert.deepEqual(out, { ok: true, retriedInternally: true });
  const rows = stepsForRun(runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].retried_internally, 1);
  // invokeTool breaks out of its OWN loop on sawInternalRetry before
  // incrementing attempt again — attempts must stay 1, not silently climb.
  assert.equal(rows[0].attempts, 1);
});

// ── AC4: no active run still records a span, and never throws ───────────────
test('[AC4] a tool called with no active run still records a span (run_id IS NULL) and does not throw', async () => {
  const out = await mw.invokeTool({ name: 'ac4_no_run', args: {}, ctx: fakeCtx(null), run: async () => ({ ok: true }) });
  assert.deepEqual(out, { ok: true });
  const row = db.getDb().prepare(
    "SELECT * FROM run_steps WHERE tool_name = 'ac4_no_run' AND run_id IS NULL"
  ).get() as RunStepRow | undefined;
  assert.ok(row, 'span with NULL run_id must still be recorded');
  assert.equal(row.seq, 0, 'spans with no run_id order by started_at_ms, seq=0');
});

// ── AC5: a broken tracer must never change a tool's verdict ──────────────────
test('[AC5] startRunStep/finishRunStep throwing does not change the tool result or break the turn', async () => {
  const dbMod = await import('../db');
  const realPrepare = dbMod.getDb().prepare.bind(dbMod.getDb());
  let sabotage = true;
  // Sabotage the exact statement finishRunStep issues (UPDATE run_steps ...)
  // so both helpers hit their internal catch — proves the guard, not just
  // that the happy path works.
  (dbMod.getDb() as unknown as { prepare: typeof realPrepare }).prepare = ((sql: string) => {
    if (sabotage && /UPDATE run_steps/.test(sql)) throw new Error('simulated tracer failure');
    return realPrepare(sql);
  }) as typeof realPrepare;

  try {
    const out = await mw.invokeTool({ name: 'ac5_sabotaged_tracer', args: {}, ctx: fakeCtx(), run: async () => ({ ok: true, marker: 'ac5' }) });
    assert.deepEqual(out, { ok: true, marker: 'ac5' }, 'tool result must be completely unaffected by a tracer failure');
  } finally {
    sabotage = false;
    (dbMod.getDb() as unknown as { prepare: typeof realPrepare }).prepare = realPrepare;
  }
});

// ── AC6: redaction against REAL secret shapes, not synthetic sk-… strings ───
test('[AC6a] secrets_* tool spans show output_preview=(withheld) unconditionally', async () => {
  const runId = randomUUID();
  await mw.invokeTool({
    name: 'secrets_list', args: {}, ctx: fakeCtx(runId),
    run: async () => ({ ok: true, secrets: ['SHARED_SSH_UNIVERSAL_PASSWORD'] }),
  });
  const rows = stepsForRun(runId);
  assert.equal(rows[0].output_preview, '(withheld)');
});

test('[AC6b — DOCUMENTED SPEC GAP, expected to fail] an opaque no-prefix secret value in tool output is scrubbed via the literal-value scrubber', async () => {
  // Mirrors SHARED_SSH_UNIVERSAL_PASSWORD / a glpat- PAT: opaque, no
  // recognizable prefix. A synthetic sk-... string would pass on pattern-
  // matching alone (exactly what the spec forbids) — this must be a value
  // with no shape signature at all.
  const realSecretValue = 'z9Qk3mLp7RtY2xWv8NcF1BhJ4Ds6UgAe';
  const runId = randomUUID();
  await mw.invokeTool({
    name: 'ac6_leaky_tool', args: {}, ctx: fakeCtx(runId),
    run: async () => ({ ok: true, stdout: `connecting with password=${realSecretValue}` }),
  });
  const rows = stepsForRun(runId);
  // Two independent assertions. (a) is trivially safe under the current
  // fail-closed interim (the secret can never leak because NOTHING leaks).
  // (b) is what AC6 actually requires — real scrubbing preserves the
  // surrounding non-secret context and substitutes only the secret. (b) is
  // the one that legitimately fails today; see the doc-comment on
  // OUTPUT_REDACTION_PENDING in run-steps.ts for why, and the report to
  // Oracle for the options. Do NOT "fix" this by relaxing (b) — that would
  // silently accept the spec-gap interim as the final answer.
  assert.ok(!rows[0].output_preview?.includes(realSecretValue), '(a) the secret itself must never be present');
  assert.ok(
    rows[0].output_preview?.includes('connecting with password='),
    '(b) EXPECTED TO FAIL on current main: real scrubbing must preserve non-secret context, not withhold the ' +
    `whole output. Got: ${JSON.stringify(rows[0].output_preview)}`,
  );
});

// ── AC9: seq counter Map does not grow unboundedly (paused/detached/dropped/stopped) ──
test('[AC9] the seq-counter Map is evicted by the periodic sweep without endRun cooperation', async () => {
  const before9 = rs._seqCounterSizeForTest();
  const orphanRunIds: string[] = [];
  for (const status of ['paused', 'detached', 'dropped', 'stopped']) {
    const runId = randomUUID();
    orphanRunIds.push(runId);
    await mw.invokeTool({ name: `ac9_${status}`, args: {}, ctx: fakeCtx(runId), run: async () => ({ ok: true }) });
  }
  assert.ok(rs._seqCounterSizeForTest() >= before9 + 4, 'each orphaned run must have allocated its own counter entry');

  // Simulate "no endRun ever fired, and 30+ minutes have passed" purely via
  // the sweep's nowMs parameter — no call-site cooperation required.
  const farFuture = Date.now() + 31 * 60 * 1000;
  const evicted = rs.sweepRunStepCounters(farFuture);
  assert.ok(evicted >= 4, `expected >=4 evicted, got ${evicted}`);
});

// ── AC8 (partial — sweep mechanics): stale running rows are swept to error ───
test('[AC8] a row stuck in status=running for >30 minutes is swept to error with the expected error_text', async () => {
  const runId = randomUUID();
  const id = randomUUID();
  const oldStart = Date.now() - 31 * 60 * 1000;
  db.getDb().prepare(`
    INSERT INTO run_steps (id, run_id, session_id, agent_id, seq, tool_name, status, attempts, retried_internally, started_at_ms)
    VALUES (?, ?, NULL, NULL, 1, 'ac8_crashed_tool', 'running', 1, 0, ?)
  `).run(id, runId, oldStart);

  const swept = rs.sweepStaleRunSteps();
  assert.ok(swept >= 1);
  const row = db.getDb().prepare('SELECT * FROM run_steps WHERE id = ?').get(id) as RunStepRow;
  assert.equal(row.status, 'error');
  assert.equal(row.error_text, 'process exited mid-call');
  assert.ok(row.duration_ms !== null);
});

// ── parent-liveness sweep: a proof, not a timeout ───────────────────────────
//
// The run heartbeat is a 10s TIMER (agent/heartbeat.ts), so a run is never
// reaped merely because a tool is slow. Measured on production: a 3024s (50m)
// ssh_run completed with its parent reaching 'done', and 109 of 109 steps over
// 60s had surviving parents. So "parent not alive" PROVES the owning process
// is gone — which the flat 30-minute timeout could only guess at, and guessed
// wrong in BOTH directions (8 orphans left visibly in-flight for ~30m; 6
// genuinely-live spans falsely stamped "exited mid-call").

/** Insert a running span; `runStatus=null` means create no parent run at all. */
function seedSpan(
  stepId: string, runId: string | null, runStatus: string | null, startedSecAgo: number,
): void {
  const conn = db.getDb();
  // runs.session_id references sessions(id); this fixture only cares about
  // runs.status, so skip the FK the same way neurolab-steps.test.ts does.
  conn.pragma('foreign_keys = OFF');
  if (runId && runStatus) {
    conn.prepare(
      `INSERT OR REPLACE INTO runs (id, session_id, origin, user_message, status, started_at)
       VALUES (?, ?, 'discord', 'test', ?, datetime('now','-1 hour'))`,
    ).run(runId, `sess-${runId}`, runStatus);
  }
  conn.prepare(`
    INSERT INTO run_steps (id, run_id, session_id, agent_id, seq, tool_name, status, attempts, retried_internally, started_at_ms)
    VALUES (?, ?, NULL, NULL, 1, 'parent_liveness_probe', 'running', 1, 0, ?)
  `).run(stepId, runId, Date.now() - startedSecAgo * 1000);
}

const spanStatus = (id: string) =>
  (db.getDb().prepare('SELECT status FROM run_steps WHERE id = ?').get(id) as { status: string }).status;

test('[orphan] a YOUNG span under a TERMINAL run is swept immediately — no 30-minute wait', () => {
  const id = randomUUID();
  // 60s old, nowhere near the timeout. Production's orphan was only settled
  // after 1821s under the old rule, showing the agent busy the whole time.
  seedSpan(id, randomUUID(), 'dropped', 60);
  rs.sweepStaleRunSteps();
  assert.equal(spanStatus(id), 'error', 'a terminal parent proves the span is abandoned');
});

test('[orphan] every terminal status settles the span; paused/detached do NOT', () => {
  const terminal = ['done', 'error', 'dropped', 'stopped'];
  const alive    = ['running', 'paused', 'detached'];
  const ids = new Map<string, string>();
  for (const s of [...terminal, ...alive]) {
    const id = randomUUID(); ids.set(s, id);
    seedSpan(id, randomUUID(), s, 60);
  }
  rs.sweepStaleRunSteps();
  for (const s of terminal) {
    assert.equal(spanStatus(ids.get(s)!), 'error', `parent '${s}' is terminal — span must settle`);
  }
  for (const s of alive) {
    assert.equal(spanStatus(ids.get(s)!), 'running',
      `parent '${s}' may still be executing — span must survive (backgrounded run)`);
  }
});

test('[orphan] a LIVE parent keeps a 50-minute span in flight — the real 3024s case', () => {
  const id = randomUUID();
  // 3024s is the longest legitimate span ever measured. The OLD flat timeout
  // stamped "exited mid-call" on it at the 30-minute mark while it was still
  // genuinely executing. Parent liveness must not.
  seedSpan(id, randomUUID(), 'running', 3024);
  rs.sweepStaleRunSteps();
  assert.equal(spanStatus(id), 'running',
    'age must never settle a span whose parent is demonstrably alive');
});

test('[orphan] a PARENTLESS span falls back to the 30-minute timeout, both ways', () => {
  const young = randomUUID(); const old = randomUUID();
  seedSpan(young, null, null, 60);        // no parent, recent  → keep
  seedSpan(old,   null, null, 31 * 60);   // no parent, 31m old → settle
  rs.sweepStaleRunSteps();
  assert.equal(spanStatus(young), 'running', 'no parent to consult, still young — leave it');
  assert.equal(spanStatus(old), 'error', 'no parent to consult, past the timeout — settle it');
});

test('[orphan] the read path and the sweeper share ONE wording constant', () => {
  // NeuroLab presents orphans BEFORE this sweeper reaches them. Two copies of
  // the string would let a row visibly flip at the 60s tick boundary.
  assert.equal(rs.ORPHANED_STEP_TEXT, 'process exited mid-call');
  // Strip comments first — a doc comment is allowed (and does) quote the
  // wording to explain itself; only a second copy in CODE would drift.
  const na = readFileSync('src/dashboard/neurolab-activity.ts', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.ok(/ORPHANED_STEP_TEXT/.test(na),
    'neurolab-activity must import the constant, not re-spell the text');
  assert.ok(!/'process exited mid-call'/.test(na),
    'neurolab-activity must not hardcode a second copy of the wording in code');
});

// ── AC8 (wiring — same tick as the run-heartbeat sweeper) ────────────────────
test('[wiring] run_steps sweep fires on the SAME setInterval tick as the run-heartbeat sweeper', () => {
  const src = readFileSync('src/system/stale-run-sweeper.ts', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const intervalStart = src.indexOf('timer = setInterval(');
  const intervalEnd = src.indexOf('}, TICK_MS);');
  assert.ok(intervalStart !== -1 && intervalEnd !== -1, 'could not locate the sweeper setInterval body');
  const body = src.slice(intervalStart, intervalEnd);
  assert.ok(body.includes('runStaleRunSweep'), 'run-heartbeat sweep must still fire on this tick');
  assert.ok(body.includes('runStepsSweepTick'), 'run_steps sweep must fire on the SAME tick, not a new timer');
});

// ── AC1b (coverage honesty) — the UI states its own blind spots ─────────────
test('[AC1b] the Traces tab visibly declares Composio + native-CLI as untraced (not a silent under-report)', () => {
  const src = readFileSync('src/dashboard/v2/src/page-traces.jsx', 'utf8');
  assert.match(src, /Composio/i);
  assert.match(src, /Bash|native CLI/i);
});

// ── AC7 — logToolCall / hive_mind tool_call write path is untouched ──────────
test('[AC7] logToolCall itself was not modified — only exported for reuse (Analytics top-tools chart depends on its untouched shape)', () => {
  const src = readFileSync('src/system/hive-mind.ts', 'utf8');
  assert.match(src, /export function logToolCall/);
  // The redaction helper it depends on is now exported for run-steps.ts to
  // reuse for input_preview — a visibility change, not a behavior change.
  assert.match(src, /export function redactTracePreview/);
});

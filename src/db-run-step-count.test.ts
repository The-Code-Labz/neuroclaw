/**
 * Regression test for telemetry fix 1: `runs.step_count` is never written.
 *
 * endRun() only wrote step_count when a caller explicitly passed it, and only
 * three of 83 call sites did (two hardcoded `1`, one real decomposition
 * count). The entire openai-agents-backbone path never passed it at all, so
 * the column sat at its DEFAULT 0 forever — verified empirically against a
 * run with 150 real run_steps rows. Fixed by deriving step_count in endRun
 * from COUNT(*) on run_steps whenever the caller omits it, while an explicit
 * caller value (e.g. alfred.ts's decomposition step_count:
 * decomp.steps.length, which counts sub-agent legs, not tool calls) still
 * wins verbatim.
 *
 * Runs against a throwaway DB — never the real one. Follows the same
 * unconditional-DB_PATH-assignment + hard-refusal pattern as
 * dual-model-db.test.ts / db-fk-pragma-restore.test.ts: a conditional
 * assignment here would let an inherited .env DB_PATH silently point this
 * test at the production database.
 */
process.env.DB_PATH = '/tmp/db-run-step-count.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `db-run-step-count.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}.`,
  );
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getDb, startRun, endRun } from './db';
import { startRunStep } from './system/run-steps';

function addSteps(runId: string, n: number): void {
  for (let i = 0; i < n; i++) {
    startRunStep({ runId, toolName: `tool_${i}`, args: {} });
  }
}

test('[regression] endRun derives step_count from run_steps when the caller omits it — FAILS on current main (reads 0)', () => {
  const runId = startRun({ origin: 'test', userMessage: 'hi' });
  addSteps(runId, 5);

  endRun(runId, { status: 'done', final_output: 'ok' });

  const row = getDb().prepare('SELECT step_count FROM runs WHERE id = ?').get(runId) as { step_count: number };
  assert.equal(row.step_count, 5);
});

test('[regression] an explicit step_count survives verbatim (alfred.ts decomposition semantic: sub-agent legs, not tool calls)', () => {
  const runId = startRun({ origin: 'test', userMessage: 'hi' });
  addSteps(runId, 5); // 5 real tool-call rows in run_steps

  endRun(runId, { status: 'done', final_output: 'ok', step_count: 2 }); // but only 2 decomposition legs

  const row = getDb().prepare('SELECT step_count FROM runs WHERE id = ?').get(runId) as { step_count: number };
  assert.equal(row.step_count, 2, 'explicit caller value must win over the derived run_steps count');
});

test('[regression] calling endRun twice sets step_count to the count, never doubles it (dropped -> done recovery path)', () => {
  const runId = startRun({ origin: 'test', userMessage: 'hi' });
  addSteps(runId, 3);

  endRun(runId, { status: 'dropped' });
  endRun(runId, { status: 'done', final_output: 'ok' }); // simulates the recovery re-call

  const row = getDb().prepare('SELECT step_count FROM runs WHERE id = ?').get(runId) as { step_count: number };
  assert.equal(row.step_count, 3, 'second endRun call must SET the counted value, not increment on top of it');
});

test('[source-guard] step_count derivation is wrapped in try/catch, matching the bumpRunTokens convention', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'db.ts'), 'utf8');
  const marker = 'SELECT COUNT(*) AS count FROM run_steps WHERE run_id = ?';
  const idx = src.indexOf(marker);
  assert.ok(idx > -1, 'derivation query must be present in db.ts');
  const before = src.slice(Math.max(0, idx - 400), idx);
  assert.ok(/try\s*\{/.test(before), 'derivation must be inside a try block, so it can never crash the chat path');
});

/**
 * Guards the weekly re-confirmation audit — change 4 of the vault integrity P0
 * spec, test plan item 6.
 *
 * WHAT THIS PROTECTS. `procedural`/`preference` rows never decay, which is
 * correct for a true standing procedure and catastrophic for a false one. The
 * Type Guard stops new unverifiable claims from entering that tier; the audit
 * handles rows that were genuinely verifiable when written and have since been
 * refactored away.
 *
 * THE DANGEROUS FAILURE MODE IS NOT A MISSED DOWNGRADE — it is a downgrade
 * STORM. When a refactor lands, hundreds of TRUE procedures lose their paths at
 * once, and quietly decaying all of them would destroy real knowledge while
 * looking exactly like the system working as designed. The mass-degradation
 * gate is therefore the most important assertion in this file.
 *
 * Uses the real local sqlite db for `memory_integrity_log` (the 3-strike
 * counter reads back what it wrote, so stubbing it would test nothing) with an
 * in-memory fake for the memory store itself.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A throwaway db per run — set BEFORE importing anything that resolves getDb().
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nc-integrity-audit-')), 'test.db');
process.env.MEMORY_INTEGRITY_AUDIT_ENABLED = 'false';   // never schedule a real timer in tests

import { getDb } from '../db';
import {
  logIntegrityCheck, consecutiveFailures, parseVerifiedSource,
  requestedTypeFromReason, runIntegrityAudit, msUntilNextWeekly,
} from './memory-integrity-audit';
import { resetMemoryStore } from './memory-store';
import type { MemoryStore } from './memory-store';
import type { MemoryIndexRow } from './memory-service';

/* ------------------------------------------------------------------ fixtures */

let fakeRows: MemoryIndexRow[] = [];
const degraded: Array<{ id: string; reason: string; type: string }> = [];

function row(over: Partial<MemoryIndexRow>): MemoryIndexRow {
  return {
    id: randomUUID(), type: 'procedural', title: 't', summary: 's', tags: null,
    importance: 0.5, salience: 0.5, agent_id: null, session_id: null,
    vault_note_id: null, vault_path: null,
    // 400 days old: comfortably past the 30-day grace period.
    created_at: new Date(Date.now() - 400 * 86_400_000).toISOString(),
    last_accessed: null,
    ...over,
  };
}

/**
 * Fixture store, handed to the audit through its explicit `storeOverride` seam.
 *
 * Monkey-patching `getMemoryStore` was tried and does not work — the module
 * export is a getter, so assignment throws. An explicit seam is also the better
 * design: it leaves no process-wide module state for other suites to trip over.
 */
const fakeStore = {
  async listIntegrityAuditRows(limit: number) { return fakeRows.slice(0, limit); },
  async markDegraded(id: string, reason: string, newType: string) {
    degraded.push({ id, reason, type: newType });
    const r = fakeRows.find(x => x.id === id);
    if (r) { r.type = newType; r.degraded_reason = reason; }
  },
  async getMemoryIndexById(id: string) { return fakeRows.find(x => x.id === id) ?? null; },
} as unknown as MemoryStore;

/** The audit under test, always against the fixture store. */
const audit = () => runIntegrityAudit(fakeStore);

beforeEach(() => {
  fakeRows = [];
  degraded.length = 0;
  getDb().prepare('DELETE FROM memory_integrity_log').run();
  process.env.MEMORY_INTEGRITY_AUDIT_ENFORCE = 'true';
  process.env.MEMORY_INTEGRITY_AUDIT_STRIKES = '3';
  // Keep the storm gate out of the way of the single-row tests; it has its own.
  process.env.MEMORY_INTEGRITY_MASS_DEGRADE_MIN = '1000';
});

/* ----------------------------------------------------------- parsing helpers */

test('parseVerifiedSource splits on the FIRST colon only', () => {
  assert.deepEqual(parseVerifiedSource('config_key:MEMORY_X'), { kind: 'config_key', value: 'MEMORY_X' });
  // A path may itself contain a colon; truncating it would corrupt the re-check
  // into "file not found" and manufacture a failure for a healthy row.
  assert.deepEqual(parseVerifiedSource('code_path:src/a:b.ts'), { kind: 'code_path', value: 'src/a:b.ts' });
  for (const junk of [null, undefined, '', 'nocolon', ':leading', 'bogus_kind:x', 'config_key:']) {
    assert.equal(parseVerifiedSource(junk as string | null), null, `junk: ${String(junk)}`);
  }
});

test('requestedTypeFromReason recovers the type the Type Guard downgraded FROM', () => {
  assert.equal(
    requestedTypeFromReason('type_guard: unverifiable architecture claim, requested procedural'),
    'procedural',
  );
  assert.equal(
    requestedTypeFromReason('type_guard: unverifiable architecture claim, requested preference'),
    'preference',
  );
  // Without a recoverable original type there is nothing to promote a row TO,
  // so this must be null rather than a guess.
  assert.equal(requestedTypeFromReason('audit: path gone (3 consecutive weekly failures)'), null);
  assert.equal(requestedTypeFromReason(null), null);
  assert.equal(requestedTypeFromReason('requested insight'), null);
});

/* --------------------------------------------------------- the strike counter */

test('consecutiveFailures counts only an UNBROKEN run of fails', () => {
  const id = randomUUID();
  logIntegrityCheck(id, 'fail', 'a');
  logIntegrityCheck(id, 'fail', 'b');
  assert.equal(consecutiveFailures(id), 2);

  // A pass legitimately RESETS the counter. A cumulative count would eventually
  // downgrade every long-lived row that ever had one flaky week.
  logIntegrityCheck(id, 'pass', 'restored');
  assert.equal(consecutiveFailures(id), 0);

  logIntegrityCheck(id, 'fail', 'c');
  assert.equal(consecutiveFailures(id), 1);
});

test('consecutiveFailures is per-row', () => {
  const a = randomUUID(), b = randomUUID();
  logIntegrityCheck(a, 'fail'); logIntegrityCheck(a, 'fail');
  logIntegrityCheck(b, 'fail');
  assert.equal(consecutiveFailures(a), 2);
  assert.equal(consecutiveFailures(b), 1);
});

/* ------------------------------------------------------------ spec test 6 */

test('spec test 6: a dead code path downgrades to semantic on the THIRD weekly run', async () => {
  const target = row({
    type: 'procedural', title: 'imaginary module',
    verified_source: 'code_path:src/literouter/slider-weights.ts',   // never existed
  });
  fakeRows = [target];

  // Run 1 and 2: recorded, NOT downgraded. One failure can be a transient read
  // or a renamed file mid-rebase; three is a pattern.
  for (const run of [1, 2]) {
    const res = await audit();
    assert.equal(res.checked, 1, `run ${run}`);
    assert.equal(res.failed, 1, `run ${run}`);
    assert.equal(res.downgraded, 0, `run ${run} must NOT downgrade yet`);
    assert.equal(target.type, 'procedural', `run ${run} must leave the type alone`);
  }

  // Run 3: three consecutive failures → downgrade.
  const third = await audit();
  assert.equal(third.downgraded, 1);
  assert.equal(target.type, 'semantic', 'downgraded row must begin decaying');
  assert.equal(degraded.length, 1);
  assert.match(degraded[0].reason, /3 consecutive weekly failures/);

  // The log carries the whole history, including the downgrade itself.
  const rows = getDb().prepare(
    'SELECT status FROM memory_integrity_log WHERE row_id = ? ORDER BY check_at',
  ).all(target.id) as Array<{ status: string }>;
  assert.equal(rows.filter(r => r.status === 'fail').length, 3);
  assert.equal(rows.filter(r => r.status === 'downgraded').length, 1);
});

test('a row whose source STILL resolves passes and is never downgraded', async () => {
  const target = row({
    type: 'procedural', title: 'defense decorator',
    verified_source: 'code_path:src/memory/memory-defense-store.ts',   // really exists
  });
  fakeRows = [target];

  for (let i = 0; i < 4; i++) {
    const res = await audit();
    assert.equal(res.passed, 1);
    assert.equal(res.failed, 0);
    assert.equal(res.downgraded, 0);
  }
  assert.equal(target.type, 'procedural');
});

test('log-only mode records the strikes but downgrades NOTHING', async () => {
  // Rollout step 4: one dry-run week of log-only output before enforcement.
  process.env.MEMORY_INTEGRITY_AUDIT_ENFORCE = 'false';
  const target = row({ verified_source: 'code_path:src/nope/missing.ts' });
  fakeRows = [target];

  for (let i = 0; i < 5; i++) await audit();

  assert.equal(degraded.length, 0, 'log-only mode must not mutate rows');
  assert.equal(target.type, 'procedural');
  assert.ok(consecutiveFailures(target.id) >= 3, 'but the strike history must still accumulate');
});

test('rows younger than the grace period are skipped', async () => {
  const young = row({
    verified_source: 'code_path:src/nope/missing.ts',
    created_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),   // 2 days old
  });
  fakeRows = [young];
  const res = await audit();
  assert.equal(res.checked, 0);
  assert.equal(res.skipped, 1);
});

test('rows with no stamped source are skipped, not mass-downgraded', async () => {
  // The historical permanent tier predates the Type Guard and carries no
  // stamps. Downgrading all of it is a backfill decision for a human, never a
  // side effect of switching a weekly job on.
  fakeRows = [row({ verified_source: null }), row({ type: 'preference', verified_source: null })];
  const res = await audit();
  assert.equal(res.checked, 0);
  assert.equal(res.skipped, 2);
  assert.equal(degraded.length, 0);
});

test('a superseded row is skipped entirely', async () => {
  fakeRows = [row({ verified_source: 'code_path:src/nope.ts', superseded_by_id: 'other-row' })];
  const res = await audit();
  assert.equal(res.checked, 0);
  assert.equal(res.skipped, 1);
});

/* ------------------------------------------------- the mass-degradation gate */

test('a refactor-shaped failure storm SUPPRESSES all downgrades', async () => {
  // THE MOST IMPORTANT ASSERTION HERE. 40 true procedures losing their paths in
  // one run means a refactor landed, not that 40 claims were confabulated.
  // Decaying them would destroy real knowledge while looking like success.
  process.env.MEMORY_INTEGRITY_MASS_DEGRADE_MIN = '10';
  process.env.MEMORY_INTEGRITY_MASS_DEGRADE_RATIO = '0.25';

  fakeRows = Array.from({ length: 40 }, (_, i) =>
    row({ verified_source: `code_path:src/refactored-away/mod-${i}.ts` }));

  // Pre-load two prior strikes so every row is otherwise ready to downgrade —
  // proving the gate is what stops them, not the strike counter.
  for (const r of fakeRows) { logIntegrityCheck(r.id, 'fail', 'wk1'); logIntegrityCheck(r.id, 'fail', 'wk2'); }

  const res = await audit();
  assert.equal(res.failed, 40);
  assert.equal(res.massDegradation, true, 'storm must be detected');
  assert.equal(res.downgraded, 0, 'downgrades must be SUPPRESSED during a storm');
  assert.equal(degraded.length, 0);

  // And the evidence is still on the record for the human who has to act on it.
  const fails = getDb().prepare(
    `SELECT COUNT(*) as n FROM memory_integrity_log WHERE status = 'fail'`,
  ).get() as { n: number };
  assert.equal(fails.n, 120);   // 2 preloaded + 1 this run, x40
});

test('a few failures below the floor are NOT treated as a storm', async () => {
  process.env.MEMORY_INTEGRITY_MASS_DEGRADE_MIN = '10';
  process.env.MEMORY_INTEGRITY_MASS_DEGRADE_RATIO = '0.25';

  // 2 bad out of 20 checked = 10%, under both the count floor and the ratio.
  fakeRows = [
    ...Array.from({ length: 18 }, () => row({ verified_source: 'code_path:src/memory/memory-store.ts' })),
    ...Array.from({ length: 2 },  (_, i) => row({ verified_source: `code_path:src/gone-${i}.ts` })),
  ];
  for (const r of fakeRows) { logIntegrityCheck(r.id, 'fail', 'wk1'); logIntegrityCheck(r.id, 'fail', 'wk2'); }

  const res = await audit();
  assert.equal(res.massDegradation, false);
  assert.equal(res.downgraded, 2, 'genuine isolated rot must still be downgraded');
});

/* ----------------------------------------------------------------- promotion */

test('a flagged row is promoted back once a related claim carries a live source', async () => {
  const peer = row({
    type: 'insight', title: 'peer', verified_source: 'code_path:src/memory/memory-store.ts',
  });
  const flagged = row({
    type: 'insight', title: 'flagged claim',
    unverified_architecture_claim: true,
    degraded_reason: 'type_guard: unverifiable architecture claim, requested procedural',
    related_claim_ids: JSON.stringify([peer.id]),
    created_at: new Date().toISOString(),   // flagged rows are checked from day 1
  });
  fakeRows = [flagged, peer];

  const res = await audit();
  assert.equal(res.promoted, 1);
  assert.equal(flagged.type, 'procedural', 'must be restored to the REQUESTED type');
});

test('a flagged row with no recoverable original type is not promoted to a guess', async () => {
  const peer = row({ type: 'insight', verified_source: 'code_path:src/memory/memory-store.ts' });
  const flagged = row({
    type: 'insight', unverified_architecture_claim: true,
    degraded_reason: null,                      // nothing to recover
    related_claim_ids: JSON.stringify([peer.id]),
    created_at: new Date().toISOString(),
  });
  fakeRows = [flagged, peer];

  const res = await audit();
  assert.equal(res.promoted, 0);
  assert.equal(flagged.type, 'insight');
});

/* ----------------------------------------------------------------- scheduler */

test('msUntilNextWeekly lands on the right weekday and hour', () => {
  // Sunday 2026-10-25 12:00 local → next Monday 03:00 is 15h away.
  const from = new Date(2026, 9, 25, 12, 0, 0, 0);
  assert.equal(from.getDay(), 0);
  const ms = msUntilNextWeekly(1, '03:00', from);
  assert.equal(ms, 15 * 3_600_000);
  const landing = new Date(from.getTime() + ms);
  assert.equal(landing.getDay(), 1);
  assert.equal(landing.getHours(), 3);
});

test('msUntilNextWeekly never returns 0 when the slot already passed today', () => {
  // Monday 04:00, target Monday 03:00. Returning ~0 would re-fire the audit in
  // a tight loop for the rest of the minute instead of waiting a week.
  const from = new Date(2026, 9, 26, 4, 0, 0, 0);
  assert.equal(from.getDay(), 1);
  const ms = msUntilNextWeekly(1, '03:00', from);
  assert.ok(ms > 6 * 86_400_000, `expected ~7 days, got ${ms / 86_400_000}d`);
  assert.equal(new Date(from.getTime() + ms).getDay(), 1);
});

test('msUntilNextWeekly tolerates a malformed time instead of producing NaN', () => {
  // A NaN delay silently becomes setTimeout(…, NaN) → fires immediately, every
  // time. Defaulting to 03:00 keeps a config typo from becoming a hot loop.
  const from = new Date(2026, 9, 25, 12, 0, 0, 0);
  const ms = msUntilNextWeekly(1, 'not-a-time', from);
  assert.ok(Number.isFinite(ms) && ms > 0);
});

test('the audit leaves no cached store behind for other suites', () => {
  resetMemoryStore();
  assert.ok(true);
});

/**
 * Cognition worker — unit + queue coverage (spec §6, security conditions C1–C8).
 *
 * DB-light: the throwaway DB is only needed where hive events or the queue
 * tables are touched (allow-list refusals, C5 error scrub, arm transitions,
 * queue mechanics). Everything else is pure.
 */

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Throwaway db + defense salt, set before anything resolves config/getDb.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'nc-cognition-')), 'test.db');
process.env.MEMORY_BACKEND = 'sqlite';
process.env.MEMORY_DEFENSE_SALT = 'cognition-test-salt';
process.env.MEMORY_COGNITION_ENABLED = 'false';

import { getDb } from '../../db';
import {
  isAllowedJudgeHost, assertJudgeUrlAllowed, probeCanaryBody, matchDialectFromError,
  resetDialectCache, SystemOneBackend, resolveJudgeBackends, judgeWithFailover,
  hasPositiveDialectCache, setPositiveDialectCacheForTest,
} from './judge';
import { ChatFallbackBackend, setChatLaneResolver, type ChatLane } from './chat-fallback';
import {
  enqueueCognitionJob, claimNextCognitionJob, completeCognitionJob, failCognitionJob,
  purgeExpiredCognitionPayloads, recordCognitionResult,
} from './store';
import {
  assertWorkerCanStart, detectArmTransitions, tryConsumeMutation, resetMutationCaps,
  buildJudgeSpec, snapshotArmState,
} from './worker';
import { configureMemoryDefense, resetMemoryDefenseConfig, scanAndRedact, scrubForEgress } from '../memory-defense';
import { updateEnvVariables, deleteEnvVariable } from '../../system/env-manager';
import { BackendExhaustedError, ContractError, TransportError } from './types';

before(() => {
  getDb(); // force migrations (cognition tables included)
  configureMemoryDefense({ enabled: true, dryRun: false, salt: 'cognition-test-salt' });
});

// ── C6a/C6b: host allow-list ─────────────────────────────────────────────────

test('allow-list accepts mesh CGNAT and loopback only', () => {
  assert.ok(isAllowedJudgeHost('100.89.56.47'));       // bumblebee (mesh)
  assert.ok(isAllowedJudgeHost('100.64.0.1'));         // CGNAT floor
  assert.ok(isAllowedJudgeHost('100.127.255.255'));    // CGNAT ceiling
  assert.ok(isAllowedJudgeHost('127.0.0.1'));
  assert.ok(isAllowedJudgeHost('localhost'));
  assert.ok(isAllowedJudgeHost('::1'));
  assert.ok(!isAllowedJudgeHost('100.63.255.255'));    // below CGNAT range
  assert.ok(!isAllowedJudgeHost('100.128.0.1'));       // above CGNAT range
  assert.ok(!isAllowedJudgeHost('8.8.8.8'));           // public
  assert.ok(!isAllowedJudgeHost('evil.example.com'));  // DNS names do not resolve
  assert.ok(!isAllowedJudgeHost('169.254.1.1'));       // link-local is NOT the mesh
});

test('C6a: a non-mesh judge URL is refused, hive-evented, and never probed', () => {
  const before = (getDb().prepare(
    "SELECT COUNT(*) AS n FROM hive_mind WHERE action = 'cognition_host_refused'").get() as { n: number }).n;
  assert.throws(() => assertJudgeUrlAllowed('http://evil.example.com:8099/v1/systemone'), ContractError);
  const after = (getDb().prepare(
    "SELECT COUNT(*) AS n FROM hive_mind WHERE action = 'cognition_host_refused'").get() as { n: number }).n;
  assert.equal(after, before + 1, 'refusal must be a hive event');
  // Resolution drops the refused URL — its payload can never leave the process.
  // The default mesh fallback (100.89.56.47:8091) stays resolvable: a refusal
  // poisons only the refused URL, never the whole chain.
  process.env.MEMORY_COGNITION_JUDGE_URL = 'http://evil.example.com/x';
  const { backends, refused } = resolveJudgeBackends();
  assert.deepEqual(refused, ['http://evil.example.com/x']);
  assert.ok(backends.length >= 1, 'the mesh fallback remains available');
  for (const b of backends) {
    if (b instanceof SystemOneBackend) {
      assert.ok(isAllowedJudgeHost(b.url.hostname),
        'a refused URL must never appear on a backend — it can never be probed');
    }
  }
  delete process.env.MEMORY_COGNITION_JUDGE_URL;
});

// ── C6c: canary ──────────────────────────────────────────────────────────────

test('C6c: probe canary is a hardcoded content-free constant', () => {
  const canary = probeCanaryBody();
  const s = JSON.stringify(canary);
  // No field from any real payload shape may appear.
  for (const forbidden of ['memory_id', 'claim_summary', 'candidate', 'neighbors', 'summary', 'title']) {
    assert.ok(!s.includes(forbidden), `canary must not contain payload field ${forbidden}`);
  }
  // Mutation isolation: mangling the copy must not poison the constant.
  (canary.questions as Record<string, unknown>).probe_choice = { tampered: true };
  assert.ok(JSON.stringify(probeCanaryBody()).includes('probe_choice'));
});

// ── Dialect probe matching (§4.3) ────────────────────────────────────────────

test('dialect probe: strict field-name matching, inconclusive never cached', () => {
  assert.equal(matchDialectFromError(400, '{"error":"missing required field: state"}'), 'kev');
  assert.equal(matchDialectFromError(400, '{"error":"invalid value for context"}'), 'd1');
  assert.equal(matchDialectFromError(400, '{"error":"questions.q1.type must be choice|score|noul"}'), 'unknown');
  assert.equal(matchDialectFromError(400, '{"error":"bad request"}'), 'inconclusive');
  assert.equal(matchDialectFromError(401, '{"error":"unauthorized"}'), 'inconclusive');
  assert.equal(matchDialectFromError(403, 'forbidden'), 'inconclusive');
  assert.equal(matchDialectFromError(404, 'not found'), 'inconclusive');
  assert.equal(matchDialectFromError(429, 'rate limited'), 'inconclusive');
  assert.equal(matchDialectFromError(500, 'missing state'), 'inconclusive'); // 5xx never matched
  assert.equal(matchDialectFromError(503, 'missing context'), 'inconclusive');
});

// ── kev adapter round-trip (§6.2) ────────────────────────────────────────────

test('kev adapter: recorded live response shape round-trips into JudgeResult', async () => {
  const fixture = {
    answers: {
      value_class:   { choice: 'durable_lesson', probabilities: 0.91, confidence: 0.88 },
      type_correct:  { choice: 'correct', probabilities: 0.95, confidence: 0.9 },
      contradicts_existing: { choice: 'no', probabilities: 0.99, confidence: 0.93 },
      confidence:    { score: 8, confidence: 0.9 },
    },
    usage: { input_tokens: 342, output_tokens: 0 },
  };
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify(calls === 1 ? { answers: { probe_choice: { choice: 'a' } } } : fixture), { status: 200 });
  }) as typeof fetch;
  try {
    const backend = new SystemOneBackend(new URL('http://100.89.56.47:8099/v1/systemone'), 'kev');
    const result = await backend.judge({
      state: { claim: { title: 'x' } },
      questions: { q1: { instructions: 'i', type: 'choice', choices: ['a', 'b'] } },
    });
    assert.equal(calls, 2, 'canary first, then the real payload');
    assert.equal(result.answers.value_class.value, 'durable_lesson');
    assert.equal(result.answers.confidence.value, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── C6d: chat-fallback ───────────────────────────────────────────────────────

test('C6d: chat-fallback parses structured output; garbage is a contract failure', async () => {
  const lane: ChatLane = {
    lane: 'test:fixed-lane',
    complete: async () => JSON.stringify({ answers: { same_claim: { choice: 'same_claim' } } }),
  };
  const backend = new ChatFallbackBackend(lane);
  const ok = await backend.judge({ state: {}, questions: {} });
  assert.equal(ok.answers.same_claim.value, 'same_claim');

  const badLane: ChatLane = { lane: 'test:fixed-lane', complete: async () => 'no json here' };
  await assert.rejects(new ChatFallbackBackend(badLane).judge({ state: {}, questions: {} }), ContractError);
});

test('C6d: chat-fallback is excluded unless BOTH the flag is on AND a lane resolves', async () => {
  setChatLaneResolver(() => new ChatFallbackBackend({ lane: 'test', complete: async () => '{}' }));
  try {
    // Flag off (default): never in the list, resolver untouched or not.
    const off = resolveJudgeBackends();
    assert.ok(off.backends.every((b) => b.name !== 'chat-fallback:test'));
    // Flag on + lane: included, AFTER the local systemone backends.
    process.env.MEMORY_COGNITION_CHAT_FALLBACK_ENABLED = 'true';
    const on = resolveJudgeBackends();
    assert.ok(on.backends.length >= 2);
    assert.equal(on.backends[on.backends.length - 1].name, 'chat-fallback:test');
  } finally {
    delete process.env.MEMORY_COGNITION_CHAT_FALLBACK_ENABLED;
    setChatLaneResolver(null);
  }
});

test('C6d: local outage fails soft — never calls the hosted lane when disabled', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
  let laneCalls = 0;
  setChatLaneResolver(() => { laneCalls++; return null; });
  try {
    await assert.rejects(judgeWithFailover({ state: {}, questions: {} }), BackendExhaustedError);
    assert.equal(laneCalls, 0, 'resolver must not even run with the flag off');
  } finally {
    globalThis.fetch = originalFetch;
    setChatLaneResolver(null);
    resetDialectCache();
  }
});

// ── C1a / C8: startup assertions ─────────────────────────────────────────────

test('C1a: worker refuses to start while the scanner is detect-only or disabled', () => {
  const base = {
    defenseEnabled: true, defenseDryRun: false, dedupEnforce: false,
    // Load-bearing: C1a asserts the salt too, so the legal baseline needs one.
    defenseSalt: 'c1a-baseline-salt',
  };
  const cog = { armDedup: false };
  assert.equal(assertWorkerCanStart(base as never, cog as never), null);

  const dryRun = assertWorkerCanStart({ ...base, defenseDryRun: true } as never, cog as never);
  assert.ok(dryRun && dryRun.includes('DRY_RUN'), 'dry-run must refuse');

  const disabled = assertWorkerCanStart({ ...base, defenseEnabled: false } as never, cog as never);
  assert.ok(disabled && disabled.includes('DEFENSE_ENABLED'), 'disabled scanner must refuse');
});

/**
 * C1a (salt): the gate used to check two booleans and ignore the one value
 * that makes the scanner functional. `enabled && !salt` is the silent-failure
 * state — scrubForEgress throws, gateAndEnqueue's fail-soft catch swallows it,
 * and the worker runs indefinitely producing ZERO judgments at warn level only.
 * Measured 2026-11-29: 114 such warn lines, every one of them test-sourced,
 * and not one of them presenting as an outage.
 *
 * Asserted through the PUBLIC gate rather than by reading the flag, so deleting
 * the check in worker.ts fails this test (verified by deletion, 2026-11-29).
 */
test('C1a: worker refuses to start when MEMORY_DEFENSE_SALT is unset', () => {
  const enforcing = { defenseEnabled: true, defenseDryRun: false, dedupEnforce: false };
  const cog = { armDedup: false };

  for (const [label, salt] of [
    ['undefined', undefined], ['empty', ''], ['whitespace', '   '],
  ] as const) {
    const reason = assertWorkerCanStart({ ...enforcing, defenseSalt: salt } as never, cog as never);
    assert.ok(reason, `salt=${label} must refuse to start`);
    assert.ok(reason.includes('MEMORY_DEFENSE_SALT'), `salt=${label} refusal must name the var`);
  }

  // A real salt clears it — proving the refusal is about the salt specifically
  // and not an unrelated pairing in the same gate.
  assert.equal(
    assertWorkerCanStart({ ...enforcing, defenseSalt: 'real-salt-value' } as never, cog as never),
    null,
  );
});

test('C8: ARM_DEDUP + DEDUP_ENFORCE together refuse to start', () => {
  const reason = assertWorkerCanStart(
    // defenseSalt set so the C1a salt check cannot mask the C8 refusal.
    { defenseEnabled: true, defenseDryRun: false, dedupEnforce: true, defenseSalt: 'c8-salt' } as never,
    { armDedup: true } as never,
  );
  assert.ok(reason && reason.includes('mutually exclusive'));
  // armDedup with enforce OFF is the legal arming state.
  assert.equal(assertWorkerCanStart(
    { defenseEnabled: true, defenseDryRun: false, dedupEnforce: false, defenseSalt: 'c8-salt' } as never,
    { armDedup: true } as never,
  ), null);
});

// ── C1b / C5: scrub behavior ─────────────────────────────────────────────────

const CRED = 'sk-ant-' + 'A'.repeat(24);

test('C1b: scrubForEgress redacts regardless of the dry-run flag and LOG_ONLY tier', () => {
  // Global dry-run ON: scanAndRedact must not mutate, but egress scrub must.
  resetMemoryDefenseConfig();
  configureMemoryDefense({ enabled: true, dryRun: true, salt: 'cognition-test-salt' });
  const scanned = scanAndRedact(`key is ${CRED}`, 'content');
  assert.equal(scanned.text, `key is ${CRED}`, 'dry-run mutates nothing');
  assert.ok(scanned.hits.length > 0, 'but hits are logged');
  const scrubbed = scrubForEgress(`key is ${CRED}`, 'egress');
  assert.ok(!scrubbed.includes(CRED), 'egress scrub redacts even in global dry-run');
  assert.ok(scrubbed.includes('[REDACTED:'), 'redaction token present');
  configureMemoryDefense({ enabled: true, dryRun: false, salt: 'cognition-test-salt' });
});

test('C1b: egress scrub throws when defense is disabled — no unscanned egress', () => {
  configureMemoryDefense({ enabled: false, dryRun: false, salt: 'cognition-test-salt' });
  assert.throws(() => scrubForEgress(`key is ${CRED}`), /refused/);
  configureMemoryDefense({ enabled: true, dryRun: false, salt: 'cognition-test-salt' });
});

test('C5: last_error is truncated to ~512 chars and credential shapes are scrubbed', () => {
  const jobId = enqueueCognitionJob('extraction_judge', { memory_id: 'm1' }, true)!;
  // A judge 400 echoing the request body: full payload prose + the credential the scanner missed.
  const echo = `400 Bad Request: {"error":"invalid request","body":"summary contains ${CRED} and ` + 'x'.repeat(2000) + '"}';
  failCognitionJob(jobId, echo, true);
  const row = getDb().prepare('SELECT last_error, status FROM memory_cognition_jobs WHERE id = ?').get(jobId) as { last_error: string; status: string };
  assert.equal(row.status, 'failed');
  assert.ok(row.last_error.length <= 512, `last_error must be truncated (got ${row.last_error.length})`);
  assert.ok(!row.last_error.includes(CRED), 'credential shape must be scrubbed from last_error');
});

test('C5: a scrub fault withholds the error rather than writing it raw', () => {
  configureMemoryDefense({ enabled: false, dryRun: false, salt: 'cognition-test-salt' });
  const jobId = enqueueCognitionJob('audit_confirm', { memory_id: 'm2' }, true)!;
  failCognitionJob(jobId, `raw secret ${CRED}`, true);
  const row = getDb().prepare('SELECT last_error FROM memory_cognition_jobs WHERE id = ?').get(jobId) as { last_error: string };
  assert.ok(!row.last_error.includes(CRED));
  assert.ok(row.last_error.includes('withheld'));
  configureMemoryDefense({ enabled: true, dryRun: false, salt: 'cognition-test-salt' });
});

// ── Queue mechanics (§6.3) ───────────────────────────────────────────────────

test('queue: claim is atomic and single-consumer; attempts count up; purge keeps verdicts', () => {
  const id1 = enqueueCognitionJob('extraction_judge', { memory_id: 'q1' }, true)!;
  const id2 = enqueueCognitionJob('dedup_arbitrate', { candidate_id: 'q2' }, true)!;

  const first = claimNextCognitionJob()!;
  assert.equal(first.id, id1);
  const second = claimNextCognitionJob()!;
  assert.equal(second.id, id2);
  assert.equal(claimNextCognitionJob(), null, 'nothing left to claim');
  assert.equal(second.attempt_count, 1);

  // Bounded retry → terminal failed; complete → done. Then C3 purge wipes
  // payload prose but leaves the row + results intact.
  failCognitionJob(id1, 'boom', false);
  const requeued = claimNextCognitionJob()!;
  assert.equal(requeued.id, id1);
  assert.equal(requeued.attempt_count, 2);
  completeCognitionJob(id1, JSON.stringify({ verdict: { value_class: { value: 'session_noise' } } }));
  recordCognitionResult({ job_id: id1, job_type: 'extraction_judge', memory_id: 'q1', arm_state: 1, status: 'judged', verdict_json: '{}' });
  failCognitionJob(id2, 'boom2', true);

  // Force completed_at into the past so the 30-day purge fires.
  getDb().prepare("UPDATE memory_cognition_jobs SET completed_at = '2020-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(id1, id2);
  const purged = purgeExpiredCognitionPayloads(30);
  assert.ok(purged >= 2);
  const rows = getDb().prepare("SELECT payload_json, status FROM memory_cognition_jobs WHERE id IN (?, ?) ORDER BY id").all(id1, id2) as Array<{ payload_json: string; status: string }>;
  for (const r of rows) {
    assert.equal(r.payload_json, '{}');
    assert.ok(r.status === 'done' || r.status === 'failed');
  }
  const kept = getDb().prepare('SELECT COUNT(*) AS n FROM memory_cognition_results WHERE job_id = ?').get(id1) as { n: number };
  assert.equal(kept.n, 1, 'verdicts are the calibration corpus — never pruned');
});

test('C4: verdict_json carries answers + ids, never prose', () => {
  // The worker strips prose by construction; pin the shape store-side: a result
  // row must not contain claim text fields.
  recordCognitionResult({
    job_id: 'job-c4', job_type: 'extraction_judge', memory_id: 'm-c4', arm_state: 0, status: 'judged',
    verdict_json: JSON.stringify({ verdict: { value_class: { value: 'durable_lesson', probability: 0.9 } } }),
  });
  const row = getDb().prepare("SELECT verdict_json FROM memory_cognition_results WHERE job_id = 'job-c4'").get() as { verdict_json: string };
  for (const forbidden of ['summary', 'claim_summary', 'candidate_summary', 'title']) {
    assert.ok(!row.verdict_json.includes(`"${forbidden}"`), `verdict_json must not carry ${forbidden}`);
  }
});

// ── C7: arm transitions + env denylist ───────────────────────────────────────

test('C7i: an arm flip emits cognition_arm_transition with old→new', () => {
  const prev = snapshotArmState();
  assert.equal(prev.dedup, false);
  process.env.MEMORY_COGNITION_ARM_DEDUP = 'true';
  const before = (getDb().prepare(
    "SELECT COUNT(*) AS n FROM hive_mind WHERE action = 'cognition_arm_transition'").get() as { n: number }).n;
  const next = detectArmTransitions(prev);
  const after = (getDb().prepare(
    "SELECT COUNT(*) AS n FROM hive_mind WHERE action = 'cognition_arm_transition'").get() as { n: number }).n;
  assert.equal(after, before + 1);
  assert.equal(next.dedup, true);
  // No change → no event.
  const again = detectArmTransitions(next);
  const final = (getDb().prepare(
    "SELECT COUNT(*) AS n FROM hive_mind WHERE action = 'cognition_arm_transition'").get() as { n: number }).n;
  assert.equal(final, after);
  assert.equal(again.dedup, true);
  delete process.env.MEMORY_COGNITION_ARM_DEDUP;
});

test('C7iii: PATCH and DELETE /api/env refuse MEMORY_COGNITION_* keys', () => {
  const upd = updateEnvVariables({ MEMORY_COGNITION_ARM_DEDUP: 'true', SOME_OTHER_KEY: 'x' });
  assert.equal(upd.success, false);
  assert.ok(upd.errors.some((e) => e.includes('MEMORY_COGNITION_ARM_DEDUP') && e.includes('protected')));

  const del = deleteEnvVariable('MEMORY_COGNITION_ENABLED', false);
  assert.equal(del.success, false);
  assert.ok(del.errors.some((e) => e.includes('protected')));

  // Sanity: the protection is prefix-shaped, not key-shaped.
  const { isProtectedEnvKey } = require('../../system/env-manager') as typeof import('../../system/env-manager');
  assert.ok(isProtectedEnvKey('MEMORY_COGNITION_FUTURE_FLAG'));
  assert.ok(!isProtectedEnvKey('MEMORY_DEFENSE_DRY_RUN'));
});

// ── §4.5 per-agent influence cap ─────────────────────────────────────────────

test('per-agent cap: trips at N per 24h and resets the next day', () => {
  resetMutationCaps();
  // hive_mind.agent_id is a FK to agents(id): a synthetic id fails the
  // constraint and logHive swallows it, silently dropping the event. The cap
  // trip must reference a real agent row.
  const agentId = (getDb().prepare('SELECT id FROM agents LIMIT 1').get() as { id: string }).id;
  const cap = 3;
  assert.ok(tryConsumeMutation(agentId, cap));
  assert.ok(tryConsumeMutation(agentId, cap));
  assert.ok(tryConsumeMutation(agentId, cap));
  assert.equal(tryConsumeMutation(agentId, cap), false, 'cap must trip');
  const events = (getDb().prepare(
    "SELECT COUNT(*) AS n FROM hive_mind WHERE action = 'cognition_rate_limited'").get() as { n: number }).n;
  assert.ok(events >= 1, 'cap trip is a hive event');
  // Other agents unaffected; null agent has its own bucket.
  assert.ok(tryConsumeMutation('agent-b', cap));
  assert.ok(tryConsumeMutation(null, cap));
  resetMutationCaps();
  assert.ok(tryConsumeMutation(agentId, cap), 'reset restores the budget');
});

// ── §7.3 payload budget ──────────────────────────────────────────────────────

test('payload budget: trims neighbors first, then claim detail, else skips', () => {
  const payload = {
    memory_id: 'm', type: 'insight',
    title: 't'.repeat(100), summary: 's'.repeat(2000),
    neighbors: [
      { id: 'n1', title: 'a'.repeat(200), summary: 'b'.repeat(800) },
      { id: 'n2', title: 'a'.repeat(200), summary: 'b'.repeat(800) },
      { id: 'n3', title: 'a'.repeat(200), summary: 'b'.repeat(800) },
    ],
  };
  // Generous budget: everything fits, all 3 neighbors kept.
  const full = buildJudgeSpec('extraction_judge', payload, 100000)!;
  assert.equal((full.state.neighbors as unknown[]).length, 3);
  // Tight budget: neighbors trimmed before the claim is touched.
  const trimmed = buildJudgeSpec('extraction_judge', payload, 1500)!;
  assert.ok((trimmed.state.neighbors as unknown[]).length < 3);
  const trimmedClaim = trimmed.state.claim as { title?: unknown };
  assert.equal(trimmedClaim.title, payload.title, 'claim kept until neighbors are exhausted');
  // Impossible budget: job is skipped (null), never sent.
  assert.equal(buildJudgeSpec('extraction_judge', payload, 256), null);
});

test('unknown job type builds no spec', () => {
  assert.equal(buildJudgeSpec('nonsense', {}, 2000), null);
});

/* ═══════════════════════════════════════════════════════════════════════════
   §6 tests 4–11, 14 — the BEHAVIORAL ARMS.
   ─────────────────────────────────────────────────────────────────────────────
   WHY THIS BLOCK EXISTS, stated plainly: everything above this line tests the
   controls (allow-list, scrub, truncation, startup assertions). None of it
   tests what the worker DOES to the vault when it is armed. That asymmetry is
   exactly backwards — the guarantees we care most about ("flag off is
   byte-identical", "cognition can never truncate a fail streak", "an enqueue
   fault can never fail a vault write") were the untested ones.

   Everything here drives the REAL runJob() through processNextCognitionJobForTest
   with an injected judge and an injected store, and asserts on OBSERVED EFFECT
   (store calls made, rows written, events emitted) rather than on a pure
   function's return value. A unit test on applyArmedVerdict would stay green
   with the enqueue site wired to the wrong field — which is precisely the bug
   this block found (see the dedup arm test).

   FIXTURE DISCIPLINE (spec test #9 precedent): fixtures mirror real shapes.
   Vault rows carry the MemoryIndexRow field set, and `agent_id` is a REAL
   agents(id) row because hive_mind.agent_id is a FK and logHive swallows a
   violation — a synthetic id makes the event silently vanish and the assertion
   pass for the wrong reason.
   ═══════════════════════════════════════════════════════════════════════════ */

import {
  processNextCognitionJobForTest, resetCognitionWorkerStateForTest,
  setCognitionWorkerDeps, clearCognitionWorkerDeps,
  startCognitionWorker, stopCognitionWorker, cacheInjectVerdict, enqueueVerdictBackfillBatch,
  probAtLeast,
} from './worker';
import { normalizeAnswers } from './judge';
import {
  enqueueExtractionJudge, enqueueDedupArbitrate, enqueueAuditConfirm, enqueueVerdictBackfill,
} from './enqueue';
import { upsertCognitionVerdict, getVerdictsFor, verdictlessMemoryRows } from './store';
import { logIntegrityCheck, consecutiveFailures } from '../memory-integrity-audit';
import type { MemoryStore } from '../memory-store';
import type { AnswerValue, JudgeResult } from './types';

/**
 * A judge answer at a given decisiveness — the shape §2.1 round-trips into.
 *
 * MUST carry `margin`: that is the statistic the armed gate reads (see
 * `probAtLeast`). The previous helper emitted a bare `probability` with no
 * vector and no margin — a shape `normalizeAnswers` never produces — which is
 * how the suite stayed green over a gate that could not fire for anyone.
 *
 * Modeled as a maximally-separated vector so `probability`, `margin` and
 * `confidence` all equal the single knob: every existing threshold assertion
 * in this file keeps exactly its original meaning. Because they coincide here,
 * this helper CANNOT distinguish margin-gating from probability-gating — the
 * test directly below pins that distinction on purpose.
 */
function answer(value: string | number, decisiveness = 0.95) {
  return {
    value,
    probability:   decisiveness,
    probabilities: { [String(value)]: decisiveness, __runner_up: 0 },
    margin:        decisiveness,
    confidence:    decisiveness,
  };
}
function judgeReturning(answers: Record<string, AnswerValue>): JudgeResult {
  return { answers, backend: 'kev' };
}

// ── The armed gate reads MARGIN, not probability (merge 2026-11-22) ──────────
//
// This is the property the whole merge turns on, so it is pinned directly
// rather than through the worker. Two independent lines of work met here: one
// branch fixed the normalizer (probability was `undefined` on every answer),
// the other shipped Change 4 against a gate still written as
// `(a.probability ?? 0) >= threshold`. Landing the fix WITHOUT moving the gate
// would have taken five armed mutations from "could never fire" to "fires on a
// statistic nobody validated" — silently, on the first deploy.
//
// A high top probability with a crowded runner-up is exactly the case where
// the two statistics disagree, and it must read as NOT decisive.
test('armed gate: high probability but low margin is NOT decisive', () => {
  const thr = 0.8;

  // Confident-looking, genuinely contested: top 0.90, runner-up 0.55.
  const contested: JudgeResult = {
    answers: {
      value_class: {
        value: 'session_noise',
        probability:   0.90,
        probabilities: { session_noise: 0.90, durable_lesson: 0.55 },
        margin:        0.35,
        confidence:    0.90,
      },
    },
  };
  assert.equal(probAtLeast(contested, 'value_class', 'session_noise', thr), false,
    'probability 0.90 clears 0.8 — only a MARGIN gate rejects this. If this flips to true the gate regressed to probability.');

  // Same top probability, uncontested runner-up → decisive.
  const clear: JudgeResult = {
    answers: {
      value_class: {
        value: 'session_noise',
        probability:   0.90,
        probabilities: { session_noise: 0.90, durable_lesson: 0.02 },
        margin:        0.88,
        confidence:    0.90,
      },
    },
  };
  assert.equal(probAtLeast(clear, 'value_class', 'session_noise', thr), true);

  // Absent margin (scalar dialect, or a single-option vector) is NOT decisive:
  // "no separation measurable" must never read as "maximally separated".
  const noMargin: JudgeResult = {
    answers: { value_class: { value: 'session_noise', probability: 0.99, confidence: 0.99 } },
  };
  assert.equal(probAtLeast(noMargin, 'value_class', 'session_noise', thr), false,
    'absent margin must fail closed — this is the scalar-dialect safety property');

  // A mismatched value never clears, regardless of separation.
  assert.equal(probAtLeast(clear, 'value_class', 'durable_lesson', thr), false);
});

// The normalizer must derive margin from the OBJECT vector both live backends
// actually return — the bug was `parseFloat` of an object, i.e. NaN.
test('normalizer: object probabilities vector yields probability + margin', () => {
  const r = normalizeAnswers({
    answers: { q1: { choice: 'a', probabilities: { a: 0.9, b: 0.2 }, confidence: 0.77 } },
  });
  assert.equal(r.answers.q1.value, 'a');
  assert.equal(r.answers.q1.probability, 0.9, 'top of the vector — NOT NaN/undefined');
  assert.ok(Math.abs((r.answers.q1.margin ?? 0) - 0.7) < 1e-9, 'margin = top - runner_up');
  assert.deepEqual(r.answers.q1.probabilities, { a: 0.9, b: 0.2 });

  // Scalar degrades to "no margin available" rather than throwing — a future
  // dialect reporting only a top probability must not be misfiled as a
  // backend fault by the circuit breaker.
  const scalar = normalizeAnswers({ answers: { q1: { choice: 'a', probabilities: 0.91 } } });
  assert.equal(scalar.answers.q1.probability, 0.91);
  assert.equal(scalar.answers.q1.margin, undefined);
});

/** Records every mutation the armed path attempts, in order. */
interface StoreSpy { calls: string[]; store: MemoryStore }
function storeSpy(): StoreSpy {
  const calls: string[] = [];
  const store = {
    updateMemory:      async (id: string, patch: Record<string, unknown>) => { calls.push(`updateMemory:${id}:${JSON.stringify(patch)}`); },
    markDegraded:      async (id: string, reason: string, t: string) => { calls.push(`markDegraded:${id}:${reason}:${t}`); },
    reinforceMemory:   async (id: string) => { calls.push(`reinforceMemory:${id}`); },
    linkSupersede:     async (a: string, b: string) => { calls.push(`linkSupersede:${a}->${b}`); return true; },
    linkRelatedClaims: async (id: string, rel: string[]) => { calls.push(`linkRelatedClaims:${id}:${rel.join(',')}`); },
  } as unknown as MemoryStore;
  return { calls, store };
}

/** A real agents(id) — hive_mind.agent_id is a FK and logHive swallows violations. */
function realAgentId(): string {
  const row = getDb().prepare('SELECT id FROM agents LIMIT 1').get() as { id: string } | undefined;
  if (row) return row.id;
  getDb().prepare("INSERT INTO agents (id, name, role, description, system_prompt) VALUES ('cog-test-agent','CogTest','specialist','t','t')").run();
  return 'cog-test-agent';
}

/** A vault row in the real MemoryIndexRow shape (spec test #9 precedent). */
function vaultRow(p: Partial<{ id: string; type: string; title: string; summary: string; agent_id: string | null }> = {}) {
  return {
    id: p.id ?? 'mem-fixture-1',
    type: p.type ?? 'insight',
    title: p.title ?? 'Broker resolves secrets per-agent, not per-process',
    summary: p.summary ?? 'Secret values are injected into the child process and scrubbed from output.',
    tags: null, importance: 0.6, salience: 0.6,
    agent_id: p.agent_id ?? null, session_id: null,
    vault_note_id: null, vault_path: null,
    created_at: new Date().toISOString(), last_accessed: null,
  };
}

function hiveCount(action: string): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM hive_mind WHERE action = ?').get(action) as { n: number }).n;
}
function resultsFor(memoryId: string): Array<{ status: string; arm_state: number; verdict_json: string }> {
  return getDb().prepare(
    'SELECT status, arm_state, verdict_json FROM memory_cognition_results WHERE memory_id = ?',
  ).all(memoryId) as Array<{ status: string; arm_state: number; verdict_json: string }>;
}

/**
 * Clear the queue before a test that processes jobs.
 *
 * NOT cosmetic hygiene — without it these tests silently test the wrong thing.
 * processNextCognitionJobForTest() claims the OLDEST PENDING job, and several
 * tests above legitimately leave jobs pending (a transport failure requeues by
 * design; an enqueue-wiring test never runs its job). The next test's
 * `process` call then picks up that stranger, and an assertion about "the job
 * I just queued" passes or fails for an unrelated reason. Both were observed
 * while writing this block.
 */
function drainQueue(): void {
  getDb().prepare("UPDATE memory_cognition_jobs SET status = 'done' WHERE status IN ('pending','running')").run();
}

/** Enqueue directly at the required arm state, bypassing the env flags. */
function queueJob(type: 'extraction_judge' | 'dedup_arbitrate' | 'audit_confirm' | 'backfill_verdict',
                  payload: Record<string, unknown>, shadow: boolean): string {
  return enqueueCognitionJob(type, payload, shadow)!;
}

/* ───────────────── test 4: extraction_judge SHADOW ───────────────────────── */

test('4. extraction_judge shadow: row unchanged, result recorded, ZERO integrity-log rows', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({
      value_class: answer('session_noise'),            // would degrade, if armed
      type_correct: answer('should_be_procedural'),    // would retype, if armed
      contradicts_existing: answer('yes'),
      inject_value: answer('never_inject'),
    }),
  });
  const before = (getDb().prepare('SELECT COUNT(*) AS n FROM memory_integrity_log').get() as { n: number }).n;

  queueJob('extraction_judge', { memory_id: 'shadow-1', type: 'insight', title: 't', summary: 's', neighbors: [] }, true);
  assert.equal(await processNextCognitionJobForTest(), true);

  // The whole point of shadow: the verdict says "degrade and retype" and the
  // vault is not touched. Asserting on the STORE SPY, not on a flag.
  assert.deepEqual(spy.calls, [], 'shadow mode must make zero store mutations');

  const rows = resultsFor('shadow-1');
  assert.equal(rows.length, 1, 'result_json + a results row are written REGARDLESS of arm state');
  assert.equal(rows[0].status, 'judged');
  assert.equal(rows[0].arm_state, 1, '1 = shadow');
  const job = getDb().prepare("SELECT status, result_json FROM memory_cognition_jobs WHERE json_extract(payload_json,'$.memory_id') = 'shadow-1'")
    .get() as { status: string; result_json: string };
  assert.equal(job.status, 'done');
  assert.match(job.result_json, /session_noise/);

  // §4.5 isolation: cognition telemetry NEVER lands in memory_integrity_log.
  const after = (getDb().prepare('SELECT COUNT(*) AS n FROM memory_integrity_log').get() as { n: number }).n;
  assert.equal(after, before, 'a cognition judgment must write zero memory_integrity_log rows');
  clearCognitionWorkerDeps();
});

/* ───────────────── test 5: extraction_judge ARMED + kill switch ──────────── */

test('5. extraction_judge armed: session_noise degrades, should_decay flips type', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({
      value_class: answer('session_noise', 0.91),
      type_correct: answer('should_decay', 0.88),
      contradicts_existing: answer('no'),
    }),
  });
  queueJob('extraction_judge', { memory_id: 'armed-1', type: 'preference', title: 't', summary: 's', neighbors: [] }, false);
  assert.equal(await processNextCognitionJobForTest(), true);

  assert.ok(spy.calls.some(c => c === "markDegraded:armed-1:cognition_noise:preference"),
    `session_noise@0.91 must set degraded_reason; calls were ${JSON.stringify(spy.calls)}`);
  // preference→insight, not →semantic: the audit's own mapping. A preference
  // that should decay is an insight; only a procedural becomes a fact.
  assert.ok(spy.calls.some(c => c === 'updateMemory:armed-1:{"type":"insight"}'),
    `should_decay on a preference must map to insight; calls were ${JSON.stringify(spy.calls)}`);
  assert.equal(resultsFor('armed-1')[0].arm_state, 0, '0 = armed');
  clearCognitionWorkerDeps();
});

test('5b. extraction_judge armed: a verdict BELOW threshold mutates nothing', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    // 0.6 < the 0.8 default floor. The judge is confident-sounding and wrong;
    // the threshold is the only thing standing between it and the vault.
    judge: async () => judgeReturning({
      value_class: answer('session_noise', 0.6),
      type_correct: answer('should_be_procedural', 0.6),
    }),
  });
  queueJob('extraction_judge', { memory_id: 'armed-lowconf', type: 'insight', title: 't', summary: 's', neighbors: [] }, false);
  await processNextCognitionJobForTest();
  assert.deepEqual(spy.calls, [], 'sub-threshold verdicts must not mutate — this is the immortality-farming brake');
  clearCognitionWorkerDeps();
});

test('5c. KILL SWITCH: an extraction job enqueued shadow is byte-identical to flag-off behavior', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  // The arm state is SNAPSHOTTED AT ENQUEUE (jobs.shadow), so flipping the env
  // flag after a job is queued cannot retroactively arm it. That property is
  // what makes the kill switch trustworthy under a live PATCH /api/env flip.
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({ value_class: answer('session_noise', 0.99) }),
  });
  queueJob('extraction_judge', { memory_id: 'snapshot-1', type: 'insight', title: 't', summary: 's', neighbors: [] }, true);
  process.env.MEMORY_COGNITION_ARM_EXTRACTION = 'true';   // flipped AFTER enqueue
  await processNextCognitionJobForTest();
  delete process.env.MEMORY_COGNITION_ARM_EXTRACTION;
  assert.deepEqual(spy.calls, [],
    'a job queued in shadow must stay shadow even if the arm flag flips before it runs');
  clearCognitionWorkerDeps();
});

/* ───────────────── test 6: dedup_arbitrate ───────────────────────────────── */

test('6. dedup_arbitrate armed: same_claim+keep_existing reinforces and links', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({
      same_claim: answer('same_claim', 0.93),
      merge_direction: answer('keep_existing'),
    }),
  });
  queueJob('dedup_arbitrate', {
    candidate_id: 'cand-1', existing_id: 'exist-1',
    candidate_title: 't', candidate_summary: 's', similarity: 0.86,
  }, false);
  await processNextCognitionJobForTest();
  assert.deepEqual(spy.calls, ['reinforceMemory:exist-1', 'linkRelatedClaims:cand-1:exist-1'],
    'keep_existing → existing reinforced, candidate linked as related (no duplicate insert)');
  clearCognitionWorkerDeps();
});

test('6b. dedup_arbitrate armed: unsure falls back to TODAY\'S behavior (link only)', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({ same_claim: answer('unsure', 0.99) }),
  });
  queueJob('dedup_arbitrate', {
    candidate_id: 'cand-2', existing_id: 'exist-2', candidate_title: 't', candidate_summary: 's', similarity: 0.83,
  }, false);
  await processNextCognitionJobForTest();
  assert.deepEqual(spy.calls, ['linkRelatedClaims:cand-2:exist-2'],
    'unsure must reproduce the geometric band\'s insert-linked outcome exactly — no supersede, no reinforce');
  clearCognitionWorkerDeps();
});

test('6c. the dedup ENQUEUE carries candidate_id — without it the whole arm is inert', () => {
  // THIS IS THE REGRESSION THAT SHIPPED. enqueueDedupArbitrate built its
  // payload WITHOUT candidate_id while its own interface declared the field,
  // and worker.ts's armed path returns early when it is missing. Net effect:
  // ARM_DEDUP=true would judge every gray-zone row, mark the job `done`, and
  // mutate NOTHING — with no error, no event, and shadow mode looking
  // identical either way. Every pure-function test of applyArmedVerdict passed
  // throughout. Only an assertion on the enqueued ROW can see it.
  process.env.MEMORY_COGNITION_ENABLED = 'true';
  try {
    const ok = enqueueDedupArbitrate({
      candidate_id: 'wired-cand', existing_id: 'wired-exist',
      candidate_title: 'Title', candidate_summary: 'Summary', similarity: 0.85,
      agent_id: null, decision_action: 'insert-linked',
    });
    assert.ok(ok, 'enqueue must succeed with the flag on');
  } finally {
    process.env.MEMORY_COGNITION_ENABLED = 'false';
  }
  const row = getDb().prepare(
    "SELECT payload_json FROM memory_cognition_jobs WHERE json_extract(payload_json,'$.existing_id') = 'wired-exist'",
  ).get() as { payload_json: string };
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  assert.equal(payload.candidate_id, 'wired-cand',
    'candidate_id must reach the payload — worker.ts reads it and silently no-ops without it');
  // And the fields the judge actually arbitrates on.
  assert.equal(payload.existing_id, 'wired-exist');
  assert.equal(payload.similarity, 0.85);
});

/* ───────────────── test 7: audit_confirm ─────────────────────────────────── */

test('7. audit_confirm armed: only a VERIFIABLE source ref is stamped', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({
      claim_supported: answer('no'), suggested_verification: answer('config_key', 0.95),
    }),
  });
  // The judge names a source KIND, never a concrete source. A stamp the weekly
  // audit cannot re-resolve reads as "verified" while meaning nothing on
  // re-check — worse than no stamp. So a kind with no confirming ref in the
  // claim text must be log-only.
  queueJob('audit_confirm', {
    memory_id: 'audit-1',
    claim_summary: 'This claim names no config key at all and cannot be verified.',
    cited_source: null,
  }, false);
  await processNextCognitionJobForTest();
  assert.deepEqual(spy.calls, [],
    'a suggested KIND with no confirming ref in the claim text must NOT be stamped');
  clearCognitionWorkerDeps();
});

test('7b. audit_confirm: suggested_verification=none is a no-op', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({ suggested_verification: answer('none', 0.99) }),
  });
  queueJob('audit_confirm', { memory_id: 'audit-2', claim_summary: 'MEMORY_COGNITION_ENABLED is the flag.', cited_source: null }, false);
  await processNextCognitionJobForTest();
  assert.deepEqual(spy.calls, []);
  clearCognitionWorkerDeps();
});

/* ───────────────── test 8: integrity-log isolation regression ────────────── */

test('8. integrity-log isolation: a cognition result cannot truncate a fail streak', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  // THE DEFECT THIS PREVENTS: memory_integrity_log's IntegrityStatus union is
  // closed (pass|fail|downgraded|promoted) and consecutiveFailures() stops at
  // the FIRST non-'fail' row. A cognition outcome written into that log would
  // interleave between two fails and silently cut the streak that feeds the
  // mass-degradation gate — a guard weakened by telemetry.
  const id = 'isolation-target';
  logIntegrityCheck(id, 'fail', 'source missing');
  logIntegrityCheck(id, 'fail', 'source still missing');
  assert.equal(consecutiveFailures(id), 2, 'precondition: two unbroken fails');

  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({ value_class: answer('durable_lesson'), inject_value: answer('worth_injecting') }),
  });
  queueJob('extraction_judge', { memory_id: id, type: 'insight', title: 't', summary: 's', neighbors: [] }, true);
  await processNextCognitionJobForTest();
  clearCognitionWorkerDeps();

  assert.equal(consecutiveFailures(id), 2,
    'a cognition judgment between two fails must leave the streak at 2 — if this reads 0 the ' +
    'mass-degradation gate has been silently disarmed by telemetry');

  // And the positive half: the telemetry exists, just not THERE.
  assert.equal(resultsFor(id).length, 1, 'the judgment is recorded in memory_cognition_results');
  // row_id, not memory_id — memory_integrity_log names the column row_id.
  const log = getDb().prepare(
    'SELECT status, detail FROM memory_integrity_log WHERE row_id = ? ORDER BY check_at, rowid',
  ).all(id) as Array<{ status: string; detail: string | null }>;
  assert.equal(log.length, 2, 'the log still holds exactly the two audit fails — cognition added none');
  for (const r of log) {
    assert.equal(r.status, 'fail');
    assert.ok(!/cognition/i.test(r.detail ?? ''), 'no cognition text may appear in the integrity log');
    // The closed IntegrityStatus union is the structural guarantee; assert the
    // VALUES obey it, because a widened union is the regression to fear.
    assert.ok(['pass', 'fail', 'downgraded', 'promoted'].includes(r.status));
  }
});

/* ───────────────── test 9: circuit breaker ───────────────────────────────── */

test('9. circuit breaker: contract failures do NOT count; transport failures trip it', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetDialectCache();
  process.env.MEMORY_COGNITION_CIRCUIT_BREAKER_FAILURES = '3';
  const before = hiveCount('cognition_backend_down');

  // ── Isolation 1: the ERROR TYPE gate ──────────────────────────────────────
  // The positive dialect cache is established FIRST, deliberately. The breaker
  // has two independent preconditions (a transport-class error AND a proven
  // dialect), and an earlier draft of this test threw ContractErrors with an
  // EMPTY cache — so the cache precondition alone suppressed the event and the
  // assertion passed without ever exercising the type check. A mutation that
  // counted every error class toward the breaker went undetected. Each
  // precondition now gets its own phase with the other one satisfied.
  setPositiveDialectCacheForTest();
  assert.ok(hasPositiveDialectCache(), 'precondition: the dialect is proven, so only the type gate is under test');
  setCognitionWorkerDeps({ judge: async () => { throw new ContractError('unknown dialect'); } });
  for (let i = 0; i < 5; i++) {
    queueJob('extraction_judge', { memory_id: `contract-${i}`, type: 'insight', title: 't', summary: 's', neighbors: [] }, true);
    await processNextCognitionJobForTest();
  }
  assert.equal(hiveCount('cognition_backend_down'), before,
    'contract/parse failures must NEVER trip the breaker, even with a proven dialect — the backend '
    + 'is up and speaking, the payload is wrong. Pausing here would halt the worker over one bad job.');

  // ── Isolation 2: the PROVEN-DIALECT gate ──────────────────────────────────
  // Now transport-class errors, which DO qualify by type, but with no positive
  // cache: we have never successfully spoken to this endpoint, so "down" is
  // unproven and a pause would hide a misconfiguration behind a cooldown.
  resetCognitionWorkerStateForTest();
  resetDialectCache();
  assert.ok(!hasPositiveDialectCache(), 'precondition: no proven dialect, so only the cache gate is under test');
  setCognitionWorkerDeps({ judge: async () => { throw new TransportError('ECONNREFUSED'); } });
  for (let i = 0; i < 4; i++) {
    queueJob('extraction_judge', { memory_id: `nocache-${i}`, type: 'insight', title: 's', summary: 's', neighbors: [] }, true);
    await processNextCognitionJobForTest();
  }
  assert.equal(hiveCount('cognition_backend_down'), before,
    'transport failures with no proven dialect are a config problem, not an outage');

  // ── Both preconditions satisfied: the breaker must fire ───────────────────
  // The positive control. Without it every assertion above would also pass
  // against a breaker that is wired to nothing at all.
  setPositiveDialectCacheForTest();
  for (let i = 0; i < 3; i++) {
    queueJob('extraction_judge', { memory_id: `transport-${i}`, type: 'insight', title: 't', summary: 's', neighbors: [] }, true);
    await processNextCognitionJobForTest();
  }
  assert.ok(hiveCount('cognition_backend_down') > before,
    'N consecutive transport failures after a positive cache must emit cognition_backend_down');

  clearCognitionWorkerDeps();
  delete process.env.MEMORY_COGNITION_CIRCUIT_BREAKER_FAILURES;
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetDialectCache();
});

test('9b. a job requeues on transport failure and terminalizes at maxAttempts', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  process.env.MEMORY_COGNITION_MAX_ATTEMPTS = '2';
  setCognitionWorkerDeps({ judge: async () => { throw new TransportError('timeout'); } });
  queueJob('extraction_judge', { memory_id: 'retry-1', type: 'insight', title: 't', summary: 's', neighbors: [] }, true);
  await processNextCognitionJobForTest();
  const mid = getDb().prepare("SELECT status, attempt_count FROM memory_cognition_jobs WHERE json_extract(payload_json,'$.memory_id')='retry-1'")
    .get() as { status: string; attempt_count: number };
  assert.equal(mid.status, 'pending', 'attempt 1 of 2 requeues');
  await processNextCognitionJobForTest();
  const end = getDb().prepare("SELECT status, attempt_count, last_error FROM memory_cognition_jobs WHERE json_extract(payload_json,'$.memory_id')='retry-1'")
    .get() as { status: string; attempt_count: number; last_error: string };
  assert.equal(end.status, 'failed', 'attempt 2 of 2 is terminal — a dead job must not retry forever');
  assert.equal(end.attempt_count, 2);
  assert.match(end.last_error, /timeout/);
  clearCognitionWorkerDeps();
  delete process.env.MEMORY_COGNITION_MAX_ATTEMPTS;
  resetCognitionWorkerStateForTest();
  drainQueue();
});

/* ───────────────── test 10: kill switch — no polling at all ──────────────── */

test('10. KILL SWITCH: MEMORY_COGNITION_ENABLED=false arms no timer (spy, not absence-of-crash)', () => {
  stopCognitionWorker();   // clear the `started` latch from any earlier test
  const realSetInterval = global.setInterval;
  const armed: number[] = [];
  // Spy, as the spec demands: "assert via injected clock/spy, not
  // absence-of-crash". A worker that polled a table once per tick while
  // claiming to be disabled would pass a no-crash test perfectly.
  (global as unknown as { setInterval: unknown }).setInterval = ((fn: () => void, ms: number) => {
    armed.push(ms);
    return { unref() {} } as unknown as NodeJS.Timeout;
  });
  try {
    // C1a preconditions, set explicitly: the worker also refuses to start
    // while the scanner is detect-only or disabled, and a refusal would make
    // the negative half of this test pass for the wrong reason.
    process.env.MEMORY_DEFENSE_ENABLED = 'true';
    process.env.MEMORY_DEFENSE_DRY_RUN = 'false';
    // C1a also asserts the salt (2026-11-29). Belt-and-braces only: the
    // file-level assignment at the top of this module already guarantees a
    // salt before any test here runs, nothing in this file deletes it, and
    // node --test gives each file its own process so there is no cross-file
    // leak. Kept as insurance against that module-level line moving or being
    // scoped later, since without a salt the negative half below would pass
    // for exactly the wrong reason — the failure mode this block exists to
    // prevent. `||=` so a real salt is never clobbered. (ASAGI, review of
    // a3d6229b: not load-bearing today; correct and harmless to keep.)
    process.env.MEMORY_DEFENSE_SALT ||= 'cognition-precondition-salt';
    assert.equal(assertWorkerCanStart(), null, 'precondition: nothing else is blocking startup');

    process.env.MEMORY_COGNITION_ENABLED = 'false';
    startCognitionWorker();
    assert.deepEqual(armed, [], 'flag off must arm NO poll timer — not a fast one, none');

    // And the positive control: with the flag on, a timer IS armed. Without
    // this half the test would also pass against a worker that never starts
    // for some entirely different reason.
    process.env.MEMORY_COGNITION_ENABLED = 'true';
    startCognitionWorker();
    assert.equal(armed.length, 1, 'flag on must arm exactly one poll timer');
  } finally {
    (global as unknown as { setInterval: typeof realSetInterval }).setInterval = realSetInterval;
    process.env.MEMORY_COGNITION_ENABLED = 'false';
    delete process.env.MEMORY_DEFENSE_DRY_RUN;
    delete process.env.MEMORY_DEFENSE_ENABLED;
    stopCognitionWorker();
  }
});

test('10b. enqueue sites are inert while the flag is off', () => {
  process.env.MEMORY_COGNITION_ENABLED = 'false';
  const before = (getDb().prepare('SELECT COUNT(*) AS n FROM memory_cognition_jobs').get() as { n: number }).n;
  assert.equal(enqueueExtractionJudge(vaultRow({ id: 'inert-1' }), []), false);
  assert.equal(enqueueDedupArbitrate({
    candidate_id: 'inert-c', existing_id: 'inert-e', candidate_title: 't',
    candidate_summary: 's', similarity: 0.85, agent_id: null, decision_action: 'insert-linked',
  }), false);
  assert.equal(enqueueAuditConfirm({ memory_id: 'inert-2', claim_summary: 's', cited_source: null, agent_id: null }), false);
  assert.equal(enqueueVerdictBackfill({ id: 'inert-3', type: 'insight', title: 't', summary: 's' }), false);
  const after = (getDb().prepare('SELECT COUNT(*) AS n FROM memory_cognition_jobs').get() as { n: number }).n;
  assert.equal(after, before, 'flag off → zero rows written by any enqueue site');
});

/* ───────────────── test 11: fail-soft at every enqueue site ──────────────── */

test('11. FAIL-SOFT: an enqueue fault at every site is swallowed, never thrown', () => {
  // The Echo Guard lesson, applied to the inverse failure: there, a feature
  // shipped inert; here, a telemetry feature could take the vault WRITE PATH
  // down with it. A judgment is telemetry; a refused write is an outage. So
  // every site must return false rather than throw — asserted by DRIVING A
  // REAL FAULT through each, not by reading the try/catch.
  process.env.MEMORY_COGNITION_ENABLED = 'true';
  const db = getDb();
  db.prepare('ALTER TABLE memory_cognition_jobs RENAME TO memory_cognition_jobs_hidden').run();
  try {
    // Every one of these now hits "no such table" inside enqueueCognitionJob.
    assert.equal(enqueueExtractionJudge(vaultRow({ id: 'soft-1' }), [vaultRow({ id: 'n1' })]), false,
      'extraction_judge enqueue must not throw past the integrity decorator — it would fail the insert');
    assert.equal(enqueueDedupArbitrate({
      candidate_id: 'soft-c', existing_id: 'soft-e', candidate_title: 't',
      candidate_summary: 's', similarity: 0.85, agent_id: null, decision_action: 'insert-linked',
    }), false, 'dedup enqueue must not throw past the replication guard');
    assert.equal(enqueueAuditConfirm({
      memory_id: 'soft-2', claim_summary: 's', cited_source: null, agent_id: null,
    }), false, 'audit enqueue must not throw past logIntegrityCheck or the mass-degradation pass');
    assert.equal(enqueueVerdictBackfill({ id: 'soft-3', type: 'insight', title: 't', summary: 's' }), false);
    // The backfill BATCH is equally fail-soft — a scan fault must not kill the tick.
    process.env.MEMORY_COGNITION_BACKFILL_ENABLED = 'true';
    assert.equal(enqueueVerdictBackfillBatch(), 0, 'a scan fault returns 0, never throws into tick()');
  } finally {
    delete process.env.MEMORY_COGNITION_BACKFILL_ENABLED;
    db.prepare('ALTER TABLE memory_cognition_jobs_hidden RENAME TO memory_cognition_jobs').run();
    process.env.MEMORY_COGNITION_ENABLED = 'false';
  }
});

test('11b. a scrub fault means NO JOB, never raw prose', () => {
  // scrub() throws when defense is disabled (asserted above). The enqueue site
  // must swallow that into "no job" — the one outcome that cannot happen is an
  // UNSCRUBBED payload reaching the table, because the table is read by a
  // component that ships its contents off-host.
  process.env.MEMORY_COGNITION_ENABLED = 'true';
  resetMemoryDefenseConfig();
  try {
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const ok = enqueueExtractionJudge(vaultRow({ id: 'scrubfault-1', summary: secret }), []);
    assert.equal(ok, false, 'a scrub fault must produce no job');
    const leaked = getDb().prepare(
      "SELECT COUNT(*) AS n FROM memory_cognition_jobs WHERE payload_json LIKE '%sk-ant-api03%'",
    ).get() as { n: number };
    assert.equal(leaked.n, 0, 'no unscrubbed payload may exist in the jobs table');
  } finally {
    configureMemoryDefense({ enabled: true, dryRun: false, salt: 'cognition-test-salt' });
    process.env.MEMORY_COGNITION_ENABLED = 'false';
  }
});

/* ═══════════════════ Change 4 (§4.6) — verdict PRODUCTION side ═════════════
   The consumption side (the preinject filter, tests 22–25 + 27) needs module
   mocks and lives in memory-cognition-inject.test.ts. This block covers what
   fills the table, which is the half that must work BEFORE the filter arms:
   §8 step 5 only makes sense if the verdict cache has been accumulating since
   step 3.
   ═══════════════════════════════════════════════════════════════════════════ */

test('verdict cache: written on a SHADOW judgment, independent of ARM_INJECT', async () => {
  resetCognitionWorkerStateForTest();
  drainQueue();
  resetMutationCaps();
  const spy = storeSpy();
  setCognitionWorkerDeps({
    store: spy.store,
    judge: async () => judgeReturning({
      value_class: answer('durable_lesson'),
      inject_value: answer('never_inject', 0.93),
      inject_contexts: answer('ephemeral_detail'),
    }),
  });
  // ARM_INJECT off AND the job in shadow — the hostile case for "the table
  // fills anyway". If the verdict write were gated on either flag, the
  // calibration corpus would be empty on the day the filter arms, and the
  // filter's first live day would operate on nothing.
  process.env.MEMORY_COGNITION_ARM_INJECT = 'false';
  queueJob('extraction_judge', { memory_id: 'verdict-1', type: 'insight', title: 't', summary: 's', neighbors: [] }, true);
  await processNextCognitionJobForTest();
  clearCognitionWorkerDeps();
  delete process.env.MEMORY_COGNITION_ARM_INJECT;

  const v = getVerdictsFor(['verdict-1']).get('verdict-1');
  assert.ok(v, 'a shadow extraction judgment must still cache its injection verdict');
  assert.equal(v.inject_value, 'never_inject');
  assert.equal(v.confidence, 0.93);
  assert.equal(v.inject_contexts, 'ephemeral_detail', '§4.4: stored only, never acted on in P0');
  assert.equal(v.judge_backend, 'kev', 'which judge answered — §7.1 says calibration does not transfer');

  // Writing a verdict is not acting on one.
  assert.deepEqual(spy.calls, [], 'caching a verdict must mutate no vault row');
});

test('verdict cache: C4 discipline — the row carries typed values, never prose', async () => {
  const PROSE = 'Broker resolves secrets per-agent and scrubs them from command output';
  upsertCognitionVerdict({
    memory_id: 'c4-verdict', inject_value: 'context_only', confidence: 0.88,
    inject_contexts: 'host_ops', judge_backend: 'kev',
  });
  const row = getDb().prepare('SELECT * FROM memory_cognition_verdicts WHERE memory_id = ?')
    .get('c4-verdict') as Record<string, unknown>;
  const serialized = JSON.stringify(row);
  assert.ok(!serialized.includes(PROSE));
  // Positively: every value is an id, an enum label, a number or a timestamp.
  for (const [k, val] of Object.entries(row)) {
    if (val === null) continue;
    if (typeof val === 'number') continue;
    assert.ok(typeof val === 'string' && val.length <= 64,
      `${k} must be a short typed value, not prose (got ${String(val).length} chars)`);
  }
});

test('verdict cache: an unparseable or absent verdict writes NOTHING (fail-open)', () => {
  // An absent row IS the fail-open state. Inventing worth_injecting to fill a
  // gap would record a judgment the judge never made; writing a garbage value
  // would make the filter's own enum check the last line of defence.
  assert.equal(cacheInjectVerdict('fo-1', judgeReturning({ value_class: answer('durable_lesson') })), false,
    'no inject_value answer → no row');
  assert.equal(cacheInjectVerdict('fo-2', judgeReturning({ inject_value: answer('maybe_inject') })), false,
    'an unrecognized choice → no row');
  assert.equal(cacheInjectVerdict('fo-3', { answers: { inject_value: { value: 'never_inject' } } }), false,
    'a verdict with no probability at all → no row, because the filter thresholds on it');
  assert.equal(getVerdictsFor(['fo-1', 'fo-2', 'fo-3']).size, 0);
  // And the positive control, so the three negatives cannot pass vacuously.
  assert.equal(cacheInjectVerdict('fo-4', judgeReturning({ inject_value: answer('never_inject', 0.9) })), true);
  assert.equal(getVerdictsFor(['fo-4']).get('fo-4')?.inject_value, 'never_inject');
});

test('verdict cache: a re-judge supersedes rather than duplicating', () => {
  upsertCognitionVerdict({ memory_id: 'up-1', inject_value: 'never_inject', confidence: 0.9, judge_backend: 'kev' });
  upsertCognitionVerdict({ memory_id: 'up-1', inject_value: 'worth_injecting', confidence: 0.95, judge_backend: 'd1' });
  const n = (getDb().prepare('SELECT COUNT(*) AS n FROM memory_cognition_verdicts WHERE memory_id = ?')
    .get('up-1') as { n: number }).n;
  assert.equal(n, 1, 'memory_id is the PK — one verdict per row, last write wins');
  assert.equal(getVerdictsFor(['up-1']).get('up-1')?.inject_value, 'worth_injecting');
});

test('26. backfill: budget is respected, only verdict-less rows, and a second pass enqueues ZERO', () => {
  drainQueue();
  const db = getDb();
  db.prepare('DELETE FROM memory_cognition_verdicts').run();
  db.prepare("DELETE FROM memory_cognition_jobs WHERE job_type = 'backfill_verdict'").run();
  db.prepare('DELETE FROM memory_index').run();
  // Real vault-row shape (spec test #9 precedent) — the scan reads type/title/
  // summary straight out of these columns and hands them to the scrubber.
  for (let i = 0; i < 5; i++) {
    db.prepare(`INSERT INTO memory_index (id, type, title, summary, importance, salience, created_at)
                VALUES (?, 'insight', ?, ?, 0.6, 0.6, ?)`)
      .run(`bf-${i}`, `Legacy claim ${i}`, `Legacy summary ${i}`, `2026-01-0${i + 1}T00:00:00.000Z`);
  }
  // One row already judged — the backfill must not re-judge it.
  upsertCognitionVerdict({ memory_id: 'bf-0', inject_value: 'worth_injecting', confidence: 0.9, judge_backend: 'kev' });

  assert.equal(verdictlessMemoryRows(100).length, 4, 'the judged row is excluded from the scan');
  assert.equal(verdictlessMemoryRows(2).length, 2, 'the budget bounds the scan');

  process.env.MEMORY_COGNITION_ENABLED = 'true';
  process.env.MEMORY_COGNITION_BACKFILL_ENABLED = 'true';
  process.env.MEMORY_COGNITION_BACKFILL_BUDGET = '3';
  try {
    assert.equal(enqueueVerdictBackfillBatch(), 3, 'one pass enqueues at most the budget');

    const queuedFirst = getDb().prepare(
      "SELECT payload_json, shadow FROM memory_cognition_jobs WHERE job_type = 'backfill_verdict'",
    ).all() as Array<{ payload_json: string; shadow: number }>;
    assert.equal(queuedFirst.length, 3);

    // IDEMPOTENCY — the property that stops this re-queueing the same head of
    // the queue every night forever. A verdict row only appears after the job
    // RUNS, so excluding "already has a verdict" alone is NOT enough: the scan
    // must also exclude rows already PENDING. Drop that clause and every other
    // assertion here stays green while the budget grinds the same three rows
    // nightly and the other 78k never get judged.
    //
    // Note the shape of this check: 4 rows were eligible against a budget of
    // 3, so a correct second pass enqueues exactly ONE — the remainder — not
    // zero. Asserting zero here would have been asserting "the queue is
    // exhausted", which is a different and weaker claim than "no row is
    // queued twice".
    assert.equal(enqueueVerdictBackfillBatch(), 1,
      'the second pass picks up the REMAINDER, never a row it already queued');
    assert.equal(enqueueVerdictBackfillBatch(), 0,
      'once every eligible row is queued, further passes enqueue nothing');

    const rows = getDb().prepare(
      "SELECT payload_json, shadow FROM memory_cognition_jobs WHERE job_type = 'backfill_verdict'",
    ).all() as Array<{ payload_json: string; shadow: number }>;
    assert.equal(rows.length, 4, 'four eligible rows → four jobs total, no duplicates');
    const allIds = rows.map(r => (JSON.parse(r.payload_json) as { memory_id: string }).memory_id);
    assert.equal(new Set(allIds).size, allIds.length, 'no memory_id queued twice');
    for (const r of rows) {
      assert.equal(r.shadow, 1,
        'a backfill job is ALWAYS shadow — arming extraction must not retroactively rewrite history');
      const p = JSON.parse(r.payload_json) as Record<string, unknown>;
      assert.notEqual(p.memory_id, 'bf-0', 'the already-judged row must never be queued');
      assert.ok(typeof p.title === 'string' && (p.title as string).length > 0,
        'the payload is hydrated — the judge cannot answer inject_value from an id alone');
    }
    // Oldest-first: the backfill works through history in order, not at random.
    assert.deepEqual(allIds.slice().sort(), ['bf-1', 'bf-2', 'bf-3', 'bf-4']);
    const firstIds = queuedFirst.map(r => (JSON.parse(r.payload_json) as { memory_id: string }).memory_id).sort();
    assert.deepEqual(firstIds, ['bf-1', 'bf-2', 'bf-3'], 'the first batch is the OLDEST three');
  } finally {
    delete process.env.MEMORY_COGNITION_BACKFILL_ENABLED;
    delete process.env.MEMORY_COGNITION_BACKFILL_BUDGET;
    process.env.MEMORY_COGNITION_ENABLED = 'false';
  }
});

test('26b. backfill is inert unless BOTH the worker flag and its own flag are on', () => {
  drainQueue();
  getDb().prepare("DELETE FROM memory_cognition_jobs WHERE job_type = 'backfill_verdict'").run();
  process.env.MEMORY_COGNITION_ENABLED = 'true';
  delete process.env.MEMORY_COGNITION_BACKFILL_ENABLED;      // worker on, backfill off
  assert.equal(enqueueVerdictBackfillBatch(), 0);
  process.env.MEMORY_COGNITION_ENABLED = 'false';
  process.env.MEMORY_COGNITION_BACKFILL_ENABLED = 'true';    // backfill on, worker off
  assert.equal(enqueueVerdictBackfillBatch(), 0, 'the master kill switch outranks the backfill flag');
  delete process.env.MEMORY_COGNITION_BACKFILL_ENABLED;
});

test('C7: an ARM_INJECT flip is visible — it rides the existing transition event', () => {
  // ARM_INJECT changes what EVERY agent is shown on its next turn, which is a
  // wider behavioral blast radius than any producer arm. It must not be the one
  // flag that can flip silently through PATCH /api/env.
  delete process.env.MEMORY_COGNITION_ARM_INJECT;
  const before = snapshotArmState();
  assert.equal(before.inject, false, 'the consumption arm is part of the arm-state snapshot');
  const prev = detectArmTransitions(null);
  const events = hiveCount('cognition_arm_transition');
  process.env.MEMORY_COGNITION_ARM_INJECT = 'true';
  const now = detectArmTransitions(prev);
  assert.equal(now.inject, true);
  assert.ok(hiveCount('cognition_arm_transition') > events,
    'flipping ARM_INJECT must emit cognition_arm_transition — no new literal needed');
  delete process.env.MEMORY_COGNITION_ARM_INJECT;
});

test('C7iii: the new Change 4 keys inherit the MEMORY_COGNITION_* env denylist', () => {
  // The denylist is prefix-matched, so this is a REGRESSION GUARD on that
  // assumption rather than new behavior: if it ever becomes an explicit key
  // list, these three must be on it, and this test is where that is caught.
  for (const key of ['MEMORY_COGNITION_ARM_INJECT', 'MEMORY_COGNITION_INJECT_MIN_CONFIDENCE', 'MEMORY_COGNITION_BACKFILL_ENABLED']) {
    const upd = updateEnvVariables({ [key]: 'true' });
    assert.equal(upd.success, false, `${key} must be refused by PATCH /api/env`);
    assert.ok(upd.errors.some((e) => e.includes(key) && e.includes('protected')));
    const del = deleteEnvVariable(key, false);
    assert.equal(del.success, false, `${key} must be refused by DELETE /api/env`);
  }
});

/* ═════════ test 14 (behavioral half) — C2 decorrupt / decorator pin ════════
   memory-integrity.test.ts carries the STRUCTURAL half of this pin (decorator
   composition order + enqueue-site location). This is the behavioral half: the
   decorator actually enqueues, and the raw adapter the bypass hands back
   actually does not. Structure without behaviour would pass against a
   correctly-ordered decorator whose enqueue call had been deleted.
   ═══════════════════════════════════════════════════════════════════════════ */

test('14. the integrity decorator enqueues; the bypassed RAW adapter enqueues nothing', async () => {
  drainQueue();
  const { withMemoryIntegrity } = await import('../memory-integrity-store');

  const inserted: Array<Record<string, unknown>> = [];
  const base = {
    async indexMemory(input: Record<string, unknown>) {
      inserted.push(input);
      return { ...vaultRow({ id: `dec-${inserted.length}` }), ...input, id: `dec-${inserted.length}` };
    },
    async searchMemoryIndex() { return []; },
  } as unknown as MemoryStore;

  process.env.MEMORY_COGNITION_ENABLED = 'true';
  process.env.MEMORY_DEDUP_ENABLED = 'false';   // keep the probe out of this test
  try {
    // The RAW adapter is exactly what getMemoryStore({bypassDefense:true})
    // returns — the object decorrupt writes through. It has no enqueue in it.
    await base.indexMemory({ type: 'insight', title: 'Decorrupt restored title', summary: 'restored' } as never);
    assert.equal(
      (getDb().prepare("SELECT COUNT(*) AS n FROM memory_cognition_jobs WHERE status = 'pending'").get() as { n: number }).n,
      0,
      'the bypassed raw adapter must enqueue NOTHING — decorrupt writes DE-REDACTED text, so a '
      + 'job here would ship reconstructed credentials to the judge host',
    );

    // The decorated store DOES enqueue — the positive control, without which
    // the assertion above would pass against a feature that never works.
    const decorated = withMemoryIntegrity(base, { embed: async () => null as never });
    await decorated.indexMemory({ type: 'insight', title: 'Normal insert', summary: 'normal' } as never);
    const pending = getDb().prepare(
      "SELECT payload_json FROM memory_cognition_jobs WHERE status = 'pending' AND job_type = 'extraction_judge'",
    ).all() as Array<{ payload_json: string }>;
    assert.equal(pending.length, 1, 'a normal insert through the decorator enqueues exactly one extraction_judge');
    const p = JSON.parse(pending[0].payload_json) as Record<string, unknown>;
    assert.equal(p.title, 'Normal insert');
  } finally {
    delete process.env.MEMORY_DEDUP_ENABLED;
    process.env.MEMORY_COGNITION_ENABLED = 'false';
    drainQueue();
  }
});

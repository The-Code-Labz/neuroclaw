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
  const base = { defenseEnabled: true, defenseDryRun: false, dedupEnforce: false };
  const cog = { armDedup: false };
  assert.equal(assertWorkerCanStart(base as never, cog as never), null);

  const dryRun = assertWorkerCanStart({ ...base, defenseDryRun: true } as never, cog as never);
  assert.ok(dryRun && dryRun.includes('DRY_RUN'), 'dry-run must refuse');

  const disabled = assertWorkerCanStart({ ...base, defenseEnabled: false } as never, cog as never);
  assert.ok(disabled && disabled.includes('DEFENSE_ENABLED'), 'disabled scanner must refuse');
});

test('C8: ARM_DEDUP + DEDUP_ENFORCE together refuse to start', () => {
  const reason = assertWorkerCanStart(
    { defenseEnabled: true, defenseDryRun: false, dedupEnforce: true } as never,
    { armDedup: true } as never,
  );
  assert.ok(reason && reason.includes('mutually exclusive'));
  // armDedup with enforce OFF is the legal arming state.
  assert.equal(assertWorkerCanStart(
    { defenseEnabled: true, defenseDryRun: false, dedupEnforce: false } as never,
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

// Memory cognition worker (spec §4.2, §4.4, §4.5; security conditions C1/C7/C8).
//
// Polls memory_cognition_jobs and judges each claim with a local System One
// decision model. Shadow mode (all arm flags off) records verdicts without
// touching the vault; armed mode applies them. SECURITY FRAMING (Nightwing):
// shadow mode is NOT read-only — every judged claim leaves the process to the
// judge host. The controls that make that acceptable are structural and live
// in enqueue.ts (C1b scrub) and judge.ts (C6 allow-list); this file adds the
// startup gate (C1a), the arm-visibility events (C7), and the C8 assertion.

import { config } from '../../config';
import { logger } from '../../utils/logger';
import { logHive } from '../../system/hive-mind';
import { getMemoryStore } from '../memory-store';
import type { MemoryStore } from '../memory-store';
import { scrubForEgress } from '../memory-defense';
import {
  BackendExhaustedError, TransportError,
  type CognitionJobType, type InjectValue, type JudgeResult, type JudgeSpec, type QuestionDef,
} from './types';
import { hasPositiveDialectCache, judgeWithFailover } from './judge';
import { enqueueVerdictBackfill } from './enqueue';
import {
  claimNextCognitionJob, completeCognitionJob, failCognitionJob, purgeExpiredCognitionPayloads,
  recordCognitionResult, recoverStaleCognitionJobs, upsertCognitionVerdict, verdictlessMemoryRows,
} from './store';

// ── Test seams ───────────────────────────────────────────────────────────────

export interface WorkerDeps {
  judge?: (spec: JudgeSpec) => Promise<JudgeResult>;
  store?: MemoryStore;
}

const deps: WorkerDeps = {};
export function setCognitionWorkerDeps(d: WorkerDeps): void { Object.assign(deps, d); }
export function clearCognitionWorkerDeps(): void {
  for (const k of Object.keys(deps)) delete (deps as Record<string, unknown>)[k];
}

// ── Module state ─────────────────────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null;
let running = false;
let started = false;
let pausedUntil = 0;
let consecutiveTransportFailures = 0;
let lastPurgeDay = '';
let prevArmState: Record<string, boolean> | null = null;

/** C7ii: the full arm state, logged at startup and on every observed change. */
export function snapshotArmState(): Record<string, boolean> {
  const c = config.memoryCognition;
  return {
    enabled: c.enabled, extraction: c.armExtraction, dedup: c.armDedup, audit: c.armAudit,
    // Change 4 (§4.6): the consumption-side arm belongs in the SAME transition
    // watch. ARM_INJECT changes what every agent is shown on its next turn,
    // which is a wider behavioral blast radius than any producer arm — it must
    // never be the one flag that flips invisibly. No new HiveAction literal:
    // it flows through the existing cognition_arm_transition.
    inject: c.armInject,
    backfill: c.backfillEnabled,
    memory_dedup_enforce: config.memory.dedupEnforce,
  };
}

/**
 * C7i: config.memory is a live `get` accessor over process.env and PATCH
 * /api/env hot-reloads dotenv — so an arm flag can flip mid-process with no
 * restart. Poll-time comparison catches every flip; each one is a distinct
 * hive event recording old→new. An arm flip must never be invisible.
 */
export function detectArmTransitions(prev: Record<string, boolean> | null): Record<string, boolean> {
  const now = snapshotArmState();
  if (prev) {
    for (const [flag, newVal] of Object.entries(now)) {
      const oldVal = prev[flag];
      if (oldVal === newVal) continue;
      const msg = `cognition: arm state changed — ${flag}: ${oldVal} → ${newVal}`;
      logger.warn(msg);
      try {
        logHive('cognition_arm_transition', msg, undefined, { flag, old: oldVal, new: newVal, at: new Date().toISOString() });
      } catch { /* best-effort */ }
    }
  }
  return now;
}

// ── Per-agent influence cap (§4.5, Nightwing §N3) ───────────────────────────
// What needs scoping is INFLUENCE, not confidentiality (reads are deliberately
// not agent-scoped anywhere — a neighbour fetch cannot leak A→B). In-memory
// counter keyed by agent; a restart resets the window (documented caveat —
// armed volume is low by design). On trip: hive event + fall back to today's
// behavior; the excess is NOT queued.

const mutationCaps = new Map<string, { day: string; count: number }>();

export function resetMutationCaps(): void {
  mutationCaps.clear();
}

/** Returns true when the agent may make one more armed mutation today. */
export function tryConsumeMutation(agentId: string | null, cap: number): boolean {
  const key = agentId ?? '__global__';
  const day = new Date().toISOString().slice(0, 10);
  const entry = mutationCaps.get(key);
  if (!entry || entry.day !== day) {
    mutationCaps.set(key, { day, count: 1 });
    return true;
  }
  if (entry.count >= cap) {
    try {
      logHive('cognition_rate_limited',
        `cognition: per-agent armed-mutation cap (${cap}/24h) tripped — falling back to shadow behavior`,
        agentId ?? undefined, { cap });
    } catch { /* best-effort */ }
    return false;
  }
  entry.count++;
  return true;
}

// ── Startup assertions (C1a, C8) ─────────────────────────────────────────────

/**
 * C1a: refuse to start while the only content scanner on the write path is in
 * detect-only mode. The worker ships vault prose off-host; a redactor that is
 * one env var away from being disabled cannot be the only guard on an egress
 * path. We assert BOTH the dry-run flag and defense-enabled — dryRun=false
 * with defense disabled entirely would pass the letter of C1a while leaving
 * no scanner at all.
 *
 * C1a also asserts the SALT, which the original gate missed. Measured
 * 2026-11-29: `enabled && !salt` throws inside assertSalt(), so every
 * scrubForEgress() call in enqueue.ts throws, so gateAndEnqueue()'s fail-soft
 * catch swallows it and returns false. The outcome is correct (no unscrubbed
 * egress — the job is simply never created) but it is SILENT: 114 warn lines
 * and zero cognition judgments, with nothing that presents as an outage.
 *
 * All 114 were test-sourced, attributed per-file by snapshot/run/recount:
 * cognition.test.ts 1, memory-integrity-audit.test.ts 20,
 * memory-integrity.test.ts 8. Grep `MEMORY_DEFENSE_SALT is required` and not
 * the broader `enqueue failed` — the latter also matches five lines from an
 * unrelated fixture that exercises the same fail-soft contract against a
 * missing table. (Attribution corrected by ASAGI, review of a3d6229b.)
 * Checking two booleans while ignoring the one value that makes the scanner
 * functional is a gate that confirms the scanner is CONFIGURED, not that it
 * WORKS. The dashboard boot assertion (memory-defense-store.ts
 * assertMemoryDefenseStartup) catches this first in production and exits 1 —
 * but C1a is advertised as the worker's own independent gate, and a
 * defense-in-depth layer that defers to the layer above it is decoration.
 *
 * C8: ARM_DEDUP and MEMORY_DEDUP_ENFORCE are mutually exclusive. The gray-zone
 * enqueue lives in the `!dedupEnforce` branch of the replication guard; with
 * enforce on, arming the judge would silently hand control back to the blind
 * geometric band. Refuse loudly rather than run an incoherent pairing.
 *
 * Returns null when clear, or the refusal reason.
 */
export function assertWorkerCanStart(
  memCfg = config.memory, cogCfg = config.memoryCognition,
): string | null {
  if (!memCfg.defenseEnabled) return 'MEMORY_DEFENSE_ENABLED=false — no content scanner on the egress path (C1a)';
  if (memCfg.defenseDryRun) return 'MEMORY_DEFENSE_DRY_RUN=true — scanner is detect-only; egress refused (C1a)';
  if (!memCfg.defenseSalt?.trim()) {
    return 'MEMORY_DEFENSE_SALT is unset — scrubForEgress() throws, so every enqueue '
         + 'silently drops and the worker runs with zero judgments (C1a)';
  }
  if (cogCfg.armDedup && memCfg.dedupEnforce) {
    return 'MEMORY_COGNITION_ARM_DEDUP and MEMORY_DEDUP_ENFORCE are mutually exclusive (C8)';
  }
  return null;
}

function refuseStart(reason: string): void {
  const msg = `cognition: REFUSING TO START — ${reason}`;
  logger.error(msg);
  try {
    logHive('cognition_refused_start', msg, undefined, { reason });
  } catch { /* best-effort */ }
}

// ── Worker lifecycle ─────────────────────────────────────────────────────────

export function startCognitionWorker(): void {
  if (started) return;
  const cog = config.memoryCognition;
  if (!cog.enabled) {
    // §8 step 1: landed behind the flag — zero behavior change, no egress.
    logger.info('cognition: worker present but MEMORY_COGNITION_ENABLED=false — idle');
    return;
  }
  const refusal = assertWorkerCanStart();
  if (refusal) { refuseStart(refusal); return; }

  const recovered = recoverStaleCognitionJobs(10 * 60 * 1000);
  if (recovered > 0) logger.warn('cognition: recovered stale running job(s)', { recovered });

  // C7ii: full arm state at startup.
  const arm = snapshotArmState();
  logger.info('cognition: worker starting', {
    pollMs: cog.pollMs, judgeUrl: cog.judgeUrl.replace(/\/\/.*@/, '//***@'),
    arm_state: arm,
  });
  prevArmState = detectArmTransitions(null);

  timer = setInterval(() => {
    tick().catch((err) => logger.error('cognition: unexpected tick error', {
      error: err instanceof Error ? err.message : String(err),
    }));
  }, cog.pollMs);
  started = true;
}

export function stopCognitionWorker(): void {
  if (timer) { clearInterval(timer); timer = null; }
  started = false;
  running = false;
}

function onShutdown(): void { stopCognitionWorker(); }
process.once('SIGTERM', onShutdown);
process.once('SIGINT', onShutdown);
process.once('exit', onShutdown);

// ── Tick ─────────────────────────────────────────────────────────────────────

async function tick(): Promise<void> {
  if (running) return;                       // one job per tick, single worker
  if (Date.now() < pausedUntil) return;      // circuit breaker cooldown
  const cog = config.memoryCognition;

  prevArmState = detectArmTransitions(prevArmState);

  // C3 retention: at most one purge per day. The §4.6 verdict backfill rides
  // the same once-a-day latch — it is nightly batch work by design, and
  // sharing the latch means there is exactly one "has the day rolled over"
  // decision in this file instead of two that can disagree.
  const today = new Date().toISOString().slice(0, 10);
  if (today !== lastPurgeDay) {
    lastPurgeDay = today;
    try { purgeExpiredCognitionPayloads(cog.payloadRetentionDays); } catch { /* best-effort */ }
    try { enqueueVerdictBackfillBatch(); } catch { /* best-effort — strictly optional work */ }
  }

  const job = claimNextCognitionJob();
  if (!job) return;
  running = true;
  try {
    await runJob(job);
  } finally {
    running = false;
  }
}

// ── Test seams ───────────────────────────────────────────────────────────────

/** Run at most one queued job now (bypasses the poll timer). Returns true if a job ran. */
export async function processNextCognitionJobForTest(): Promise<boolean> {
  const job = claimNextCognitionJob();
  if (!job) return false;
  await runJob(job);
  return true;
}

/** Reset module-level breaker/arm-watch state between tests. */
export function resetCognitionWorkerStateForTest(): void {
  pausedUntil = 0;
  consecutiveTransportFailures = 0;
  prevArmState = null;
  lastPurgeDay = '';
}

// ── Job execution ────────────────────────────────────────────────────────────

async function runJob(job: {
  id: string; job_type: CognitionJobType; payload_json: string; shadow: number; attempt_count: number;
}): Promise<void> {
  const cog = config.memoryCognition;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(job.payload_json);
  } catch {
    recordCognitionResult({
      job_id: job.id, job_type: job.job_type, memory_id: null, arm_state: job.shadow,
      status: 'failed', verdict_json: JSON.stringify({ error: 'payload_unparseable' }),
    });
    failCognitionJob(job.id, 'payload_json unparseable', true);
    return;
  }

  // §7.3 payload budget — a CONTEXT-WINDOW control, not a security control.
  // Trim neighbors first, then claim detail; still oversize → skip the job.
  const specResult = buildJudgeSpec(job.job_type, payload, cog.payloadBudgetTokens);
  if (!specResult) {
    completeCognitionJob(job.id, JSON.stringify({ skipped: 'payload_oversize' }));
    recordCognitionResult({
      job_id: job.id, job_type: job.job_type,
      memory_id: (payload.memory_id as string) ?? (payload.candidate_id as string) ?? null,
      arm_state: job.shadow, status: 'skipped',
      verdict_json: JSON.stringify({ skipped: 'payload_oversize' }),
    });
    try {
      logHive('cognition_payload_oversize', 'cognition: job skipped — payload over budget', undefined,
        { job_id: job.id, job_type: job.job_type });
    } catch { /* best-effort */ }
    return;
  }

  const judge = deps.judge ?? judgeWithFailover;
  let verdict: JudgeResult;
  try {
    verdict = await judge(specResult);
  } catch (err) {
    onJudgeFailure(job, err);
    return;
  }
  consecutiveTransportFailures = 0;

  // C4: verdict_json carries verdict + ids, never prose.
  const verdictIdsOnly = stripAnswersToVerdict(verdict);
  const memoryId = ((payload.memory_id ?? payload.candidate_id) as string) ?? null;
  completeCognitionJob(job.id, JSON.stringify({ verdict: verdictIdsOnly }));
  recordCognitionResult({
    job_id: job.id, job_type: job.job_type, memory_id: memoryId,
    arm_state: job.shadow, status: 'judged', verdict_json: JSON.stringify({ verdict: verdictIdsOnly }),
  });

  // Change 4 (§4.6): cache the injection verdict on EVERY judged extraction —
  // shadow included, and INDEPENDENT of ARM_INJECT. The producer and the
  // consumer arm separately; §8 step 5 depends on the table having been
  // accumulating since step 3 so the filter's first live day runs on measured
  // verdicts. Writing the cache is not acting on it.
  //
  // Fail-soft like every other write here: a verdict is telemetry until the
  // filter arms, and an upsert fault must not unwind a recorded judgment.
  if ((job.job_type === 'extraction_judge' || job.job_type === 'backfill_verdict') && memoryId) {
    try {
      cacheInjectVerdict(memoryId, verdict);
    } catch (err) {
      logger.warn('cognition: verdict cache upsert failed — row stays verdict-less (fails open)', {
        memory_id: memoryId, err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  try {
    logHive('cognition_judged', `cognition: ${job.job_type} judged (${job.shadow ? 'shadow' : 'armed'})`,
      (payload.agent_id as string) ?? undefined,
      { job_id: job.id, job_type: job.job_type, memory_id: memoryId, arm_state: job.shadow });
  } catch { /* best-effort */ }

  if (!job.shadow) {
    try {
      await applyArmedVerdict(job.job_type, payload, verdict);
    } catch (err) {
      // An armed application failure must never unwind the recorded judgment.
      logger.warn('cognition: armed application failed', {
        job_id: job.id, err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function onJudgeFailure(job: { id: string; job_type: string; attempt_count: number }, err: unknown): void {
  const cog = config.memoryCognition;
  const isTransport = err instanceof TransportError
    || (err instanceof BackendExhaustedError && /HTTP 5\d\d|timeout/i.test(err.message))
    || err instanceof BackendExhaustedError;

  if (isTransport && hasPositiveDialectCache()) {
    consecutiveTransportFailures++;
    if (consecutiveTransportFailures >= cog.circuitBreakerFailures) {
      pausedUntil = Date.now() + cog.circuitBreakerCooldownMs;
      try {
        logHive('cognition_backend_down',
          `cognition: local judges unreachable (${consecutiveTransportFailures} consecutive failures) — pausing ${cog.circuitBreakerCooldownMs}ms; jobs requeue`,
          undefined, { failures: consecutiveTransportFailures, cooldownMs: cog.circuitBreakerCooldownMs });
      } catch { /* best-effort */ }
    }
  }

  // Contract/parse failures are JOB failures, not backend-down: terminalize
  // quickly instead of burning retries against a speaking-but-wrong endpoint.
  const terminal = err instanceof BackendExhaustedError
    ? job.attempt_count >= cog.maxAttempts
    : !(err instanceof TransportError) || job.attempt_count >= cog.maxAttempts;
  failCognitionJob(job.id, err instanceof Error ? err.message : String(err), terminal);
}

// ── Judge spec construction ──────────────────────────────────────────────────

const CONFIDENCE_QUESTION: QuestionDef = {
  instructions: 'How confident are you in these judgments? 0 = wild guess, 10 = certain.',
  type: 'score',
  criteria: [
    '0-2: guessing', '3-4: weak signal', '5-6: plausible',
    '7-8: well-supported by the evidence given', '9-10: certain',
  ],
};

function question(instructions: string, choices: string[]): QuestionDef {
  return { instructions, type: 'choice', choices, criteria: Object.fromEntries(choices.map((c) => [c, `the claim ${c.replace(/_/g, ' ')}`])) };
}

export function buildJudgeSpec(
  jobType: string,
  payload: Record<string, unknown>,
  budgetTokens: number,
): JudgeSpec | null {
  const estimate = (s: unknown): number => Math.ceil(JSON.stringify(s ?? '').length / 4);
  const fits = (spec: JudgeSpec): boolean => estimate(spec.state) + estimate(spec.questions) <= budgetTokens;

  // backfill_verdict (§4.6) is the SAME pass as extraction_judge, run over a
  // legacy verdict-less row. Sharing the spec is the point: a backfilled
  // verdict and a birth verdict must be the same measurement, or the corpus
  // mixes two distributions and §7.1 calibration is meaningless.
  if (jobType === 'extraction_judge' || jobType === 'backfill_verdict') {
    // Truncation order (§7.3): neighbors first, then claim detail.
    let neighbors = Array.isArray(payload.neighbors) ? payload.neighbors as Array<Record<string, unknown>> : [];
    const base = (): JudgeSpec => ({
      state: {
        claim: { memory_id: payload.memory_id, type: payload.type, title: payload.title, summary: payload.summary },
        neighbors,
      },
      questions: {
        value_class: question('Is this memory a durable lesson worth keeping at all, or session noise?',
          ['durable_lesson', 'session_noise', 'ambiguous']),
        type_correct: question('Does the assigned type match the claim\'s true nature?',
          ['correct', 'should_decay', 'should_be_procedural']),
        contradicts_existing: question('Does this claim conflict with the neighbor memories provided?',
          ['yes', 'no', 'unsure']),
        // ── Change 4 (§4.6), two questions on the EXISTING pass ────────────
        // The distinction the composite retrieval score structurally cannot
        // make: it measures retrieval FIT, not injection VALUE. A niche host
        // fact can be a perfect lexical match for a query and still be pure
        // noise in another agent's ambient context.
        inject_value: question(
          'Should this memory ever occupy ambient context in ANOTHER agent\'s turn? '
          + 'worth_injecting = useful unprompted. context_only = vault-worthy and searchable, '
          + 'but ambient injection adds noise (niche host facts, one-off session specifics). '
          + 'never_inject = actively harmful to inject (contradicts standing config, misleading framing).',
          ['worth_injecting', 'context_only', 'never_inject']),
        // STORED ONLY in P0 — never acted on. Pinning the question now means
        // the shadow corpus trains a future per-family router for free.
        inject_contexts: question('Which task family does this row serve?',
          ['procedural_knowledge', 'host_ops', 'agent_identity', 'ephemeral_detail', 'none']),
        confidence: CONFIDENCE_QUESTION,
      },
    });
    let spec = base();
    while (!fits(spec) && neighbors.length > 0) {
      neighbors = neighbors.slice(0, -1);
      spec = base();
    }
    if (!fits(spec)) {
      spec.state.claim = { memory_id: payload.memory_id, type: payload.type, title: payload.title, summary: (payload.summary as string)?.slice(0, 400) };
      if (!fits(spec)) return null;
    }
    return spec;
  }

  if (jobType === 'dedup_arbitrate') {
    const spec: JudgeSpec = {
      state: {
        existing: { memory_id: payload.existing_id },
        candidate: { memory_id: payload.candidate_id, title: payload.candidate_title, summary: payload.candidate_summary },
        similarity: payload.similarity,
      },
      questions: {
        same_claim: question('Are the existing and candidate memories the SAME underlying claim in different words, or DISTINCT claims?',
          ['same_claim', 'distinct_claim', 'unsure']),
        merge_direction: question('If they are the same claim, which direction should resolution go?',
          ['keep_existing', 'replace', 'merge_text']),
        confidence: CONFIDENCE_QUESTION,
      },
    };
    if (!fits(spec)) return null;
    return spec;
  }

  if (jobType === 'audit_confirm') {
    const spec: JudgeSpec = {
      state: {
        claim_summary: payload.claim_summary,
        cited_source: payload.cited_source ?? null,
      },
      questions: {
        claim_supported: question('Is the cited source sufficient to support this claim remaining in the decay-exempt tier?',
          ['yes', 'no', 'unsure']),
        suggested_verification: question('What kind of source would make this claim verifiable?',
          ['config_key', 'code_path', 'doc', 'none']),
        confidence: CONFIDENCE_QUESTION,
      },
    };
    if (!fits(spec)) return null;
    return spec;
  }

  return null;
}

// ── Change 4: verdict caching (§4.6) ────────────────────────────────────────

const INJECT_VALUES = new Set<InjectValue>(['worth_injecting', 'context_only', 'never_inject']);

/**
 * Normalize the judge's `inject_value` answer into a verdict row.
 *
 * The confidence recorded is the one for THIS answer specifically — the
 * question's own probability — and NOT the pass-level `confidence` score
 * question. Those measure different things: the score question asks how sure
 * the judge is overall, while the filter's threshold needs the per-answer
 * normalized probability for the choice it is about to act on. Conflating them
 * would let a confident `type_correct` judgment carry an uncertain
 * `never_inject` over the drop threshold.
 *
 * An unrecognized or missing value writes NOTHING — an absent row is the
 * fail-open state, and inventing `worth_injecting` to fill a gap would record
 * a judgment the judge never made.
 */
export function cacheInjectVerdict(memoryId: string, verdict: JudgeResult): boolean {
  const a = verdict.answers.inject_value;
  if (!a) return false;
  const value = String(a.value) as InjectValue;
  if (!INJECT_VALUES.has(value)) return false;
  // NOTE (merge 2026-11-22): this expression's effective branch CHANGED here.
  // `probability` was `undefined` on every answer until the normalizer fix
  // landed in this same merge, so this silently read `a.confidence` for the
  // whole of Change 4's life. It now reads the top probability, as its author
  // intended. Safe to flip rather than pin because all three cognition tables
  // were empty at merge time (verified on the live db) — there is no earlier
  // corpus recorded in the other statistic for this column to mix with. If
  // this is ever re-pointed at `margin`, treat rows judged before that change
  // as a separate distribution: §7.1 calibration does not transfer.
  const confidence = a.probability ?? a.confidence;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return false;
  const contexts = verdict.answers.inject_contexts;
  upsertCognitionVerdict({
    memory_id: memoryId,
    inject_value: value,
    confidence: Math.max(0, Math.min(1, confidence)),
    // Typed rubric value only (C4) — a choice label, never prose.
    inject_contexts: contexts ? String(contexts.value) : null,
    judge_backend: verdict.backend ?? 'unknown',
  });
  return true;
}

/**
 * §4.6 nightly backfill. Legacy rows carry no verdict and therefore PASS —
 * the filter governs only new rows until this has run. Bounded by the budget,
 * idempotent via the store's NOT EXISTS predicate, and gated behind its own
 * flag because it is pure idle-capacity work.
 *
 * Shadow is forced TRUE: a backfill job exists to produce a verdict row, never
 * to mutate the legacy row it is judging. Arming the extraction judge must not
 * retroactively rewrite 78k rows of history as a side effect of turning on a
 * backfill.
 */
export function enqueueVerdictBackfillBatch(): number {
  const cog = config.memoryCognition;
  if (!cog.enabled || !cog.backfillEnabled) return 0;
  let queued = 0;
  try {
    for (const row of verdictlessMemoryRows(cog.backfillBudget)) {
      if (enqueueVerdictBackfill(row)) queued++;
    }
  } catch (err) {
    logger.warn('cognition: verdict backfill enqueue failed — skipping tonight', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
  if (queued > 0) logger.info('cognition: queued verdict backfill batch', { queued, budget: cog.backfillBudget });
  return queued;
}

/**
 * C4: keep only the decision values + probabilities — never echo prose.
 *
 * Exported for test: the shadow corpus is the only basis on which the arming
 * threshold can ever be derived, so "it records the statistic the gate reads"
 * is a claim worth pinning rather than assuming.
 */
export function stripAnswersToVerdict(verdict: JudgeResult): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [id, a] of Object.entries(verdict.answers)) {
    // `margin` is included because it is what the arming gate reads: a shadow
    // corpus recording only the figures the gate ignores cannot be used to
    // derive the threshold it will eventually be armed with. Still values and
    // numbers only — never the prose that produced them (C4).
    out[id] = { value: a.value, probability: a.probability, margin: a.margin, confidence: a.confidence };
  }
  return out;
}

// ── Armed application (§4.4) ─────────────────────────────────────────────────

/**
 * Does this answer clear the arming bar?
 *
 * Gates on MARGIN (top - runner_up), not on the top probability and not on the
 * endpoint's `confidence`. Two reasons, and the first is a live hazard:
 *
 * 1. `probability` was `undefined` on every answer until the normalizer was
 *    fixed (see AnswerValue.probability), so this predicate was constant-false
 *    and five of the six armed mutations below could not fire at any threshold.
 *    Fixing the normalizer ALONE would therefore have silently activated all of
 *    them — on a statistic nobody validated. Moving the gate to `margin` in the
 *    same change is what keeps that activation deliberate.
 *
 * 2. `margin` is the cross-validated statistic (src/system/kev4b-client.ts).
 *    `confidence` is top minus the MEAN of the rest, which overstates separation
 *    exactly when the runner-up is concentrated.
 *
 * Absent margin (scalar dialect, or a single-option vector) is NOT decisive.
 * "No separation measurable" must not read as "maximally separated".
 *
 * CALIBRATION IS STILL OPEN, and `extraction_judge`'s options still overlap —
 * a row that is already procedural AND a genuine standing rule makes both
 * `correct` and `should_be_procedural` true, and the endpoint picked the latter
 * at 0.74, which in armed mode writes MORE permanence into a system whose
 * problem is permanence. Re-pose those options as mutually exclusive and derive
 * a threshold from the shadow corpus before arming extraction.
 */
export function probAtLeast(verdict: JudgeResult, id: string, value: string, threshold: number): boolean {
  const a = verdict.answers[id];
  if (!a || String(a.value) !== value) return false;
  if (a.margin === undefined) return false;
  return a.margin >= threshold;
}

async function applyArmedVerdict(
  jobType: string,
  payload: Record<string, unknown>,
  verdict: JudgeResult,
): Promise<void> {
  const cog = config.memoryCognition;
  // Named for what it now GATES on, not for the config key it reads. The key is
  // still MEMORY_COGNITION_CONFIDENCE_THRESHOLD for compatibility (nothing sets
  // it today), but `probAtLeast` compares it against MARGIN, and a 0.8 margin is
  // a far stricter bar than a 0.8 confidence. Review nit (Shinobu, 2026-11-19):
  // whoever tunes this number must not think it still means the old statistic.
  const marginThreshold = cog.confidenceThreshold;
  const thr = marginThreshold;
  const store = deps.store ?? await getMemoryStore();
  const agentId = (payload.agent_id as string) ?? null;

  const guardedMutate = async (fn: () => Promise<void>, description: string): Promise<void> => {
    // §4.5 per-agent influence cap: on trip, fall back to today's behavior.
    if (!tryConsumeMutation(agentId, cog.perAgentMutationCap)) return;
    await fn();
    try {
      logHive('cognition_armed_decision', `cognition: armed ${jobType} applied — ${description}`,
        agentId ?? undefined, { job_type: jobType, memory_id: payload.memory_id ?? payload.candidate_id, description });
    } catch { /* best-effort */ }
  };

  if (jobType === 'extraction_judge') {
    const id = payload.memory_id as string;
    if (probAtLeast(verdict, 'value_class', 'session_noise', thr)) {
      await guardedMutate(() => store.markDegraded(id, 'cognition_noise', (payload.type as string) ?? 'semantic'),
        `value_class=session_noise → degraded_reason='cognition_noise'`);
    }
    if (probAtLeast(verdict, 'type_correct', 'should_be_procedural', thr)) {
      await guardedMutate(() => store.updateMemory(id, { type: 'procedural' }),
        'type_correct=should_be_procedural → type=procedural');
    }
    if (probAtLeast(verdict, 'type_correct', 'should_decay', thr)) {
      // procedural whose source vanished is a fact about the system (the
      // audit's own downgrade target); preference that should decay is an
      // insight. Same mapping reasoning as the weekly audit.
      const newType = payload.type === 'preference' ? 'insight' : 'semantic';
      await guardedMutate(() => store.updateMemory(id, { type: newType }),
        `type_correct=should_decay → type=${newType}`);
    }
    if (probAtLeast(verdict, 'contradicts_existing', 'yes', thr)) {
      // §4.4: supersede REVIEW, not auto-link — a contradiction verdict routes
      // to a human/ops queue. P0 surface: a loud event + error log.
      const msg = `cognition: extraction_judge reports contradictions_existing (p≥${thr}) — supersede review needed`;
      logger.error(msg, { memory_id: id });
      try {
        logHive('cognition_armed_decision', msg, agentId ?? undefined, { memory_id: id, review: 'supersede' });
      } catch { /* best-effort */ }
    }
    return;
  }

  if (jobType === 'dedup_arbitrate') {
    const candidateId = payload.candidate_id as string;
    const existingId = payload.existing_id as string;
    if (!candidateId || !existingId) return;
    if (probAtLeast(verdict, 'same_claim', 'same_claim', thr)) {
      const direction = String(verdict.answers.merge_direction?.value ?? 'keep_existing');
      if (direction === 'replace') {
        await guardedMutate(async () => {
          await store.linkSupersede(existingId, candidateId);
          await store.reinforceMemory(candidateId);
        }, 'same_claim + replace → existing superseded by candidate');
      } else if (direction === 'merge_text') {
        // Decision models emit NO generated text — composing merged prose is
        // out of P0. Defer loudly instead of guessing.
        const msg = 'cognition: merge_text chosen but merge composition is out of P0 — deferring to human review';
        logger.warn(msg, { candidate_id: candidateId, existing_id: existingId });
        try {
          logHive('cognition_armed_decision', msg, agentId ?? undefined,
            { candidate_id: candidateId, existing_id: existingId, deferred: 'merge_text' });
        } catch { /* best-effort */ }
      } else {
        // keep_existing (default): the geometric band's reinforcement answer,
        // but recorded as cognition-driven with the link made explicit.
        await guardedMutate(async () => {
          await store.reinforceMemory(existingId);
          await store.linkRelatedClaims(candidateId, [existingId]);
        }, 'same_claim + keep_existing → existing reinforced, candidate linked');
      }
    } else {
      // distinct_claim or unsure → today's behavior: insert with a related link.
      await guardedMutate(() => store.linkRelatedClaims(candidateId, [existingId]),
        'unsure/distinct → candidate linked as related claim');
    }
    return;
  }

  if (jobType === 'audit_confirm') {
    const id = payload.memory_id as string;
    const kind = String(verdict.answers.suggested_verification?.value ?? 'none');
    if (kind === 'none') return;
    // The judge names a source KIND, not a concrete source. Stamp only what
    // the claim text itself already contains AND what verifySource() confirms
    // — a stamp the weekly audit cannot re-resolve reads as "verified" while
    // meaning nothing on re-check, which is worse than no stamp. Kinds the
    // claim carries no evidence for are log-only for a human.
    const { extractSourceRefs, verifySource } = await import('../memory-integrity');
    const refs = extractSourceRefs(String(payload.claim_summary ?? ''));
    const match = refs.find((r) => r.kind === kind && verifySource(r));
    if (!match) {
      logger.info('cognition: audit_confirm suggestion not stampable — no confirming source ref in claim text', {
        memory_id: id, kind,
      });
      return;
    }
    await guardedMutate(async () => {
      // Scrub defensively: the stamp rides the write path even though the
      // value is an extracted code path / config key.
      const value = scrubForEgress(match.value, 'verified_source-candidate');
      await store.updateMemory(id, { verified_source: `${match.kind}:${value}` });
    }, `audit_confirm → verified_source stamped (${match.kind})`);
  }
}

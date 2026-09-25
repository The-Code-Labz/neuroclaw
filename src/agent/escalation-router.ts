/**
 * escalation-router.ts — Hybrid local/cloud escalation policy (Items H2 + H3 + H7).
 *
 * Decides, per turn, whether a dual-model agent runs on its LOCAL lane or its
 * CLOUD lane; when to escalate local→cloud; and — the hard part — when it is
 * actually safe to come back.
 *
 * This module is PURE DECISION LOGIC. It performs no dispatch, no I/O, and no
 * provider calls. Callers feed it observations and it returns a verdict plus a
 * `routeExplain` record. That separation is deliberate: the alternative is
 * policy smeared through `chatStream`'s hot path where it cannot be tested, and
 * the one thing this codebase has proven repeatedly is that an untested
 * predicate in the dispatch path is indistinguishable from no predicate at all.
 *
 * ── The three safety properties, in priority order ──────────────────────────
 *
 * 1. A single-model agent (`localModel == null`) MUST route byte-identically to
 *    today. No dwell counters, no state entry, no telemetry. The router is not
 *    merely disabled for them — it is absent.
 * 2. `HYBRID_ROUTER_ENABLED != 'true'` MUST be a total no-op for the same reason.
 * 3. Every "safe" verdict must come from a POSITIVE assertion. Missing data is
 *    never read as permission. This is why `toolCalls` being `undefined` blocks a
 *    retry rather than allowing one.
 *
 * ── Why escalation is not symmetric with return ─────────────────────────────
 *
 * Escalating is cheap and reversible: worst case we spend a cloud turn we did not
 * need. Returning is neither. If we escalated because context exceeded the local
 * window, the context is STILL over the window next turn — so a naive flip back
 * re-overflows, re-escalates, and the session degenerates into cloud-with-extra-
 * latency and two cold prompt caches. Net cost goes UP, which is the precise
 * opposite of the feature's purpose.
 *
 * So escalation is triggered by observation; return is gated on PROOF.
 *
 * ── Reason taxonomy (this is the load-bearing idea) ─────────────────────────
 *
 * Not all escalations are the same kind of failure, and conflating them is how a
 * router ends up flapping:
 *
 *   capability  — the model CANNOT do this (tool-call drift, tool-grammar 500,
 *                 tool count past its threshold, degenerate output). Shrinking
 *                 the context does not help; the model still cannot emit the
 *                 grammar. STICKY for the remainder of the session.
 *   size        — the payload did not FIT (projected overflow, latency blown by
 *                 a huge prefill). Returnable, but only on verified shrinkage.
 *   availability— the box is DOWN. Nothing to do with the model or the payload.
 *                 Returnable on a fresh positive health check.
 *
 * `availability` is a gap in the original spec, which defined return conditions
 * (R1/R2/R3) purely in terms of context reduction. A box that came back up is a
 * perfectly good reason to return and has nothing to do with token counts;
 * without this class, a transient outage would pin an agent to cloud forever.
 */

import { logger } from '../utils/logger';
// Single source of truth for the flag. Deliberately NOT re-declared here: a
// second copy of a config predicate is exactly how `resolveContextWindow` grew
// the drifting duplicate its own docblock warns about.
import { isHybridRouterEnabled } from './dual-model';

export { isHybridRouterEnabled };

// ─── Lanes, reasons, verdicts ────────────────────────────────────────────────

export type Lane = 'local' | 'cloud';

/** Why an escalation happened. Determines whether/how it can be undone. */
export type EscalationClass = 'capability' | 'size' | 'availability';

/** Specific triggers, matching spec §3.2. Kept distinct from the class so
 *  telemetry can answer "which check fired" and policy can answer "can we go
 *  back", which are different questions. */
export type EscalationTrigger =
  | 'P1_projected_overflow'
  | 'P2_local_unhealthy'
  | 'P3_tool_count_over_threshold'
  | 'D1_tool_call_drift'
  | 'D2_tool_grammar_failure'
  | 'D3_degenerate_output'
  | 'D4_latency_ceiling';

const TRIGGER_CLASS: Record<EscalationTrigger, EscalationClass> = {
  P1_projected_overflow:        'size',
  P2_local_unhealthy:           'availability',
  P3_tool_count_over_threshold: 'capability',
  D1_tool_call_drift:           'capability',
  D2_tool_grammar_failure:      'capability',
  D3_degenerate_output:         'capability',
  D4_latency_ceiling:           'size',
};

export function classifyTrigger(t: EscalationTrigger): EscalationClass {
  return TRIGGER_CLASS[t];
}

/** Is this escalation class permanent for the session? */
export function isSticky(cls: EscalationClass): boolean {
  return cls === 'capability';
}

// ─── routeExplain (Item H7 — ships WITH the router, not after) ───────────────

/**
 * Per-turn decision record. Non-negotiable per spec §6: a router whose choices
 * cannot be reconstructed after the fact is unreviewable, and the `voidai: 0`
 * incident (triage picking a dead provider for weeks) is exactly what happens
 * when routing has no decision log — only a cost log.
 */
export interface RouteExplain {
  agentId:        string;
  sessionId:      string;
  phase:          'preflight' | 'postflight' | 'return';
  lane:           Lane;            // lane in effect AFTER this decision
  previousLane:   Lane;
  changed:        boolean;
  trigger?:       EscalationTrigger;
  class?:         EscalationClass;
  /** Human-readable, log-safe. Always populated — including for no-ops. */
  reason:         string;
  /** Populated on postflight when a retry was considered. */
  retrySafe?:     boolean;
  turnsOnCloud?:  number;
  projectedTokens?: number;
  localWindow?:   number;
}

// ─── Session state ───────────────────────────────────────────────────────────

interface SessionRoute {
  lane:            Lane;
  /** Set only while lane === 'cloud'. */
  escalatedBy?:    EscalationTrigger;
  escalationClass?: EscalationClass;
  /** Consecutive turns spent on cloud since the escalation. Drives hysteresis. */
  turnsOnCloud:    number;
  /** Once true, this session never returns to local. Capability failures only. */
  pinnedToCloud:   boolean;
  /**
   * [ASAGI · MAJOR] How many times `evaluateReturn()` has been asked about this
   * session. Exists solely so the ONE failure mode this module can produce that
   * its own telemetry would not surface — parked on cloud forever because the
   * caller never asks to come back — is detectable without a call.
   */
  returnChecks:    number;
  /** One-shot latch so the stall alarm warns once, not every turn. */
  stallWarned?:    boolean;
  lastTouched:     number;
}

/**
 * Bounded in-memory store. It must not leak: an unbounded Map keyed by session
 * id is a slow leak in a process that runs for weeks.
 *
 * [ASAGI · MINOR] An earlier version of this docblock justified non-persistence
 * with "a restart ends the sessions it describes." **That is false**, and the
 * correction matters. Two shipped paths carry a session id ACROSS a restart:
 *   - `cron-scheduler.ts:122` — `cfg.sessionId ?? createSession(...)`, so a cron
 *     job with a configured sessionId reuses it forever.
 *   - `job-worker.ts:299` — reuses the task's stored `session_id` for
 *     `agent_task` jobs unless `freshSession` is set.
 * For those, a restart silently resets a sticky capability pin.
 *
 * That is a fail-OPEN reset and is accepted deliberately, not overlooked: the
 * cost is one drifted turn after a restart, which immediately re-pins. Paying
 * for durable storage to avoid a single re-detected failure is the worse trade.
 * The claim being written down honestly is the point — the previous wording
 * would have made a future reader believe the case could not arise.
 */
const routes = new Map<string, SessionRoute>();

const IDLE_EVICT_MS = 6 * 60 * 60 * 1000;   // 6h
const MAX_ROUTES    = 5_000;

function key(sessionId: string, agentId: string): string {
  return `${sessionId}::${agentId}`;
}

/** Evict idle entries, then hard-cap by oldest-first if still over. */
function evict(now: number): void {
  for (const [k, v] of routes) {
    if (now - v.lastTouched > IDLE_EVICT_MS) routes.delete(k);
  }
  if (routes.size <= MAX_ROUTES) return;
  const byAge = [...routes.entries()].sort((a, b) => a[1].lastTouched - b[1].lastTouched);
  for (let i = 0; i < byAge.length && routes.size > MAX_ROUTES; i++) {
    routes.delete(byAge[i][0]);
  }
}

function getRoute(sessionId: string, agentId: string): SessionRoute {
  const now = Date.now();
  const k = key(sessionId, agentId);
  let r = routes.get(k);
  if (!r) {
    evict(now);
    r = { lane: 'local', turnsOnCloud: 0, pinnedToCloud: false, returnChecks: 0, lastTouched: now };
    routes.set(k, r);
  }
  r.lastTouched = now;
  return r;
}

/** Test/ops seam. Also called when a session is explicitly reset (R3). */
export function resetSessionRoute(sessionId: string, agentId: string): void {
  routes.delete(key(sessionId, agentId));
}

/** Test seam only. */
export function _clearAllRoutes(): void {
  routes.clear();
}

/** Read-only view, for the Agents tab / debugging. Never mutates. */
export function peekLane(sessionId: string, agentId: string): Lane | null {
  return routes.get(key(sessionId, agentId))?.lane ?? null;
}

// ─── Config ──────────────────────────────────────────────────────────────────

/**
 * Minimum consecutive cloud turns before a return is even considered.
 *
 * This is hysteresis, and it is not optional. [ASAGI verified the mechanism and
 * corrected my overstatement.] The precise fact is narrower than "both caches go
 * cold simultaneously": the lane being ENTERED is unconditionally cold on first
 * use this session, while the lane being LEFT merely goes idle against a 5-minute
 * TTL (`prompt-cache.ts:20`) that a single agentic turn can outlast anyway.
 *
 * The narrower fact is still sufficient: every flap pays full cold-cache cost on
 * the lane it enters, unconditionally. A flapping router therefore costs more
 * than either lane alone, inverting the entire point of the feature.
 */
export function getDwellTurns(): number {
  const raw = parseInt(process.env.HYBRID_DWELL_TURNS ?? '3', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 3;
}

/**
 * Fraction of the local context window the projected payload must fit inside.
 *
 * Not 1.0, for two independent reasons: the estimator is ~4-chars-per-token (it
 * under-counts code and JSON, which is most of a tool payload), and the model
 * needs room to actually ANSWER inside the same window. Fitting the prompt
 * exactly leaves zero output budget.
 */
/**
 * [ASAGI · MAJOR] After this many cloud turns with `evaluateReturn()` never
 * called, warn. See `evaluatePreflight`'s cloud branch for why this lives there.
 */
export function getStallAlarmTurns(): number {
  const raw = parseInt(process.env.HYBRID_STALL_ALARM_TURNS ?? '10', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 10;
}

export function getLocalSafetyFactor(): number {
  const raw = parseFloat(process.env.HYBRID_LOCAL_SAFETY_FACTOR ?? '0.8');
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : 0.8;
}

// ─── Pre-flight ──────────────────────────────────────────────────────────────

export interface PreflightInput {
  agentId:     string;
  agentName?:  string;
  sessionId:   string;
  /** NULL/absent ⇒ single-model agent ⇒ router is ABSENT, not merely off. */
  localModel:  string | null | undefined;
  /** Local model's usable context window in tokens. */
  localWindow: number;
  /** Estimated tokens of the assembled payload (history + tools + system).
   *  Produced by `enforceTokenBudget()` — item H5. */
  projectedTokens: number;
  /** Positive health observation. `undefined` means NOT CHECKED, which is
   *  treated as healthy: a router that escalates on "we did not look" would send
   *  every turn to cloud the moment a probe is slow. Callers that care must pass
   *  an actual boolean. */
  localHealthy?: boolean;
  /** Tool count that would be sent this turn, post-retrieval. */
  toolCount?:   number;
  /** Measured per-model tool threshold from the capability probe (H0). Absent ⇒
   *  no threshold known ⇒ P3 cannot fire. */
  toolThreshold?: number;
}

export interface RouteVerdict {
  lane:    Lane;
  explain: RouteExplain;
}

/**
 * Decide the lane BEFORE the request is sent.
 *
 * Order matters: availability is checked before size, because a payload that
 * would overflow a box that is DOWN should be attributed to the box, not the
 * payload. Mis-attributing it would mark the escalation `size` (returnable on
 * shrinkage) instead of `availability` (returnable on recovery), and the session
 * would wait for the wrong event.
 */
export function evaluatePreflight(input: PreflightInput): RouteVerdict {
  const base = (lane: Lane, reason: string, extra: Partial<RouteExplain> = {}): RouteVerdict => ({
    lane,
    explain: {
      agentId: input.agentId,
      sessionId: input.sessionId,
      phase: 'preflight',
      lane,
      previousLane: lane,
      changed: false,
      reason,
      ...extra,
    },
  });

  // Property 1 + 2: absent for single-model agents and when the flag is off.
  // Returning 'cloud' here is not a routing choice — for these agents "cloud"
  // IS the only lane (agents.model), so this is the identity behaviour.
  if (!input.localModel) return base('cloud', 'single-model agent — router absent');
  if (!isHybridRouterEnabled()) return base('cloud', 'HYBRID_ROUTER_ENABLED not set — router disabled');

  const r = getRoute(input.sessionId, input.agentId);
  const previousLane = r.lane;

  const decide = (
    lane: Lane,
    reason: string,
    trigger?: EscalationTrigger,
    extra: Partial<RouteExplain> = {},
  ): RouteVerdict => {
    const cls = trigger ? classifyTrigger(trigger) : undefined;
    if (lane === 'cloud' && previousLane === 'local' && trigger) {
      r.lane = 'cloud';
      r.escalatedBy = trigger;
      r.escalationClass = cls;
      r.turnsOnCloud = 0;
      if (cls && isSticky(cls)) r.pinnedToCloud = true;
    }
    return {
      lane,
      explain: {
        agentId: input.agentId,
        sessionId: input.sessionId,
        phase: 'preflight',
        lane,
        previousLane,
        changed: lane !== previousLane,
        trigger,
        class: cls,
        reason,
        turnsOnCloud: r.turnsOnCloud,
        projectedTokens: input.projectedTokens,
        localWindow: input.localWindow,
        ...extra,
      },
    };
  };

  // Already on cloud: pre-flight does not bring anyone home. Return is a
  // separate, evidence-gated decision (evaluateReturn) so that "should we go
  // back" can never be answered accidentally by a check designed to ask
  // "should we leave".
  if (r.lane === 'cloud') {
    r.turnsOnCloud++;

    // [ASAGI · MAJOR] The silent-stall alarm.
    //
    // This module can produce exactly one failure its own telemetry would miss:
    // a session parked on cloud forever because the caller never asks it to come
    // back. `routeExplain` is only emitted when a phase function runs, so a
    // never-called `evaluateReturn()` is invisible by construction — the same
    // shape as every "correct function, no call site" defect in this codebase.
    //
    // The alarm lives HERE, not in evaluateReturn, precisely because preflight is
    // the one function guaranteed to run every turn. A check that depends on the
    // caller remembering to call it cannot detect the caller forgetting.
    //
    // Deliberately NOT fired for a capability pin: cloud is the CORRECT terminal
    // state there, so warning about it would train operators to ignore the alarm.
    if (
      !r.pinnedToCloud &&
      r.returnChecks === 0 &&
      r.turnsOnCloud >= getStallAlarmTurns() &&
      !r.stallWarned
    ) {
      r.stallWarned = true;
      logger.warn(
        '[hybrid] session parked on cloud and evaluateReturn() has NEVER been called — ' +
        'the caller is not wired to attempt return; this agent will never go home',
        {
          agent: input.agentName ?? input.agentId,
          sessionId: input.sessionId,
          turnsOnCloud: r.turnsOnCloud,
          escalatedBy: r.escalatedBy,
          class: r.escalationClass,
        },
      );
    }

    return decide('cloud', `already escalated (${r.escalatedBy ?? 'unknown'}); return is evaluated separately`);
  }

  // P2 — availability. Explicit `false` only; `undefined` means unchecked.
  if (input.localHealthy === false) {
    return decide('cloud', 'local backend failed its health probe', 'P2_local_unhealthy');
  }

  // P1 — projected overflow against the safety-factored window.
  const usable = Math.floor(input.localWindow * getLocalSafetyFactor());
  if (input.localWindow > 0 && input.projectedTokens > usable) {
    return decide(
      'cloud',
      `projected ${input.projectedTokens} tok exceeds usable local window ${usable} ` +
      `(${input.localWindow} × ${getLocalSafetyFactor()})`,
      'P1_projected_overflow',
    );
  }

  // P3 — tool count beyond this model's measured threshold. Only fires when a
  // threshold was actually measured; an unprobed model cannot fail a test that
  // was never run.
  if (
    typeof input.toolThreshold === 'number' &&
    typeof input.toolCount === 'number' &&
    input.toolCount > input.toolThreshold
  ) {
    return decide(
      'cloud',
      `tool count ${input.toolCount} exceeds measured threshold ${input.toolThreshold} for this local model`,
      'P3_tool_count_over_threshold',
    );
  }

  return decide('local', 'preflight clean — local lane');
}

// ─── Post-flight ─────────────────────────────────────────────────────────────

export interface PostflightInput {
  agentId:    string;
  agentName?: string;
  sessionId:  string;
  localModel: string | null | undefined;
  /** The lane the turn actually ran on. Post-flight only applies to local runs. */
  ranOn:      Lane;
  /** Tool calls executed during the turn. See the side-effect gate below —
   *  `undefined` is NOT "zero", it is "unknown", and it blocks the retry. */
  toolCalls?: number;
  driftDetected?:  boolean;
  grammarFailure?: boolean;
  /** Text the turn produced. Used for D3. */
  text?:      string;
  latencyMs?: number;
  latencyBudgetMs?: number;
}

export interface PostflightVerdict {
  /** Should the NEXT turn go to cloud? */
  escalate:  boolean;
  /** Is it safe to re-run THIS turn on cloud right now? See §3.2a. */
  retrySafe: boolean;
  explain:   RouteExplain;
}

/**
 * [ASAGI · FATAL] The side-effect gate.
 *
 * The original spec claimed a drifted turn "produced no usable output by
 * definition of the triggers", so escalation could simply re-run it on cloud.
 * That is false, and shipping it would have been a double-execution bug.
 *
 * `runOnce()` executes the ENTIRE agent loop — every tool call included — and
 * drift is only evaluated AFTER it returns (backbone:97 vs :117). Internal
 * tool-cap retries recurse inside `runOnce`, so there is no earlier observation
 * point. Drift means ONE assistant message was tool-call-shaped text; it says
 * nothing about the N real tool calls that already ran in the same loop.
 *
 * A blind re-run therefore re-executes them: duplicate `fs_write`, duplicate
 * `send_document`, duplicate spend.
 *
 * `toolCalls > 0` deliberately over-blocks — it also refuses retries after
 * read-only calls (`fs_read`, `web_search`) that would be perfectly safe to
 * repeat. A side-effect classification on the tool registry could recover those
 * later. Until it exists, over-blocking is the correct bias: a missed retry
 * costs one cloud turn; a duplicated write is a user-visible incident.
 */
export function isRetrySafe(toolCalls: number | undefined): boolean {
  // Fail closed. `undefined`/NaN/negative are all "unknown", never "none".
  if (typeof toolCalls !== 'number' || !Number.isFinite(toolCalls)) return false;
  return toolCalls === 0;
}

/** D3 — output that cannot be a real answer. */
export function isDegenerateOutput(text: string | undefined, toolCalls: number | undefined): boolean {
  // A turn that did work is not degenerate even if it said nothing.
  if (typeof toolCalls === 'number' && toolCalls > 0) return false;
  return !text || text.trim().length === 0;
}

export function evaluatePostflight(input: PostflightInput): PostflightVerdict {
  const noop = (reason: string): PostflightVerdict => ({
    escalate: false,
    retrySafe: false,
    explain: {
      agentId: input.agentId,
      sessionId: input.sessionId,
      phase: 'postflight',
      lane: input.ranOn,
      previousLane: input.ranOn,
      changed: false,
      reason,
    },
  });

  if (!input.localModel) return noop('single-model agent — router absent');
  if (!isHybridRouterEnabled()) return noop('HYBRID_ROUTER_ENABLED not set — router disabled');
  // A cloud turn has nothing to escalate to.
  if (input.ranOn !== 'local') return noop('turn ran on cloud — post-flight not applicable');

  let trigger: EscalationTrigger | undefined;

  // Ranked by danger, not by the user's original framing. Drift is first because
  // it is silent by construction: HTTP 200, empty tool_calls, tool-call-shaped
  // prose shipped to the user as a finished answer. A token-based check is
  // structurally blind to it.
  if (input.driftDetected) {
    trigger = 'D1_tool_call_drift';
  } else if (input.grammarFailure) {
    trigger = 'D2_tool_grammar_failure';
  } else if (isDegenerateOutput(input.text, input.toolCalls)) {
    trigger = 'D3_degenerate_output';
  } else if (
    typeof input.latencyMs === 'number' &&
    typeof input.latencyBudgetMs === 'number' &&
    input.latencyBudgetMs > 0 &&
    input.latencyMs > input.latencyBudgetMs
  ) {
    trigger = 'D4_latency_ceiling';
  }

  if (!trigger) return noop('postflight clean — staying local');

  const cls = classifyTrigger(trigger);
  const r = getRoute(input.sessionId, input.agentId);
  const previousLane = r.lane;

  r.lane = 'cloud';
  r.escalatedBy = trigger;
  r.escalationClass = cls;
  r.turnsOnCloud = 0;
  if (isSticky(cls)) r.pinnedToCloud = true;

  const retrySafe = isRetrySafe(input.toolCalls);

  const verdict: PostflightVerdict = {
    escalate: true,
    retrySafe,
    explain: {
      agentId: input.agentId,
      sessionId: input.sessionId,
      phase: 'postflight',
      lane: 'cloud',
      previousLane,
      changed: previousLane !== 'cloud',
      trigger,
      class: cls,
      retrySafe,
      reason: retrySafe
        ? `${trigger}: no tool calls executed — safe to re-run this turn on cloud`
        : `${trigger}: ${input.toolCalls ?? 'unknown'} tool call(s) already executed — ` +
          'refusing re-run (would duplicate side effects); escalating the NEXT turn',
      turnsOnCloud: 0,
    },
  };

  logger.warn('[hybrid] escalating local→cloud', {
    agent: input.agentName ?? input.agentId,
    trigger, class: cls, retrySafe, toolCalls: input.toolCalls,
  });

  return verdict;
}

// ─── Return to local ─────────────────────────────────────────────────────────

export interface ReturnInput {
  agentId:    string;
  agentName?: string;
  sessionId:  string;
  localModel: string | null | undefined;
  /** R1 — re-measured payload AFTER compaction. Must be a fresh measurement,
   *  never an assumption that compaction "probably" helped. */
  projectedTokens?: number;
  localWindow?:     number;
  /** R2 — work moved to a cloud sub-agent and only its summary returned. */
  offloadedToSubAgent?: boolean;
  /** Fresh positive health observation, for `availability` escalations. */
  localHealthy?: boolean;
}

export interface ReturnVerdict {
  returnToLocal: boolean;
  explain:       RouteExplain;
}

/**
 * Decide whether it is safe to come home.
 *
 * Every path here demands PROOF, because the failure mode of a wrong answer is
 * not "one bad turn" — it is an immediate re-escalation, i.e. a flap, which is
 * strictly worse than staying on cloud. R3 (session boundary) is not handled
 * here: a new session has no route entry and therefore starts local by
 * construction, via `getRoute`'s default.
 */
export function evaluateReturn(input: ReturnInput): ReturnVerdict {
  const mk = (returnToLocal: boolean, reason: string, r?: SessionRoute): ReturnVerdict => ({
    returnToLocal,
    explain: {
      agentId: input.agentId,
      sessionId: input.sessionId,
      phase: 'return',
      lane: returnToLocal ? 'local' : 'cloud',
      previousLane: 'cloud',
      changed: returnToLocal,
      trigger: r?.escalatedBy,
      class: r?.escalationClass,
      reason,
      turnsOnCloud: r?.turnsOnCloud,
      projectedTokens: input.projectedTokens,
      localWindow: input.localWindow,
    },
  });

  if (!input.localModel) return mk(false, 'single-model agent — router absent');
  if (!isHybridRouterEnabled()) return mk(false, 'HYBRID_ROUTER_ENABLED not set — router disabled');

  const existing = routes.get(key(input.sessionId, input.agentId));
  if (!existing) return mk(false, 'no route state — nothing to return from');
  // Counted BEFORE any verdict: the stall alarm asks "did the caller ask?", not
  // "did the answer happen to be yes". A caller doing its job but being refused
  // every time is correct behaviour and must not be warned about.
  existing.returnChecks++;
  if (existing.lane !== 'cloud') return mk(false, 'already on local', existing);

  // Sticky: a capability failure is not fixed by a smaller payload. The model
  // still cannot emit the grammar, so returning guarantees an immediate repeat.
  if (existing.pinnedToCloud) {
    return mk(false, `pinned to cloud for this session by ${existing.escalatedBy} (capability failure)`, existing);
  }

  // Hysteresis before any evidence is even considered.
  const dwell = getDwellTurns();
  if (existing.turnsOnCloud < dwell) {
    return mk(false, `dwell not satisfied (${existing.turnsOnCloud}/${dwell} cloud turns)`, existing);
  }

  const cls = existing.escalationClass;

  if (cls === 'availability') {
    if (input.localHealthy !== true) {
      return mk(false, 'local backend has not been positively re-confirmed healthy', existing);
    }
    existing.lane = 'local';
    existing.turnsOnCloud = 0;
    existing.escalatedBy = undefined;
    existing.escalationClass = undefined;
    return mk(true, 'local backend healthy again — returning', existing);
  }

  if (cls === 'size') {
    // R2 — offload shed the context. Still requires a measurement: "we called a
    // sub-agent" is not the same claim as "the payload now fits".
    const haveMeasurement =
      typeof input.projectedTokens === 'number' &&
      typeof input.localWindow === 'number' &&
      input.localWindow > 0;

    if (!haveMeasurement) {
      return mk(
        false,
        'no fresh payload measurement — refusing to assume compaction/offload helped',
        existing,
      );
    }

    const usable = Math.floor(input.localWindow! * getLocalSafetyFactor());
    if (input.projectedTokens! > usable) {
      return mk(
        false,
        `payload still ${input.projectedTokens} tok vs usable ${usable} — would re-overflow immediately`,
        existing,
      );
    }

    existing.lane = 'local';
    existing.turnsOnCloud = 0;
    existing.escalatedBy = undefined;
    existing.escalationClass = undefined;
    return mk(
      true,
      `payload reduced to ${input.projectedTokens} tok (usable ${usable})` +
      (input.offloadedToSubAgent ? ' via sub-agent offload' : '') + ' — returning',
      existing,
    );
  }

  // Unknown/absent class: refuse. Fail closed.
  return mk(false, `escalation class ${cls ?? 'unknown'} has no defined return path`, existing);
}

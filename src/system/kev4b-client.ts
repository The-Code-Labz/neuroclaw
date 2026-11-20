/**
 * kev4b-client.ts — Transport + gating for Bumblebee's local Kev-4B
 * "System One" decision model (http://<host>/v1/systemone).
 *
 * This module is TRANSPORT + ARITHMETIC ONLY. It makes no routing decision and
 * performs no dispatch; it answers one question ("what did the model say, and is
 * that answer separated enough to act on") and leaves the consequence to the
 * caller. Same separation `escalation-router.ts` argues for, same reason: a
 * predicate buried in a dispatch hot path is untestable, and this codebase has
 * repeatedly shipped untested predicates that turned out to be no predicate.
 *
 * ── Why we compute the margin ourselves instead of reading `confidence` ──────
 *
 * The endpoint returns a `confidence` field. It is NOT the top-2 margin, despite
 * being widely documented as one on both sides of this handoff. Probing the live
 * endpoint (2026-10-29) recovers its exact formula:
 *
 *     confidence = top_prob - (1 - top_prob) / (n - 1)
 *
 *   n=5  probs .7151/.1564/.1267/.0009/.0009 -> confidence .64383  (margin .5586)
 *   n=4  probs .5033/.2374/.1515/.1078       -> confidence .33771  (margin .2659)
 *
 * That is "top minus the MEAN of the rest". It assumes the losing mass is spread
 * uniformly, so it OVERSTATES separation exactly when the runner-up is
 * concentrated — i.e. when two agents are both plausible, which is the only case
 * where being wrong costs anything. Worse, the overstatement grows with n:
 *
 *     n=11, top=.55, runner_up=.44  ->  margin .11  but  confidence .505
 *
 * An 0.5 gate on `confidence` would ACCEPT that: a near coin-flip between two
 * agents, waved through as decided. And n=10-11 is precisely the shortlist size
 * the context ceiling forces us into, so this is the operating point, not a
 * corner. Hence: `margin` is derived from `probabilities` here, `confidence` is
 * carried for telemetry only, and nothing in this file gates on it.
 *
 * The 0.5 threshold itself is not ours to re-derive — it was cross-validated on
 * two independent datasets (Oracle's infra-ops set, A.S.A.G.I.'s coding set) and
 * every case above it was correct on both. We enforce it; we do not tune it.
 *
 * ── What this model may and may not decide ──────────────────────────────────
 *
 * Validated auto-executable (100% on both sets): agent/route selection,
 * retry-vs-escalate, build/test command selection — all `choice`-shaped.
 *
 * NOT auto-executable: diff-triviality and failure-severity (66-90%, unstable).
 * Those are `noul`-shaped, and note what `noul` returns:
 *
 *     {"noul": 0.9166}        <- no probability vector, no confidence, no margin
 *
 * There is no separation signal in a `noul` answer at all, so the margin gate is
 * not merely unreliable there — it is undefined. That is the structural reason a
 * deny-list, not a threshold, guards the safety-critical category. See
 * `kev4b-denylist.ts`. This file deliberately exposes no `noul` helper that
 * could be mistaken for an approval.
 *
 * ── Failure posture ─────────────────────────────────────────────────────────
 *
 * Every failure path returns `null`, never throws, never partially decides.
 * `null` means "I have no opinion, proceed as if I were not installed" — so the
 * caller's pre-existing behaviour is the fallback. Kev-4B is a single local box
 * sharing a GTX 1060 with Kokoro; it WILL be unavailable sometimes, and an
 * optimisation that can take down routing is not an optimisation.
 */

import { config } from '../config';
import { logger } from '../utils/logger';
import { estimateTokens } from './langfuse';

/** Cross-validated separation floor. Not a tunable — see docblock. */
export const KEV4B_MARGIN_GATE = 0.5;

/**
 * Hard ceiling on options per call. Measured on the live box at `-ub 384`:
 * n=13 answered (365 input tokens), n=16 returned 400 "too large to process".
 * 10 leaves headroom because real agent descriptions are longer and more
 * variable than the synthetic ones used to find the cliff.
 */
export const KEV4B_MAX_OPTIONS = 10;

/**
 * Token budget for the rendered options text, checked BEFORE the HTTP call.
 * The count cap alone is insufficient: 10 verbose descriptions can outweigh 13
 * terse ones, and the failure mode is a 400 mid-routing rather than a clean
 * fallback. Belt and braces, cheap.
 *
 * This is the BINDING constraint, not the option count — re-measured on the live
 * box 2026-10-30 by varying the two independently:
 *
 *   n=16, 5 words/option -> 352 server tokens -> HTTP 200
 *   n=20, 5 words/option -> 402 server tokens -> HTTP 400 "too large to process"
 *   n=10, 20 words/option -> 542 server tokens -> HTTP 400 "too large to process"
 *
 * So the ceiling is ~384 tokens of question+options (the box's `-ub 384` batch
 * size), and it does not care how those tokens are distributed across options.
 * 360 leaves headroom against our estimator under-counting the server's own
 * tokenizer. Raising this does NOT buy capacity — it buys 400s.
 */
export const KEV4B_MAX_OPTIONS_TOKENS = 360;

/**
 * The exact cost arithmetic the budget check uses, exported so callers can
 * pre-fit a menu instead of discovering it was too big only as a silent null.
 *
 * Callers MUST NOT reimplement this expression. When `askChoice` rejected an
 * over-budget menu and the caller sized its menu with a slightly different
 * formula, the result was a fast lane that looked enabled and never fired.
 */
export function optionsTokenCost(
  state: string,
  instructions: string,
  criteria: Record<string, string>,
): number {
  return estimateTokens(JSON.stringify(criteria) + instructions + state);
}

export interface Kev4bChoice {
  /** The selected option key. Guaranteed to be one of the offered keys. */
  choice: string;
  /** Full probability vector as returned, keyed by option. */
  probabilities: Record<string, number>;
  /** top_prob - runner_up_prob. Computed here. This is what gates. */
  margin: number;
  /** The endpoint's own `confidence`. Telemetry only — never gate on this. */
  reportedConfidence: number;
  /** Whether `margin` cleared KEV4B_MARGIN_GATE. */
  decisive: boolean;
}

export function isKev4bEnabled(): boolean {
  return config.kev4b.enabled && config.kev4b.url.length > 0;
}

/**
 * top_prob - runner_up_prob over the actual vector.
 *
 * Returns null for fewer than two finite probabilities: with one option there is
 * no separation to measure, and a single-option "decision" is not a decision.
 * (It is also where the endpoint's own confidence formula divides by n-1 = 0.)
 */
export function computeMargin(probabilities: Record<string, number>): number | null {
  const values = Object.values(probabilities).filter(v => typeof v === 'number' && Number.isFinite(v));
  if (values.length < 2) return null;
  const sorted = [...values].sort((a, b) => b - a);
  return sorted[0] - sorted[1];
}

/**
 * Ask Kev-4B a `choice` question.
 *
 * Returns null — meaning "no opinion, use your existing path" — when disabled,
 * when the option set is too large to be safe, on any transport/HTTP/parse
 * failure, or when the response fails validation. A non-null result is always
 * structurally valid; callers still MUST check `.decisive` before acting, which
 * is why that flag is computed here rather than left to each call site to
 * re-derive (and re-derive slightly differently).
 */
export async function askChoice(
  state: string,
  instructions: string,
  criteria: Record<string, string>,
  opts: {
    label?: string;
    /**
     * Called with a REASON CLASS whenever this function returns null.
     *
     * Added because a caller could not tell "the box timed out" from "Kev
     * agreed": both collapse to the same quiet path, and the per-skip logs below
     * are at debug, which is off in production. A shadow corpus you cannot
     * distinguish from a dead lane is not evidence, so the reason is handed to
     * the caller to log at whatever level that caller's decision warrants.
     */
    onSkip?: (reason: string, detail?: Record<string, unknown>) => void;
  } = {},
): Promise<Kev4bChoice | null> {
  const skip = (reason: string, detail?: Record<string, unknown>): null => {
    opts.onSkip?.(reason, detail);
    return null;
  };
  if (!isKev4bEnabled()) return skip('disabled');

  const label = opts.label ?? 'choice';
  const keys = Object.keys(criteria);

  // Two options is the minimum for a margin to exist. One (or zero) is not a
  // decision — short-circuit rather than ask and then discard the answer.
  if (keys.length < 2) return skip('too-few-options', { count: keys.length });

  if (keys.length > KEV4B_MAX_OPTIONS) {
    logger.debug('kev4b: option set over count cap, skipping', { label, count: keys.length, cap: KEV4B_MAX_OPTIONS });
    return skip('over-option-cap', { count: keys.length, cap: KEV4B_MAX_OPTIONS });
  }

  const optionsTokens = optionsTokenCost(state, instructions, criteria);
  if (optionsTokens > KEV4B_MAX_OPTIONS_TOKENS) {
    logger.debug('kev4b: option text over token budget, skipping', { label, optionsTokens, budget: KEV4B_MAX_OPTIONS_TOKENS });
    return skip('over-token-budget', { optionsTokens, budget: KEV4B_MAX_OPTIONS_TOKENS });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.kev4b.timeoutMs);
  const started = Date.now();

  try {
    const res = await fetch(`${config.kev4b.url.replace(/\/+$/, '')}/v1/systemone`, {
      method:  'POST',
      headers: {
        'Content-Type': 'application/json',
        // Only sent when configured. The box currently runs unauthenticated on
        // the netbird overlay; this is here so adding a key is a config change
        // and not a code change under time pressure.
        ...(config.kev4b.apiKey ? { Authorization: `Bearer ${config.kev4b.apiKey}` } : {}),
      },
      body: JSON.stringify({
        state,
        questions: { [label.toUpperCase()]: { type: 'choice', instructions, criteria } },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      logger.debug('kev4b: non-ok response, falling through', { label, status: res.status });
      return skip('http-error', { status: res.status });
    }

    const body = await res.json() as {
      answers?: Record<string, { type?: string; choice?: string; probabilities?: Record<string, number>; confidence?: number }>;
    };
    const answer = body.answers?.[label.toUpperCase()];
    if (!answer || answer.type !== 'choice' || typeof answer.choice !== 'string' || !answer.probabilities) {
      logger.debug('kev4b: malformed answer, falling through', { label });
      return skip('malformed-answer');
    }

    // Hard validation: the pick must be one of the options WE offered. A model
    // naming something off-menu is not a near-miss to be fuzzy-matched — it is a
    // signal the answer is unusable. Fuzzy-matching a routing decision against a
    // name the caller never offered is how this system mis-assigned agents
    // before (see "Fix agent selection logic and routing issues").
    if (!Object.prototype.hasOwnProperty.call(criteria, answer.choice)) {
      logger.debug('kev4b: choice not in offered options, falling through', { label, choice: answer.choice });
      return skip('off-menu', { choice: answer.choice });
    }

    const margin = computeMargin(answer.probabilities);
    if (margin === null) {
      logger.debug('kev4b: probability vector too small for a margin, falling through', { label });
      return skip('no-margin');
    }

    const result: Kev4bChoice = {
      choice:             answer.choice,
      probabilities:      answer.probabilities,
      margin,
      reportedConfidence: typeof answer.confidence === 'number' ? answer.confidence : NaN,
      decisive:           margin >= KEV4B_MARGIN_GATE,
    };

    logger.debug('kev4b: answered', {
      label,
      choice:   result.choice,
      margin:   Number(margin.toFixed(4)),
      decisive: result.decisive,
      // Logged side by side ON PURPOSE: this pair is the evidence for why the
      // gate reads `margin`, and it makes the divergence auditable in prod.
      reportedConfidence: Number.isFinite(result.reportedConfidence) ? Number(result.reportedConfidence.toFixed(4)) : null,
      durationMs: Date.now() - started,
    });

    return result;
  } catch (err) {
    // Includes AbortError. Deliberately debug, not warn: a shared-GPU box being
    // briefly busy is expected operation, and a warn-level log on every timeout
    // trains people to ignore the channel that would carry a real fault.
    logger.debug('kev4b: call failed, falling through', {
      label,
      error:      err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
    });
    // AbortError (our own timeout) is separated from everything else: a
    // consistently-timing-out lane and a consistently-erroring one call for
    // completely different operator action, and "fell through" hides both.
    const aborted = err instanceof Error && err.name === 'AbortError';
    return skip(aborted ? 'timeout' : 'transport-error', {
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
    });
  } finally {
    clearTimeout(timer);
  }
}

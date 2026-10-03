/**
 * Backbone admission: may this (provider, model) be handed an agentic turn?
 *
 * WHY THIS EXISTS
 * ---------------
 * Before this module there were TWO OPPOSITE holes, and both of them land on
 * exactly the population we most want to support — someone running their own
 * local model for privacy:
 *
 *   litellm          OVER-restrictive. A model absent from
 *                    OPENAI_AGENTS_LITELLM_NATIVE_MODELS HARD-FAILS the turn
 *                    (the text-tool fallback was deleted in Phase 4.3). So a
 *                    perfectly capable local model is refused until someone
 *                    hand-edits an env var they have no reason to know exists.
 *
 *   ollama/localllm  UNDER-restrictive. The litellm gate reads
 *                    `key !== 'litellm' || allowlisted`, so every other backbone
 *                    lane passes UNCONDITIONALLY. A tool-blind Ollama model
 *                    routes straight through and FABRICATES tool results —
 *                    which config.ts's own measurement notes call "the worst
 *                    failure mode", because nothing reports it.
 *
 * `tool-capability-probe.ts` already measures the thing both gates are guessing
 * at. It was written, tested, cached... and had zero production callers. This
 * module is the decision layer that finally consumes it.
 *
 * THE INVARIANT THAT MAKES THIS SAFE TO DEFAULT ON
 * ------------------------------------------------
 * The two gates move in opposite directions, so they need opposite postures:
 *
 *   a CLOSED gate may only be OPENED by a positive measurement  (`native`)
 *   an OPEN   gate may only be CLOSED by a negative measurement  (`drift`/`blind`)
 *   AMBIGUITY (`unknown`) always resolves to TODAY'S behaviour, both directions
 *
 * Therefore this change cannot regress any existing install:
 *   - litellm unlisted is a hard-fail today, so a probe can only turn a dead
 *     turn into a working one, or into the same refusal with a better message.
 *   - ollama passes today, so a probe can only refuse it on a MEASURED negative.
 *     A probe timeout, a cold box, a transient 502 — all `unknown`, all still
 *     pass. A flaky probe must never be able to take down a working agent.
 *
 * `unknown` is deliberately read in BOTH directions here, which looks
 * inconsistent next to `isSafeForAgenticTurn()` (native-only) until you note
 * what each is for: that helper answers "is this PROVEN safe", used where the
 * default is to route elsewhere. This module answers "should I CHANGE the
 * current routing", where the honest answer under ambiguity is "no".
 *
 * Pure on purpose: no DB, no network, no clock. The probe call and the cache
 * live in the caller, so every branch below is testable against a literal.
 */

import type { ToolCapability } from '../system/tool-capability-probe';

/** Providers whose capability is a property of the MODEL, not the endpoint. */
export type AdmissionPosture =
  /** Gate is CLOSED by default (allowlist-governed). Probe may open it. */
  | 'closed'
  /** Gate is OPEN by default (self-hosted lane). Probe may close it. */
  | 'open'
  /** Not capability-gated at all — managed cloud with known-good tool support. */
  | 'ungated';

export type AdmissionReason =
  | 'ungated_provider'        // cloud lane; capability not in question
  | 'allowlisted'             // explicit operator override, short-circuits the probe
  | 'probe_native'            // closed gate OPENED by measurement
  | 'probe_refused'           // closed gate stayed shut (drift/blind/unknown)
  | 'not_allowlisted_noprobe' // closed gate, probing disabled -> legacy hard-fail
  | 'local_probe_negative'    // open gate CLOSED by measurement (drift/blind)
  | 'local_pass';             // open gate stayed open (native or unknown)

export interface AdmissionInput {
  providerKey: string;
  model:       string;
  /** Does the operator allowlist name this model? Only meaningful for 'closed'. */
  allowlisted: boolean;
  /**
   * Cached/just-run probe verdict, or null when the model has never been
   * probed. `null` and `'unknown'` are treated identically — both are "we do
   * not know", and inventing a distinction between them would mean a cold cache
   * behaved differently from a failed probe for no defensible reason.
   */
  probeVerdict: ToolCapability | null;
  /** Master switch. False => behave exactly as before this module existed. */
  probeEnabled: boolean;
}

export interface AdmissionDecision {
  admit:   boolean;
  reason:  AdmissionReason;
  /** Operator-facing remediation. Empty when admitted. */
  detail:  string;
  /**
   * True when a probe would change the answer but has not been run yet, i.e.
   * the caller should probe and re-decide. Lets the caller skip the network
   * call entirely for the (overwhelmingly common) ungated and allowlisted
   * paths, so cloud agents pay nothing for this feature.
   */
  needsProbe: boolean;
}

/**
 * Default postures. Comma-separated env overrides exist because "which runtimes
 * are self-hosted" is a deployment fact, not a property of this codebase — a
 * stranger may well put their local box behind `openrouter`-compatible plumbing
 * we have never seen.
 */
export function posturesFromEnv(env: NodeJS.ProcessEnv = process.env): Map<string, AdmissionPosture> {
  const m = new Map<string, AdmissionPosture>();
  const split = (v: string | undefined, fallback: string): string[] =>
    (v ?? fallback).split(',').map((s) => s.trim()).filter(Boolean);

  // litellm is a multi-upstream proxy: one key, many models, capability varies
  // per model. That is precisely why it earned an allowlist in the first place.
  for (const k of split(process.env.BACKBONE_GATE_CLOSED_PROVIDERS, 'litellm')) m.set(k, 'closed');
  // Self-hosted runtimes. Ungated today -> silent fabrication is reachable.
  for (const k of split(process.env.BACKBONE_GATE_LOCAL_PROVIDERS, 'ollama,localllm')) m.set(k, 'open');
  return m;
}

export function postureFor(
  providerKey: string,
  postures: Map<string, AdmissionPosture> = posturesFromEnv(),
): AdmissionPosture {
  return postures.get(providerKey) ?? 'ungated';
}

/** Verdicts that are a CONFIDENT negative. `unknown`/null are NOT. */
function isMeasuredNegative(v: ToolCapability | null): boolean {
  return v === 'drift' || v === 'blind';
}

export function decideAdmission(
  input: AdmissionInput,
  postures: Map<string, AdmissionPosture> = posturesFromEnv(),
): AdmissionDecision {
  const { providerKey, model, allowlisted, probeVerdict, probeEnabled } = input;
  const posture = postureFor(providerKey, postures);

  if (posture === 'ungated') {
    return { admit: true, reason: 'ungated_provider', detail: '', needsProbe: false };
  }

  if (posture === 'closed') {
    // An explicit allowlist entry is an operator assertion and short-circuits
    // the probe. Deliberate: probing here would add first-turn latency to a
    // working setup, and silently overriding a human's explicit config from
    // code is a worse failure than honouring a wrong one. The caller warns when
    // a cached verdict contradicts the allowlist, so a bad entry is VISIBLE
    // rather than quietly reversed.
    if (allowlisted) {
      return { admit: true, reason: 'allowlisted', detail: '', needsProbe: false };
    }
    if (!probeEnabled) {
      return {
        admit: false,
        reason: 'not_allowlisted_noprobe',
        detail: `model '${model}' is not on the native-tools allowlist and capability probing is disabled `
              + `(set BACKBONE_CAPABILITY_PROBE=true to let it be admitted automatically when measured native).`,
        needsProbe: false,
      };
    }
    if (probeVerdict === null) {
      return { admit: false, reason: 'probe_refused', detail: '', needsProbe: true };
    }
    if (probeVerdict === 'native') {
      return { admit: true, reason: 'probe_native', detail: '', needsProbe: false };
    }
    return {
      admit: false,
      reason: 'probe_refused',
      detail: `model '${model}' was probed and is NOT safe for agentic turns (verdict: ${probeVerdict}). `
            + (probeVerdict === 'unknown'
              ? 'The probe could not reach the model — check the endpoint is up, then retry.'
              : 'It does not emit native OpenAI tool_calls, so it would fabricate tool results. '
              + 'Point this agent at a tool-capable model.'),
      needsProbe: false,
    };
  }

  // posture === 'open': self-hosted lane, ungated before this module.
  if (!probeEnabled) {
    return { admit: true, reason: 'local_pass', detail: '', needsProbe: false };
  }
  if (probeVerdict === null) {
    // Admit-pending: the caller probes, then re-decides. Returning admit:false
    // here would make a cold cache look like a refusal to any caller that
    // ignored needsProbe, which is the more dangerous way to be wrong.
    return { admit: true, reason: 'local_pass', detail: '', needsProbe: true };
  }
  if (isMeasuredNegative(probeVerdict)) {
    return {
      admit: false,
      reason: 'local_probe_negative',
      detail: `model '${model}' on '${providerKey}' was measured ${probeVerdict} — it does not emit native `
            + `OpenAI tool_calls, so an agentic turn would silently FABRICATE tool results. `
            + `Use a tool-capable model (e.g. a Qwen/Llama build with function-calling support), `
            + `or set BACKBONE_CAPABILITY_PROBE=false to route anyway and accept fabricated results.`,
      needsProbe: false,
    };
  }
  return { admit: true, reason: 'local_pass', detail: '', needsProbe: false };
}

export function probeEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  // Default ON. Safe because of the opposite-posture invariant above: on a
  // closed gate a probe can only admit, on an open gate it can only refuse a
  // MEASURED negative, and ambiguity preserves today's behaviour either way.
  return (env.BACKBONE_CAPABILITY_PROBE ?? 'true').toLowerCase() !== 'false';
}

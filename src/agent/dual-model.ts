/**
 * Dual-model (hybrid local/cloud) write guard — Item H1.
 *
 * An agent may carry a SECOND model: `local_model` / `local_provider`. When set,
 * the local pair is the preferred lane and the existing `model` / `provider`
 * become the escalation target. `local_model IS NULL` means single-model — the
 * default, and byte-identical to today's behaviour.
 *
 * WHY THIS MODULE EXISTS (the failure mode it prevents)
 * -----------------------------------------------------
 * Three dispatch planes — codex, opencode, antigravity — read `agents.model`
 * DIRECTLY and never pass through `resolveAgentModel()`. claude-interactive is a
 * tmux REPL with no model plumbing at all. On those planes a `local_model` would
 * be persisted, displayed in the UI, and then **silently discarded at dispatch**.
 *
 * That is the same class of defect as `TTS_PROVIDER` (read nowhere, so setting it
 * did nothing) and the four dead local tool flags. The cost is not a crash — it is
 * a config the operator believes is live and is not. So this guard REFUSES the
 * write with a reason instead of accepting it.
 *
 * Fail-closed by construction:
 *   - Unknown / unsupported provider  → refused.
 *   - Router flag off                 → refused (a column no router reads is,
 *                                       by definition, accepted-and-ignored).
 *
 * The ONE thing always permitted is CLEARING (`local_model = null`). An agent must
 * never be able to get stuck in a state it cannot be taken out of — including
 * after the flag is turned off, or after this list gains a provider that an
 * existing row already uses.
 */

/**
 * Planes that resolve their model outside `resolveAgentModel()` (or have no model
 * plumbing at all). A `local_model` here would be stored and then ignored.
 *
 * NOTE: this list is a symptom, not the cure. The structurally correct fix is to
 * hoist model resolution above the dispatch switch so every plane receives an
 * already-resolved model. That touches all five planes in the hot path, so it is
 * deliberately out of scope for the first pass — see spec §8.3.
 */
export const DUAL_MODEL_UNSUPPORTED_PROVIDERS = [
  'codex',
  'opencode',
  'antigravity',
  'claude-interactive',
  // [ASAGI] `mcp` was missing. chatStreamMcp() receives the agentRecord and NO
  // resolved model — its own comment states behaviour is "fully owned by the
  // remote process". A local_model here is the purest form of the exact defect
  // this guard exists to prevent: stored, shown in the UI, never consulted.
  'mcp',
] as const;

/** Providers that can serve the LOCAL half of the pair. */
export const DUAL_MODEL_LOCAL_PROVIDERS = [
  'localllm',   // llama.cpp / llama-server
  'ollama',
  'litellm',    // the fleet H0 was measured against
] as const;

export type DualModelRefusalCode =
  | 'router_disabled'
  | 'provider_unsupported'
  | 'missing_local_provider'
  | 'unsupported_local_provider';

export type DualModelVerdict =
  | { ok: true }
  | { ok: false; code: DualModelRefusalCode; reason: string };

/** Is hybrid routing switched on? Default OFF — the router does not exist yet. */
export function isHybridRouterEnabled(): boolean {
  return process.env.HYBRID_ROUTER_ENABLED === 'true';
}

/** Can this cloud provider's plane honour a local lane at dispatch time? */
export function supportsDualModel(provider: string | null | undefined): boolean {
  if (!provider) return false;
  return !(DUAL_MODEL_UNSUPPORTED_PROVIDERS as readonly string[]).includes(provider.trim());
}

/**
 * Validate the RESULTING (provider, local_model, local_provider) triple.
 *
 * Callers must pass the pair AFTER merging the incoming fields over the current
 * row — not just the fields being written. Otherwise setting `local_model` on an
 * anthropic agent and LATER flipping `provider` to codex would sneak past, leaving
 * exactly the orphaned-config state this guard exists to prevent.
 */
export function checkDualModelWrite(pair: {
  provider?: string | null;
  localModel?: string | null;
  localProvider?: string | null;
}): DualModelVerdict {
  const localModel = pair.localModel?.trim() || null;

  // Clearing is unconditionally allowed. Never strand an agent in a state it
  // cannot leave — including after the flag flips off or this list changes.
  if (!localModel) return { ok: true };

  if (!isHybridRouterEnabled()) {
    return {
      ok: false,
      code: 'router_disabled',
      reason:
        'Hybrid routing is disabled (HYBRID_ROUTER_ENABLED is not "true"). ' +
        'Refusing to store local_model: no router would read it, so it would be ' +
        'silently ignored at dispatch.',
    };
  }

  const provider = pair.provider?.trim() || null;
  if (!supportsDualModel(provider)) {
    return {
      ok: false,
      code: 'provider_unsupported',
      reason:
        `Provider "${provider ?? '(none)'}" cannot carry a local model: this plane ` +
        'resolves its model outside resolveAgentModel(), so local_model would be ' +
        `discarded at dispatch. Unsupported: ${DUAL_MODEL_UNSUPPORTED_PROVIDERS.join(', ')}.`,
    };
  }

  const localProvider = pair.localProvider?.trim() || null;
  if (!localProvider) {
    return {
      ok: false,
      code: 'missing_local_provider',
      reason: 'local_model requires local_provider; a model id alone has no lane to dispatch on.',
    };
  }

  if (!(DUAL_MODEL_LOCAL_PROVIDERS as readonly string[]).includes(localProvider)) {
    return {
      ok: false,
      code: 'unsupported_local_provider',
      reason:
        `Unknown local_provider "${localProvider}". ` +
        `Supported: ${DUAL_MODEL_LOCAL_PROVIDERS.join(', ')}.`,
    };
  }

  return { ok: true };
}

/** Throwing wrapper for persistence paths, so an invalid pair cannot reach the DB. */
export function assertDualModelWrite(pair: {
  provider?: string | null;
  localModel?: string | null;
  localProvider?: string | null;
}): void {
  const verdict = checkDualModelWrite(pair);
  if (!verdict.ok) {
    const err = new Error(verdict.reason) as Error & { code?: string };
    err.code = verdict.code;
    throw err;
  }
}

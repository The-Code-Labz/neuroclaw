import OpenAI from 'openai';
import { config } from '../config';
import { getSubAgentMinimaxClient } from './subagent-clients';
import {
  reportProviderSuccess, reportProviderFailure, extractRetryAfterMs,
  isProviderAvailable, getProviderHealth,
} from '../infra/provider-health';
import { classifyProviderError, isInconclusiveError } from './provider-error';
import { stripReasoningTags, hasReasoningMarkers } from '../utils/reasoning-strip';
import { logger } from '../utils/logger';
import { logSpend } from '../system/model-spend';

let client:              OpenAI | null = null;
let bgClient:            OpenAI | null = null;
let bgOpenRouterClient:  OpenAI | null = null;
let bgLocalClient:       OpenAI | null = null;
let skillForgeClient:    OpenAI | null = null;

// ── VoidAI outage detection ────────────────────────────────────────────────
// When a background call hits a VoidAI server/network error, mark it as down
// for 60 s so subsequent background calls skip straight to OpenRouter.
const voidaiDownUntil = { until: 0 };
const VOIDAI_DOWN_TTL_MS = 60_000;

export function isVoidaiDown(): boolean { return Date.now() < voidaiDownUntil.until; }

export function markVoidaiDown(): void {
  voidaiDownUntil.until = Date.now() + VOIDAI_DOWN_TTL_MS;
}

/** True for server-side or network failures (not auth/quota errors). */
export function isVoidaiError(err: unknown): boolean {
  const msg    = err instanceof Error ? err.message : String(err);
  const status = (err as any)?.status ?? (err as any)?.httpStatus ?? 0;
  return status === 502 || status === 503 || status === 504 ||
    msg.includes('ECONNREFUSED') || msg.includes('ETIMEDOUT') ||
    msg.includes('fetch failed')  || msg.includes('socket hang up') ||
    msg.includes('network socket') || msg.includes('connection refused');
}

// Read a positive-integer env var, falling back when unset or invalid.
function envInt(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// Lazy init — must stay lazy so dotenv loads before we read env vars
export function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey:  config.voidai.apiKey,
      baseURL: config.voidai.baseURL,
      // The SDK default timeout is 600000ms (10 min) — longer than the 3-min
      // stale-run sweeper window. A stalled VoidAI call with no timeout hangs
      // the turn forever and jams its whole session queue. A finite timeout
      // makes a hung call throw, so the turn errors out and the session frees.
      timeout:    envInt('LLM_TIMEOUT_MS', 120000),
      maxRetries: envInt('LLM_MAX_RETRIES', 1),
    });
  }
  return client;
}

// Dedicated OpenRouter background client (the fallback tier).
function getOpenRouterBgClient(): OpenAI {
  if (!bgOpenRouterClient) {
    bgOpenRouterClient = new OpenAI({
      apiKey:         config.openrouter.apiKey,
      baseURL:        config.openrouter.baseURL,
      defaultHeaders: { 'HTTP-Referer': 'https://neuroclaw.io', 'X-Title': 'NeuroClaw' },
    });
  }
  return bgOpenRouterClient;
}

// Dedicated VoidAI background client (the VoidAI-first primary tier).
// Background tasks (decomposer, dream-cycle, etc.)
// Routes to OpenRouter when BG_PROVIDER=openrouter (default), VoidAI otherwise.
// NOTE: prefer bgChatCompletion() for chat calls — it adds the VoidAI-first
// fallback. getBgClient() remains for embeddings and other non-chat callers.
export function getBgClient(): OpenAI {
  if (config.background.provider === 'openrouter' && config.openrouter.apiKey) {
    return getOpenRouterBgClient();
  }
  if (!bgClient) {
    bgClient = new OpenAI({ apiKey: config.voidai.bgApiKey, baseURL: config.voidai.baseURL });
  }
  return bgClient;
}

// Dedicated VoidAI background client for the default bg chat lane (gpt-4.1-nano).
// Distinct from getBgClient() which flips on BG_PROVIDER — this one is always
// VoidAI, since bgChatCompletion routes providers itself.
function getVoidaiBgClient(): OpenAI {
  if (!bgClient) {
    bgClient = new OpenAI({
      apiKey:     config.voidai.bgApiKey,
      baseURL:    config.voidai.baseURL,
      timeout:    envInt('LLM_TIMEOUT_MS', 120000),
      maxRetries: envInt('LLM_MAX_RETRIES', 1),
    });
  }
  return bgClient;
}

/**
 * Dedicated LiteLLM background client — the SELF-HOSTED lane.
 *
 * Separate from every interactive litellm path on purpose: this one carries
 * `config.litellm.timeoutMs` (pre-header bound, sized for a cold llama-swap
 * model load) and `retryMax` 0. The zero is load-bearing, not conservative —
 * litellm here fronts a SINGLE-SEAT GPU behind Cloudflare, and the SDK's
 * default `maxRetries: 2` retries on 5xx, which includes Cloudflare's 524.
 * A 524 means the one seat is already held by orphaned work, so each retry
 * fires another request into a saturated backend: 3x queued work for one
 * logical call, which is the documented cascade amplifier (config.litellm).
 */
function getLocalBgClient(): OpenAI {
  if (!bgLocalClient) {
    bgLocalClient = new OpenAI({
      apiKey:     config.litellm.apiKey,
      baseURL:    config.litellm.baseURL,
      timeout:    config.litellm.timeoutMs,
      maxRetries: config.litellm.retryMax,
    });
  }
  return bgLocalClient;
}

export interface BgChatOpts {
  /**
   * Route this call to the SELF-HOSTED LiteLLM lane (bumblebee/*) instead of any
   * remote provider. Takes priority over preferMinimax and preferGemini.
   *
   * WHY THIS LANE HAD TO BE ADDED RATHER THAN CONFIGURED. Until now there was no
   * local route through this function at all — the three lanes were minimax,
   * openrouter and voidai — AND every one of them builds its request as
   * `{ ...args, model }` with `model` AFTER the spread, so a caller's own
   * `args.model` is silently discarded and the lane's configured model always
   * wins. Net effect: pointing a background task at a local model was not merely
   * unimplemented, it was UNDETECTABLY unimplemented. `MEMORY_EXTRACT_MODEL` and
   * `SKILL_FORGE_MODEL` are both live env vars that reach nothing for exactly
   * this reason; the latter's own comment still claims it is honored. Setting
   * either to a local alias would have logged clean, reported success, and run
   * the remote model — the same silent-success class as the llama.cpp
   * `chat_template_kwargs` flag that LiteLLM stripped before it reached the GPU.
   *
   * The model is NOT taken from args.model. It comes from opts.localModel, or
   * config.litellm.model — explicit, for the same reason the other three lanes
   * are explicit: honoring args.model here and nowhere else would mean the same
   * field is authoritative on one lane and ignored on three, and eight of the
   * current callers pass a provider-SPECIFIC value in it (minimax ids, gemini
   * ids, review tier models). Honoring it universally would hand each of those
   * to the wrong backend.
   */
  preferLocal?: boolean;
  /**
   * The self-hosted model id for the `preferLocal` lane (e.g.
   * 'bumblebee/qwen3.5-9b'). Falls back to config.litellm.model, which is
   * deliberately empty by default — see config.litellm.model on why a hardcoded
   * default here silently pins calls to a model that may not be registered.
   */
  localModel?: string;
  /**
   * `preferLocal` ONLY: on failure, fall through to this call's REMOTE routing
   * (whatever preferMinimax/preferGemini/default would have selected) instead of
   * throwing.
   *
   * Falls through to the caller's OWN remote lane rather than to a hardcoded
   * provider, deliberately. `fallbackToGemini` names its target because the
   * MiniMax lane has exactly one sensible degrade path; a local lane does not —
   * extraction's remote lane is MiniMax (flat-fee, free at the margin) and
   * skipping it to land on metered OpenRouter would make a local-lane outage
   * cost money for no reason. Composing with the existing routing also means
   * this flag cannot drift away from it.
   *
   * OPT-IN, per caller. A local-only caller with nowhere else to go should fail
   * loudly; silent remote substitution is how you end up believing a local
   * pilot is working when every call is being served from the cloud.
   */
  fallbackToRemote?: boolean;
  /**
   * `preferLocal` lane ONLY: anti-repetition pressure, as an OpenAI-compat
   * `frequency_penalty`.
   *
   * WHY THIS IS AN OPTION AND NOT JUST `args.frequency_penalty`. The local lane
   * spreads `args` verbatim and, on failure with `fallbackToRemote`, the SAME
   * `args` continue into the remote lane. So a penalty set by the caller would
   * also be applied to MiniMax/Gemini — provider-serving stacks that are not
   * observed to degenerate, and where damping a thinking-heavy model's token
   * distribution is an unmeasured change to output quality. The mitigation is a
   * property of the LANE (small quantized local weights), not of the request, so
   * it has to be injected where the lane is chosen. Same reasoning, and the same
   * shape, as `suppressReasoning` being applied inside `minimaxCreateParams`.
   *
   * WHY THE LANE NEEDS IT AT ALL. 2026-11-18: litellm/bumblebee/qwen3.5-9b
   * degenerated inside a SINGLE completion — step_count=1, 10,216 output tokens
   * over 259s, the same half-dozen sentences repeated ~80 times. The Agents SDK
   * plane was given `maxTokensLitellm` + `frequencyPenaltyLitellm` for exactly
   * that failure (config.ts, openaiAgents); this lane inherited neither.
   *
   * Undefined / 0 / NaN => field omitted entirely. Deliberately NOT sent as an
   * explicit 0: absent and 0 are the same intent here, and some OpenAI-compatible
   * upstreams treat a present-but-zero sampling knob differently from an absent
   * one. Omission is the safer no-op.
   */
  localFrequencyPenalty?: number;
  /**
   * Route this call to OpenRouter google/gemini-2.5-flash-lite instead of the
   * default VoidAI gpt-4.1-nano. Set true ONLY for nuanced-inference callers
   * (memory-extractor, user-profiler) where gemini's reasoning edge matters.
   */
  preferGemini?: boolean;
  /** Override the OpenRouter/gemini model (only used on the preferGemini lane). */
  openrouterModel?: string;
  /** Override the default VoidAI model (defaults to config.background.voidaiModel, gpt-4.1-nano). */
  voidaiModel?: string;
  /**
   * Route this call to the native MiniMax OpenAI-compatible client (config.subAgent.minimax)
   * instead of VoidAI/OpenRouter. Takes priority over preferGemini. Use for callers that want
   * MiniMax-M3's judgment quality off the flaky VoidAI proxy path (e.g. review-service tier1).
   */
  preferMinimax?: boolean;
  /** Override the MiniMax model (only used on the preferMinimax lane; defaults to config.subAgent.minimax.model). */
  minimaxModel?: string;
  /**
   * `preferMinimax` ONLY: degrade to the OpenRouter gemini lane instead of throwing.
   *
   * OPT-IN, deliberately. The original design (2026-07-07) gave every caller exactly
   * one lane and no fallback, and for most of them that is still right: a decomposer
   * or review-tier1 failure is a loud, correct signal. This flag exists for the two
   * HIGH-VOLUME memory callers moved onto MiniMax on 2026-09-30 (memory-extractor,
   * dream:analyze), where MiniMax is a flat-fee subscription with a finite quota
   * window — so an outage or a quota trip must not silently stop populating memory.
   *
   * Turning it on globally would change failure semantics for seven existing callers
   * that were never asked about; do not widen it without measuring those first.
   */
  fallbackToGemini?: boolean;
  /**
   * `preferMinimax` ONLY: ask MiniMax-M3 to emit NO reasoning phase.
   *
   * WHY THIS EXISTS. MiniMax-M3 is a reasoning model, and its thinking tokens are
   * drawn from the SAME `max_tokens` budget as the answer. When thinking exhausts
   * that budget the provider returns `finish_reason: 'length'` with an EMPTY body —
   * a silent total loss, not an error. Measured in production over 2026-10-01..03,
   * the first 48h after the memory callers moved onto MiniMax:
   *
   *   memory_extractor.truncated.unrecoverable   5x  (of 395 calls, 1.3%)
   *   dream_cycle.analysis.unparseable           2x  (of  65 calls, 3.1%)
   *   worst observed: reasoningTokens 4000 / maxTokens 4000, rawLength 0.
   *
   * This failure class did not exist on the previous provider: gemini-2.5-flash-lite
   * does not reason, so a `length` finish always meant real content was truncated and
   * was therefore salvageable. Swapping in a reasoning model underneath a budget sized
   * for a non-reasoning one is what introduced it.
   *
   * WHY `'none'` AND NOT `'low'`. Measured directly against api.minimax.io on
   * 2026-10-03, identical prompt at max_tokens 300:
   *
   *   control                     reasoningTokens 111  -> <think> emitted
   *   reasoning_effort: 'low'     reasoningTokens 156  -> <think> emitted (WORSE)
   *   reasoning_effort: 'minimal' reasoningTokens 108  -> <think> emitted
   *   chat_template_kwargs        reasoningTokens  42  -> <think> emitted
   *   reasoning_effort: 'none'    reasoningTokens   0  -> clean JSON, no think block
   *   thinking: {type:'disabled'} reasoningTokens   0  -> but fields came back EMPTY
   *
   * Only `'none'` suppresses it. `thinking:{type:'disabled'}` also zeroes reasoning but
   * silently degraded the answer to `{"memorable":false,"type":"","title":""}`, which is
   * worse than the bug — a plausible-shaped empty result that no parser would reject.
   *
   * OPT-IN, per caller. Suppressing reasoning is NOT free: on a multi-finding extraction
   * it measurably lowers YIELD (11 findings -> 8 on an 11.4k-token transcript), so it is
   * right for single-verdict callers and wrong for analytical ones. Nine callers share
   * this lane; do not widen this without measuring each.
   *
   * NO-OP on the gemini fallback lane, deliberately — flash-lite has no reasoning phase
   * to suppress, and forwarding a provider-specific knob to a provider that does not
   * implement it is how a silently-ignored parameter gets mistaken for a working one.
   */
  suppressReasoning?: boolean;
  /** Optional label for logging. */
  label?: string;
}

/**
 * Background chat completion — split-provider routing (per user 2026-07-07).
 *
 *  - DEFAULT lane → VoidAI `gpt-4.1-nano`. Non-reasoning, cheap, on the flat
 *    VoidAI plan; handles the 7 "wash" bg tasks (session-namer, decomposer,
 *    dream-cycle, context-compactor, skill-forge, holdout-reviewer, doc-notebooks).
 *  - GEMINI lane  → OpenRouter `google/gemini-2.5-flash-lite`, taken ONLY when the
 *    caller passes { preferGemini: true } (memory-extractor, user-profiler) —
 *    the two tasks where gemini's reasoning edge and memory-quality compounding
 *    justify OpenRouter's per-token cost.
 *
 *  - LOCAL lane   → LiteLLM self-hosted (bumblebee/*), taken ONLY when the caller
 *    passes { preferLocal: true, localModel: '…' }. Added 2026-11-18; before it
 *    there was no local route through this function at all, which is why both
 *    MEMORY_EXTRACT_MODEL and SKILL_FORGE_MODEL are live env vars that reach
 *    nothing. See BgChatOpts.preferLocal.
 *
 * Cross-provider fallback is OPT-IN and exists on exactly two edges: MiniMax →
 * gemini via { fallbackToGemini: true }, and local → this call's own remote lane
 * via { fallbackToRemote: true } (see BgChatOpts). Every other lane still has no
 * fallback. The caller's args.model is ignored on EVERY lane; the lane's configured
 * model always wins (override via opts.openrouterModel / opts.voidaiModel /
 * opts.localModel / opts.minimaxModel).
 */
export async function bgChatCompletion(
  args: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  opts: BgChatOpts = {},
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  if (opts.preferLocal) {
    const model = opts.localModel || config.litellm.model;
    // No model and no configured default → this is a MISCONFIGURATION, not an
    // outage, so it must not be laundered into a silent remote call even when
    // fallbackToRemote is set. A pilot that quietly serves every request from
    // the cloud while reporting success is the exact failure this lane exists
    // to end. Degrade only on a real provider failure, never on bad config.
    if (!config.litellm.enabled || !model) {
      throw new Error(
        `bgChatCompletion: preferLocal requested but local lane is not usable ` +
        `(enabled=${config.litellm.enabled}, model=${model || '<unset>'}). ` +
        `Set LITELLM_BASE_URL/LITELLM_API_KEY and pass opts.localModel.`);
    }
    try {
      return finishBgResponse(await withHealthReport('litellm', () =>
        getLocalBgClient().chat.completions.create(localCreateParams(args, model, opts))),
        opts, 'litellm', model);
    } catch (err) {
      if (!shouldFallbackAfterLocalError(opts, err)) throw err;
      logger.warn('bg: local lane failed — falling through to remote routing', {
        label: opts.label, model, error: (err as Error).message,
      });
      // Deliberate fall-through: execution continues into the remote lane
      // selection below, so the degrade target is always whatever this caller
      // already asked for remotely.
    }
  }
  if (opts.preferMinimax) {
    const model = opts.minimaxModel || config.subAgent.minimax.model;

    if (shouldPreemptMinimax(opts, isProviderAvailable('minimax'))) {
      logger.warn('bg: minimax unavailable (health/quota cooldown) — using gemini lane', {
        label: opts.label, state: getProviderHealth('minimax')?.state ?? 'unknown',
      });
      return geminiLane(args, opts);
    }

    try {
      return finishBgResponse(await withHealthReport('minimax', () =>
        getSubAgentMinimaxClient().chat.completions.create(
          minimaxCreateParams(args, model, opts))), opts, 'minimax', model);
    } catch (err) {
      if (!shouldFallbackAfterMinimaxError(opts, err)) throw err;
      logger.warn('bg: minimax call failed — falling back to gemini lane', {
        label: opts.label, model, error: (err as Error).message,
      });
      return geminiLane(args, opts);
    }
  }
  if (opts.preferGemini) return geminiLane(args, opts);
  const model = opts.voidaiModel || config.background.voidaiModel;
  return finishBgResponse(await withHealthReport('voidai', () =>
    getVoidaiBgClient().chat.completions.create({ ...args, model, stream: false })), opts, 'voidai', model);
}

/**
 * Build the LOCAL (litellm) create params, injecting anti-repetition pressure.
 *
 * Exported for the same reason `minimaxCreateParams` is: the whole point of this
 * function is WHICH key reaches the proxy, and no behavioural test can observe
 * that. An unrecognised or wrongly-nested sampling parameter is silently dropped
 * by most OpenAI-compatible endpoints, so a request carrying a typo returns a
 * perfectly normal completion and a passing test. That exact shape already bit
 * this deployment once — `chat_template_kwargs` looked applied in a local probe
 * and LiteLLM was stripping it before it reached the GPU.
 *
 * `args.frequency_penalty` WINS when the caller set one. The injected value is a
 * lane default, not an override: a caller that has measured its own value for its
 * own prompt should keep it, and silently replacing a deliberate setting with a
 * global default is how a tuned call quietly stops being tuned.
 */
export function localCreateParams(
  args: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  model: string,
  opts: BgChatOpts,
): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
  const base = { ...args, model, stream: false as const };
  if (args.frequency_penalty !== undefined && args.frequency_penalty !== null) return base;
  const fp = opts.localFrequencyPenalty;
  // Guards NaN as well as 0/undefined: parseFloat on a malformed env value yields
  // NaN, and `NaN > 0` is false, so a typo'd DREAM_LOCAL_FREQUENCY_PENALTY omits
  // the field rather than serialising `"frequency_penalty": null` into the body.
  if (typeof fp !== 'number' || !(fp > 0)) return base;
  return { ...base, frequency_penalty: fp };
}

/**
 * Build the MiniMax create params, injecting the reasoning suppressor when asked.
 *
 * Exported so the wire shape is TESTABLE. The whole point of this function is WHICH
 * key reaches the provider, and a behavioural test cannot see that: an unrecognised
 * parameter is silently dropped by most OpenAI-compatible endpoints, so a request
 * carrying a typo'd or wrongly-nested knob returns a perfectly normal completion.
 * That exact shape already bit us once — `chat_template_kwargs` looked applied in a
 * local probe and was being stripped by the LiteLLM proxy before it reached the model.
 *
 * The cast is deliberate and contained. The OpenAI SDK types `reasoning_effort` as
 * `'low' | 'medium' | 'high' | null` — `'none'` is a MiniMax extension that the union
 * does not admit, and the measured alternatives inside that union do not suppress
 * thinking (see BgChatOpts.suppressReasoning). Casting here keeps `args` strictly typed
 * for all nine callers rather than loosening the signature for one provider's quirk.
 */
export function minimaxCreateParams(
  args: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  model: string,
  opts: BgChatOpts,
): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
  const base = { ...args, model, stream: false as const };
  if (!opts.suppressReasoning) return base;
  return { ...base, reasoning_effort: 'none' } as unknown as
    OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
}

/**
 * Stand down BEFORE calling MiniMax, rather than only catching the error after.
 *
 * `pollUsageWindowsOnce` already sets a soft cooldown when a subscription window
 * passes its threshold — but until 2026-09-30 NOTHING in the codebase read
 * `isProviderAvailable`. The quota guard was written and never wired, so a
 * breached window could only be observed by hammering the provider until it
 * returned 429. That is exactly the usage shape that got the Antigravity account
 * banned, and MiniMax is likewise a flat-fee subscription rather than metered
 * capacity.
 *
 * Gated on `fallbackToGemini` deliberately: a caller with nowhere else to go is
 * better served attempting the call than failing on a soft, possibly stale signal.
 * So this can only ever DIVERT a call, never fail one.
 */
export function shouldPreemptMinimax(opts: BgChatOpts, minimaxAvailable: boolean): boolean {
  return !!opts.fallbackToGemini && !minimaxAvailable;
}

/**
 * Decide whether a failed MiniMax call degrades to gemini or propagates.
 *
 * Inconclusive errors are client-side aborts — WE cancelled it (user stop /
 * interrupt / shutdown), the provider did not fail. Retrying one on a second
 * provider would resurrect a call the user explicitly killed and bill it
 * elsewhere, so it propagates. This is the same distinction `withHealthReport`
 * uses to avoid penalising a healthy provider for our own cancellation.
 */
export function shouldFallbackAfterMinimaxError(opts: BgChatOpts, err: unknown): boolean {
  if (!opts.fallbackToGemini) return false;
  return !isInconclusiveError(err);
}

/**
 * Decide whether a failed LOCAL call falls through to remote routing or propagates.
 *
 * Same inconclusive-error carve-out as the MiniMax edge, and it matters MORE here.
 * The local backend is a single-seat GPU behind Cloudflare: when we abort our own
 * request (user stop / shutdown / our own pre-header timeout firing) the ORIGIN
 * KEEPS WORKING and keeps holding the seat — verified 2026-09-28, a 524'd probe's
 * model was still resident and `state:"ready"` afterwards. So an inconclusive
 * error does NOT mean the work failed; re-issuing it elsewhere would bill a second
 * provider for a call that may still be completing locally.
 */
export function shouldFallbackAfterLocalError(opts: BgChatOpts, err: unknown): boolean {
  if (!opts.fallbackToRemote) return false;
  return !isInconclusiveError(err);
}

/**
 * The OpenRouter/gemini lane — the `preferGemini` route, and the fallback target
 * for `preferMinimax` + `fallbackToGemini`.
 *
 * `opts.label` is passed through UNCHANGED on the fallback path rather than
 * suffixed. model_spend already carries `provider` as its own column, so a
 * fallback is fully distinguishable as (caller=X, provider=openrouter) — whereas
 * mangling the label would fragment that caller across two keys and quietly break
 * `spendByCaller` aggregation, which is the query this instrumentation exists for.
 */
function geminiLane(
  args: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  opts: BgChatOpts,
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  const model = opts.openrouterModel || config.background.geminiModel;
  return withHealthReport('openrouter', () =>
    getOpenRouterBgClient().chat.completions.create({ ...args, model, stream: false }))
    .then(resp => finishBgResponse(resp, opts, 'openrouter', model));
}

/**
 * Post-call pipeline for every background response: sanitize, then meter.
 *
 * Both steps belong HERE for the same reason, spelled out in sanitizeBgResponse:
 * 14 consumers share this function, and anything done per-consumer drifts. Spend
 * logging is the proof — the background plane wrote ZERO rows to model_spend for
 * its entire life, because instrumentation lived at the ~20 interactive call
 * sites and nobody added a 15th here. Result: the single largest line on the
 * OpenRouter bill (gemini-2.5-flash-lite) was invisible in our own ledger while
 * every cheaper interactive path was visible, so cost decisions were made on
 * inference instead of measurement.
 *
 * Metering is strictly best-effort and never observable by the caller: logSpend
 * already swallows its own errors, and the extra try/catch here guards the usage
 * destructuring. A metering failure must not fail a background task.
 */
function finishBgResponse(
  resp: OpenAI.Chat.Completions.ChatCompletion,
  opts: BgChatOpts,
  provider: string,
  model: string,
): OpenAI.Chat.Completions.ChatCompletion {
  const clean = sanitizeBgResponse(resp, opts);
  try {
    const usage = resp.usage;
    // No usage block → nothing to meter. Log a zero-token row anyway: call COUNT
    // is itself the signal that distinguishes "a few huge calls" (dream-cycle,
    // compactor) from "thousands of tiny ones" (per-turn extractor), and that
    // distinction is the whole reason this instrumentation exists.
    const input  = usage?.prompt_tokens     ?? 0;
    const output = usage?.completion_tokens ?? 0;
    logSpend({
      provider,
      // Logged verbatim as sent to the provider — model_spend joins model_catalog
      // on (provider, model_id), so any normalisation here silently zeroes cost.
      model_id: model,
      input_tokens:  input,
      output_tokens: output,
      cached_input_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
      // opts.label is the task identity. All 14 consumers already pass one, so
      // this is complete attribution today — but fall back rather than drop the
      // row, since an unlabelled future caller still costs real money.
      caller: opts.label ?? 'bg:unlabelled',
    });
  } catch (err) {
    logger.warn('bg: spend metering failed', {
      label: opts.label, provider, error: (err as Error).message,
    });
  }
  return clean;
}

/**
 * Strip `<think>…</think>` reasoning preambles from background responses.
 *
 * Applied HERE, at the choke point, rather than in each consumer — deliberately.
 * Consumer-side sanitizing plus a shared helper is exactly what this codebase
 * already had, and it drifted: two sites had a local fix while decomposer,
 * review-service, skill-forge and dream-cycle never got one, silently disabling
 * three behaviours (spec 2026-09-23-typed-decision-decomposer §3). A choke point
 * cannot drift the same way.
 *
 * Covers the 14 `bgChatCompletion` consumers. NOT universal — `skills/canvas/engine.ts`
 * builds its own client and is audited separately; `system/sub-agent-runner.ts` also
 * bypasses but sanitizes locally.
 *
 * No-op when no reasoning markers are present, so non-reasoning lanes (VoidAI
 * gpt-4.1-nano, gemini-flash-lite) are untouched — including their whitespace.
 */
function sanitizeBgResponse(
  resp: OpenAI.Chat.Completions.ChatCompletion,
  opts: BgChatOpts,
): OpenAI.Chat.Completions.ChatCompletion {
  for (const choice of resp.choices ?? []) {
    const content = choice.message?.content;
    if (typeof content !== 'string' || !hasReasoningMarkers(content)) continue;

    const cleaned = stripReasoningTags(content);
    choice.message.content = cleaned;

    if (!cleaned.trim()) {
      // Whole body was preamble → the answer was never generated. Raising
      // max_tokens is the fix; surfacing it beats a caller silently parsing ''.
      logger.warn('bg: reasoning preamble consumed entire response', {
        label: opts.label, finish: choice.finish_reason, chars: content.length,
      });
    }
  }
  return resp;
}

/**
 * Report every background call into provider-health so the breaker can SEE the
 * background plane, not just interactive chat.
 *
 * Before this, health was reported from exactly two places (alfred chat-mode
 * fallback + the OpenAI-Agents backbone), so the ~10 background consumers
 * (memory-extractor, compactor, dream-cycle, decomposer, review-service,
 * user-profiler, doc-notebooks, capability-extractor, skill-forge, kb) could
 * hammer a dead provider forever without the health table ever noticing.
 *
 * Client-side aborts are INCONCLUSIVE and never penalise the provider — we
 * cancelled it, it didn't fail. Without this, the runaway/stop interrupt would
 * cool down a perfectly healthy provider every time it fired.
 */
async function withHealthReport<T>(providerKey: string, fn: () => Promise<T>): Promise<T> {
  try {
    const out = await fn();
    reportProviderSuccess(providerKey);
    return out;
  } catch (err) {
    if (!isInconclusiveError(err)) {
      reportProviderFailure(providerKey, classifyProviderError(err), extractRetryAfterMs(err));
    }
    throw err;
  }
}

// Skill-forge — uses its own dedicated SKILL_FORGE_API_KEY from broker
export function getSkillForgeClient(): OpenAI {
  if (!skillForgeClient) {
    const key = config.voidai.skillForgeApiKey || config.voidai.bgApiKey;
    skillForgeClient = new OpenAI({ apiKey: key, baseURL: config.voidai.baseURL });
  }
  return skillForgeClient;
}

// Call when API key changes at runtime (e.g. from config-watcher)
export function resetClient(): void {
  client             = null;
  bgClient           = null;
  bgOpenRouterClient = null;
  // Must be reset here too. A cached client pins baseURL/apiKey/timeout from
  // first use, so omitting it would leave the local lane talking to the OLD
  // LiteLLM endpoint after a config-watcher reload — silently, since a stale
  // but still-reachable proxy answers normally.
  bgLocalClient      = null;
  skillForgeClient   = null;
}

/**
 * Returns the model string to use when falling back from VoidAI to OpenRouter.
 * Prefers the explicit BG_MODEL env var (already an OpenRouter model name);
 * falls back to a sensible default if neither BG_MODEL nor OPENROUTER_MODEL is set.
 */
export function voidaiFallbackModel(): string {
  return config.background.model || config.openrouter.model || 'google/gemini-3.1-flash-lite';
}

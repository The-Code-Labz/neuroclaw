// The OpenAI-compatible Agents-SDK backbone. Runs ONE agent turn for a
// flagged OpenAI-compatible provider via @openai/agents, mapping the SDK's
// stream onto the internal BackendEvent contract. Pure "run a turn, stream
// events, return final text" — persistence stays in the alfred caller.
import OpenAI from 'openai';
import { Agent, run, OpenAIChatCompletionsModel, setTracingDisabled } from '@openai/agents';
import type { AgentInputItem } from '@openai/agents-core';
import type { MetaEvent } from './alfred';
import type { ToolContext } from '../tools/context';
import { bridgeBackendEvent } from './types/backend-event';
import { mapSdkEvent, toAgentInput } from './openai-agents-events';
import { buildAgentsSdkTools } from './openai-agents-tools';
import { config } from '../config';
import { logger } from '../utils/logger';
import { classifyProviderError, isInconclusiveError } from './provider-error';
import { reportProviderSuccess, reportProviderFailure, extractRetryAfterMs } from '../infra/provider-health';
import { recordGiveUp } from '../system/give-up-telemetry';
import { parseObservedContextWindow, recordObservedContextWindow } from '../system/model-catalog';
// classifyContextWindow, NOT resolveContextWindow: the latter feeds the weak-
// resolution drift detector, and a metering sanity check must not skew the
// signal that tells us which models still lack a declared window.
import { classifyContextWindow } from '../memory/context-compactor';
import { trimHistoryForHermes } from './hermes-guard';

// Without this the SDK tries to export OpenAI tracing spans and warns/errors
// when no OPENAI_API_KEY is set — true for every non-OpenAI provider here.
setTracingDisabled(true);

// Promissory-no-call detection (hermes/Grok pattern, confirmed repeatedly:
// Yui narrating "Calling the tool now…" then never calling generate_image;
// Maria narrating "spawning a sub-agent" / "messaging Felicity" with zero
// real tool calls in the log). The model commits to an action in prose but
// emits no tool call this turn. Broad enough to catch the confirmed phrasing
// without matching ordinary future-tense conversation.
//
// Lives in ./promissory so the sub-agent plane (system/sub-agent-runner.ts) —
// a completely separate loop that never touches this file — shares the SAME
// pattern instead of drifting a second copy.
import { isPromissory, isCompletionClaim, isDeliveryOnlyTool, isFabricatedMedia, hasAnyMediaTag, isMediaProducingTool, isDeliveryClaim, isDeliveryProducingTool, honestFailureText } from './promissory';
import { checkToolCallDrift } from '../system/tool-drift-sniffer';
import { isRepeatingDegeneration } from './repetition-guard';

export interface RunBackboneOpts {
  client:       OpenAI; // openai v4 — cast to v6 at the model constructor (bundled inside @openai/agents-openai)
  model:        string;
  providerKey?: string;                // resolver key (e.g. 'hermes') for provider-specific tool tweaks
  systemPrompt: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  history:      any[];                 // OpenAI-format ChatCompletionMessageParam[]
  ctx:          ToolContext;
  agentName:    string;
  // Provider-specific request params spread into the chat.completions body via
  // the SDK's modelSettings.providerData passthrough (openaiChatCompletionsModel
  // spreads `...providerData` into the request). Lets a provider opt into quirks
  // the SDK won't emit itself — e.g. Venice's `venice_parameters`. Omit for the
  // clean OpenAI-compat providers (OpenRouter) to keep their path unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  providerData?: Record<string, any>;
  onChunk:      (chunk: string) => void | Promise<void>;
  onMeta?:      (e: MetaEvent) => void | Promise<void>;
  // External abort handle (Wave-2 Item C). When an outside actor (Sentinel's
  // runaway pass, an interactive stop) aborts this signal, it chains into the
  // internal `abort` controller and the turn unwinds through the existing
  // bailReportBack path with an `extAborted` note. Absent for normal turns.
  signal?:      AbortSignal;
}

export interface RunBackboneResult {
  text:      string;
  ok:        boolean;
  error?:    string;
  toolCalls: number;
  // The tool payload actually sent this turn. Surfaced so the drift sniffer can
  // (a) require a candidate call's `name` to be a REAL tool — which removes an
  // entire class of false positive where an agent quotes call-shaped JSON in
  // prose — and (b) correlate a drift hit with the tool count that provoked it,
  // which is the sniffer's own stated diagnostic and was previously undefined
  // on every call.
  sentToolCount?: number;
  sentToolNames?: string[];
  // Real token usage from the SDK run (stream_options.include_usage). Absent if
  // the provider didn't report usage — callers fall back to estimates.
  // cachedInputTokens: provider-reported prompt-cache hits (WS1 metric) —
  // present only when the provider exposes prompt_tokens_details.cached_tokens.
  usage?:    { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
}

/**
 * Some providers cap how many tool/function definitions a single request may
 * carry — confirmed live on Venice's Gemma family (Shinobu Kocho, real
 * toolset 45 → `400 "supports at most 20 tool definitions per request
 * (received 45)"`; bisected: gemma-4-uncensored and google-gemma-4-31b-it
 * both cap at exactly 20, venice-uncensored-1-2 and llama-3.3-70b handled 25+
 * fine). Not exposed anywhere in Venice's /models capability metadata, so it
 * only ever surfaces as this 400 at request time — no way to pre-detect it.
 */
function parseToolLimitError(message: string): number | null {
  const m = /supports at most (\d+) tool definitions/i.exec(message);
  return m ? parseInt(m[1], 10) : null;
}

export async function runOpenAiAgentsBackbone(opts: RunBackboneOpts): Promise<RunBackboneResult> {
  const result = await runOnce(opts);
  // Tool-call drift detection lives HERE rather than in alfred's
  // finalizeBackboneTurn, which only runs on a SUCCESSFUL turn (`if (result.ok)`).
  // That gating left a real hole: text streams to the user DURING the run, so
  // drift that also tripped a provider-error path was already on screen and was
  // never logged — the exact failure this detector exists to make visible.
  //
  // This wrapper is the one choke point EVERY return path from runOnce crosses,
  // and crosses exactly once: the internal tool-cap retries recurse INSIDE
  // runOnce (`return runOnce(opts, cap)`), so a retried turn still yields a
  // single result here. No double-logging, no ok-gating.
  //
  // Chat mode's candidate loop calls this per candidate, so a candidate that
  // drifted AND failed is now attributed to the model that actually drifted
  // instead of being discarded silently.
  //
  // Detection + telemetry only. Escalation is deliberately NOT done here: the
  // text has already streamed, and there is nothing to escalate TO until the
  // hybrid router lands a cloud fallback. Visibility is the whole win for now.
  try {
    checkToolCallDrift(result.text, result.toolCalls, {
      agentId:   opts.ctx.agentId ?? null,
      sessionId: opts.ctx.sessionId ?? null,
      runId:     opts.ctx.runId ?? null,
      provider:  opts.providerKey,
      model:     opts.model,
      toolCount: result.sentToolCount,
      toolNames: result.sentToolNames,
    });
  } catch { /* a detector must never break the turn it is watching */ }
  return result;
}

// toolCap: set only on the internal retry below — undefined on every normal
// (first) call, so the retry can never recurse a second time.
async function runOnce(opts: RunBackboneOpts, toolCap?: number): Promise<RunBackboneResult> {
  const sink = { onChunk: opts.onChunk, onMeta: opts.onMeta };
  let acc = '';
  let toolCalls = 0;
  // Tool count actually sent this call — set once `tools` is built/truncated
  // below. Hoisted to function scope (not `let tools` inside try) so the catch
  // block can read it: the generic-400 tool-count fallback needs to know how
  // many tools were on the wire to decide whether a bare "Invalid request
  // parameters" 400 is plausibly the same overflow class as the named error.
  let sentToolCount = 0;
  let sentToolNames: string[] = [];
  // Work tool calls = toolCalls MINUS delivery-only tools (`respond`). Used to
  // decide whether the turn actually DID anything, for phantom-call enforcement.
  let workToolCalls = 0;
  // Work tool calls that returned a CLEAN result (no error envelope). This — not
  // `workToolCalls` — is the real "did anything actually happen" signal. A turn
  // that called a tool, got an error envelope back, and then narrated success is
  // fabricating just as much as one that called nothing; gating enforcement on
  // the raw call count lets that class through. Incremented in onToolResult.
  let okWorkToolCalls = 0;
  // Successful calls to a tool that PRODUCES media (generation / edit / delivery).
  // Tracked separately from okWorkToolCalls because the fabricated-media guard
  // asks a narrower question than the prose guards: not "did anything happen"
  // but "does an image actually exist". Kuroka's 2026-10-06 turn ran a clean
  // `search_memory`, which pushed okWorkToolCalls to 1 and thereby disarmed the
  // media arm for a turn that had produced no image whatsoever.
  let okMediaToolCalls = 0;
  // Successful calls to a tool that actually DELIVERS a file to the user
  // (`send_document`, `send_image_to_user`). Tracked separately from
  // `okWorkToolCalls` for the same reason as `okMediaToolCalls` above: the
  // 2026-11-19 Horikita incident ran a genuinely successful PDF-edit tool
  // (pushing okWorkToolCalls to 1) and THEN claimed "I've sent the updated
  // paystub" without ever calling send_document. One unrelated success must
  // not disarm a claim about sending a file that was never attempted.
  let okDeliveryToolCalls = 0;
  // Give-up condition (mirrors the claude-cli plane's CLAUDE_MAX_FAILED_TOOL_CALLS):
  // count FAILED tool calls this turn and bail early with a report-back note
  // instead of letting the model grind to the maxTurns backstop. Dispatchers
  // never throw — failure means the result JSON carries a truthy `error` or
  // `ok: false`, both of which only the dispatch error envelopes emit.
  const abort = new AbortController();
  // External abort (Wave-2 Item C): an outside actor (Sentinel runaway pass /
  // interactive stop) can abort opts.signal to interrupt this live turn. Chain
  // it into the internal controller so it reuses ALL existing terminal handling
  // — an external abort simply looks like one more reason `abort` fired. Guard
  // the already-aborted case at entry so we don't start an SDK run we must kill.
  let extAborted = false;
  if (opts.signal) {
    if (opts.signal.aborted) { extAborted = true; abort.abort(); }
    else opts.signal.addEventListener('abort', () => { extAborted = true; abort.abort(); }, { once: true });
  }
  let gaveUp = false;
  let failedToolCalls = 0;                 // CUMULATIVE (reporting only)
  let failStreak = 0;                      // CONSECUTIVE failure streak — resets on any clean result; drives the bail
  let lastFailedTool = '';
  let lastFailure = '';
  // Same-turn repetition breaker (2026-11-18, demo/litellm/qwen3.5-9b: a turn
  // that kept emitting FRESH tokens on a tight content loop — ~12 stock
  // sentences cycled for several minutes into a 49KB reply — trips neither the
  // idle watchdog (never went silent) nor the absolute ceiling fast enough.
  // See repetition-guard.ts. Checked inline on text deltas, throttled by
  // `repeatCheckedLen` so the scan cost stays flat instead of scaling with
  // total turn length. Distinct flag from the others so bailReportBack can
  // report the real reason.
  let repeatAborted = false;
  let repeatCheckedLen = 0;
  // Re-scanning on every tiny delta would make the check's cost scale with
  // token count; this many new chars must accumulate before the next scan.
  const REPEAT_CHECK_STRIDE_CHARS = 300;
  // Inactivity watchdog: a provider that stalls mid-generation otherwise leaves
  // the turn streaming nothing forever — the run heartbeats 'thinking' and never
  // reaches a terminal state, so nothing is ever delivered. Re-armed on every SDK
  // event below; fires only on genuine silence. Distinct from gaveUp so the catch
  // can report back with the right message.
  let idleAborted = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  // hermes (Grok) has slower pre-tool-call decision latency than other
  // OpenAI-compat providers — give it a longer idle leash than the default so
  // genuine "thinking before an image-gen tool_call" isn't mistaken for a hang.
  // litellm (self-hosted local models) ALSO gets a longer mid-stream leash now
  // (raised 75s -> 300s, 2026-10-12): local inference, especially thinking/
  // reasoning variants, can go genuinely silent for well over 75s between
  // emitted chunks during a heavy compute burst — not hung, just slower than
  // the continuous-delta assumption the old 75s value relied on. 300s matches
  // CLAUDE_IDLE_ABORT_MS so local models get the same total-silence grace as
  // the claude plane. The old Cloudflare-524 ceiling (95s cap) no longer
  // applies either — litellm now resolves via NetBird/Traefik, which has no
  // respondingTimeouts. See config.openaiAgents.streamIdleMsLitellm /
  // streamFirstEventMsLitellm.
  const idleMs = opts.providerKey === 'hermes'
    ? config.openaiAgents.streamIdleMsHermes
    : opts.providerKey === 'litellm'
      ? config.openaiAgents.streamIdleMsLitellm
      : config.openaiAgents.streamIdleMs;
  // PRE-FIRST-EVENT budget, held SEPARATE from mid-stream idle above. Two
  // different waits; one number cannot serve both:
  //   - mid-stream silence => the seat is ours and deltas are flowing. Tight.
  //   - pre-first-event    => the request is QUEUED for the single GPU seat and
  //     may need a cold model swap. Measured time-to-first-byte via litellm,
  //     uncontended: warm 1.0s / cold swap 16.4s / cold swap to 20B 55.3s, and
  //     124.1s with ttfb==total (fully buffered) for a cold swap + generation.
  //     Every observed abort on this path logged `chars:0, toolCalls:0` — it fired
  //     BEFORE anything arrived, so the tight bound was cutting the QUEUE WAIT on
  //     a perfectly healthy model.
  // Falls back to idleMs for every other provider, so nothing else changes.
  const firstEventMs = opts.providerKey === 'litellm'
    ? config.openaiAgents.streamFirstEventMsLitellm
    : idleMs;
  // Latched false->true by the FIRST mapped event, selecting which budget armIdle
  // uses: pre-first-event grace while false, tight mid-stream leash once true.
  // It tracks a PER-REQUEST phase, not a per-turn one, so it is reset to false
  // every time the next thing to wait on is a fresh API request rather than more
  // output from one already streaming — i.e. after the last tool_done of a batch,
  // and on the forced-tool_choice retry. Both of those re-ingest the entire
  // conversation first and emit nothing during that prompt-eval; billing them
  // against the mid-stream budget killed healthy local-model turns.
  let sawAnyEvent = false;
  let idleAbortedBeforeFirstEvent = false;
  // litellm here serves SELF-HOSTED models, where a step costs electricity
  // rather than tokens — so it gets its own step budget (0 = unlimited).
  // Declared in OUTER scope on purpose: the MaxTurnsExceeded branch in the
  // catch below must report the EFFECTIVE cap. Reading the global there would
  // print "200-step limit" to a user whose provider was actually capped at
  // something else — a misleading message pointing at the wrong env var.
  const effectiveMaxTurns = opts.providerKey === 'litellm'
    ? config.openaiAgents.maxTurnsLitellm
    : config.openaiAgents.maxTurns;
  const armIdle = () => {
    const budget = sawAnyEvent ? idleMs : firstEventMs;
    if (budget <= 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!gaveUp) {
        idleAborted = true;
        idleAbortedBeforeFirstEvent = !sawAnyEvent;
        abort.abort();
      }
    }, budget);
  };
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; } };
  // Absolute backstop ceiling (project: Jarvis long-run triage), mirroring the
  // claude plane's timeoutMs. The idle watchdog above only catches SILENCE — a
  // runaway loop that keeps streaming tokens or firing fast tools never goes idle
  // and (with maxTurns high) could run unbounded. This fires REGARDLESS of
  // activity at a generous wall-clock ceiling, so it never cuts legit long work,
  // only a genuinely immortal turn. Distinct flag from gaveUp/idleAborted so the
  // catch + bailReportBack surface the right message.
  let absAborted = false;
  let absTimer: ReturnType<typeof setTimeout> | undefined;
  const absMaxMs = config.openaiAgents.absoluteMaxMs;
  // Anchored at turn start, NOT at each arm() call. armAbsolute() is re-armable
  // (the forced tool_choice retry clears then re-arms it), and a naive re-arm
  // would grant a FRESH full ceiling each time — two 25m windows = 50m, which
  // inverts the tuned ladder in config.ts:
  //   absoluteMaxMs (25m) < RUNAWAY_BUDGET_MS (30m) < WEDGED_JOB_CAP_MS (35m)
  // Arming only the REMAINING budget keeps the ceiling a true wall-clock bound
  // on the whole turn no matter how many times it is re-armed.
  const turnStartedAt = Date.now();
  const armAbsolute = () => {
    if (absMaxMs <= 0) return;
    if (absTimer) clearTimeout(absTimer);   // never stack timers across re-arms
    const remaining = absMaxMs - (Date.now() - turnStartedAt);
    if (remaining <= 0) {
      // Budget already spent before this arm — trip immediately rather than
      // handing out a negative/zero delay that setTimeout would fire "soon"
      // but unpredictably.
      if (!gaveUp && !idleAborted) { absAborted = true; abort.abort(); }
      return;
    }
    absTimer = setTimeout(() => {
      if (!gaveUp && !idleAborted) { absAborted = true; abort.abort(); }
    }, remaining);
    if (typeof (absTimer as { unref?: () => void }).unref === 'function') (absTimer as unknown as { unref: () => void }).unref();
  };
  const clearAbsolute = () => { if (absTimer) { clearTimeout(absTimer); absTimer = undefined; } };
  const onToolResult = (name: string, result: string) => {
    // A clean result only counts as real work if the tool DOES work. `respond`
    // always succeeds and only delivers text, so crediting it here would let a
    // narrate-and-deliver turn masquerade as productive.
    const isWork = !isDeliveryOnlyTool(name);
    const isMedia = isMediaProducingTool(name);
    const isDelivery = isDeliveryProducingTool(name);
    // One helper for all three success exits so a future exit cannot credit one
    // counter and silently forget the other.
    const creditSuccess = () => {
      failStreak = 0;
      if (isWork) okWorkToolCalls++;
      if (isMedia) okMediaToolCalls++;
      if (isDelivery) okDeliveryToolCalls++;
    };
    let parsed: unknown;
    // Non-JSON result = a tool that ran and returned plain text → progress, wipe streak.
    try { parsed = JSON.parse(result); } catch { creditSuccess(); return; }
    if (!parsed || typeof parsed !== 'object') { creditSuccess(); return; }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = parsed as any;
    // Clean result (no error envelope) = real progress → reset the streak. The
    // give-up means "it KEEPS failing" — a CONSECUTIVE notion, not a running total.
    if (!p.error && p.ok !== false) { creditSuccess(); return; }
    failedToolCalls++;                       // cumulative (reporting)
    failStreak++;                            // consecutive (drives bail)
    lastFailedTool = name;
    lastFailure = String(p.error ?? '').slice(0, 600);
    const cap = config.openaiAgents.maxFailedToolCalls;
    if (!gaveUp && cap > 0 && failStreak >= cap) {
      gaveUp = true;
      abort.abort();
    }
  };
  // Shared terminal path for OUR deliberate aborts (give-up / idle watchdog).
  // The SDK is inconsistent about signal aborts on streamed runs: sometimes the
  // iterator throws, sometimes the loop just ends and `.completed` resolves
  // (verified live — a give-up abort completed "successfully" with an empty
  // reply). Both the success path and the catch funnel through here so the
  // report-back note is emitted either way.
  const bailReportBack = async (): Promise<RunBackboneResult> => {
    let note: string;
    if (gaveUp) {
      logger.warn('openai-agents-backbone: gave up early after failed tool calls', {
        agent: opts.agentName, failedToolCalls, lastFailedTool, toolCalls,
      });
      // Structured telemetry → async give-up pattern detector (fail-safe).
      recordGiveUp({
        plane:      'backbone',
        kind:       'failures',
        agentName:  opts.agentName ?? null,
        model:      opts.model,
        cmd:        lastFailedTool || null,
        count:      failedToolCalls,
        failStreak,
        output:     lastFailure,
      });
      note = `\n\n---\n🛑 **Stopping early to report back.**\n\n` +
        `A step kept failing — ${failedToolCalls} failed tool calls this turn` +
        (lastFailedTool ? `, most recently \`${lastFailedTool}\`` : '') +
        `. This looks like a blocker I can't clear by retrying.\n\n` +
        (lastFailure ? `**Last failure:**\n\`\`\`\n${lastFailure}\n\`\`\`\n\n` : '') +
        `Let's sort out the blocker, then tell me to continue.`;
    } else if (extAborted) {
      logger.warn('openai-agents-backbone: aborted by external signal (runaway/stop)', {
        agent: opts.agentName, chars: acc.length, toolCalls,
      });
      note = `\n\n---\n🛑 **Stopped — this task exceeded its runtime budget and was interrupted.**\n\n` +
        (acc.length > 0 ? `Here's what I had so far above. ` : ``) +
        `The run was cut by the runtime watchdog rather than left to hang — reply to have me continue from here.`;
    } else if (absAborted) {
      const maxMin = Math.round(absMaxMs / 60000);
      logger.warn('openai-agents-backbone: aborted on absolute ceiling', {
        agent: opts.agentName, absMaxMs, chars: acc.length, toolCalls,
      });
      note = `\n\n---\n🛑 **Stopping — hit the ${maxMin}-minute ceiling for one turn.**\n\n` +
        (acc.length > 0 ? `Here's what I had so far above. ` : ``) +
        `That's the absolute cap for a single uninterrupted turn — reply to have me continue from here.`;
    } else if (repeatAborted) {
      logger.warn('openai-agents-backbone: aborted on same-turn repetition loop', {
        agent: opts.agentName, provider: opts.providerKey, chars: acc.length, toolCalls,
      });
      note = `\n\n---\n🛑 **Stopping — the response got stuck repeating itself.**\n\n` +
        `This looks like a generation loop rather than real progress, so I'm cutting the turn ` +
        `instead of letting it run on. Tell me to continue and I'll try again.`;
    } else {
      const usedMs = idleAbortedBeforeFirstEvent ? firstEventMs : idleMs;
      logger.warn('openai-agents-backbone: aborted on stream inactivity', {
        agent: opts.agentName, budgetMs: usedMs, beforeFirstEvent: idleAbortedBeforeFirstEvent,
        chars: acc.length, toolCalls,
      });
      note = idleAbortedBeforeFirstEvent
        ? `\n\n---\n🛑 **Stopping — the model never started responding.**\n\n` +
          `Nothing came back for ${Math.round(usedMs / 1000)}s. On a local model that ` +
          `usually means it was queued behind another request or still loading. ` +
          `Tell me to continue and I'll retry.`
        : `\n\n---\n🛑 **Stopping — the response stalled.**\n\n` +
          `The model went quiet for ${Math.round(usedMs / 1000)}s mid-reply, so I'm ` +
          `cutting the turn rather than hanging. ` +
          (acc.length > 0 ? `Here's what I had so far above. ` : ``) +
          `Tell me to continue and I'll pick it back up.`;
    }
    await opts.onChunk(note);
    await bridgeBackendEvent({ kind: 'done' }, sink);
    return { text: acc + note, ok: true, toolCalls, sentToolCount, sentToolNames };
  };
  // Routing breadcrumb: makes it obvious in the logs when a turn runs on the
  // Agents SDK backbone (vs the legacy chatStreamOpenAI loop).
  logger.info('openai-agents-backbone: turn start', { agent: opts.agentName, model: opts.model });
  try {
    // @openai/agents-openai bundles openai v6; top-level project uses openai v4.
    // The types are structurally incompatible but the runtime shapes are compatible
    // (same HTTP client interface). Cast through unknown to satisfy tsc.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const model = new OpenAIChatCompletionsModel(opts.client as unknown as any, opts.model);
    let tools = await buildAgentsSdkTools(opts.ctx, opts.providerKey, onToolResult, opts.model);
    if (toolCap && toolCap > 0 && tools.length > toolCap) {
      // Native/meta tools are always first in buildAgentsSdkTools' output
      // ([...base, ...composio]) — truncating from the end drops the
      // per-agent Composio extras before any core capability.
      logger.warn('openai-agents-backbone: provider tool-count ceiling — truncating tool list', {
        agent: opts.agentName, model: opts.model, toolCap, originalCount: tools.length,
      });
      tools = tools.slice(0, toolCap);
    }
    sentToolCount = tools.length;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sentToolNames = tools.map((t: any) => t?.name).filter((n: unknown): n is string => typeof n === 'string');
    // litellm-only single-response degeneration guard (2026-11-18, demo/
    // bumblebee/qwen3.5-9b: step_count=1 but 10,216 output tokens of the same
    // sentence repeated ~80x). See config.openaiAgents.maxTokensLitellm for
    // the full incident writeup. No-ops for every other provider.
    const litellmAntiDegenSettings = opts.providerKey === 'litellm'
      ? {
          ...(config.openaiAgents.maxTokensLitellm > 0
            ? { maxTokens: config.openaiAgents.maxTokensLitellm } : {}),
          ...(config.openaiAgents.frequencyPenaltyLitellm
            ? { frequencyPenalty: config.openaiAgents.frequencyPenaltyLitellm } : {}),
        }
      : {};
    const hasModelSettings = !!opts.providerData || Object.keys(litellmAntiDegenSettings).length > 0;
    const agent = new Agent({
      name:         opts.agentName || 'agent',
      instructions: opts.systemPrompt,
      model,
      tools,
      ...(hasModelSettings
        ? { modelSettings: { ...litellmAntiDegenSettings, ...(opts.providerData ? { providerData: opts.providerData } : {}) } }
        : {}),
    });

    // PREFLIGHT request-size guard (hermes only). The hermes proxy binary hard-
    // rejects bodies over 1 MiB, and a 413 here is FATAL: the main chat path has
    // no candidate-fallback loop, so `ok:false` ends the turn — the run is marked
    // error and the user's message row is deleted, i.e. one silently lost reply.
    // classifyProviderError already flags 413 as context_overflow{shouldCompress}
    // but nothing reads shouldCompress (dead flag), so prevention is the only
    // real defence. Other providers are untouched.
    const guardedHistory = opts.providerKey === 'hermes'
      ? trimHistoryForHermes(opts.history, opts.systemPrompt).history
      : opts.history;
    // toAgentInput returns plain {role, content} objects. Cast to AgentInputItem[]
    // — the SDK accepts these simple message shapes at runtime even though the
    // union type also includes richer variants.
    const input = toAgentInput(guardedHistory) as unknown as AgentInputItem[];
    // maxTurns is only a pathological-loop backstop (0/negative = unlimited —
    // the SDK treats null as no cap); the give-up condition above is the real
    // stop signal, delivered through the abort signal.
    const maxTurns = effectiveMaxTurns > 0 ? effectiveMaxTurns : null;
    const stream = await run(agent, input, { stream: true, maxTurns, signal: abort.signal });

    // Inactivity watchdog policy: the idle timer catches genuine MODEL silence
    // (stream wedged mid-reply), NOT a tool that is legitimately running long.
    // Slow generators (GPT image / video gen) emit ZERO stream events between
    // `tool_start` and `tool_done` while the tool promise resolves — which the
    // watchdog would otherwise mistake for a hang and abort (observed:
    // `aborted on stream inactivity ... chars:0, toolCalls:1`). So we SUSPEND the
    // watchdog while any tool is in flight and resume it only once the LAST one
    // returns (parallel tool batches stay covered). Tool runtime is bounded at the
    // dispatcher layer (MCP client 300s, per-tool AbortSignal timeouts), so this
    // cannot create an immortal hang; dispatchers always emit `tool_done` (they
    // return JSON error envelopes rather than throwing) so the counter reliably
    // returns to 0.
    let toolsInFlight = 0;
    armIdle();
    armAbsolute();   // wall-clock ceiling — independent of idle/tool state
    for await (const ev of stream) {
      const mapped = mapSdkEvent(ev);
      if (!mapped) { if (toolsInFlight === 0) armIdle(); continue; }
      sawAnyEvent = true;   // queue wait is over — switch to the tight idle budget
      if (mapped.kind === 'tool_start') {
        toolCalls++;
        // `respond` only DELIVERS a reply — it performs no work. A turn whose
        // only call is `respond` has done nothing, so it must stay eligible for
        // phantom-call enforcement; gating on raw `toolCalls` would skip it.
        if (!isDeliveryOnlyTool(mapped.tool)) workToolCalls++;
        toolsInFlight++;
        clearIdle(); // tool executing — pause the model-silence clock
      } else if (mapped.kind === 'tool_done') {
        if (toolsInFlight > 0) toolsInFlight--;
        if (toolsInFlight === 0) {
          // Reset the phase latch for the SAME reason the forced-tool retry below
          // does (see the comment at `sawAnyEvent = false` there): what follows a
          // tool result is a BRAND NEW API request that must re-ingest the whole
          // conversation before it can emit anything. That prompt-eval produces
          // ZERO stream events, so measuring it against the tight mid-stream
          // budget is a category error — on a local model a 17-20k-token
          // re-ingest takes 100-135s and was being aborted mid prompt-processing
          // (surfaced as a llama.cpp "cancel task"). Line 451 latches this back
          // to true on the next mapped event, so the tight leash returns as soon
          // as the new request actually starts streaming.
          sawAnyEvent = false;
          armIdle(); // all tools returned — resume the clock, with fresh-request grace
        }
      } else if (toolsInFlight === 0) {
        armIdle(); // model output while no tool runs — push the deadline forward
      }
      if (mapped.kind === 'text') {
        acc += mapped.delta;
        if (!gaveUp && !repeatAborted && acc.length - repeatCheckedLen >= REPEAT_CHECK_STRIDE_CHARS) {
          repeatCheckedLen = acc.length;
          if (isRepeatingDegeneration(acc)) {
            repeatAborted = true;
            abort.abort();
          }
        }
      }
      await bridgeBackendEvent(mapped, sink);
    }
    await stream.completed;
    clearIdle();
    clearAbsolute();

    // Our deliberate aborts can land here instead of the catch — the SDK often
    // ends a signal-aborted streamed run gracefully rather than throwing.
    if (gaveUp || idleAborted || absAborted || extAborted || repeatAborted) return bailReportBack();

    // Prefer the SDK's finalOutput, but fall back to the streamed accumulation
    // if it's absent or empty (defensive — never return '' when text streamed).
    let final = (typeof stream.finalOutput === 'string' && stream.finalOutput) ? stream.finalOutput : acc;

    // Hard enforcement (not another prompt nudge) for the promissory-no-work
    // pattern: if the model narrated an action but nothing actually SUCCEEDED,
    // force ONE retry with the SDK's native tool_choice:'required' — a real
    // request-level constraint, not a hint it can ignore. If it still produces
    // no successful work, deliver an honest failure instead of the narration.
    //
    // Gate on okWorkToolCalls, NOT workToolCalls: the two failure classes are
    //   (a) narrated an action, called nothing            → 0 calls,  0 ok
    //   (b) narrated an action, called tools, ALL errored  → N calls,  0 ok
    // (b) is the one that produced fabricated "done" reports in practice, and
    // the old raw-count gate skipped it entirely. Note >=3 consecutive failures
    // already trip the give-up bail; this covers the 1-2 failure window under it.
    // Raw SDK usage from the forced retry (if one runs) — merged into the turn
    // total below so the extra LLM run is not invisible to spend tracking.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let forcedUsageRaw: any;
    // THREE fabrication classes share this one enforcement path:
    //
    //   promissory       — future tense, nothing succeeded. gate: ok === 0
    //                      ("Running it now…")
    //   completion-claim — past tense, every tool FAILED.   gate: ok === 0 AND calls > 0
    //                      ("It's done." after a 127 error)
    //   fabricated-media — a `![…]` tag with no URL.        gate: ok === 0
    //                      (structural; see promissory.ts)
    //
    // The extra `workToolCalls > 0` on the completion arm is NOT redundant. A
    // narrative turn calls only `respond` (delivery-only) and therefore sits at
    // 0 calls / 0 ok on EVERY turn; without that clause, prose such as
    // `"It's done," she whispered.` would force a spurious tool call mid-story.
    // Requiring a real tool to have run first makes the arm unreachable from
    // prose-only turns.
    //
    // The media arm rides the promissory gate (ok === 0, no call-count clause)
    // because the failure it catches involves no tool call at all: the model
    // presents an invented artifact and stops. It needs no prose clause either,
    // since a bare bracket is a shape this codebase's delivery path cannot emit.
    //
    // ------------------------------------------------------------------------
    // 2026-10-02 — WHY THIS IS NO LONGER GATED ON providerKey === 'hermes'.
    //
    // It was, and that excluded every lane except the one provider with the
    // BEST tool-calling. resolveProviderClient() yields TEN backbone keys
    // (litellm, ollama, localllm, kimi-api, venice, abacus, omniroute,
    // openrouter, voidai, …) and the guard ran for exactly one of them, so the
    // local and self-hosted lanes — the ones most prone to fabricating, and the
    // ones a public install is most likely to use — had NO protection at all.
    //
    // That is how Kuroka (litellm → qwen) fabricated image tags across four
    // consecutive turns with nothing intervening: not a detection miss, the
    // enforcement block was simply never entered for her provider.
    //
    // The gate is now capability-shaped (`tools.length > 0`) rather than
    // vendor-shaped. Fabricating is a model behaviour, not a vendor property,
    // so keying on the vendor was always the wrong axis.
    const claimedDone  = workToolCalls > 0 && isCompletionClaim(final);
    // ------------------------------------------------------------------------
    // 2026-11-19 — WHY DELIVERY CLAIMS GET THEIR OWN ARM, NOT JUST THE
    // GENERIC COMPLETION-CLAIM ONE ABOVE.
    //
    // Confirmed real incident: Horikita (litellm -> bumblebee/qwen3.5-9b) ran
    // a PDF-edit script that genuinely SUCCEEDED (workToolCalls > 0,
    // okWorkToolCalls > 0), then wrote "I've sent the updated paystub" with a
    // before/after table — never called `send_document`. `isCompletionClaim`'s
    // own regex matches that sentence; the miss was the GATE above
    // (`okWorkToolCalls === 0`), which the unrelated PDF-edit success made
    // false, so the claim was never even inspected. One successful call
    // disarmed a check about a DIFFERENT action that was never attempted.
    //
    // Same shape as the 2026-10-06 media-arm fix below: ask the SPECIFIC
    // question (did a tool that DELIVERS a file succeed) rather than the
    // generic one (did anything succeed). `workToolCalls > 0` is kept as the
    // anti-roleplay clause — see the comment on `claimedDone` above — so prose
    // like "I've sent you my regards" on a pure-narrative turn (0 tool calls)
    // still cannot reach this.
    const claimedDelivery = workToolCalls > 0 && isDeliveryClaim(final);
    const fakedDelivery = okDeliveryToolCalls === 0 && claimedDelivery;
    // ------------------------------------------------------------------------
    // 2026-10-06 — WHY THE MEDIA ARM NO LONGER RIDES `okWorkToolCalls === 0`.
    //
    // It did, and that meant ONE successful unrelated call disarmed it. Kuroka
    // (litellm → qwen) ran a clean `search_memory` — visible in the transcript
    // as a memory citation — then fabricated image tags across seven
    // consecutive messages. okWorkToolCalls was 1, the gate was false, and the
    // whole enforcement block was never entered: `isFabricatedMedia` was
    // computed on the line above and thrown away.
    //
    // A `![…]` with no real target is structurally impossible from our delivery
    // path REGARDLESS of whether a memory lookup worked, so the gate has to ask
    // the matching question — did a MEDIA tool succeed — rather than the generic
    // one. The prose arms keep the generic gate: their subject really is "did
    // anything happen".
    // 2026-11-18 — WHY `hasAnyMediaTag` IS ALSO CHECKED HERE, NOT JUST
    // `isFabricatedMedia`.
    //
    // demo (litellm -> bumblebee/qwen3.5-9b), toolCalls: 0 (confirmed via
    // runs.step_count — nothing ran at all, not even an unrelated call),
    // produced a complete, well-formed `![alt](https://imgen.x.ai/xai-imgen/
    // xai-tmp-imgen-<uuid>.jpeg)` tag in its narration. `isFabricatedMedia`
    // correctly does NOT flag that shape — it is structurally identical to a
    // genuine send_image_to_user passthrough, which `isFabricatedMedia` must
    // keep accepting (see its own PLAUSIBLE_MEDIA_TARGET_RE comment; an
    // earlier attempt to narrow that acceptance broke the documented real
    // shape and risked discarding a genuinely successful forced retry).
    //
    // But when `toolCalls` — the RAW count, every tool, any outcome — is
    // literally zero, there is no path by which ANY media tag, however
    // well-formed, could be real: nothing ran to produce it. That is a
    // strictly stronger and safer signal than `okMediaToolCalls === 0`, which
    // only means no MEDIA tool succeeded and says nothing about whether some
    // OTHER tool call happened and legitimately surfaced a real URL (e.g. a
    // web-search result). Scoping to `toolCalls === 0` keeps this from ever
    // firing on that case.
    const fakedMedia   = okMediaToolCalls === 0 &&
      (isFabricatedMedia(final) || (toolCalls === 0 && hasAnyMediaTag(final)));
    // NOTE: `fakedProse` stays EXACTLY as it was before this fix — do not fold
    // `claimedDelivery` in here. It is a fully independent OR'd arm below
    // (`fakedDelivery`); a turn can satisfy both this and the delivery arm at
    // once (okWorkToolCalls and okDeliveryToolCalls are independent counters),
    // and that is harmless — only one retry ever fires (single `||` in the
    // gate below), and the `kind` label checks `fakedDelivery` first so it is
    // never misattributed. Folding it in here would also require updating the
    // literal-text assertion pinned to this exact line in
    // fabrication-guard-wiring.test.ts for zero behavioural gain.
    const fakedProse   = okWorkToolCalls === 0 && (isPromissory(final) || claimedDone);
    // Snapshot BEFORE the retry. The acceptance test after it must measure the
    // retry's own contribution as a DELTA: with the media arm able to fire while
    // okWorkToolCalls is already non-zero, an absolute `> 0` test would read
    // pre-existing success as proof the retry worked and accept its output
    // unconditionally — laundering a second fabrication through as a result.
    const okWorkAtGate = okWorkToolCalls;
    const okDeliveryAtGate = okDeliveryToolCalls;
    if (tools.length > 0 && (fakedProse || fakedMedia || fakedDelivery)) {
      logger.warn('openai-agents-backbone: promissory-no-work detected, forcing retry', {
        agent: opts.agentName, provider: opts.providerKey, workToolCalls, okWorkToolCalls, okMediaToolCalls, okDeliveryToolCalls,
        kind: fakedMedia ? 'fabricated-media'
            : fakedDelivery ? 'delivery-claim'
            : claimedDone && !isPromissory(final) ? 'completion-claim'
            : 'promissory',
        preview: final.trim().slice(0, 160),
      });
      try {
        const forcedModel = new OpenAIChatCompletionsModel(opts.client as unknown as any, opts.model);
        const forcedAgent = new Agent({
          name:         opts.agentName || 'agent',
          instructions: opts.systemPrompt,
          model:        forcedModel,
          tools,
          modelSettings: { ...litellmAntiDegenSettings, ...(opts.providerData ? { providerData: opts.providerData } : {}), toolChoice: 'required' },
        });
        let forcedToolCalls = 0;
        // The watchdogs were cleared when the first stream completed. Re-arm them
        // for the retry: `signal: abort.signal` below is ONLY ever fired by these
        // timers, so running the retry without them means a wedged forced request
        // hangs on nothing but the OpenAI SDK's own 600s x2-retry ceiling (~30m) —
        // which would breach the 25m turn ceiling the ladder depends on.
        // armAbsolute() arms the REMAINING budget, so this cannot extend the turn.
        let forcedToolsInFlight = 0;
        // Reset the phase latch: this is a BRAND NEW request that must win the
        // single GPU seat all over again, so it needs the pre-first-event grace,
        // not the tight mid-stream budget left over from the first stream.
        sawAnyEvent = false;
        armIdle();
        armAbsolute();
        const forcedStream = await run(forcedAgent, input, { stream: true, maxTurns, signal: abort.signal });
        for await (const ev of forcedStream) {
          const mapped = mapSdkEvent(ev);
          if (!mapped) { if (forcedToolsInFlight === 0) armIdle(); continue; }
          sawAnyEvent = true;   // retry's queue wait is over
          if (mapped.kind === 'tool_start') {
            forcedToolCalls++; toolCalls++;
            forcedToolsInFlight++;
            clearIdle();                       // tool executing — pause the silence clock
          } else if (mapped.kind === 'tool_done') {
            if (forcedToolsInFlight > 0) forcedToolsInFlight--;
            if (forcedToolsInFlight === 0) {
              sawAnyEvent = false;   // post-tool request re-ingests context — see main loop
              armIdle();
            }
          } else if (forcedToolsInFlight === 0) {
            armIdle();
          }
          await bridgeBackendEvent(mapped, sink);
        }
        await forcedStream.completed;
        clearIdle();
        clearAbsolute();
        // A watchdog that tripped DURING the retry must bail the same way the
        // main path does, rather than falling through and reporting a "success".
        if (gaveUp || idleAborted || absAborted || extAborted || repeatAborted) return bailReportBack();
        // Fold the retry's spend into the turn total (it is a full extra LLM run;
        // omitting it under-reports cost by ~2x on every enforced turn).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        forcedUsageRaw = (forcedStream as any).state?.usage ?? (forcedStream as any).usage;
        // Test SUCCESS, not call count: a retry that dutifully called a tool and
        // got an error envelope back has produced no result to report, and
        // accepting its narration would re-open exactly the fabrication path this
        // guard exists to close.
        //
        // DELTA, not absolute. The media arm can fire with okWorkToolCalls
        // already non-zero (see okWorkAtGate above), so `> 0` would be true on
        // entry and accept the retry's output without it having done anything.
        const retryText = (typeof forcedStream.finalOutput === 'string' && forcedStream.finalOutput) ? forcedStream.finalOutput : '';
        const retryNewOk = okWorkToolCalls - okWorkAtGate;
        // A media-triggered retry that fabricates AGAIN must not be accepted just
        // because it happened to run some unrelated tool successfully. Re-running
        // the structural detector on the retry's own output is a direct check and
        // needs no reasoning about which tool it chose.
        const retryRefabricatesMedia = fakedMedia && isFabricatedMedia(retryText);
        // Same idea for a delivery-triggered retry: `retryNewOk > 0` only proves
        // SOME tool succeeded, not that it was `send_document`/`send_image_to_user`.
        // A retry that calls an unrelated tool successfully but STILL writes
        // "I've sent the file" without a matching delivery-tool success is the
        // exact same fabrication this arm exists to catch, one layer deeper.
        const retryDeliveryNewOk = okDeliveryToolCalls - okDeliveryAtGate;
        const retryRefabricatesDelivery =
          fakedDelivery && retryDeliveryNewOk === 0 && isDeliveryClaim(retryText);
        const retryRefabricates = retryRefabricatesMedia || retryRefabricatesDelivery;
        if (retryNewOk > 0 && !retryRefabricates) {
          final = retryText || final;
          logger.info('openai-agents-backbone: forced retry did real work', {
            agent: opts.agentName, forcedToolCalls, okWorkToolCalls, okMediaToolCalls, okDeliveryToolCalls, retryNewOk,
          });
        } else if (retryRefabricatesDelivery) {
          logger.warn('openai-agents-backbone: forced retry re-claimed delivery without a matching tool call', {
            agent: opts.agentName, provider: opts.providerKey, forcedToolCalls, retryNewOk,
          });
          final = honestFailureText(false);
        } else if (retryRefabricates) {
          logger.warn('openai-agents-backbone: forced retry fabricated media again', {
            agent: opts.agentName, provider: opts.providerKey, forcedToolCalls, retryNewOk,
          });
          final = honestFailureText(true);
        } else if (forcedToolCalls > 0) {
          logger.warn('openai-agents-backbone: forced retry called tools but all failed', {
            agent: opts.agentName, forcedToolCalls, lastFailedTool, lastFailure: lastFailure.slice(0, 200),
          });
          final = `I said I'd take an action, and I did try to call the tool — but it failed, so I have no real result. ` +
            (lastFailedTool ? `The \`${lastFailedTool}\` call errored` + (lastFailure ? `: ${lastFailure.slice(0, 300)}` : '') + '. ' : '') +
            `I'm not going to report success I don't have. Tell me how you'd like to proceed.`;
        } else {
          logger.warn('openai-agents-backbone: forced tool_choice still produced zero tool calls', {
            agent: opts.agentName, provider: opts.providerKey,
            kind: fakedMedia ? 'fabricated-media' : fakedDelivery ? 'delivery-claim' : 'promissory',
          });
          final = honestFailureText(fakedMedia);
        }
      } catch (forceErr) {
        clearIdle();
        clearAbsolute();
        // A watchdog abort surfaces here as a thrown AbortError on some SDK paths —
        // route it to the same report-back the main stream uses instead of the
        // generic "hit an error" text, which would misreport a timeout as a tool bug.
        if (gaveUp || idleAborted || absAborted || extAborted || repeatAborted) return bailReportBack();
        logger.warn('openai-agents-backbone: forced tool_choice retry failed', {
          agent: opts.agentName, provider: opts.providerKey, message: (forceErr as Error).message,
        });
        // THE HONEST-FAILURE FLOOR. Reaching here means the retry never ran, and
        // the most likely cause on a non-hermes lane is that the provider does
        // not implement tool_choice:'required' at all — plenty of llama.cpp and
        // Ollama shims 400 on it. The old text ("hit an error actually calling
        // the tool") asserted a tool error that never happened, which is itself
        // a fabrication — exactly the sin this guard exists to stop.
        //
        // What is still TRUE regardless of why the retry failed: the original
        // reply claimed something the turn did not do. So fall through to the
        // same honest retraction rather than inventing a cause. The guard's
        // value does not depend on the retry succeeding — on a model that
        // honours forced tool_choice ~1 time in 6 (measured on qwen, 2026-09-30)
        // this floor IS the feature, and the retry is the bonus.
        final = honestFailureText(fakedMedia);
      }
    }

    // 200-error-sentinel guard: some providers (e.g. VoidAI when an upstream model
    // is down) return HTTP 200 with finish_reason:"error" and the error envelope AS
    // the content — the SDK surfaces it as a normal reply. Detect it and fail the
    // turn so it isn't recorded as a successful exchange (no spend/memory pollution).
    // The legacy loop caught this via its peek buffer (alfred.ts); deterministic
    // text match here replaces it without reintroducing the peek machinery.
    if (/^\s*\[An error occurred/i.test(final)) {
      logger.warn('openai-agents-backbone: provider returned a 200 error-sentinel', { agent: opts.agentName, preview: final.trim().slice(0, 140) });
      if (opts.providerKey) {
        reportProviderFailure(opts.providerKey, { reason: 'server_error', httpStatus: null, retryable: true, shouldCompress: false, shouldFallback: true, message: final.trim().slice(0, 300) });
      }
      await bridgeBackendEvent({ kind: 'error', message: final.trim().slice(0, 300), retryable: true }, sink);
      return { text: final, ok: false, error: final.trim().slice(0, 300), toolCalls, sentToolCount, sentToolNames };
    }
    if (opts.providerKey) reportProviderSuccess(opts.providerKey);
    // Real token usage from the SDK run state (populated by stream_options.include_usage).
    // FRAGILE: neither path is part of the SDK's public typed surface — an SDK
    // upgrade can silently empty both, in which case `usage` is undefined and
    // alfred falls back to token ESTIMATION (no error). If dashboard usage
    // numbers suddenly look estimated, check here first.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const u: any = (stream as any).state?.usage ?? (stream as any).usage;
    // Prompt-cache hits (WS1): the SDK's Usage.inputTokensDetails is an ARRAY
    // of per-request detail records ({cached_tokens: N} per LLM call in the
    // run) — sum across them. Fall back to object/raw shapes defensively.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const detailsOf = (x: any): Array<Record<string, any>> => Array.isArray(x?.inputTokensDetails)
      ? x.inputTokensDetails
      : (x?.inputTokensDetails ? [x.inputTokensDetails] : (x?.prompt_tokens_details ? [x.prompt_tokens_details] : []));
    // Both runs' detail records — the forced retry is a second billed LLM call.
    const detailEntries: Array<Record<string, any>> = [...detailsOf(u), ...detailsOf(forcedUsageRaw)];
    const cachedRaw = detailEntries.reduce((s, d) => {
      const v = d?.cached_tokens ?? d?.cachedTokens;
      return s + (typeof v === 'number' ? v : 0);
    }, 0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const num = (x: any): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const forcedIn  = num(forcedUsageRaw?.inputTokens);
    const forcedOut = num(forcedUsageRaw?.outputTokens);
    const mainOk = u && typeof u.inputTokens === 'number' && typeof u.outputTokens === 'number';
    const rawUsage = (mainOk || forcedIn > 0 || forcedOut > 0)
      ? {
          inputTokens:  num(u?.inputTokens)  + forcedIn,
          outputTokens: num(u?.outputTokens) + forcedOut,
          ...(cachedRaw > 0 ? { cachedInputTokens: cachedRaw } : {}),
        }
      : undefined;
    // ── Plausibility guard ────────────────────────────────────────────────
    // Observed on the live ledger: one litellm turn logged 62.7M input tokens
    // against a 49k-context model, where every other call on it sat near 19k.
    // The logged output (1,854,908) matches sum(1..1925) to within 0.06% — the
    // signature of a CUMULATIVE per-chunk usage counter being ACCUMULATED.
    // LiteLLM re-sends running totals on every stream chunk; the SDK adds each
    // one, so an n-chunk reply lands at ~n²/2 tokens. Costs nothing on a local
    // model, but it dwarfs real paid spend and poisons every token chart.
    //
    // We do NOT clamp to the ceiling — a clamped number is a fabricated
    // measurement. Dropping usage entirely makes the caller fall back to
    // estimateTokens() on the real text, which is an honest approximation, and
    // leaves the defect loud in the logs instead of smoothed into a plausible
    // shape. Ceiling is deliberately generous (full context re-sent on EVERY
    // step) so it only ever fires on physical impossibility, never on a big
    // legitimate run.
    let usage = rawUsage;
    if (rawUsage) {
      const ctxWindow = classifyContextWindow(opts.model, 200_000).window;
      const steps     = effectiveMaxTurns > 0 ? effectiveMaxTurns : 200;
      const ceiling   = ctxWindow * steps;
      if (rawUsage.inputTokens > ceiling || rawUsage.outputTokens > ceiling) {
        logger.error('openai-agents-backbone: implausible usage from SDK run state — discarding (caller will estimate)', {
          agent: opts.agentName, provider: opts.providerKey, model: opts.model,
          inputTokens: rawUsage.inputTokens, outputTokens: rawUsage.outputTokens,
          ceiling, ctxWindow, steps,
          hint: 'likely cumulative per-chunk usage being accumulated — check the provider stream_options/include_usage shape',
        });
        usage = undefined;
      }
    }
    await bridgeBackendEvent({ kind: 'done' }, sink);
    logger.info('openai-agents-backbone: turn done', { agent: opts.agentName, ok: true, chars: final.length, toolCalls, usage });
    return { text: final, ok: true, toolCalls, usage, sentToolCount, sentToolNames };
  } catch (err) {
    clearIdle();
    clearAbsolute();
    const message = (err as Error).message ?? String(err);
    // Deliberate-abort paths (give-up after repeated tool failures, or the idle
    // watchdog). Report back as a normal completion — never an error turn.
    if (gaveUp || idleAborted || absAborted || extAborted || repeatAborted) return bailReportBack();
    // MaxTurnsExceeded backstop: the model did real (non-failing) work but blew
    // through the turn cap. Also a report-back completion, not an error — the
    // partial progress is real and the user can say "continue".
    if (/max turns \(\d+\) exceeded/i.test(message)) {
      logger.warn('openai-agents-backbone: hit maxTurns backstop', {
        agent: opts.agentName, maxTurns: effectiveMaxTurns, provider: opts.providerKey, toolCalls,
      });
      const note = `\n\n---\n🛑 **Stopping early to report back** — I hit the ` +
        `${effectiveMaxTurns}-step limit for a single turn before finishing.\n\n` +
        `Reply to have me continue from here.`;
      await opts.onChunk(note);
      await bridgeBackendEvent({ kind: 'done' }, sink);
      return { text: acc + note, ok: true, toolCalls, sentToolCount, sentToolNames };
    }
    // Content-moderation refusal (xAI/hermes bare 403 "I can't help with that
    // request." — see provider-error.ts REFUSAL_ON_AUTH_RE). Classification
    // already keeps this off the provider-health cooldown path, but on its
    // own that leaves the turn producing ZERO text — discord-bot then shows
    // a bare "*(no response)*" with no explanation of what happened. Fires
    // only when nothing streamed yet (a refusal happens before any tokens),
    // so there is no partial progress to lose; treat it as a report-back
    // completion, same shape as the maxTurns backstop above, not an error.
    if (acc.length === 0 && toolCalls === 0 && classifyProviderError(err).reason === 'content_blocked') {
      logger.warn('openai-agents-backbone: content-moderation refusal, reporting back instead of empty reply', {
        agent: opts.agentName, model: opts.model, message: message.slice(0, 200),
      });
      const note = `The request was refused by the model's content filter — nothing was generated. ` +
        `Try rephrasing, or ask for something else.`;
      await opts.onChunk(note);
      await bridgeBackendEvent({ kind: 'done' }, sink);
      return { text: note, ok: true, toolCalls, sentToolCount, sentToolNames };
    }
    // Provider tool-count ceiling (see parseToolLimitError). Fires on the very
    // first LLM call before any tokens/tools stream — acc/toolCalls are still
    // 0, so there is nothing to preserve. Silently retry ONCE with a truncated
    // tool list instead of surfacing an error event; toolCap is only ever set
    // on this internal retry, so a second failure of the same kind falls
    // through to the generic handling below rather than looping.
    const limitMax = parseToolLimitError(message);
    if (limitMax !== null && toolCap === undefined && acc.length === 0 && toolCalls === 0) {
      logger.warn('openai-agents-backbone: provider tool-count limit hit, retrying with truncated tool list', {
        agent: opts.agentName, model: opts.model, limitMax, message: message.slice(0, 200),
      });
      return runOnce(opts, limitMax);
    }
    // Fallback for the SAME overflow class when the provider doesn't name the
    // number. Confirmed live (2026-08-18): Venice/Gemma returns the specific
    // "supports at most N tool definitions" message for some requests and a
    // bare `400 "Invalid request parameters"` for others — same root cause
    // (tool array too large for this model), no number to parse. Gated tight
    // to avoid misfiring on a genuinely unrelated 400: only the very first
    // attempt (toolCap undefined), nothing streamed yet, HTTP status literally
    // 400, and we actually sent MORE tools than the fallback cap (so trimming
    // is a meaningful, non-degenerate action — a request that was already
    // under the cap can't be this bug, and a re-run at the same size would
    // just fail again identically).
    const status = (err as { status?: number } | undefined)?.status;
    const fallbackCap = config.openaiAgents.providerToolCapFallback;
    // LEARN the real context window from the overflow itself, BEFORE the
    // tool-cap retry below can early-return past this point. The backend states
    // its true size in the error ("available context size (16384 tokens)"),
    // which is authoritative in a way its DECLARED metadata is not — the two
    // diverge precisely when the declaration is stale, and a too-high
    // declaration is the failure that lands here, because it pushes the
    // compaction trigger past the real wall so compaction never fires.
    //
    // This MUST sit above the retry branch. Measured 2026-09-26: 16 of 22
    // observed overflows for bumblebee/qwen-abliterated arrived via that retry
    // path, and when the trimmed retry SUCCEEDS the error never reaches the
    // terminal handler — so hooking only the terminal path silently misses the
    // most common overflow in production.
    //
    // No classifier gate needed: parseObservedContextWindow only matches the
    // "available context size (N tokens)" phrasing, which is itself the
    // overflow signal. Best-effort, never throws.
    if (opts.providerKey && opts.model) {
      const observed = parseObservedContextWindow(message);
      if (observed) recordObservedContextWindow(opts.providerKey, opts.model, observed);
    }
    if (
      limitMax === null && toolCap === undefined && acc.length === 0 && toolCalls === 0 &&
      status === 400 && sentToolCount > fallbackCap
    ) {
      logger.warn('openai-agents-backbone: generic 400 with oversized tool list — retrying with fallback tool cap', {
        agent: opts.agentName, model: opts.model, sentToolCount, fallbackCap, message: message.slice(0, 200),
      });
      return runOnce(opts, fallbackCap);
    }
    logger.error('openai-agents-backbone: turn failed', { agent: opts.agentName, message, toolCalls });
    // Genuine provider failure (give-up/idle/maxTurns all returned above) —
    // feed the health layer so the next turn demotes this provider.
    // ...unless WE aborted it (runaway hard-stop / stop-stream). That says
    // nothing about the provider and must not cool down a healthy one.
    if (opts.providerKey && !isInconclusiveError(err)) {
      const classified = classifyProviderError(err);
      reportProviderFailure(opts.providerKey, classified, extractRetryAfterMs(err));
      // NOTE: context-window learning is deliberately NOT here — it was hoisted
      // above the tool-cap retry branch so both the retried and the terminal
      // overflow path teach. Do not re-add it here; that would double-write.
    }
    // Emit a terminal error event (bridged to onMeta). Never throw mid-stream.
    await bridgeBackendEvent({ kind: 'error', message, retryable: false }, sink);
    return { text: acc, ok: false, error: message, toolCalls, sentToolCount, sentToolNames };
  }
}

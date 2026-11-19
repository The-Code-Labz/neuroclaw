import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionAssistantMessageParam,
  ChatCompletionToolMessageParam,
} from 'openai/resources';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { getClient } from './openai-client';
import { getOllamaClient } from './ollama-client';
import { getLocalLlmClient } from './local-llm-client';
import { getOpenRouterClient } from './openrouter-client';
import { getHermesProxyClient } from './hermes-proxy-client';
import { getKimiApiClient } from './kimi-api-client';
import { getLiteLlmClient } from './litellm-client';
import { getAbacusClient } from './abacus-client';
import { getOmniRouteClient } from './omniroute-client';
import { getVeniceClient } from './venice-client';
import {
  streamClaudeCliChat,
  ClaudeCliRateLimitError,
  ClaudeCliAuthError,
  claudeCliUsageToSpend,
} from '../providers/claude-cli';
import {
  streamOpencodeCliChat,
  OpencodeCliAuthError,
  OpencodeCliRateLimitError,
} from '../providers/opencode-cli';
import {
  streamAntigravityChat,
  AntigravityAuthError,
  AntigravityRateLimitError,
} from '../providers/antigravity';
import { AgySessions }      from '../providers/antigravity-session';
import type { IngestExchange } from '../memory/memory-pipeline';
import { prewarmAgentAsync } from '../system/heartbeat';
import { getMemoryProvider } from '../memory/providers';
import type { MemoryContext } from '../memory/memory-provider';
import { pickModel } from '../system/model-triage';
import { logSpend } from '../system/model-spend';
import { defaultAnthropicModel } from '../system/model-defaults';
import {
  maybeCompactHistory,
  type HistoryTurn,
} from '../memory/context-compactor';
import { contentCharCost } from '../utils/token-guard';
import { config } from '../config';
import { resolveWorkspace } from '../system/workspace';
import {
  saveMessage, logAnalytics, createSession,
  getAgentByName, getAgentById, getAllAgents,
  getSessionById,
  startRun, endRun, bumpRunTokens,
  type AgentRecord,
} from '../db';
import { createTask } from '../system/task-manager';
import { logger } from '../utils/logger';
import { boundErrorText } from '../utils/bound-error-text';
import { classifyRoute } from '../system/router';
import { resolveEquivalentApiModels, listCatalog } from '../system/model-catalog';
import { probeToolCapability, getCachedToolCapability } from '../system/tool-capability-probe';
import { decideAdmission, probeEnabledFromEnv } from './backbone-admission';
import { logHive } from '../system/hive-mind';
import { getLangfuse, createChatTrace, logToolSpan, estimateTokens } from '../system/langfuse';
import { type BackgroundTask } from '../system/background-tasks';
import { decomposeTask, mergeResults, type TaskStep } from '../system/decomposer';
import { buildOpenAiTools, buildRetrievedOpenAiTools, dispatchOpenAiTool, sanitizeToolSchemasForGrok } from '../tools/adapters/openai';
import { toolRetrievalEnabled } from '../system/tool-retrieval';
import { dispatchComposioTool, isComposioTool } from '../tools/adapters/composio';
import type { ToolContext } from '../tools/context';
import { chatStreamMcp } from './mcp-backed-agent';
import * as SkillForge from '../system/skill-forge';
import { update as updateUserProfile } from '../system/user-profiler';
import { classifyProviderError, isInconclusiveError, reasonToLegacyAction, jitteredBackoff, type LegacyLlmAction } from './provider-error';
import { orderByHealth, reportProviderSuccess, reportProviderFailure, extractRetryAfterMs } from '../infra/provider-health';
import { assertProviderEnabled } from '../system/provider-toggle';
import { runOpenAiAgentsBackbone, type RunBackboneResult } from './openai-agents-backbone';
import { backboneEnabled } from './openai-agents-tools';
import {
  buildPromptTiers,
  materializeHistory,
  getOrCreateOpenAiHistory,
  getOrCreateAnthropicHistory,
  clearHistory,
  buildAnthropicSystemBlocks,
  flattenAnthropicSystemBlocks,
  composeFlatSystemPrompt,
  echoFilterTierContext,
  type ChatImageAttachment,
} from './prompt-builder';
export { clearHistory } from './prompt-builder';

// TODO [ElevenLabs]: Stream audio output alongside text for voice-enabled agents
// TODO [memory]: Retrieve relevant memories before each message; persist key facts after responses

export interface RouteEvent {
  from:       string;
  to:         string;
  confidence: number;
  reason:     string;
  manual:     boolean;
}

export interface SpawnEvent {
  agentName: string;
  agentId:   string;
}

export type MetaEvent =
  | { type: 'route';        event: RouteEvent }
  | { type: 'spawn';        event: SpawnEvent }
  | { type: 'spawn_chunk';  agentName: string; content: string }
  | { type: 'spawn_done';   agentName: string; result: string }
  | { type: 'spawn_started'; agentName: string; taskId: string }
  | { type: 'plan';         steps: Array<{ index: number; task: string; agent: string; parallel: boolean }> }
  | { type: 'step_start';   stepIndex: number; task: string; agentName: string }
  | { type: 'step_chunk';   stepIndex: number; agentName: string; content: string }
  | { type: 'step_done';    stepIndex: number; agentName: string }
  | { type: 'merge_start' }
  | { type: 'spawn_eval';        task: string; shouldSpawn: boolean; benefit: number; reason: string }
  | { type: 'agent_message';     fromName: string; toName: string; preview: string }
  | { type: 'agent_task_assigned'; fromName: string; toName: string; title: string; taskId: string; executing: boolean }
  | { type: 'error';           error: string }
  | { type: 'mcp_call_start'; server: string; tool: string }
  | { type: 'mcp_call_done';  server: string; tool: string; length: number }
  // Tool-driven notifications. agent_notified_user fires when an agent calls
  // notify_user; agent_image fires when an agent emits an inline image via
  // send_image_to_user. Both surface on the dashboard SSE stream and don't
  // count as conversation tokens.
  | { type: 'agent_notified_user'; fromName: string; kind: string; preview: string }
  | { type: 'agent_image'; fromName: string; url: string; alt: string; caption?: string; mime: string }
  | { type: 'agent_file'; fromName: string; url: string; filename: string; mime: string; size: number; caption?: string };

const MAX_TOOL_RESULT_CHARS = 8000;


/**
 * Resolve the concrete model for an agent at chat time. Honors:
 *   - model_tier === 'pinned' (or unset) → agent.model
 *   - model_tier === 'auto'              → triage on the user's message
 *   - model_tier === 'low'|'mid'|'high'  → cheapest available in that tier
 * Returns the agent's pinned model as a final fallback.
 */
function resolveAgentModel(agent: AgentRecord | undefined, taskText: string, providerHint?: string, defaultModel?: string): string {
  const fallback = agent?.model ?? defaultModel ?? config.voidai.model;
  if (!agent) return fallback;
  const tier = agent.model_tier ?? 'pinned';
  if (tier === 'pinned') return fallback;
  const provider = providerHint ?? agent.provider ?? 'voidai';
  const result = pickModel({
    text:        taskText,
    provider,
    agentTier:   tier,
    pinnedModel: fallback,
  });
  return result.model ?? fallback;
}

interface ProviderClientResolution {
  client:       ReturnType<typeof getClient>;
  key:          string;
  label:        string;
  defaultModel: string;
}

// Maps an agent's provider to its OpenAI-compatible client. anthropic / codex /
// mcp are handled by dedicated branches in chatStream() and never reach here;
// everything else (voidai, openrouter, etc.) uses the VoidAI client by default.
function resolveProviderClient(provider: string | null | undefined): ProviderClientResolution {
  switch (provider) {
    case 'openrouter':
      return { client: getOpenRouterClient(), key: 'openrouter', label: 'OpenRouter', defaultModel: config.openrouter.model };
    case 'ollama':
      return { client: getOllamaClient(),     key: 'ollama',     label: 'Ollama',     defaultModel: config.ollama.model };
    // Local llama.cpp on the dedicated GPU box. Distinct from 'ollama' because
    // they are different runtimes with different failure shapes (llama-server
    // ignores the model field and needs a 180s prefill budget / retryMax=1).
    // The old rationale — "OLLAMA_BASE_URL points at Ollama Cloud and carries
    // the sub-agent coding tier" — expired 2026-09-25: that host is dead and
    // the sub-agent tier is kimi/minimax/hermes. See config.localLlm docblock.
    case 'localllm':
      return { client: getLocalLlmClient(),   key: 'localllm',   label: 'Local (llama.cpp)', defaultModel: config.localLlm.model };
    case 'hermes':
      return { client: getHermesProxyClient(), key: 'hermes', label: 'Hermes/Grok', defaultModel: config.hermes.model };
    case 'kimi-api':
      return { client: getKimiApiClient(),    key: 'kimi-api',   label: 'Kimi Code',   defaultModel: config.kimiApi.model };
    case 'litellm':
      return { client: getLiteLlmClient(),    key: 'litellm',    label: 'LiteLLM',     defaultModel: config.litellm.model };
    case 'abacus':
      return { client: getAbacusClient(),     key: 'abacus',     label: 'Abacus AI',   defaultModel: config.abacus.model };
    case 'omniroute':
      return { client: getOmniRouteClient(),  key: 'omniroute',  label: 'OmniRoute',   defaultModel: config.omniroute.model };
    // Venice — OpenAI-compatible, privacy-first (no-retention) with an uncensored
    // catalog. Without this case a provider='venice' agent silently fell through to
    // `default:` and ran on the VoidAI client with a Venice model id, which VoidAI
    // does not serve. heartbeat.ts and canvas/engine.ts already treat 'venice' as a
    // first-class provider, so this case restores consistency rather than adding it.
    case 'venice':
      return { client: getVeniceClient(),     key: 'venice',     label: 'Venice',      defaultModel: config.venice.model };
    default:
      return { client: getClient(),           key: 'voidai',     label: 'VoidAI',     defaultModel: config.voidai.model };
  }
}

// CLI providers have no plain-completion transport (agy even delivers output via a
// tool), so they can't host chat mode directly. Map their model to the equivalent
// API model (VoidAI preferred, OpenRouter fallback) and run a normal plain turn.
const CLI_CHATMODE_FALLBACK_PROVIDERS = new Set(['codex', 'antigravity', 'claude-interactive']);

type ChatModeCandidate = { client: ReturnType<typeof getClient>; model: string; provider: string };

function resolveChatModeFallback(rawModel: string): ChatModeCandidate[] {
  const out: ChatModeCandidate[] = resolveEquivalentApiModels(rawModel).map(eq =>
    eq.provider === 'openrouter'
      ? { client: getOpenRouterClient(), model: eq.model, provider: 'openrouter' }
      : { client: getClient(),           model: eq.model, provider: 'voidai' },
  );
  if (out.length === 0) {
    // No equivalent found — chat mode still works on the VoidAI default model.
    logger.warn('chat mode: no API equivalent for CLI model; using VoidAI default', { rawModel, fallback: config.voidai.model });
    out.push({ client: getClient(), model: config.voidai.model, provider: 'voidai' });
  }
  return out;
}

// Resolve the candidate client+model list a plain chat-mode turn should try, in
// order. OpenAI-compatible providers use their own client (single candidate); CLI
// providers map to the equivalent API model(s) — VoidAI then OpenRouter — so a
// flaky primary (e.g. VoidAI's gemini) is retried on the backup.
function resolveChatModeClient(agentRecord: AgentRecord | undefined): ChatModeCandidate[] {
  const provider = agentRecord?.provider;
  if (provider && CLI_CHATMODE_FALLBACK_PROVIDERS.has(provider)) {
    return resolveChatModeFallback(agentRecord?.model ?? '');
  }
  const r = resolveProviderClient(provider);
  return [{ client: r.client, model: agentRecord?.model || r.defaultModel, provider: r.key }];
}

// Some providers (notably VoidAI's gemini) return their failure as the completion
// TEXT (HTTP 200) instead of throwing — e.g. "[An error occurred. Reference: …]".
// Treat that, and an empty completion, as a failed attempt so it isn't persisted
// or ingested and the next candidate can be tried.
function isErrorReply(text: string): boolean {
  const t = text.trim();
  if (t === '') return true;
  return /^\[An error occurred\.\s*Reference:/i.test(t);
}

// Longest the error-as-content marker can be ("[An error occurred. Reference:"
// is 30 chars); once a buffer that starts with '[' exceeds this without matching
// the marker, it's provably NOT the error prefix and can be released live.
const ERROR_GUARD_LEN = 48;

// Decide, from the bytes streamed so far, whether the reply can still turn out to
// be VoidAI's error-as-content. Lets the happy path go live with ~zero buffering
// (anything not starting with '[' is cleared immediately) while withholding only
// a '['-leading prefix until the marker is confirmed or ruled out.
function guardDecision(buf: string): 'clean' | 'error' | 'pending' {
  const ts = buf.trimStart();
  if (ts === '') return 'pending';                 // only whitespace so far
  if (ts[0] !== '[') return 'clean';               // marker must start with '['
  if (isErrorReply(buf)) return 'error';           // full marker matched → fail fast
  if (buf.trim().length >= ERROR_GUARD_LEN) return 'clean';  // long enough, not the marker
  return 'pending';                                // '['-leading but inconclusive — keep buffering
}

/** Fire-and-forget turn extraction, routed through the agent's provider. */
function providerSyncTurn(input: IngestExchange): void {
  try {
    const rec = input.agent_id ? getAgentById(input.agent_id) : undefined;
    const provider = getMemoryProvider(rec?.memory_provider);
    const ctx: MemoryContext = {
      sessionId: input.session_id ?? '',
      agentId:   input.agent_id ?? undefined,
      agentName: input.agent_name ?? undefined,
      userMessage: input.user_text ?? '',
    };
    void provider.syncTurn(ctx, {
      source:        input.source,
      userText:      input.user_text,
      assistantText: input.assistant_text,
    }).catch(() => { /* best-effort */ });
  } catch { /* best-effort */ }
}

// ── Shared helpers ────────────────────────────────────────────────────────────

/**
 * Extract the final text from an Anthropic or OpenAI message content value.
 * Handles both plain string (OpenAI/CLI) and ContentBlockParam[] (Anthropic SDK).
 * Returns null if no text is found.
 */
function extractTextContent(content: unknown): string | null {
  if (typeof content === 'string') return content || null;
  if (Array.isArray(content)) {
    const text = (content as Array<{ type: string; text?: string }>)
      .filter(b => b.type === 'text')
      .map(b => b.text ?? '')
      .join('');
    return text || null;
  }
  return null;
}

// ── Error classification ──────────────────────────────────────────────────────


/** Extracts structured diagnostics from an OpenAI/VoidAI SDK error. */
function classifyApiError(err: unknown): {
  action: LegacyLlmAction;
  httpStatus: number | null;
  requestId:  string | null;
  message:    string;
} {
  const c = classifyProviderError(err);
  // OpenAI SDK exposes a request id on its error headers; keep extracting it.
  let requestId: string | null = null;
  if (err instanceof OpenAI.APIError) {
    requestId = (err.headers?.['x-request-id'] as string | undefined) ?? null;
  }
  return { action: reasonToLegacyAction(c.reason), httpStatus: c.httpStatus, requestId, message: c.message };
}

// ── Core streaming function ───────────────────────────────────────────────────

/**
 * Streams a conversation turn. Handles tool calls (spawn_agent) transparently.
 *
 * @param onMeta  Optional callback for structured events (route, spawn) to relay via SSE.
 */
async function chatStreamOpenAI(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  attachments?: ChatImageAttachment[],
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId };
  // Only core tools + meta-tools (search_tools/call_tool) are sent upfront.
  // Non-core tools are reachable via search_tools + call_tool.
  // Tool payload. With TOOL_RETRIEVAL_ENABLED the schema set is narrowed to the
  // tools relevant to THIS request (~39 -> ~5, ~9.4k -> ~1.2k tokens); meta-tools
  // still ship, so a retrieval miss costs one extra turn, not a failed task.
  // Flag off / any failure => identical to buildOpenAiTools(), i.e. full core set.
  const tools = (agentRecord && agentRecord.status === 'active')
    ? (toolRetrievalEnabled()
        ? await buildRetrievedOpenAiTools(toolCtx, userMessage)
        : buildOpenAiTools(toolCtx))
    : [];

  // ── P0.2: three-tier prompt build ───────────────────────────────────────────
  // Stable prefix (cacheable) + per-turn context + raw user volatile. The
  // canonical in-memory history and the messages table keep the raw user text;
  // synthetic context only rides the request-time copy.
  const tiers = await buildPromptTiers(agentRecord, {
    sessionId,
    agentId,
    systemPrompt,
    userMessage,
    mode:        'agent',
    provider:    agentRecord?.provider,
    attachments,
    extraSystemContext,
    tools,
  });

  const history = getOrCreateOpenAiHistory(sessionId, tiers.stable, agentId);
  const _agentRecordForCompaction = agentRecord;
  await compactOpenAi(history, userMessage, agentId, _agentRecordForCompaction?.name, sessionId, _agentRecordForCompaction?.model);
  // Native multi-modal: when attachments are present, build a content array
  // with text + image_url blocks instead of a plain string. Saved-message
  // log still uses the text body (vision URLs aren't useful in transcripts).
  // Drop any trailing orphaned user messages left by a prior failed turn.
  // A failed API call saves to DB and pushes to in-memory history but never
  // appends an assistant reply, so repeated retries stack up consecutive user
  // messages that every provider rejects as invalid.
  while (history.length > 1 && history[history.length - 1].role === 'user') {
    history.pop();
  }
  // Drop any orphaned assistant+tool_calls messages that are missing one or
  // more of their tool-result responses. These arise when a turn is interrupted
  // after line 672 (history.push(assistantMsg)) but before the tool-execution
  // loop (lines 675-699) completes all history.push(toolMsg) calls. Every
  // OpenAI-compatible provider rejects history in this state with HTTP 400:
  // "assistant message with 'tool_calls' must be followed by tool messages
  // responding to each 'tool_call_id'". We remove the orphaned assistant
  // message and any partial results so the next turn starts from a clean state.
  sanitizeOrphanedToolCallPairs(history);
  if (attachments && attachments.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const content: any[] = [];
    if (userMessage) content.push({ type: 'text', text: userMessage });
    for (const a of attachments) content.push({ type: 'image_url', image_url: { url: a.url } });
    history.push({ role: 'user', content });
  } else {
    history.push({ role: 'user', content: userMessage });
  }
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const requestHistory = materializeHistory(history, tiers, { sessionId, agentId });


  // ── OpenAI Agents SDK backbone (Phase 3b) ──────────────────────────────────
  // When this provider is flagged, run the turn on @openai/agents instead of
  // the legacy loop below. Non-flagged providers fall through unchanged.
  // Records a per-model gate rejection so the retired-loop handler below can
  // report the ACTUAL reason. Without this the handler can only see "not routed"
  // and always blames OPENAI_AGENTS_PROVIDERS — which is wrong (and actively
  // harmful) whenever the provider IS enabled and the per-model gate is what
  // refused. That false remediation was being ingested by the memory extractor
  // and fed back to agents as fact.
  let perModelGateRejection: { model: string; detail?: string; cause?: string } | null = null;
  {
    const backboneResolver = resolveProviderClient(agentRecord?.provider);
    if (agentRecord && agentRecord.status === 'active' && backboneEnabled(backboneResolver.key)) {
      const backboneModel = resolveAgentModel(
        agentRecord, userMessage, backboneResolver.key, backboneResolver.defaultModel,
      );
      // Per-model gate for `litellm` -- now generalised to capability admission.
      // Tool-call support is a property of the MODEL, not of the endpoint: some
      // emit native OpenAI tool_calls (backbone-ready), others are tool-BLIND
      // (ignore the array and FABRICATE results) or DRIFT (tool-call-shaped TEXT
      // with a 200 and an empty tool_calls array).
      //
      // A refused model still HARD-FAILS the turn -- it does NOT fall back to any
      // text-tool harness, that was deleted in Phase 4.3. Hard-fail remains the
      // SAFE outcome: routing a blind model would silently fabricate tool results.
      //
      // Two gates with OPPOSITE postures, and the asymmetry is the safety
      // property -- see backbone-admission.ts for the full argument:
      //   litellm (closed)        allowlist-governed; a probe may only OPEN it
      //   ollama/localllm (open)  ungated before this; a probe may only CLOSE it
      //                           on a MEASURED negative
      // Ambiguity (`unknown`, cold cache, probe timeout) resolves to the
      // pre-existing behaviour in BOTH directions, so this cannot regress a
      // working install either way.
      const allowlisted = config.openaiAgents.litellmNativeModels.some((m) => backboneModel.includes(m));
      const probeEnabled = probeEnabledFromEnv();
      let admission = decideAdmission({
        providerKey: backboneResolver.key,
        model:       backboneModel,
        allowlisted,
        probeVerdict: getCachedToolCapability(backboneResolver.key, backboneModel)?.capability ?? null,
        probeEnabled,
      });

      if (admission.needsProbe) {
        // This BLOCKS the turn. Measured live 2026-09-24, small local models took
        // 23-29s warm (ceiling 90s), so the first turn on a new model pays that
        // once per TTL. Log the START, not just the verdict: a silent 30s stall is
        // the hardest kind of slowness to attribute after the fact.
        logger.info('openai-agents-backbone: probing tool capability (first turn for this model)', {
          agent: agentRecord.name, provider: backboneResolver.key, model: backboneModel,
        });
        // One cheap call per (provider, model) per TTL, not per turn. Probing
        // with the agent's REAL system prompt on purpose: small local models are
        // exactly the population whose tool reliability is most sensitive to
        // scaffolding, so probing bare would measure conditions we never ship.
        const probed = await probeToolCapability(
          backboneResolver.client as never,
          backboneResolver.key,
          backboneModel,
          { systemPrompt: tiers.stable },
        );
        admission = decideAdmission({
          providerKey: backboneResolver.key,
          model:       backboneModel,
          allowlisted,
          probeVerdict: probed.capability,
          probeEnabled,
        });
      }

      // An allowlist entry short-circuits the probe (operator intent wins), but
      // a cached verdict that CONTRADICTS it must still be visible -- a stale
      // allowlist entry for a blind model is exactly how fabricated tool
      // results get shipped as config rather than as a bug.
      if (admission.reason === 'allowlisted') {
        const cached = getCachedToolCapability(backboneResolver.key, backboneModel);
        if (cached && cached.capability !== 'native') {
          logger.warn('openai-agents-backbone: allowlisted model contradicts its measured verdict', {
            agent: agentRecord.name, model: backboneModel,
            measured: cached.capability, detail: cached.detail,
            hint: 'this model was measured NOT tool-capable but is allowlisted; it may fabricate tool results',
          });
        }
      }

      const gateOk = admission.admit;
      if (!gateOk) {
        // Preserve the ORIGINAL two-cause distinction rather than collapsing every
        // refusal into one label. `per_model_allowlist` still means exactly what it
        // meant before (the allowlist is what refused); probe refusals get their own
        // cause, because the fix differs: one is "add the model / repoint the agent",
        // the other is "this model cannot do tool calls at all".
        const cause = admission.reason === 'not_allowlisted_noprobe'
          ? 'per_model_allowlist'
          : 'capability_probe';
        perModelGateRejection = { model: backboneModel, detail: admission.detail, cause };
        logger.warn('openai-agents-backbone: model refused by capability admission — no route available', {
          agent: agentRecord.name,
          model: backboneModel,
          provider: backboneResolver.key,
          reason: admission.reason,
          allowlist: config.openaiAgents.litellmNativeModels,
          probeEnabled,
        });
      }
      if (gateOk) {
      const result = await runOpenAiAgentsBackbone({
        client:        backboneResolver.client,
        model:         backboneModel,
        providerKey:   backboneResolver.key,
        systemPrompt:  tiers.stable,
        history:       requestHistory,   // P0.2: turn-context rides the request copy only
        ctx:           toolCtx,
        agentName:     agentRecord.name,
        onChunk,
        onMeta,
        signal,
      });
      if (result.ok) {
        // Input-token estimate from the request copy BEFORE appending the reply
        // (fallback when the provider doesn't report real usage).
        const estInput = requestHistory.reduce((s, m) => s + estimateTokens(typeof m.content === 'string' ? m.content : ''), 0);
        history.push({ role: 'assistant', content: result.text });
        saveMessage(sessionId, 'assistant', result.text, agentId);
        logAnalytics('message_sent', { role: 'assistant', length: result.text.length, agentId }, sessionId);
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: result.text });
        // Phase 4: per-turn finalization — spend / run-tokens / memory ingest /
        // skill-forge / user-profile. Previously deferred; now that ALL OpenAI-compat
        // providers run on the backbone, this must run here or tracking silently stops.
        finalizeBackboneTurn({
          providerKey:   backboneResolver.key,
          model:         backboneModel,
          agentId,
          agentName:     agentRecord.name,
          sessionId,
          activeRunId,
          userMessage,
          assistantText: result.text,
          toolCalls:     result.toolCalls,
          inputTokens:   result.usage?.inputTokens  ?? estInput,
          outputTokens:  result.usage?.outputTokens ?? estimateTokens(result.text),
          cachedInputTokens: result.usage?.cachedInputTokens,
          suppressUserMessage,
        });
      } else {
        // A failed turn must never erase what the user asked for.
        //
        // This branch used to delete the persisted user row and return silently,
        // which left the session with NO record that the request was ever made:
        // no user row, no assistant row, and not even a failed run status — the
        // `if (ownsRun)` gate on the error write is dead code on the dominant
        // path (the dashboard route always passes runId, so ownsRun === false),
        // and the route's unconditional endRun(status:'done', final_output) lands
        // immediately after this returns. The turn read as a delivered success.
        //
        // MEASURED on production (2026-10-05, Maria Naruse / session 57c9eb3d):
        // two consecutive requests vanished this way. The agent then read a
        // transcript in which they had never been made and answered the previous
        // question instead — diagnosed from the outside as a memory fault, when
        // the transcript had simply been edited out from under it.
        //
        // Record the failure AS the assistant turn instead. That holds every
        // invariant the delete was protecting, and two it broke:
        //   * the user's request survives, in the DB and in live history;
        //   * history stays strictly alternating, so no provider sees consecutive
        //     user messages — strictly stronger than the delete, which leaned on
        //     the trailing-user pop above and therefore could not help once a
        //     second agent's reply landed after the orphaned row in a shared
        //     session (getSessionMessages is not agent-scoped), nor survive the
        //     unscoped delete claiming a concurrent turn's user row;
        //   * the NEXT turn can see that this one failed, rather than inferring
        //     from a gap that the request was never made.
        //
        // Mirrors the chat-mode sibling path below, which likewise keeps the
        // persisted user row and surfaces a visible notice rather than deleting.
        // BOUNDED. result.error is provider-shaped and occasionally enormous:
        // a degenerate tool-call argument produced a 24KB LiteLLM parse error
        // on 2026-10-19, which chunkForDiscord() then fanned out across ~13
        // messages for ONE failure. The untruncated error is already in the log
        // (openai-agents-backbone.ts logs it before this branch runs), so this
        // costs no forensics. See utils/bound-error-text.ts.
        const failReason = boundErrorText(result.error ?? 'backbone error');
        const notice = `⚠️ That turn failed before I could answer — ${failReason}`;
        history.push({ role: 'assistant', content: notice });
        saveMessage(sessionId, 'assistant', notice, agentId);
        await onChunk(notice);
        // Unconditional, unlike the gated write this replaces: the run row is the
        // only durable failure signal, and gating it on ownsRun silently skipped
        // every route-driven turn — i.e. all of them. endRun() refuses to let a
        // later blind endRun(status:'done') relabel this as success.
        endRun(activeRunId, { status: 'error', error_text: failReason });
      }
      // NOTE: Langfuse tracing is still not wired for the backbone path. The legacy
      // loop (which created the Langfuse trace) was retired in Phase 4.3, so trace
      // coverage for backbone turns is a separate follow-up; the finalization hooks
      // above are restored.
      return;
      } // end if (litellmGateOk)
    }
  }

  // ── Legacy chatStreamOpenAI loop retired (Phase 4.3) ─────────────────────
  // Every OpenAI-compatible provider now runs on the OpenAI Agents SDK backbone
  // via the guard above (which returns on success). Reaching this point means the
  // provider/model was NOT routed to the backbone — either its resolver key is not
  // in OPENAI_AGENTS_PROVIDERS, or it is a non-native `litellm` model that fell
  // through the per-model gate.
  //
  // This IS a live path, not a theoretical safety net. A previous version of this
  // comment claimed "no live agent is in that state" — that was false and it is what
  // stopped anyone from treating a real outage as real: `litellm` agents pinned to a
  // tool-BLIND local model (measured: bumblebee/gemma-3-4b, bumblebee/qwen-abliterated)
  // are correctly refused by the per-model gate and land here on every turn. The gate
  // is right to refuse them; there is simply no fallback left, because the text-tool
  // harness those models need was deleted in Phase 4.3.
  // Surface a clear, actionable error instead of the old hand-rolled loop
  // (sentinel-peek / 6-format text-tool parser / per-provider param-stripping /
  // VoidAI→CLI fallbacks — all deleted in Phase 4.3).
  const resolver = resolveProviderClient(agentRecord?.provider);

  // Two DISTINCT causes reach this point. Reporting the wrong one is not a cosmetic
  // bug: the remediation text is surfaced to the user AND ingested by the memory
  // extractor, so a wrong fix becomes a stored "fact" that outvotes the right one.
  const gateReason = perModelGateRejection
    ? (perModelGateRejection.cause ?? 'per_model_allowlist')
    : 'provider_not_enabled';
  const offendingModel = perModelGateRejection?.model ?? agentRecord?.model ?? '(unknown)';

  // When capability admission refused, PREFER its own detail. It knows which of
  // several causes applied (unlisted-and-unprobeable, measured drift, measured
  // blind, probe unreachable) and each has a different fix. The old text
  // asserted a single cause -- "not on OPENAI_AGENTS_LITELLM_NATIVE_MODELS" --
  // which is now wrong for a probed refusal and for every non-litellm lane, and
  // this string is ingested by the memory extractor, so a wrong fix becomes a
  // stored "fact" that outvotes the right one.
  const remediation = perModelGateRejection
    ? (perModelGateRejection.detail
        || `model '${offendingModel}' is not on OPENAI_AGENTS_LITELLM_NATIVE_MODELS `
         + `(current: ${config.openaiAgents.litellmNativeModels.join(', ') || '(empty)'}).`)
      + ` '${resolver.key}' IS already enabled — do NOT add it to OPENAI_AGENTS_PROVIDERS, that is not the gate that refused.`
      + ` Only admit a model that emits NATIVE OpenAI tool_calls; a tool-blind model will silently fabricate tool results,`
      + ` which is worse than refusing the turn. Safer fix: point this agent at a measured-native model.`
    : `provider '${resolver.key}' is not in OPENAI_AGENTS_PROVIDERS `
      + `(current: ${config.openaiAgents.providers.join(', ') || '(empty)'}).`;

  logger.error('chatStreamOpenAI: provider not routed to the agent backbone (legacy loop retired)', {
    agentId,
    agentName: agentRecord?.name,
    provider:  resolver.key,
    status:    agentRecord?.status,
    reason:    gateReason,
    model:     offendingModel,
  });
  logHive(
    'llm_error',
    `${resolver.label} turn could not run (${gateReason}): ${remediation}`,
    agentId,
    { provider: resolver.key, model: offendingModel, reason: gateReason },
    activeRunId,
  );
  if (ownsRun) endRun(activeRunId, { status: 'error', error_text: `${resolver.label} not routed to the agent backbone (${gateReason})` });
  await onChunk(`*(This agent has no working route: ${remediation})*`);
  return;
}

// Per-turn finalization for the OpenAI Agents backbone path. Mirrors the legacy
// chatStreamOpenAI loop's end-of-turn hooks (spend / run-tokens / memory ingest /
// skill-forge / user-profile) so they keep running now that every OpenAI-compat
// provider routes through the backbone. Best-effort: background hooks are
// fire-and-forget and never block or throw into the chat path.
function finalizeBackboneTurn(opts: {
  providerKey: string;
  model: string;
  agentId?: string;
  agentName?: string;
  sessionId: string;
  activeRunId: string;
  userMessage: string;
  assistantText: string;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  suppressUserMessage?: boolean;
}): void {
  // Tool-call drift detection used to live here. It moved to
  // runOpenAiAgentsBackbone (openai-agents-backbone.ts) because THIS helper only
  // runs on a successful turn — both call sites gate it behind `result.ok` — so
  // drift that also tripped a provider-error path streamed to the user and was
  // never logged. The backbone wrapper is the one choke point every return path
  // crosses regardless of ok. Do not re-add it here: it would double-log.

  logSpend({
    provider:      opts.providerKey,
    model_id:      opts.model,
    input_tokens:  opts.inputTokens,
    output_tokens: opts.outputTokens,
    cached_input_tokens: opts.cachedInputTokens,
    agent_id:      opts.agentId ?? null,
    session_id:    opts.sessionId,
  });
  bumpRunTokens(opts.activeRunId, opts.inputTokens, opts.outputTokens);
  if (!opts.suppressUserMessage) {
    providerSyncTurn({
      source:         'chat',
      agent_id:       opts.agentId,
      agent_name:     opts.agentName,
      session_id:     opts.sessionId,
      user_text:      opts.userMessage,
      assistant_text: opts.assistantText,
    });
  }
  if (opts.assistantText) {
    SkillForge.evaluate({
      sessionId:     opts.sessionId,
      agentId:       opts.agentId,
      userText:      opts.userMessage,
      assistantText: opts.assistantText,
      toolCallCount: opts.toolCalls,
    }).catch(() => {});
    updateUserProfile({
      sessionId:     opts.sessionId,
      agentId:       opts.agentId,
      userText:      opts.userMessage,
      assistantText: opts.assistantText,
    }).catch(() => {});
  }
}

// Anthropic-endpoint gateway targets driven by the Claude SDK loop:
//  - claude-gateway → LiteLLM /v1/messages (any model via translation)
//  - kimi / minimax → each provider's OWN native Anthropic endpoint
// All share the same query() loop + tool registry; only the env (base URL + key)
// differs. A provider returns null here when its URL/key aren't configured.
const GATEWAY_PROVIDERS = ['claude-gateway', 'kimi', 'minimax'] as const;
function isGatewayProvider(p?: string | null): boolean {
  return !!p && (GATEWAY_PROVIDERS as readonly string[]).includes(p);
}
function gatewayTargetFor(p?: string | null): { baseURL: string; apiKey: string; model: string } | null {
  if (p === 'claude-gateway') {
    const g = config.claude.gateway;
    return g.baseURL ? g : null;
  }
  if (p === 'kimi' || p === 'minimax') {
    const g = config.claude.gateways[p];
    return (g.baseURL && g.apiKey) ? g : null;
  }
  return null;
}

// ── Anthropic streaming ───────────────────────────────────────────────────────

async function chatStreamAnthropic(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  // The direct Anthropic SDK chat backend is retired. The Claude Agent SDK
  // (claude-cli) is the sole Anthropic backbone; subscription OAuth tokens are
  // throttled on the raw API anyway. Always delegate.
  return chatStreamClaudeCli(
    userMessage, sessionId, onChunk, systemPrompt, agentId,
    onMeta, extraSystemContext, runId, suppressUserMessage, signal,
  );
}

// ── Claude CLI streaming (subscription auth) ─────────────────────────────────

// ── Auto-compaction adapters ────────────────────────────────────────────────

function openAiHistoryToTurns(history: ChatCompletionMessageParam[]): HistoryTurn[] {
  return history.map(m => {
    const role = (m.role === 'system' || m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
      ? m.role : 'system';
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      text = m.content.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).filter(Boolean).join('\n');
    }
    // OpenAI puts requested calls on `tool_calls`, NOT in `content`, so the
    // content cost alone misses them entirely on an assistant turn.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const calls = (m as any).tool_calls;
    const chars = contentCharCost(m.content) + (calls ? contentCharCost(calls) : 0);
    return { role, text, chars };
  });
}

function anthropicHistoryToTurns(history: Anthropic.Messages.MessageParam[]): HistoryTurn[] {
  return history.map(m => {
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      // Text blocks render verbatim; tool blocks render as a one-line
      // descriptor. The summarizer benefits from knowing WHICH tools ran, but
      // raw argument/result JSON drowns the prose it exists to condense. The
      // true weight of those blocks rides on `chars` instead.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      text = (m.content as any[]).map(b => {
        if (b?.type === 'text')        return b.text ?? '';
        if (b?.type === 'tool_use')    return `[tool: ${b.name ?? 'unknown'}]`;
        if (b?.type === 'tool_result') return `[tool result: ${contentCharCost(b.content)} chars]`;
        return '';
      }).filter(Boolean).join('\n');
    }
    return { role: m.role as 'user' | 'assistant', text, chars: contentCharCost(m.content) };
  });
}

/**
 * Grok/xAI rejects JSON Schema enum values that contain '/'.
 * Deep-clone the tool list and strip the `enum` constraint from any property
 * whose enum array includes at least one string value with '/'.
 * The model can still choose sensible values; it just isn't validated at the wire.
 */
/**
 * Scan history for any assistant+tool_calls message whose tool-result responses
 * are incomplete (one or more tool_call_ids have no matching `tool` message).
 * Removes the offending assistant message AND any partial tool results that follow
 * it so the conversation is clean for the next API call.
 *
 * This guards against interrupted turns: the tool loop pushes the assistant
 * message first (line 672) and then pushes each tool result inside the for loop
 * (line 699). If the process is interrupted or an unhandled exception escapes
 * between those two points, history is left in an invalid state that every
 * OpenAI-compatible provider rejects with HTTP 400.
 */
function sanitizeOrphanedToolCallPairs(history: ChatCompletionMessageParam[]): void {
  let i = 0;
  while (i < history.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const msg = history[i] as any;
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = new Set<string>(msg.tool_calls.map((tc: any) => tc.id as string));
      const respondedIds = new Set<string>();
      let j = i + 1;
      while (j < history.length && (history[j] as any).role === 'tool') {
        respondedIds.add((history[j] as any).tool_call_id as string);
        j++;
      }
      const missingIds = [...expectedIds].filter(id => !respondedIds.has(id));
      if (missingIds.length > 0) {
        // Remove the orphaned assistant message and any partial tool results.
        history.splice(i, j - i);
        logger.warn('sanitizeOrphanedToolCallPairs: removed incomplete tool_calls pair', {
          missingIds,
          removedCount: j - i,
        });
        // Don't advance i — recheck position i after splice (new message slid in).
        continue;
      }
    }
    i++;
  }
}

/**
 * Extend the splice end forward so we never cut inside a tool-call pair.
 * OpenAI requires every assistant message with tool_calls to be IMMEDIATELY
 * followed by the matching tool-role messages (one per tool_call_id). If the
 * compactor splices part of that pair away, the next chat completion errors.
 *
 * Rule: the message AFTER the splice (history[to + 1]) must NOT be a `tool`
 * role response. If it is, walk `to` forward until it isn't — i.e. consume
 * the entire tool-call response block into the splice.
 */
function extendSpliceEndPastToolPair(history: ChatCompletionMessageParam[], from: number, to: number): number {
  let safeTo = to;
  while (safeTo + 1 < history.length && history[safeTo + 1]?.role === 'tool') safeTo++;
  // Also: if the last message in the splice is an assistant with tool_calls,
  // bring its tool-results in too (they may already be inside the splice, but
  // the previous loop covers the case where they straddle the boundary).
  return safeTo;
}

async function compactOpenAi(
  history: ChatCompletionMessageParam[],
  newUserText: string,
  agentId?: string,
  agentName?: string | null,
  sessionId?: string | null,
  model?: string | null,
): Promise<void> {
  const turns = openAiHistoryToTurns(history);
  const plan  = await maybeCompactHistory({ history: turns, newUserText, agentId, agentName: agentName ?? null, sessionId: sessionId ?? null, model: model ?? undefined });
  if (!plan) return;
  const safeTo = extendSpliceEndPastToolPair(history, plan.from, plan.to);
  history.splice(plan.from, safeTo - plan.from + 1, { role: 'system', content: plan.replacement.text });
  logger.info('compactor: OpenAI history compacted', {
    reclaimed: plan.tokensReclaimed,
    extendedBy: safeTo - plan.to,
    vault: plan.summaryWritten.vault_path,
  });
}

/**
 * Anthropic equivalent: every assistant message with `tool_use` content must
 * be paired with a user message containing matching `tool_result` blocks.
 * If the splice cuts between them, the next API call errors with
 * "tool_use ids must have corresponding tool_result blocks".
 */
function extendAnthropicSpliceEnd(history: Anthropic.Messages.MessageParam[], from: number, to: number): number {
  let safeTo = to;
  // Walk forward as long as the next message is a `user` role with tool_result blocks.
  while (safeTo + 1 < history.length) {
    const next = history[safeTo + 1];
    if (next?.role !== 'user') break;
    const blocks = Array.isArray(next.content) ? next.content : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hasToolResult = blocks.some((b: any) => b?.type === 'tool_result');
    if (!hasToolResult) break;
    safeTo++;
  }
  return safeTo;
}

async function compactAnthropic(
  history: Anthropic.Messages.MessageParam[],
  newUserText: string,
  agentId?: string,
  agentName?: string | null,
  sessionId?: string | null,
  model?: string | null,
): Promise<void> {
  const turns = anthropicHistoryToTurns(history);
  const plan  = await maybeCompactHistory({ history: turns, newUserText, agentId, agentName: agentName ?? null, sessionId: sessionId ?? null, model: model ?? undefined });
  if (!plan) return;
  const safeTo = extendAnthropicSpliceEnd(history, plan.from, plan.to);
  // Anthropic messages must alternate user/assistant. Splice in as a user message
  // labeled clearly so the model treats it as prior-turn context.
  const replacement: Anthropic.Messages.MessageParam = {
    role: 'user',
    content: plan.replacement.text,
  };
  history.splice(plan.from, safeTo - plan.from + 1, replacement);
  logger.info('compactor: Anthropic history compacted', {
    reclaimed: plan.tokensReclaimed,
    extendedBy: safeTo - plan.to,
    vault: plan.summaryWritten.vault_path,
  });
}

function flattenAnthropicHistoryAsText(history: Anthropic.Messages.MessageParam[]): string {
  if (history.length === 0) return '';
  const lines: string[] = [];
  for (const msg of history) {
    const role = msg.role === 'user' ? 'User' : 'Assistant';
    if (typeof msg.content === 'string') {
      lines.push(`[${role}] ${msg.content}`);
    } else {
      const text = msg.content
        .map(b => (b.type === 'text' ? b.text : ''))
        .filter(Boolean)
        .join('\n');
      if (text) lines.push(`[${role}] ${text}`);
    }
  }
  return lines.join('\n\n');
}

async function chatStreamClaudeCli(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  _onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId, agentRecord?.model);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  // ── P0.2: three-tier prompt build ───────────────────────────────────────────
  const tiers = await buildPromptTiers(agentRecord, {
    sessionId,
    agentId,
    systemPrompt,
    userMessage,
    mode:        'agent',
    provider:    agentRecord?.provider,
    extraSystemContext,
    includeInbox: !suppressUserMessage, // caller already drained inbox on fallback path
    includeTurnContextFraming: false,    // context is concatenated to system prompt, not prepended to user message
  });
  // Echo guard — HOISTED ABOVE the context join below. This transport
  // concatenates the context tier into the system prompt string, so
  // withTurnContext (and the Family A filter inside materializeHistory) never
  // runs here; without this call the incident transport is unprotected. The
  // join at :buildAnthropicSystemBlocks happens BEFORE priorHistoryText is
  // computed, which is why the filter must sit here and not next to the
  // flatten below.
  const echo = echoFilterTierContext(tiers, history, {
    sessionId, agentId, transport: 'claude-cli',
  });
  // For the Claude SDK CLI transport the blocks are flattened to a string, but
  // we still build them through prompt-cache.ts so a future raw Anthropic /v1/
  // messages path can pass cache_control through unchanged.
  const anthropicSystemBlocks = buildAnthropicSystemBlocks({ ...tiers, context: echo.context });
  const activeSystemPrompt = flattenAnthropicSystemBlocks(anthropicSystemBlocks);

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  // Ordering is owned by composeFlatSystemPrompt (per-turn context goes AFTER
  // the transcript so the transcript stays inside the cacheable prefix).
  const finalSystemPrompt = composeFlatSystemPrompt(tiers.stable, echo.context, priorHistoryText);

  // Gateway agents (claude-gateway / kimi / minimax) drive their model through an
  // Anthropic endpoint; everything else uses subscription-OAuth Claude. The model
  // falls back to the target's default when the agent has no explicit model.
  const gwTarget  = gatewayTargetFor(agentRecord?.provider);
  const isGateway = isGatewayProvider(agentRecord?.provider);
  if (isGateway && !gwTarget) {
    // Provider is a gateway type but its URL/key aren't set — clear, actionable error.
    const envHint = agentRecord?.provider === 'kimi'    ? 'KIMI_ANTHROPIC_BASE_URL + KIMI_ANTHROPIC_KEY'
                  : agentRecord?.provider === 'minimax' ? 'MINIMAX_ANTHROPIC_BASE_URL + MINIMAX_ANTHROPIC_KEY'
                  : 'LITELLM_BASE_URL';
    logger.error('gateway provider not configured', { provider: agentRecord?.provider, agentId });
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: `gateway not configured: ${agentRecord?.provider}` });
    await onChunk(`*(The \`${agentRecord?.provider}\` Anthropic endpoint isn't configured — set ${envHint} in .env.)*`);
    return;
  }
  const model = gwTarget
    ? (resolveAgentModel(agentRecord, userMessage, agentRecord!.provider!) || gwTarget.model)
    : (resolveAgentModel(agentRecord, userMessage, 'anthropic') || defaultAnthropicModel());
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);
  const generation = trace?.generation({
    name: 'claude-cli-completion',
    model,
    input: { systemPrompt: finalSystemPrompt, prompt: userMessage },
    startTime: new Date(),
  });

  const maxRetries = config.claude.retryMax;
  const baseMs     = config.claude.retryBaseMs;
  let attempt = 0;
  let textAccum = '';
  let realInputTokens:  number | null = null;
  let realOutputTokens: number | null = null;
  let realCachedTokens: number | null = null;

  // Tool-call tally for this lane. The claude plane DOES emit one
  // `mcp_call_start` per call — native-tool-events.ts deliberately does NOT
  // inherit native-trace.ts's `mcp__neuroclaw__*` skip, so coverage is every
  // tool including the SDK's own Bash/Read/Edit — and NativeToolEventTracker
  // .open() dedups on `tool_use_id`, so the event count equals the call count.
  // Nobody counted them, so the forge's tool floor read 0 on the lane that does
  // ~all the work and declined 100% of turns as `below_tool_floor` (measured
  // 2026-11-11: 10/10 declines, `observed:0`, including a 40+-tool turn).
  //
  // Counted off the SAME event the live Discord/SSE feed consumes rather than a
  // second traversal of the stream — two independent counters for one quantity
  // is how the hive_mind copy of the span data became untrustworthy.
  let nativeToolCalls = 0;
  const countMeta = (e: MetaEvent): void | Promise<void> => {
    // Non-throwing by contract, mirroring claude-cli.ts emitMeta: this runs
    // inside the SDK message loop, so a throw here would kill the turn's whole
    // output stream. Telemetry must never cost a turn.
    try { if (e?.type === 'mcp_call_start') nativeToolCalls++; } catch { /* count only */ }
    return _onMeta?.(e);
  };

  if (agentRecord?.provider === 'claude-interactive') {
    // Interactive tmux REPL path (normal-pool billing). This is a FULL claude
    // TUI driven by hooks — NOT --print. The REPL persists and resumes via
    // --session-id, so claude owns the conversation natively. We therefore pass
    // the persona-only system prompt (activeSystemPrompt) and do NOT bake in
    // priorHistoryText: re-injecting the whole transcript into
    // --append-system-prompt every (re)spawn made the prompt enormous on long
    // threads, so claude took >45s to load it and the session "did not reach
    // ready state". History continuity comes from claude's own --session-id
    // resume, not from us re-sending it. No SDK retry loop — a stuck turn fails
    // via the provider's own turn timeout.
    if (!config.claudeInteractive.enabled) {
      await onChunk('*(The `claude-interactive` provider is disabled — set CLAUDE_INTERACTIVE_ENABLED=true.)*');
    } else {
      // NOTE (Item C signal coverage): the `signal` param is intentionally NOT
      // wired here. The interactive tmux-PTY REPL has no AbortSignal support —
      // an external stop/runaway interrupt does NOT reach this path. Tracked as
      // Item I (tmux-SIGINT interrupt); claude-interactive agents are an EXPLICIT
      // exclusion from Wave-3 interrupt coverage. Do not assume they're covered.
      const { streamClaudeInteractiveChat } = await import('../providers/claude-interactive');
      for await (const chunk of streamClaudeInteractiveChat({
        prompt:       userMessage,
        systemPrompt: activeSystemPrompt,
        sessionId,
        model,
        agentId:      agentId ?? '',
        execEnabled:  !!agentRecord?.exec_enabled,
        onProgress:   (label) => countMeta({ type: 'mcp_call_start', tool: label } as MetaEvent),
      })) {
        await onChunk(chunk);
        textAccum += chunk;
      }
    }
  } else {
  while (true) {
    try {
      textAccum = '';
      // Reset with textAccum, not just once: a retried attempt replays its tool
      // calls, and a tally that survived the retry would report the sum of all
      // attempts for a turn whose text is only the last one's.
      nativeToolCalls = 0;
      for await (const chunk of streamClaudeCliChat({
        prompt:       userMessage,
        systemPrompt: finalSystemPrompt,
        sessionId,
        model,
        agentId,
        runId:        activeRunId,
        onMeta:       countMeta,
        signal,       // external stop/runaway interrupt (Item C — gateway/anthropic plane)
        gateway:      gwTarget ? { baseURL: gwTarget.baseURL, apiKey: gwTarget.apiKey } : undefined,
        execEnabled:  !!agentRecord?.exec_enabled,
        // BUG FIX: opts.cwd was never threaded through, so the SDK's own native
        // Bash/Read/Write/Edit/Grep/Glob tools (mounted whenever execEnabled is
        // true) fell back to `process.cwd()` — the app repo root — even though
        // prompt-builder.ts advertises $WORKSPACE_DIR as this agent's scoped
        // workspace via this same resolveWorkspace() call. That mismatch is what
        // produced "File does not exist ... current working directory is
        // /home/neuroclaw-v1" for files the agent correctly believed lived under
        // its own nclaw-workspaces/<session>/<agent>/ dir.
        cwd:          config.workspace.enabled ? resolveWorkspace(sessionId ?? null, agentId ?? null) : undefined,
        maxTurns:     null,   // unlimited — null/undefined both mean no cap
        onUsage:      (u) => {
          if (typeof u.input_tokens  === 'number') {
            const spend = claudeCliUsageToSpend(u);
            realInputTokens  = spend.input_tokens;
            realCachedTokens = spend.cached_input_tokens;
          }
          if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
        },
      })) {
        await onChunk(chunk);
        textAccum += chunk;
      }
      break;
    } catch (err) {
      if (err instanceof ClaudeCliRateLimitError && attempt < maxRetries) {
        const delay = baseMs * Math.pow(2, attempt);
        attempt++;
        logger.warn('Claude CLI 429 — backing off', { attempt, delayMs: delay });
        try {
          logHive('claude_cli_throttled', 'Claude CLI 429, retrying with backoff', agentId, {
            attempt,
            delayMs: delay,
          }, activeRunId);
        } catch {
          // hive logging is best-effort
        }
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      // Transient mid-stream drop on Anthropic's backend (server_error/overloaded/unknown)
      // surfaces as a plain `Error(\`Claude CLI error: ${msg.error}\`)` from
      // detectError() in claude-cli.ts — not a distinct error class. `unknown` is a
      // real, first-class SDKAssistantMessageError value (catch-all bucket the SDK
      // uses when Anthropic's backend returns something it can't classify), not a
      // logging gap on our side. Confirmed via live incidents (Oracle claude-opus-5,
      // Kimi gateway kimi-for-coding, Aiba claude-sonnet-5 subscription 2026-09-20):
      // dies deep into otherwise-successful sessions (hundreds of messages, several
      // completed tool calls) rather than on the first request — the signature of a
      // transient upstream hiccup, not a bad request. Retry with the same backoff as
      // 429s instead of killing the whole turn.
      if (err instanceof Error && attempt < maxRetries && /Claude CLI error: (server_error|overloaded|unknown)/i.test(err.message)) {
        const delay = baseMs * Math.pow(2, attempt);
        attempt++;
        logger.warn('Claude CLI transient error — backing off', { attempt, delayMs: delay, error: err.message });
        try {
          logHive('claude_cli_server_error', 'Claude CLI transient error, retrying with backoff', agentId, {
            attempt,
            delayMs: delay,
          }, activeRunId);
        } catch {
          // hive logging is best-effort
        }
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
      if (err instanceof ClaudeCliAuthError) {
        logger.error('Claude CLI auth failed — run `claude` to refresh credentials');
      }
      // Gateway model not available on the target's Anthropic endpoint (LiteLLM
      // /v1/messages model-group, or a native kimi/minimax endpoint) → model_not_found
      // / 404. Surface an actionable message instead of the cryptic raw error.
      if (isGateway && /model_not_found|not[_ ]?found|404/i.test((err as Error).message)) {
        const gp = agentRecord?.provider;
        logger.error('gateway: model not available on the Anthropic endpoint', { provider: gp, model, agentId });
        if (ownsRun) endRun(activeRunId, { status: 'error', error_text: `gateway model_not_found: ${model}` });
        const hint = gp === 'claude-gateway'
          ? `Pick a \`/v1/messages\`-registered model (e.g. \`openrouter/google/gemini-2.5-flash\`, \`openrouter/deepseek/deepseek-v4-pro\`), or add it to the gateway's messages route config.`
          : `Check the model name configured for the \`${gp}\` endpoint.`;
        await onChunk(`*(The model \`${model}\` isn't available on the \`${gp}\` Anthropic endpoint. ${hint})*`);
        return;
      }
      if (ownsRun) {
        endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
      }
      throw err;
    }
  }
  }

  // Detect Claude CLI error surfaced as reply text instead of a thrown error.
  // The Agent SDK sometimes streams "[An error occurred. Reference: <uuid>]" as
  // a plain text assistant message rather than raising; catch it here so we
  // don't persist the error string as a valid reply.
  if (/^\s*\[An error occurred\.\s*Reference:/i.test(textAccum)) {
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: textAccum.trim() });
    logger.error('chatStreamClaudeCli: provider returned error text as reply', { sessionId, agentId, text: textAccum.trim().slice(0, 200) });
    throw new Error(textAccum.trim().slice(0, 400));
  }

  // Detect silent empty-output completion — the SDK finished without text or a
  // thrown error (e.g. Anthropic returned a result message with no content).
  // Surface as an error so the caller can surface it to the user rather than
  // silently delivering a blank reply.
  if (textAccum === '') {
    const emptyErr = 'Claude CLI fallback returned empty response';
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: emptyErr });
    logger.error('chatStreamClaudeCli: empty response from SDK', { sessionId, agentId, model });
    throw new Error(emptyErr);
  }

  // Guard the user-message history push: when called from the VoidAI fallback path,
  // suppressUserMessage=true means getOrCreateAnthropicHistory() already restored
  // user_N from the DB. Pushing it again would create a duplicate [user, user]
  // sequence that the Anthropic API rejects as HTTP 400.
  if (!suppressUserMessage) history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  trace?.update({ output: textAccum });
  // Gateway-routed turns (kimi / minimax / claude-gateway) hit a NON-Anthropic
  // upstream through this same loop — attribute spend to the real provider, not
  // 'anthropic'. Subscription Claude / claude-cli / VoidAI-fallback keep
  // 'anthropic' (that IS their real upstream).
  const spendProvider = (isGateway && agentRecord?.provider) ? agentRecord.provider : 'anthropic';
  logSpend({
    provider:      spendProvider,
    model_id:      model,
    input_tokens:  realInputTokens  ?? estimateTokens(finalSystemPrompt + userMessage),
    output_tokens: realOutputTokens ?? estimateTokens(textAccum),
    // realCachedTokens is only populated on the genuine claude-cli lane (realInputTokens
    // already folds cache_read + cache_creation into the total above — see
    // claudeCliUsageToSpend). Gateway-routed turns never set it, so this is 0 there.
    cached_input_tokens: realCachedTokens ?? 0,
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(finalSystemPrompt + userMessage), realOutputTokens ?? estimateTokens(textAccum));
  // Always ingest regardless of suppressUserMessage — the flag only prevents a
  // duplicate DB write for the user message; the memory pipeline should always
  // see the completed exchange (the user message is already in the DB from the
  // chatStreamOpenAI path that invoked the fallback).
  providerSyncTurn({
    source:         'chat',
    agent_id:       agentId,
    agent_name:     agentRecord?.name,
    session_id:     sessionId,
    user_text:      userMessage,
    assistant_text: textAccum,
  });
  if (ownsRun) {
    endRun(activeRunId, { status: 'done', final_output: textAccum });
  }
  // Skill telemetry and user profiling — not gated on ownsRun because the
  // data is always useful regardless of who started the run.
  if (textAccum) {
    // Was hardcoded 0 with a note that this lane "does not track tool calls".
    // That was true of the forge's view, not of the lane: native-tool-events.ts
    // has emitted one mcp_call_start per call here since 2026-10-03 and the
    // count was simply never collected. So the floor read 0 forever and this
    // lane — ~all of production — could not author at any complexity.
    //
    // This IS the deliberate re-enable the old note asked for, taken now rather
    // than earlier for a specific reason: before the reuse ladder existed the
    // forge could only create or decline, so restoring authoring would have
    // resumed growing the corpus. With the ladder in place a near-duplicate
    // patches instead, and the per-session/per-hour caps bound the write rate.
    // Re-check the create:patch ratio in hive_mind before widening anything.
    SkillForge.evaluate({
      sessionId,
      agentId,
      userText:      userMessage,
      assistantText: textAccum,
      toolCallCount: nativeToolCalls,
    }).catch(() => {});
    updateUserProfile({
      sessionId,
      agentId,
      userText:      userMessage,
      assistantText: textAccum,
    }).catch(() => {});
  }
}

// ── Codex CLI streaming (ChatGPT subscription auth via local `codex` binary) ─

async function chatStreamCodexCli(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  _onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const { streamCodexCliChat, CodexCliAuthError, CodexCliRateLimitError, CODEX_CHATGPT_MODELS } = await import('../providers/codex-cli');
  // Backend selection: 'app-server' (opt-in via CODEX_BACKEND) drives a persistent
  // JSON-RPC server with in-process NeuroClaw tools; otherwise the legacy `codex
  // exec` generator. Both share this wrapper's prompt/trace/spend/history logic and
  // the same {prompt, systemPrompt, model, agentId, sessionId, onUsage} contract.
  const useCodexAppServer = config.codex.backend === 'app-server';
  const streamCodexChat = useCodexAppServer
    ? (await import('../providers/codex-app-server')).streamCodexAppServerChat
    : streamCodexCliChat;
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId, agentRecord?.model);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  // ── P0.2: three-tier prompt build ───────────────────────────────────────────
  const tiers = await buildPromptTiers(agentRecord, {
    sessionId,
    agentId,
    systemPrompt,
    userMessage,
    mode:     'agent',
    provider: 'codex',
    extraSystemContext,
    includeTurnContextFraming: false,
  });
  // Echo guard — hoisted above the join. `skipHistory` MIRRORS the
  // useCodexAppServer ternary below: on the app-server branch history ships as
  // structured Responses-API items and the text flatten is deliberately
  // omitted, so matching against a history text that never appears in that
  // request would silently drop legitimate memory lines. The call is still made
  // unconditionally — cross-part dedup (inbox vs memory vs extra context) runs
  // independently of the history side.
  const echo = echoFilterTierContext(tiers, history, {
    skipHistory: useCodexAppServer,
    sessionId, agentId, transport: 'codex-cli',
  });
  // App-server path uses persistent threads: history is injected as structured
  // Responses-API items, so the lossy text flatten is omitted to avoid duplicate
  // context. The CLI path remains stateless and still needs the flatten.
  const priorHistoryText = useCodexAppServer ? '' : flattenAnthropicHistoryAsText(history);
  // Ordering is owned by composeFlatSystemPrompt — see the note there on why
  // per-turn context must sit AFTER the transcript.
  const finalSystemPrompt = composeFlatSystemPrompt(tiers.stable, echo.context, priorHistoryText);

  const configuredModel = agentRecord?.model;
  const liveCodexModels = listCatalog({ provider: 'codex' }).map(r => r.model_id);
  // Cold-boot fallback: catalog not yet populated/refreshed — use the static
  // allowlist so the gate still functions before the first catalog sync.
  const codexAllowlist = liveCodexModels.length > 0 ? liveCodexModels : (CODEX_CHATGPT_MODELS as readonly string[]);
  const isValidCodexModel = !!configuredModel && codexAllowlist.includes(configuredModel);
  if (configuredModel && !isValidCodexModel) {
    logger.warn('chatStreamCodexCli: configured model not in Codex ChatGPT allowlist, falling back to gpt-5.5', { configured: configuredModel });
  }
  const model = isValidCodexModel ? configuredModel! : 'gpt-5.5';
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);
  const generation = trace?.generation({
    name: 'codex-cli-completion',
    model,
    input: { systemPrompt: finalSystemPrompt, prompt: userMessage },
    startTime: new Date(),
  });

  let textAccum = '';
  let realInputTokens:  number | null = null;
  let realOutputTokens: number | null = null;
  let realCachedTokens: number | null = null;

  try {
    for await (const chunk of streamCodexChat({
      prompt:       userMessage,
      systemPrompt: finalSystemPrompt,
      model,
      agentId,
      sessionId,
      history:      useCodexAppServer ? history : undefined,
      signal,
      onUsage: (u) => {
        if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
        if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
        if (typeof u.cached_input_tokens === 'number') realCachedTokens = u.cached_input_tokens;
      },
    })) {
      await onChunk(chunk);
      textAccum += chunk;
    }
  } catch (err) {
    generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
    const errName = (err as Error).name;
    if (err instanceof CodexCliAuthError || errName === 'CodexAppServerAuthError') {
      logger.error('Codex auth failed — run `codex login` to refresh credentials');
    } else if (err instanceof CodexCliRateLimitError || errName === 'CodexAppServerRateLimitError') {
      logger.warn('Codex rate-limited');
    } else if (errName === 'CodexAppServerCrashError') {
      logger.error('Codex app-server crashed — will respawn on next turn', { err: (err as Error).message });
    }
    if (ownsRun) {
      endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
    }
    throw err;
  }

  if (textAccum === '') {
    const emptyErr = 'Codex CLI fallback returned empty response';
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: emptyErr });
    logger.error('chatStreamCodexCli: empty response from SDK', { sessionId, agentId, model });
    throw new Error(emptyErr);
  }

  if (!suppressUserMessage) history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  trace?.update({ output: textAccum });
  logSpend({
    provider:      'codex',
    model_id:      model,
    input_tokens:  realInputTokens  ?? estimateTokens(finalSystemPrompt + userMessage),
    output_tokens: realOutputTokens ?? estimateTokens(textAccum),
    cached_input_tokens: realCachedTokens ?? 0,
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(finalSystemPrompt + userMessage), realOutputTokens ?? estimateTokens(textAccum));
  if (!suppressUserMessage) providerSyncTurn({
    source:         'chat',
    agent_id:       agentId,
    agent_name:     agentRecord?.name,
    session_id:     sessionId,
    user_text:      userMessage,
    assistant_text: textAccum,
  });
  if (ownsRun) {
    endRun(activeRunId, { status: 'done', final_output: textAccum });
  }
}

// ── OpenCode CLI streaming (subscription auth via local `opencode` binary) ───

async function chatStreamOpencodeCli(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  _onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId, agentRecord?.model);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  // ── P0.2: three-tier prompt build ───────────────────────────────────────────
  const tiers = await buildPromptTiers(agentRecord, {
    sessionId,
    agentId,
    systemPrompt,
    userMessage,
    mode:     'agent',
    provider: 'opencode',
    extraSystemContext,
    includeTurnContextFraming: false,
  });
  // Echo guard — hoisted above the join (context is concatenated into the
  // system prompt here, so withTurnContext never runs).
  const echo = echoFilterTierContext(tiers, history, {
    sessionId, agentId, transport: 'opencode-cli',
  });
  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  // Ordering is owned by composeFlatSystemPrompt — see the note there on why
  // per-turn context must sit AFTER the transcript.
  const finalSystemPrompt = composeFlatSystemPrompt(tiers.stable, echo.context, priorHistoryText);

  const model = agentRecord?.model || 'opencode-latest';
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);
  const generation = trace?.generation({
    name: 'opencode-cli-completion',
    model,
    input: { systemPrompt: finalSystemPrompt, prompt: userMessage },
    startTime: new Date(),
  });

  let textAccum = '';
  let realInputTokens:  number | null = null;
  let realOutputTokens: number | null = null;

  try {
    for await (const chunk of streamOpencodeCliChat({
      prompt:       userMessage,
      systemPrompt: finalSystemPrompt,
      model,
      agentId,
      sessionId,
      runId:        activeRunId,
      signal,
      onUsage: (u) => {
        if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
        if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
      },
    })) {
      await onChunk(chunk);
      textAccum += chunk;
    }
  } catch (err) {
    generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
    if (err instanceof OpencodeCliAuthError) {
      logger.error('OpenCode CLI auth failed — run `opencode login` to refresh credentials');
    } else if (err instanceof OpencodeCliRateLimitError) {
      logger.warn('OpenCode CLI rate-limited');
    }
    if (ownsRun) {
      endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
    }
    throw err;
  }

  if (!suppressUserMessage) history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  trace?.update({ output: textAccum });
  logSpend({
    provider:      'opencode',
    model_id:      model,
    input_tokens:  realInputTokens  ?? estimateTokens(finalSystemPrompt + userMessage),
    output_tokens: realOutputTokens ?? estimateTokens(textAccum),
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(finalSystemPrompt + userMessage), realOutputTokens ?? estimateTokens(textAccum));
  if (!suppressUserMessage) providerSyncTurn({
    source:         'chat',
    agent_id:       agentId,
    agent_name:     agentRecord?.name,
    session_id:     sessionId,
    user_text:      userMessage,
    assistant_text: textAccum,
  });
  if (ownsRun) {
    endRun(activeRunId, { status: 'done', final_output: textAccum });
  }
}

// ── Antigravity CLI chat path ─────────────────────────────────────────────────

async function chatStreamAntigravityCli(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  _onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId, agentRecord?.model);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  // ── P0.2: three-tier prompt build ───────────────────────────────────────────
  // For agy, the per-turn context tier is sent in the [context] envelope rather
  // than baked into the spawn-time system prompt, so the stable prefix stays
  // byte-identical across turns and the tmux session can persist.
  const tiers = await buildPromptTiers(agentRecord, {
    sessionId,
    agentId,
    systemPrompt,
    userMessage,
    mode:     'agent',
    provider: 'antigravity',
    extraSystemContext,
    includeTurnContextFraming: false,
  });
  const activeSystemPrompt = tiers.stable;
  // Echo guard. This site has no history flatten to hoist: the `--print` branch
  // builds its own priorHistoryText further down, and the tmux branch never
  // flattens history at all — so this is a freestanding call placed above the
  // single `contextBlock` join that BOTH branches consume.
  //
  // SCOPE (spec §3.2 / §6): for the tmux branch this is best-effort only. agy
  // owns native conversation context there (see comment below), so the DB
  // `history` array does not reflect what has accumulated inside the long-lived
  // tmux pane — the real echo risk in that branch is invisible to this filter.
  // Filtering against DB history still catches echoes of NeuroClaw-side turns
  // and costs nothing, so it runs for both branches; the persistent-session
  // echo is a documented, deliberately unaddressed gap needing an
  // AgySessions-side mechanism. antigravity-session.ts is NOT touched here.
  // The `--print` fallback branch is fully covered.
  const echo = echoFilterTierContext(tiers, history, {
    sessionId, agentId, transport: 'antigravity-cli',
  });
  const contextBlock = echo.context.join('\n\n') || undefined;

  const model = agentRecord?.model || config.antigravity.model;
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);

  let textAccum = '';
  // Effective prompt used only for token accounting below — the tmux path sends
  // the system prompt once at spawn, the fallback rebuilds it with history.
  let promptForTokens = activeSystemPrompt;

  if (config.antigravity.tmuxEnabled) {
    // tmux path: agy owns native conversation context — do NOT inject
    // priorHistoryText. AgySessions reuses one detached tmux session per
    // sessionId::agentId; agy calls the `respond` MCP tool as its final action,
    // which resolves waitForRespond(activeRunId) via the respond bus.
    const generation = trace?.generation({
      name:      'antigravity-tmux-completion',
      model,
      input:     { systemPrompt: activeSystemPrompt, prompt: userMessage },
      startTime: new Date(),
    });

    const key = `${sessionId}::${agentId ?? 'default'}`;
    // sendAndAwait owns the full completion state machine: it listens on the
    // respond bus (before triggering agy), spawns/pastes the turn, then resolves
    // by whichever arrives first — agy's respond MCP call (clean), an idle pane
    // (nudge → scrape fallback), or the hard timeout. Thinking models are never
    // cut off: we wait as long as the pane reports "generating".
    try {
      textAccum = await AgySessions.sendAndAwait({
        key,
        agentId:      agentId ?? '',
        sessionId,
        userMessage,
        systemPrompt: activeSystemPrompt,
        runId:        activeRunId,
        model,
        memoryBlock:  contextBlock,
        timeoutMs:    config.antigravity.timeoutMs,
        signal,
      });
    } catch (err) {
      const errMsg = (err as Error).message ?? '';
      // Give-up parity with claude-cli/codex/claude-interactive: a pure hard
      // timeout used to throw (→ Discord "stream closed"). The agy tmux
      // session persists, so report back as a normal completion instead —
      // the user can follow up to collect or continue the turn.
      if (/agy: turn did not complete within/.test(errMsg)) {
        const min = Math.round(config.antigravity.timeoutMs / 60000);
        logger.warn('antigravity: hard timeout — yielding report-back instead of error', { runId: activeRunId, key });
        textAccum = `🛑 **No reply within ${min} min** — the Gemini (agy) session is still alive and may still be working on it. ` +
                    `Send a follow-up message to check on it or continue.`;
      } else {
        generation?.end({ output: '[error]', metadata: { error: errMsg } });
        if (ownsRun) endRun(activeRunId, { status: 'error', error_text: errMsg });
        throw err;
      }
    }

    // Guard: agy's own model backend can fail mid-turn and print
    // "[An error occurred. Reference: <uuid>]" directly into its TUI pane
    // instead of calling the respond MCP tool. The pane-scrape fallback in
    // AgySessions has no awareness of that marker and returns it as if it
    // were a real reply, which then gets persisted to history and re-fed
    // into the next turn — the actual source of the "why do I keep getting
    // this error" self-referential loop. Same check chatStreamClaudeCli
    // already uses; apply it here before it ever reaches onChunk/saveMessage.
    if (isErrorReply(textAccum)) {
      logger.error('antigravity: provider returned error text as reply — not persisting', {
        sessionId, agentId, key, text: textAccum.trim().slice(0, 200),
      });
      if (ownsRun) endRun(activeRunId, { status: 'error', error_text: textAccum.trim().slice(0, 400) });
      textAccum = `⚠️ The Gemini (agy) session hit an internal error mid-reply and didn't produce a real answer. ` +
                  `Send a follow-up to retry — the session is still alive.`;
    }

    await onChunk(textAccum);
    generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  } else {
    // --print fallback: stateless subprocess per turn — inject context + history.
    const priorHistoryText = flattenAnthropicHistoryAsText(history);
    // Ordering is owned by composeFlatSystemPrompt — see the note there on why
    // per-turn context must sit AFTER the transcript.
    const finalSystemPrompt = composeFlatSystemPrompt(
      activeSystemPrompt, echo.context, priorHistoryText,
    );
    promptForTokens = finalSystemPrompt;

    const generation = trace?.generation({
      name:      'antigravity-cli-completion',
      model,
      input:     { systemPrompt: finalSystemPrompt, prompt: userMessage },
      startTime: new Date(),
    });

    try {
      for await (const chunk of streamAntigravityChat({
        prompt:       userMessage,
        systemPrompt: finalSystemPrompt,
        model,
        agentId,
        sessionId,
        signal,
      })) {
        await onChunk(chunk);
        textAccum += chunk;
      }
    } catch (err) {
      generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
      if (err instanceof AntigravityAuthError) {
        logger.error('Antigravity CLI auth failed — run `agy` once to authenticate via Google OAuth');
      } else if (err instanceof AntigravityRateLimitError) {
        logger.warn('Antigravity CLI rate-limited / quota exceeded');
      }
      if (ownsRun) {
        endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
      }
      throw err;
    }

    generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  }

  if (!suppressUserMessage) history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  trace?.update({ output: textAccum });
  logSpend({
    provider:      'antigravity',
    model_id:      model,
    input_tokens:  estimateTokens(promptForTokens + userMessage),
    output_tokens: estimateTokens(textAccum),
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, estimateTokens(promptForTokens + userMessage), estimateTokens(textAccum));
  if (!suppressUserMessage) providerSyncTurn({
    source:         'chat',
    agent_id:       agentId,
    agent_name:     agentRecord?.name,
    session_id:     sessionId,
    user_text:      userMessage,
    assistant_text: textAccum,
  });
  if (ownsRun) {
    endRun(activeRunId, { status: 'done', final_output: textAccum });
  }
}

// ── Public chatStream dispatcher ─────────────────────────────────────────────

/** Image attachment forwarded into the chat path when the resolved vision
 *  mode is 'native'. The route handler runs the 'preprocess' branch upstream
 *  and never threads anything here in that case (it's already inlined as text). */
/**
 * Routes to the correct streaming implementation based on agent provider.
 * `attachments` is only set when the agent is on a vision-capable provider
 * AND vision_mode resolved to 'native' — for all other paths the route
 * handler converted the images into text descriptions before calling us.
 *
 * `extraSystemContext` is appended to the dynamically-rebuilt system prompt
 * on every turn (after team awareness + skills + memory blocks). Use it for
 * per-request context the agent needs but that doesn't belong in its stored
 * prompt: the Discord turn ids the bot path threads in, etc.
 */
// ── Chat mode: fast, self-selecting tools (no skills / roster / decomposition) ─
// Gated per-agent via agents.chat_mode, with a per-session override
// (sessions.chat_mode wins when non-null). Two paths — OpenAI-compatible (via
// the shared agents backbone) and Anthropic-plane (Claude SDK w/ NeuroClaw MCP).
// Both inject memory BY DEFAULT and expose a CURATED core tool set the model
// calls only when a turn needs it — tool-free turns stay a single fast
// completion. Chat mode differs from agent mode purely in what it OMITS:
// decomposition, Alfred routing, sub-agents, team roster, and skills. CLI/
// external providers map to an equivalent API model inside resolveChatModeClient.
//
// Bounded tool loop for the Anthropic plane: keeps a tool-free turn to a single
// round-trip while still allowing a genuine multi-tool turn. Env-overridable.
const CHATMODE_MAX_TOOL_TURNS = Math.max(1, Number(process.env.CHATMODE_MAX_TOOL_TURNS) || 8);

async function chatStreamPlainOpenAI(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  attachments?: ChatImageAttachment[],
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({ origin: 'chat', sessionId, initiatingAgentId: agentId, userMessage });
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  // OpenAI-compatible providers use their own client (single candidate); CLI
  // providers map to equivalent API model(s) — VoidAI then OpenRouter — to retry.
  // Health-aware ordering: providers in cooldown sink to the END of the chain
  // (never removed) so a recent 429/5xx doesn't burn the first attempt again.
  const candidates = orderByHealth(resolveChatModeClient(agentRecord), c => c.provider);

  // ── P0.2: three-tier prompt build (chat mode) ───────────────────────────────
  // Chat mode omits team roster, skills, inbox drain, and secrets; it keeps the
  // lean persona as the stable prefix and routes memory + extra context as
  // turn-context that rides the latest user message.
  const tiers = await buildPromptTiers(agentRecord, {
    sessionId,
    agentId,
    systemPrompt,
    userMessage,
    mode:              'chat',
    provider:          agentRecord?.provider,
    attachments,
    extraSystemContext,
    includeTeam:       false,
    includeSkills:     false,
    includeSecrets:    false,
    includeInbox:      false,
    includeHermesAwareness: false,
  });

  const history = getOrCreateOpenAiHistory(sessionId, tiers.stable, agentId);
  while (history.length > 1 && history[history.length - 1].role === 'user') history.pop();
  sanitizeOrphanedToolCallPairs(history);
  // Native multi-modal: when the route resolved vision_mode='native', images
  // arrive as data-URI attachments — send them as image_url content parts so the
  // (vision-capable) model sees them directly. Mirrors chatStreamOpenAI.
  if (attachments && attachments.length > 0) {
    const content: any[] = [];
    if (userMessage) content.push({ type: 'text', text: userMessage });
    for (const a of attachments) content.push({ type: 'image_url', image_url: { url: a.url } });
    history.push({ role: 'user', content });
  } else {
    history.push({ role: 'user', content: userMessage });
  }
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  // P0.2: volatile context rides the request copy; canonical history and the
  // messages table keep the raw user text.
  const requestHistory = materializeHistory(history, tiers, { sessionId, agentId });
  const sys = tiers.stable;

  // ── Chat mode + tools ──────────────────────────────────────────────────────
  // Same per-turn engine as agent mode (runOpenAiAgentsBackbone), which builds
  // the CURATED core tool set (buildOpenAiTools: core + search_tools/call_tool;
  // everything else reachable via those meta-tools) and runs a self-selecting
  // tool loop with the give-up + idle-watchdog guards. The model calls a tool
  // ONLY when a turn needs one — tool-free turns stay a single fast completion,
  // exactly like ChatGPT/Claude web. Chat mode differs from agent mode purely in
  // what it OMITS upstream: no decomposition, no Alfred routing, no sub-agents,
  // no team roster, no skills. Candidate fallback (VoidAI → OpenRouter for CLI
  // providers) is preserved by looping candidates until one returns ok.
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId };
  let text = '';
  let lastErr = '';
  let winner: ChatModeCandidate | undefined;
  let winResult: RunBackboneResult | undefined;
  for (const cand of candidates) {
    let result: RunBackboneResult;
    try {
      result = await runOpenAiAgentsBackbone({
        client:       cand.client,
        model:        cand.model,
        providerKey:  cand.provider,
        systemPrompt: sys,
        history:      requestHistory,
        ctx:          toolCtx,
        agentName:    agentRecord?.name ?? 'Assistant',
        onChunk,
        onMeta,
        signal,
      });
    } catch (err) {
      lastErr = (err as Error).message;
      logger.warn('chatStreamPlainOpenAI backbone attempt threw', { agentId, provider: cand.provider, model: cand.model, err: lastErr });
      // A client-side abort is inconclusive — don't penalise a healthy provider.
      if (!isInconclusiveError(err)) {
        reportProviderFailure(cand.provider, classifyProviderError(err), extractRetryAfterMs(err));
      }
      continue;
    }
    if (!result.ok) {
      lastErr = result.error ?? 'no response';
      logger.warn('chatStreamPlainOpenAI backbone attempt failed', { agentId, provider: cand.provider, model: cand.model, err: lastErr });
      reportProviderFailure(cand.provider, { reason: 'server_error', httpStatus: null, retryable: true, shouldCompress: false, shouldFallback: true, message: lastErr });
      continue;
    }
    reportProviderSuccess(cand.provider);
    text = result.text;
    winner = cand;
    winResult = result;
    break;
  }

  if (!text || !winner || !winResult) {
    history.pop();   // drop the optimistic user turn so retries start clean
    // BOUNDED, same hazard and same reason as the agent-mode relay above: this
    // is the chat-mode sibling, and leaving it unbounded would make the fix
    // bypassable simply by being in chat mode. Both sites plus db.ts's
    // interrupted-run marker now share one normalization.
    const chatErr = boundErrorText(lastErr || 'no response');
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: chatErr });
    await onChunk(`⚠️ Chat mode error: ${chatErr}`);
    return;
  }

  history.push({ role: 'assistant', content: text });
  saveMessage(sessionId, 'assistant', text, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: text.length, agentId, chat_mode: true }, sessionId);
  if (ownsRun) endRun(activeRunId, { status: 'done', final_output: text });
  // Per-turn finalization: real token usage from the winning candidate, spend,
  // run-tokens, and passive memory ingest (enqueue-only, background extraction).
  const estInput = requestHistory.reduce((s, m) => s + estimateTokens(typeof m.content === 'string' ? m.content : ''), 0);
  finalizeBackboneTurn({
    providerKey:       winner.provider,
    model:             winner.model,
    agentId,
    agentName:         agentRecord?.name,
    sessionId,
    activeRunId,
    userMessage,
    assistantText:     text,
    toolCalls:         winResult.toolCalls,
    inputTokens:       winResult.usage?.inputTokens  ?? estInput,
    outputTokens:      winResult.usage?.outputTokens ?? estimateTokens(text),
    cachedInputTokens: winResult.usage?.cachedInputTokens,
    suppressUserMessage,
  });
}

async function chatStreamPlainAnthropic(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  attachments?: ChatImageAttachment[],
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
): Promise<void> {
  void onMeta;
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({ origin: 'chat', sessionId, initiatingAgentId: agentId, userMessage });
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const provider = agentRecord?.provider;

  // The Claude Agent SDK CLI transport takes a plain-string prompt — it can't
  // carry native image blocks — so any 'native'-mode attachments would be
  // silently dropped here. Describe them via the vision service and inline the
  // descriptions (the universal fallback the route uses for preprocess mode).
  if (attachments && attachments.length > 0) {
    try {
      const { describeImages } = await import('../vision/vision-service');
      const descriptions = await describeImages(attachments, {
        userPrompt: userMessage,
        provider:   agentRecord?.vision_provider ?? undefined,
        agentName:  agentRecord?.name,
        mode:       'preprocess',
      });
      const block = descriptions
        .map((d, i) => `[Image ${i + 1}${attachments[i].name ? ` "${attachments[i].name}"` : ''}: ${d}]`)
        .join('\n');
      userMessage = (userMessage ? `${block}\n\n${userMessage}` : block).trim();
    } catch (err) {
      userMessage = `[image attached but description failed: ${(err as Error).message.slice(0, 120)}]\n\n${userMessage}`.trim();
    }
  }

  // Reuse the SAME transport as agent mode (the Claude Agent SDK CLI) so the
  // working credential is used — subscription OAuth for plain 'anthropic' (NOT
  // the rate-limited raw /v1/messages API), or the gateway key for
  // claude-gateway/kimi/minimax. Chat mode + tools: the NeuroClaw MCP server is
  // MOUNTED (noMcp:false) so the model can self-select memory / search / call_tool
  // / web / bash when a turn needs it — but built-in file-editing tools stay OFF
  // (execEnabled:false) to keep it conversational, not agentic. Memory is still
  // injected by default below (no tool call required to recall it). maxTurns is
  // bounded so a tool-free turn is a single fast completion and only a genuine
  // tool loop spends extra round-trips.
  const gwTarget  = gatewayTargetFor(provider);
  const isGateway = isGatewayProvider(provider);
  if (isGateway && !gwTarget) {
    logger.error('gateway provider not configured (chat mode)', { provider, agentId });
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: `gateway not configured: ${provider}` });
    await onChunk(`*(The \`${provider}\` Anthropic endpoint isn't configured.)*`);
    return;
  }
  const model = gwTarget ? (agentRecord?.model || gwTarget.model) : (agentRecord?.model || defaultAnthropicModel());

  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  while (history.length > 0 && history[history.length - 1].role === 'user') history.pop();
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  // Persona + passive memory (+ per-turn context + flattened prior turns). No
  // team roster, skills, or tools — those are the agent machinery chat mode
  // bypasses; memory is passive (injection-only, no memory tools). The CLI takes
  // a single prompt + systemPrompt, so memory and prior history flatten in.
  const tiers = await buildPromptTiers(agentRecord, {
    sessionId,
    agentId,
    systemPrompt,
    userMessage,
    mode:                    'chat',
    provider,
    extraSystemContext,
    includeTeam:             false,
    includeSkills:           false,
    includeSecrets:          false,
    includeInbox:            false,
    includeResearchDiscipline: false,
    includeTurnContextFraming: false,
    includeHermesAwareness:  false,
  });
  // Echo guard — hoisted above the join (context is concatenated into the
  // system prompt here, so withTurnContext never runs).
  const echo = echoFilterTierContext(tiers, history, {
    sessionId, agentId, transport: 'plain-anthropic',
  });
  const priorText = flattenAnthropicHistoryAsText(history);
  // Ordering is owned by composeFlatSystemPrompt — see the note there on why
  // per-turn context must sit AFTER the transcript.
  const sys = composeFlatSystemPrompt(tiers.stable, echo.context, priorText);

  let text = '';
  try {
    for await (const chunk of streamClaudeCliChat({
      prompt:       userMessage,
      systemPrompt: sys,
      sessionId,
      model,
      agentId,
      gateway:      gwTarget ? { baseURL: gwTarget.baseURL, apiKey: gwTarget.apiKey } : undefined,
      execEnabled:  false,   // no built-in Bash/Read/Write/Edit — stays conversational
      noMcp:        false,   // MOUNT NeuroClaw MCP: memory / search / call_tool / web / bash
      maxTurns:     CHATMODE_MAX_TOOL_TURNS,   // bounded tool loop; tool-free turns are 1 call
      onUsage: u => {
        // ClaudeCliUsage fields are optional — guard before logging or we write NULL/0.
        if (u.input_tokens != null && u.output_tokens != null) {
          // claudeCliUsageToSpend reconstructs total prompt tokens (Anthropic's
          // input_tokens is uncached-only) and surfaces the cache-hit subset —
          // see claude-cli.ts. Missing cache fields resolve to 0, never NULL.
          const spend = claudeCliUsageToSpend(u);
          logSpend({
            provider: provider ?? 'anthropic', model_id: model,
            input_tokens: spend.input_tokens, output_tokens: spend.output_tokens,
            cached_input_tokens: spend.cached_input_tokens,
            agent_id: agentId ?? null, session_id: sessionId,
          });
          bumpRunTokens(activeRunId, spend.input_tokens, spend.output_tokens);
        }
      },
    })) {
      text += chunk;
      await onChunk(chunk);
    }
  } catch (err) {
    logger.error('chatStreamPlainAnthropic failed', { agentId, provider, model, err: (err as Error).message });
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
    await onChunk(`⚠️ Chat mode error: ${(err as Error).message}`);
    return;
  }

  history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: text });
  saveMessage(sessionId, 'assistant', text, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: text.length, agentId, chat_mode: true }, sessionId);
  // Passive memory (write): ingest the exchange (enqueue-only, background extraction).
  if (text) providerSyncTurn({ source: 'chat', agent_id: agentId, agent_name: agentRecord?.name, session_id: sessionId, user_text: userMessage, assistant_text: text });
  if (ownsRun) endRun(activeRunId, { status: 'done', final_output: text });
}

export async function chatStream(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  attachments?: ChatImageAttachment[],
  extraSystemContext?: string,
  runId?: string,
  signal?: AbortSignal,
  suppressUserMessage?: boolean,
): Promise<void> {
  const agentRecord = agentId ? getAgentById(agentId) : undefined;

  // MemoryProvider lifecycle — initialize + prefetch (recall happens via
  // buildPromptTiers / extraction via providerSyncTurn). For 'none' agents
  // this is inert; for 'semantic' it warms recall exactly as before.
  {
    const memProvider = getMemoryProvider(agentRecord?.memory_provider);
    const memCtx: MemoryContext = {
      sessionId, agentId: agentId ?? undefined, agentName: agentRecord?.name ?? undefined, userMessage,
    };
    // Fire-and-forget so retrieval overlaps with routing / provider setup.
    void memProvider.initialize(memCtx)
      .then((ok) => { if (ok) return memProvider.prefetch(memCtx); })
      .catch(() => { /* best-effort — recall must never break the turn */ });
  }

  // Reject stale agents on removed providers — don't silently fall through to OpenAI
  // NOTE: 'kimi' was an old removed provider; it's now reused as the native
  // Anthropic-gateway provider (config.claude.gateways.kimi), so it's NOT deprecated.
  const DEPRECATED_PROVIDERS = ['gemini', 'gemini-api', 'kilo'] as const;
  if (agentRecord?.provider && (DEPRECATED_PROVIDERS as readonly string[]).includes(agentRecord.provider)) {
    throw new Error(`Provider '${agentRecord.provider}' has been removed. Re-assign this agent to a supported provider (e.g. 'antigravity').`);
  }
  // Admin kill-switch (Connect → Providers) — blocked here, before any client
  // is resolved or constructed, so a disabled provider never sends a request.
  {
    const rawProvider = agentRecord?.provider;
    const normalized = !rawProvider || rawProvider === 'openai' ? 'voidai' : rawProvider;
    assertProviderEnabled(normalized);
  }
  // Pre-warm fire-and-forget: if this agent's last heartbeat is stale (or
  // they've never had one), kick a tiny ping in parallel with the chat call so
  // the MCP / provider connection is hot for the next turn.
  if (agentRecord) prewarmAgentAsync(agentRecord);

  // ── Chat mode: fast per-turn engine w/ self-selecting tools + default memory ──
  // Skips the heavy agent machinery (decomposition / Alfred routing / sub-agents
  // / team roster / skills) but KEEPS a curated core tool set the model calls
  // only when needed. Per-agent default (agents.chat_mode) with a per-session
  // override that wins when set (sessions.chat_mode). OpenAI-compatible and
  // Anthropic-plane providers get the lean paths; MCP-backed agents fall through.
  {
    const sessionRec = getSessionById(sessionId);
    const effectiveChatMode = sessionRec?.chat_mode != null
      ? sessionRec.chat_mode === 1
      : agentRecord?.chat_mode === 1;
    if (effectiveChatMode) {
      const p = agentRecord?.provider;
      if (p === 'anthropic' || isGatewayProvider(p)) {
        return chatStreamPlainAnthropic(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, suppressUserMessage);
      }
      if (p === 'mcp') {
        // MCP-backed agents have no local model to map — chat mode can't apply.
        logger.warn(`chat_mode not supported on provider '${p}'; running normal agent path`, { agentId });
      } else {
        // OpenAI-compatible providers AND CLI providers (codex/antigravity/
        // claude-interactive — mapped to an equivalent API model inside).
        return chatStreamPlainOpenAI(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, suppressUserMessage, signal);
      }
    }
  }

  // Anthropic (subscription OAuth) and claude-gateway (LiteLLM /v1/messages,
  // any model) both run the Claude Agent SDK loop. chatStreamClaudeCli detects
  // the gateway provider and flips the SDK env accordingly.
  if (agentRecord?.provider === 'anthropic' || isGatewayProvider(agentRecord?.provider) || agentRecord?.provider === 'claude-interactive') {
    // Anthropic + Codex paths default to preprocess (descriptions inlined upstream),
    // so any attachments still here are bonus — Anthropic API can take them but
    // we'd need to extend the path. For now, drop with a warning if present.
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on anthropic path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamAnthropic(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage, signal);
  }
  if (agentRecord?.provider === 'codex') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on codex path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage, signal);
  }
  if (agentRecord?.provider === 'antigravity') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on antigravity path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamAntigravityCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage, signal);
  }
  if (agentRecord?.provider === 'opencode') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on opencode path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamOpencodeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage, signal);
  }
  if (agentRecord?.provider === 'mcp') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on mcp path', { agentId, count: attachments.length });
    }
    // extraSystemContext is intentionally ignored — MCP-backed agents have no
    // local system prompt; their behavior is fully owned by the remote process.
    return chatStreamMcp(userMessage, sessionId, onChunk, agentRecord, onMeta, runId, signal);
  }
  return chatStreamOpenAI(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, suppressUserMessage, signal);
}

// ── Parallel step execution helpers ──────────────────────────────────────────

// Process-local counter for SUB_AGENT_MAX_CONCURRENT.
// In multi-instance deployments (PM2 cluster, multi-container), replace with
// a Redis INCR/DECR on a TTL-keyed counter for distributed enforcement.
let _activeOrchSteps = 0;

// Pure synchronous helper — return type is NOT Promise<...>.
// MUST stay synchronous: a unit test asserting
//   !(failedStepResult(...) instanceof Promise)
// guards against accidental async drift. If this function ever grows to need
// async work (logging, DB writes), move that work outside this function.
function failedStepResult(step: TaskStep, err: unknown): { task: string; agent: string; result: string } {
  return {
    task:   step.task,
    agent:  step.agent,
    result: `[step failed: ${String(err instanceof Error ? err.message : err)}]`,
  };
}

// ── Multi-agent orchestration ─────────────────────────────────────────────────

/**
 * Orchestrates a potentially complex task across multiple agents.
 * - Simple messages → single chatStream call (Alfred handles)
 * - Complex messages → decompose → execute steps → merge results
 */
export async function orchestrateMultiAgent(
  rawMessage: string,
  sessionIdIn: string | undefined,
  onChunk: (chunk: string) => void | Promise<void>,
  alfredId: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  origin: string = 'orchestrate',
  signal?: AbortSignal,
  runIdIn?: string,
  extraSystemContext?: string,
  attachments?: ChatImageAttachment[],
  suppressUserMessage = false,
  onBeforeEndRun?: () => void,
): Promise<string> {
  const alfred = getAgentById(alfredId);
  if (!alfred) throw new Error('Alfred not found');

  const allAgents   = getAllAgents();
  const sessionId   = sessionIdIn ?? createSession(alfredId, rawMessage.slice(0, 60), 'unknown');

  // v2.0: open a run that ties together the decompose decision, every step, the
  // merge, and final output. Inner chatStream calls inherit this id so every
  // hive_mind event from this turn rolls up under one run row.
  // v3.3: if the caller already opened a run (the dashboard route does, so its
  // partial_output writes and our hive events must share one row), inherit it
  // instead of orphaning a second run.
  const runId = runIdIn ?? startRun({
    origin,
    sessionId,
    initiatingAgentId: alfredId,
    userMessage:       rawMessage,
  });

  try {
    // Decompose: decide if this is a single-agent or multi-agent task
    const decomp = await decomposeTask(rawMessage, allAgents);

    logHive(
      'task_decomposed',
      decomp.isComplex
        ? `Multi-agent plan: ${decomp.steps.length} steps — ${decomp.reason}`
        : `Single-agent task — ${decomp.reason}`,
      alfredId,
      { isComplex: decomp.isComplex, steps: decomp.steps },
      runId,
    );

    // Simple path — Alfred handles directly
    if (!decomp.isComplex || decomp.steps.length < 2) {
      let finalText = '';
      await chatStream(
        rawMessage,
        sessionId,
        async (chunk) => {
          finalText += chunk;
          await onChunk(chunk);
        },
        alfred.system_prompt ?? '',
        alfredId,
        onMeta,
        attachments,
        extraSystemContext,
        runId,
        signal,
        suppressUserMessage,
      );
      onBeforeEndRun?.();
      endRun(runId, { status: 'done', is_multi_agent: false, final_output: finalText });
      return sessionId;
    }

    // Lever 3b (spec 2026-07-15 durable-fix): same-agent collapse. If the
    // decomposer produced a ≥2-step "plan" whose steps ALL resolve to ONE agent,
    // it over-split that agent's job — collapse to a SINGLE call to that agent.
    // CRITICAL: route to the RESOLVED agent's persona, NOT the hardcoded-Alfred
    // single-agent branch above — collapsing e.g. 3 Asia steps into Alfred's voice
    // would be a silent misrouting bug. The original rawMessage is passed intact
    // (not the fragmented per-step task strings, which exist to hand context
    // between DIFFERENT agents). mergeResults is skipped — one voice needs no
    // synthesis. Monotonic: only ever reduces fan-out, never invents a target.
    {
      const resolvedStepAgents = decomp.steps.map(s => getAgentByName(s.agent) ?? alfred);
      const distinctAgentIds = [...new Set(resolvedStepAgents.map(a => a.id))];
      if (distinctAgentIds.length === 1) {
        const target = resolvedStepAgents[0];
        logHive(
          'task_decompose_collapsed',
          `Collapsed ${decomp.steps.length} same-agent steps → single ${target.name} call`,
          alfredId,
          { agent: target.name, steps: decomp.steps.length },
          runId,
        );
        let finalText = '';
        await chatStream(
          rawMessage,
          sessionId,
          async (chunk) => { finalText += chunk; await onChunk(chunk); },
          target.system_prompt ?? '',
          target.id,
          onMeta,
          attachments,
          extraSystemContext,
          runId,
          signal,
          suppressUserMessage,
        );
        onBeforeEndRun?.();
        endRun(runId, { status: 'done', is_multi_agent: false, final_output: finalText });
        return sessionId;
      }
    }

    // Multi-agent path
    await onMeta?.({
      type:  'plan',
      steps: decomp.steps.map((s, i) => ({ index: i, task: s.task, agent: s.agent, parallel: s.parallel })),
    });

    // Save the user message once to the parent session
    if (!suppressUserMessage) saveMessage(sessionId, 'user', rawMessage);

    // v2.0: parent task carries goal ancestry across all step tasks. Each step
    // creates a child task linked back to this parent so the decomposed plan
    // is queryable later (and child agents can surface "working toward: …").
    let parentTaskId: string | null = null;
    try {
      const parentTask = await createTask(rawMessage.slice(0, 80), {
        description: rawMessage,
        agentId:     alfredId,
        sessionId,
      });
      parentTaskId = parentTask.id;
    } catch (err) {
      logger.warn('orchestrate: parent task creation failed (non-fatal)', { error: (err as Error).message });
    }

    const stepResults: Array<{ task: string; agent: string; result: string }> = [];
    const BATCH_CAP     = 6;
    const totalSteps    = decomp.steps.length;
    const maxConcurrent = config.subAgent.maxConcurrent;

    // runStep: runs one step and returns its result. Receives a pre-built
    // context string so the caller controls whether prior-group results are
    // included (parallel batches snapshot context before dispatch; sequential
    // groups rebuild after each step for within-group chaining).
    const runStep = async (
      step: TaskStep,
      globalIdx: number,
      ctx: string,
    ): Promise<{ task: string; agent: string; result: string }> => {
      const stepAgent = getAgentByName(step.agent) ?? alfred;
      await onMeta?.({ type: 'step_start', stepIndex: globalIdx, task: step.task, agentName: stepAgent.name });

      const stepSess = createSession(stepAgent.id, `Step ${globalIdx + 1}: ${step.task.slice(0, 50)}`, 'step');
      if (parentTaskId) {
        try {
          await createTask(step.task.slice(0, 80), {
            description:    step.task,
            agentId:        stepAgent.id,
            sessionId:      stepSess,
            parent_task_id: parentTaskId,
          });
        } catch { /* best-effort — don't block the step if task tracking trips */ }
      }

      let stepResult = '';
      try {
        await chatStream(
          ctx, stepSess,
          async (chunk) => {
            stepResult += chunk;
            await onMeta?.({ type: 'step_chunk', stepIndex: globalIdx, agentName: stepAgent.name, content: chunk });
          },
          stepAgent.system_prompt ?? '', stepAgent.id, undefined, undefined, undefined, runId, signal,
        );
      } finally {
        // One-shot step session — free its in-memory history so the
        // sessionHistories / sessionHistoriesAnthropic maps don't grow with every
        // multi-agent step ever executed.
        clearHistory(stepSess);
      }

      await onMeta?.({ type: 'step_done', stepIndex: globalIdx, agentName: stepAgent.name });
      logHive(
        'multi_agent_step',
        `Step ${globalIdx + 1}/${totalSteps}: "${step.task.slice(0, 60)}" by ${stepAgent.name}`,
        stepAgent.id, { stepIndex: globalIdx, chars: stepResult.length }, runId,
      );
      return { task: step.task, agent: stepAgent.name, result: stepResult };
    };

    // Group consecutive steps by parallel flag
    interface StepGroup { parallel: boolean; steps: TaskStep[] }
    const groups: StepGroup[] = [];
    for (const step of decomp.steps) {
      const last = groups[groups.length - 1];
      if (last && last.parallel === (step.parallel ?? false)) { last.steps.push(step); }
      else groups.push({ parallel: step.parallel ?? false, steps: [step] });
    }

    let globalIdx = 0;

    for (const group of groups) {
      const batchSteps = group.steps.slice(0, BATCH_CAP);
      const overflow   = group.steps.slice(BATCH_CAP);

      if (!group.parallel || batchSteps.length === 1) {
        // Sequential group: rebuild context after each step so within-group
        // results are visible to later steps in the same group.
        for (const step of batchSteps) {
          const ctx = stepResults.length > 0
            ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: ${step.task}`
            : step.task;
          const result = await runStep(step, globalIdx++, ctx)
            .catch(err => failedStepResult(step, err));
          stepResults.push(result);
        }
      } else {
        // Parallel group: snapshot priorContext ONCE before dispatch so all
        // steps in this batch see the same context (steps within the batch
        // are independent; they must not observe each other's in-flight writes).
        const priorSnapshot = stepResults.length > 0
          ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: `
          : '';

        if (_activeOrchSteps + batchSteps.length > maxConcurrent) {
          // Global limit hit — serialize instead of dropping
          logHive('subtask_global_limit_hit',
            `Concurrent limit (${maxConcurrent}) hit — serializing batch of ${batchSteps.length}`,
            alfredId, { limit: maxConcurrent, batchSize: batchSteps.length }, runId,
          );
          for (const step of batchSteps) {
            const ctx = priorSnapshot ? priorSnapshot + step.task : step.task;
            const result = await runStep(step, globalIdx++, ctx)
              .catch(err => failedStepResult(step, err));
            stepResults.push(result);
          }
        } else {
          // Assign all indices before dispatch — prevents index mutation races
          const startIdx = globalIdx;
          globalIdx += batchSteps.length;
          _activeOrchSteps += batchSteps.length;
          try {
            const results = await Promise.all(
              batchSteps.map((step, i) => {
                const ctx = priorSnapshot ? priorSnapshot + step.task : step.task;
                return runStep(step, startIdx + i, ctx)
                  .catch(err => failedStepResult(step, err))
                  // Second catch: guards against failedStepResult() itself throwing.
                  // failedStepResult() is pure synchronous so this should never fire;
                  // it exists as a last-resort safety net for Promise.all().
                  .catch(err => ({ task: step.task, agent: step.agent, result: `[failedStepResult threw: ${String(err)}]` }));
              }),
            );
            stepResults.push(...results);
          } finally {
            _activeOrchSteps -= batchSteps.length;
          }
        }
      }

      // Steps beyond BATCH_CAP run sequentially and are annotated in Hive Mind
      if (overflow.length > 0) {
        logHive('subtask_overflow_sequential',
          `Batch cap (${BATCH_CAP}) exceeded — ${overflow.length} step(s) serialized`,
          alfredId, { overflow: overflow.length }, runId,
        );
        for (const step of overflow) {
          const ctx = stepResults.length > 0
            ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: ${step.task}`
            : step.task;
          const result = await runStep(step, globalIdx++, ctx)
            .catch(err => failedStepResult(step, err));
          stepResults.push(result);
        }
      }
    }

    // Merge all step results into a final cohesive response
    await onMeta?.({ type: 'merge_start' });
    logHive('result_merged', `Merging ${stepResults.length} agent results`, alfredId, { steps: stepResults.length }, runId);

    const merged = await mergeResults(rawMessage, stepResults);

    // Stream the merged result as regular chunks
    await onChunk(merged);

    // Persist final response on the parent session
    saveMessage(sessionId, 'assistant', merged, alfredId);
    logAnalytics('message_sent', { role: 'assistant', length: merged.length, agentId: alfredId, multiAgent: true }, sessionId);

    onBeforeEndRun?.();
    endRun(runId, {
      status:         'done',
      is_multi_agent: true,
      step_count:     decomp.steps.length,
      final_output:   merged,
    });

    return sessionId;
  } catch (err) {
    onBeforeEndRun?.();
    endRun(runId, { status: 'error', error_text: (err as Error).message });
    throw err;
  }
}

// ── Agent resolution (async — may call classifier) ────────────────────────────

export async function resolveAgent(
  rawMessage: string,
  fallbackAgentId?: string,
): Promise<{ agent: AgentRecord; message: string; routeEvent?: RouteEvent }> {
  // 1. @mention routing (highest priority)
  const mention = rawMessage.match(/^@(\S+)\s+([\s\S]*)/);
  if (mention) {
    const [, mentionName, rest] = mention;
    const found = getAgentByName(mentionName);
    if (found && found.status === 'active') {
      logHive('manual_delegation', `User delegated to ${found.name} via @mention`, found.id, { preview: rest.trim().slice(0, 80) });
      return {
        agent:      found,
        message:    rest.trim(),
        routeEvent: { from: 'user', to: found.name, confidence: 1.0, reason: '@mention', manual: true },
      };
    }
  }

  // 2. LLM auto-classifier (if enabled)
  if (config.routing.enabled) {
    const candidates = getAllAgents().filter(a => a.status === 'active' && a.name !== 'Alfred');
    const decision   = await classifyRoute(rawMessage, candidates);
    if (decision) {
      logHive(
        'auto_route',
        `Auto-routed to ${decision.agent.name} (${Math.round(decision.confidence * 100)}%) — ${decision.reason}`,
        decision.agent.id,
        { confidence: decision.confidence, reason: decision.reason },
      );
      return {
        agent:      decision.agent,
        message:    rawMessage,
        routeEvent: { from: 'alfred', to: decision.agent.name, confidence: decision.confidence, reason: decision.reason, manual: false },
      };
    }
    logHive('route_fallback', 'Auto-routing: no confident match, falling back to Alfred', undefined, { preview: rawMessage.slice(0, 80) });
  }

  // 3. Explicit agentId from caller
  if (fallbackAgentId) {
    const agent = getAgentById(fallbackAgentId);
    if (agent && agent.status === 'active') return { agent, message: rawMessage };
  }

  // 4. Alfred as final fallback
  const alfred = getAgentByName('Alfred');
  if (!alfred) throw new Error('Alfred not found — DB seed may have failed');
  return { agent: alfred, message: rawMessage };
}

// ── CLI entry point ───────────────────────────────────────────────────────────

export async function chat(
  userMessage: string,
  sessionId: string,
  onChunk?: (chunk: string) => void | Promise<void>,
): Promise<void> {
  const alfred = getAgentByName('Alfred');
  const systemPrompt = alfred?.system_prompt ?? 'You are Alfred, a strategic AI butler.';

  // CLI entry — open a run with origin='cli' so the dashboard run history can
  // tell apart CLI sessions from dashboard / discord traffic.
  const runId = startRun({
    origin:            'cli',
    sessionId,
    initiatingAgentId: alfred?.id ?? null,
    userMessage,
  });

  // When a caller supplies onChunk (the TUI CLI does), stream chunks to it and
  // suppress the raw stdout framing — writing "\nAlfred: " / "\n\n" directly
  // would corrupt a TUI-managed screen.
  if (!onChunk) process.stdout.write('\nAlfred: ');
  let finalText = '';
  try {
    await chatStream(
      userMessage,
      sessionId,
      async (chunk) => {
        finalText += chunk;
        if (onChunk) await onChunk(chunk);
        else process.stdout.write(chunk);
      },
      systemPrompt,
      alfred?.id,
      undefined,
      undefined,
      undefined,
      runId,
    );
    endRun(runId, { status: 'done', final_output: finalText });
  } catch (err) {
    endRun(runId, { status: 'error', error_text: (err as Error).message });
    throw err;
  }
  if (!onChunk) process.stdout.write('\n\n');
}

/**
/**
 * Returns the length of the longest prefix of any known text-format tool-call
 * marker (<tool_call, [TOOL_CALL, [TOOL_CALLS) that `s` ends with, but is NOT a
 * complete marker. Used to hold back the tail of a streaming delta so we don't
 * emit partial markers before we can confirm they're not tool calls.
 */
function longestToolMarkerPrefix(s: string): number {
  const MARKERS = ['<tool_call', '[TOOL_CALL', '[TOOL_CALLS'];
  let max = 0;
  for (const marker of MARKERS) {
    const maxLen = Math.min(marker.length - 1, s.length);
    for (let len = maxLen; len > 0; len--) {
      if (s.endsWith(marker.slice(0, len))) { if (len > max) max = len; break; }
    }
  }
  return max;
}


function randomId(): string {
  return `tc_${Math.random().toString(36).slice(2, 10)}`;
}

function isToolErrorResult(result: string): boolean {
  try {
    const parsed = JSON.parse(result);
    return parsed.ok === false || (typeof parsed.error === 'string' && parsed.error.length > 0);
  } catch {
    const lower = result.trimStart().toLowerCase();
    return lower.startsWith('error:') || lower.startsWith('failed:');
  }
}

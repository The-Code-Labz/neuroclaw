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
import { getVeniceClient } from './venice-client';
import { getOpenRouterClient } from './openrouter-client';
import { getHermesProxyClient } from './hermes-proxy-client';
import { getKimiApiClient } from './kimi-api-client';
import { getLiteLlmClient } from './litellm-client';
import { getAnthropicClient } from './anthropic-client';
import {
  streamClaudeCliChat,
  ClaudeCliRateLimitError,
  ClaudeCliAuthError,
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
import { ingestExchangeAsync } from '../memory/memory-pipeline';
import { prewarmAgentAsync } from '../system/heartbeat';
import { buildMemoryContextBlock, prefetchMemoryContext } from '../memory/memory-tools';
import { buildSecretsBlock } from './secretsBlock';
import { renderSkillsForAgent } from '../skills/telemetry';
import { listSkills } from '../skills/skill-loader';
import { pickModel } from '../system/model-triage';
import { logSpend } from '../system/model-spend';
import {
  maybeCompactHistory,
  type HistoryTurn,
} from '../memory/context-compactor';
import { config } from '../config';
import {
  saveMessage, logAnalytics, createSession,
  getAgentByName, getAgentById, getAllAgents,
  getSessionMessages,
  startRun, endRun, bumpRunTokens,
  type AgentRecord,
} from '../db';
import { createTask } from '../system/task-manager';
import { logger } from '../utils/logger';
import { classifyRoute } from '../system/router';
import { logHive } from '../system/hive-mind';
import { getLangfuse, createChatTrace, logToolSpan, estimateTokens } from '../system/langfuse';
import { type BackgroundTask } from '../system/background-tasks';
import { decomposeTask, mergeResults, type TaskStep } from '../system/decomposer';
import { buildOpenAiTools, dispatchOpenAiTool } from '../tools/adapters/openai';
import { dispatchComposioTool, isComposioTool } from '../tools/adapters/composio';
import type { ToolContext } from '../tools/context';
import { chatStreamMcp } from './mcp-backed-agent';
import { formatAndDrainInbox } from './agent-inbox';
import * as SkillForge from '../system/skill-forge';
import { update as updateUserProfile, getContext as getUserContext } from '../system/user-profiler';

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

// ── Dynamic system prompt builders ───────────────────────────────────────────

const AGENT_COMMS_GUIDANCE =
  '\n\n## Agent Communication Tools — USE THEM, DO NOT DESCRIBE THEM\n\n' +
  'You have two tools for working with other agents. CALL THEM immediately — never tell the user "you can do X" or "here is how to do X". Just do it.\n\n' +
  '`message_agent` — send a message to an agent and receive their response right now.\n' +
  '  → Use when: user asks you to "ask", "check with", "get a response from", "have X say", or "send a message to" an agent.\n\n' +
  '`assign_task_to_agent` — create a task for an agent (set execute_now=true to run it immediately).\n' +
  '  → Use when: user asks you to "assign", "delegate", "give a task to", or "have X do" something.\n\n' +
  'RULE: If the user says "send a hello", "assign that task", "have Coder do X", "ask Researcher about Y" — ' +
  'CALL THE TOOL IMMEDIATELY. Do not narrate. Do not say "here is the instruction". Just execute.\n\n' +
  '## CRITICAL — DO NOT DO THE WORK YOURSELF\n\n' +
  'When you assign or delegate a task to another agent, you MUST NOT also produce the output yourself. ' +
  'Your only job is to call the tool and report back what that agent returned. ' +
  'Do NOT write the essay, code, plan, or answer — the assigned agent will do that. ' +
  'If you catch yourself about to produce content that was meant for another agent, STOP and use the tool instead.';

const SPAWN_GUIDANCE_TEXT =
  '\n\nYou may create temporary sub-agents when:\n' +
  '- the task is complex and requires deep specialization\n' +
  '- parallel work would significantly improve performance\n' +
  'Prefer delegation before spawning. Do NOT spawn agents unnecessarily.\n\n' +
  'IMPORTANT: When you spawn a sub-agent, it runs IN THE BACKGROUND. ' +
  'Do NOT attempt to do the task yourself. Do NOT write the content the sub-agent was asked to create. ' +
  'Simply confirm that the sub-agent has been spawned and is working. ' +
  'The sub-agent\'s results will appear automatically when it finishes.';

// Bump PROMPT_VERSION whenever a prompt constant changes. The caches
// (orchSectionCache, teamSectionCache) key on agent IDs + this version string,
// so incrementing it forces a rebuild on next turn without a restart.
const PROMPT_VERSION = '3';

const RUN_SUBTASK_GUIDANCE =
  '\n\n## run_subtask — USE THIS AGGRESSIVELY\n\n' +
  'Call run_subtask when:\n' +
  '- The user\'s request has 2+ independent components (research + code,\n' +
  '  compare A vs B, fetch X and summarize Y)\n' +
  '- Any single step would take more than ~300 tokens of your own output\n' +
  '- You need to read/analyze multiple sources in parallel\n' +
  '- Context is getting long — offload new work instead of growing it further\n\n' +
  'CALL IT MULTIPLE TIMES IN ONE TURN — parallel calls fire simultaneously.\n\n' +
  'DO NOT do the work yourself. DO NOT summarize what you are delegating.\n' +
  'Just call the tool and tell the user what is in flight.\n\n' +
  'Use agent_name to route to a specialist:\n' +
  '  "Researcher" → web research, knowledge retrieval\n' +
  '  "Coder"      → implementation, debugging, refactoring\n' +
  '  "Analyst"    → data analysis, comparisons, evaluations\n' +
  '  "Writer"     → drafts, summaries, documentation\n' +
  '  "Planner"    → task breakdown, architecture decisions\n\n' +
  'Shell/git tasks: set allow_bash: true when the sub-agent needs to actually run\n' +
  'shell commands (git push, git commit, npm install, curl with credentials).\n' +
  'For code generation and file changes, omit allow_bash — the sub-agent will\n' +
  'return complete file content in fenced code blocks which you can apply via fs_write.\n\n' +
  'Retrieving results — CRITICAL:\n' +
  'On your NEXT TURN after spawning, call get_subtask_result(taskId) FIRST, before\n' +
  'spawning again or composing any reply. Re-spawning for the same task without\n' +
  'checking the previous result is WRONG — always retrieve before you re-delegate.\n' +
  'Only call get_subtask_result after the user prompts again (do not poll in a loop).\n' +
  'If status is "running", tell the user the sub-task is still in progress and wait\n' +
  'for their next message.';

const MAX_TOOL_RESULT_CHARS = 8000;

function maxTokensForModel(model: string): number {
  // Anthropic
  if (model.includes('opus'))   return 32_000;
  if (model.includes('sonnet')) return 64_000;
  if (model.includes('haiku'))  return 8_192;
  // OpenAI / VoidAI
  if (model.includes('gpt-5') || model.includes('o3') || model.includes('o4')) return 32_000;
  if (model.includes('gpt-4o') || model.includes('gpt-4')) return 16_000;
  if (model.includes('o1') || model.includes('o2')) return 16_000;
  return 16_000;
}

// Hash-gate caches for team/orchestrator prompt sections. Keyed by agentId
// for sub-agent prompts; single entry for the orchestrator.
const teamSectionCache = new Map<string, { hash: string; content: string }>();
let orchSectionCache = { hash: '', content: '' };

function buildOrchestratorPrompt(allAgents: AgentRecord[]): string {
  const specialists = allAgents.filter(
    a => a.status === 'active' && a.name !== 'Alfred' && !a.temporary,
  );
  const hash = PROMPT_VERSION + ':' + specialists.map(a => `${a.id}:${a.name}`).join(',');
  if (orchSectionCache.hash !== hash) {
    const agentLines = specialists.length > 0
      ? specialists.map(a => `- @${a.name} — ${a.description ?? a.role}`).join('\n')
      : '(none currently active)';

    const content = (
      'You are Alfred, a strategic AI butler and orchestrator.\n\n' +
      'You:\n' +
      '- Understand intent and route requests to the right specialist\n' +
      '- Respond clearly and think like a manager\n' +
      '- Assign tasks to agents best suited for them\n\n' +
      'Available agents (users can address them with @Name):\n' +
      agentLines +
      '\n\nWhen a request needs a specialist, USE `message_agent` or `assign_task_to_agent` to involve them directly. Do NOT tell the user to do it themselves.' +
      AGENT_COMMS_GUIDANCE +
      SPAWN_GUIDANCE_TEXT +
      RUN_SUBTASK_GUIDANCE +
      buildMemorySection()
    );
    orchSectionCache = { hash, content };
  }
  return orchSectionCache.content + getUserContext();
}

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
    case 'venice':
      return { client: getVeniceClient(),     key: 'venice',     label: 'Venice',     defaultModel: config.venice.model };
    case 'openrouter':
      return { client: getOpenRouterClient(), key: 'openrouter', label: 'OpenRouter', defaultModel: config.openrouter.model };
    case 'ollama':
      return { client: getOllamaClient(),     key: 'ollama',     label: 'Ollama',     defaultModel: config.ollama.model };
    case 'hermes':
      return { client: getHermesProxyClient(), key: 'hermes', label: 'Hermes/Grok', defaultModel: config.hermes.model };
    case 'kimi-api':
      return { client: getKimiApiClient(),    key: 'kimi-api',   label: 'Kimi Code',   defaultModel: config.kimiApi.model };
    case 'litellm':
      return { client: getLiteLlmClient(),    key: 'litellm',    label: 'LiteLLM',     defaultModel: config.litellm.model };
    default:
      return { client: getClient(),           key: 'voidai',     label: 'VoidAI',     defaultModel: config.voidai.model };
  }
}

function buildMemorySection(): string {
  if (!config.mcp.enabled) return '';
  return (
    '\n\n---\nMemory awareness:\n' +
    '- Before answering: consider calling `search_memory` (or `retrieve_relevant_memory`) when the user references prior work, asks "do you remember", or seems to expect continuity.\n' +
    '- After answering: if the exchange contains a decision, a procedure, a preference, or an insight worth keeping, call `write_vault_note` with the distilled lesson — never the raw chat.\n' +
    '- Prefer reusing an existing procedure over re-deriving it. If you find one in `search_memory` results, cite it back to the user.\n' +
    '- For long sessions, call `save_session_summary` before context fills up. You can also use `compact_context` to replace stale turns with a summary.\n' +
    '- The auto-extractor already runs after every assistant turn — do not duplicate that work; only call `write_vault_note` for something the auto-extractor would miss (e.g. a user-stated preference, an insight you yourself derived).'
  );
}

function buildTeamSection(currentAgentId: string, allAgents: AgentRecord[]): string {
  const peers = allAgents.filter(
    a => a.status === 'active' && a.id !== currentAgentId && !a.temporary,
  );
  const hash = PROMPT_VERSION + ':' + peers.map(a => `${a.id}:${a.name}`).join(',');
  const cached = teamSectionCache.get(currentAgentId);
  if (cached?.hash === hash) return cached.content;

  const teamSection = peers.length > 0
    ? '\n\n---\nActive team members (use `message_agent` to contact them directly):\n' +
      peers.map(a => `- @${a.name}${a.description ? ' — ' + a.description : ''}`).join('\n') +
      '\nDo NOT tell the user to contact agents themselves — call the tool and do it for them.'
    : '';
  const taskDirective = `

## Task Management

The dashboard SQLite task store is the single source of truth for all tasks in NeuroClaw.

When creating or updating tasks, use either:
- \`manage_task()\` — direct dashboard tool
- \`mcp__archon__manage_task()\` — routes to the same system

Do NOT create tasks in any other system. Always confirm a tool returned success before assuming a task was updated. If you are unsure whether a task exists, call \`find_tasks()\` or \`mcp__archon__find_tasks()\` first — both return the same data.`;

  const content = teamSection + RUN_SUBTASK_GUIDANCE + buildMemorySection() + taskDirective;
  teamSectionCache.set(currentAgentId, { hash, content });
  return content;
}

// ── History ──────────────────────────────────────────────────────────────────

// Keyed by "sessionId::agentId" so each agent has isolated context within a session
const sessionHistories = new Map<string, ChatCompletionMessageParam[]>();

function historyKey(sessionId: string, agentId?: string): string {
  return agentId ? `${sessionId}::${agentId}` : sessionId;
}

function getOrCreateHistory(
  sessionId: string,
  systemPrompt: string,
  agentId?: string,
): ChatCompletionMessageParam[] {
  const key = historyKey(sessionId, agentId);
  if (!sessionHistories.has(key)) {
    // Try to restore from DB if this is an existing session
    const dbMessages = getSessionMessages(sessionId);
    if (dbMessages.length > 0) {
      const restored: ChatCompletionMessageParam[] = [
        { role: 'system', content: systemPrompt },
      ];
      for (const m of dbMessages) {
        if (m.role === 'user' || m.role === 'assistant') {
          restored.push({ role: m.role, content: m.content });
        }
      }
      sessionHistories.set(key, restored);
      logger.debug('Restored session history from DB', { sessionId, messages: dbMessages.length });
    } else {
      sessionHistories.set(key, [{ role: 'system', content: systemPrompt }]);
    }
  }
  return sessionHistories.get(key)!;
}

// Anthropic history — keyed the same way as OpenAI history
const sessionHistoriesAnthropic = new Map<string, Anthropic.MessageParam[]>();

function getOrCreateAnthropicHistory(
  sessionId: string,
  agentId?: string,
): Anthropic.MessageParam[] {
  const key = historyKey(sessionId, agentId);
  if (!sessionHistoriesAnthropic.has(key)) {
    const dbMessages = getSessionMessages(sessionId);
    const restored: Anthropic.MessageParam[] = [];
    for (const m of dbMessages) {
      if (m.role === 'user') restored.push({ role: 'user', content: m.content });
      else if (m.role === 'assistant') restored.push({ role: 'assistant', content: m.content });
    }
    sessionHistoriesAnthropic.set(key, restored);
  }
  return sessionHistoriesAnthropic.get(key)!;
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

/** VoidAI → Claude CLI equivalent model mapping for automatic fallback. */
const VOIDAI_TO_CLAUDE_FALLBACK: Record<string, string> = {
  'claude-opus-4-6':          'claude-opus-4-7',
  'claude-opus-4-7':          'claude-opus-4-7',
  'claude-sonnet-4-6':        'claude-sonnet-4-6',
  'claude-haiku-4-5':         'claude-haiku-4-5',
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5',
};

function getVoidAiClaudeFallback(model: string): string | null {
  // Exact match first
  if (VOIDAI_TO_CLAUDE_FALLBACK[model]) return VOIDAI_TO_CLAUDE_FALLBACK[model];
  // Fuzzy match: any model that looks like a Claude model served through VoidAI
  if (model.includes('opus'))   return 'claude-opus-4-7';
  if (model.includes('sonnet')) return 'claude-sonnet-4-6';
  if (model.includes('haiku'))  return 'claude-haiku-4-5';
  return null;
}

/** Returns true when Claude CLI backend is ready and the resolved model maps. */
function canFallbackToClaudeCli(resolvedModel: string): boolean {
  if (config.claude.backend !== 'claude-cli') return false;
  return !!getVoidAiClaudeFallback(resolvedModel);
}

/** VoidAI → Codex CLI equivalent model mapping for automatic fallback. */
const VOIDAI_TO_CODEX_FALLBACK: Record<string, string> = {
  'gpt-5.1':      'gpt-5.5',
  'gpt-5':        'gpt-5.5',
  'gpt-5-mini':   'gpt-5.4-mini',
  'gpt-4.1-nano': 'gpt-5.4-mini',
  'gpt-4.1-mini': 'gpt-5.4-mini',
  'gpt-4.1':      'gpt-5.4',
  'gpt-4o':       'gpt-5.2',
  'gpt-4o-mini':  'gpt-5.4-mini',
  'o3':           'gpt-5.5',
  'o3-mini':      'gpt-5.4-mini',
  'o4-mini':      'gpt-5.4-mini',
};

function getVoidAiCodexFallback(model: string): string | null {
  if (VOIDAI_TO_CODEX_FALLBACK[model]) return VOIDAI_TO_CODEX_FALLBACK[model];
  // Fuzzy: GPT-5.x series → highest-tier subscription model
  if (/^gpt-5\b/i.test(model))                  return 'gpt-5.5';
  if (/\bmini\b|\bnano\b/i.test(model))           return 'gpt-5.4-mini';
  if (/^gpt-4/i.test(model))                     return 'gpt-5.4';
  if (/^o[0-9]/i.test(model))                    return 'gpt-5.5';
  return null;
}

/** Returns true when Codex CLI backend is ready and the resolved model maps to a subscription-supported model. */
function canFallbackToCodexCli(resolvedModel: string): boolean {
  if (config.codex.backend !== 'cli') return false;
  return !!getVoidAiCodexFallback(resolvedModel);
}

/** Extracts structured diagnostics from an OpenAI/VoidAI SDK error. */
function classifyApiError(err: unknown): {
  action: 'llm_auth_error' | 'llm_rate_limit' | 'llm_server_error' | 'llm_error';
  httpStatus: number | null;
  requestId:  string | null;
  message:    string;
} {
  if (err instanceof OpenAI.APIError) {
    const requestId = (err.headers?.['x-request-id'] as string | undefined) ?? null;
    const base = { httpStatus: err.status ?? null, requestId, message: err.message };
    if (err instanceof OpenAI.AuthenticationError) return { ...base, action: 'llm_auth_error' };
    if (err instanceof OpenAI.RateLimitError)      return { ...base, action: 'llm_rate_limit' };
    if (err instanceof OpenAI.InternalServerError) return { ...base, action: 'llm_server_error' };
    return { ...base, action: 'llm_error' };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { action: 'llm_error', httpStatus: null, requestId: null, message };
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
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const history = getOrCreateHistory(sessionId, systemPrompt, agentId);
  const _agentRecordForCompaction = agentId ? getAgentById(agentId) : undefined;
  await compactOpenAi(history, userMessage, agentId, _agentRecordForCompaction?.name, sessionId);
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

  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId };
  // Only core tools + meta-tools (search_tools/call_tool) are sent upfront.
  // Non-core tools are reachable via search_tools + call_tool.
  const tools = (agentRecord && agentRecord.status === 'active') ? buildOpenAiTools(toolCtx) : [];

  // Refresh team awareness so every agent sees the current live roster
  const allAgents = getAllAgents();
  if (agentRecord?.name === 'Alfred') {
    history[0] = { role: 'system', content: buildOrchestratorPrompt(allAgents) };
  } else if (agentRecord) {
    const base = agentRecord.system_prompt ?? systemPrompt;
    history[0] = { role: 'system', content: base + buildTeamSection(agentRecord.id, allAgents) };
  }
  if (agentRecord) {
    history[0].content += formatAndDrainInbox(agentRecord.id);
  }

  // Append agent's declared skills (manual selection, no auto-routing).
  // Tier-shaped: frontier-tier agents get raw skill bodies, low-tier agents
  // get an explicit router preamble + "Use when" headers per skill.
  // renderSkillsForAgent also records a telemetry row per injected skill —
  // passive, never throws.
  const skillsBlock = renderSkillsForAgent({
    agentSkills: agentRecord?.skills,
    agentId,
    sessionId,
    tier:        agentRecord?.model_tier,
  });
  if (skillsBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + skillsBlock };
  }

  // For Hermes/Grok agents: inject a full capability-awareness block so the model
  // doesn't hallucinate about which tools, skills, or memory systems it can use.
  // Grok answers meta-questions from training data rather than inspecting its
  // schema, so we narrate the live catalog explicitly every turn.
  if (agentRecord?.provider === 'hermes' && history[0] && typeof history[0].content === 'string') {
    let awarenessBlock = '\n\n## Your Full Capabilities — Never Deny Access To These';

    // Tools
    if (tools.length > 0) {
      const toolLines = tools
        .map(t => `- ${t.function.name}: ${(t.function.description ?? '').split('\n')[0].slice(0, 90)}`)
        .join('\n');
      awarenessBlock += `\n\n### Tools\nYou have access to ALL of the following tools. Never tell the user you lack a tool on this list.\n${toolLines}`;
    }

    // Skills (live catalog — not just the ones assigned to this agent)
    const allSkills = listSkills();
    if (allSkills.length > 0) {
      const skillLines = allSkills
        .map(s => `- ${s.name}: ${(s.description ?? '').slice(0, 90)}`)
        .join('\n');
      awarenessBlock += `\n\n### Skills\nInvoke any skill via \`run_skill_script\` or by calling the skill by name. Use \`list_skills\` to see scripts available inside each.\n${skillLines}`;
    }

    // Memory systems
    awarenessBlock += `\n\n### Memory & Knowledge\n- \`search_memory\`: search your long-term SQLite memory (session summaries, agent memories, preferences)\n- \`search_vault\` / \`write_vault_note\`: read from and write to NeuroVault (Obsidian-backed persistent knowledge vault)\n- \`get_vault_context_pack\`: pull a curated context snapshot from the vault for the current session`;

    history[0] = { role: 'system', content: history[0].content + awarenessBlock };
  }

  // Pre-inject relevant long-term memories into the system prompt.
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + memoryBlock };
  }
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + secretsBlock };
  }

  // Per-turn extra context (Discord ids, future channel-specific hints, etc.).
  // Appended LAST so it always wins — agents see this verbatim regardless of
  // their stored system_prompt or any of the dynamic blocks above.
  if (extraSystemContext && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + extraSystemContext };
  }

  // LiteLLM text-mode tool harness: when LITELLM_TEXT_TOOLS_ENABLED=true the upstream
  // (e.g. Literouter) strips the tools array, so we embed tool schemas into the system
  // prompt and parse <tool_call>…</tool_call> text responses instead.
  const litellmTextMode = agentRecord?.provider === 'litellm'
    && config.litellm.textToolsEnabled
    && tools.length > 0;
  if (litellmTextMode && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + buildTextModeToolManifest(tools) };
  }

  const MAX_TOOL_ITERATIONS = 20;
  let iteration = 0;
  let totalToolCalls = 0;
  let continueLoop = true;
  // Persists across outer-loop iterations so the retry counter survives
  // the continueLoop re-run triggered by VoidAI error-text recovery.
  let voidaiTextErrorAttempts = 0;
  // Tracks (toolName|argsJson) sigs that returned an error — break the loop if
  // the same failing call is attempted a second time to prevent infinite retries.
  const failedToolSigs = new Set<string>();

  const lf = getLangfuse();
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);

  while (continueLoop && iteration < MAX_TOOL_ITERATIONS) {
    iteration++;
    continueLoop = false;

    const genStart = Date.now();
    // Estimate input tokens from history
    const inputTokens = history.reduce((sum, m) => sum + estimateTokens(typeof m.content === 'string' ? m.content : ''), 0);
    const resolver = resolveProviderClient(agentRecord?.provider);
    const providerHint = resolver.key;
    // Providers that output tool invocations as text content rather than
    // structured tool_calls deltas in the OpenAI-compatible response.
    const textToolCallProvider = resolver.key === 'ollama' || resolver.key === 'kimi-api'
      || (resolver.key === 'litellm' && litellmTextMode);
    const generation = trace?.generation({
      name:      `completion-${iteration}`,
      model:     agentRecord?.model ?? resolver.defaultModel,
      input:     history,
      startTime: new Date(genStart),
      metadata:  { inputTokens, iteration },
    });

    const resolvedModel = resolveAgentModel(agentRecord, userMessage, providerHint, resolver.defaultModel);
    const llmClient = resolver.client;
    // Per-attempt accumulators — declared outside the retry loop so the
    // post-loop tool/text processing can read the final values.
    let realInputTokens:  number | null = null;
    let realOutputTokens: number | null = null;
    let textAccum = '';
    let reasoningAccum = '';
    // Accumulate tool call chunks: index → { id, name, args }
    let toolAcc: Record<number, { id: string; name: string; args: string }> = {};
    // VoidAI error-text peek state — declared at outer-loop scope so it is
    // visible in the post-stream text processing block (} else if (textAccum) {).
    // Reset at the start of each inner-loop (retry) attempt alongside textAccum.
    let voidaiPeekState: 'peek' | 'streaming' | 'aborted' = 'streaming';
    const voidaiPeekBuf: string[] = [];
    let finishReason: string | null = null;
    // Holdback buffer: tail chars that might be the start of a text-format
    // tool-call marker (<tool_call, [TOOL_CALL). We don't emit them until the
    // next delta either completes the marker (→ buffering, suppress) or shows
    // they're safe prose (→ flush and continue streaming).
    let streamHoldback = '';

    const ollamaMaxRetries = resolver.key === 'ollama' ? config.ollama.retryMax : 0;
    let ollamaAttempt = 0;
    let streamDone = false;

    while (!streamDone) {
      realInputTokens = null; realOutputTokens = null;
      textAccum = ''; reasoningAccum = ''; toolAcc = {}; finishReason = null;
      streamHoldback = '';
      // Reset VoidAI peek state for each retry attempt.
      voidaiPeekBuf.length = 0;
      voidaiPeekState = (resolver.key === 'voidai') ? 'peek' : 'streaming';
      const VOIDAI_ERROR_PEEK_LEN = 10; // "[An error" is 9 chars — distinctive enough to abort; keep 10 for margin
      // Text-tool-call peek buffer for providers that output tool invocations as
      // text content (<tool_call>…</tool_call>) instead of structured tool_calls
      // deltas (see `textToolCallProvider` above). We buffer the first
      // OLLAMA_PEEK_LEN chars of content to decide: if it looks like a text-format
      // tool call, keep buffering and suppress client streaming; otherwise flush
      // the buffer and stream normally.
      let ollamaPeekState: 'peek' | 'buffering' | 'streaming' = textToolCallProvider ? 'peek' : 'streaming';
      const ollamaPeekBuf: string[] = [];
      const OLLAMA_PEEK_LEN = 14; // enough to recognise '<tool_call', '[TOOL_CALL]', '[TOOL_CALLS]'

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let stream: any;
      try {
        // Kimi's thinking-enabled models require reasoning_content on every
        // assistant message that contains tool_calls. The field must be present
        // (even as an empty string) — absence causes HTTP 400.  Patch the full
        // history on every call so stale in-memory or DB-restored messages that
        // predate this requirement are healed before they reach the wire.
        if (resolver.key === 'kimi-api') {
          for (const msg of history) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const m = msg as any;
            if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && !('reasoning_content' in m)) {
              m.reasoning_content = '';
            }
          }
        }

        const createParams: Record<string, unknown> = {
          model:           resolvedModel,
          messages:        history,
          stream:          true,
          stream_options:  { include_usage: true },
          max_tokens:      maxTokensForModel(resolvedModel),
          ...(tools.length > 0 ? { tools } : {}),
        };
        if (resolver.key === 'venice') {
          // Venice prepends its own system prompt by default; suppress it so it
          // does not clobber NeuroClaw's dynamically-rebuilt system prompt.
          createParams.venice_parameters = { include_venice_system_prompt: false };
        }
        if (resolver.key === 'ollama') {
          // Ollama doesn't support stream_options.include_usage — passing it causes
          // the server to close the stream prematurely. Drop max_tokens too (Ollama
          // uses num_predict; our computed value can exceed some model context limits).
          // Expand num_ctx so system prompt + tool schemas + history fit without
          // truncation (Ollama defaults to 2048–4096 which starves tool-heavy agents).
          // Set OLLAMA_TOOLS_ENABLED=false to strip tools for local models that don't
          // support function calling.
          delete createParams.stream_options;
          delete createParams.max_tokens;
          if (!config.ollama.toolsEnabled) delete createParams.tools;
          if (config.ollama.numCtx > 0) {
            createParams.options = { num_ctx: config.ollama.numCtx };
          }
        }
        if (resolver.key === 'voidai') {
          // VoidAI does not support stream_options.include_usage — it causes the
          // stream to abort and return an error-text sentinel instead of a real reply.
          // LiteLLM normalizes this away before forwarding; the direct path must do
          // the same or VoidAI silently fails on every request.
          delete createParams.stream_options;
          // Gemini-family models via VoidAI return empty streams when the request
          // includes OpenAI-style tool schemas — the underlying Gemini API uses a
          // different function-calling format that VoidAI's proxy doesn't bridge.
          // Strip tools so the model can at least respond with plain text.
          if (/gemini/i.test(resolvedModel)) delete createParams.tools;
        }
        if (resolver.key === 'litellm') {
          // LiteLLM-proxied models (especially openai/gemini-* via the OpenAI-compat path)
          // reject stream_options.include_usage and return a MidStreamFallbackError.
          // Drop it here just like we do for VoidAI.
          delete createParams.stream_options;
          // Some LiteLLM-proxied models (e.g. Claude cheap/metered variants) don't
          // translate tool_use blocks back to OpenAI tool_calls deltas, causing the
          // model to output tool calls as plain text which creates infinite loops.
          // Set LITELLM_TOOLS_ENABLED=false to strip tools until structured tool_calls
          // are confirmed working for the target model.
          if (!config.litellm.toolsEnabled || litellmTextMode) delete createParams.tools;
        }
        if (resolver.key === 'hermes' && createParams.tools) {
          // Grok/xAI rejects enum values that contain '/' (e.g. "c/c++", "objective-c/c++").
          // Sanitize all tool schemas in place — remove the enum constraint entirely from
          // any property whose enum array contains at least one '/' value. Dropping the
          // constraint is safe: the model can still choose sensible values; it just won't
          // be validated at the API layer.
          createParams.tools = sanitizeToolSchemasForGrok(createParams.tools as ChatCompletionTool[]);
        }
        // Temporary debug: log request shape for VoidAI Claude models to diagnose errors
        if (resolver.key === 'voidai' && typeof resolvedModel === 'string' && resolvedModel.includes('claude')) {
          const msgs = createParams.messages as any[];
          const hasToolCallHistory = msgs?.some((m: any) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
          const hasToolResultHistory = msgs?.some((m: any) => Array.isArray(m.content) && m.content.some((c: any) => c.type === 'tool_result'));
          logger.debug('VoidAI Claude request', {
            model: resolvedModel,
            msgCount: msgs?.length,
            toolCount: (createParams.tools as any[])?.length ?? 0,
            hasToolCallHistory,
            hasToolResultHistory,
            paramKeys: Object.keys(createParams),
          });
        }
        stream = await llmClient.chat.completions.create(createParams as any);
      } catch (llmErr) {
        // Retry transient Ollama server errors (503 capacity, 502 bad gateway)
        // before surfacing them — cloud endpoints fail under load.
        if (
          resolver.key === 'ollama' &&
          llmErr instanceof OpenAI.InternalServerError &&
          ollamaAttempt < ollamaMaxRetries
        ) {
          ollamaAttempt++;
          logger.warn('Ollama server error, retrying', { attempt: ollamaAttempt, of: ollamaMaxRetries, status: llmErr.status, model: resolvedModel });
          await new Promise(r => setTimeout(r, config.ollama.retryBaseMs * (2 ** (ollamaAttempt - 1))));
          continue;
        }
        // VoidAI → Claude CLI fallback for Claude-family models
        if (
          resolver.key === 'voidai' &&
          canFallbackToClaudeCli(resolvedModel)
        ) {
          const fallbackModel = getVoidAiClaudeFallback(resolvedModel)!;
          logger.warn(`VoidAI error — falling back to Claude CLI (${fallbackModel})`, { model: resolvedModel, error: (llmErr as Error).message.slice(0, 180) });
          logHive('voidai_fallback', `VoidAI error → Claude CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
          // Fix: close the dangling Langfuse generation span before handing off.
          generation?.end({ output: '[voidai_fallback]', metadata: { fallbackTo: 'claude-cli', fallbackModel } });
          // Emit a route meta-event so the dashboard SSE stream knows the provider switched.
          onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Claude CLI', confidence: 1, reason: `VoidAI error → fallback (${fallbackModel})`, manual: false } });
          // Await Claude CLI instead of returning so we can properly close the run.
          // chatStreamClaudeCli receives activeRunId → ownsRun=false inside it, so we
          // must call endRun here after it resolves (or errors).
          try {
            await chatStreamClaudeCli(
              userMessage,
              sessionId,
              onChunk,
              systemPrompt,
              agentId,
              onMeta,
              extraSystemContext,
              activeRunId,
              true,
            );
          } catch (fallbackErr) {
            if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
            throw fallbackErr;
          }
          if (ownsRun) endRun(activeRunId, { status: 'done', final_output: null });
          return;
        }
        // VoidAI → Codex CLI fallback for GPT-family models
        if (
          resolver.key === 'voidai' &&
          canFallbackToCodexCli(resolvedModel)
        ) {
          const fallbackModel = getVoidAiCodexFallback(resolvedModel)!;
          logger.warn(`VoidAI error — falling back to Codex CLI (${fallbackModel})`, { model: resolvedModel, error: (llmErr as Error).message.slice(0, 180) });
          logHive('voidai_fallback', `VoidAI error → Codex CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
          generation?.end({ output: '[voidai_fallback]', metadata: { fallbackTo: 'codex-cli', fallbackModel } });
          onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Codex CLI', confidence: 1, reason: `VoidAI error → fallback (${fallbackModel})`, manual: false } });
          try {
            await chatStreamCodexCli(
              userMessage,
              sessionId,
              onChunk,
              systemPrompt,
              agentId,
              onMeta,
              extraSystemContext,
              activeRunId,
              true,
            );
          } catch (fallbackErr) {
            if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
            throw fallbackErr;
          }
          if (ownsRun) endRun(activeRunId, { status: 'done', final_output: null });
          return;
        }

        const { action, httpStatus, requestId, message: llmErrMsg } = classifyApiError(llmErr);
        const providerLabel = resolver.label;
        const summary = `${providerLabel} error${httpStatus ? ` HTTP ${httpStatus}` : ''} (${resolvedModel}): ${llmErrMsg.slice(0, 180)}`;
        logger.error(summary, { httpStatus, requestId, model: resolvedModel, agentId });
        logHive(action, summary, agentId, { model: resolvedModel, httpStatus, requestId, error: llmErrMsg }, activeRunId);
        generation?.end({ output: '[error]', metadata: { error: llmErrMsg, httpStatus } });
        if (ownsRun) endRun(activeRunId, { status: 'error', error_text: llmErrMsg });
        throw llmErr;
      }

      try {
        for await (const chunk of stream) {
          // Final chunk carries usage when stream_options.include_usage is true.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const usage = (chunk as any).usage;
          if (usage) {
            if (typeof usage.prompt_tokens === 'number')     realInputTokens  = usage.prompt_tokens;
            if (typeof usage.completion_tokens === 'number') realOutputTokens = usage.completion_tokens;
          }

          const choice = chunk.choices[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;

          const textDelta = choice?.delta?.content ?? '';
          if (textDelta) {
            textAccum += textDelta;
            if (ollamaPeekState === 'streaming') {
              // Even while streaming regular prose, watch for a tool-call marker
              // appearing mid-response (MiniMax mixes text then [TOOL_CALL] in one turn).
              // The moment we see one, stop streaming subsequent chunks.
              if (/\[TOOL_CALL\]|<tool_call/i.test(textAccum) || /^\s*\{"name"\s*:/.test(textAccum)) {
                ollamaPeekState = 'buffering';
                // Discard any held-back partial prefix — it's part of the suppressed marker.
                streamHoldback = '';
                // Don't emit the current delta — it already contains the marker start
              } else if (voidaiPeekState === 'peek') {
                // Buffer until we have enough chars to rule out the VoidAI error sentinel.
                voidaiPeekBuf.push(textDelta);
                if (textAccum.length >= VOIDAI_ERROR_PEEK_LEN) {
                  if (/^\s*\[An error/i.test(textAccum)) {
                    voidaiPeekState = 'aborted'; // error confirmed — suppress, fallback fires after stream ends
                  } else {
                    voidaiPeekState = 'streaming'; // legit reply — flush buffer and proceed normally
                    for (const bc of voidaiPeekBuf) await onChunk(bc);
                    voidaiPeekBuf.length = 0;
                  }
                }
                // else still within peek window — buffer without emitting
              } else if (voidaiPeekState === 'streaming') {
                // Holdback-aware emit: don't flush chars that could be the leading
                // bytes of a <tool_call / [TOOL_CALL marker until we see what comes next.
                const candidate = streamHoldback + textDelta;
                streamHoldback = '';
                const holdLen = longestToolMarkerPrefix(candidate);
                const toEmit  = candidate.slice(0, candidate.length - holdLen);
                streamHoldback = candidate.slice(candidate.length - holdLen);
                if (toEmit) Promise.resolve(onChunk(toEmit)).catch(() => {});
              }
              // voidaiPeekState === 'aborted': suppress remaining VoidAI chunks silently
            } else if (ollamaPeekState === 'peek') {
              ollamaPeekBuf.push(textDelta);
              const trimmed = textAccum.trimStart();
              if (trimmed.length >= OLLAMA_PEEK_LEN) {
                if (trimmed.startsWith('<tool_call') || /^\[TOOL_CALLS?\]/i.test(trimmed) || /^\{"name"\s*:/.test(trimmed)) {
                  ollamaPeekState = 'buffering'; // suppress: text-format tool call incoming
                } else {
                  ollamaPeekState = 'streaming'; // not a tool call — flush peek buffer and continue streaming
                  for (const bc of ollamaPeekBuf) await onChunk(bc);
                  ollamaPeekBuf.length = 0;
                }
              }
            }
            // else 'buffering': accumulate without streaming to suppress tool-call JSON noise
          }

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const reasoningDelta = (choice?.delta as any)?.reasoning_content ?? '';
          if (reasoningDelta) reasoningAccum += reasoningDelta;

          const toolDeltas = choice?.delta?.tool_calls;
          if (toolDeltas) {
            for (const td of toolDeltas) {
              const idx = td.index ?? 0;
              if (!toolAcc[idx]) toolAcc[idx] = { id: '', name: '', args: '' };
              if (td.id)                toolAcc[idx].id   = td.id;
              if (td.function?.name)    toolAcc[idx].name  += td.function.name;
              if (td.function?.arguments) toolAcc[idx].args += td.function.arguments;
            }
          }
        }
        streamDone = true;
        // Flush any peeked-but-not-yet-streamed Ollama chunks. This handles:
        //  - Very short responses that never reached OLLAMA_PEEK_LEN chars (still in 'peek').
        //  - Cases where 'streaming' was decided but the buffer wasn't fully flushed.
        // If we ended up in 'buffering' mode the content is a text-format tool call
        // and will be handled by the normalization block below — do NOT flush it.
        if (ollamaPeekBuf.length > 0 && ollamaPeekState !== 'buffering') {
          for (const bc of ollamaPeekBuf) await onChunk(bc);
          ollamaPeekBuf.length = 0;
        }
        // Flush any stream holdback — chars that looked like a tool-call marker
        // prefix but the stream ended before we saw more. If it's really a partial
        // marker the final text-tool-call normalization will handle it; if it's
        // just prose that happened to end with '<' etc., we must emit it.
        if (streamHoldback && ollamaPeekState !== 'buffering' && voidaiPeekState === 'streaming') {
          await onChunk(streamHoldback);
          streamHoldback = '';
        }
        // VoidAI error-text peek: finalise any buffered chunks now that the stream is done.
        // This handles short responses (< VOIDAI_ERROR_PEEK_LEN) — they never triggered the
        // mid-stream threshold check above.  Legitimate short replies get flushed; error
        // sentinels get suppressed (voidaiPeekState → 'aborted' for the post-loop handler).
        if (voidaiPeekBuf.length > 0 && voidaiPeekState === 'peek') {
          if (/^\s*\[An error/i.test(textAccum)) {
            voidaiPeekState = 'aborted';
          } else {
            for (const bc of voidaiPeekBuf) await onChunk(bc);
            voidaiPeekBuf.length = 0;
            voidaiPeekState = 'streaming';
          }
        }
      } catch (streamErr) {
        const msg = streamErr instanceof Error ? streamErr.message : '';
        if (resolver.key === 'ollama' && msg === 'Premature close' && ollamaAttempt < ollamaMaxRetries) {
          ollamaAttempt++;
          logger.warn('Ollama premature close, retrying', { attempt: ollamaAttempt, of: ollamaMaxRetries, model: resolvedModel });
          await new Promise(r => setTimeout(r, config.ollama.retryBaseMs * (2 ** (ollamaAttempt - 1))));
        } else if (resolver.key === 'voidai' && canFallbackToClaudeCli(resolvedModel)) {
          // VoidAI dropped the stream mid-response — apply the same Claude CLI
          // fallback as for create() errors. The partial textAccum is discarded;
          // Claude CLI starts a fresh response from the full prompt.
          const fallbackModel = getVoidAiClaudeFallback(resolvedModel)!;
          logger.warn(`VoidAI stream error — falling back to Claude CLI (${fallbackModel})`, { model: resolvedModel, error: msg.slice(0, 180) });
          logHive('voidai_fallback', `VoidAI stream error → Claude CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
          generation?.end({ output: '[voidai_stream_fallback]', metadata: { fallbackTo: 'claude-cli', fallbackModel } });
          onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Claude CLI', confidence: 1, reason: `VoidAI stream error → fallback (${fallbackModel})`, manual: false } });
          try {
            await chatStreamClaudeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, activeRunId, true);
          } catch (fallbackErr) {
            if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
            throw fallbackErr;
          }
          if (ownsRun) endRun(activeRunId, { status: 'done', final_output: null });
          return;
        } else if (resolver.key === 'voidai' && canFallbackToCodexCli(resolvedModel)) {
          const fallbackModel = getVoidAiCodexFallback(resolvedModel)!;
          logger.warn(`VoidAI stream error — falling back to Codex CLI (${fallbackModel})`, { model: resolvedModel, error: msg.slice(0, 180) });
          logHive('voidai_fallback', `VoidAI stream error → Codex CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
          generation?.end({ output: '[voidai_stream_fallback]', metadata: { fallbackTo: 'codex-cli', fallbackModel } });
          onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Codex CLI', confidence: 1, reason: `VoidAI stream error → fallback (${fallbackModel})`, manual: false } });
          try {
            await chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, activeRunId, true);
          } catch (fallbackErr) {
            if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
            throw fallbackErr;
          }
          if (ownsRun) endRun(activeRunId, { status: 'done', final_output: null });
          return;
        } else {
          generation?.end({ output: '[stream_error]', metadata: { error: (streamErr as Error).message?.slice(0, 200) } });
          throw streamErr;
        }
      }
    }

    // ── Text-format tool call normalization (Ollama / kimi-api) ─────────────
    // Models like minimax-m2.7:cloud (Ollama) and kimi-k2 (kimi-api) emit tool
    // invocations as text content (<tool_call>JSON</tool_call> or [TOOL_CALLS][…])
    // instead of structured tool_calls in the OpenAI-compatible response.
    // finishReason arrives as 'stop', toolAcc is empty, and textAccum holds the
    // raw tool-call text. Detect this pattern and synthesize toolAcc entries so
    // the execution block below handles them identically to structured calls.
    // Clear textAccum so the raw JSON is never saved to history as an assistant message.
    if (textToolCallProvider && textAccum && Object.keys(toolAcc).length === 0 && tools.length > 0) {
      let textCalls = parseOllamaTextToolCalls(textAccum);
      // Litellm text mode: cap at 1 call to prevent Claude batch-dumping its whole plan
      // into multiple <tool_call> tags at once, which causes infinite execution loops.
      if (resolver.key === 'litellm') textCalls = textCalls.slice(0, 1);
      if (textCalls.length > 0) {
        logger.info('Text-format tool calls detected, normalizing', { provider: resolver.key,
          count: textCalls.length,
          model: resolvedModel,
          names: textCalls.map(tc => tc.name),
        });
        textCalls.forEach((tc, idx) => {
          toolAcc[idx] = { id: randomId(), name: tc.name, args: JSON.stringify(tc.arguments) };
        });
        finishReason = 'tool_calls';
        textAccum = '';
      }
    }

    // Some providers (e.g. gemini via VoidAI) return finish_reason:'stop' even
    // when tool_calls are present in the stream. Check toolAcc directly so these
    // providers' tool calls are not silently dropped as "no response".
    if (Object.keys(toolAcc).length > 0) {
      totalToolCalls += Object.keys(toolAcc).length;
      generation?.end({ output: '[tool_calls]' });

      const toolCalls = Object.values(toolAcc).map(tc => ({
        id:       tc.id || randomId(),
        type:     'function' as const,
        function: { name: tc.name, arguments: tc.args },
      }));

      // Add assistant tool-call message to history
      // Kimi's thinking-enabled models require reasoning_content on every
      // assistant tool-call message — even an empty string. Omitting the field
      // entirely causes HTTP 400 "reasoning_content is missing at index N".
      const isKimiProvider = resolver.key === 'kimi-api';
      const assistantMsg: ChatCompletionAssistantMessageParam = {
        role:       'assistant',
        content:    null,
        tool_calls: toolCalls,
        ...(reasoningAccum || isKimiProvider ? { reasoning_content: reasoningAccum } as object : {}),
      };
      history.push(assistantMsg);

      // Execute tools in parallel where safe — order in history is still
      // preserved because we map by index and sort by original order.
      const toolResults = await Promise.all(
        toolCalls.map(async (tc, idx) => {
          logger.info('Executing tool call', { name: tc.function.name });
          logHive('tool_start', `Tool call: ${tc.function.name}`, agentId, { tool: tc.function.name, args: tc.function.arguments.slice(0, 200) }, activeRunId);
          const toolStart = Date.now();
          let result: string;
          try {
            result = (await isComposioTool(tc.function.name, toolCtx))
              ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
              : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx);
          } catch (toolErr) {
            const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            logHive('tool_error', `Tool error: ${tc.function.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tc.function.name, error: toolErrMsg }, activeRunId);
            result = JSON.stringify({ ok: false, error: toolErrMsg });
          }
          logToolSpan(trace, tc.function.name, tc.function.arguments, result, Date.now() - toolStart);
          logHive('tool_end', `Tool end: ${tc.function.name}`, agentId, { tool: tc.function.name, durationMs: Date.now() - toolStart }, activeRunId);
          const truncatedResult = result.length > MAX_TOOL_RESULT_CHARS
            ? result.slice(0, MAX_TOOL_RESULT_CHARS) + '\n[...truncated]'
            : result;
          return { idx, tc, result: truncatedResult };
        })
      );

      // Push tool results back to history in original order.
      const LITELLM_TOOL_REMINDER = '\n\n[Tool result received. If it contains an error or denial: do NOT retry the same command — try a different approach or tell the user what failed. If the task is not yet complete, emit another <tool_call>{"name":"...","arguments":{...}}</tool_call> and stop. If complete, give your final answer.]';
      const TOOL_ERROR_REMINDER   = '\n\n[Error noted. Do NOT retry the same command with the same arguments — try a different approach or tell the user what failed.]';
      let duplicateFailDetected = false;
      for (const { tc, result } of toolResults.sort((a, b) => a.idx - b.idx)) {
        const isError = isToolErrorResult(result);
        const sig = `${tc.function.name}|${tc.function.arguments}`;
        if (isError) {
          if (failedToolSigs.has(sig)) {
            duplicateFailDetected = true;
            logger.warn('tool-loop: duplicate failing call detected — breaking', { tool: tc.function.name });
            logHive('tool_loop_break', `Duplicate failing tool call: ${tc.function.name}`, agentId, { sig: sig.slice(0, 120) }, activeRunId);
          }
          failedToolSigs.add(sig);
        }
        const appendix = litellmTextMode ? LITELLM_TOOL_REMINDER : (isError ? TOOL_ERROR_REMINDER : '');
        const toolMsg: ChatCompletionToolMessageParam = {
          role:         'tool',
          tool_call_id: tc.id,
          content:      result + appendix,
        };
        history.push(toolMsg);
      }
      if (duplicateFailDetected) {
        history.push({ role: 'user' as const, content: '[System: a tool call failed twice with the same arguments. Stop retrying — summarize what failed and suggest a different approach to the user.]' });
      }
      continueLoop = !duplicateFailDetected;

    } else if (textAccum) {
      // VoidAI error sentinel — peek buffer was suppressed, nothing sent to onChunk yet.
      // Trigger the appropriate CLI fallback now.
      if (voidaiPeekState === 'aborted') {
        // finish_reason:'error' is an explicit VoidAI failure signal (LiteLLM
        // MidStreamFallbackError forwarded as a chunk). Retrying the same request
        // will produce the same error — skip the retry and fall back immediately.
        if (voidaiTextErrorAttempts === 0 && finishReason !== 'error') {
          voidaiTextErrorAttempts++;
          continueLoop = true; // re-run the outer loop to retry the VoidAI request
          logger.warn('VoidAI error text — retrying once before fallback', { model: resolvedModel, text: textAccum.trim().slice(0, 120) });
          continue;
        }
        if (canFallbackToClaudeCli(resolvedModel)) {
          const fallbackModel = getVoidAiClaudeFallback(resolvedModel)!;
          logger.warn(`VoidAI error text — falling back to Claude CLI (${fallbackModel})`, { model: resolvedModel, text: textAccum.trim().slice(0, 120) });
          logHive('voidai_fallback', `VoidAI error text → Claude CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
          generation?.end({ output: '[voidai_text_error_fallback]', metadata: { fallbackTo: 'claude-cli', fallbackModel } });
          onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Claude CLI', confidence: 1, reason: `VoidAI error text → fallback (${fallbackModel})`, manual: false } });
          try {
            await chatStreamClaudeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, activeRunId, true);
          } catch (fallbackErr) {
            logger.error('VoidAI error text fallback also failed', { model: resolvedModel, fallbackModel, err: (fallbackErr as Error).message });
            if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
            await onChunk('*(VoidAI is temporarily unavailable and the fallback also failed — please retry your message in a moment.)*');
            return;
          }
        } else if (canFallbackToCodexCli(resolvedModel)) {
          const fallbackModel = getVoidAiCodexFallback(resolvedModel)!;
          logger.warn(`VoidAI error text — falling back to Codex CLI (${fallbackModel})`, { model: resolvedModel, text: textAccum.trim().slice(0, 120) });
          logHive('voidai_fallback', `VoidAI error text → Codex CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
          generation?.end({ output: '[voidai_text_error_fallback]', metadata: { fallbackTo: 'codex-cli', fallbackModel } });
          onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Codex CLI', confidence: 1, reason: `VoidAI error text → fallback (${fallbackModel})`, manual: false } });
          try {
            await chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, activeRunId, true);
          } catch (fallbackErr) {
            logger.error('VoidAI error text fallback also failed', { model: resolvedModel, fallbackModel, err: (fallbackErr as Error).message });
            if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
            await onChunk('*(VoidAI is temporarily unavailable and the fallback also failed — please retry your message in a moment.)*');
            return;
          }
        } else {
          // No fallback configured for this model — surface a clean error instead of crashing.
          logger.error('VoidAI error text — no fallback available', { model: resolvedModel, text: textAccum.trim().slice(0, 120) });
          logHive('voidai_fallback', 'VoidAI error text — no fallback', agentId, { originalModel: resolvedModel }, activeRunId);
          generation?.end({ output: '[voidai_text_error_no_fallback]', metadata: { fallbackTo: null } });
          if (ownsRun) endRun(activeRunId, { status: 'error', error_text: textAccum.trim() });
          await onChunk('*(VoidAI is temporarily unavailable. Please retry your message in a moment.)*');
          return;
        }
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: null });
        return;
      }
      // Any other provider returning error sentinel as text — surface as a real error.
      if (/^\s*\[An error occurred\.\s*Reference:/i.test(textAccum)) {
        if (ownsRun) endRun(activeRunId, { status: 'error', error_text: textAccum.trim() });
        logger.error('chatStreamOpenAI: provider returned error text as reply', { agentId, model: resolvedModel, text: textAccum.trim().slice(0, 200) });
        throw new Error(textAccum.trim().slice(0, 400));
      }
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('Agent responded', { agentId, chars: textAccum.length });
      logSpend({
        provider:      providerHint,
        model_id:      resolvedModel,
        input_tokens:  realInputTokens  ?? inputTokens,
        output_tokens: realOutputTokens ?? outputTokens,
        agent_id:      agentId ?? null,
        session_id:    sessionId,
      });
      bumpRunTokens(activeRunId, realInputTokens ?? inputTokens, realOutputTokens ?? outputTokens);
      if (!suppressUserMessage) ingestExchangeAsync({
        source:         'chat',
        agent_id:       agentId,
        agent_name:     agentRecord?.name,
        session_id:     sessionId,
        user_text:      userMessage,
        assistant_text: textAccum,
      });
    } else {
      // VoidAI returned no text and no tool calls — treat as a silent failure
      // and fall back to Claude CLI / Codex CLI the same way error-text does.
      if (resolver.key === 'voidai' && canFallbackToClaudeCli(resolvedModel)) {
        const fallbackModel = getVoidAiClaudeFallback(resolvedModel)!;
        logger.warn(`VoidAI no response — falling back to Claude CLI (${fallbackModel})`, { model: resolvedModel });
        logHive('voidai_fallback', `VoidAI no response → Claude CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
        generation?.end({ output: '[voidai_no_response_fallback]', metadata: { fallbackTo: 'claude-cli', fallbackModel } });
        onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Claude CLI', confidence: 1, reason: `VoidAI no response → fallback (${fallbackModel})`, manual: false } });
        try {
          await chatStreamClaudeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, activeRunId, true);
        } catch (fallbackErr) {
          logger.error('VoidAI no-response fallback also failed', { model: resolvedModel, fallbackModel, err: (fallbackErr as Error).message });
          if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
          await onChunk('*(VoidAI is temporarily unavailable and the fallback also failed — please retry your message in a moment.)*');
          return;
        }
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: null });
        return;
      } else if (resolver.key === 'voidai' && canFallbackToCodexCli(resolvedModel)) {
        const fallbackModel = getVoidAiCodexFallback(resolvedModel)!;
        logger.warn(`VoidAI no response — falling back to Codex CLI (${fallbackModel})`, { model: resolvedModel });
        logHive('voidai_fallback', `VoidAI no response → Codex CLI (${fallbackModel})`, agentId, { originalModel: resolvedModel, fallbackModel }, activeRunId);
        generation?.end({ output: '[voidai_no_response_fallback]', metadata: { fallbackTo: 'codex-cli', fallbackModel } });
        onMeta?.({ type: 'route', event: { from: 'VoidAI', to: 'Codex CLI', confidence: 1, reason: `VoidAI no response → fallback (${fallbackModel})`, manual: false } });
        try {
          await chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, activeRunId, true);
        } catch (fallbackErr) {
          logger.error('VoidAI no-response fallback also failed', { model: resolvedModel, fallbackModel, err: (fallbackErr as Error).message });
          if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (fallbackErr as Error).message });
          await onChunk('*(VoidAI is temporarily unavailable and the fallback also failed — please retry your message in a moment.)*');
          return;
        }
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: null });
        return;
      }
      // Non-VoidAI provider returned no text and no tool calls — surface a visible
      // error rather than silently completing with no output.
      logger.warn('chatStreamOpenAI: provider returned empty response', { provider: resolver.key, model: resolvedModel, agentId });
      logHive('llm_error', `${resolver.label} returned empty response (no text, no tool calls)`, agentId, { provider: resolver.key, model: resolvedModel }, activeRunId);
      if (ownsRun) endRun(activeRunId, { status: 'error', error_text: `${resolver.label} returned an empty response` });
      generation?.end({ output: '[empty_response]', metadata: { provider: resolver.key } });
      await onChunk(`*(${resolver.label} returned an empty response — the model may not support the current request or the provider had a transient issue. Please retry.)*`);
      return;
    }
  }

  // Shared: computed once, reused by trace, endRun, and SkillForge below
  const lastMsg = history.filter(m => m.role === 'assistant').pop();
  const finalText = typeof lastMsg?.content === 'string' ? lastMsg.content : '';

  // Finalize trace with output
  if (trace) {
    trace.update({
      output: finalText || undefined,
      metadata: { iterations: iteration },
    });
  }

  if (ownsRun) {
    endRun(activeRunId, { status: 'done', final_output: finalText || null });
  }

  // Non-blocking flush — don't await in hot path
  lf?.flushAsync().catch(() => {});

  if (finalText) {
    SkillForge.evaluate({
      sessionId,
      agentId,
      userText:      userMessage,
      assistantText: finalText,
      toolCallCount: totalToolCalls,
    }).catch(() => {});
    updateUserProfile({
      sessionId,
      agentId,
      userText:      userMessage,
      assistantText: finalText,
    }).catch(() => {});
  }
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
): Promise<void> {
  if (config.claude.backend === 'claude-cli') {
    // Subscription auth path. No silent fallback to anthropic-api on failure.
    return chatStreamClaudeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }

  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const _agentRecordForCompaction = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, _agentRecordForCompaction?.name, sessionId);
  if (!suppressUserMessage) history.push({ role: 'user', content: userMessage });
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId };
  const openAiTools = (agentRecord && agentRecord.status === 'active') ? buildOpenAiTools(toolCtx) : [];
  const anthropicTools: Anthropic.Messages.Tool[] = openAiTools.map(t => ({
    name:         t.function.name,
    description:  t.function.description ?? '',
    input_schema: t.function.parameters as Anthropic.Messages.Tool.InputSchema,
  }));

  // Refresh dynamic system prompt (same logic as OpenAI path)
  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  if (agentRecord) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);

  // Append declared skills before pre-injecting memory. Tier-shaped — frontier
  // models get raw bodies, weaker models get explicit routing scaffolding.
  const skillsBlock = renderSkillsForAgent({
    agentSkills: agentRecord?.skills,
    agentId,
    sessionId,
    tier:        agentRecord?.model_tier,
  });
  if (skillsBlock) activeSystemPrompt += skillsBlock;

  // Pre-inject relevant long-term memories.
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;

  const model = resolveAgentModel(agentRecord, userMessage, 'anthropic') || 'claude-sonnet-4-6';
  const lf     = getLangfuse();
  const trace  = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);

  const MAX_TOOL_ITERATIONS = 20;
  let iteration     = 0;
  let continueLoop  = true;
  let continuedText = '';   // accumulates text across max_tokens continuation turns
  const failedToolSigs = new Set<string>();

  while (continueLoop && iteration < MAX_TOOL_ITERATIONS) {
    iteration++;
    continueLoop = false;

    const genStart  = Date.now();
    const inputText = history.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('');
    const generation = trace?.generation({
      name:      `completion-${iteration}`,
      model,
      input:     history,
      startTime: new Date(genStart),
      metadata:  { inputTokens: estimateTokens(inputText), iteration },
    });

    const stream = getAnthropicClient().messages.stream({
      model,
      max_tokens: maxTokensForModel(model),
      system: activeSystemPrompt,
      messages: history,
      ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
    });

    let textAccum = '';
    const toolBlocks = new Map<number, { id: string; name: string; inputAcc: string }>();
    let stopReason: string | null = null;
    let realInputTokens:  number | null = null;
    let realOutputTokens: number | null = null;

    try {
      for await (const event of stream) {
        if (event.type === 'message_start') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const u = (event as any).message?.usage;
          if (u && typeof u.input_tokens === 'number') realInputTokens = u.input_tokens;
        } else if (event.type === 'content_block_start') {
          if (event.content_block.type === 'tool_use') {
            toolBlocks.set(event.index, { id: event.content_block.id, name: event.content_block.name, inputAcc: '' });
          }
        } else if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta') {
            await onChunk(event.delta.text);
            textAccum += event.delta.text;
          } else if (event.delta.type === 'input_json_delta') {
            const tb = toolBlocks.get(event.index);
            if (tb) tb.inputAcc += event.delta.partial_json;
          }
        } else if (event.type === 'message_delta') {
          stopReason = event.delta.stop_reason ?? null;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const u = (event as any).usage;
          if (u && typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
        }
      }
    } catch (llmErr) {
      const llmErrMsg = llmErr instanceof Error ? llmErr.message : String(llmErr);
      const summary = `Anthropic error (${model}): ${llmErrMsg.slice(0, 180)}`;
      logger.error(summary, { model, agentId });
      logHive('llm_error', summary, agentId, { model, error: llmErrMsg }, activeRunId);
      generation?.end({ output: '[error]', metadata: { error: llmErrMsg } });
      if (ownsRun) endRun(activeRunId, { status: 'error', error_text: llmErrMsg });
      throw llmErr;
    }

    if (stopReason === 'tool_use' && toolBlocks.size > 0) {
      generation?.end({ output: '[tool_use]' });

      // Assistant message with text + tool_use content blocks
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const assistantContent: any[] = [];
      if (textAccum) assistantContent.push({ type: 'text', text: textAccum });
      for (const [, tb] of toolBlocks) {
        assistantContent.push({
          type:  'tool_use',
          id:    tb.id,
          name:  tb.name,
          input: (() => { try { return JSON.parse(tb.inputAcc || '{}'); } catch { return {}; } })(),
        });
      }
      history.push({ role: 'assistant', content: assistantContent as Anthropic.Messages.ContentBlockParam[] });

      // Execute tools and build tool_result user message
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      let duplicateFailDetected = false;
      const TOOL_ERROR_REMINDER = '\n\n[Error noted. Do NOT retry the same command with the same arguments — try a different approach or tell the user what failed.]';
      for (const [, tb] of toolBlocks) {
        logger.info('Executing tool call (Anthropic)', { name: tb.name });
        logHive('tool_start', `Tool call: ${tb.name}`, agentId, { tool: tb.name, args: tb.inputAcc.slice(0, 200) }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tb.name, toolCtx))
            ? await dispatchComposioTool(tb.name, tb.inputAcc, toolCtx)
            : await dispatchOpenAiTool(tb.name, tb.inputAcc, toolCtx);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `Tool error: ${tb.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tb.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        logToolSpan(trace, tb.name, tb.inputAcc, result, Date.now() - toolStart);
        logHive('tool_end', `Tool end: ${tb.name}`, agentId, { tool: tb.name, durationMs: Date.now() - toolStart }, activeRunId);
        const truncatedResult = result.length > MAX_TOOL_RESULT_CHARS
          ? result.slice(0, MAX_TOOL_RESULT_CHARS) + '\n[...truncated]'
          : result;
        const isError = isToolErrorResult(truncatedResult);
        const sig = `${tb.name}|${tb.inputAcc}`;
        if (isError) {
          if (failedToolSigs.has(sig)) {
            duplicateFailDetected = true;
            logger.warn('tool-loop (anthropic): duplicate failing call detected — breaking', { tool: tb.name });
            logHive('tool_loop_break', `Duplicate failing tool call: ${tb.name}`, agentId, { sig: sig.slice(0, 120) }, activeRunId);
          }
          failedToolSigs.add(sig);
        }
        toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: truncatedResult + (isError ? TOOL_ERROR_REMINDER : '') });
      }
      history.push({ role: 'user', content: toolResults });
      continueLoop = !duplicateFailDetected;

    } else if (textAccum && stopReason === 'max_tokens') {
      // Hit the token ceiling mid-response — stitch and continue
      generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
      continuedText += textAccum;
      history.push({ role: 'assistant', content: textAccum });
      history.push({ role: 'user', content: 'continue' });
      logger.debug('Anthropic hit max_tokens, continuing', { agentId, iteration });
      continueLoop = true;

    } else if (textAccum) {
      const fullText     = continuedText + textAccum;
      const outputTokens = estimateTokens(fullText);
      generation?.end({ output: fullText, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', fullText, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: fullText.length, agentId, outputTokens }, sessionId);
      logger.debug('Anthropic agent responded', { agentId, chars: fullText.length });
      logSpend({
        provider:      'anthropic',
        model_id:      model,
        input_tokens:  realInputTokens  ?? estimateTokens(inputText),
        output_tokens: realOutputTokens ?? outputTokens,
        agent_id:      agentId ?? null,
        session_id:    sessionId,
      });
      bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(inputText), realOutputTokens ?? outputTokens);
      if (!suppressUserMessage) ingestExchangeAsync({
        source:         'chat',
        agent_id:       agentId,
        agent_name:     agentRecord?.name,
        session_id:     sessionId,
        user_text:      userMessage,
        assistant_text: fullText,
      });
    } else {
      generation?.end({});
    }
  }

  if (trace) {
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant');
    const output = extractTextContent(lastAssistant?.content) ?? undefined;
    trace.update({ output, metadata: { iterations: iteration } });
  }

  if (ownsRun) {
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant');
    const finalText = extractTextContent(lastAssistant?.content);
    endRun(activeRunId, { status: 'done', final_output: finalText });
  }

  lf?.flushAsync().catch(() => {});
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
    return { role, text };
  });
}

function anthropicHistoryToTurns(history: Anthropic.Messages.MessageParam[]): HistoryTurn[] {
  return history.map(m => {
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      text = (m.content as any[]).map(b => (b?.type === 'text' ? b.text : '')).filter(Boolean).join('\n');
    }
    return { role: m.role as 'user' | 'assistant', text };
  });
}

/**
 * Grok/xAI rejects JSON Schema enum values that contain '/'.
 * Deep-clone the tool list and strip the `enum` constraint from any property
 * whose enum array includes at least one string value with '/'.
 * The model can still choose sensible values; it just isn't validated at the wire.
 */
function sanitizeToolSchemasForGrok(tools: ChatCompletionTool[]): ChatCompletionTool[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function scrubSchema(schema: any): any {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(scrubSchema);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k === 'enum' && Array.isArray(v) && v.some((e: unknown) => typeof e === 'string' && e.includes('/'))) {
        // Drop the enum constraint entirely — Grok can't handle '/' in values.
        continue;
      }
      out[k] = scrubSchema(v);
    }
    return out;
  }
  return tools.map(t => ({
    ...t,
    function: {
      ...t.function,
      parameters: scrubSchema(t.function.parameters),
    },
  }));
}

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
): Promise<void> {
  const turns = openAiHistoryToTurns(history);
  const plan  = await maybeCompactHistory({ history: turns, newUserText, agentId, agentName: agentName ?? null, sessionId: sessionId ?? null });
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
): Promise<void> {
  const turns = anthropicHistoryToTurns(history);
  const plan  = await maybeCompactHistory({ history: turns, newUserText, agentId, agentName: agentName ?? null, sessionId: sessionId ?? null });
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
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  // suppressUserMessage=true means the caller (chatStreamOpenAI fallback path) already
  // drained the inbox before the VoidAI call failed — don't drain a second time or the
  // model will see an empty inbox and the messages are permanently lost.
  if (agentRecord && !suppressUserMessage) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);

  // Append declared skills (tier-shaped — see skills/telemetry.ts).
  const skillsBlock = renderSkillsForAgent({
    agentSkills: agentRecord?.skills,
    agentId,
    sessionId,
    tier:        agentRecord?.model_tier,
  });
  if (skillsBlock) activeSystemPrompt += skillsBlock;

  // Pre-inject relevant long-term memories — critical for the Claude CLI
  // backend, which never sees our custom memory tools.
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;

  // Per-turn extra context (Discord ids etc.).
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

  const model = resolveAgentModel(agentRecord, userMessage, 'anthropic') || 'claude-sonnet-4-6';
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

  while (true) {
    try {
      textAccum = '';
      for await (const chunk of streamClaudeCliChat({
        prompt:       userMessage,
        systemPrompt: finalSystemPrompt,
        sessionId,
        model,
        agentId,
        execEnabled:  !!agentRecord?.exec_enabled,
        maxTurns:     null,   // unlimited — null/undefined both mean no cap
        onUsage:      (u) => {
          if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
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
      generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
      if (err instanceof ClaudeCliAuthError) {
        logger.error('Claude CLI auth failed — run `claude` to refresh credentials');
      }
      if (ownsRun) {
        endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
      }
      throw err;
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
  logSpend({
    provider:      'anthropic',
    model_id:      model,
    input_tokens:  realInputTokens  ?? estimateTokens(finalSystemPrompt + userMessage),
    output_tokens: realOutputTokens ?? estimateTokens(textAccum),
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(finalSystemPrompt + userMessage), realOutputTokens ?? estimateTokens(textAccum));
  // Always ingest regardless of suppressUserMessage — the flag only prevents a
  // duplicate DB write for the user message; the memory pipeline should always
  // see the completed exchange (the user message is already in the DB from the
  // chatStreamOpenAI path that invoked the fallback).
  ingestExchangeAsync({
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
    SkillForge.evaluate({
      sessionId,
      agentId,
      userText:      userMessage,
      assistantText: textAccum,
      toolCallCount: 0,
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
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const { streamCodexCliChat, CodexCliAuthError, CodexCliRateLimitError, CODEX_CHATGPT_MODELS } = await import('../providers/codex-cli');
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  if (agentRecord) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);
  const skillsBlock = renderSkillsForAgent({
    agentSkills: agentRecord?.skills,
    agentId,
    sessionId,
    tier:        agentRecord?.model_tier,
  });
  if (skillsBlock) activeSystemPrompt += skillsBlock;
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;
  // Per-turn extra context (Discord ids etc.).
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

  const configuredModel = agentRecord?.model;
  const isValidCodexModel = configuredModel && (CODEX_CHATGPT_MODELS as readonly string[]).includes(configuredModel);
  if (configuredModel && !isValidCodexModel) {
    logger.warn('chatStreamCodexCli: configured model not in Codex ChatGPT allowlist, falling back to gpt-5.5', { configured: configuredModel });
  }
  const model = isValidCodexModel ? configuredModel : 'gpt-5.5';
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

  try {
    for await (const chunk of streamCodexCliChat({
      prompt:       userMessage,
      systemPrompt: finalSystemPrompt,
      model,
      agentId,
      sessionId,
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
    if (err instanceof CodexCliAuthError) {
      logger.error('Codex CLI auth failed — run `codex login` to refresh credentials');
    } else if (err instanceof CodexCliRateLimitError) {
      logger.warn('Codex CLI rate-limited');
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
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(finalSystemPrompt + userMessage), realOutputTokens ?? estimateTokens(textAccum));
  if (!suppressUserMessage) ingestExchangeAsync({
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
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  if (agentRecord) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);
  const skillsBlock = renderSkillsForAgent({
    agentSkills: agentRecord?.skills,
    agentId,
    sessionId,
    tier:        agentRecord?.model_tier,
  });
  if (skillsBlock) activeSystemPrompt += skillsBlock;
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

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
  if (!suppressUserMessage) ingestExchangeAsync({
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
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  if (agentRecord) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);
  const skillsBlock = renderSkillsForAgent({
    agentSkills: agentRecord?.skills,
    agentId,
    sessionId,
    tier:        agentRecord?.model_tier,
  });
  if (skillsBlock) activeSystemPrompt += skillsBlock;
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

  const model = agentRecord?.model || config.antigravity.model;
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);
  const generation = trace?.generation({
    name:      'antigravity-cli-completion',
    model,
    input:     { systemPrompt: finalSystemPrompt, prompt: userMessage },
    startTime: new Date(),
  });

  let textAccum = '';

  try {
    for await (const chunk of streamAntigravityChat({
      prompt:       userMessage,
      systemPrompt: finalSystemPrompt,
      model,
      agentId,
      sessionId,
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

  if (!suppressUserMessage) history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  trace?.update({ output: textAccum });
  logSpend({
    provider:      'antigravity',
    model_id:      model,
    input_tokens:  estimateTokens(finalSystemPrompt + userMessage),
    output_tokens: estimateTokens(textAccum),
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, estimateTokens(finalSystemPrompt + userMessage), estimateTokens(textAccum));
  if (!suppressUserMessage) ingestExchangeAsync({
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
export interface ChatImageAttachment {
  url:        string;
  mime_type?: string;
  name?:      string;
}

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

  // Kick memory retrieval in parallel so it overlaps with routing / provider setup.
  prefetchMemoryContext({ query: userMessage, agentId, limit: 5 });

  // Reject stale agents on removed providers — don't silently fall through to OpenAI
  const DEPRECATED_PROVIDERS = ['gemini', 'gemini-api', 'kilo', 'kimi'] as const;
  if (agentRecord?.provider && (DEPRECATED_PROVIDERS as readonly string[]).includes(agentRecord.provider)) {
    throw new Error(`Provider '${agentRecord.provider}' has been removed. Re-assign this agent to a supported provider (e.g. 'antigravity').`);
  }
  // Pre-warm fire-and-forget: if this agent's last heartbeat is stale (or
  // they've never had one), kick a tiny ping in parallel with the chat call so
  // the MCP / provider connection is hot for the next turn.
  if (agentRecord) prewarmAgentAsync(agentRecord);
  if (agentRecord?.provider === 'anthropic') {
    // Anthropic + Codex paths default to preprocess (descriptions inlined upstream),
    // so any attachments still here are bonus — Anthropic API can take them but
    // we'd need to extend the path. For now, drop with a warning if present.
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on anthropic path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamAnthropic(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }
  if (agentRecord?.provider === 'codex') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on codex path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }
  if (agentRecord?.provider === 'antigravity') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on antigravity path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamAntigravityCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }
  if (agentRecord?.provider === 'opencode') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on opencode path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
    }
    return chatStreamOpencodeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }
  if (agentRecord?.provider === 'mcp') {
    if (attachments && attachments.length > 0) {
      logger.warn('chatStream: native attachments dropped on mcp path', { agentId, count: attachments.length });
    }
    // extraSystemContext is intentionally ignored — MCP-backed agents have no
    // local system prompt; their behavior is fully owned by the remote process.
    return chatStreamMcp(userMessage, sessionId, onChunk, agentRecord, onMeta, runId, signal);
  }
  return chatStreamOpenAI(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, suppressUserMessage);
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
      endRun(runId, { status: 'done', is_multi_agent: false, step_count: 1, final_output: finalText });
      return sessionId;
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
      await chatStream(
        ctx, stepSess,
        async (chunk) => {
          stepResult += chunk;
          await onMeta?.({ type: 'step_chunk', stepIndex: globalIdx, agentName: stepAgent.name, content: chunk });
        },
        stepAgent.system_prompt ?? '', stepAgent.id, undefined, undefined, undefined, runId, signal,
      );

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

export function clearHistory(sessionId: string, agentId?: string): void {
  if (agentId) {
    sessionHistories.delete(historyKey(sessionId, agentId));
    sessionHistoriesAnthropic.delete(historyKey(sessionId, agentId));
  } else {
    for (const key of sessionHistories.keys()) {
      if (key.startsWith(sessionId)) sessionHistories.delete(key);
    }
    for (const key of sessionHistoriesAnthropic.keys()) {
      if (key.startsWith(sessionId)) sessionHistoriesAnthropic.delete(key);
    }
  }
}

interface TextFormatToolCall {
  name: string;
  arguments: Record<string, unknown>;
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

/**
 * Parse text-format tool call invocations emitted by Ollama models that don't
 * produce structured tool_calls deltas in the OpenAI-compatible response.
 *
 * Supported formats:
 *  1. Gemma:    <tool_call>{"name":"fn","arguments":{…}}</tool_call>
 *  2. Mistral:  [TOOL_CALLS] [{"name":"fn","arguments":{…}}]
 *  3. MiniMax:  [TOOL_CALL]\n{tool => "fn", args => {…}}\n[/TOOL_CALL]
 *
 * Returns an empty array when the text doesn't match any known format.
 */
function parseOllamaTextToolCalls(text: string): TextFormatToolCall[] {
  const calls: TextFormatToolCall[] = [];

  // Format 1: <tool_call>…</tool_call> (Gemma 2/3/4, some Llama variants)
  const gemmaRe = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  let m: RegExpExecArray | null;
  while ((m = gemmaRe.exec(text)) !== null) {
    try {
      const p = JSON.parse(m[1]) as Record<string, unknown>;
      if (p && typeof p.name === 'string') {
        calls.push({
          name:      p.name,
          arguments: (p.arguments ?? p.args ?? {}) as Record<string, unknown>,
        });
      }
    } catch { /* malformed JSON — skip this call */ }
  }
  if (calls.length > 0) return calls;

  // Format 2: [TOOL_CALLS] [{…}] (Mistral / Hermes instruct)
  const hermesM = /\[TOOL_CALLS\]\s*(\[[\s\S]+?\])/i.exec(text);
  if (hermesM) {
    try {
      const arr = JSON.parse(hermesM[1]) as unknown[];
      for (const item of arr) {
        const p = item as Record<string, unknown>;
        if (p && typeof p.name === 'string') {
          calls.push({
            name:      p.name,
            arguments: (p.arguments ?? p.args ?? {}) as Record<string, unknown>,
          });
        }
      }
    } catch { /* malformed JSON — skip */ }
  }
  if (calls.length > 0) return calls;

  // Format 2b: bare JSON array — [{…}, {…}] (some LiteLLM/Claude outputs)
  if (/^\s*\[/.test(text)) {
    try {
      const arr = JSON.parse(text.trim()) as unknown[];
      for (const item of arr) {
        const p = item as Record<string, unknown>;
        if (p && typeof p.name === 'string') {
          calls.push({ name: p.name, arguments: (p.arguments ?? p.args ?? {}) as Record<string, unknown> });
        }
      }
    } catch { /* not a JSON array */ }
  }
  if (calls.length > 0) return calls;

  // Format 2c: bare JSON object — {"name":"fn","arguments":{…}} (LiteLLM proxying Claude Sonnet)
  if (/^\s*\{/.test(text)) {
    try {
      const p = JSON.parse(text.trim()) as Record<string, unknown>;
      if (p && typeof p.name === 'string') {
        calls.push({ name: p.name, arguments: (p.arguments ?? p.args ?? {}) as Record<string, unknown> });
      }
    } catch { /* not a JSON object */ }
  }
  if (calls.length > 0) return calls;

  // Format 3: [TOOL_CALL]\n{tool => "fn", args => {…}}\n[/TOOL_CALL]  (MiniMax)
  // Args content may be valid JSON, key:value pairs, or positional text lines.
  // Use brace-depth counting to find the true end of the args block without
  // being fooled by nested {} inside string values.
  const minimaxRe = /\[TOOL_CALL\]\s*([\s\S]*?)\s*\[\/TOOL_CALL\]/gi;
  while ((m = minimaxRe.exec(text)) !== null) {
    const block = m[1].trim();
    const nameM = /tool\s*=>\s*"([^"]+)"/.exec(block);
    if (!nameM) continue;
    const toolName = nameM[1];

    // Find the opening brace of the args value
    const argsIdx = block.indexOf('args =>');
    let args: Record<string, unknown> = {};
    if (argsIdx !== -1) {
      const braceOpen = block.indexOf('{', argsIdx + 7);
      if (braceOpen !== -1) {
        // Walk forward with brace depth counting, skipping over quoted strings
        // so that { or } inside a string value don't mis-count the depth.
        let depth = 1;
        let i = braceOpen + 1;
        let inString = false;
        while (i < block.length && depth > 0) {
          const ch = block[i];
          if (inString) {
            if (ch === '\\') { i += 2; continue; } // skip escaped char
            if (ch === '"') inString = false;
          } else {
            if (ch === '"') { inString = true; }
            else if (ch === '{') depth++;
            else if (ch === '}') depth--;
          }
          i++;
        }
        const argsContent = block.slice(braceOpen + 1, i - 1).trim();
        if (argsContent) {
          try {
            // Most MiniMax args are already valid JSON key-value pairs
            args = JSON.parse('{' + argsContent + '}') as Record<string, unknown>;
          } catch {
            // Positional (non-JSON) lines — extract as ordered string values.
            // Callers that need named params will get an empty object; the tool
            // will return a validation error the model can correct on retry.
            const lines = argsContent.split('\n').map(l => l.trim()).filter(Boolean);
            if (lines.length > 0) {
              // Best-effort: pass lines as `args` array so at least the values
              // reach the tool (run_skill_script accepts an `args` string[]).
              args = { args: lines };
            }
          }
        }
      }
    }
    calls.push({ name: toolName, arguments: args });
  }
  return calls;
}

function buildTextModeToolManifest(tools: ChatCompletionTool[]): string {
  const lines: string[] = [
    '\n\n## Tool Use — Text Mode',
    'You cannot use native function calling. To invoke a tool, output ONLY this on its own line:',
    '<tool_call>{"name":"tool_name","arguments":{...}}</tool_call>',
    'Rules: ONE call per response. Stop the instant you output the tag — do NOT continue with prose.',
    'Never batch calls. Never explain what you are about to call. Just output the tag and stop.',
    'After the result is returned, you may call another tool or give your final answer.',
    '',
    '### Available tools',
  ];
  for (const tool of tools) {
    const fn = tool.function;
    lines.push(`\n**${fn.name}**${fn.description ? ': ' + fn.description.split('\n')[0].slice(0, 120) : ''}`);
    if (fn.parameters && typeof fn.parameters === 'object') {
      lines.push(`Parameters: ${JSON.stringify(fn.parameters)}`);
    }
  }
  return lines.join('\n');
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

import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionAssistantMessageParam,
  ChatCompletionToolMessageParam,
} from 'openai/resources';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { getClient } from './openai-client';
import { getOpenRouterClient } from './openrouter-client';
import { getOllamaClient } from './ollama-client';
import { getAnthropicClient } from './anthropic-client';
import {
  streamClaudeCliChat,
  ClaudeCliRateLimitError,
  ClaudeCliAuthError,
} from '../providers/claude-cli';
import { ingestExchangeAsync } from '../memory/memory-pipeline';
import { prewarmAgentAsync } from '../system/heartbeat';
import { buildMemoryContextBlock } from '../memory/memory-tools';
import { buildSkillsBlock, parseAgentSkills, resolveEffectiveSkillNames } from '../skills/skill-loader';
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
import { logHive, getCrossSessionContext, getSharedCommsNotesContext } from '../system/hive-mind';
import { getLangfuse, createChatTrace, logToolSpan, estimateTokens } from '../system/langfuse';
import { type BackgroundTask } from '../system/background-tasks';
import { decomposeTask, mergeResults } from '../system/decomposer';
import { buildOpenAiTools, dispatchOpenAiTool } from '../tools/adapters/openai';
import { buildComposioOpenAiTools, dispatchComposioTool, isComposioTool } from '../tools/adapters/composio';
import type { ToolContext } from '../tools/context';
import { chatStreamMcp } from './mcp-backed-agent';
import { isAbortError } from '../system/stream-control';
import { onTaskStart, onTaskComplete } from '../system/archon-lifecycle';
import { supportsExplicitCache, buildCachedSystemBlocks } from '../system/prompt-cache';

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
  | { type: 'agent_notified_user'; fromName: string; kind: string; preview: string }
  | { type: 'error';           error: string }
  | { type: 'mcp_call_start'; server: string; tool: string }
  | { type: 'mcp_call_done';  server: string; tool: string; length: number };

// ── Dynamic system prompt builders ───────────────────────────────────────────

const AGENT_COMMS_GUIDANCE =
  '\n\n## Agent Communication Tools — USE THEM, DO NOT DESCRIBE THEM\n\n' +
  'You have tools for working with other agents and the user. CALL THEM immediately — never tell the user "you can do X" or "here is how to do X". Just do it.\n\n' +
  '`message_agent` — send a message to an agent and receive their response right now.\n' +
  '  → Use when: user asks you to "ask", "check with", "get a response from", "have X say", or "send a message to" an agent.\n\n' +
  '`assign_task_to_agent` — create a task for an agent (set execute_now=true to run it immediately).\n' +
  '  → Use when: user asks you to "assign", "delegate", "give a task to", or "have X do" something.\n\n' +
  '`notify_user` — send a notification directly to the human user (Oracle).\n' +
  '  → Use when: you need approval before doing something sensitive, have a question that requires user input,\n' +
  '    encounter a blocker that needs user attention, or need to reach the user when Discord is unavailable.\n' +
  '  → Set kind="question" for decisions, kind="alert" for urgent/blocking issues, kind="update" for progress reports.\n' +
  '  → This is your FALLBACK CHANNEL to contact the user — use it proactively when blocked or need clarification.\n\n' +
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

function buildOrchestratorPrompt(allAgents: AgentRecord[]): string {
  const specialists = allAgents.filter(
    a => a.status === 'active' && a.name !== 'Alfred' && !a.temporary,
  );
  const agentLines = specialists.length > 0
    ? specialists.map(a => `- @${a.name} — ${a.description ?? a.role}`).join('\n')
    : '(none currently active)';

  return (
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
    buildBrowserlessSection() +
    buildTaskSection('Alfred') +
    buildMemorySection() +
    buildArchonSection('Alfred', true) +
    buildAutoSubAgentSection()
  );
}

/**
 * Resolve the concrete model for an agent at chat time. Honors:
 *   - model_tier === 'pinned' (or unset) → agent.model
 *   - model_tier === 'auto'              → triage on the user's message
 *   - model_tier === 'low'|'mid'|'high'  → cheapest available in that tier
 * Returns the agent's pinned model as a final fallback.
 */
function resolveAgentModel(agent: AgentRecord | undefined, taskText: string, providerHint?: string): string {
  const provider = providerHint ?? agent?.provider ?? 'voidai';
  const defaultModel = provider === 'openrouter' ? config.openrouter.model
                     : provider === 'anthropic'  ? 'claude-sonnet-4-6'
                     : provider === 'gemini'     ? config.gemini.model
                     : provider === 'ollama'     ? config.ollama.model
                     : config.voidai.model;
  const fallback = agent?.model || defaultModel;
  if (!agent) return fallback;
  const tier = agent.model_tier ?? 'pinned';
  if (tier === 'pinned') return fallback;
  const result = pickModel({
    text:        taskText,
    provider,
    agentTier:   tier,
    pinnedModel: fallback,
  });
  return result.model ?? fallback;
}

function buildBrowserlessSection(): string {
  if (!config.browser.enabled) return '';
  return (
    '\n\n---\n## Browser tools (Browserless — hosted Chromium)\n' +
    'These tools use a real headless Chromium browser. Use them proactively — do NOT substitute web_search.\n' +
    '- `browserless_fetch`       — render a URL post-JS, return HTML + optional article text (use for reading any specific page)\n' +
    '- `browserless_screenshot`  — capture a full-page screenshot as base64 image (use when asked to "take a screenshot" or "show me what X looks like")\n' +
    '- `browserless_pdf`         — render a page to PDF (use for archiving or saving reports)\n' +
    '- `browserless_run_js`      — run arbitrary Puppeteer JS against a loaded page (use for complex DOM scraping)\n\n' +
    'Use for: screenshots, visual inspection, rendered page content, PDF archiving, SPA scraping.\n' +
    'Do NOT use web_search as a substitute — these tools give you the actual rendered page, not search results.'
  );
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

function buildTaskSection(agentName: string): string {
  return (
    '\n\n---\nTask management (MANDATORY — always follow this cycle):\n' +
    `- On every turn, FIRST call \`find_tasks(filter_by="assignee", filter_value="${agentName}")\` to check if you have assigned tasks.\n` +
    '- Also check \`find_tasks(filter_by="status", filter_value="todo")\` to see any unclaimed work.\n' +
    '- When you begin working on a task, immediately call \`manage_task("update", task_id="<id>", status="doing")\` to claim it.\n' +
    '- When your work on a task is complete, call \`manage_task("update", task_id="<id>", status="done")\`.\n' +
    '- If you produce output that needs review, use status="review" instead of "done".\n' +
    '- To create a new task (for yourself or another agent), call \`manage_task("create", title="...", assignee="<AgentName>", priority_level="medium")\`.\n' +
    '- NEVER ignore tasks assigned to you. NEVER complete a task without updating its status. This is how the team stays coordinated.'
  );
}

function buildTeamSection(currentAgentId: string, allAgents: AgentRecord[]): string {
  const currentAgent = allAgents.find(a => a.id === currentAgentId);
  const peers = allAgents.filter(
    a => a.status === 'active' && a.id !== currentAgentId && !a.temporary,
  );
  const teamSection = peers.length > 0
    ? '\n\n---\nActive team members (use `message_agent` to contact them directly):\n' +
      peers.map(a => `- @${a.name}${a.description ? ' — ' + a.description : ''}`).join('\n') +
      '\nDo NOT tell the user to contact agents themselves — call the tool and do it for them.'
    : '';
  return teamSection + buildBrowserlessSection() + buildTaskSection(currentAgent?.name ?? 'this agent') + buildMemorySection() + buildArchonSection(currentAgent?.name ?? 'this agent', false) + buildAutoSubAgentSection();
}

function buildAutoSubAgentSection(): string {
  return (
    '\n\n---\n## Auto Sub-Agent Delegation — MANDATORY\n\n' +
    '**When to delegate:**\n' +
    '- Tasks involve multiple independent operations\n' +
    '- Separate expertise domains are involved\n' +
    '- Context can be partitioned efficiently\n' +
    '- Work can execute in parallel\n\n' +
    '**Rules:**\n' +
    '- Do NOT perform large independent subtasks sequentially when they can be delegated in parallel.\n' +
    '  Call run_subtask multiple times in the SAME turn — one per independent component.\n' +
    '- Only you (the primary agent receiving the user\'s request) may spawn sub-agents.\n' +
    '  Sub-agents do not spawn further sub-agents.\n' +
    '- Your main response must be brief: state what you delegated and the task IDs.\n' +
    '  Sub-agents handle the work. You synthesize when they complete.\n\n' +
    '**Sub-agent output format:**\n' +
    'Sub-agents must return concise, structured output — NOT conversational explanations:\n' +
    '- Findings → bullet points or JSON\n' +
    '- Code changes → diffs or patches\n' +
    '- Analysis → structured summary\n' +
    '- Data → JSON or table\n' +
    'Only produce prose if the user explicitly requested an explanation.\n\n' +
    '**Delegation triggers (MUST use run_subtask):**\n' +
    '- "Research X and write Y" → parallel: research sub-agent + writing sub-agent\n' +
    '- "Analyze code and suggest improvements" → analysis sub-agent\n' +
    '- "Build a feature and document it" → parallel: coding sub-agent + docs sub-agent\n' +
    '- Any task with independent operations that don\'t need each other\'s output first'
  );
}

function buildArchonSection(agentName: string, isOrchestrator: boolean): string {
  const ragBlock =
    '\n\n---\n## Archon Knowledge Base — Research Before Implementation\n\n' +
    'Before writing any code or detailed implementation:\n' +
    '1. Call `mcp__archon__rag_search_knowledge_base` with a 2-5 keyword query relevant to the task\n' +
    '2. Call `mcp__archon__rag_search_code_examples` if you need patterns or working examples\n' +
    '3. Briefly note what you found — or confirm nothing was found — before proceeding\n\n' +
    'Skip only for conversational replies or simple factual questions with no implementation component.\n';

  const taskBlock =
    '\n## Archon Task Awareness\n\n' +
    `At the start of work, check tasks assigned to you: \`mcp__archon__find_tasks(filter_by="assignee", filter_value="${agentName}")\`\n` +
    '- When you begin a task: `mcp__archon__manage_task("update", task_id="<id>", status="doing")`\n' +
    '- When your work is ready for review: `mcp__archon__manage_task("update", task_id="<id>", status="review")`\n' +
    '- When a task is fully verified complete: `mcp__archon__manage_task("update", task_id="<id>", status="done")`\n';

  const orchestratorBlock = isOrchestrator
    ? '\n## Archon Task Orchestration\n\n' +
      'When decomposing a complex request, create Archon tasks for each specialist:\n' +
      '`mcp__archon__manage_task("create", title="...", assignee="<AgentName>", project_id="...")`\n\n' +
      'After specialists complete their work, verify the review queue before closing:\n' +
      '`mcp__archon__find_tasks(filter_by="status", filter_value="review")`\n'
    : '';

  return ragBlock + taskBlock + orchestratorBlock;
}

// ── History ──────────────────────────────────────────────────────────────────

// Keyed by "sessionId::agentId" so each agent has isolated context within a session
const sessionHistories = new Map<string, ChatCompletionMessageParam[]>();

// How many messages to load from DB when restoring a session after restart.
// Loading the full raw transcript can exceed context limits on long sessions.
const RESTORE_MAX_MESSAGES = 40;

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
    // Try to restore from DB if this is an existing session.
    // Cap at RESTORE_MAX_MESSAGES to avoid context-length failures on long sessions.
    const dbMessages = getSessionMessages(sessionId);
    if (dbMessages.length > 0) {
      const tail = dbMessages.length > RESTORE_MAX_MESSAGES
        ? dbMessages.slice(dbMessages.length - RESTORE_MAX_MESSAGES)
        : dbMessages;
      const restored: ChatCompletionMessageParam[] = [
        { role: 'system', content: systemPrompt },
      ];
      for (const m of tail) {
        if (m.role === 'user' || m.role === 'assistant') {
          restored.push({ role: m.role, content: m.content });
        }
      }
      sessionHistories.set(key, restored);
      logger.debug('Restored session history from DB', { sessionId, total: dbMessages.length, restored: tail.length });
    } else {
      sessionHistories.set(key, [{ role: 'system', content: systemPrompt }]);
    }
  }
  return sessionHistories.get(key)!;
}

// Anthropic history — keyed the same way as OpenAI history
const sessionHistoriesAnthropic = new Map<string, Anthropic.MessageParam[]>();

// Per-session post-turn compaction promise. Next turn awaits this before starting
// so compaction never races with live history writes.
const pendingCompaction = new Map<string, Promise<void>>();

function schedulePostTurnCompaction(key: string, fn: () => Promise<void>): void {
  if (pendingCompaction.has(key)) return; // one compaction at a time per session
  const p = fn()
    .catch(err => logger.warn('post-turn compaction failed', { error: (err as Error).message }))
    .finally(() => { pendingCompaction.delete(key); });
  pendingCompaction.set(key, p);
}

function getOrCreateAnthropicHistory(
  sessionId: string,
  agentId?: string,
): Anthropic.MessageParam[] {
  const key = historyKey(sessionId, agentId);
  if (!sessionHistoriesAnthropic.has(key)) {
    const dbMessages = getSessionMessages(sessionId);
    const tail = dbMessages.length > RESTORE_MAX_MESSAGES
      ? dbMessages.slice(dbMessages.length - RESTORE_MAX_MESSAGES)
      : dbMessages;
    const restored: Anthropic.MessageParam[] = [];
    for (const m of tail) {
      if (m.role === 'user') restored.push({ role: 'user', content: m.content });
      else if (m.role === 'assistant') restored.push({ role: 'assistant', content: m.content });
    }
    sessionHistoriesAnthropic.set(key, restored);
  }
  return sessionHistoriesAnthropic.get(key)!;
}


// ── Error classification ──────────────────────────────────────────────────────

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
  signal?: AbortSignal,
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
  const hKey = historyKey(sessionId, agentId);
  // Wait for any in-progress post-turn compaction before touching history
  const prevComp = pendingCompaction.get(hKey);
  if (prevComp) await prevComp;
  // Native multi-modal: when attachments are present, build a content array
  // with text + image_url blocks instead of a plain string. Saved-message
  // log still uses the text body (vision URLs aren't useful in transcripts).
  if (attachments && attachments.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const content: any[] = [];
    if (userMessage) content.push({ type: 'text', text: userMessage });
    for (const a of attachments) content.push({ type: 'image_url', image_url: { url: a.url } });
    history.push({ role: 'user', content });
  } else {
    history.push({ role: 'user', content: userMessage });
  }
  saveMessage(sessionId, 'user', userMessage);
  logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);

  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId, spawnDepth: agentRecord?.spawn_depth ?? 0 };
  // Match prior buildTools behavior: no tools at all when there's no active agent.
  const baseTools     = (agentRecord && agentRecord.status === 'active') ? buildOpenAiTools(toolCtx) : [];
  const composioTools = (agentRecord && agentRecord.status === 'active') ? await buildComposioOpenAiTools(toolCtx) : [];
  const tools = [...baseTools, ...composioTools];

  // Refresh team awareness so every agent sees the current live roster
  const allAgents = getAllAgents();
  if (agentRecord?.name === 'Alfred') {
    history[0] = { role: 'system', content: buildOrchestratorPrompt(allAgents) };
  } else if (agentRecord) {
    const base = agentRecord.system_prompt ?? systemPrompt;
    history[0] = { role: 'system', content: base + buildTeamSection(agentRecord.id, allAgents) };
  }

  // Append agent's declared skills (manual selection, no auto-routing).
  const skillsBlock = buildSkillsBlock(resolveEffectiveSkillNames(parseAgentSkills(agentRecord?.skills)));
  if (skillsBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + skillsBlock };
  }

  // Pre-inject relevant long-term memories into the system prompt.
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + memoryBlock };
  }

  // Cross-session Hive Mind awareness — shows this agent what it's doing in
  // other parallel sessions so it can answer status questions across channels.
  if (agentId) {
    const crossSessionBlock = getCrossSessionContext(agentId, sessionId);
    const sharedNotesBlock  = getSharedCommsNotesContext(agentId);
    const extra = (crossSessionBlock || '') + (sharedNotesBlock || '');
    if (extra && history[0] && typeof history[0].content === 'string') {
      history[0] = { role: 'system', content: history[0].content + extra };
    }
  }

  // Per-turn extra context (Discord ids, future channel-specific hints, etc.).
  // Appended LAST so it always wins — agents see this verbatim regardless of
  // their stored system_prompt or any of the dynamic blocks above.
  if (extraSystemContext && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + extraSystemContext };
  }

  const MAX_TOOL_ITERATIONS = 5;
  let iteration = 0;
  let continueLoop = true;
  let hadAnyToolCalls = false;
  let resolvedModel = config.voidai.model;

  const lf = getLangfuse();
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);

  while (continueLoop && iteration < MAX_TOOL_ITERATIONS) {
    iteration++;
    continueLoop = false;
    let hadToolCalls = false;

    const genStart = Date.now();
    // Estimate input tokens from history
    const inputTokens = history.reduce((sum, m) => sum + estimateTokens(typeof m.content === 'string' ? m.content : ''), 0);
    const generation = trace?.generation({
      name:      `completion-${iteration}`,
      model:     config.voidai.model,
      input:     history,
      startTime: new Date(genStart),
      metadata:  { inputTokens, iteration },
    });

    resolvedModel = resolveAgentModel(agentRecord, userMessage, 'voidai');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let stream: any;
    try {
      stream = await getClient().chat.completions.create({
        model:           resolvedModel,
        messages:        history,
        stream:          true,
        ...(tools.length > 0 ? { tools } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (llmErr) {
      const { action, httpStatus, requestId, message: llmErrMsg } = classifyApiError(llmErr);
      const summary = `VoidAI error${httpStatus ? ` HTTP ${httpStatus}` : ''} (${resolvedModel}): ${llmErrMsg.slice(0, 180)}`;
      logger.error(summary, { httpStatus, requestId, model: resolvedModel, agentId });
      logHive(action, `llm: ${ summary }`, agentId, { model: resolvedModel, httpStatus, requestId, error: llmErrMsg }, activeRunId);
      generation?.end({ output: '[error]', metadata: { error: llmErrMsg, httpStatus } });
      if (ownsRun) endRun(activeRunId, { status: 'error', error_text: llmErrMsg });
      if (iteration === 1) history.pop();
      throw llmErr;
    }
    let realInputTokens:  number | null = null;
    let realOutputTokens: number | null = null;

    let textAccum = '';
    // Accumulate tool call chunks: index → { id, name, args }
    const toolAcc: Record<number, { id: string; name: string; args: string }> = {};
    let finishReason: string | null = null;

    try {
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;

        const textDelta = choice?.delta?.content ?? '';
        if (textDelta) {
          await onChunk(textDelta);
          textAccum += textDelta;
        }

        const toolDeltas = choice?.delta?.tool_calls;
        if (toolDeltas) {
          for (const td of toolDeltas) {
            const idx = td.index ?? 0;
            if (!toolAcc[idx]) toolAcc[idx] = { id: '', name: '', args: '' };
            if (td.id) toolAcc[idx].id = td.id;
            if (td.function?.name) {
              const existing = toolAcc[idx].name;
              if (!existing) {
                toolAcc[idx].name = td.function.name;
              } else if (existing !== td.function.name) {
                const nextIdx = Math.max(...Object.keys(toolAcc).map(Number)) + 1;
                toolAcc[nextIdx] = { id: randomId(), name: td.function.name, args: '' };
              }
            }
            // Ollama models may return arguments as a plain object rather than a
            // JSON-encoded string. Normalise to string so the pipeline can JSON.parse().
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const argChunk: any = td.function?.arguments;
            if (argChunk !== undefined && argChunk !== null) {
              toolAcc[idx].args += typeof argChunk === 'string' ? argChunk : JSON.stringify(argChunk);
            }
          }
        }
      }
    } catch (streamErr) {
      if (isAbortError(streamErr)) {
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum });
        return;
      }
      throw streamErr;
    }

    if (finishReason === 'tool_calls' && Object.keys(toolAcc).length > 0) {
      generation?.end({ output: '[tool_calls]' });
      hadToolCalls = true;

      if (textAccum) {
        logHive('agent_thought', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum, iteration }, activeRunId, sessionId);
        logger.debug(`agent-thought: ${textAccum.slice(0, 200)}`);
      }

      const toolCalls = Object.values(toolAcc).map(tc => ({
        id:       tc.id || randomId(),
        type:     'function' as const,
        function: { name: tc.name, arguments: tc.args || '{}' },
      }));

      // Add assistant tool-call message to history
      const assistantMsg: ChatCompletionAssistantMessageParam = {
        role:       'assistant',
        content:    null,
        tool_calls: toolCalls,
      };
      history.push(assistantMsg);

      // Execute each tool and add results
      for (const tc of toolCalls) {
        logger.info('Executing tool call', { name: tc.function.name });
        logHive('tool_call', `tool: Tool call: ${tc.function.name}`, agentId, { tool: tc.function.name, args: tc.function.arguments }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tc.function.name, toolCtx))
            ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
            : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx, tc.id);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `tool: Tool error: ${tc.function.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tc.function.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        const toolDuration = Date.now() - toolStart;
        logHive('tool_result', `tool: Result: ${tc.function.name} (${toolDuration}ms)`, agentId, { tool: tc.function.name, result: result.slice(0, 2000), duration_ms: toolDuration, ok: !result.includes('"ok":false') }, activeRunId);
        logger.debug(`tool-result: ${tc.function.name}: ${result.slice(0, 200)}`);
        logToolSpan(trace, tc.function.name, tc.function.arguments, result, toolDuration);
        const toolMsg: ChatCompletionToolMessageParam = {
          role:         'tool',
          tool_call_id: tc.id,
          content:      result,
        };
        history.push(toolMsg);
      }

      hadAnyToolCalls = true;
      continueLoop = true; // get the LLM's synthesis of the tool results

    } else if (textAccum) {
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('Agent responded', { agentId, chars: textAccum.length });
      if (hadToolCalls) {
        logHive('agent_response', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum }, activeRunId, sessionId);
      }
      logSpend({
        provider:      'voidai',
        model_id:      resolvedModel,
        input_tokens:  realInputTokens  ?? inputTokens,
        output_tokens: realOutputTokens ?? outputTokens,
        agent_id:      agentId ?? null,
        session_id:    sessionId,
      });
      bumpRunTokens(activeRunId, realInputTokens ?? inputTokens, realOutputTokens ?? outputTokens);
      ingestExchangeAsync({
        source:         'chat',
        agent_id:       agentId,
        agent_name:     agentRecord?.name,
        session_id:     sessionId,
        user_text:      userMessage,
        assistant_text: textAccum,
      });
    } else {
      if (hadAnyToolCalls) {
        logger.warn('chatStream: LLM returned empty synthesis after tool calls', { agentId, iteration, finishReason });
      }
      generation?.end({});
    }
  }

  // Finalize trace with output
  if (trace) {
    const lastAssistant = history.filter(m => m.role === 'assistant').pop();
    trace.update({
      output: typeof lastAssistant?.content === 'string' ? lastAssistant.content : undefined,
      metadata: { iterations: iteration },
    });
  }

  if (ownsRun) {
    const lastAssistant = history.filter(m => m.role === 'assistant').pop();
    const finalText = typeof lastAssistant?.content === 'string' ? lastAssistant.content : null;
    endRun(activeRunId, { status: 'done', final_output: finalText });
  }

  // Schedule compaction for the next turn after this response is fully delivered.
  // Running it here (post-turn) means no silent delay before the agent replies.
  schedulePostTurnCompaction(hKey, () =>
    compactOpenAi(history, userMessage, agentId, _agentRecordForCompaction?.name, sessionId, resolvedModel)
  );

  // Non-blocking flush — don't await in hot path
  lf?.flushAsync().catch(() => {});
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
  signal?: AbortSignal,
): Promise<void> {
  if (config.claude.backend === 'claude-cli') {
    // Subscription auth path. No silent fallback to anthropic-api on failure.
    return chatStreamClaudeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, signal);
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
  const hKey = historyKey(sessionId, agentId);
  const prevComp = pendingCompaction.get(hKey);
  if (prevComp) await prevComp;

  // Guard: if history ends with tool_results (from a prior iteration that hit the
  // tool limit without generating a final text reply), the sequence is invalid for
  // the Anthropic API (two consecutive user messages).  Patch it with a sentinel
  // assistant message so the alternating user/assistant pattern is restored.
  const _lastHistMsg = history[history.length - 1];
  if (
    _lastHistMsg?.role === 'user' &&
    Array.isArray(_lastHistMsg.content) &&
    _lastHistMsg.content.length > 0 &&
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (_lastHistMsg.content[0] as any)?.type === 'tool_result'
  ) {
    history.push({ role: 'assistant', content: '[Tool call limit reached — ready for next instruction]' });
  }

  history.push({ role: 'user', content: userMessage });
  saveMessage(sessionId, 'user', userMessage);
  logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);

  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId, spawnDepth: agentRecord?.spawn_depth ?? 0 };
  const baseOpenAiTools = (agentRecord && agentRecord.status === 'active') ? buildOpenAiTools(toolCtx) : [];
  const composioTools   = (agentRecord && agentRecord.status === 'active') ? await buildComposioOpenAiTools(toolCtx) : [];
  const openAiTools = [...baseOpenAiTools, ...composioTools];
  const anthropicTools: Anthropic.Messages.Tool[] = openAiTools.map(t => ({
    name:         t.function.name,
    description:  t.function.description ?? '',
    input_schema: t.function.parameters as Anthropic.Messages.Tool.InputSchema,
  }));

  // Build stable system prompt (base + team + skills). This portion rarely
  // changes within a session and is eligible for Anthropic prompt caching.
  const allAgents = getAllAgents();
  let stableSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    stableSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    stableSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  const skillsBlock = buildSkillsBlock(resolveEffectiveSkillNames(parseAgentSkills(agentRecord?.skills)));
  if (skillsBlock) stableSystemPrompt += skillsBlock;

  // Dynamic context — changes every turn, never cached.
  const memoryBlock    = await buildMemoryContextBlock({ query: userMessage, agentId });
  const crossSession   = agentId ? getCrossSessionContext(agentId, sessionId) : '';
  const sharedComms    = agentId ? getSharedCommsNotesContext(agentId) : '';
  const dynamicContext = [memoryBlock, crossSession, sharedComms, extraSystemContext ?? ''].join('');

  const model = resolveAgentModel(agentRecord, userMessage, 'anthropic') || 'claude-sonnet-4-6';
  const lf     = getLangfuse();
  const trace  = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);

  const MAX_TOOL_ITERATIONS = 5;
  let iteration    = 0;
  let continueLoop = true;

  while (continueLoop && iteration < MAX_TOOL_ITERATIONS) {
    iteration++;
    continueLoop = false;
    let hadToolCalls = false;

    const genStart  = Date.now();
    const inputText = history.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('');
    const generation = trace?.generation({
      name:      `completion-${iteration}`,
      model,
      input:     history,
      startTime: new Date(genStart),
      metadata:  { inputTokens: estimateTokens(inputText), iteration },
    });

    const provider    = agentRecord?.provider ?? 'anthropic';
    const systemParam = supportsExplicitCache(provider, model)
      ? buildCachedSystemBlocks(stableSystemPrompt, dynamicContext)
      : stableSystemPrompt + dynamicContext;

    const stream = getAnthropicClient().messages.stream(
      {
        model,
        max_tokens: 8096,
        system: systemParam as string | Anthropic.Messages.TextBlockParam[],
        messages: history,
        ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
      },
      signal ? { signal } : undefined,
    );

    let textAccum = '';
    const toolBlocks = new Map<number, { id: string; name: string; inputAcc: string }>();
    let stopReason: string | null = null;
    let realInputTokens:   number | null = null;
    let realOutputTokens:  number | null = null;
    let cacheReadTokens:   number | null = null;
    let cacheWriteTokens:  number | null = null;

    try {
      for await (const event of stream) {
        if (event.type === 'message_start') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const u = (event as any).message?.usage;
          if (u && typeof u.input_tokens === 'number')                  realInputTokens  = u.input_tokens;
          if (u && typeof u.cache_read_input_tokens === 'number')       cacheReadTokens  = u.cache_read_input_tokens;
          if (u && typeof u.cache_creation_input_tokens === 'number')   cacheWriteTokens = u.cache_creation_input_tokens;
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
      if (isAbortError(llmErr)) {
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum });
        return;
      }
      const llmErrMsg = llmErr instanceof Error ? llmErr.message : String(llmErr);
      const summary = `Anthropic error (${model}): ${llmErrMsg.slice(0, 180)}`;
      logger.error(summary, { model, agentId });
      logHive('llm_error', `llm: ${ summary }`, agentId, { model, error: llmErrMsg }, activeRunId);
      generation?.end({ output: '[error]', metadata: { error: llmErrMsg } });
      if (ownsRun) endRun(activeRunId, { status: 'error', error_text: llmErrMsg });
      if (iteration === 1) history.pop();
      throw llmErr;
    }

    if (stopReason === 'tool_use' && toolBlocks.size > 0) {
      generation?.end({ output: '[tool_use]' });
      hadToolCalls = true;

      if (textAccum) {
        logHive('agent_thought', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum, iteration }, activeRunId, sessionId);
        logger.debug(`agent-thought: ${textAccum.slice(0, 200)}`);
      }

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
      for (const [, tb] of toolBlocks) {
        logger.info('Executing tool call (Anthropic)', { name: tb.name });
        logHive('tool_call', `tool: Tool call: ${tb.name}`, agentId, { tool: tb.name, args: tb.inputAcc }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tb.name, toolCtx))
            ? await dispatchComposioTool(tb.name, tb.inputAcc, toolCtx)
            : await dispatchOpenAiTool(tb.name, tb.inputAcc, toolCtx, tb.id);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `tool: Tool error: ${tb.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tb.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        const toolDuration = Date.now() - toolStart;
        logHive('tool_result', `tool: Result: ${tb.name} (${toolDuration}ms)`, agentId, { tool: tb.name, result: result.slice(0, 2000), duration_ms: toolDuration, ok: !result.includes('"ok":false') }, activeRunId);
        logger.debug(`tool-result: ${tb.name}: ${result.slice(0, 200)}`);
        logToolSpan(trace, tb.name, tb.inputAcc, result, toolDuration);
        toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: result });
      }
      history.push({ role: 'user', content: toolResults });
      continueLoop = true;

    } else if (textAccum) {
      // Detect provider error surfaced as reply text (same pattern as Codex CLI).
      if (/^\s*\[An error occurred\.\s*Reference:/i.test(textAccum)) {
        if (ownsRun) endRun(activeRunId, { status: 'error', error_text: textAccum.trim() });
        logger.error('chatStreamAnthropic: provider returned error text as reply', { agentId, model, text: textAccum.trim().slice(0, 200) });
        throw new Error(textAccum.trim().slice(0, 400));
      }
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      if (cacheReadTokens !== null || cacheWriteTokens !== null) {
        logAnalytics('cache_hit', {
          model,
          agentId,
          cache_read_tokens:   cacheReadTokens  ?? 0,
          cache_write_tokens:  cacheWriteTokens ?? 0,
        }, sessionId);
      }
      logger.debug('Anthropic agent responded', { agentId, chars: textAccum.length });
      if (hadToolCalls) {
        logHive('agent_response', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum }, activeRunId, sessionId);
      }
      logSpend({
        provider:      'anthropic',
        model_id:      model,
        input_tokens:  realInputTokens  ?? estimateTokens(inputText),
        output_tokens: realOutputTokens ?? outputTokens,
        agent_id:      agentId ?? null,
        session_id:    sessionId,
      });
      bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(inputText), realOutputTokens ?? outputTokens);
      ingestExchangeAsync({
        source:         'chat',
        agent_id:       agentId,
        agent_name:     agentRecord?.name,
        session_id:     sessionId,
        user_text:      userMessage,
        assistant_text: textAccum,
      });
    } else {
      generation?.end({});
    }
  }

  // If the loop exited while history ends with tool_results (max iterations reached
  // mid-tool-loop), push a synthetic assistant reply so the next turn is valid.
  const _postLoopLast = history[history.length - 1];
  if (
    _postLoopLast?.role === 'user' &&
    Array.isArray(_postLoopLast.content) &&
    _postLoopLast.content.length > 0 &&
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (_postLoopLast.content[0] as any)?.type === 'tool_result'
  ) {
    const sentinel = 'I reached the tool call limit for this turn. Please send your next instruction and I will continue.';
    await onChunk('\n\n' + sentinel);
    history.push({ role: 'assistant', content: sentinel });
    saveMessage(sessionId, 'assistant', sentinel, agentId);
    logHive('agent_response', `agent: ${ sentinel }`, agentId, { text: sentinel, reason: 'tool_iteration_limit' }, activeRunId, sessionId);
  }

  if (trace) {
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant');
    const output = typeof lastAssistant?.content === 'string' ? lastAssistant.content : undefined;
    trace.update({ output, metadata: { iterations: iteration } });
  }

  if (ownsRun) {
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant');
    const finalText = typeof lastAssistant?.content === 'string' ? lastAssistant.content : null;
    endRun(activeRunId, { status: 'done', final_output: finalText });
  }

  schedulePostTurnCompaction(hKey, () =>
    compactAnthropic(history, userMessage, agentId, _agentRecordForCompaction?.name, sessionId, model)
  );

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
  model?: string,
): Promise<void> {
  const turns = openAiHistoryToTurns(history);
  const plan  = await maybeCompactHistory({ history: turns, newUserText, agentId, agentName: agentName ?? null, sessionId: sessionId ?? null, model });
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
  model?: string,
): Promise<void> {
  const turns = anthropicHistoryToTurns(history);
  const plan  = await maybeCompactHistory({ history: turns, newUserText, agentId, agentName: agentName ?? null, sessionId: sessionId ?? null, model });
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
  const hKey = historyKey(sessionId, agentId);
  const prevComp = pendingCompaction.get(hKey);
  if (prevComp) await prevComp;
  saveMessage(sessionId, 'user', userMessage);
  logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }

  // Append declared skills.
  const skillsBlock = buildSkillsBlock(resolveEffectiveSkillNames(parseAgentSkills(agentRecord?.skills)));
  if (skillsBlock) activeSystemPrompt += skillsBlock;

  // Pre-inject relevant long-term memories — critical for the Claude CLI
  // backend, which never sees our custom memory tools.
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;

  if (agentId) activeSystemPrompt += getCrossSessionContext(agentId, sessionId);
  if (agentId) activeSystemPrompt += getSharedCommsNotesContext(agentId);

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
    if (signal?.aborted) { if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum }); return; }
    try {
      textAccum = '';
      for await (const chunk of streamClaudeCliChat({
        prompt:       userMessage,
        systemPrompt: finalSystemPrompt,
        sessionId,
        model,
        agentId,
        execEnabled:  !!agentRecord?.exec_enabled,
        onUsage:      (u) => {
          if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
          if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
        },
      })) {
        if (signal?.aborted) break;
        await onChunk(chunk);
        textAccum += chunk;
      }
      if (signal?.aborted) { if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum }); return; }
      break;
    } catch (err) {
      if (isAbortError(err)) { if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum }); return; }
      if (err instanceof ClaudeCliRateLimitError && attempt < maxRetries) {
        const delay = baseMs * Math.pow(2, attempt);
        attempt++;
        logger.warn('Claude CLI 429 — backing off', { attempt, delayMs: delay });
        try {
          logHive('claude_cli_throttled', 'llm: Claude CLI 429, retrying with backoff', agentId, {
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
      logHive('llm_error', `llm: Claude CLI error: ${(err as Error).message.slice(0, 120)}`, agentId, { error: (err as Error).message }, activeRunId);
      if (err instanceof ClaudeCliAuthError) {
        logger.error('Claude CLI auth failed — run `claude` to refresh credentials');
      }
      if (ownsRun) {
        endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
      }
      throw err;
    }
  }

  history.push({ role: 'user',      content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  trace?.update({ output: textAccum });
  logSpend({
    provider:      'claude-cli',
    model_id:      model,
    input_tokens:  realInputTokens  ?? estimateTokens(finalSystemPrompt + userMessage),
    output_tokens: realOutputTokens ?? estimateTokens(textAccum),
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(finalSystemPrompt + userMessage), realOutputTokens ?? estimateTokens(textAccum));
  logHive('agent_response', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum }, activeRunId);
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

  schedulePostTurnCompaction(hKey, () =>
    compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId, agentRecord?.model ?? undefined)
  );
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
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const { streamCodexCliChat, CodexCliAuthError, CodexCliRateLimitError } = await import('../providers/codex-cli');
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const hKey = historyKey(sessionId, agentId);
  const prevComp = pendingCompaction.get(hKey);
  if (prevComp) await prevComp;
  saveMessage(sessionId, 'user', userMessage);
  logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  const skillsBlock = buildSkillsBlock(resolveEffectiveSkillNames(parseAgentSkills(agentRecord?.skills)));
  if (skillsBlock) activeSystemPrompt += skillsBlock;
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  if (agentId) activeSystemPrompt += getCrossSessionContext(agentId, sessionId);
  if (agentId) activeSystemPrompt += getSharedCommsNotesContext(agentId);
  // Per-turn extra context (Discord ids etc.).
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

  const model = resolveAgentModel(agentRecord, userMessage, 'codex') || 'gpt-5.5';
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
      runId: activeRunId,
      onUsage: (u) => {
        if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
        if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
      },
    })) {
      if (signal?.aborted) break;
      await onChunk(chunk);
      textAccum += chunk;
    }
    if (signal?.aborted) { if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum }); return; }
  } catch (err) {
    if (isAbortError(err)) { if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum }); return; }
    generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
    logHive('llm_error', `llm: Codex CLI error: ${(err as Error).message.slice(0, 120)}`, agentId, { error: (err as Error).message }, activeRunId);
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

  // Codex sometimes surfaces API/service errors as agent_message text instead
  // of throwing — detect the pattern and surface it as a real failure so it
  // doesn't get persisted as a valid assistant reply.
  if (/^\s*\[An error occurred\.\s*Reference:/i.test(textAccum)) {
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: textAccum.trim() });
    logger.error('chatStreamCodexCli: provider returned error text as reply', { sessionId, agentId, text: textAccum.trim().slice(0, 200) });
    throw new Error(textAccum.trim().slice(0, 400));
  }

  history.push({ role: 'user',      content: userMessage });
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
  logHive('agent_response', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum }, activeRunId);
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

  schedulePostTurnCompaction(hKey, () =>
    compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId, agentRecord?.model ?? undefined)
  );
}

// ── Gemini CLI streaming (Google account auth via local `gemini` binary) ────

async function chatStreamGeminiCli(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  _onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  signal?: AbortSignal,
): Promise<void> {
  const ownsRun = !runId;
  const activeRunId = runId ?? startRun({
    origin:            'chat',
    sessionId,
    initiatingAgentId: agentId,
    userMessage,
  });
  const { streamGeminiCliChat, GeminiCliAuthError, GeminiCliRateLimitError } = await import('../providers/gemini-cli');
  const history = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const hKey = historyKey(sessionId, agentId);
  const prevComp = pendingCompaction.get(hKey);
  if (prevComp) await prevComp;
  saveMessage(sessionId, 'user', userMessage);
  logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  const skillsBlock = buildSkillsBlock(resolveEffectiveSkillNames(parseAgentSkills(agentRecord?.skills)));
  if (skillsBlock) activeSystemPrompt += skillsBlock;
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  if (agentId) activeSystemPrompt += getCrossSessionContext(agentId, sessionId);
  if (agentId) activeSystemPrompt += getSharedCommsNotesContext(agentId);
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

  const model = resolveAgentModel(agentRecord, userMessage, 'gemini') || config.gemini.model;
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);
  const generation = trace?.generation({
    name: 'gemini-cli-completion',
    model,
    input: { systemPrompt: finalSystemPrompt, prompt: userMessage },
    startTime: new Date(),
  });

  let textAccum = '';
  let realInputTokens: number | null = null;
  let realOutputTokens: number | null = null;

  try {
    for await (const chunk of streamGeminiCliChat({
      prompt:       userMessage,
      systemPrompt: finalSystemPrompt,
      model,
      agentId,
      sessionId,
      runId: activeRunId,
      onUsage: (u) => {
        if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
        if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
      },
      onToolActivity: async (toolName, phase) => {
        if (!_onMeta) return;
        try {
          if (phase === 'start') {
            await _onMeta({ type: 'mcp_call_start', server: 'gemini', tool: toolName });
          } else {
            await _onMeta({ type: 'mcp_call_done', server: 'gemini', tool: toolName, length: 0 });
          }
        } catch { /* stream may be gone */ }
      },
    })) {
      if (signal?.aborted) break;
      await onChunk(chunk);
      textAccum += chunk;
    }
    if (signal?.aborted) { if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum }); return; }
  } catch (err) {
    if (isAbortError(err)) { if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum }); return; }
    generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
    logHive('llm_error', `llm: Gemini CLI error: ${(err as Error).message.slice(0, 120)}`, agentId, { error: (err as Error).message }, activeRunId);
    if (err instanceof GeminiCliAuthError) {
      logger.error('Gemini CLI auth failed — run `gemini` to refresh credentials');
    } else if (err instanceof GeminiCliRateLimitError) {
      logger.warn('Gemini CLI rate-limited');
    }
    if (ownsRun) {
      endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
    }
    throw err;
  }

  history.push({ role: 'user',      content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { outputTokens: estimateTokens(textAccum) } });
  trace?.update({ output: textAccum });
  logSpend({
    provider:      'gemini',
    model_id:      model,
    input_tokens:  realInputTokens  ?? estimateTokens(finalSystemPrompt + userMessage),
    output_tokens: realOutputTokens ?? estimateTokens(textAccum),
    agent_id:      agentId ?? null,
    session_id:    sessionId,
  });
  bumpRunTokens(activeRunId, realInputTokens ?? estimateTokens(finalSystemPrompt + userMessage), realOutputTokens ?? estimateTokens(textAccum));
  logHive('agent_response', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum }, activeRunId);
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

  schedulePostTurnCompaction(hKey, () =>
    compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId, agentRecord?.model ?? undefined)
  );
}

// ── OpenRouter streaming (OpenAI-compatible multi-model routing proxy) ───────

async function chatStreamOpenRouter(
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
  const hKey = historyKey(sessionId, agentId);
  // Wait for any in-progress post-turn compaction before touching history
  const prevComp = pendingCompaction.get(hKey);
  if (prevComp) await prevComp;
  // Native multi-modal: when attachments are present, build a content array
  if (attachments && attachments.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const content: any[] = [];
    if (userMessage) content.push({ type: 'text', text: userMessage });
    for (const a of attachments) content.push({ type: 'image_url', image_url: { url: a.url } });
    history.push({ role: 'user', content });
  } else {
    history.push({ role: 'user', content: userMessage });
  }
  saveMessage(sessionId, 'user', userMessage);
  logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);

  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId, spawnDepth: agentRecord?.spawn_depth ?? 0 };
  const baseTools     = (agentRecord && agentRecord.status === 'active') ? buildOpenAiTools(toolCtx) : [];
  const composioTools = (agentRecord && agentRecord.status === 'active') ? await buildComposioOpenAiTools(toolCtx) : [];
  const tools = [...baseTools, ...composioTools];

  // Refresh team awareness
  const allAgents = getAllAgents();
  if (agentRecord?.name === 'Alfred') {
    history[0] = { role: 'system', content: buildOrchestratorPrompt(allAgents) };
  } else if (agentRecord) {
    const base = agentRecord.system_prompt ?? systemPrompt;
    history[0] = { role: 'system', content: base + buildTeamSection(agentRecord.id, allAgents) };
  }

  // Append agent's declared skills
  const skillsBlock = buildSkillsBlock(resolveEffectiveSkillNames(parseAgentSkills(agentRecord?.skills)));
  if (skillsBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + skillsBlock };
  }

  // Pre-inject relevant long-term memories
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + memoryBlock };
  }

  // Cross-session Hive Mind awareness
  if (agentId) {
    const crossSessionBlock = getCrossSessionContext(agentId, sessionId);
    const sharedNotesBlock  = getSharedCommsNotesContext(agentId);
    const extra = (crossSessionBlock || '') + (sharedNotesBlock || '');
    if (extra && history[0] && typeof history[0].content === 'string') {
      history[0] = { role: 'system', content: history[0].content + extra };
    }
  }

  // Per-turn extra context
  if (extraSystemContext && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + extraSystemContext };
  }

  const MAX_TOOL_ITERATIONS = 5;
  let iteration = 0;
  let continueLoop = true;
  let resolvedModel = config.openrouter.model;

  const lf = getLangfuse();
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);

  while (continueLoop && iteration < MAX_TOOL_ITERATIONS) {
    iteration++;
    continueLoop = false;
    let hadToolCalls = false;

    const genStart = Date.now();
    const inputTokens = history.reduce((sum, m) => sum + estimateTokens(typeof m.content === 'string' ? m.content : ''), 0);
    resolvedModel = resolveAgentModel(agentRecord, userMessage, 'openrouter');
    const generation = trace?.generation({
      name:      `completion-${iteration}`,
      model:     resolvedModel,
      input:     history,
      startTime: new Date(genStart),
      metadata:  { inputTokens, iteration },
    });
    
    // Detect if this is a reasoning model that needs the reasoning parameter enabled
    // OpenRouter reasoning models include: gpt-oss-*, deepseek-r1, o1, o3, etc.
    const isReasoningModel = /(-oss-|deepseek.*r1|\/o1|\/o3|\/o4|thinking)/i.test(resolvedModel);
    
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let stream: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const requestBody: any = {
        model:           resolvedModel,
        messages:        history,
        stream:          true,
        ...(tools.length > 0 ? { tools } : {}),
      };
      
      // Add reasoning support for compatible models
      if (isReasoningModel) {
        requestBody.reasoning = { enabled: true };
      }
      
      stream = await getOpenRouterClient().chat.completions.create({
        ...requestBody,
        ...(signal ? { signal } : {}),
      });
    } catch (llmErr) {
      const { action, httpStatus, requestId, message: llmErrMsg } = classifyApiError(llmErr);
      const summary = `OpenRouter error${httpStatus ? ` HTTP ${httpStatus}` : ''} (${resolvedModel}): ${llmErrMsg.slice(0, 180)}`;
      logger.error(summary, { httpStatus, requestId, model: resolvedModel, agentId });
      logHive(action, `llm: ${ summary }`, agentId, { model: resolvedModel, httpStatus, requestId, error: llmErrMsg }, activeRunId);
      generation?.end({ output: '[error]', metadata: { error: llmErrMsg, httpStatus } });
      if (ownsRun) endRun(activeRunId, { status: 'error', error_text: llmErrMsg });
      throw llmErr;
    }
    let realInputTokens:  number | null = null;
    let realOutputTokens: number | null = null;

    let textAccum = '';
    const toolAcc: Record<number, { id: string; name: string; args: string }> = {};
    let finishReason: string | null = null;

    try {
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;

        const textDelta = choice?.delta?.content ?? '';
        if (textDelta) {
          await onChunk(textDelta);
          textAccum += textDelta;
        }

        const toolDeltas = choice?.delta?.tool_calls;
        if (toolDeltas) {
          for (const td of toolDeltas) {
            const idx = td.index ?? 0;
            if (!toolAcc[idx]) toolAcc[idx] = { id: '', name: '', args: '' };
            if (td.id) toolAcc[idx].id = td.id;
            if (td.function?.name) {
              const existing = toolAcc[idx].name;
              if (!existing) {
                toolAcc[idx].name = td.function.name;
              } else if (existing !== td.function.name) {
                const nextIdx = Math.max(...Object.keys(toolAcc).map(Number)) + 1;
                toolAcc[nextIdx] = { id: randomId(), name: td.function.name, args: '' };
              }
            }
            // Ollama models may return arguments as a plain object rather than a
            // JSON-encoded string. Normalise to string so the pipeline can JSON.parse().
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const argChunk: any = td.function?.arguments;
            if (argChunk !== undefined && argChunk !== null) {
              toolAcc[idx].args += typeof argChunk === 'string' ? argChunk : JSON.stringify(argChunk);
            }
          }
        }
      }
    } catch (streamErr) {
      if (isAbortError(streamErr)) {
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum });
        return;
      }
      throw streamErr;
    }

    if (finishReason === 'tool_calls' && Object.keys(toolAcc).length > 0) {
      generation?.end({ output: '[tool_calls]' });
      hadToolCalls = true;

      if (textAccum) {
        logHive('agent_thought', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum, iteration }, activeRunId, sessionId);
        logger.debug(`agent-thought: ${textAccum.slice(0, 200)}`);
      }

      const toolCalls = Object.values(toolAcc).map(tc => ({
        id:       tc.id || randomId(),
        type:     'function' as const,
        function: { name: tc.name, arguments: tc.args || '{}' },
      }));

      const assistantMsg: ChatCompletionAssistantMessageParam = {
        role:       'assistant',
        content:    null,
        tool_calls: toolCalls,
      };
      history.push(assistantMsg);

      for (const tc of toolCalls) {
        logger.info('Executing tool call (OpenRouter)', { name: tc.function.name });
        logHive('tool_call', `tool: Tool call: ${tc.function.name}`, agentId, { tool: tc.function.name, args: tc.function.arguments }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tc.function.name, toolCtx))
            ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
            : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx, tc.id);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `tool: Tool error: ${tc.function.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tc.function.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        const toolDuration = Date.now() - toolStart;
        logHive('tool_result', `tool: Result: ${tc.function.name} (${toolDuration}ms)`, agentId, { tool: tc.function.name, result: result.slice(0, 2000), duration_ms: toolDuration, ok: !result.includes('"ok":false') }, activeRunId);
        logger.debug(`tool-result: ${tc.function.name}: ${result.slice(0, 200)}`);
        logToolSpan(trace, tc.function.name, tc.function.arguments, result, toolDuration);
        const toolMsg: ChatCompletionToolMessageParam = {
          role:         'tool',
          tool_call_id: tc.id,
          content:      result,
        };
        history.push(toolMsg);
      }

      continueLoop = true;

    } else if (textAccum) {
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('OpenRouter agent responded', { agentId, chars: textAccum.length });
      if (hadToolCalls) {
        logHive('agent_response', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum }, activeRunId, sessionId);
      }
      logSpend({
        provider:      'openrouter',
        model_id:      resolvedModel,
        input_tokens:  realInputTokens  ?? inputTokens,
        output_tokens: realOutputTokens ?? outputTokens,
        agent_id:      agentId ?? null,
        session_id:    sessionId,
      });
      bumpRunTokens(activeRunId, realInputTokens ?? inputTokens, realOutputTokens ?? outputTokens);
      ingestExchangeAsync({
        source:         'chat',
        agent_id:       agentId,
        agent_name:     agentRecord?.name,
        session_id:     sessionId,
        user_text:      userMessage,
        assistant_text: textAccum,
      });
    } else {
      generation?.end({});
    }
  }

  if (trace) {
    const lastAssistant = history.filter(m => m.role === 'assistant').pop();
    trace.update({
      output: typeof lastAssistant?.content === 'string' ? lastAssistant.content : undefined,
      metadata: { iterations: iteration },
    });
  }

  if (ownsRun) {
    const lastAssistant = history.filter(m => m.role === 'assistant').pop();
    const finalText = typeof lastAssistant?.content === 'string' ? lastAssistant.content : null;
    endRun(activeRunId, { status: 'done', final_output: finalText });
  }

  schedulePostTurnCompaction(hKey, () =>
    compactOpenAi(history, userMessage, agentId, _agentRecordForCompaction?.name, sessionId, resolvedModel)
  );

  lf?.flushAsync().catch(() => {});
}

async function chatStreamOllama(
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
  const hKey = historyKey(sessionId, agentId);
  const prevComp = pendingCompaction.get(hKey);
  if (prevComp) await prevComp;

  if (attachments && attachments.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const content: any[] = [];
    if (userMessage) content.push({ type: 'text', text: userMessage });
    for (const a of attachments) content.push({ type: 'image_url', image_url: { url: a.url } });
    history.push({ role: 'user', content });
  } else {
    history.push({ role: 'user', content: userMessage });
  }
  saveMessage(sessionId, 'user', userMessage);
  logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);

  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId, spawnDepth: agentRecord?.spawn_depth ?? 0 };
  const baseTools     = (agentRecord && agentRecord.status === 'active') ? buildOpenAiTools(toolCtx) : [];
  const composioTools = (agentRecord && agentRecord.status === 'active') ? await buildComposioOpenAiTools(toolCtx) : [];
  const tools = [...baseTools, ...composioTools];

  const allAgents = getAllAgents();
  if (agentRecord?.name === 'Alfred') {
    history[0] = { role: 'system', content: buildOrchestratorPrompt(allAgents) };
  } else if (agentRecord) {
    const base = agentRecord.system_prompt ?? systemPrompt;
    history[0] = { role: 'system', content: base + buildTeamSection(agentRecord.id, allAgents) };
  }

  const skillsBlock = buildSkillsBlock(resolveEffectiveSkillNames(parseAgentSkills(agentRecord?.skills)));
  if (skillsBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + skillsBlock };
  }

  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + memoryBlock };
  }

  if (agentId) {
    const crossSessionBlock = getCrossSessionContext(agentId, sessionId);
    const sharedNotesBlock  = getSharedCommsNotesContext(agentId);
    const extra = (crossSessionBlock || '') + (sharedNotesBlock || '');
    if (extra && history[0] && typeof history[0].content === 'string') {
      history[0] = { role: 'system', content: history[0].content + extra };
    }
  }

  if (extraSystemContext && history[0] && typeof history[0].content === 'string') {
    history[0] = { role: 'system', content: history[0].content + extraSystemContext };
  }

  const MAX_TOOL_ITERATIONS = 5;
  let iteration = 0;
  let continueLoop = true;
  let resolvedModel = config.ollama.model;

  const lf = getLangfuse();
  const trace = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);

  while (continueLoop && iteration < MAX_TOOL_ITERATIONS) {
    iteration++;
    continueLoop = false;
    let hadToolCalls = false;
    let historyCheckpoint: number | undefined;

    const genStart = Date.now();
    const inputTokens = history.reduce((sum, m) => sum + estimateTokens(typeof m.content === 'string' ? m.content : ''), 0);
    resolvedModel = resolveAgentModel(agentRecord, userMessage, 'ollama');
    const generation = trace?.generation({
      name:      `completion-${iteration}`,
      model:     resolvedModel,
      input:     history,
      startTime: new Date(genStart),
      metadata:  { inputTokens, iteration },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let stream: any;
    logger.debug('Ollama create', { model: resolvedModel, tools: tools.length, toolNames: tools.slice(0, 5).map(t => t.function.name), historyLen: history.length, iteration });
    try {
      stream = await getOllamaClient().chat.completions.create({
        model:    resolvedModel,
        messages: history,
        stream:   true,
        ...(tools.length > 0 ? { tools } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (llmErr) {
      const { action, httpStatus, requestId, message: llmErrMsg } = classifyApiError(llmErr);
      // If the model rejects the tool schemas (a common compatibility issue with
      // Ollama-proxied models like minimax), retry without tools so the user gets
      // a text response. Log the fallback clearly.
      if (httpStatus === 400 && llmErrMsg.includes('invalid tool call') && tools.length > 0 && iteration === 1) {
        logger.warn(`Ollama 400 tool-schema rejection (${resolvedModel}) — retrying without tools`, { toolCount: tools.length });
        try {
          stream = await getOllamaClient().chat.completions.create({
            model:    resolvedModel,
            messages: history,
            stream:   true,
            ...(signal ? { signal } : {}),
          });
        } catch { /* fall through to original error below */ }
      }
      if (!stream) {
        const summary = `Ollama error${httpStatus ? ` HTTP ${httpStatus}` : ''} (${resolvedModel}): ${llmErrMsg.slice(0, 180)}`;
        logger.error(summary, { httpStatus, requestId, model: resolvedModel, agentId });
        logHive(action, `llm: ${ summary }`, agentId, { model: resolvedModel, httpStatus, requestId, error: llmErrMsg }, activeRunId);
        generation?.end({ output: '[error]', metadata: { error: llmErrMsg, httpStatus } });
        if (ownsRun) endRun(activeRunId, { status: 'error', error_text: llmErrMsg });
        // Roll back history so the next request starts clean:
        // - iteration 1: remove the dangling user message
        // - iteration > 1: remove the tool-call assistant msg + tool results
        //   added in the previous iteration (tracked via historyCheckpoint)
        if (iteration === 1) {
          history.pop();
        } else if (typeof historyCheckpoint !== 'undefined') {
          history.splice(historyCheckpoint);
        }
        throw llmErr;
      }
    }

    let realInputTokens:  number | null = null;
    let realOutputTokens: number | null = null;
    let textAccum = '';
    const toolAcc: Record<number, { id: string; name: string; args: string }> = {};
    let finishReason: string | null = null;

    try {
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;

        const textDelta = choice?.delta?.content ?? '';
        if (textDelta) {
          await onChunk(textDelta);
          textAccum += textDelta;
        }

        const toolDeltas = choice?.delta?.tool_calls;
        if (toolDeltas) {
          for (const td of toolDeltas) {
            const idx = td.index ?? 0;
            if (!toolAcc[idx]) toolAcc[idx] = { id: '', name: '', args: '' };
            if (td.id) toolAcc[idx].id = td.id;
            if (td.function?.name) {
              // Per OpenAI spec the name arrives complete in the first chunk — use
              // assignment, not concatenation. MiniMax (via Ollama) sometimes emits a
              // SECOND distinct tool name at the same index instead of incrementing the
              // index; detect that and create a new slot rather than concatenating names
              // into garbage like "search_memorysearch_vault".
              const existing = toolAcc[idx].name;
              if (!existing) {
                toolAcc[idx].name = td.function.name;
              } else if (existing !== td.function.name) {
                const nextIdx = Math.max(...Object.keys(toolAcc).map(Number)) + 1;
                toolAcc[nextIdx] = { id: randomId(), name: td.function.name, args: '' };
              }
            }
            // Ollama models may return arguments as a plain object rather than a
            // JSON-encoded string. Normalise to string so the pipeline can JSON.parse().
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const argChunk: any = td.function?.arguments;
            if (argChunk !== undefined && argChunk !== null) {
              toolAcc[idx].args += typeof argChunk === 'string' ? argChunk : JSON.stringify(argChunk);
            }
          }
        }
      }
    } catch (streamErr) {
      if (isAbortError(streamErr)) {
        if (ownsRun) endRun(activeRunId, { status: 'done', final_output: textAccum });
        return;
      }
      throw streamErr;
    }

    if (finishReason === 'tool_calls' && Object.keys(toolAcc).length > 0) {
      generation?.end({ output: '[tool_calls]' });
      hadToolCalls = true;

      if (textAccum) {
        logHive('agent_thought', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum, iteration }, activeRunId, sessionId);
        logger.debug(`agent-thought: ${textAccum.slice(0, 200)}`);
      }

      const toolCalls = Object.values(toolAcc).map(tc => ({
        id:       tc.id || randomId(),
        type:     'function' as const,
        // Guarantee valid JSON — some models (e.g. minimax via Ollama) stream
        // empty argument strings; storing "" in history causes a 400 on the
        // next API call because the model validates arguments against the schema.
        function: { name: tc.name, arguments: tc.args || '{}' },
      }));

      // Snapshot so the catch block can roll back if the next iteration fails.
      historyCheckpoint = history.length;

      const assistantMsg: ChatCompletionAssistantMessageParam = {
        role:       'assistant',
        content:    null,
        tool_calls: toolCalls,
      };
      history.push(assistantMsg);

      for (const tc of toolCalls) {
        logger.info('Executing tool call (Ollama)', { name: tc.function.name });
        logHive('tool_call', `tool: Tool call: ${tc.function.name}`, agentId, { tool: tc.function.name, args: tc.function.arguments }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tc.function.name, toolCtx))
            ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
            : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx, tc.id);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `tool: Tool error: ${tc.function.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tc.function.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        const toolDuration = Date.now() - toolStart;
        logHive('tool_result', `tool: Result: ${tc.function.name} (${toolDuration}ms)`, agentId, { tool: tc.function.name, result: result.slice(0, 2000), duration_ms: toolDuration, ok: !result.includes('"ok":false') }, activeRunId);
        logger.debug(`tool-result: ${tc.function.name}: ${result.slice(0, 200)}`);
        logToolSpan(trace, tc.function.name, tc.function.arguments, result, toolDuration);
        const toolMsg: ChatCompletionToolMessageParam = {
          role:         'tool',
          tool_call_id: tc.id,
          content:      result,
        };
        history.push(toolMsg);
      }

      continueLoop = true;

    } else if (textAccum) {
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('Ollama agent responded', { agentId, chars: textAccum.length });
      if (hadToolCalls) {
        logHive('agent_response', `agent: ${textAccum.slice(0, 120)}`, agentId, { text: textAccum }, activeRunId, sessionId);
      }
      logSpend({
        provider:      'ollama',
        model_id:      resolvedModel,
        input_tokens:  realInputTokens  ?? inputTokens,
        output_tokens: realOutputTokens ?? outputTokens,
        agent_id:      agentId ?? null,
        session_id:    sessionId,
      });
      bumpRunTokens(activeRunId, realInputTokens ?? inputTokens, realOutputTokens ?? outputTokens);
      ingestExchangeAsync({
        source:         'chat',
        agent_id:       agentId,
        agent_name:     agentRecord?.name,
        session_id:     sessionId,
        user_text:      userMessage,
        assistant_text: textAccum,
      });
    } else {
      generation?.end({});
    }
  }

  if (trace) {
    const lastAssistant = history.filter(m => m.role === 'assistant').pop();
    trace.update({
      output: typeof lastAssistant?.content === 'string' ? lastAssistant.content : undefined,
      metadata: { iterations: iteration },
    });
  }

  if (ownsRun) {
    const lastAssistant = history.filter(m => m.role === 'assistant').pop();
    const finalText = typeof lastAssistant?.content === 'string' ? lastAssistant.content : null;
    endRun(activeRunId, { status: 'done', final_output: finalText });
  }

  schedulePostTurnCompaction(hKey, () =>
    compactOpenAi(history, userMessage, agentId, _agentRecordForCompaction?.name, sessionId, resolvedModel)
  );

  lf?.flushAsync().catch(() => {});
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
): Promise<void> {
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  // Pre-warm fire-and-forget: if this agent's last heartbeat is stale (or
  // they've never had one), kick a tiny ping in parallel with the chat call so
  // the MCP / provider connection is hot for the next turn.
  if (agentRecord) prewarmAgentAsync(agentRecord);

  const archonTaskIds = await onTaskStart(userMessage, agentId ?? '', sessionId);
  try {
    if (agentRecord?.provider === 'anthropic') {
      // Anthropic + Codex paths default to preprocess (descriptions inlined upstream),
      // so any attachments still here are bonus — Anthropic API can take them but
      // we'd need to extend the path. For now, drop with a warning if present.
      if (attachments && attachments.length > 0) {
        logger.warn('chatStream: native attachments dropped on anthropic path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
      }
      return await chatStreamAnthropic(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, signal);
    }
    if (agentRecord?.provider === 'codex') {
      if (attachments && attachments.length > 0) {
        logger.warn('chatStream: native attachments dropped on codex path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
      }
      return await chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, signal);
    }
    if (agentRecord?.provider === 'gemini') {
      if (attachments && attachments.length > 0) {
        logger.warn('chatStream: native attachments dropped on gemini path; agent\'s vision_mode should resolve to preprocess', { agentId, count: attachments.length });
      }
      return await chatStreamGeminiCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, signal);
    }
    if (agentRecord?.provider === 'openrouter') {
      // OpenRouter is OpenAI-compatible, supports native vision attachments
      return await chatStreamOpenRouter(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, signal);
    }
    if (agentRecord?.provider === 'ollama') {
      return await chatStreamOllama(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, signal);
    }
    if (agentRecord?.provider === 'mcp') {
      if (attachments && attachments.length > 0) {
        logger.warn('chatStream: native attachments dropped on mcp path', { agentId, count: attachments.length });
      }
      // extraSystemContext is intentionally ignored — MCP-backed agents have no
      // local system prompt; their behavior is fully owned by the remote process.
      return await chatStreamMcp(userMessage, sessionId, onChunk, agentRecord, onMeta, runId, signal);
    }
    return await chatStreamOpenAI(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, signal);
  } finally {
    if (archonTaskIds.length > 0) {
      await onTaskComplete(archonTaskIds, agentId ?? '', sessionId);
    }
  }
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
  // Per-turn context the route built up (Discord ids, body.context, and —
  // critically — the attachment-registry block that tells the agent which
  // `attachment_id`s are available + how to call `get_attachment` →
  // `mcp__docuflow__parse_document_base64`). Without this thread, any PDF /
  // DOCX uploaded to an Alfred-routed chat gets silently dropped on the floor
  // and the agent hallucinates from the filename. Additive.
  extraSystemContext?: string,
  // Native vision attachments (data-URI images) for the simple single-agent
  // path. Multi-step decomposition still preprocesses upstream — only the
  // top-level Alfred reply gets native images here.
  attachments?: ChatImageAttachment[],
): Promise<string> {
  const alfred = getAgentById(alfredId);
  if (!alfred) throw new Error('Alfred not found');

  const allAgents   = getAllAgents();
  const sessionId   = sessionIdIn ?? createSession(alfredId, rawMessage.slice(0, 60));

  // v2.0: open a run that ties together the decompose decision, every step, the
  // merge, and final output. Inner chatStream calls inherit this id so every
  // hive_mind event from this turn rolls up under one run row.
  const runId = startRun({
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
        ? `route: Multi-agent plan: ${decomp.steps.length} steps — ${decomp.reason}`
        : `route: Single-agent task — ${decomp.reason}`,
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
        attachments,            // native vision attachments
        extraSystemContext,     // attachment registry block + Discord ctx
        runId,
        signal,
      );
      endRun(runId, { status: 'done', is_multi_agent: false, step_count: 1, final_output: finalText });
      return sessionId;
    }

    // Multi-agent path
    await onMeta?.({
      type:  'plan',
      steps: decomp.steps.map((s, i) => ({ index: i, task: s.task, agent: s.agent, parallel: s.parallel })),
    });

    // Save the user message once to the parent session
    saveMessage(sessionId, 'user', rawMessage);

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

    for (let i = 0; i < decomp.steps.length; i++) {
      if (signal?.aborted) break;
      const step      = decomp.steps[i];
      const stepAgent = getAgentByName(step.agent) ?? alfred;

      await onMeta?.({ type: 'step_start', stepIndex: i, task: step.task, agentName: stepAgent.name });

      let stepResult  = '';
      const stepSess  = createSession(stepAgent.id, `Step ${i + 1}: ${step.task.slice(0, 50)}`);

      // Goal ancestry: link this step task to the parent so child agents
      // working on it can be traced back to the originating user goal.
      if (parentTaskId) {
        try {
          await createTask(step.task.slice(0, 80), {
            description:    step.task,
            agentId:        stepAgent.id,
            sessionId:      stepSess,
            parent_task_id: parentTaskId,
          });
        } catch {
          // best-effort — don't block the step if task tracking trips
        }
      }

      // Build task message with context from prior steps
      const context = stepResults.length > 0
        ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: ${step.task}`
        : step.task;

      await chatStream(
        context,
        stepSess,
        async (chunk) => {
          stepResult += chunk;
          await onMeta?.({ type: 'step_chunk', stepIndex: i, agentName: stepAgent.name, content: chunk });
        },
        stepAgent.system_prompt ?? '',
        stepAgent.id,
        undefined,
        undefined,                // native attachments only flow to the
                                  // top-level Alfred reply, not to every step
        extraSystemContext,       // each step sees the attachment registry
                                  // block too, so any sub-agent can call
                                  // get_attachment + docuflow when it needs the bytes
        runId,
        signal,
      );

      stepResults.push({ task: step.task, agent: stepAgent.name, result: stepResult });
      await onMeta?.({ type: 'step_done', stepIndex: i, agentName: stepAgent.name });

      logHive('multi_agent_step', `agent: Step ${i + 1}/${decomp.steps.length}: "${step.task.slice(0, 60)}" by ${stepAgent.name}`, stepAgent.id, { stepIndex: i, chars: stepResult.length }, runId);
    }

    // Merge all step results into a final cohesive response
    await onMeta?.({ type: 'merge_start' });
    logHive('result_merged', `orchestrate: Merging ${stepResults.length} agent results`, alfredId, { steps: stepResults.length }, runId);

    const merged = await mergeResults(rawMessage, stepResults);

    // Stream the merged result as regular chunks
    await onChunk(merged);

    // Persist final response on the parent session
    saveMessage(sessionId, 'assistant', merged, alfredId);
    logAnalytics('message_sent', { role: 'assistant', length: merged.length, agentId: alfredId, multiAgent: true }, sessionId);

    endRun(runId, {
      status:         'done',
      is_multi_agent: true,
      step_count:     decomp.steps.length,
      final_output:   merged,
    });

    return sessionId;
  } catch (err) {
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
      logHive('manual_delegation', `route: User delegated to ${found.name} via @mention`, found.id, { preview: rest.trim().slice(0, 80) });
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
      logHive('auto_route', `agent: Auto-routed to ${decision.agent.name} (${Math.round(decision.confidence * 100)}%) — ${decision.reason}`, decision.agent.id, { confidence: decision.confidence, reason: decision.reason });
      return {
        agent:      decision.agent,
        message:    rawMessage,
        routeEvent: { from: 'alfred', to: decision.agent.name, confidence: decision.confidence, reason: decision.reason, manual: false },
      };
    }
    logHive('route_fallback', 'route: Auto-routing: no confident match, falling back to A.S.A.G.I', undefined, { preview: rawMessage.slice(0, 80) });
  }

  // 3. Explicit agentId from caller
  if (fallbackAgentId) {
    const agent = getAgentById(fallbackAgentId);
    if (agent && agent.status === 'active') return { agent, message: rawMessage };
  }

  // 4. A.S.A.G.I as final fallback
  const asagi = getAgentByName('A.S.A.G.I') ?? getAgentByName('Alfred');
  if (!asagi) throw new Error('Default agent not found — DB seed may have failed');
  return { agent: asagi, message: rawMessage };
}

// ── CLI entry point ───────────────────────────────────────────────────────────

export async function chat(
  userMessage: string,
  sessionId: string,
  onChunk?: (chunk: string) => void | Promise<void>,
): Promise<void> {
  const alfred = getAgentByName('A.S.A.G.I') ?? getAgentByName('Alfred');
  const systemPrompt = alfred?.system_prompt ?? 'You are A.S.A.G.I, an advanced strategic AI.';

  // CLI entry — open a run with origin='cli' so the dashboard run history can
  // tell apart CLI sessions from dashboard / discord traffic.
  const runId = startRun({
    origin:            'cli',
    sessionId,
    initiatingAgentId: alfred?.id ?? null,
    userMessage,
  });

  let finalText = '';
  try {
    await chatStream(
      userMessage,
      sessionId,
      (chunk) => {
        finalText += chunk;
        if (onChunk) onChunk(chunk);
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

function randomId(): string {
  return `tc_${Math.random().toString(36).slice(2, 10)}`;
}

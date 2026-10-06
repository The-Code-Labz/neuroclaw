// src/system/sub-agent-runner.ts
// Non-blocking sub-agent execution harness.
//
// runSubAgentAsync() fires immediately and returns — the caller gets a task ID
// and the work happens in a detached Promise. Results are written to:
//   1. The local DB tasks table (status: done/failed, output field)
//   2. Hive Mind events (subtask_complete / subtask_failed / subtask_blocked)
//   3. taskEvents emitter → SSE stream → dashboard

import { randomUUID } from 'crypto';
import { RESEARCH_DISCIPLINE } from '../agent/prompt-fragments';
import { getDb, createAgentMessage, getAgentById } from '../db';
import { logHive }    from './hive-mind';
import { taskEvents } from './background-tasks';
import { logger }     from '../utils/logger';
import { translateClaudeError } from '../utils/claudeErrorLabel';
import { config }     from '../config';
import { triageSubAgentModel, type SubAgentProvider, type SubAgentComplexity } from './sub-agent-triage';
import { getSubAgentKimiClient, getSubAgentMinimaxClient, getSubAgentHermesClient } from '../agent/subagent-clients';
import { stripReasoningTags } from '../utils/reasoning-strip';
import { resolveFamilyEnabled, resolveFamilyModel } from './subagent-providers-store';
import { isPromissory, isCompletionClaim, isFabricatedMedia } from '../agent/promissory';
import { resolveToolResultCapBytes, capToolResult } from '../agent/tool-result-cap';
import type OpenAI from 'openai';
import { isProgressOnlyOutput } from '../utils/progress-only-detector';
import { shouldDeliverTaskUpdate, type TaskNotifyPolicy } from './task-notify-policy';
import { getDetachedTaskLifecycleRuntime } from './detached-task-runtime';
import { isToolBlockedForSubAgent } from '../tools/registry';
import { dispatchOpenAiTool, buildOpenAiTools, buildPreloadOpenAiTools } from '../tools/adapters/openai';
import { resolveSubAgentTurnBudget, foldStreak } from './sub-agent-budget';
import type { ToolContext } from '../tools/context';
import { KeyedSemaphore } from '../utils/keyed-semaphore';
import { transition } from './task-supervisor';

// Per-provider-family concurrency gate (P2). Bounds simultaneous sub-agent LLM
// requests to each family (kimi/minimax) so a burst of fire-and-forget
// run_subtask calls can't stampede a single provider into 429s. Excess calls
// queue and admit as slots free up; the gate wraps only the network request,
// not the between-turn tool dispatch, so slow browser/web tools don't hold a
// provider slot hostage.
const providerGate = new KeyedSemaphore(config.subAgent.providerMaxConcurrent);

export interface RunSubAgentOptions {
  task:                  string;
  context:               string;
  agentName?:            string;
  parentAgentId?:        string | null;
  parentSessionId?:      string | null;
  priorityOverride?:     string;
  kind?:                 'code' | 'prose'; // explicit routing override — bypasses keyword scorer
  spawnDepth?:           number;           // defaults to 1 for all sub-agent calls
  allowedToolOverrides?: string[];         // tools the parent explicitly permitted
  preloadTools?:         string[];         // Component C: exact tools offered upfront (skip discovery)
  notifyPolicy?:         TaskNotifyPolicy; // default: 'done_only'
}

export interface SubAgentHandle {
  taskId:   string;
  provider: string;
  model:    string;
}

// ── Provider fallback map (quota-aware + capability-aware routing) ─────────
// See specs/sub-agent-quota-fallback.md

interface SubAgentRoute {
  provider: SubAgentProvider;
  model:    string;
  family:   string;
}

// Which provider families exist. The fallback chain is derived dynamically
// from whichever of these are ENABLED (key present + not explicitly disabled),
// so a deployment that only configures one family degrades gracefully instead
// of 401-failing the family it lacks. Adding a new sub-agent family = one entry.
const ALL_FAMILIES: SubAgentRoute[] = [
  { provider: 'kimi',    model: '', family: 'kimi'    },  // model resolved at runtime
  { provider: 'minimax', model: '', family: 'minimax' },  // model resolved at runtime
  { provider: 'hermes',  model: '', family: 'hermes'  },  // Grok via local proxy
];

// Family → client factory. This MUST stay exhaustive: it used to be a
// `route.provider === 'kimi' ? kimi : minimax` ternary, which meant any newly
// registered family silently fell into the MiniMax branch carrying the WRONG
// model string — it would look wired end-to-end (visible in Settings, joins the
// fallback chain, resolves a model) while actually hitting MiniMax. For hermes
// that is the worst possible outcome: uncensored work would still land on
// MiniMax and still be refused, now disguised as "hermes".
const CLIENT_FACTORIES: Record<string, () => OpenAI> = {
  kimi:    getSubAgentKimiClient,
  minimax: getSubAgentMinimaxClient,
  hermes:  getSubAgentHermesClient,
};

// Hermes is ONE local uvicorn process on ONE port, not a cloud endpoint — the
// shared cloud-tuned gate (6) would pile requests onto a single worker.
const hermesGate = new KeyedSemaphore(config.subAgent.hermes.maxConcurrent);
function gateFor(family: string): KeyedSemaphore {
  return family === 'hermes' ? hermesGate : providerGate;
}

/**
 * A provider family is usable only if it's flagged enabled AND actually has a
 * key. Empty key ⇒ every request 401s, so we treat it as not-configured and
 * skip it entirely rather than burning a failover on a guaranteed failure.
 *
 * Resolution is delegated to the subagent-providers store — the single source
 * of truth that layers a live dashboard override (Settings › Sub-Agents) on top
 * of the env/key-presence default. So flipping a family off in the UI takes
 * effect on the very next task, no restart.
 */
function isFamilyEnabled(family: string): boolean {
  return resolveFamilyEnabled(family);
}

/**
 * True when the SPAWNING agent itself runs on the hermes provider, meaning the
 * subtask should stay on hermes rather than being triaged onto a family that
 * will refuse the work. Returns false on any lookup failure — routing must
 * never break because a parent row is missing.
 */
function inheritedFamily(parentAgentId?: string | null): boolean {
  if (!parentAgentId) return false;
  try {
    const row = getDb().prepare(
      `SELECT provider FROM agents WHERE id = ? LIMIT 1`,
    ).get(parentAgentId) as { provider: string | null } | undefined;
    if (row?.provider !== 'hermes') return false;
    // Respect the operator: if the hermes family is disabled in Settings, fall
    // back to normal triage instead of forcing a route that cannot run.
    return isFamilyEnabled('hermes');
  } catch {
    return false;
  }
}

/**
 * Dynamic fallback chain: every enabled family OTHER than the primary. Replaces
 * the old hardcoded kimi↔minimax ping-pong so single-provider deployments work.
 */
function buildFallbackRoutes(primaryFamily: string): SubAgentRoute[] {
  return ALL_FAMILIES.filter(r => r.family !== primaryFamily && isFamilyEnabled(r.family));
}

// ── Quota exhaustion cache (60s TTL, process-scoped) ──────────────────────

const quotaExhaustedUntil = new Map<string, number>();

function isQuotaExhausted(family: string): boolean {
  const until = quotaExhaustedUntil.get(family);
  return until !== undefined && Date.now() < until;
}

function markQuotaExhausted(family: string, ttlMs = 60_000): void {
  quotaExhaustedUntil.set(family, Date.now() + ttlMs);
  logger.warn('sub-agent-runner: provider marked quota-exhausted', { family, ttlMs });
}

function isQuotaError(err: unknown): boolean {
  const msg    = err instanceof Error ? err.message : String(err);
  const status = (err as any)?.httpStatus ?? (err as any)?.status;
  return status === 429 || msg.includes('rate limit') || msg.includes('usage limit') || msg.includes('quota');
}

// ── System prompt sanitizer ────────────────────────────────────────────────
// Only strip literal NeuroClaw tool-call references that would confuse an
// external provider (no fs_write/bash_run available on non-CLI paths).
// Do NOT strip generic English like "write the file to" — that corrupts prompts
// that use those words non-literally and leaves the sub-agent with no guidance.

const SUB_AGENT_TOOL_INSTRUCTION_PATTERNS = [
  /use\s+`?fs_write`?\s+to\b/gi,
  /call\s+`?bash_run`?\b/gi,
];

function sanitizeSystemPromptForSubAgent(prompt: string, allowedToolOverrides?: string[]): string {
  const bashAllowed     = allowedToolOverrides?.includes('bash_run') ?? false;
  const composioAllowed = allowedToolOverrides?.includes('composio') ?? false;
  let sanitized = prompt;
  if (!bashAllowed) {
    for (const pattern of SUB_AGENT_TOOL_INSTRUCTION_PATTERNS) {
      sanitized = sanitized.replace(pattern, '[not available in text-only sub-agent mode]');
    }
  }
  // The "may NOT ... take external (Composio) actions" clause is dropped when the
  // parent spawned with allow_composio: true — otherwise the model self-censors
  // and never attempts Composio even though the dispatch gate is open for it.
  const composioClause = composioAllowed ? '' : ', or take external (Composio) actions';
  const composioGrant = composioAllowed
    ? '\n\nCOMPOSIO ACCESS (granted for this spawn): You MAY call Composio tools (COMPOSIO_SEARCH_TOOLS, ' +
      'COMPOSIO_MULTI_EXECUTE_TOOL, COMPOSIO_GET_TOOL_SCHEMAS) via call_tool for READ / lookup / pagination work ' +
      '(e.g. driving a multi-page YouTube/Gmail/Notion list loop). Do NOT invoke destructive actions ' +
      '(delete/send/modify) — return the collected data as text and let the parent perform any mutations under review.'
    : '';
  const toolNote =
    '\n\nTOOLS: You have the same tool surface as a main agent. Use `search_tools(query)` to find a capability, ' +
    '`get_tool_schema(name)` to inspect its parameters, then `call_tool(name, args)` to invoke it. This reaches the full ' +
    'registry, the MCP research servers (web_search, browserless_fetch, perplexity, crawl4ai, deep_research, web_research, ' +
    'browser_agent, etc.), and skills. You may NOT ' +
    'write files, run shell, persist memory (write_vault_note / save_session_summary), manage tasks / projects / skills, ' +
    'schedule jobs, spawn further sub-agents, delegate to other agents' + composioClause + ' — those are ' +
    'blocked for sub-agents. Do NOT attempt them: a blocked call is wasted and repeated blocked calls will end your turn ' +
    'early. Return your result as text and the parent agent performs any writes, memory persistence, or actions.' +
    composioGrant +
    RESEARCH_DISCIPLINE;
  const note = bashAllowed
    ? '\n\nNOTE: You are running as a sub-agent with shell access. Use Write/Edit/Bash tools directly to make changes. Broker credentials (e.g. SHARED_GITHUB_PAT, API keys) are already injected as env vars — use $SECRET_NAME directly in shell commands. Return a concise summary of what you did and which files changed.' +
      '\n\nCRITICAL — READ BEFORE EDIT: The Edit/Write tools enforce a read-before-write guard. Before you Edit or overwrite ANY existing file, you MUST call Read on that exact file first in this same turn — even if you already know its contents from context. If an Edit fails with "File has not been read yet", do NOT retry the same Edit: call Read on that file, then Edit. Never repeat a failing Edit.' + toolNote
    : '\n\nNOTE: You are a sub-agent. You cannot write to disk or run shell commands. OUTPUT CONTRACT for code tasks: return complete file content in fenced code blocks annotated with the target path (e.g. ```typescript src/foo.ts\n...\n```), stacked for multiple files — the parent applies them. For research/analysis tasks, return the actual findings/answer as text.' + toolNote;
  return sanitized + note;
}

function truncateContext(text: string): string {
  const limit = config.subAgent.contextLimitTokens * 4;
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '\n[...truncated]';
}

function insertSubAgentTask(taskId: string, opts: RunSubAgentOptions, provider: string, model: string): void {
  const db = getDb();
  db.prepare(
    // Wave-2 Item C4 (ASAGI MAJOR): subtasks start life in 'doing' via this raw
    // INSERT — stamp doing_since or the entire subtask class is permanently
    // invisible to Sentinel's runaway pass (which requires doing_since NOT NULL).
    // Subtasks are the unattended, LLM-driven category most like the Canvas wedge.
    `INSERT OR IGNORE INTO tasks
      (id, title, description, status, notify_policy, agent_id, session_id, task_source, doing_since, created_at, updated_at)
     VALUES (?, ?, ?, 'doing', ?, ?, ?, 'subtask', ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`,
  ).run(
    taskId,
    opts.task.slice(0, 120),
    opts.task,
    opts.notifyPolicy ?? 'done_only',
    opts.parentAgentId ?? null,
    opts.parentSessionId ?? null,
    Date.now(),
  );
}

/**
 * Write terminal state for a successfully-executed sub-agent task.
 * terminalOutcome='blocked' means progress-only output (spec: sub-agent-blocked-outcome).
 * Exported so the detached-task-runtime default implementation can use it.
 */
export function resolveSubAgentTask(
  taskId: string,
  output: string,
  terminalOutcome: 'blocked' | null = null,
): void {
  getDb().prepare(
    `UPDATE tasks
     SET status='done', output=?, terminal_outcome=?, updated_at=strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE id=?`,
  ).run(output, terminalOutcome, taskId);
}

/**
 * Write terminal failure state for a sub-agent task.
 * Exported so the detached-task-runtime default implementation can use it.
 */
export function failSubAgentTask(taskId: string, error: string): void {
  // Routed through the supervisor (was raw SQL) so the failure is attributed and
  // I2 guarantees a non-empty last_error — 45% of historical failures recorded
  // none, and this was one of the paths that could produce that.
  transition({
    taskId,
    to:              'failed',
    actor:           'sub-agent-runner',
    reason:          error,
    lastError:       error,
    output:          JSON.stringify({ error }),
    terminalOutcome: null,
  });
}

/**
 * Cancel a task intentionally (spec: task-status-extension).
 */
export function cancelTask(taskId: string, reason: string): void {
  transition({
    taskId,
    to:          'cancelled',
    actor:       'sub-agent-runner',
    reason,
    blockReason: reason,
  });
}

/**
 * Surface a subtask's terminal state into the parent agent's inbox
 * (agent_messages → drained into the parent's next turn by agent-inbox).
 *
 * Root cause this fixes: chat history is restored from DB as user/assistant
 * text only, so across turns the parent loses the taskId that run_subtask
 * returned. When the user asks "is it done?", the parent has no idea a
 * subtask ever ran and spawns the same one again — the repeat-sub-agent
 * loop. The inbox note puts the taskId back in the parent's context.
 *
 * Keep content under the inbox's 240-char per-message truncation, with the
 * taskId early so it can never be cut off. Best-effort: must never throw.
 */
function notifyParentInbox(
  taskId: string,
  opts: RunSubAgentOptions,
  status: 'done' | 'blocked' | 'failed',
  detail?: string,
): void {
  if (!opts.parentAgentId) return;
  try {
    const parent = getAgentById(opts.parentAgentId);
    if (!parent) return;
    const title = opts.task.replace(/\s+/g, ' ').slice(0, 40);
    let content: string;
    if (status === 'done') {
      content = `Subtask done [task-id: ${taskId}] "${title}". Call get_subtask_result('${taskId}') and use its result — do NOT re-spawn this subtask.`;
    } else if (status === 'blocked') {
      content = `Subtask blocked [task-id: ${taskId}] "${title}". ${(detail ?? 'No actionable output.').slice(0, 90)}`;
    } else {
      content = `Subtask FAILED [task-id: ${taskId}] "${title}". ${(detail ?? '').slice(0, 90)}`;
    }
    createAgentMessage(null, 'SubAgent Runner', opts.parentAgentId, parent.name, content, opts.parentSessionId ?? undefined);
  } catch (err) {
    logger.warn('sub-agent-runner: parent inbox notify failed', { taskId, error: (err as Error).message });
  }
}

// Sub-agents now get the SAME upfront tool surface as main agents — core tools
// plus the search_tools/call_tool/get_tool_schema meta-tools — so they can
// discover and invoke the full registry, the MCP research servers, and skills.
// The lockdown is enforced centrally at dispatch (isToolBlockedForSubAgent),
// not by withholding the offer. The per-call turn budget is now graduated off
// triage.complexity (sub-agent-budget.ts), not a flat module-level constant.

// Terminal outcome of a route attempt. `exhausted:true` means the sub-agent hit
// its turn budget OR the fail-streak guard without finishing — a machine-readable
// pause signal (NOT a specially-worded string), so runSubAgentAsync can mark it
// `blocked` instead of silently `done`. (Fixes the pre-existing done-not-blocked
// bug where the old `[sub-agent incomplete…]` string slipped past isProgressOnlyOutput.)
interface RouteResult { text: string; exhausted: boolean }

const MIDLOOP_MAX_RETRIES = 2; // §3.2.1: same-route retries after real progress before pausing

// MiniMax (and some reasoning models) emit <think>...</think> before the answer.
// Delegates to the shared sanitizer (utils/reasoning-strip), which additionally
// handles dangling-open and orphan-close tags this local copy missed.
//
// This runner bypasses the bgChatCompletion choke point (it builds its own client
// at :89), so it still sanitizes locally.
//
// NOTE the deliberate contract difference: the shared helper returns '' when the
// whole body was preamble, which is right for callers PARSING structured output
// (an honest empty beats parsing chain-of-thought as the answer). Here the output
// is PROSE returned to a parent agent, so showing the reasoning beats showing
// nothing — the original-text fallback is preserved on purpose.
function stripThinkBlocks(text: string): string {
  if (!text) return text;
  return stripReasoningTags(text) || text.trim();
}

async function runOnRoute(
  opts: RunSubAgentOptions,
  route: SubAgentRoute,
  ctx: string,
  systemPrompt: string,
  complexity: SubAgentComplexity,
): Promise<RouteResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const messages: any[] = [
    { role: 'system', content: systemPrompt },
    ...(ctx ? [{ role: 'user', content: `Context:\n${ctx}` }] : []),
    { role: 'user', content: opts.task },
  ];

  const resolveModel = (r: SubAgentRoute): string =>
    r.model || resolveFamilyModel(r.family);

  const toolCtx: ToolContext = {
    agentId:              opts.parentAgentId ?? null,
    sessionId:            opts.parentSessionId ?? null,
    spawnDepth:           1,
    allowedToolOverrides: opts.allowedToolOverrides,
  };

  // Component A: graduated per-call budget off complexity, clamped by the raw
  // SUB_AGENT_MAX_TOOL_TURNS env (unset ⇒ presets govern; set ⇒ hard ceiling).
  const budget        = resolveSubAgentTurnBudget(complexity);
  const maxFailStreak = config.subAgent.maxFailStreak;

  // Offer the same upfront surface main agents get (visibleCoreTools +
  // search_tools/call_tool/get_tool_schema). The sub-agent reaches everything
  // else — full registry, MCP research servers, skills — by searching and
  // calling through the meta-tools, with the lockdown enforced at dispatch.
  // We still filter the UPFRONT list so we don't advertise a core tool the
  // sub-agent can't use (e.g. fs_write, run_subtask), which would just burn a
  // turn on a guaranteed "blocked"/"gated" error.
  const tools = buildOpenAiTools(toolCtx)
    .filter(t => !isToolBlockedForSubAgent(t.function.name, toolCtx, opts.allowedToolOverrides));

  // Component C: offer parent-declared preload tools UPFRONT so the sub-agent
  // calls them on turn 1 instead of burning search_tools → get_tool_schema
  // round-trips per page. Deduped against the upfront set; dispatch-gated tools
  // are dropped (never advertised), and unresolvable names are silently ignored.
  if (opts.preloadTools?.length) {
    try {
      const preload  = await buildPreloadOpenAiTools(opts.preloadTools, toolCtx);
      const existing = new Set(tools.map(t => t.function.name));
      for (const p of preload) {
        if (existing.has(p.function.name)) continue;
        if (isToolBlockedForSubAgent(p.function.name, toolCtx, opts.allowedToolOverrides)) continue;
        tools.push(p);
        existing.add(p.function.name);
      }
      logger.info('sub-agent-runner: preload tools offered', {
        requested: opts.preloadTools, offered: tools.length,
      });
    } catch (err) {
      logger.warn('sub-agent-runner: preload resolve failed (continuing without)', { err: (err as Error).message });
    }
  }

  const factory = CLIENT_FACTORIES[route.family];
  if (!factory) throw new Error(`sub-agent-runner: no client factory registered for family "${route.family}"`);
  const client = factory();
  const gate   = gateFor(route.family);
  const model  = resolveModel(route);
  // Per-result ceiling for this (model, family). Resolved ONCE — both dispatch
  // sites below append results straight into `messages`, which is re-sent in
  // full on every subsequent turn, so one fat result is paid repeatedly.
  // family is passed as the provider key so the hermes transport cap applies.
  const resultCap = resolveToolResultCapBytes(model, route.family);

  let failStreak     = 0; // Component B — consecutive fail weight; clean result resets to 0
  let turnsCompleted = 0; // §3.2.1 — successful model responses so far (guards mid-loop reroute)
  let midloopRetries = 0; // §3.2.1 — same-route retries used after real progress
  let forcedRetries  = 0; // phantom-call enforcement — bounded to 1 per run

  for (let turn = 0; turn < budget; turn++) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let response: any;
    try {
      response = await gate.run(route.family, () => client.chat.completions.create({
        model,
        messages,
        stream: false,
        ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
      }));
    } catch (err) {
      // §3.2.1 — mid-loop quota/provider-error preservation. Cold-start failures
      // (turnsCompleted === 0: bad key, 403 UA mismatch) rethrow so executeSubAgent
      // falls over to the next family — cheap, no transcript to lose. But a 429 at
      // turn 150 under a frontier budget must NOT discard 150 turns of paid progress
      // by silently restarting on MiniMax cold: retry the SAME route briefly, and if
      // still failing, PAUSE with the transcript intact rather than reroute.
      if (turnsCompleted === 0) throw err;
      if (midloopRetries < MIDLOOP_MAX_RETRIES) {
        midloopRetries++;
        logger.warn('sub-agent-runner: mid-loop provider error after progress — same-route retry', {
          family: route.family, turnsCompleted, retry: midloopRetries,
          error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
        });
        await new Promise(r => setTimeout(r, 1500 * midloopRetries));
        continue; // consumes a budget turn — bounded, no infinite loop
      }
      logger.warn('sub-agent-runner: mid-loop provider error exhausted retries — pausing with transcript', {
        family: route.family, turnsCompleted,
      });
      break; // fall through to the exhausted-return below (preserves lastText)
    }

    turnsCompleted++;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const choice = (response as any).choices?.[0];
    const msg    = choice?.message;
    if (!msg) break;

    if (choice.finish_reason === 'tool_calls' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      // Strip <think> blocks from INTERMEDIATE assistant messages too — they
      // otherwise stay in the transcript fed back to the model every turn,
      // wasting context and sometimes confusing the next completion.
      const intermediate = typeof msg.content === 'string'
        ? (msg.content.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim() || null)
        : null;
      messages.push({ role: 'assistant', content: intermediate, tool_calls: msg.tool_calls });

      const results = await Promise.all(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        msg.tool_calls.map(async (tc: any) => {
          const raw = await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx);
          return {
            role:         'tool' as const,
            tool_call_id: tc.id,
            content:      capToolResult(tc.function.name, raw, resultCap),
            raw,
          };
        }),
      );
      messages.push(...results.map(({ raw: _raw, ...m }) => m));

      // Component B — fold this turn's results into the fail-streak. A clean
      // result resets to 0 (progress); an unbroken run of errors trips the guard
      // and bails EARLY, regardless of remaining turn budget. This is what makes
      // the large frontier ceiling safe on cheap models — a flailing loop dies
      // fast, a productive one keeps its whole budget.
      //
      // Folds the UNCAPPED text: foldStreak classifies by parsing the
      // dispatcher's JSON error envelope, and truncating mid-JSON would turn a
      // real failure into an unparseable blob scored as a clean result.
      failStreak = foldStreak(failStreak, results.map(r => r.raw));
      logger.info('sub-agent-runner: tool turn', {
        turn, budget, failStreak,
        tools: msg.tool_calls.map((tc: any) => tc.function.name),
      });
      if (failStreak >= maxFailStreak) {
        logger.warn('sub-agent-runner: fail-streak guard tripped — bailing', {
          family: route.family, model, failStreak, maxFailStreak, turn,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const last = [...messages].reverse().find((m: any) => m.role === 'assistant' && typeof m.content === 'string');
        const lastText = stripThinkBlocks((last?.content as string | undefined) ?? '');
        return {
          text: lastText.trim()
            ? lastText
            : `[sub-agent PAUSED: ${failStreak} consecutive tool failures on ${route.family} — the loop was not making progress. Fix the blocker (wrong tool/args, or a gated tool) and re-spawn with a corrected task.]`,
          exhausted: true,
        };
      }
      continue;
    }

    // ── Phantom-call enforcement (mirrors openai-agents-backbone.ts) ────────
    // The model finished a turn with PROSE ONLY while promising an action it
    // never took ("generating now…", "I'll call the tool"). Grok does this
    // routinely and prompt-level nudges do not fix it. Retry ONCE with
    // tool_choice:'required', which forces the provider to emit a real call.
    //
    // Bounded to one attempt (forcedRetries), gated on tools actually being
    // offered, and wrapped so a failure degrades to the original text rather
    // than killing a turn that already produced output.
    {
      const finalText = stripThinkBlocks(msg.content ?? '');
      // Second fabrication class, mirroring the backbone: the model DID call a
      // tool, the tool errored, and it now reports success ("It's done.") in
      // past tense — which the promissory (future-tense) pattern cannot see.
      // `failStreak > 0` is this plane's equivalent of the backbone's
      // `workToolCalls > 0 && okWorkToolCalls === 0`: it is non-zero only when
      // tools actually ran AND their most recent results were failures. Without
      // it, a prose-only turn could trip on ordinary past-tense narration.
      const claimedDone = failStreak > 0 && isCompletionClaim(finalText);
      // Third class, also mirroring the backbone: a `![…]` tag with no URL —
      // structurally impossible from any real delivery path, so it needs no
      // prose clause and no failStreak clause (the model called nothing at all).
      const fakedMedia  = isFabricatedMedia(finalText);
      // The `route.family === 'hermes'` clause was removed 2026-10-02. It
      // confined the guard to one family while kimi, minimax and every future
      // local family ran unprotected — and fabricating is a model behaviour,
      // not a family property. The remaining clauses are the real safety gate:
      // `forcedRetries === 0` bounds this to one extra request per run, and
      // `tools.length > 0` means a tool-less run can never reach it.
      if (
        forcedRetries === 0 &&
        tools.length > 0 &&
        (isPromissory(finalText) || claimedDone || fakedMedia)
      ) {
        forcedRetries++;
        logger.warn('sub-agent-runner: promissory no-call detected — forcing tool_choice', {
          family: route.family, model, turn, failStreak,
          kind: fakedMedia ? 'fabricated-media'
              : claimedDone && !isPromissory(finalText) ? 'completion-claim'
              : 'promissory',
          snippet: finalText.slice(0, 120),
        });
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const forced: any = await gate.run(route.family, () => client.chat.completions.create({
            model,
            messages: [...messages, {
              role: 'user',
              content: 'You stated you would perform an action but emitted no tool call. Call the appropriate tool NOW. Do not describe what you are about to do.',
            }],
            stream: false,
            tools,
            tool_choice: 'required',
          }));
          const fMsg = forced?.choices?.[0]?.message;
          if (Array.isArray(fMsg?.tool_calls) && fMsg.tool_calls.length > 0) {
            // Real call obtained — splice it in and let the normal loop run it.
            messages.push({ role: 'assistant', content: null, tool_calls: fMsg.tool_calls });
            const results = await Promise.all(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              fMsg.tool_calls.map(async (tc: any) => {
                const raw = await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx);
                return {
                  role:         'tool' as const,
                  tool_call_id: tc.id,
                  content:      capToolResult(tc.function.name, raw, resultCap),
                  raw,
                };
              }),
            );
            messages.push(...results.map(({ raw: _raw, ...m }) => m));
            // Uncapped for the streak — see the rationale at the primary site.
            failStreak = foldStreak(failStreak, results.map(r => r.raw));
            continue;   // consumes a budget turn — bounded, no infinite loop
          }
          // Still refused to call. Do NOT return the fabricated narration as if
          // the work happened — say so explicitly so the parent can react.
          logger.warn('sub-agent-runner: forced tool_choice still produced no call', {
            family: route.family, model,
          });
          return {
            text: `[sub-agent did NOT perform the action it described. The model claimed to act but emitted no tool call even when forced. Its text was:]\n${finalText}`,
            exhausted: true,
          };
        } catch (err) {
          logger.warn('sub-agent-runner: forced tool_choice retry failed — returning original text', {
            family: route.family,
            error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
          });
        }
      }
      return { text: finalText, exhausted: false };
    }
  }

  // Budget exhausted (or mid-loop pause) — return last assistant text as a
  // STRUCTURED pause (exhausted:true), never a specially-worded string that
  // isProgressOnlyOutput would misread as done.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const last = [...messages].reverse().find((m: any) => m.role === 'assistant' && typeof m.content === 'string');
  const lastText = stripThinkBlocks((last?.content as string | undefined) ?? '');
  logger.warn('sub-agent-runner: budget exhausted', { family: route.family, model, budget, complexity });
  return {
    text: lastText.trim()
      ? `[sub-agent PAUSED: reached ${budget}-turn budget for '${complexity}' tier without finishing. Progress so far:]\n${lastText}\n\n[On-disk artifacts (if any) are preserved. To finish: re-spawn with the same task + a "resume from where it stopped" note, priority:'frontier', and preload_tools naming the exact tool(s).]`
      : `[sub-agent PAUSED: reached ${budget}-turn budget for '${complexity}' tier without producing a final answer. Re-spawn with priority:'frontier', preload_tools naming the exact tool(s), and a narrower/resumable task.]`,
    exhausted: true,
  };
}

async function executeSubAgent(opts: RunSubAgentOptions, triage: ReturnType<typeof triageSubAgentModel>): Promise<RouteResult> {
  const ctx = truncateContext(opts.context);

  let rawPrompt = 'You are a focused sub-agent. Complete the assigned task concisely and accurately.';
  if (opts.agentName) {
    try {
      const agentRow = getDb().prepare(
        `SELECT system_prompt FROM agents WHERE lower(name) = lower(?) AND status = 'active' LIMIT 1`,
      ).get(opts.agentName) as { system_prompt: string | null } | undefined;
      rawPrompt = agentRow?.system_prompt
        ?? `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`;
    } catch {
      rawPrompt = `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`;
    }
  }

  const systemPrompt = sanitizeSystemPromptForSubAgent(rawPrompt, opts.allowedToolOverrides);

  // ── Parent-provider inheritance ────────────────────────────────────────
  // The keyword triage only knows code-vs-prose; it has no concept of "this
  // work is uncensored". A subtask spawned by a hermes agent (Kuroka, Albedo,
  // Arlecchino, Maria, Venelana…) therefore triaged to MiniMax and came back
  // REFUSED — the sub-agent plane silently could not do what its parent does.
  //
  // Inheritance instead of sniffing: if the parent runs on hermes, so does the
  // subtask. Exact, no heuristics, and it cannot misfire on unrelated agents.
  const inherited = inheritedFamily(opts.parentAgentId);
  const primaryRoute: SubAgentRoute = inherited
    ? { provider: 'hermes', model: '', family: 'hermes' }   // model resolved at runtime
    : { provider: triage.provider, model: triage.model, family: triage.family };
  if (inherited) {
    logger.info('sub-agent-runner: inheriting parent provider', {
      parentAgentId: opts.parentAgentId, family: 'hermes', triaged: triage.family,
    });
  }
  const fallbacks = buildFallbackRoutes(primaryRoute.family);
  // Drop disabled/unconfigured families (incl. a disabled PRIMARY — e.g. a code
  // task triaged to kimi on a MiniMax-only box routes to minimax instead), then
  // drop any family in the 60s quota-exhaustion window.
  const routes = [primaryRoute, ...fallbacks]
    .filter(r => isFamilyEnabled(r.family))
    .filter(r => !isQuotaExhausted(r.family));

  if (routes.length === 0) {
    const anyEnabled = ALL_FAMILIES.some(r => isFamilyEnabled(r.family));
    if (!anyEnabled) {
      throw new Error(
        'sub-agent-runner: no sub-agent provider is configured — set a key for at least one hosted family ' +
        '(KIMI_ANTHROPIC_KEY and/or MINIMAX_ANTHROPIC_KEY), or run the local hermes proxy and set ' +
        'SUBAGENT_HERMES_ENABLED=true (no key needed). Families can also be toggled in Settings › Sub-Agents.',
      );
    }
    throw new Error(`sub-agent-runner: all enabled providers quota-exhausted for task (primary: ${triage.family})`);
  }

  let lastError: unknown;

  for (const route of routes) {
    try {
      logger.info('sub-agent-runner: attempting route', { family: route.family, model: route.model });
      return await runOnRoute(opts, route, ctx, systemPrompt, triage.complexity);
    } catch (err) {
      // ANY provider error fails over to the next route, not just 429s.
      // Rationale: the native Kimi /coding endpoint returns 403 for an
      // unrecognized User-Agent, and transient 5xx/network errors are common —
      // none of those should kill the task while a healthy fallback exists.
      // Only genuine quota errors poison the 60s exhaustion cache; everything
      // else retries the family fresh on the next task.
      lastError = err;
      if (isQuotaError(err)) markQuotaExhausted(route.family);
      const nextFamily = routes[routes.indexOf(route) + 1]?.family ?? 'none';
      logger.warn('sub-agent-runner: provider fallback', {
        from:   route.family,
        to:     nextFamily,
        reason: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        quota:  isQuotaError(err),
      });
    }
  }

  throw new Error(`sub-agent-runner: all routes failed — last error: ${String(lastError)}`);
}

export function runSubAgentAsync(opts: RunSubAgentOptions): SubAgentHandle {
  const taskId = randomUUID();
  const triage = triageSubAgentModel(opts.task, opts.priorityOverride, opts.kind);
  const policy = opts.notifyPolicy ?? 'done_only';

  insertSubAgentTask(taskId, opts, triage.provider, triage.model);

  logHive('subtask_started', `sub-agent spawned for: ${opts.task.slice(0, 80)}`, opts.parentAgentId ?? undefined, {
    taskId, provider: triage.provider, model: triage.model, complexity: triage.complexity,
  });
  logHive('subtask_triage', `${triage.provider}/${triage.model} (${triage.complexity})`, opts.parentAgentId ?? undefined, {
    taskId, provider: triage.provider, model: triage.model, complexity: triage.complexity,
    kindOverride: opts.kind ?? null,
    codeScore: triage.codeScore,
    proseScore: triage.proseScore,
  });

  // Fire-and-forget — never awaited by caller
  (async () => {
    try {
      const routeResult = await executeSubAgent(opts, triage);
      const result = routeResult.text;

      // Spec 2 + graduated-budget C2: mark blocked when the runner explicitly
      // paused (turn budget / fail-streak — routeResult.exhausted) OR when the
      // text is progress-only. The `exhausted` flag is the fix for the pre-existing
      // done-not-blocked bug: a `[`-prefixed pause string slips past the
      // ^-anchored isProgressOnlyOutput regexes and was silently marked done.
      const isBlocked = routeResult.exhausted || isProgressOnlyOutput(result);

      // When blocked, diagnose whether the task likely needed shell access so
      // the parent agent can self-correct by re-calling with allow_bash: true.
      const SHELL_TASK_RE = /\b(?:curl|wget|git\s+(?:clone|push|pull|commit|log|status)|npm|pip|gh\s+run|fetch\s+logs?|ci\s+logs?|github\s+actions?|bash|shell|execute|docker|ssh|scp)\b/i;
      const likelyNeedsBash = SHELL_TASK_RE.test(opts.task) && !opts.allowedToolOverrides?.includes('bash_run');
      const blockReason = isBlocked
        ? (routeResult.exhausted
            ? 'Sub-agent PAUSED at its turn/fail-streak budget without finishing — re-spawn with priority:\'frontier\' + preload_tools naming the exact tool(s), or drive the loop from the parent. See partial_output for where it stopped.'
            : likelyNeedsBash
              ? 'Task requires shell/git execution — re-call run_subtask with allow_bash: true to enable bash commands'
              : 'Sub-agent returned progress-only output — no actionable result was produced')
        : null;

      if (isBlocked) {
        logger.warn('sub-agent-runner: output classified as progress-only — marking blocked', {
          taskId,
          outputSnippet: result.replace(/\s+/g, ' ').slice(0, 120),
          provider: triage.provider,
          likelyNeedsBash,
        });
      }

      // Spec 6: finalize through detached runtime (default preserves current behavior)
      getDetachedTaskLifecycleRuntime().finalizeTaskRunByRunId({
        taskId,
        runId:  taskId,
        status: isBlocked ? 'blocked' : 'done',
        output: result,
      });

      // Write block_reason to the task row so get_subtask_result can surface it.
      if (isBlocked && blockReason) {
        try {
          getDb().prepare(
            `UPDATE tasks SET block_reason = ? WHERE id = ?`,
          ).run(blockReason, taskId);
        } catch { /* best-effort */ }
      }

      // Hive + taskEvents
      if (isBlocked) {
        logHive('subtask_blocked',
          `sub-agent blocked (progress-only): ${result.slice(0, 80)}`,
          opts.parentAgentId ?? undefined,
          { taskId, provider: triage.provider, model: triage.model, likelyNeedsBash, blockReason },
        );
        // Spec 7: honour notifyPolicy — thread it in the event payload
        if (shouldDeliverTaskUpdate({ notifyPolicy: policy }, 'terminal')) {
          taskEvents.emit('task_blocked', { taskId, partialOutput: result, provider: triage.provider, notifyPolicy: policy });
          notifyParentInbox(taskId, opts, 'blocked', blockReason ?? undefined);
        }
      } else {
        logHive('subtask_complete',
          `sub-agent done: ${result.slice(0, 120)}`,
          opts.parentAgentId ?? undefined,
          { taskId, provider: triage.provider, model: triage.model },
        );
        if (shouldDeliverTaskUpdate({ notifyPolicy: policy }, 'terminal')) {
          taskEvents.emit('task_complete', { taskId, result, provider: triage.provider, model: triage.model, notifyPolicy: policy });
          notifyParentInbox(taskId, opts, 'done');
        }
      }
    } catch (err) {
      const msg        = (err as Error).message;
      const displayMsg = translateClaudeError(err);

      getDetachedTaskLifecycleRuntime().finalizeTaskRunByRunId({
        taskId,
        runId:  taskId,
        status: 'failed',
        error:  msg,
      });

      logHive('subtask_failed', `sub-agent failed: ${displayMsg}`, opts.parentAgentId ?? undefined, { taskId, error: displayMsg });
      if (shouldDeliverTaskUpdate({ notifyPolicy: policy }, 'terminal')) {
        taskEvents.emit('task_failed', { taskId, error: displayMsg, provider: triage.provider, notifyPolicy: policy });
        notifyParentInbox(taskId, opts, 'failed', displayMsg);
      }
      logger.error('sub-agent-runner: task failed', { taskId, error: displayMsg });
    }
  })().catch(() => { /* already logged above */ });

  return { taskId, provider: triage.provider, model: triage.model };
}

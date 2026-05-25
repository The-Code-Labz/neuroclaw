// src/system/sub-agent-runner.ts
// Non-blocking sub-agent execution harness.
//
// runSubAgentAsync() fires immediately and returns — the caller gets a task ID
// and the work happens in a detached Promise. Results are written to:
//   1. The local DB tasks table (status: done/failed, output field)
//   2. Hive Mind events (subtask_complete / subtask_failed / subtask_blocked)
//   3. taskEvents emitter → SSE stream → dashboard

import { randomUUID } from 'crypto';
import { getDb }      from '../db';
import { logHive }    from './hive-mind';
import { taskEvents } from './background-tasks';
import { logger }     from '../utils/logger';
import { translateClaudeError } from '../utils/claudeErrorLabel';
import { config }     from '../config';
import { triageSubAgentModel, type SubAgentProvider } from './sub-agent-triage';
import { streamCodexCliChat }   from '../providers/codex-cli';
import { streamClaudeCliChat }  from '../providers/claude-cli';
import { getClient }            from '../agent/openai-client';
import { isProgressOnlyOutput } from '../utils/progress-only-detector';
import { shouldDeliverTaskUpdate, type TaskNotifyPolicy } from './task-notify-policy';
import { getDetachedTaskLifecycleRuntime } from './detached-task-runtime';

export interface RunSubAgentOptions {
  task:                  string;
  context:               string;
  agentName?:            string;
  parentAgentId?:        string | null;
  parentSessionId?:      string | null;
  priorityOverride?:     string;
  spawnDepth?:           number;           // defaults to 1 for all sub-agent calls
  allowedToolOverrides?: string[];         // tools the parent explicitly permitted
  notifyPolicy?:         TaskNotifyPolicy; // default: 'done_only'
}

export interface SubAgentHandle {
  taskId:   string;
  provider: string;
  model:    string;
}

// ── Provider fallback map (quota-aware routing) ────────────────────────────
// See specs/sub-agent-quota-fallback.md

interface SubAgentRoute {
  provider: SubAgentProvider;
  model:    string;
  family:   string;
}

const PROVIDER_FALLBACK_MAP: Record<string, SubAgentRoute[]> = {
  'kimi-for-coding': [
    { provider: 'kimi-api', model: 'kimi-k2',           family: 'kimi-k2'    },
    { provider: 'voidai',   model: 'claude-sonnet-4-6',  family: 'voidai'     },
  ],
  'kimi-k2': [
    { provider: 'voidai',   model: 'claude-sonnet-4-6',  family: 'voidai'     },
  ],
  'codex': [
    { provider: 'voidai',     model: 'gpt-4o',             family: 'voidai'     },
    { provider: 'claude-cli', model: 'claude-sonnet-4-5',  family: 'claude-cli' },
  ],
  'claude-cli': [
    { provider: 'voidai',   model: 'claude-sonnet-4-6',  family: 'voidai'     },
    { provider: 'kimi-api', model: 'kimi-k2',            family: 'kimi-k2'    },
  ],
  'voidai': [
    { provider: 'claude-cli', model: 'claude-sonnet-4-6', family: 'claude-cli' },
  ],
};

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

const SUB_AGENT_TOOL_INSTRUCTION_PATTERNS = [
  /use\s+`?fs_write`?\s+to\b/gi,
  /call\s+`?bash_run`?\b/gi,
  /write\s+(?:the\s+)?(?:file|output|result)\s+to\b/gi,
  /save\s+(?:the\s+)?(?:file|output|result)\s+(?:to|at)\b/gi,
];

function sanitizeSystemPromptForSubAgent(prompt: string, allowedToolOverrides?: string[]): string {
  const bashAllowed = allowedToolOverrides?.includes('bash_run') ?? false;
  let sanitized = prompt;
  if (!bashAllowed) {
    for (const pattern of SUB_AGENT_TOOL_INSTRUCTION_PATTERNS) {
      sanitized = sanitized.replace(pattern, '[omitted for sub-agent context]');
    }
  }
  const note = bashAllowed
    ? '\n\nNOTE: You are running as a sub-agent. You MAY use bash and git commands to complete this task (e.g. git add, git commit, git push). Return a concise summary of what you did.'
    : '\n\nNOTE: You are running as a sub-agent. Return your output as text. Do not attempt to write files or run shell commands.';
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
    `INSERT OR IGNORE INTO tasks
      (id, title, description, status, notify_policy, agent_id, session_id, task_source, created_at, updated_at)
     VALUES (?, ?, ?, 'doing', ?, ?, ?, 'subtask', datetime('now'), datetime('now'))`,
  ).run(
    taskId,
    opts.task.slice(0, 120),
    opts.task,
    opts.notifyPolicy ?? 'done_only',
    opts.parentAgentId ?? null,
    opts.parentSessionId ?? null,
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
     SET status='done', output=?, terminal_outcome=?, updated_at=datetime('now')
     WHERE id=?`,
  ).run(output, terminalOutcome, taskId);
}

/**
 * Write terminal failure state for a sub-agent task.
 * Exported so the detached-task-runtime default implementation can use it.
 */
export function failSubAgentTask(taskId: string, error: string): void {
  getDb().prepare(
    `UPDATE tasks SET status='failed', output=?, terminal_outcome=NULL, updated_at=datetime('now') WHERE id=?`,
  ).run(JSON.stringify({ error }), taskId);
}

/**
 * Cancel a task intentionally (spec: task-status-extension).
 */
export function cancelTask(taskId: string, reason: string): void {
  getDb().prepare(
    `UPDATE tasks SET status='cancelled', block_reason=?, updated_at=datetime('now') WHERE id=?`,
  ).run(reason, taskId);
}

async function runOnRoute(opts: RunSubAgentOptions, route: SubAgentRoute, ctx: string, systemPrompt: string): Promise<string> {
  if (route.provider === 'codex') {
    let result = '';
    const prompt = ctx ? `Context:\n${ctx}\n\nTask:\n${opts.task}` : opts.task;
    for await (const chunk of streamCodexCliChat({
      prompt,
      systemPrompt,
      model:     route.model,
      agentId:   opts.parentAgentId,
      sessionId: opts.parentSessionId ?? undefined,
    })) {
      result += chunk;
    }
    return result;
  }

  if (route.provider === 'claude-cli') {
    let result = '';
    const prompt = ctx ? `Context:\n${ctx}\n\nTask:\n${opts.task}` : opts.task;
    for await (const chunk of streamClaudeCliChat({
      prompt,
      systemPrompt,
      model:     route.model,
      agentId:   null,
      sessionId: opts.parentSessionId ?? undefined,
      noMcp:     true,
    })) {
      result += chunk;
    }
    return result;
  }

  // voidai / kimi-api / default
  const client = getClient();
  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...(ctx ? [{ role: 'user' as const, content: `Context:\n${ctx}` }] : []),
    { role: 'user' as const, content: opts.task },
  ];
  const response = await client.chat.completions.create({
    model:    route.model,
    messages,
    stream:   false,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (response as any).choices?.[0]?.message?.content ?? '';
}

async function executeSubAgent(opts: RunSubAgentOptions, triage: ReturnType<typeof triageSubAgentModel>): Promise<string> {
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

  const primaryRoute: SubAgentRoute = { provider: triage.provider, model: triage.model, family: triage.family };
  const fallbacks = PROVIDER_FALLBACK_MAP[triage.family] ?? [];
  const routes = [primaryRoute, ...fallbacks].filter(r => !isQuotaExhausted(r.family));

  if (routes.length === 0) {
    throw new Error(`sub-agent-runner: all providers quota-exhausted for task (primary: ${triage.family})`);
  }

  let lastError: unknown;

  for (const route of routes) {
    try {
      logger.info('sub-agent-runner: attempting route', { family: route.family, model: route.model });
      return await runOnRoute(opts, route, ctx, systemPrompt);
    } catch (err) {
      if (isQuotaError(err)) {
        markQuotaExhausted(route.family);
        const nextFamily = routes[routes.indexOf(route) + 1]?.family ?? 'none';
        logger.warn('sub-agent-runner: provider fallback', { from: route.family, to: nextFamily, reason: '429 quota exhausted' });
        lastError = err;
        continue;
      }
      throw err;
    }
  }

  throw new Error(`sub-agent-runner: all providers quota-exhausted — last error: ${String(lastError)}`);
}

export function runSubAgentAsync(opts: RunSubAgentOptions): SubAgentHandle {
  const taskId = randomUUID();
  const triage = triageSubAgentModel(opts.task, opts.priorityOverride);
  const policy = opts.notifyPolicy ?? 'done_only';

  insertSubAgentTask(taskId, opts, triage.provider, triage.model);

  logHive('subtask_started', `sub-agent spawned for: ${opts.task.slice(0, 80)}`, opts.parentAgentId ?? undefined, {
    taskId, provider: triage.provider, model: triage.model, complexity: triage.complexity,
  });
  logHive('subtask_triage', `${triage.provider}/${triage.model} (${triage.complexity})`, opts.parentAgentId ?? undefined, {
    taskId, provider: triage.provider, model: triage.model, complexity: triage.complexity,
  });

  // Fire-and-forget — never awaited by caller
  (async () => {
    try {
      const result = await executeSubAgent(opts, triage);

      // Spec 2: progress-only detection — marks blocked instead of done
      const isBlocked = isProgressOnlyOutput(result);

      if (isBlocked) {
        logger.warn('sub-agent-runner: output classified as progress-only — marking blocked', {
          taskId,
          outputSnippet: result.replace(/\s+/g, ' ').slice(0, 120),
          provider: triage.provider,
        });
      }

      // Spec 6: finalize through detached runtime (default preserves current behavior)
      getDetachedTaskLifecycleRuntime().finalizeTaskRunByRunId({
        taskId,
        runId:  taskId,
        status: isBlocked ? 'blocked' : 'done',
        output: result,
      });

      // Hive + taskEvents
      if (isBlocked) {
        logHive('subtask_blocked',
          `sub-agent blocked (progress-only): ${result.slice(0, 80)}`,
          opts.parentAgentId ?? undefined,
          { taskId, provider: triage.provider, model: triage.model },
        );
        // Spec 7: honour notifyPolicy — thread it in the event payload
        if (shouldDeliverTaskUpdate({ notifyPolicy: policy }, 'terminal')) {
          taskEvents.emit('task_blocked', { taskId, partialOutput: result, provider: triage.provider, notifyPolicy: policy });
        }
      } else {
        logHive('subtask_complete',
          `sub-agent done: ${result.slice(0, 120)}`,
          opts.parentAgentId ?? undefined,
          { taskId, provider: triage.provider, model: triage.model },
        );
        if (shouldDeliverTaskUpdate({ notifyPolicy: policy }, 'terminal')) {
          taskEvents.emit('task_complete', { taskId, result, provider: triage.provider, model: triage.model, notifyPolicy: policy });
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
      }
      logger.error('sub-agent-runner: task failed', { taskId, error: displayMsg });
    }
  })().catch(() => { /* already logged above */ });

  return { taskId, provider: triage.provider, model: triage.model };
}

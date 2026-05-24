// src/system/sub-agent-runner.ts
// Non-blocking sub-agent execution harness.
//
// runSubAgentAsync() fires immediately and returns — the caller gets a task ID
// and the work happens in a detached Promise. Results are written to:
//   1. The local DB tasks table (status: done/failed, output field)
//   2. Hive Mind events (subtask_complete / subtask_failed)
//   3. taskEvents emitter → SSE stream → dashboard

import { randomUUID } from 'crypto';
import { getDb }      from '../db';
import { logHive }    from './hive-mind';
import { taskEvents } from './background-tasks';
import { logger }     from '../utils/logger';
import { translateClaudeError } from '../utils/claudeErrorLabel';
import { config }     from '../config';
import { triageSubAgentModel, getVoidAiFallbackModel } from './sub-agent-triage';
import { streamCodexCliChat }      from '../providers/codex-cli';
import { streamClaudeCliChat, ClaudeCliRateLimitError } from '../providers/claude-cli';
import { getClient }               from '../agent/openai-client';

export interface RunSubAgentOptions {
  task:             string;
  context:          string;
  agentName?:       string;
  parentAgentId?:   string | null;
  parentSessionId?: string | null;
  priorityOverride?: string;
}

export interface SubAgentHandle {
  taskId:   string;
  provider: string;
  model:    string;
}

function truncateContext(text: string): string {
  const limit = config.subAgent.contextLimitTokens * 4; // rough chars per token
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '\n[...truncated]';
}

function insertSubAgentTask(taskId: string, opts: RunSubAgentOptions, provider: string, model: string): void {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO tasks
      (id, title, description, status, agent_id, session_id, created_at, updated_at)
     VALUES (?, ?, ?, 'doing', ?, ?, datetime('now'), datetime('now'))`,
  ).run(
    taskId,
    opts.task.slice(0, 120),
    opts.task,
    opts.parentAgentId ?? null,
    opts.parentSessionId ?? null,
  );
}

function resolveSubAgentTask(taskId: string, output: string): void {
  getDb().prepare(
    `UPDATE tasks SET status='done', output=?, updated_at=datetime('now') WHERE id=?`,
  ).run(output, taskId);
}

function failSubAgentTask(taskId: string, error: string): void {
  getDb().prepare(
    `UPDATE tasks SET status='failed', output=?, updated_at=datetime('now') WHERE id=?`,
  ).run(JSON.stringify({ error }), taskId);
}

async function executeSubAgent(opts: RunSubAgentOptions, triage: ReturnType<typeof triageSubAgentModel>): Promise<string> {
  const ctx = truncateContext(opts.context);

  // Persona lookup: if agentName matches an active agent in the DB, use its
  // system_prompt so the sub-agent inherits the specialist's full persona.
  // Fallback to a generic prompt if the name is unknown or DB lookup fails.
  // BEGIN IMMEDIATE is not required here — this is a read-only SELECT with no
  // paired write in the same transaction. Isolation is provided by the write
  // side's atomic UPDATE in resolveSubAgentTask/failSubAgentTask.
  let systemPrompt = 'You are a focused sub-agent. Complete the assigned task concisely and accurately.';
  if (opts.agentName) {
    try {
      const agentRow = getDb().prepare(
        `SELECT system_prompt FROM agents WHERE lower(name) = lower(?) AND status = 'active' LIMIT 1`,
      ).get(opts.agentName) as { system_prompt: string | null } | undefined;
      systemPrompt = agentRow?.system_prompt
        ?? `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`;
    } catch {
      systemPrompt = `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`;
    }
  }

  if (triage.provider === 'codex') {
    let result = '';
    const prompt = ctx ? `Context:\n${ctx}\n\nTask:\n${opts.task}` : opts.task;
    for await (const chunk of streamCodexCliChat({
      prompt,
      systemPrompt,
      model:     triage.model,
      agentId:   opts.parentAgentId,
      sessionId: opts.parentSessionId ?? undefined,
    })) {
      result += chunk;
    }
    return result;
  }

  if (triage.provider === 'claude-cli') {
    try {
      let result = '';
      const prompt = ctx ? `Context:\n${ctx}\n\nTask:\n${opts.task}` : opts.task;
      for await (const chunk of streamClaudeCliChat({
        prompt,
        systemPrompt,
        model:     triage.model,
        // Sub-agents are lightweight text workers — skip all MCP servers (NeuroClaw
        // in-process, Composio, user-registered HTTP servers). Inheriting the parent's
        // agentId causes 230+ tool definitions to be sent to the API, which triggers
        // invalid_request on Haiku and overflows context on all models.
        agentId:   null,
        sessionId: opts.parentSessionId ?? undefined,
        noMcp:     true,
      })) {
        result += chunk;
      }
      return result;
    } catch (err) {
      if (err instanceof ClaudeCliRateLimitError) {
        const fallbackModel = getVoidAiFallbackModel(triage.complexity);
        logger.warn('sub-agent-runner: claude-cli rate limited, falling back to voidai', { fallbackModel, complexity: triage.complexity });
        const client = getClient();
        const messages = [
          { role: 'system' as const, content: systemPrompt },
          ...(ctx ? [{ role: 'user' as const, content: `Context:\n${ctx}` }] : []),
          { role: 'user' as const, content: opts.task },
        ];
        const response = await client.chat.completions.create({ model: fallbackModel, messages, stream: false });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (response as any).choices?.[0]?.message?.content ?? '';
      }
      throw err;
    }
  }

  // VoidAI (OpenAI-compat fallback)
  const client = getClient();
  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...(ctx ? [{ role: 'user' as const, content: `Context:\n${ctx}` }] : []),
    { role: 'user' as const, content: opts.task },
  ];
  const response = await client.chat.completions.create({
    model:    triage.model,
    messages,
    stream:   false,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (response as any).choices?.[0]?.message?.content ?? '';
}

export function runSubAgentAsync(opts: RunSubAgentOptions): SubAgentHandle {
  const taskId = randomUUID();
  const triage = triageSubAgentModel(opts.task, opts.priorityOverride);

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
      resolveSubAgentTask(taskId, result);
      logHive('subtask_complete', `sub-agent done: ${result.slice(0, 120)}`, opts.parentAgentId ?? undefined, {
        taskId, provider: triage.provider, model: triage.model,
      });
      taskEvents.emit('task_complete', { taskId, result, provider: triage.provider, model: triage.model });
    } catch (err) {
      const msg = (err as Error).message;
      const displayMsg = translateClaudeError(err);
      failSubAgentTask(taskId, msg);
      logHive('subtask_failed', `sub-agent failed: ${displayMsg}`, opts.parentAgentId ?? undefined, { taskId, error: displayMsg });
      taskEvents.emit('task_failed', { taskId, error: displayMsg });
      logger.error('sub-agent-runner: task failed', { taskId, error: displayMsg });
    }
  })().catch(() => { /* already logged above */ });

  return { taskId, provider: triage.provider, model: triage.model };
}

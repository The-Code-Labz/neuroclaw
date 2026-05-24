// archon-task-bridge.ts
// Intercepts MCP Archon task write calls and routes them to SQLite first.
// Dashboard SQLite is the canonical source of truth.
// This module is called from the MCP tool dispatch wrapper (mcp-registry-adapter.ts),
// not from registry.ts directly.

import { createTask, updateTask, getTaskById, getTaskByArchonId, getTasks, archiveTask } from './task-manager';
import type { AppTask, TaskStatus } from './task-manager';
import { logger } from '../utils/logger';

export type TaskSourceValue = 'dashboard' | 'archon' | 'subtask' | 'background';

export interface ArchonTaskInput {
  title?:          string;
  description?:    string;
  status?:         TaskStatus;
  assignee?:       string;
  project_id?:     string;
  parent_task_id?: string;
  feature?:        string;
  priority?:       'low' | 'medium' | 'high' | 'critical';
  task_order?:     number;
}

// ── Shape adapter ──────────────────────────────────────────────────────────────

function toArchonShape(task: AppTask): Record<string, unknown> {
  if (!task) return { success: false, message: 'Task not found' };
  return {
    success: true,
    task: {
      id:          task.id,
      title:       task.title,
      description: task.description,
      status:      task.status,
      assignee:    task.assignee,
      project_id:  task.project_id,
      feature:     task.feature,
      priority:    task.priority_level,
      created_at:  task.created_at,
      updated_at:  task.updated_at,
    },
  };
}

// ── Bridge operations ──────────────────────────────────────────────────────────

export async function bridgeCreateTask(input: ArchonTaskInput): Promise<Record<string, unknown>> {
  const task = await createTask(
    input.title ?? 'Untitled',
    {
      description:    input.description ?? '',
      status:         input.status ?? 'todo',
      assignee:       input.assignee ?? 'User',
      project_id:     input.project_id,
      parent_task_id: input.parent_task_id,
      feature:        input.feature ?? undefined,
      priority_level: input.priority ?? 'medium',
      task_order:     input.task_order ?? 0,
      task_source:    'archon',
    },
  );

  logger.info('archon-bridge: task created via MCP → SQLite', { taskId: task.id, title: task.title });
  return toArchonShape(task);
}

export function bridgeUpdateTask(
  taskId:  string,
  updates: Partial<ArchonTaskInput>,
): Record<string, unknown> | null {
  // Try direct SQLite ID first, then archon_task_id lookup
  const task = getTaskById(taskId) ?? getTaskByArchonId(taskId);
  if (!task) {
    logger.warn('archon-bridge: task not found for update', { taskId });
    return null;
  }

  // Use !== undefined for ALL fields — falsy check silently drops empty string updates
  updateTask(task.id, {
    ...(updates.title       !== undefined && { title: updates.title }),
    ...(updates.description !== undefined && { description: updates.description }),
    ...(updates.status      !== undefined && { status: updates.status }),
    ...(updates.assignee    !== undefined && { assignee: updates.assignee }),
    ...(updates.feature     !== undefined && { feature: updates.feature }),
    ...(updates.priority    !== undefined && { priority_level: updates.priority }),
    ...(updates.task_order  !== undefined && { task_order: updates.task_order }),
  });

  const updated = getTaskById(task.id);
  logger.info('archon-bridge: task updated via MCP → SQLite', { taskId: task.id });
  return updated ? toArchonShape(updated) : null;
}

export function bridgeDeleteTask(taskId: string): Record<string, unknown> {
  const task = getTaskById(taskId) ?? getTaskByArchonId(taskId);
  if (!task) {
    return { success: false, message: 'Task not found' };
  }
  archiveTask(task.id, 'archon-mcp');
  logger.info('archon-bridge: task archived via MCP → SQLite', { taskId: task.id });
  return { success: true, message: 'Task archived' };
}

export function bridgeFindTasks(params: {
  query?:          string;
  filter_by?:      string;
  filter_value?:   string;
  task_id?:        string;
  project_id?:     string;
  include_closed?: boolean;
}): Record<string, unknown> {
  // Single task lookup by ID
  if (params.task_id) {
    const task = getTaskById(params.task_id) ?? getTaskByArchonId(params.task_id);
    if (!task) return { success: false, tasks: [], total_count: 0, count: 0 };
    return { success: true, tasks: [(toArchonShape(task) as { task: unknown }).task], total_count: 1, count: 1 };
  }

  const status = params.filter_by === 'status' ? (params.filter_value as TaskStatus) : undefined;
  const tasks = getTasks(status, {
    project_id:       params.project_id ?? undefined,
    include_archived: params.include_closed ?? false,
  });

  // Apply query filter client-side if provided
  const filtered = params.query
    ? tasks.filter(t =>
        t.title.toLowerCase().includes(params.query!.toLowerCase()) ||
        (t.description ?? '').toLowerCase().includes(params.query!.toLowerCase())
      )
    : tasks;

  return {
    success:     true,
    tasks:       filtered.map(t => (toArchonShape(t) as { task: unknown }).task),
    total_count: filtered.length,
    count:       filtered.length,
    query:       params.query ?? null,
  };
}

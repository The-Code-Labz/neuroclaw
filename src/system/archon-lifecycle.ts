import { callRegisteredTool } from '../mcp/mcp-registry';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

// Archon (coleam00/Archon + Supabase) uses UUID primary keys.
// Update ARCHON_TASK_ID_RE if your instance uses a different ID format.
const ARCHON_TASK_ID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

// Must match the server name registered in NeuroClaw's MCP Servers tab exactly.
const ARCHON_SERVER_NAME = 'archon';

export function extractArchonTaskIds(text: string): string[] {
  return [...new Set([...(text.matchAll(ARCHON_TASK_ID_RE))].map(m => m[1].toLowerCase()))];
}

/**
 * Call before the provider dispatch in chatStream().
 * Marks any Archon task IDs found in the message as "doing".
 * Returns found task IDs to pass to onTaskComplete(). Never throws.
 */
export async function onTaskStart(
  message:   string,
  agentId:   string,
  sessionId: string,
): Promise<string[]> {
  const taskIds = extractArchonTaskIds(message);
  if (taskIds.length === 0) return [];

  for (const taskId of taskIds) {
    try {
      await callRegisteredTool(ARCHON_SERVER_NAME, 'manage_task', {
        action:  'update',
        task_id: taskId,
        status:  'doing',
      });
      logHive(
        'archon_task_started',
        `Archon task ${taskId} marked doing`,
        agentId || undefined,
        { taskId },
        undefined,
        sessionId,
      );
    } catch (err) {
      logger.warn('archon-lifecycle: onTaskStart failed', {
        taskId,
        err: (err as Error).message,
      });
    }
  }
  return taskIds;
}

/**
 * Call in the finally block of chatStream() after streaming completes.
 * Marks Archon tasks as "review". Never throws.
 */
export async function onTaskComplete(
  taskIds:   string[],
  agentId:   string,
  sessionId: string,
): Promise<void> {
  for (const taskId of taskIds) {
    try {
      await callRegisteredTool(ARCHON_SERVER_NAME, 'manage_task', {
        action:  'update',
        task_id: taskId,
        status:  'review',
      });
      logHive(
        'archon_task_reviewed',
        `Archon task ${taskId} marked review`,
        agentId || undefined,
        { taskId },
        undefined,
        sessionId,
      );
    } catch (err) {
      logger.warn('archon-lifecycle: onTaskComplete failed', {
        taskId,
        err: (err as Error).message,
      });
    }
  }
}

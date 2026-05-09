import { getDb, getAgentByName, enqueueJob } from '../db';
import { updateTask } from './task-manager';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

const STUCK_THRESHOLD_MS = 2 * 60 * 60 * 1000;
const MAX_RECOVERIES     = 3;
const POLL_INTERVAL_MS   = 10 * 60 * 1000;

interface StuckTaskRow {
  id:            string;
  title:         string;
  description:   string | null;
  agent_id:      string | null;
  assignee:      string;
  failure_count: number;
  agent_name:    string | null;
  agent_status:  string | null;
}

async function recoverStuckTasks(): Promise<void> {
  const threshold = new Date(Date.now() - STUCK_THRESHOLD_MS).toISOString();
  const db = getDb();

  const stuck = db.prepare(`
    SELECT t.id, t.title, t.description, t.agent_id, t.assignee, t.failure_count,
           a.name AS agent_name, a.status AS agent_status
    FROM tasks t
    LEFT JOIN agents a ON a.id = t.agent_id
    WHERE t.status  = 'doing'
      AND t.archived = 0
      AND t.updated_at < ?
      AND NOT EXISTS (
        SELECT 1 FROM job_queue jq
        WHERE jq.status IN ('pending', 'claimed')
          AND json_extract(jq.payload, '$.taskId') = t.id
      )
  `).all(threshold) as StuckTaskRow[];

  if (stuck.length === 0) return;
  logger.info(`task-watchdog: found ${stuck.length} stuck task(s)`);

  for (const task of stuck) {
    const newFailureCount = task.failure_count + 1;

    if (newFailureCount >= MAX_RECOVERIES) {
      updateTask(task.id, {
        status:        'failed',
        failure_count: newFailureCount,
        last_error:    'Stuck: exceeded recovery limit after 3 attempts',
      });
      logHive('task_recovered', `Task "${task.title}" marked failed after ${newFailureCount} stuck recoveries`, undefined, {
        taskId: task.id, action: 'failed', failureCount: newFailureCount,
      });
      logger.warn(`task-watchdog: task "${task.title}" (${task.id}) marked failed — exceeded recovery limit`);
      continue;
    }

    updateTask(task.id, { status: 'todo', failure_count: newFailureCount });

    let agentId   = task.agent_id ?? null;
    let agentName = task.agent_name ?? null;

    if (!agentId && task.assignee && task.assignee !== 'User') {
      const resolved = getAgentByName(task.assignee);
      if (resolved && resolved.status === 'active') {
        agentId   = resolved.id;
        agentName = resolved.name;
      }
    }

    if (agentId && agentName) {
      enqueueJob('agent_task', {
        taskId:          task.id,
        agentId,
        agentName,
        taskTitle:       task.title,
        taskDescription: task.description ?? '',
      });
      logHive('task_recovered', `Task "${task.title}" recovered and re-enqueued for ${agentName}`, agentId, {
        taskId: task.id, action: 're-enqueued', failureCount: newFailureCount,
      });
      logger.info(`task-watchdog: re-enqueued "${task.title}" for agent ${agentName}`);
    } else {
      logHive('task_recovered', `Task "${task.title}" reset to todo (no agent resolved)`, undefined, {
        taskId: task.id, action: 'reset-only', failureCount: newFailureCount, assignee: task.assignee,
      });
      logger.info(`task-watchdog: reset "${task.title}" to todo — no agent resolved from assignee="${task.assignee}"`);
    }
  }
}

let watchdogTimer: NodeJS.Timeout | null = null;

export function startTaskWatchdog(): void {
  recoverStuckTasks().catch(err =>
    logger.warn('task-watchdog: initial scan error', { error: (err as Error).message }),
  );
  watchdogTimer = setInterval(() => {
    recoverStuckTasks().catch(err =>
      logger.warn('task-watchdog: scan error', { error: (err as Error).message }),
    );
  }, POLL_INTERVAL_MS);
  logger.info('task-watchdog: started (2h threshold, 10m interval)');
}

export function stopTaskWatchdog(): void {
  if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
}

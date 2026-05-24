import {
  claimNextJob, completeJob, failJob, recoverStaleClaims,
  createSession, getAgentById,
  type BackgroundAgentPayload, type CronRunPayload, type AgentTaskPayload,
} from '../db';
import { completeBackgroundTask, failBackgroundTask, getTask } from './background-tasks';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';
import { translateClaudeError, isTimeoutAbort } from '../utils/claudeErrorLabel';

async function requeueJobWithoutAttemptIncrement(jobId: string): Promise<void> {
  const { getDb } = await import('../db');
  getDb().prepare(
    `UPDATE jobs
     SET claimed_by  = NULL,
         claimed_at  = NULL,
         status      = 'pending',
         updated_at  = datetime('now')
     WHERE id = ?`
  ).run(jobId);
  logger.info('job-worker: job requeued for quota fallback (attempts unchanged)', { jobId });
}

function isQuotaError(err: unknown): boolean {
  const msg    = err instanceof Error ? err.message : String(err);
  const status = (err as any)?.httpStatus ?? (err as any)?.status;
  return status === 429 || msg.includes('rate limit') || msg.includes('usage limit') || msg.includes('quota');
}

let workerTimer: NodeJS.Timeout | null = null;

export function startJobWorker(): void {
  const stale = recoverStaleClaims();
  if (stale > 0) logger.info(`job-worker: recovered ${stale} stale claimed job(s)`);
  workerTimer = setInterval(() => {
    _pollOnce().catch((err) => {
      logger.error('job-worker: unexpected poll error', { error: err instanceof Error ? err.message : String(err) });
    });
  }, 200);
  logger.info('job-worker: started');
}

export function stopJobWorker(): void {
  if (workerTimer) { clearInterval(workerTimer); workerTimer = null; }
}

// Each 200ms tick claims and dispatches one job. Since claimNextJob uses an
// IMMEDIATE transaction, concurrent ticks cannot double-claim. Multiple LLM
// jobs run concurrently (intentional — one worker, many in-flight promises).
async function _pollOnce(): Promise<void> {
  const job = claimNextJob();
  if (!job) return;

  logHive('job_claimed', `job-worker: Job worker claimed ${job.type} job (attempt ${job.attempts})`, undefined, { jobId: job.id });

  try {
    let result: string;
    if (job.type === 'background_agent') {
      result = await _runBackgroundAgent(JSON.parse(job.payload) as BackgroundAgentPayload);
    } else if (job.type === 'agent_task') {
      result = await _runAgentTask(JSON.parse(job.payload) as AgentTaskPayload, job.attempts, job.max_attempts);
    } else {
      result = await _runCronJob(JSON.parse(job.payload) as CronRunPayload);
    }
    completeJob(job.id, result);
    logHive('job_done', `job-worker: Job ${job.type} completed`, undefined, { jobId: job.id });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const displayError = translateClaudeError(err);
    // 429 quota errors: requeue without burning retry budget.
    if (isQuotaError(err)) {
      await requeueJobWithoutAttemptIncrement(job.id);
      logger.warn('job-worker: quota 429 — requeued without burning retry', { jobId: job.id, type: job.type });
      logHive('job_quota_requeued', `job-worker: Job ${job.type} requeued (quota 429)`, undefined, { jobId: job.id });
      return;
    }
    failJob(job.id, error);
    logHive('job_failed', `job-worker: Job ${job.type} failed: ${displayError.slice(0, 120)}`, undefined, {
      jobId: job.id, attempt: job.attempts,
    });
    logger.error('job-worker: job failed', { jobId: job.id, type: job.type, error: displayError });
  }
}

async function _runBackgroundAgent(payload: BackgroundAgentPayload): Promise<string> {
  // Dynamic import avoids the registry → alfred → registry circular dep.
  const { chatStream } = await import('../agent/alfred');
  let response = '';
  try {
    await chatStream(
      payload.taskDescription,
      payload.sessionId,
      (chunk) => { response += chunk; },
      payload.systemPrompt,
      payload.agentId,
      undefined,
      undefined,
      undefined,
      payload.runId,
    );
    const task = getTask(payload.taskId);
    if (!task) {
      logger.warn('job-worker: background task not in memory (post-restart run), skipping SSE emit', {
        taskId: payload.taskId, agentName: payload.agentName,
      });
    } else {
      completeBackgroundTask(payload.taskId, response, true);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    failBackgroundTask(payload.taskId, error);
    throw err;
  }
  return response;
}

async function _runAgentTask(payload: AgentTaskPayload, attempts: number, maxAttempts: number): Promise<string> {
  const { chatStream } = await import('../agent/alfred');
  const { updateTask } = await import('../system/task-manager');

  const agent = getAgentById(payload.agentId);
  if (!agent) throw new Error(`agent_task: agent ${payload.agentId} not found`);

  const sessionId = createSession(payload.agentId, `Task: ${payload.taskTitle.slice(0, 60)}`, 'agent_task');
  updateTask(payload.taskId, { status: 'doing' });

  const userMessage = payload.taskDescription
    ? `${payload.taskTitle}\n\n${payload.taskDescription}`
    : payload.taskTitle;

  let response = '';
  try {
    await chatStream(
      userMessage,
      sessionId,
      (chunk) => { response += chunk; },
      agent.system_prompt ?? '',
      payload.agentId,
    );
    // Route through 'review' — applyHoldoutVerdict() fires automatically via
    // setImmediate in task-manager.ts and will advance to done/todo/failed.
    updateTask(payload.taskId, { status: 'review', output: response });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const displayError = translateClaudeError(err);
    const isAbort = isTimeoutAbort(err);
    const isLastAttempt = attempts >= maxAttempts;
    // Abort/timeout errors are non-retriable: the same job will time out
    // identically on every retry, burning quota + concurrency slots. Fail
    // immediately instead of consuming further attempts.
    const shouldFail = isLastAttempt || isAbort;
    const { getDb } = await import('../db');
    const currentTask = getDb().prepare('SELECT failure_count FROM tasks WHERE id = ?').get(payload.taskId) as { failure_count: number } | undefined;
    const newFailureCount = (currentTask?.failure_count ?? 0) + 1;
    updateTask(payload.taskId, {
      status:        shouldFail ? 'failed' : 'todo',
      failure_count: newFailureCount,
      last_error:    shouldFail ? displayError : undefined,
    });
    if (isAbort) {
      logger.warn('job-worker: aborting retry — abort error is non-retriable', {
        taskId: payload.taskId, attempts, maxAttempts, error: displayError,
      });
    }
    // Preserve the original Error reference so callers still see the SDK's
    // type/name — only the logged message was rewritten above.
    void error;
    throw err;
  }
  return response;
}

async function _runCronJob(payload: CronRunPayload): Promise<string> {
  const { executeJobNow } = await import('./cron-scheduler');
  const runId = await executeJobNow(payload.jobId, payload.triggeredBy);
  return runId;
}

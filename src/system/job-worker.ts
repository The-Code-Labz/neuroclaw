import {
  claimNextJob, completeJob, failJob, recoverStaleClaims,
  type BackgroundAgentPayload, type CronRunPayload,
} from '../db';
import { completeBackgroundTask, failBackgroundTask } from './background-tasks';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

let workerTimer: NodeJS.Timeout | null = null;

export function startJobWorker(): void {
  const stale = recoverStaleClaims();
  if (stale > 0) logger.info(`Job worker: recovered ${stale} stale claimed job(s)`);
  workerTimer = setInterval(() => { void _pollOnce(); }, 200);
  logger.info('Job worker started');
}

export function stopJobWorker(): void {
  if (workerTimer) { clearInterval(workerTimer); workerTimer = null; }
}

async function _pollOnce(): Promise<void> {
  const job = claimNextJob();
  if (!job) return;

  logHive(
    'job_claimed',
    `Job worker claimed ${job.type} job (attempt ${job.attempts})`,
    undefined,
    { jobId: job.id },
  );

  try {
    let result: string;
    if (job.type === 'background_agent') {
      result = await _runBackgroundAgent(JSON.parse(job.payload) as BackgroundAgentPayload);
    } else {
      result = await _runCronJob(JSON.parse(job.payload) as CronRunPayload);
    }
    completeJob(job.id, result);
    logHive('job_done', `Job ${job.type} completed`, undefined, { jobId: job.id });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    failJob(job.id, error);
    logHive('job_failed', `Job ${job.type} failed: ${error.slice(0, 120)}`, undefined, {
      jobId: job.id, attempt: job.attempts,
    });
    logger.error('Job worker: job failed', { jobId: job.id, type: job.type, error });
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
    completeBackgroundTask(payload.taskId, response, true);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    failBackgroundTask(payload.taskId, error);
    throw err;
  }
  return response;
}

async function _runCronJob(payload: CronRunPayload): Promise<string> {
  const { executeJobNow } = await import('./cron-scheduler');
  const runId = await executeJobNow(payload.jobId, payload.triggeredBy);
  return runId;
}

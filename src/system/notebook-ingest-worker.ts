// Notebook async-ingestion worker (spec: notebook-rag-v2 §4.4).
//
// A dedicated, lightweight poll loop — NOT the generic job_queue dispatcher. The
// job_queue.type column has a hard SQL CHECK constraint; a new type would need a
// table rebuild. This domain table (doc_notebook_ingest_jobs) keeps the fetch →
// parse → embed → done state machine explicit and decoupled.
//
// One job at a time (ingestion is IO/CPU heavy: URL fetch + DocuFlow parse +
// per-chunk embedding). Fail-soft: a job that throws is marked 'failed' with the
// error string; the loop keeps draining. Gated by notebookAsyncIngestEnabled() —
// when off the worker idles (no claims), so behaviour is byte-identical.

import { claimNextIngestJob, updateIngestJob, recoverStaleIngestJobs, type IngestJobRow } from '../db';
import { addNotebookSource, notebookAsyncIngestEnabled } from './doc-notebooks';
import { logger } from '../utils/logger';

let timer: NodeJS.Timeout | null = null;
let running = 0;   // concurrent job counter; slow jobs never overlap beyond the concurrency limit

const CONCURRENCY = Math.max(1, parseInt(process.env.NOTEBOOK_INGEST_WORKER_CONCURRENCY ?? '3', 10)) || 3;
const MAX_RETRIES = Math.max(0, parseInt(process.env.NOTEBOOK_INGEST_MAX_RETRIES ?? '2', 10)) || 2;
const POLL_MS     = Math.max(100, parseInt(process.env.NOTEBOOK_INGEST_WORKER_POLL_MS ?? '400', 10)) || 400;

export function startNotebookIngestWorker(): void {
  const recovered = recoverStaleIngestJobs();
  if (recovered > 0) logger.info(`notebook-ingest: recovered ${recovered} stale ingest job(s)`);
  timer = setInterval(() => {
    _tick().catch((err) => logger.error('notebook-ingest: unexpected tick error', {
      error: err instanceof Error ? err.message : String(err),
    }));
  }, POLL_MS);
  logger.info('notebook-ingest: worker started', { concurrency: CONCURRENCY, maxRetries: MAX_RETRIES, pollMs: POLL_MS });
}

export function stopNotebookIngestWorker(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

function onShutdown(): void {
  stopNotebookIngestWorker();
}

// Best-effort cleanup on graceful exits. Node PID1 (init:true containers) may skip
// these signals, but local systemd/nodemon exits fire SIGTERM/SIGINT reliably.
process.once('SIGTERM', onShutdown);
process.once('SIGINT', onShutdown);
process.once('exit', onShutdown);

async function _tick(): Promise<void> {
  if (!notebookAsyncIngestEnabled()) return;
  if (running >= CONCURRENCY) return;
  const job = claimNextIngestJob();
  if (!job) return;
  running++;
  _run(job).finally(() => running--);
}

async function _run(job: IngestJobRow): Promise<void> {
  try {
    logger.info('notebook-ingest: processing job', { jobId: job.id, notebookId: job.notebook_id, retry: job.retry_count });
    const r = await addNotebookSource({
      notebookId: job.notebook_id,
      source:     job.source,
      sessionId:  job.session_id,
      agentId:    job.agent_id,
      onProgress: (stage, progress) => {
        // Map the source stages to the job status enum; 'summarizing' is reserved
        // for Stage 2 and not emitted here.
        updateIngestJob(job.id, { status: stage, progress });
      },
    });
    if (r.ok && r.data) {
      updateIngestJob(job.id, { status: 'done', progress: 100, attachment_id: r.data.attachment_id, error: null });
      logger.info('notebook-ingest: job done', { jobId: job.id, attachmentId: r.data.attachment_id });
    } else {
      _markFailed(job, r.error ?? 'ingestion failed');
    }
  } catch (err) {
    _markFailed(job, err instanceof Error ? err.message : String(err));
  }
}

function _markFailed(job: IngestJobRow, error: string): void {
  const willRetry = job.retry_count < MAX_RETRIES;
  if (willRetry) {
    updateIngestJob(job.id, {
      status: 'pending',
      error,
      progress: 0,
      retry_count: job.retry_count + 1,
    });
    logger.warn('notebook-ingest: job failed, will retry', { jobId: job.id, error, retry: job.retry_count + 1 });
  } else {
    updateIngestJob(job.id, { status: 'failed', error });
    logger.warn('notebook-ingest: job failed permanently', { jobId: job.id, error, retries: job.retry_count });
  }
}

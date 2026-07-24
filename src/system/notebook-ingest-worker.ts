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

import { claimNextIngestJob, updateIngestJob, recoverStaleIngestJobs } from '../db';
import { addNotebookSource, notebookAsyncIngestEnabled } from './doc-notebooks';
import { logger } from '../utils/logger';

let timer: NodeJS.Timeout | null = null;
let running = false;   // single-flight guard so a slow job never overlaps a tick

export function startNotebookIngestWorker(): void {
  const recovered = recoverStaleIngestJobs();
  if (recovered > 0) logger.info(`notebook-ingest: recovered ${recovered} stale ingest job(s)`);
  timer = setInterval(() => {
    _tick().catch((err) => logger.error('notebook-ingest: unexpected tick error', {
      error: err instanceof Error ? err.message : String(err),
    }));
  }, 400);
  logger.info('notebook-ingest: worker started');
}

export function stopNotebookIngestWorker(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

async function _tick(): Promise<void> {
  if (running) return;
  if (!notebookAsyncIngestEnabled()) return;   // dormant unless opted in
  const job = claimNextIngestJob();
  if (!job) return;
  running = true;
  try {
    logger.info('notebook-ingest: processing job', { jobId: job.id, notebookId: job.notebook_id });
    const r = await addNotebookSource({
      notebookId: job.notebook_id,
      source:     job.source,
      sessionId:  job.session_id,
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
      updateIngestJob(job.id, { status: 'failed', error: r.error ?? 'ingestion failed' });
      logger.warn('notebook-ingest: job failed', { jobId: job.id, error: r.error });
    }
  } catch (err) {
    updateIngestJob(job.id, { status: 'failed', error: err instanceof Error ? err.message : String(err) });
    logger.error('notebook-ingest: job threw', { jobId: job.id, error: err instanceof Error ? err.message : String(err) });
  } finally {
    running = false;
  }
}

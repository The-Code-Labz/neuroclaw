// Stale-run sweeper (v3.2).
//
// Catches runs whose heartbeat went silent — almost always because the host
// process died mid-loop (crash, OOM, kill -9). The chat path writes
// last_heartbeat_at on every tick; if it's been longer than AGENT_RUN_STALE_MS
// since the last update AND the row is still marked 'running' / 'detached' /
// 'paused', we flip it to 'dropped' so the UI can stop showing a spinner and
// the resume endpoint reports a clean failure to any re-attaching client.
//
// Scheduling lives here (not in sentinel) so the dashboard chat reliability
// concern stays self-contained. Started once from src/dashboard/server.ts.

import { listStaleRuns, markRunDropped, listUndeliveredDiscordRuns } from '../db';
import { deliverRun, MAX_NOTIFY_ATTEMPTS } from './run-delivery';
import { config } from '../config';
import { logger } from '../utils/logger';

const TICK_MS = 60_000;     // poll every minute
let timer: NodeJS.Timeout | null = null;

export function runStaleRunSweep(maxAgeMs?: number): { dropped: number } {
  const threshold = maxAgeMs ?? config.dashboard.runStaleMs;
  const stale = listStaleRuns(threshold);
  let dropped = 0;
  for (const run of stale) {
    try {
      markRunDropped(run.id, `heartbeat stale ${threshold}ms`);
      dropped++;
      logger.warn('run marked dropped due to stale heartbeat', {
        runId:           run.id,
        sessionId:       run.session_id,
        thresholdMs:     threshold,
        lastHeartbeatAt: run.last_heartbeat_at,
      });
    } catch (err) {
      logger.warn('stale-run-sweeper: markRunDropped failed', { runId: run.id, err: String(err) });
    }
  }
  return { dropped };
}

/**
 * Re-attempt delivery for terminal Discord-origin runs that have not yet been
 * delivered — the crash-safe backstop for the immediate run:terminal hook.
 * Also catches 'dropped' runs (markRunDropped does not emit run:terminal).
 */
export async function runDeliveryRetrySweep(): Promise<{ retried: number }> {
  const pending = listUndeliveredDiscordRuns(MAX_NOTIFY_ATTEMPTS);
  let retried = 0;
  for (const run of pending) {
    try { await deliverRun(run.id); retried++; }
    catch (err) {
      logger.warn('delivery-retry: deliverRun failed', { runId: run.id, err: String(err) });
    }
  }
  return { retried };
}

export function startStaleRunSweeper(): void {
  if (timer) return;
  timer = setInterval(() => {
    try {
      runStaleRunSweep();
    } catch (err) {
      logger.warn('stale-run-sweeper: tick failed', { err: String(err) });
    }
    runDeliveryRetrySweep().catch(err =>
      logger.warn('delivery-retry: sweep failed', { err: String(err) }));
  }, TICK_MS);
  if (typeof timer.unref === 'function') timer.unref();
  logger.info('stale-run-sweeper: started', { tickMs: TICK_MS, staleMs: config.dashboard.runStaleMs });
}

export function stopStaleRunSweeper(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

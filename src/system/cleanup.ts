import { getDb, logAudit, olderThanClause } from '../db';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';
import { cleanupOldTasks } from './background-tasks';
import { isSessionCleanupRunning } from './session-cleanup';
import { sweepOrphans, sweepUploads, pruneUploadManifest } from './workspace';
import { sweepNestedRepos } from './nested-repo-sweep';
import { config } from '../config';
import { sweepMissingAgentCapabilities } from '../agent/capability-extractor';

export function expireTemporaryAgents(): number {
  const db  = getDb();
  const now = new Date().toISOString();

  const expired = db.prepare(`
    SELECT id, name, expires_at FROM agents
    WHERE temporary = 1 AND status = 'active'
      AND expires_at IS NOT NULL AND expires_at <= ?
  `).all(now) as Array<{ id: string; name: string; expires_at: string }>;

  if (expired.length === 0) return 0;

  const stmt = db.prepare(
    "UPDATE agents SET status = 'inactive', updated_at = datetime('now') WHERE id = ?",
  );
  for (const agent of expired) {
    stmt.run(agent.id);
    logAudit('agent_expired', 'agent', agent.id, { name: agent.name, expires_at: agent.expires_at });
    logHive('agent_expired', `cleanup: Temporary agent "${agent.name}" expired and was deactivated`, agent.id, { expires_at: agent.expires_at });
    logger.info('cleanup: temp agent expired', { name: agent.name, id: agent.id });
  }

  return expired.length;
}

function purgeOldDebugLogs(): void {
  try {
    const db = getDb();
    // debug_logs stores ISO-8601 timestamps, so compare via olderThanClause()
    // rather than against datetime('now', ...) as a string — the latter silently
    // spares every row sharing the cutoff's calendar day. See db.ts.
    db.prepare(`DELETE FROM debug_logs WHERE ${olderThanClause()}`).run('-24 hours');
  } catch { /* non-fatal */ }
}

// Reap orphaned/aged agent workspaces and age out generated uploads/ media.
// Fire-and-forget — these are async and best-effort; never block the tick.
function sweepWorkspaces(): void {
  if (!config.workspace.enabled) return;
  void sweepOrphans().catch(err => logger.warn('cleanup: workspace sweepOrphans failed', { error: (err as Error).message }));
  void sweepUploads().catch(err => logger.warn('cleanup: uploads sweep failed', { error: (err as Error).message }));
  // Rows whose bytes sweepOrphans evicted, now past the manifest horizon. Sync +
  // self-catching, so it cannot throw into the tick.
  pruneUploadManifest();
}

// Kill switch for the nested-repo sweep. Same shape as GIT_BACKUP_ENABLED in
// git-backup.ts: enabled unless explicitly set to the string 'false'.
//
// This is the only unattended *destructive filesystem mutation* on the tick —
// it renames directories out of the deploy tree every 5 minutes. If it ever
// misfires there has to be a way to stop it that does not involve editing
// source on a live box.
function nestedSweepEnabled(): boolean {
  return process.env.NESTED_REPO_SWEEP_ENABLED !== 'false';
}

// Relocate foreign repos cloned into the deploy tree. Fire-and-forget; a sweep
// failure must never block the tick.
function sweepNested(): void {
  if (!nestedSweepEnabled()) return;
  void sweepNestedRepos()
    .then(n => { if (n > 0) logger.warn(`nested-repo-sweep: relocated ${n} foreign repo(s) out of the deploy tree`); })
    .catch(err => logger.warn('cleanup: nested-repo sweep failed', { error: (err as Error).message }));
}

let cleanupTimer: NodeJS.Timeout | null = null;

export function startCleanupScheduler(): void {
  // Singleton guard — prevent duplicate timers if called multiple times
  if (cleanupTimer) {
    logger.warn('cleanup: scheduler already running — skipping duplicate start');
    return;
  }

  // Say out loud which way the destructive sweep is set — an operator reading
  // boot logs after an incident must not have to guess.
  if (nestedSweepEnabled()) {
    logger.info('nested-repo-sweep: enabled (set NESTED_REPO_SWEEP_ENABLED=false to disable)');
  } else {
    logger.info('nested-repo-sweep: disabled via NESTED_REPO_SWEEP_ENABLED=false');
  }

  const n = expireTemporaryAgents();
  if (n > 0) logger.info(`cleanup: expired ${n} temp agent(s) on startup`);
  purgeOldDebugLogs();
  sweepWorkspaces();
  sweepNested();
  void sweepMissingAgentCapabilities()
    .then(count => { if (count > 0) logger.info(`capability-sweep: backfilled ${count} agent(s) on startup`); })
    .catch(err => logger.warn('capability-sweep: startup sweep failed', { error: (err as Error).message }));

  // Every 5 minutes
  cleanupTimer = setInterval(() => {
    // Don't pile a second table sweep onto the connection while the hourly
    // stale-session sweep (which can run for minutes) is mid-flight — this
    // tick simply defers to the next 5-minute slot.
    if (isSessionCleanupRunning()) {
      logger.debug('cleanup: session-cleanup sweep in progress — deferring this tick');
      return;
    }
    const count = expireTemporaryAgents();
    if (count > 0) logger.info(`cleanup: expired ${count} temp agent(s)`);
    purgeOldDebugLogs();
    cleanupOldTasks(); // evict completed background tasks older than 1h from the in-memory Map
    sweepWorkspaces(); // reap orphaned/aged workspaces + age out generated uploads media
    sweepNested(); // relocate foreign repos cloned into the deploy tree
    // Self-healing net for the on-create/on-edit capability hooks in routes.ts,
    // which have silently gone missing from this shared checkout multiple
    // times independent of git history — catches any agent that slipped
    // through within 5 minutes instead of days.
    void sweepMissingAgentCapabilities()
      .then(count2 => { if (count2 > 0) logger.info(`capability-sweep: backfilled ${count2} agent(s)`); })
      .catch(err => logger.warn('capability-sweep: periodic sweep failed', { error: (err as Error).message }));
  }, 5 * 60 * 1000);

  logger.info('cleanup: temp-agent scheduler started (every 5 min)');
}

export function stopCleanupScheduler(): void {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
    logger.info('cleanup: scheduler stopped');
  }
}

/**
 * Session Cleanup Background Agent
 *
 * Periodically cleans up stale sessions to prevent database bloat:
 * - Finished agent-to-agent communication sessions (Comms:)
 * - Inactive dashboard chat sessions
 * - Completed spawn sessions
 * - Old terminal sessions
 *
 * EXCLUDES:
 * - Discord sessions (external_id starting with 'discord::')
 * - Room sessions (external_id = 'room::neuroroom')
 * - Active sessions with recent activity
 * - Sessions tied to active tasks
 */

import { getDb, logAudit } from '../db';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

export interface StaleSessionResult {
  id: string;
  title: string | null;
  external_id: string | null;
  message_count: number;
  updated_at: string;
  days_idle: number;
}

export interface CleanupConfig {
  /** Days of inactivity before a Comms session is considered stale (default: 1) */
  commsIdleDays: number;
  /** Days of inactivity before a Dashboard Chat is considered stale (default: 3) */
  dashboardIdleDays: number;
  /** Days of inactivity before a Spawn session is considered stale (default: 1) */
  spawnIdleDays: number;
  /** Days of inactivity before a Terminal session is considered stale (default: 1) */
  terminalIdleDays: number;
  /** Days of inactivity before a CLI session is considered stale (default: 7) */
  cliIdleDays: number;
  /** Days of inactivity for any other session type (default: 7) */
  defaultIdleDays: number;
  /** Maximum sessions to delete per cleanup run (safety limit) */
  maxDeletePerRun: number;
  /** If true, only report what would be deleted (dry run) */
  dryRun: boolean;
}

const DEFAULT_CONFIG: CleanupConfig = {
  commsIdleDays: 1,         // Comms are usually one-shot
  dashboardIdleDays: 3,     // Dashboard chats may be revisited
  spawnIdleDays: 1,         // Spawned agent sessions are ephemeral
  terminalIdleDays: 1,      // Terminal sessions are ephemeral
  cliIdleDays: 7,           // CLI sessions may be long-running
  defaultIdleDays: 7,       // Default for unknown types
  maxDeletePerRun: 100,     // Safety limit
  dryRun: false,
};

/**
 * Identifies stale sessions based on type and idle time.
 * NEVER returns Discord or Room sessions.
 */
export function findStaleSessions(config: Partial<CleanupConfig> = {}): StaleSessionResult[] {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const db = getDb();

  // Build a query that:
  // 1. Excludes Discord sessions (external_id LIKE 'discord::%')
  // 2. Excludes Room sessions (external_id = 'room::neuroroom')
  // 3. Categorizes by title pattern and applies appropriate idle threshold
  // 4. Only returns sessions that have no active runs
  const staleSessions = db.prepare(`
    WITH session_categories AS (
      SELECT
        s.id,
        s.title,
        s.external_id,
        s.message_count,
        s.updated_at,
        CAST((julianday('now') - julianday(s.updated_at)) AS INTEGER) AS days_idle,
        CASE
          WHEN s.title LIKE 'Comms:%' THEN 'comms'
          WHEN s.title = 'Dashboard Chat' THEN 'dashboard'
          WHEN s.title LIKE 'Spawn:%' THEN 'spawn'
          WHEN s.title = 'Terminal' THEN 'terminal'
          WHEN s.title LIKE 'CLI Session%' THEN 'cli'
          WHEN s.title LIKE 'Step %:%' THEN 'multi_agent_step'
          WHEN s.title LIKE '[sentinel]%' THEN 'sentinel'
          WHEN s.title LIKE 'cron-%' THEN 'cron'
          WHEN s.title LIKE 'Voice%' THEN 'voice'
          ELSE 'other'
        END AS category
      FROM sessions s
      WHERE
        -- Exclude Discord sessions (must preserve cross-restart)
        (s.external_id IS NULL OR s.external_id NOT LIKE 'discord::%')
        -- Exclude Room sessions
        AND (s.external_id IS NULL OR s.external_id != 'room::neuroroom')
        -- Exclude sessions with active runs
        AND NOT EXISTS (
          SELECT 1 FROM runs r
          WHERE r.session_id = s.id AND r.status = 'running'
        )
        -- Exclude sessions tied to active tasks
        AND NOT EXISTS (
          SELECT 1 FROM tasks t
          WHERE t.session_id = s.id AND t.status IN ('todo', 'doing', 'review')
        )
    )
    SELECT * FROM session_categories
    WHERE
      (category = 'comms' AND days_idle >= ?)
      OR (category = 'dashboard' AND days_idle >= ?)
      OR (category = 'spawn' AND days_idle >= ?)
      OR (category = 'terminal' AND days_idle >= ?)
      OR (category = 'cli' AND days_idle >= ?)
      OR (category = 'multi_agent_step' AND days_idle >= ?)
      OR (category = 'sentinel' AND days_idle >= ?)
      OR (category = 'cron' AND days_idle >= ?)
      OR (category = 'voice' AND days_idle >= ?)
      OR (category = 'other' AND days_idle >= ?)
    ORDER BY days_idle DESC, updated_at ASC
    LIMIT ?
  `).all(
    cfg.commsIdleDays,           // comms
    cfg.dashboardIdleDays,       // dashboard
    cfg.spawnIdleDays,           // spawn
    cfg.terminalIdleDays,        // terminal
    cfg.cliIdleDays,             // cli
    cfg.spawnIdleDays,           // multi_agent_step (same as spawn)
    cfg.commsIdleDays,           // sentinel (same as comms)
    cfg.commsIdleDays,           // cron (same as comms)
    cfg.terminalIdleDays,        // voice (same as terminal)
    cfg.defaultIdleDays,         // other
    cfg.maxDeletePerRun,
  ) as StaleSessionResult[];

  return staleSessions;
}

/**
 * Delete a single session and all its related data.
 * Returns the number of messages deleted.
 */
export function deleteSessionWithRelated(sessionId: string): { messagesDeleted: number; memoriesDeleted: number } {
  const db = getDb();

  const doDelete = db.transaction(() => {
    // Count messages before deletion
    const msgCount = (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number }).n;

    // Delete transient data tied to the session (messages, approvals, notes)
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM comms_notes WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM agent_user_messages WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM approvals WHERE session_id = ?').run(sessionId);

    // PRESERVE analytics and spend - just detach from session (don't delete!)
    // These are critical for historical reporting and should outlive sessions.
    db.prepare('UPDATE analytics_events SET session_id = NULL WHERE session_id = ?').run(sessionId);
    db.prepare('UPDATE model_spend SET session_id = NULL WHERE session_id = ?').run(sessionId);

    // PRESERVE memories - just detach from session (don't delete!)
    db.prepare('UPDATE memories SET session_id = NULL WHERE session_id = ?').run(sessionId);
    db.prepare('UPDATE memory_index SET session_id = NULL WHERE session_id = ?').run(sessionId);

    // Nullify references in tables where we want to preserve the row
    db.prepare('UPDATE runs SET session_id = NULL WHERE session_id = ?').run(sessionId);
    db.prepare('UPDATE tasks SET session_id = NULL WHERE session_id = ?').run(sessionId);
    db.prepare('UPDATE hive_mind SET session_id = NULL WHERE session_id = ?').run(sessionId);
    db.prepare('UPDATE agent_messages SET session_id = NULL WHERE session_id = ?').run(sessionId);

    // Finally delete the session itself
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);

    return { messagesDeleted: msgCount, memoriesDeleted: 0 };
  });

  return doDelete();
}

/**
 * Clean up stale sessions according to configuration.
 * Returns summary of what was cleaned.
 */
export function cleanupStaleSessions(config: Partial<CleanupConfig> = {}): {
  deleted: number;
  messagesDeleted: number;
  memoriesDeleted: number;
  sessionIds: string[];
  dryRun: boolean;
} {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const staleSessions = findStaleSessions(cfg);

  if (staleSessions.length === 0) {
    return { deleted: 0, messagesDeleted: 0, memoriesDeleted: 0, sessionIds: [], dryRun: cfg.dryRun };
  }

  if (cfg.dryRun) {
    logger.info('cleanup: session dry run', {
      wouldDelete: staleSessions.length,
      sessions: staleSessions.map(s => ({ id: s.id, title: s.title, daysIdle: s.days_idle })),
    });
    return {
      deleted: 0,
      messagesDeleted: 0,
      memoriesDeleted: 0,
      sessionIds: staleSessions.map(s => s.id),
      dryRun: true,
    };
  }

  let totalMessages = 0;
  let totalMemories = 0;
  const deletedIds: string[] = [];

  for (const session of staleSessions) {
    try {
      const { messagesDeleted, memoriesDeleted } = deleteSessionWithRelated(session.id);
      totalMessages += messagesDeleted;
      totalMemories += memoriesDeleted;
      deletedIds.push(session.id);

      logAudit('session_cleaned_up', 'session', session.id, {
        title: session.title,
        days_idle: session.days_idle,
        messages_deleted: messagesDeleted,
        memories_deleted: memoriesDeleted,
      });
    } catch (err) {
      logger.error('cleanup: failed to delete session', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (deletedIds.length > 0) {
    logHive('sessions_cleaned_up', `session-cleanup: Cleaned up ${deletedIds.length} stale session(s)`, undefined, {
      count: deletedIds.length,
      messages_deleted: totalMessages,
      memories_deleted: totalMemories,
    });
  }

  return {
    deleted: deletedIds.length,
    messagesDeleted: totalMessages,
    memoriesDeleted: totalMemories,
    sessionIds: deletedIds,
    dryRun: false,
  };
}

/**
 * Get statistics about session health without deleting anything.
 */
export function getSessionStats(): {
  total: number;
  byCategory: Record<string, number>;
  staleCount: number;
  protectedCount: number;
} {
  const db = getDb();

  const total = (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;

  const byCategory = db.prepare(`
    SELECT
      CASE
        WHEN external_id LIKE 'discord::%' THEN 'discord'
        WHEN external_id = 'room::neuroroom' THEN 'room'
        WHEN title LIKE 'Comms:%' THEN 'comms'
        WHEN title = 'Dashboard Chat' THEN 'dashboard'
        WHEN title LIKE 'Spawn:%' THEN 'spawn'
        WHEN title = 'Terminal' THEN 'terminal'
        WHEN title LIKE 'CLI Session%' THEN 'cli'
        WHEN title LIKE 'Step %:%' THEN 'multi_agent_step'
        WHEN title LIKE '[sentinel]%' THEN 'sentinel'
        WHEN title LIKE 'cron-%' THEN 'cron'
        WHEN title LIKE 'Voice%' THEN 'voice'
        ELSE 'other'
      END AS category,
      COUNT(*) AS count
    FROM sessions
    GROUP BY category
  `).all() as Array<{ category: string; count: number }>;

  const categoryMap: Record<string, number> = {};
  for (const row of byCategory) {
    categoryMap[row.category] = row.count;
  }

  const staleCount = findStaleSessions({ dryRun: true }).length;
  const protectedCount = (categoryMap.discord ?? 0) + (categoryMap.room ?? 0);

  return {
    total,
    byCategory: categoryMap,
    staleCount,
    protectedCount,
  };
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

let cleanupTimer: NodeJS.Timeout | null = null;
let lastRunAt: string | null = null;
let lifetimeSessionsCleaned = 0;
let lifetimeMessagesCleaned = 0;

export interface SessionCleanupStatus {
  enabled: boolean;
  lastRun: string | null;
  intervalSec: number;
  lifetimeSessionsCleaned: number;
  lifetimeMessagesCleaned: number;
  currentStaleCount: number;
}

/**
 * Get the current status of the session cleanup scheduler.
 */
export function getSessionCleanupStatus(): SessionCleanupStatus {
  // Load lifetime stats from DB if not already loaded
  if (lifetimeSessionsCleaned === 0) {
    try {
      const db = getDb();
      const row = db.prepare(
        "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'session_cleaned_up'"
      ).get() as { n: number };
      lifetimeSessionsCleaned = row.n;
    } catch { /* ignore */ }
  }

  return {
    enabled: cleanupTimer !== null,
    lastRun: lastRunAt,
    intervalSec: 3600, // 1 hour
    lifetimeSessionsCleaned,
    lifetimeMessagesCleaned,
    currentStaleCount: findStaleSessions({ dryRun: true, maxDeletePerRun: 500 }).length,
  };
}

/**
 * Start the session cleanup scheduler.
 * Runs cleanup on startup and then every hour.
 */
export function startSessionCleanupScheduler(config: Partial<CleanupConfig> = {}): void {
  if (cleanupTimer) {
    logger.warn('cleanup: scheduler already running — skipping duplicate start');
    return;
  }

  // Helper to run cleanup and update stats
  const runCleanup = (): void => {
    const result = cleanupStaleSessions(config);
    lastRunAt = new Date().toISOString();
    lifetimeSessionsCleaned += result.deleted;
    lifetimeMessagesCleaned += result.messagesDeleted;

    // Persist last run time to config for dashboard visibility
    try {
      const db = getDb();
      db.prepare(`
        INSERT INTO config_items (key, value, description, updated_at)
        VALUES ('session_cleanup_last_run', ?, 'Last session cleanup run timestamp', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(lastRunAt);
    } catch { /* ignore */ }

    if (result.deleted > 0) {
      logger.info(`cleanup: pruned ${result.deleted} stale session(s)`, {
        messagesDeleted: result.messagesDeleted,
        memoriesDeleted: result.memoriesDeleted,
      });
    }
  };

  // Run on startup
  runCleanup();

  // Run every hour
  cleanupTimer = setInterval(runCleanup, 60 * 60 * 1000);

  logger.info('cleanup: session scheduler started (every 1 hour)', {
    config: { ...DEFAULT_CONFIG, ...config },
  });
}

/**
 * Stop the session cleanup scheduler.
 */
export function stopSessionCleanupScheduler(): void {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
    logger.info('cleanup: session scheduler stopped');
  }
}

// ── Analytics retention cleanup ─────────────────────────────────────────────
// Separate from session cleanup - prunes old analytics/spend data after N days.
// This allows historical data to be preserved while preventing unbounded growth.

const ANALYTICS_RETENTION_DAYS = 90; // Keep analytics data for 90 days
const SPEND_RETENTION_DAYS = 180;    // Keep spend data for 180 days (billing records)

let analyticsCleanupTimer: NodeJS.Timeout | null = null;

/**
 * Prune old analytics and spend data based on retention policy.
 * Unlike session cleanup, this is purely time-based - data older than
 * the retention period is removed regardless of session state.
 */
export function pruneOldAnalyticsData(): { analyticsDeleted: number; spendDeleted: number } {
  const db = getDb();
  
  try {
    // Delete analytics_events older than retention period
    const analyticsResult = db.prepare(`
      DELETE FROM analytics_events 
      WHERE created_at < datetime('now', '-${ANALYTICS_RETENTION_DAYS} days')
    `).run();
    
    // Delete model_spend older than retention period
    const spendResult = db.prepare(`
      DELETE FROM model_spend 
      WHERE created_at < datetime('now', '-${SPEND_RETENTION_DAYS} days')
    `).run();
    
    const result = {
      analyticsDeleted: analyticsResult.changes,
      spendDeleted: spendResult.changes,
    };
    
    if (result.analyticsDeleted > 0 || result.spendDeleted > 0) {
      logger.info('cleanup: pruned old analytics/spend data', result);
      logAudit('analytics_pruned', 'system', undefined, result);
    }
    
    return result;
  } catch (err) {
    logger.warn('cleanup: failed to prune analytics data', { error: err instanceof Error ? err.message : String(err) });
    return { analyticsDeleted: 0, spendDeleted: 0 };
  }
}

/**
 * Start analytics retention cleanup (runs daily).
 */
export function startAnalyticsRetentionCleanup(): void {
  if (analyticsCleanupTimer) return;
  
  // Run once on startup (after a delay to not slow down boot)
  setTimeout(() => pruneOldAnalyticsData(), 60_000);
  
  // Run daily
  analyticsCleanupTimer = setInterval(pruneOldAnalyticsData, 24 * 60 * 60 * 1000);
  
  logger.info('cleanup: analytics retention started', {
    analyticsRetentionDays: ANALYTICS_RETENTION_DAYS,
    spendRetentionDays: SPEND_RETENTION_DAYS,
  });
}

export function stopAnalyticsRetentionCleanup(): void {
  if (analyticsCleanupTimer) {
    clearInterval(analyticsCleanupTimer);
    analyticsCleanupTimer = null;
  }
}

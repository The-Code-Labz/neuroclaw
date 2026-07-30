/** Periodic push of local `main` to the backup remote.
 *
 *  Sibling of db-backup.ts: that one protects the database, this one protects
 *  the source. Both exist for the same reason — the only copy of recent work
 *  was on this box. On 2026-07-30 the deploy tree was overwritten by an
 *  unrelated repository and a day's commits survived only in the reflog, with
 *  the remote 16 commits behind.
 *
 *  The push itself lives in self-update.ts so it reuses the broker token
 *  resolution, the auth header, and the output scrubbing already proven there. */

import { logger } from '../utils/logger';
import { pushBackup } from './self-update';

const DEFAULT_INTERVAL_HOURS = 6;

let backupTimer: NodeJS.Timeout | null = null;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Run one backup push, logging the outcome. Never throws — a failed backup
 *  must not take down the caller's tick. */
export async function runGitBackup(): Promise<void> {
  try {
    const res = await pushBackup();
    if (!res.ok) {
      // Warn, not error: an unreachable remote or missing PAT is an operational
      // condition to fix, not a fault in the running service.
      logger.warn('git-backup: push failed — local commits remain the only copy', {
        sha: res.sha.slice(0, 8),
        reason: res.error,
      });
      return;
    }
    if (res.pushed === 0) {
      logger.debug('git-backup: already up to date', { sha: res.sha.slice(0, 8) });
      return;
    }
    logger.info('git-backup: pushed local commits to backup remote', {
      commits: res.pushed,
      sha: res.sha.slice(0, 8),
    });
  } catch (e: any) {
    logger.warn('git-backup: push threw', { error: String(e?.message ?? e).slice(0, 200) });
  }
}

export function startGitBackupScheduler(): void {
  if (backupTimer) {
    logger.warn('git-backup: scheduler already running — skipping duplicate start');
    return;
  }

  if (process.env.GIT_BACKUP_ENABLED === 'false') {
    logger.info('git-backup: disabled via GIT_BACKUP_ENABLED=false');
    return;
  }

  const intervalHours = envInt('GIT_BACKUP_INTERVAL_HOURS', DEFAULT_INTERVAL_HOURS);

  // Deliberately no push on startup: boot is when the tree is most likely to be
  // mid-recovery or mid-deploy, and that is the worst moment to publish HEAD.
  backupTimer = setInterval(() => {
    void runGitBackup();
  }, intervalHours * 60 * 60 * 1000);

  logger.info('git-backup: scheduler started', { intervalHours });
}

export function stopGitBackupScheduler(): void {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
}

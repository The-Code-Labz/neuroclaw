/**
 * Archive-before-delete for memory rows.
 *
 * WHY THIS EXISTS
 * ---------------
 * `dream-cycle` dedupe deletes up to 500 rows a night via
 * `store.deleteMemory()`, which issues a hard `DELETE FROM memory_index`. Until
 * this module there was NOTHING mirroring a row before it went. A memory
 * deleted in error was gone with no signal and no recovery path.
 *
 * The asymmetry is the whole argument: a surviving duplicate costs tokens; a
 * wrongly-deleted memory is unrecoverable and silent. Those are not comparable
 * failure modes, so the cheap side should absorb the uncertainty.
 *
 * FAIL CLOSED — the load-bearing property
 * ---------------------------------------
 * `archiveForDelete()` returns false when it could not durably record the row,
 * and callers MUST skip the delete in that case. An archive that silently
 * degrades to "delete anyway" is worse than no archive at all: it manufactures
 * the belief that rows are recoverable while quietly not recording them, which
 * is precisely the class of defect this module was written to end.
 *
 * NO KILL SWITCH — deliberate
 * ---------------------------
 * There is intentionally no `ARCHIVE_ENABLED=false`. A flag that lets deletes
 * proceed unarchived is a footgun whose only effect is to remove the safety
 * property on the night someone most wants it. The kill switches that matter
 * already exist one level up (`DREAM_DEDUP_ENABLED`, `DREAM_PRUNE_ENABLED`): if
 * you do not want archived deletes, turn off the delete.
 *
 * Cost is not a reason to add one either — at the 500/night cap this is roughly
 * 250 KB/night, ~90 MB/year. There is deliberately no retention sweep: the
 * files ARE the recovery path, and a prune-the-prune-log step would be a
 * self-defeating irony.
 *
 * FORMAT
 * ------
 * Append-only JSONL, one file per UTC day, under `backups/memory-deletions/`.
 * Append-only + line-delimited means a crash mid-write can corrupt at most the
 * final line, and every prior record stays readable by `grep`/`jq` with no
 * index to rebuild. The whole row object is serialised verbatim rather than a
 * chosen subset, so a column added later is captured without this module
 * needing to know about it.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { logger } from '../utils/logger';

export const ARCHIVE_DIR = path.join(process.cwd(), 'backups', 'memory-deletions');

/**
 * Reason a row is being deleted — recorded so the log is auditable by cause.
 *
 * 'backfill' is a one-time migration collapsing rows the nightly steps
 * structurally CANNOT reach. Measured on the compactor's session summaries:
 * every title was unique by construction so dedupe never matched a single one,
 * and importance 0.6 / salience 0.54 fails prune's <0.4 AND <0.2 predicate — 0
 * of 268 rows eligible. Distinct from 'dedupe' on purpose: a nightly merge
 * recurs, a backfill does not, and conflating them makes "is this leak still
 * leaking?" unanswerable from the archive alone.
 */
export type DeleteReason = 'dedupe' | 'prune' | 'backfill';

export interface ArchiveRecord {
  deleted_at: string;
  reason:     DeleteReason;
  /** Free-form context, e.g. the id of the row that survived a merge. */
  detail?:    string;
  row:        unknown;
}

/** Overridable for tests. Not exported through the barrel — internal seam. */
let archiveDir = ARCHIVE_DIR;
export function _setArchiveDirForTest(dir: string): void { archiveDir = dir; }
export function _resetArchiveDirForTest(): void { archiveDir = ARCHIVE_DIR; }

export function archiveFileFor(date: Date = new Date()): string {
  // UTC day, not local: the file name must not shift under the host's timezone,
  // or a DST boundary silently splits or merges a day's records.
  return path.join(archiveDir, `${date.toISOString().slice(0, 10)}.jsonl`);
}

/**
 * Durably record `row` before it is deleted.
 *
 * @returns true when the row is safely recorded and the caller MAY delete it.
 *          false when it is not — the caller MUST NOT delete.
 */
export async function archiveForDelete(
  row:    unknown,
  reason: DeleteReason,
  detail?: string,
): Promise<boolean> {
  // A row we cannot serialise is one we cannot restore, so it must not be
  // deleted. Serialise FIRST: doing it before touching the filesystem means a
  // circular structure or a BigInt fails here rather than leaving a truncated
  // line behind in the log.
  let line: string;
  try {
    const rec: ArchiveRecord = { deleted_at: new Date().toISOString(), reason, detail, row };
    line = JSON.stringify(rec) + '\n';
  } catch (err) {
    logger.warn('mem-archive: row not serialisable — REFUSING delete', {
      reason, error: (err as Error).message,
    });
    return false;
  }

  try {
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.appendFile(archiveFileFor(), line, 'utf8');
    return true;
  } catch (err) {
    logger.warn('mem-archive: append failed — REFUSING delete', {
      reason, dir: archiveDir, error: (err as Error).message,
    });
    return false;
  }
}

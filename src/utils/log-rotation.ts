/**
 * log-rotation.ts — size-triggered rotation for the append-only log files.
 *
 * WHY SIZE AND NOT TIME: the app log reached 351 MB, and 54.5% of it (1,186,089
 * lines) is a single four-day Discord gateway incident — 735,233 lines on
 * 2026-08-31 alone, ~8.5 lines/sec sustained. Steady state is ~9k lines/day.
 * A daily-rotate-keep-7 policy would have retained every storm day intact, so
 * time-based rotation does not protect against the failure mode that actually
 * filled the disk. Only a byte ceiling does.
 *
 * WHY RENAME IS SAFE: both writers (utils/logger.ts, broker/audit.ts) use
 * fs.appendFileSync, which resolves the path and opens/closes a descriptor on
 * every call. No long-lived fd exists, so renaming the file out from under them
 * loses nothing — the next append recreates the path. Verified empirically:
 * appends either side of a rename split cleanly across the two files with zero
 * lines lost. This is why we do NOT need copy-truncate (which would copy
 * hundreds of MB and has a lost-write window).
 *
 * WHY ARCHIVES ARE TIMESTAMPED, NOT NUMBERED: the classic `.1 -> .2` shuffle
 * needs a lock, because two processes that both observe an over-threshold file
 * will both rotate, and the second one renames the fresh (small) file over the
 * first one's full archive — silent data loss. A timestamped name cannot
 * clobber, which makes the race benign (worst case: one small extra archive)
 * and removes the lock entirely.
 *
 * WHY ARMING IS EXPLICIT: rotation only happens for paths passed to
 * armLogRotation(), which the dashboard boot calls. Any process importing the
 * logger would otherwise rotate — and a short-lived CLI would then kick off a
 * multi-hundred-MB gzip and exit mid-stream. This mirrors the fix for the
 * restart reconcile that used to live in getDb(): a maintenance action that
 * only the owning long-lived process should perform.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { pipeline } from 'stream/promises';

export interface RotationPolicy {
  /** Rotate once the active file reaches this many bytes. */
  maxBytes: number;
  /** How many rotated archives to retain; older ones are deleted. */
  keep: number;
}

/**
 * Default policies. Sized against measured reality, not round numbers:
 * steady state on the app log is ~9k lines/day (~1.5 MB), so 64 MB is roughly
 * six weeks of normal operation — while still capping a 735k-line/day storm at
 * one archive's worth instead of letting it reach 351 MB.
 */
export const APP_LOG_POLICY: RotationPolicy = { maxBytes: 64 * 1024 * 1024, keep: 5 };

/**
 * The broker audit trail is governance data, so it gets a much longer tail than
 * the app log. It is rotated (not truncated) and queryAudit() reads across
 * archives, so rotation does not shrink the queryable window.
 */
export const AUDIT_LOG_POLICY: RotationPolicy = { maxBytes: 64 * 1024 * 1024, keep: 24 };

interface ArmedFile {
  policy: RotationPolicy;
  /** Running size of the active file, so the hot path costs no syscall. */
  bytes: number;
  /** Guards against re-entrant rotation from a nested log call. */
  rotating: boolean;
}

const armed = new Map<string, ArmedFile>();

/**
 * `<base>.<17-char compact ms timestamp>` — e.g. neuroclaw.log.20261006T163012123Z
 *
 * The trailing `$` is load-bearing: it is what excludes a compression still in
 * flight (`…Z.gz.tmp`), so an archive being written is never offered to a
 * reader or selected by the pruner. Verified by test, not by a second check.
 */
const ARCHIVE_SUFFIX = /\.\d{8}T\d{9}Z(\.gz)?$/;

function compactStamp(d = new Date()): string {
  // 2026-10-06T16:30:12.123Z -> 20261006T163012123Z
  return d.toISOString().replace(/[-:.]/g, '').replace(/^(\d{8}T\d{9})Z$/, '$1Z');
}

function currentSize(filePath: string): number {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0; // missing file == size 0
  }
}

/**
 * Register a file for size-triggered rotation. Called once per file from the
 * dashboard boot. Seeds the byte counter with one statSync so the per-write
 * path needs no syscall at all.
 */
export function armLogRotation(filePath: string, policy: RotationPolicy): void {
  const resolved = path.resolve(filePath);
  armed.set(resolved, { policy, bytes: currentSize(resolved), rotating: false });
}

/** True when this path will rotate. Exported for diagnostics and tests. */
export function isArmed(filePath: string): boolean {
  return armed.has(path.resolve(filePath));
}

/**
 * Account for bytes just appended, and rotate if the ceiling is crossed.
 *
 * No-ops for unarmed paths, which is what keeps foreign processes out. Returns
 * true only when a rotation actually occurred.
 */
export function noteBytesWritten(filePath: string, byteCount: number): boolean {
  const resolved = path.resolve(filePath);
  const entry = armed.get(resolved);
  if (!entry) return false;

  entry.bytes += byteCount;
  if (entry.bytes < entry.policy.maxBytes) return false;
  if (entry.rotating) return false;

  entry.rotating = true;
  try {
    // Re-stat before acting: the in-process counter can be wrong if another
    // process rotated underneath us, and we must not rotate a fresh small file.
    const real = currentSize(resolved);
    entry.bytes = real;
    if (real < entry.policy.maxBytes) return false;

    const ok = rotateNow(resolved, entry.policy);
    if (ok) entry.bytes = currentSize(resolved);
    return ok;
  } finally {
    entry.rotating = false;
  }
}

/**
 * Rotate `filePath` immediately: rename the active file to a timestamped
 * archive, then compress it off the hot path. Returns false if there was
 * nothing to rotate.
 */
export function rotateNow(filePath: string, policy: RotationPolicy): boolean {
  const resolved = path.resolve(filePath);
  if (currentSize(resolved) === 0) return false;

  let archive = `${resolved}.${compactStamp()}`;
  // Same-millisecond collision is near-impossible but must never clobber.
  for (let i = 1; fs.existsSync(archive) || fs.existsSync(`${archive}.gz`); i++) {
    archive = `${resolved}.${compactStamp(new Date(Date.now() + i))}`;
    if (i > 50) return false;
  }

  try {
    fs.renameSync(resolved, archive);
  } catch {
    return false; // another process got there first, or the file vanished
  }

  // Compression is best-effort and asynchronous: a synchronous gzip of a
  // 350 MB file would block the event loop for seconds on the logging path.
  void compressArchive(archive).finally(() => {
    try { pruneArchives(resolved, policy.keep); } catch { /* non-fatal */ }
  });

  return true;
}

/**
 * gzip an archive via temp-then-rename, so an interrupted compression never
 * leaves a truncated file wearing a `.gz` name. The raw `.log` archive is only
 * unlinked once the `.gz` is complete, so at every instant exactly one intact
 * copy exists.
 */
async function compressArchive(archive: string): Promise<void> {
  const tmp  = `${archive}.gz.tmp`;
  const final = `${archive}.gz`;
  try {
    await pipeline(
      fs.createReadStream(archive),
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(tmp),
    );
    fs.renameSync(tmp, final);
    fs.unlinkSync(archive);
  } catch {
    // Leave the uncompressed archive in place — it is still a complete record.
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* non-fatal */ }
  }
}

/**
 * Absolute paths of this log's rotated archives, NEWEST FIRST. Compressed and
 * uncompressed archives are listed together, since a rotation transiently has
 * both forms.
 *
 * The active file can never appear here: the pattern requires a timestamp
 * suffix the live path does not carry. This is the single definition of what
 * counts as an archive — readers (broker/audit.ts) and the pruner both use it,
 * so a naming change cannot make one disagree with the other.
 */
export function listArchives(filePath: string): string[] {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);

  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }

  return names
    .filter(n => n.startsWith(`${base}.`) && ARCHIVE_SUFFIX.test(n))
    .sort()
    .reverse() // compact timestamps sort lexicographically == chronologically
    .map(n => path.join(dir, n));
}

/**
 * Delete archives beyond the newest `keep`.
 */
export function pruneArchives(filePath: string, keep: number): string[] {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const archives = listArchives(resolved).map(p => path.basename(p));

  const doomed = archives.slice(Math.max(0, keep));
  const removed: string[] = [];
  for (const name of doomed) {
    try {
      fs.unlinkSync(path.join(dir, name));
      removed.push(name);
    } catch { /* non-fatal */ }
  }
  return removed;
}

/** Test seam: forget all armed files. */
export function _resetRotationForTests(): void { armed.clear(); }

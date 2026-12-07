/**
 * Database Backup System
 *
 * Automatic scheduled backups of neuroclaw.db with:
 * - Configurable retention (default: keep last 7 daily backups)
 * - Hot backup using SQLite's backup API (no downtime)
 * - Manual trigger via API
 * - Startup backup before any operations
 */

import fs from 'fs';
import path from 'path';
import { getDb, logAudit } from '../db';
import { logger } from '../utils/logger';

const BACKUP_DIR = path.join(process.cwd(), 'backups');
const DB_PATH = path.join(process.cwd(), 'neuroclaw.db');

export interface BackupConfig {
  /** Directory to store backups (default: ./backups) */
  backupDir: string;
  /** Number of backups to retain (default: 7) */
  retentionCount: number;
  /** Interval between backups in hours (default: 24) */
  intervalHours: number;
  /** Run backup on startup (default: true) */
  backupOnStartup: boolean;
  /**
   * Extra roots searched for database pre-images parked OUTSIDE `backupDir`.
   *
   * `backups/` is not where pre-images actually live. During incident work they
   * get dropped in `/tmp` and in agent workspaces, which have no retention
   * policy, no prune, and no owner — and unlike `backups/` (700 root), `/tmp`
   * is 1777 and the workspace root is 755, so only the file mode protects them.
   * An inventory that scans one directory and is read as complete is worse than
   * no inventory, so the search is a path-set.
   *
   * Override with `BACKUP_PREIMAGE_PATHS` (colon-separated, `-` to disable).
   */
  preImagePaths: string[];
}

/** Default out-of-tree roots. `/home/nclaw-workspaces` covers `_shared/` and per-agent workspaces. */
const DEFAULT_PREIMAGE_PATHS = ['/tmp', '/home/nclaw-workspaces'];

function preImagePathsFromEnv(): string[] {
  const raw = process.env.BACKUP_PREIMAGE_PATHS?.trim();
  if (!raw) return DEFAULT_PREIMAGE_PATHS;
  if (raw === '-') return [];
  return raw.split(':').map(p => p.trim()).filter(Boolean);
}

const DEFAULT_CONFIG: BackupConfig = {
  backupDir: BACKUP_DIR,
  retentionCount: 7,
  intervalHours: 24,
  backupOnStartup: true,
  // Getter so a live dotenv reload propagates, matching src/config.ts.
  get preImagePaths() { return preImagePathsFromEnv(); },
};

/**
 * Bounds on the out-of-tree search. These exist to keep this an inventory of
 * database pre-images and NOT a general disk-sweep tool: it runs on the
 * scheduled-backup path, so an unbounded walk of a hostile tree would stall
 * backups.
 */
const PREIMAGE_MIN_BYTES = 50 * 1024 * 1024; // matches `find -size +50M` in the runbook
const PREIMAGE_MAX_DEPTH = 3;               // /home/nclaw-workspaces/<group>/<agent>/<file>
/**
 * Entry ceiling, applied PER ROOT rather than across the whole scan.
 *
 * Measured 2026-12-06: `/tmp` holds ~19,600 entries within depth 3 on this host
 * (claude-0, tsx-0, build-check, node-compile-cache…) while all four real
 * pre-images sit at depth 2. A single shared budget would be consumed almost
 * entirely by `/tmp` and never reach `/home/nclaw-workspaces/_shared`, which is
 * where the third Dec-6 pre-image actually was — i.e. the noisiest root would
 * silently starve the one that mattered, and return a short list that looks
 * complete. That is the exact failure this change exists to remove.
 */
const PREIMAGE_MAX_ENTRIES_PER_ROOT = 50_000;

/** File mode for anything holding live or pre-redaction rows. */
const MODE_SENSITIVE = 0o600;
/** File mode for evidence: not writable by the process that might later rotate it. */
const MODE_FORENSIC = 0o400;

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export interface BackupResult {
  ok: boolean;
  filename?: string;
  filepath?: string;
  sizeBytes?: number;
  durationMs?: number;
  error?: string;
}

export interface BackupInfo {
  filename: string;
  filepath: string;
  sizeBytes: number;
  createdAt: Date;
}

/**
 * Ensure backup directory exists
 */
function ensureBackupDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    logger.info('db-backup: created backup dir', { dir });
  }
}

/**
 * Create the destination inode with an explicit mode BEFORE any page is
 * written, then hand it to SQLite.
 *
 * Why not a chmod afterwards: a 1.1 GB hot backup takes seconds, and for that
 * whole window the file is readable at whatever the process umask happened to
 * be. In `/tmp` (1777) that is a world-readable plaintext copy of every
 * credential in the database, open to any local user, and a later chmod does
 * not un-read it. SQLite is happy to back up into an existing zero-length
 * file — it is a valid empty database — and because the file already exists it
 * does not re-create it, so the mode sticks.
 *
 * The 2026-12-06 finding was that automated paths get modes right and
 * hand-made files drift. That was luck, not design: nothing in this file set a
 * mode, and `backups/` is 600 purely because the service umask is 0077. The
 * shell umask on this host is 0022. Setting it here removes the dependency.
 */
function precreateWithMode(filepath: string, mode: number): void {
  const fd = fs.openSync(filepath, 'wx', mode);
  fs.closeSync(fd);
  // 'wx' honours the umask, which can only *remove* bits — so a stricter
  // umask is fine, but chmod to be exact rather than approximately-right.
  fs.chmodSync(filepath, mode);
}

/**
 * SQLite may create `-wal` / `-shm` / `-journal` beside the backup, and those
 * hold the same sensitive rows (see backup-retention.md §5). They are created
 * by SQLite, not by us, so they get the umask — harden them explicitly.
 */
function hardenSidecars(filepath: string, mode: number): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecar = filepath + suffix;
    try {
      if (fs.existsSync(sidecar)) fs.chmodSync(sidecar, mode);
    } catch (err) {
      logger.warn('db-backup: failed to harden sidecar mode', {
        sidecar,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * `YYYY-MM-DD_HH-MM-SS` in UTC. Read back by `timestampFromName()`, which
 * parses as UTC for exactly this reason.
 */
function timestampSegment(now = new Date()): string {
  return now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, -5);
}

/**
 * Generate backup filename with timestamp
 */
function generateBackupFilename(): string {
  return `neuroclaw_${timestampSegment()}.db`;
}

/**
 * Perform a hot backup using SQLite's backup API
 * This is safe to run while the database is in use
 */
export async function performBackup(config: Partial<BackupConfig> = {}): Promise<BackupResult> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const startTime = Date.now();

  try {
    ensureBackupDir(cfg.backupDir);

    const filename = generateBackupFilename();
    const filepath = path.join(cfg.backupDir, filename);

    // Mode first, data second — see precreateWithMode().
    precreateWithMode(filepath, MODE_SENSITIVE);

    // Use better-sqlite3's backup API for hot backup. NOTE: db.backup() is
    // ASYNC (returns a Promise) — it MUST be awaited. Without the await, the
    // statSync below races the not-yet-written file → ENOENT → the whole
    // function throws and pruneOldBackups() never runs (backups pile up).
    const db = getDb();
    await db.backup(filepath);
    hardenSidecars(filepath, MODE_SENSITIVE);

    const stats = fs.statSync(filepath);
    const durationMs = Date.now() - startTime;

    logger.info('db-backup: completed', {
      filename,
      sizeBytes: stats.size,
      sizeMB: (stats.size / 1024 / 1024).toFixed(2),
      durationMs,
    });

    logAudit('db_backup_created', 'system', filename, {
      filepath,
      sizeBytes: stats.size,
      durationMs,
    });

    // Clean up old backups
    pruneOldBackups(cfg);

    return {
      ok: true,
      filename,
      filepath,
      sizeBytes: stats.size,
      durationMs,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error('db-backup: failed', { error: errorMsg });
    return {
      ok: false,
      error: errorMsg,
    };
  }
}

/**
 * Take a labelled pre-image before a risky operation — the sanctioned
 * alternative to a hand-rolled `cp`/`.backup` into scratch.
 *
 * Exists because of what the 2026-12-06 sweep actually found: every artifact
 * written by code had the right mode, and every hand-made one had drifted,
 * including two world-readable 1 GB copies in `/tmp` carrying `glpat-` and
 * `nsapi_` tokens. That is not a discipline problem to be caught by a later
 * sweep, it is a missing code path — so this is the code path. It guarantees
 *
 *   1. the mode is set on the inode BEFORE the first page lands (there is no
 *      window where a 1 GB credential dump is group/other-readable),
 *   2. the filename matches the retention convention, so the file classifies
 *      as `forensic`/`rollback`/`forensic-archive` instead of `untracked`, and
 *   3. an audit row exists — the thing out-of-tree pre-images have never had
 *      is an owner.
 *
 * `destDir` outside `backupDir` is permitted (sometimes scratch is genuinely
 * where the copy has to go) but logged as such: scratch is not a retention
 * tier, and the inventory will keep reporting it until it is dealt with.
 */
export async function createPreImage(opts: {
  /** Lowercase, hyphenated, no underscores — the underscore is the field separator. */
  reason: string;
  cls: 'forensic' | 'rollback';
  /** Defaults to `backupDir`. */
  destDir?: string;
  config?: Partial<BackupConfig>;
}): Promise<BackupResult> {
  const cfg = { ...DEFAULT_CONFIG, ...(opts.config ?? {}) };
  const startTime = Date.now();

  if (!/^[a-z0-9][a-z0-9-]*$/.test(opts.reason)) {
    return {
      ok: false,
      error: `Invalid reason '${opts.reason}': must be lowercase, hyphenated, no underscores`,
    };
  }

  const destDir = opts.destDir ?? cfg.backupDir;
  const external = path.resolve(destDir) !== path.resolve(cfg.backupDir);
  const filename = `neuroclaw_${opts.cls}-${opts.reason}_${timestampSegment()}.db`;
  const filepath = path.join(destDir, filename);

  try {
    ensureBackupDir(destDir);

    // Sensitive mode first, in both cases. A `forensic` copy is tightened to
    // 400 only AFTER the backup completes — SQLite needs write access to
    // produce it, and 600-then-400 never exposes the file to another user,
    // which is the leak that matters.
    precreateWithMode(filepath, MODE_SENSITIVE);
    await getDb().backup(filepath);
    hardenSidecars(filepath, MODE_SENSITIVE);
    if (opts.cls === 'forensic') fs.chmodSync(filepath, MODE_FORENSIC);

    const stats = fs.statSync(filepath);
    const durationMs = Date.now() - startTime;

    logger.info('db-backup: pre-image created', {
      filepath, cls: opts.cls, mode: octal(stats.mode), external, sizeBytes: stats.size, durationMs,
    });
    if (external) {
      logger.warn('db-backup: pre-image written outside backupDir', {
        filepath,
        note: 'scratch is not a retention tier — delete when the operation closes',
      });
    }
    logAudit('db_preimage_created', 'system', filename, {
      filepath, cls: opts.cls, reason: opts.reason, external, mode: octal(stats.mode),
      sizeBytes: stats.size, durationMs,
    });

    return { ok: true, filename, filepath, sizeBytes: stats.size, durationMs };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error('db-backup: pre-image failed', { error: errorMsg, filepath });
    return { ok: false, error: errorMsg };
  }
}

/**
 * Only the plain scheduled-backup shape (neuroclaw_YYYY-MM-DD_HH-MM-SS.db) is
 * eligible for retention pruning. Render-node incident remediation
 * (2026-12-06, Nonaka Yuki): a hand-made forensic snapshot
 * (neuroclaw_pre-quarantine_2026-11-30_06-55-48.db) shares the same
 * `neuroclaw_` prefix this filter used to match on, so it was mtime-sorted
 * into the SAME prune pool as routine dailies — and being the oldest file in
 * the directory, it was first in line for deletion on the very next rotation.
 * Any extra `_label` segment (pre-quarantine, pre-redaction-backfill, …)
 * between the prefix and the timestamp now opts a file OUT of pruning; only
 * someone deliberately deleting the file removes it.
 */
const SCHEDULED_BACKUP_RE = /^neuroclaw_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/;

/**
 * Retention intent, encoded in the filename.
 *
 * The prune allow-list above is correct but it has one sharp edge: because it
 * is an ALLOW-list, the default for anything it does not recognise is
 * "immortal". That is the right failure direction (we never want to auto-shred
 * evidence) but it means a short-lived rollback copy — which is a full
 * plaintext pre-image of whatever it was taken before fixing — becomes
 * permanent by accident, with nothing surfacing that fact. Labelling a
 * snapshot is a *retention decision*, so the label has to say which decision:
 *
 * - `forensic-<reason>` — keep-forever evidence. Indefinite exemption by
 *   design; also archived read-only outside backups/ as a second copy.
 * - `rollback-<reason>` — bounded safety net for a risky operation. Exempt
 *   from the routine age/count prune, but carries an expiry and is deleted
 *   only after that expiry passes AND a human signs off.
 * - anything else — `unclassified`: still never auto-deleted, but reported as
 *   a deviation so it cannot sit in backups/ unnoticed.
 *
 * See docs/ops/backup-retention.md.
 */
export type BackupClass = 'scheduled' | 'forensic' | 'rollback' | 'unclassified';

const TS_RE = /_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.db$/;
const FORENSIC_RE = /^neuroclaw_forensic-[A-Za-z0-9][A-Za-z0-9-]*_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/;
const ROLLBACK_RE = /^neuroclaw_rollback-[A-Za-z0-9][A-Za-z0-9-]*_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/;

/** Days a `rollback-` snapshot stays exempt before it is reported overdue. */
const ROLLBACK_EXEMPTION_DAYS = 10;

/**
 * Snapshots taken before this convention existed. They are NOT renamed:
 * the forensic one is evidence whose md5 and path are already recorded in the
 * incident trail, and the rollback ones are under a separate sign-off task.
 * Renaming either would invalidate a reference someone else is holding.
 */
const LEGACY_CLASS: Record<string, BackupClass> = {
  'neuroclaw_pre-quarantine_2026-11-30_06-55-48.db': 'forensic',
  'neuroclaw_pre-redaction-backfill_2026-12-06_20-27-48.db': 'rollback',
  'neuroclaw_transient-pre-persistence-redaction_2026-12-06_20-53-13.db': 'rollback',
};

/** Classify a backup filename by retention intent. */
export function classifyBackup(filename: string): BackupClass {
  if (SCHEDULED_BACKUP_RE.test(filename)) return 'scheduled';
  if (FORENSIC_RE.test(filename)) return 'forensic';
  if (ROLLBACK_RE.test(filename)) return 'rollback';
  return LEGACY_CLASS[filename] ?? 'unclassified';
}

/**
 * Timestamp from the filename, not mtime — a copy/restore touches mtime and
 * would silently extend a rollback window.
 *
 * Parsed as UTC, because `generateBackupFilename()` builds the name from
 * `toISOString()`. Reading it as local time skews every expiry by the host's
 * UTC offset (8h on this PST box), always in the "expires later" direction.
 */
function timestampFromName(filename: string): Date | null {
  const m = TS_RE.exec(filename);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/** Whether a pre-image was found in the managed backup dir, or parked outside it. */
export type PreImageLocation = 'managed' | 'external';

/**
 * Retention class of a non-scheduled pre-image, across both locations.
 *
 * The two external classes are deliberately NOT folded into `unclassified`.
 * A mislabelled file in `backups/` is in a 700 directory with a prune, a
 * report, and an owner; an un-named 1.1 GB `.db` in `/tmp` has none of those
 * and sits in a 1777 directory. They are different severities and collapsing
 * them hides the worse one behind the more common one.
 *
 * - `forensic-archive` — an external copy whose name matches the `forensic-`
 *   convention. This is the second read-only copy that backup-retention.md §5
 *   *requires*, so it is expected, not a deviation — but it still gets a mode
 *   check, since outside `backups/` the mode is the only thing protecting it.
 * - `untracked` — any other full-database copy outside `backups/`. No declared
 *   intent, no retention policy, no prune, no owner. Overdue on sight.
 */
export type PreImageClass = Exclude<BackupClass, 'scheduled'> | 'forensic-archive' | 'untracked';

export interface ExemptBackup {
  filename: string;
  /** Absolute path — an inventory spanning several roots cannot identify by filename alone. */
  filepath: string;
  location: PreImageLocation;
  cls: PreImageClass;
  sizeBytes: number;
  /** Octal file mode, e.g. `'600'`. */
  mode: string;
  takenAt: Date | null;
  /** Only set for `rollback` — the date past which it needs sign-off and deletion. */
  expiresAt: Date | null;
  /** Needs a human retention decision. */
  overdue: boolean;
  /** Permission deviations from backup-retention.md §5, sidecars included. */
  findings: string[];
}

export interface PreImageInventory {
  entries: ExemptBackup[];
  /** Roots actually searched, after dedupe. */
  roots: string[];
  /** Roots in the configured path-set that could not be read (missing or EACCES). */
  unreadableRoots: string[];
  /**
   * Roots where the walk hit `PREIMAGE_MAX_ENTRIES_PER_ROOT` and stopped early.
   * The whole point of this change is an inventory that does not overstate its
   * coverage, so a truncated scan has to name the root it gave up on rather
   * than return a short list that looks complete.
   */
  truncatedRoots: string[];
}

const octal = (mode: number): string => (mode & 0o7777).toString(8);

/**
 * Permission deviations per backup-retention.md §5. Checks the leak directly
 * (any group/other bit) rather than exact-matching an expected mode, so a
 * *stricter* mode than the policy never reports as a defect.
 */
function permissionFindings(filepath: string, mode: number, cls: PreImageClass): string[] {
  const out: string[] = [];
  if (mode & 0o077) out.push(`group/other-accessible (mode ${octal(mode)})`);

  const isEvidence = cls === 'forensic' || cls === 'forensic-archive';
  if (isEvidence && (mode & 0o200)) {
    out.push(`forensic copy is owner-writable (mode ${octal(mode)}, expected 400)`);
  }

  for (const suffix of SIDECAR_SUFFIXES) {
    try {
      const st = fs.statSync(filepath + suffix);
      if (st.mode & 0o077) out.push(`sidecar ${suffix} group/other-accessible (mode ${octal(st.mode)})`);
    } catch { /* absent sidecar is the normal case */ }
  }
  return out;
}

/** Cheap provenance check — a `.db` extension proves nothing. */
function isSqliteFile(filepath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filepath, 'r');
    const buf = Buffer.alloc(16);
    return fs.readSync(fd, buf, 0, 16, 0) === 16
      && buf.toString('latin1', 0, 15) === 'SQLite format 3';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * Bounded search for full-database copies under the configured roots.
 *
 * Deliberately narrow — this is an inventory of database pre-images, not a disk
 * sweep. Only `*.db` files at or above `PREIMAGE_MIN_BYTES` that carry the
 * SQLite magic qualify, depth and entry count are capped, and symlinks are
 * never followed (one link to `/` would turn this into a full-filesystem walk
 * on the scheduled-backup path).
 */
function scanForPreImages(roots: string[], exclude: Set<string>): {
  files: string[]; roots: string[]; unreadableRoots: string[]; truncatedRoots: string[];
} {
  const files: string[] = [];
  const searched: string[] = [];
  const unreadableRoots: string[] = [];
  const truncatedRoots: string[] = [];
  const visited = new Set<string>();
  let budget = PREIMAGE_MAX_ENTRIES_PER_ROOT;

  const walk = (dir: string, depth: number): boolean => {
    if (depth > PREIMAGE_MAX_DEPTH || budget <= 0) return true;

    let real: string;
    try { real = fs.realpathSync(dir); } catch { return false; }
    if (exclude.has(real) || visited.has(real)) return true;
    visited.add(real);

    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }

    for (const entry of entries) {
      if (budget-- <= 0) break;
      if (entry.isSymbolicLink()) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(p, depth + 1); continue; }
      if (!entry.isFile() || !p.endsWith('.db')) continue;
      try {
        if (fs.statSync(p).size < PREIMAGE_MIN_BYTES) continue;
      } catch { continue; }
      if (isSqliteFile(p)) files.push(p);
    }
    return true;
  };

  for (const root of roots) {
    budget = PREIMAGE_MAX_ENTRIES_PER_ROOT; // per-root, see the constant
    if (walk(root, 1)) searched.push(root);
    else unreadableRoots.push(root);
    if (budget <= 0) truncatedRoots.push(root);
  }

  return { files, roots: searched, unreadableRoots, truncatedRoots };
}

function describe(
  filepath: string,
  location: PreImageLocation,
  cls: PreImageClass,
  now: Date,
): ExemptBackup | null {
  let stats: fs.Stats;
  try { stats = fs.statSync(filepath); } catch { return null; }

  const filename = path.basename(filepath);
  const takenAt = timestampFromName(filename);
  const expiresAt = cls === 'rollback' && takenAt
    ? new Date(takenAt.getTime() + ROLLBACK_EXEMPTION_DAYS * 86_400_000)
    : null;

  return {
    filename,
    filepath,
    location,
    cls,
    sizeBytes: stats.size,
    mode: octal(stats.mode),
    takenAt,
    expiresAt,
    // `unclassified` and `untracked` are overdue on sight: no declared intent
    // means no defensible retention window. `forensic-archive` is expected by
    // policy, so it is not overdue — only its mode is checked.
    overdue: cls === 'unclassified'
      || cls === 'untracked'
      || (expiresAt !== null && expiresAt <= now),
    findings: permissionFindings(filepath, stats.mode, cls),
  };
}

/**
 * Full inventory of database pre-images: prune-exempt files in `backupDir`
 * PLUS full-database copies found under `preImagePaths`. This is the mechanical
 * input to the monthly prune-exemption review — the review should read this,
 * not eyeball `ls` in one directory.
 *
 * Reports only. Nothing here deletes: a pre-image is a plaintext copy of every
 * credential the database held when it was taken, and destroying one is a
 * signed-off action. A rotation that can shred a credential-bearing copy is a
 * privilege-escalation path wearing a cron job.
 */
export function listPreImageInventory(
  config: Partial<BackupConfig> = {},
  now = new Date(),
): PreImageInventory {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const entries: ExemptBackup[] = [];

  // ── managed: backupDir, classified by naming convention ──
  let managedReal: string | null = null;
  if (fs.existsSync(cfg.backupDir)) {
    try { managedReal = fs.realpathSync(cfg.backupDir); } catch { managedReal = cfg.backupDir; }
    for (const f of fs.readdirSync(cfg.backupDir)) {
      if (!f.startsWith('neuroclaw_') || !f.endsWith('.db')) continue;
      const cls = classifyBackup(f);
      if (cls === 'scheduled') continue;
      const e = describe(path.join(cfg.backupDir, f), 'managed', cls, now);
      if (e) entries.push(e);
    }
  }

  // ── external: the path-set ──
  const exclude = new Set<string>(managedReal ? [managedReal] : []);
  const scan = scanForPreImages(cfg.preImagePaths, exclude);
  for (const filepath of scan.files) {
    const cls: PreImageClass = FORENSIC_RE.test(path.basename(filepath))
      ? 'forensic-archive'
      : 'untracked';
    const e = describe(filepath, 'external', cls, now);
    if (e) entries.push(e);
  }

  entries.sort((a, b) => (a.takenAt?.getTime() ?? 0) - (b.takenAt?.getTime() ?? 0));

  return {
    entries,
    roots: [cfg.backupDir, ...scan.roots],
    unreadableRoots: scan.unreadableRoots,
    truncatedRoots: scan.truncatedRoots,
  };
}

/** Flat view of {@link listPreImageInventory} for callers that only want the files. */
export function listExemptBackups(config: Partial<BackupConfig> = {}, now = new Date()): ExemptBackup[] {
  return listPreImageInventory(config, now).entries;
}

/**
 * Surface exempt snapshots that need a human decision. Deliberately does NOT
 * delete: a `rollback-` snapshot is a plaintext pre-image of credentials, and
 * destroying one is a signed-off action, not a side effect of a rotation.
 */
function reportExemptBackups(cfg: BackupConfig): void {
  try {
    const inv = listPreImageInventory(cfg);

    // A truncated or partly-unreadable scan is itself a finding — silently
    // returning a short list would reintroduce exactly the overstated coverage
    // this inventory exists to fix.
    if (inv.truncatedRoots.length > 0 || inv.unreadableRoots.length > 0) {
      logger.warn('db-backup: pre-image scan incomplete', {
        truncatedRoots: inv.truncatedRoots,
        unreadableRoots: inv.unreadableRoots,
        searchedRoots: inv.roots,
      });
    }

    const flagged = inv.entries.filter(e => e.overdue || e.findings.length > 0);
    if (flagged.length === 0) return;

    logger.warn('db-backup: database pre-images need review', {
      count: flagged.length,
      untracked: flagged.filter(e => e.cls === 'untracked').length,
      files: flagged.map(e => ({
        filepath: e.filepath,
        location: e.location,
        cls: e.cls,
        mode: e.mode,
        sizeMB: (e.sizeBytes / 1024 / 1024).toFixed(0),
        expiredAt: e.expiresAt?.toISOString() ?? null,
        findings: e.findings,
      })),
    });
    logAudit('db_backup_exemption_overdue', 'system', undefined, {
      files: flagged.map(e => e.filepath),
      untracked: flagged.filter(e => e.cls === 'untracked').map(e => e.filepath),
      truncatedRoots: inv.truncatedRoots,
    });
  } catch (err) {
    logger.warn('db-backup: failed to report exempt backups', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Remove old backups beyond retention count
 */
function pruneOldBackups(cfg: BackupConfig): void {
  const { backupDir, retentionCount } = cfg;
  try {
    const files = fs.readdirSync(backupDir)
      .filter(f => classifyBackup(f) === 'scheduled')
      .map(f => ({
        name: f,
        path: path.join(backupDir, f),
        mtime: fs.statSync(path.join(backupDir, f)).mtime,
      }))
      .sort((a, b) => b.mtime.getTime() - a.mtime.getTime()); // newest first

    if (files.length > retentionCount) {
      const toDelete = files.slice(retentionCount);
      for (const file of toDelete) {
        fs.unlinkSync(file.path);
        logger.info('db-backup: pruned old backup', { filename: file.name });
      }
      logAudit('db_backups_pruned', 'system', undefined, {
        deleted: toDelete.map(f => f.name),
        retained: retentionCount,
      });
    }

    // Exempt files are never touched here — only surfaced for human review.
    reportExemptBackups(cfg);
  } catch (err) {
    logger.warn('db-backup: failed to prune old backups', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * List all available backups
 */
export function listBackups(config: Partial<BackupConfig> = {}): BackupInfo[] {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  if (!fs.existsSync(cfg.backupDir)) {
    return [];
  }

  try {
    return fs.readdirSync(cfg.backupDir)
      .filter(f => f.startsWith('neuroclaw_') && f.endsWith('.db'))
      .map(f => {
        const filepath = path.join(cfg.backupDir, f);
        const stats = fs.statSync(filepath);
        return {
          filename: f,
          filepath,
          sizeBytes: stats.size,
          createdAt: stats.mtime,
        };
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()); // newest first
  } catch {
    return [];
  }
}

/**
 * Restore from a backup file
 * WARNING: This will overwrite the current database!
 */
export async function restoreBackup(backupFilename: string, config: Partial<BackupConfig> = {}): Promise<BackupResult> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const backupPath = path.join(cfg.backupDir, backupFilename);

  if (!fs.existsSync(backupPath)) {
    return { ok: false, error: `Backup file not found: ${backupFilename}` };
  }

  try {
    // First, create a backup of the current state
    const preRestoreBackup = await performBackup({ ...cfg, retentionCount: cfg.retentionCount + 1 });
    if (!preRestoreBackup.ok) {
      return { ok: false, error: `Failed to create pre-restore backup: ${preRestoreBackup.error}` };
    }

    // Copy the backup over the current database
    // Note: The database connection should be closed before this
    fs.copyFileSync(backupPath, DB_PATH);

    logger.info('db-backup: restored from backup', { from: backupFilename });
    logAudit('db_backup_restored', 'system', backupFilename, {
      preRestoreBackup: preRestoreBackup.filename,
    });

    return {
      ok: true,
      filename: backupFilename,
      filepath: backupPath,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error('db-backup: restore failed', { error: errorMsg, backup: backupFilename });
    return { ok: false, error: errorMsg };
  }
}

/**
 * Get backup system status
 */
export function getBackupStatus(config: Partial<BackupConfig> = {}): {
  enabled: boolean;
  lastBackup: BackupInfo | null;
  backupCount: number;
  totalSizeBytes: number;
  nextBackupAt: string | null;
  retentionCount: number;
  intervalHours: number;
} {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const backups = listBackups(cfg);
  const lastBackup = backups.length > 0 ? backups[0] : null;
  const totalSize = backups.reduce((sum, b) => sum + b.sizeBytes, 0);

  // Calculate next backup time
  let nextBackupAt: string | null = null;
  if (backupTimer && lastBackup) {
    const nextTime = new Date(lastBackup.createdAt.getTime() + cfg.intervalHours * 60 * 60 * 1000);
    nextBackupAt = nextTime.toISOString();
  }

  return {
    enabled: backupTimer !== null,
    lastBackup,
    backupCount: backups.length,
    totalSizeBytes: totalSize,
    nextBackupAt,
    retentionCount: cfg.retentionCount,
    intervalHours: cfg.intervalHours,
  };
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

let backupTimer: NodeJS.Timeout | null = null;

/**
 * Start the automatic backup scheduler
 */
export function startBackupScheduler(config: Partial<BackupConfig> = {}): void {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  if (backupTimer) {
    logger.warn('db-backup: scheduler already running — skipping duplicate start');
    return;
  }

  // Run backup on startup if configured (fire-and-forget — performBackup is
  // async and catches its own errors, so the promise never rejects).
  if (cfg.backupOnStartup) {
    void performBackup(cfg).then((result) => {
      if (result.ok) {
        logger.info('db-backup: startup backup completed', { filename: result.filename });
      }
    });
  }

  // Schedule periodic backups
  const intervalMs = cfg.intervalHours * 60 * 60 * 1000;
  backupTimer = setInterval(() => {
    void performBackup(cfg);
  }, intervalMs);

  logger.info('db-backup: scheduler started', {
    intervalHours: cfg.intervalHours,
    retentionCount: cfg.retentionCount,
    backupDir: cfg.backupDir,
  });
}

/**
 * Stop the backup scheduler
 */
export function stopBackupScheduler(): void {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
    logger.info('db-backup: scheduler stopped');
  }
}

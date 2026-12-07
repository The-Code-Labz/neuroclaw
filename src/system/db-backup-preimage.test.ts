/**
 * Pre-image inventory — path-set coverage, out-of-tree classification, and
 * mode-at-creation.
 *
 * WHY THIS SUITE EXISTS
 *
 * `listExemptBackups()` used to scan `cfg.backupDir` and nothing else, while
 * the runbook's monthly review (docs/ops/backup-retention.md §7) was written as
 * if it were a complete inventory of database pre-images on the host. It was
 * not. The 2026-12-06 sweep found, outside `backups/` entirely:
 *
 *   /home/nclaw-workspaces/_shared/neuroclaw_pre-runsteps-scrub_*.db  1.17 GB, 600
 *   /tmp/ikaros-alfred-dump.db                                        1.13 GB, 644
 *   /tmp/nc-ro.db                                                     920 MB,  644
 *
 * The two 644 files were world-readable in a 1777 directory, predated the
 * credential-redaction backfill, and carried `glpat-` and `nsapi_` shaped
 * tokens. `backups/` and the live DB had been cleaned while those sat open to
 * any local user — a redaction is only as good as its least-protected copy.
 *
 * Three behaviours are load-bearing and each is asserted below, because each
 * one failing is silent:
 *
 *   1. The search is a path-set. A single-directory scan that gets READ as
 *      complete is worse than no scan, so a truncated or unreadable scan must
 *      also report itself.
 *   2. An un-named `.db` in `/tmp` must NOT classify as `unclassified`
 *      alongside a mislabelled file in `backups/`. The mislabelled one sits in
 *      a 700 directory with a prune, a report, and an owner; the `/tmp` one has
 *      none of those. Collapsing them hides the worse case behind the common
 *      one. Conversely a `forensic-`named external copy is the second archive
 *      copy §5 *requires* — flagging it as a deviation would train people to
 *      ignore the report.
 *   3. Modes are set by the code that writes the file, not by a later sweep.
 *      The sweep's actual finding was that every automated artifact was correct
 *      and every hand-made one had drifted — `backups/` is 600 only because the
 *      service umask is 0077 while the shell umask on this host is 0022.
 *      Nothing in the code set a mode. That is a missing code path, not a
 *      discipline problem.
 *
 * And the invariant that must never regress: this surfaces and reports,
 * humans delete. A rotation that can destroy a credential-bearing copy is a
 * privilege-escalation path wearing a cron job.
 *
 * Fixtures use SPARSE files — the SQLite magic written at offset 0, then
 * ftruncate to past the 50 MB floor. `stat().size` reports the full size while
 * consuming ~4 KB of disk, so the size floor is exercised for real instead of
 * being lowered for the test.
 *
 * DB_PATH is redirected UNCONDITIONALLY before the module loads (see the
 * incident note in dual-model-db.test.ts — a `??` here once destroyed 2.7 GB of
 * production data). This suite never unlinks anything outside its own temp dir.
 */
process.env.DB_PATH = '/tmp/db-backup-preimage.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `db-backup-preimage.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got '${process.env.DB_PATH}'`,
  );
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  listPreImageInventory,
  listExemptBackups,
  performBackup,
  type ExemptBackup,
} from './db-backup';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const OVER_FLOOR = 60 * 1024 * 1024; // > PREIMAGE_MIN_BYTES (50 MB)

/** Sparse SQLite-looking file of `size` bytes at `mode`. */
function sqliteFile(filepath: string, size: number, mode: number): void {
  const fd = fs.openSync(filepath, 'w', mode);
  fs.writeSync(fd, SQLITE_MAGIC, 0, SQLITE_MAGIC.length, 0);
  if (size > SQLITE_MAGIC.length) fs.ftruncateSync(fd, size);
  fs.closeSync(fd);
  fs.chmodSync(filepath, mode); // 'w' honours umask; be exact
}

function plainFile(filepath: string, size: number, mode: number): void {
  const fd = fs.openSync(filepath, 'w', mode);
  fs.writeSync(fd, Buffer.from('not a database'), 0, 14, 0);
  fs.ftruncateSync(fd, size);
  fs.closeSync(fd);
  fs.chmodSync(filepath, mode);
}

interface Fixture { root: string; backupDir: string; scratch: string }

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'db-backup-preimage-'));
  const backupDir = path.join(root, 'backups');
  const scratch = path.join(root, 'scratch');
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(scratch, 'nested'), { recursive: true, mode: 0o755 });

  // ── managed: backups/ ──
  sqliteFile(path.join(backupDir, 'neuroclaw_2026-12-01_03-46-03.db'), OVER_FLOOR, 0o600);
  sqliteFile(path.join(backupDir, 'neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db'), OVER_FLOOR, 0o400);
  sqliteFile(path.join(backupDir, 'neuroclaw_rollback-pre-redaction-backfill_2026-12-06_20-27-48.db'), OVER_FLOOR, 0o600);
  // A sidecar carries the same sensitive rows (§5) and is created by SQLite
  // under the umask, so it is the most likely thing to be left at 644.
  plainFile(path.join(backupDir, 'neuroclaw_rollback-pre-redaction-backfill_2026-12-06_20-27-48.db-wal'), 1024, 0o644);
  sqliteFile(path.join(backupDir, 'neuroclaw_transient-whatever_2026-12-02_00-00-00.db'), OVER_FLOOR, 0o600);

  // ── external: scratch/ ──
  sqliteFile(path.join(scratch, 'ikaros-alfred-dump.db'), OVER_FLOOR, 0o644);
  sqliteFile(path.join(scratch, 'nested', 'nw-prequar.db'), OVER_FLOOR, 0o400);
  // The §5-mandated second copy of the forensic snapshot.
  sqliteFile(path.join(scratch, 'neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db'), OVER_FLOOR, 0o400);
  // Must be ignored: under the size floor, and large-but-not-SQLite.
  sqliteFile(path.join(scratch, 'tiny.db'), 4096, 0o600);
  plainFile(path.join(scratch, 'huge-not-a-db.db'), OVER_FLOOR, 0o600);

  return { root, backupDir, scratch };
}

const cleanup = (f: Fixture) => fs.rmSync(f.root, { recursive: true, force: true });

const byName = (entries: ExemptBackup[], name: string): ExemptBackup | undefined =>
  entries.find(e => e.filename === name);

/** Fixed clock: after the rollback fixture's 10-day window. */
const NOW = new Date('2026-12-20T00:00:00Z');

test('the inventory spans the path-set, not just backupDir', () => {
  const f = makeFixture();
  try {
    const inv = listPreImageInventory(
      { backupDir: f.backupDir, preImagePaths: [f.scratch] },
      NOW,
    );

    // The regression this whole change exists to prevent: an inventory that
    // only ever saw backups/ and was read as if it were complete.
    const external = inv.entries.filter(e => e.location === 'external');
    assert.ok(
      external.length >= 3,
      `expected the external root to be searched, got ${external.length} external entries`,
    );
    assert.ok(byName(inv.entries, 'ikaros-alfred-dump.db'), 'top-level external copy missed');
    assert.ok(byName(inv.entries, 'nw-prequar.db'), 'nested external copy missed');
    assert.ok(inv.roots.includes(f.backupDir) && inv.roots.includes(f.scratch));
  } finally { cleanup(f); }
});

test('scheduled backups stay out of the inventory', () => {
  const f = makeFixture();
  try {
    const { entries } = listPreImageInventory({ backupDir: f.backupDir, preImagePaths: [] }, NOW);
    assert.equal(byName(entries, 'neuroclaw_2026-12-01_03-46-03.db'), undefined);
  } finally { cleanup(f); }
});

test('an untracked external copy does not classify as merely unclassified', () => {
  const f = makeFixture();
  try {
    const { entries } = listPreImageInventory(
      { backupDir: f.backupDir, preImagePaths: [f.scratch] },
      NOW,
    );

    const stray = byName(entries, 'ikaros-alfred-dump.db');
    const mislabelled = byName(entries, 'neuroclaw_transient-whatever_2026-12-02_00-00-00.db');
    assert.ok(stray && mislabelled);

    // Both need a human, but they are NOT the same severity and must not
    // present as the same class.
    assert.equal(stray.cls, 'untracked');
    assert.equal(stray.location, 'external');
    assert.equal(mislabelled.cls, 'unclassified');
    assert.equal(mislabelled.location, 'managed');
    assert.notEqual(stray.cls, mislabelled.cls);

    // No declared intent on either side means no defensible retention window.
    assert.equal(stray.overdue, true);
    assert.equal(mislabelled.overdue, true);
  } finally { cleanup(f); }
});

test('the forensic archive copy required by §5 is expected, not a deviation', () => {
  const f = makeFixture();
  try {
    const { entries } = listPreImageInventory(
      { backupDir: f.backupDir, preImagePaths: [f.scratch] },
      NOW,
    );
    const archive = entries.find(e =>
      e.location === 'external' &&
      e.filename === 'neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db');

    assert.ok(archive, 'the mandated external forensic copy was not inventoried');
    assert.equal(archive.cls, 'forensic-archive');
    // At 400 it is compliant. Reporting a policy-required artifact as overdue
    // trains people to ignore the report.
    assert.equal(archive.overdue, false);
    assert.deepEqual(archive.findings, []);
  } finally { cleanup(f); }
});

test('rollback expiry is read from the filename and reported overdue', () => {
  const f = makeFixture();
  try {
    const name = 'neuroclaw_rollback-pre-redaction-backfill_2026-12-06_20-27-48.db';

    const past = byName(listExemptBackups({ backupDir: f.backupDir, preImagePaths: [] }, NOW), name);
    assert.ok(past);
    assert.equal(past.cls, 'rollback');
    assert.equal(past.expiresAt?.toISOString(), '2026-12-16T20:27:48.000Z');
    assert.equal(past.overdue, true);

    // Inside the window it is a legitimate exemption.
    const inside = byName(
      listExemptBackups({ backupDir: f.backupDir, preImagePaths: [] }, new Date('2026-12-10T00:00:00Z')),
      name,
    );
    assert.equal(inside?.overdue, false);

    // mtime must not extend the window — a copy or `touch` resets it.
    fs.utimesSync(path.join(f.backupDir, name), new Date(), new Date());
    const touched = byName(listExemptBackups({ backupDir: f.backupDir, preImagePaths: [] }, NOW), name);
    assert.equal(touched?.overdue, true, 'expiry drifted with mtime');
  } finally { cleanup(f); }
});

test('permission findings cover the leak and the sidecars', () => {
  const f = makeFixture();
  try {
    const { entries } = listPreImageInventory(
      { backupDir: f.backupDir, preImagePaths: [f.scratch] },
      NOW,
    );

    // The actual leak: group/other bits in a world-traversable directory.
    const stray = byName(entries, 'ikaros-alfred-dump.db');
    assert.equal(stray?.mode, '644');
    assert.ok(
      stray?.findings.some(x => x.includes('group/other-accessible')),
      `expected a mode finding, got ${JSON.stringify(stray?.findings)}`,
    );

    // A 644 -wal holds the same sensitive rows as its .db.
    const rollback = byName(entries, 'neuroclaw_rollback-pre-redaction-backfill_2026-12-06_20-27-48.db');
    assert.ok(
      rollback?.findings.some(x => x.includes('-wal')),
      `expected a sidecar finding, got ${JSON.stringify(rollback?.findings)}`,
    );

    // 400 is stricter than the 600 policy for a rollback/untracked file and
    // must not report as a defect — findings check the leak, not an exact mode.
    const nested = byName(entries, 'nw-prequar.db');
    assert.deepEqual(nested?.findings, []);

    // Evidence must not be writable by the process that might later rotate it.
    const forensic = byName(entries, 'neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db');
    assert.deepEqual(forensic?.findings, []);
    fs.chmodSync(path.join(f.backupDir, 'neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db'), 0o600);
    const writable = byName(
      listExemptBackups({ backupDir: f.backupDir, preImagePaths: [] }, NOW),
      'neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db',
    );
    assert.ok(
      writable?.findings.some(x => x.includes('owner-writable')),
      `expected a forensic writability finding, got ${JSON.stringify(writable?.findings)}`,
    );
  } finally { cleanup(f); }
});

test('the scan stays an inventory of pre-images, not a disk sweep', () => {
  const f = makeFixture();
  try {
    // A symlink to / would turn the scheduled-backup path into a
    // full-filesystem walk. Never followed.
    fs.symlinkSync('/', path.join(f.scratch, 'escape'));
    fs.symlinkSync(path.join(f.scratch, 'ikaros-alfred-dump.db'), path.join(f.scratch, 'alias.db'));

    const started = Date.now();
    const { entries } = listPreImageInventory(
      { backupDir: f.backupDir, preImagePaths: [f.scratch] },
      NOW,
    );
    assert.ok(Date.now() - started < 10_000, 'scan followed a symlink out of its roots');

    assert.equal(byName(entries, 'tiny.db'), undefined, 'under-floor file inventoried');
    assert.equal(byName(entries, 'huge-not-a-db.db'), undefined, 'non-SQLite file inventoried');
    assert.equal(byName(entries, 'alias.db'), undefined, 'symlink counted as a second copy');
  } finally { cleanup(f); }
});

test('an unreadable or missing root is reported, never silently dropped', () => {
  const f = makeFixture();
  try {
    const inv = listPreImageInventory(
      { backupDir: f.backupDir, preImagePaths: [f.scratch, path.join(f.root, 'does-not-exist')] },
      NOW,
    );
    // A short list that looks complete is the exact failure mode being fixed.
    assert.deepEqual(inv.unreadableRoots, [path.join(f.root, 'does-not-exist')]);
    assert.deepEqual(inv.truncatedRoots, []);
    // A readable root must still be searched in full — the entry budget is
    // per-root precisely so a noisy root cannot starve a quiet one.
    assert.ok(byName(inv.entries, 'ikaros-alfred-dump.db'));
  } finally { cleanup(f); }
});

test('the inventory is read-only — it never deletes a pre-image', () => {
  const f = makeFixture();
  try {
    const before = [...fs.readdirSync(f.backupDir), ...fs.readdirSync(f.scratch)].sort();
    // Every fixture file is overdue, mislabelled, or mode-deviant at NOW.
    listPreImageInventory({ backupDir: f.backupDir, preImagePaths: [f.scratch] }, NOW);
    const after = [...fs.readdirSync(f.backupDir), ...fs.readdirSync(f.scratch)].sort();
    assert.deepEqual(after, before);
  } finally { cleanup(f); }
});

test('performBackup sets the mode itself and does not depend on the umask', async () => {
  const f = makeFixture();
  const prevUmask = process.umask(0o022); // the lax shell umask on this host
  try {
    const result = await performBackup({
      backupDir: path.join(f.root, 'fresh'),
      retentionCount: 7,
      preImagePaths: [],
    });
    assert.equal(result.ok, true, result.error);

    const mode = fs.statSync(result.filepath!).mode & 0o777;
    assert.equal(
      mode.toString(8), '600',
      'backup mode came from the umask, not the code — this is the drift that left ' +
      'two 1 GB credential dumps world-readable in /tmp',
    );
  } finally {
    process.umask(prevUmask);
    cleanup(f);
  }
});

test('the prune never deletes an exempt file, even an expired one', async () => {
  const f = makeFixture();
  try {
    // retentionCount 0 => the prune deletes every *scheduled* file it finds.
    // Nothing exempt may go with it: destroying a plaintext pre-image of the
    // credential store is a signed-off action, not a rotation side effect.
    const result = await performBackup({
      backupDir: f.backupDir,
      retentionCount: 0,
      preImagePaths: [],
    });
    assert.equal(result.ok, true, result.error);

    const survivors = fs.readdirSync(f.backupDir);
    for (const name of [
      'neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db',
      'neuroclaw_rollback-pre-redaction-backfill_2026-12-06_20-27-48.db',
      'neuroclaw_transient-whatever_2026-12-02_00-00-00.db',
    ]) {
      assert.ok(survivors.includes(name), `prune deleted an exempt file: ${name}`);
    }
    // The scheduled one is fair game.
    assert.equal(survivors.includes('neuroclaw_2026-12-01_03-46-03.db'), false);
  } finally { cleanup(f); }
});

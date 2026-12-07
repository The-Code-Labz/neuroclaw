# Backup retention & prune exemptions

How `backups/` is pruned, and the rules for snapshots that are exempt from pruning.

Code: `src/system/db-backup.ts`. Directory: `backups/` (mode `700`, root).

---

## 1. The model

Scheduled backups rotate on a count. Everything else is exempt. The prune filter
is an **allow-list**, so anything it does not recognise is kept forever.

That failure direction is deliberate — we never want a rotation to shred
evidence — but it has a consequence that bit us on 2026-12-06:

> **Labelling a snapshot is a retention decision, not a filename convenience.**
> A hand-labelled file is a *permanent* file, and nothing used to say so.

A rollback snapshot is a full pre-image of the database. If it was taken before a
credential redaction, it is a live plaintext copy of every secret that redaction
removed. "Exempt from pruning" is the correct call for evidence and the wrong
call for a two-week safety net — so the label has to encode which one it is.

## 2. Naming convention

| Class | Filename | Retention |
|---|---|---|
| `scheduled` | `neuroclaw_<ts>.db` | Rotated, keep last `retentionCount` (default 7) |
| `forensic` | `neuroclaw_forensic-<reason>_<ts>.db` | **Indefinite** by design |
| `rollback` | `neuroclaw_rollback-<reason>_<ts>.db` | **Bounded** — expires, then needs sign-off + deletion |
| `unclassified` | anything else | Never auto-deleted, but reported as a deviation |

`<ts>` is `YYYY-MM-DD_HH-MM-SS`. `<reason>` is lowercase, hyphenated, no
underscores (the underscore is the field separator).

```
neuroclaw_forensic-pre-quarantine_2026-11-30_06-55-48.db
neuroclaw_rollback-pre-redaction-backfill_2026-12-06_20-27-48.db
```

### `forensic-` — keep-forever evidence
- Exempt indefinitely. Not on a clock.
- **Must** be independently archived outside `backups/` as a second copy, mode
  `400`, with a recorded md5. One copy in a directory that a rotation writes to
  is not an archive.
- Do not rename or chmod after the md5 is recorded without noting it in the
  incident trail — the hash and path are references other people hold.

### `rollback-` — bounded safety net
- Exempt from the routine prune, **but carries an expiry**: default
  `ROLLBACK_EXEMPTION_DAYS = 10` from the timestamp in the filename.
- At creation, open a tracking task for its deletion with the expiry date in
  the title. No tracking task, no rollback snapshot.
- Deleted **only** after the expiry passes **and** a human signs off — see §4.
- Never left to age out silently. Never kept "just in case" past the window.

### Why the expiry is read from the filename
`timestampFromName()` parses the timestamp out of the name rather than using
`mtime`. A copy, restore, or `touch` resets `mtime` and would silently extend a
rollback window; the name cannot drift.

## 3. What the code does and does not do

`pruneOldBackups()` deletes **only** `scheduled` files, by count. It then calls
`reportExemptBackups()`, which logs a `warn` and an `db_backup_exemption_overdue`
audit entry for every exempt file that is overdue.

**The prune path never deletes a `forensic`, `rollback`, or `unclassified`
file — not even an expired one.** Destroying a credential-bearing artifact is a
signed-off action, not a side effect of a rotation. The code's job is to make an
overdue exemption impossible to miss; a human's job is to delete it.

`unclassified` counts as overdue on sight: a file with no declared intent has no
defensible retention window. Fix it by renaming it into a class (or deleting it),
not by widening the pattern.

### Pre-convention files
`LEGACY_CLASS` maps the three snapshots that predate this convention to their
real intent so they classify correctly **without being renamed** — the forensic
one is evidence with a recorded hash, and the rollback ones are under a separate
sign-off task. Do not add to this map; new snapshots use the naming convention.

## 4. Deleting an expired rollback snapshot

1. Confirm the operation it protected is independently verified good.
2. Get **explicit human sign-off**. An agent does not self-approve the deletion
   of a credential-bearing artifact.
3. Delete the `.db` **and its `-wal` / `-shm` / `-journal` sidecars**. The WAL
   can hold uncommitted pages with the same sensitive rows; deleting only the
   `.db` leaves the leak behind.
4. Close the tracking task with what was deleted and who approved it.

## 5. Permission hygiene

Any snapshot holding live or pre-redaction data:

- `scheduled` / `rollback` `.db` → `600`
- `-wal`, `-shm`, `-journal` → `600` (not `644` — same sensitive rows)
- `forensic` `.db` → `400`, both the in-place copy and the archived one. Evidence
  should not be writable by the process that might later rotate it.

`backups/` itself is `700` root, which contains the blast radius, but file modes
are the thing that survives the directory being moved, shared, or synced — and
the thing that still protects a copy parked somewhere less careful (see §7).

Audit the whole directory, not the one file you were told about. The 2026-12-06
sweep found this was a class defect, not an instance: **four** hand-created
artifacts sat at `644` against a directory norm of `600`. Everything written by
the automated path was already correct — it is the hand-made files that drift,
because nothing in the code path sets their mode.

That last clause was literally true and is now fixed. `backups/` was `600` only
because the *service umask* happens to be `0077`; the shell umask on this host
is `0022`. `performBackup()` and `createPreImage()` now set the mode themselves,
on the inode, **before the first page is written** — not with a `chmod`
afterwards. A 1 GB hot backup takes seconds, and a post-hoc `chmod` leaves the
file readable for that entire window; in `/tmp` (`1777`) that is a world-readable
plaintext copy of the credential store, and a later `chmod` does not un-read it.
Sidecars are created by SQLite under the umask, so they are hardened explicitly
after the backup completes.

A `forensic` copy is written `600` and tightened to `400` at the end — SQLite
needs write access to produce it, and `600`→`400` never exposes the file to
another user, which is the bit that matters.

## 6. Snapshots outside `backups/`

**The inventory is a path-set, not a directory scan.** `listPreImageInventory()`
searches `backupDir` **plus** `preImagePaths` — `/tmp` and
`/home/nclaw-workspaces` by default, overridable via `BACKUP_PREIMAGE_PATHS`
(colon-separated; `-` disables the out-of-tree search).

It previously scanned `backups/` only, while the §7 review was written as though
it were complete. A checklist that implies full coverage is worse than no
checklist, so the scan was widened to match the claim — see §6.1.

Working copies get parked in `/tmp`, in `_shared/`, and in agent workspaces
during incident work. Those paths have no retention policy, no prune, and no
owner — and unlike `backups/` (`700 root`), `/tmp` is `1777` and
`/home/nclaw-workspaces/_shared` is `755`, so **only the file mode protects
them**.

Verified on 2026-12-06: two full-database copies in `/tmp`
(`ikaros-alfred-dump.db` 1.13 GB from 2026-11-21, `nc-ro.db` 920 MB from
2026-10-28) were sitting at `644` — world-readable, both predating the redaction
backfill, both carrying `glpat-` and `nsapi_` shaped tokens. Corrected to `600`
in place, md5 verified unchanged. The live DB and `backups/` had been cleaned
while these sat readable by any local user; a redaction is only as good as its
least-protected copy.

So when you take a pre-image for a risky operation:

- **Use `createPreImage({ reason, cls, destDir? })`.** Do not hand-roll a `cp` or
  a `.backup` into scratch. It sets the mode on the inode *before* the first
  page is written, names the file to the convention so it classifies, hardens
  the sidecars, and writes a `db_preimage_created` audit row — which is the
  owner that out-of-tree pre-images have never had.
- Put it in `backups/` with a `rollback-` name if it is a real rollback artifact.
- If it must live in scratch, pass `destDir`. It is permitted and logged as a
  deviation, and the inventory keeps reporting it until it is dealt with.
  Scratch is not a retention tier.
- **Sibling sweep:** when reviewing any `pre-<something>` snapshot, search for
  siblings within ±24h of the same operation *across all of these paths* before
  closing out. The 2026-12-06 window held three pre-images, not the one that was
  reported — and the third was outside `backups/` entirely.

### 6.1 How out-of-tree files are classified

An un-named `.db` in `/tmp` is **not** a mislabelled exemption, and must not
report as one. A mislabelled file in `backups/` sits in a `700` directory that
has a prune, a report, and an owner. A stray in `/tmp` has none of those and
sits in `1777`. They are different severities, and collapsing them hides the
worse one behind the more common one.

| `cls` | Location | Meaning |
|---|---|---|
| `forensic` / `rollback` / `unclassified` | `managed` | In `backupDir`, classified by §2 |
| `forensic-archive` | `external` | The second read-only copy §5 **requires**. Expected, not a deviation — mode-checked only |
| `untracked` | `external` | Any other full-DB copy outside `backups/`. No intent, no policy, no prune, no owner. **Overdue on sight** |

Each entry carries `filepath`, `location`, `mode`, `sizeBytes`, and `findings`
(permission deviations per §5, sidecars included). `findings` tests for the
actual leak — any group/other bit — rather than exact-matching a mode, so a
*stricter* mode than policy never reports as a defect.

To clear an `untracked` finding, either delete the file (with sign-off, §4) or
rename it into the convention so it classifies as `forensic-archive`.

**Scope bounds.** This is an inventory of database pre-images, not a disk-sweep
tool, and it runs on the scheduled-backup path. So: `*.db` only, at or above
50 MB (matching `find -size +50M`), SQLite magic verified, depth ≤ 3, symlinks
never followed, and an entry ceiling applied **per root** — `/tmp` holds ~19,600
entries within depth 3 on this host, so a shared budget would be eaten by `/tmp`
and never reach `_shared`, which is where the third Dec-6 pre-image was. A root
that truncates or cannot be read is named in `truncatedRoots` /
`unreadableRoots`; a short list must never look like a complete one.

**It reports, it never deletes.** Not even an expired file, not even an
untracked one. A rotation that can destroy a credential-bearing copy is a
privilege-escalation path wearing a cron job.

## 7. Monthly prune-exemption review

Recurring task. The backstop against credential-bearing database copies quietly
accumulating via well-intentioned one-off labels.

Call `listPreImageInventory()` (or read the `db_backup_exemption_overdue` audit
entries) and for every entry confirm:

- [ ] It is classified — `forensic-` or `rollback-`, not `unclassified` and not
      `untracked`.
- [ ] `forensic-` files have a second read-only copy outside `backups/`, mode
      `400`, md5 recorded.
- [ ] `rollback-` files are not past expiry, and each has an open tracking task.
- [ ] Any overdue file is escalated for sign-off, not quietly renewed. An expiry
      that passes without sign-off gets **extended on the record** — never
      allowed to lapse silently, and never auto-deleted.
- [ ] `findings` is empty for every entry — modes match §5, sidecars included.
- [ ] Every `untracked` entry is resolved: renamed into a class, or deleted with
      sign-off. Scratch is not a retention tier.
- [ ] `truncatedRoots` and `unreadableRoots` are both empty. A non-empty either
      means the inventory you just reviewed was **not** complete; fix the root
      or narrow the path-set before signing off.

Then the part the tool still cannot do for you:

- [ ] Confirm the configured `preImagePaths` still match where pre-images
      actually get parked. A new scratch location nobody added to the path-set
      is invisible, and invisible is how this defect happened the first time.
- [ ] Spot-check with `find <path> -name '*.db' -size +50M` at least once a
      quarter — the tool's own bounds (depth ≤ 3, 50 MB floor, `.db` only) are
      assumptions, and a disagreement between the two is the signal.

Growth in the exempt set is the signal to watch. Three labelled snapshots
appeared inside eight days during one remediation — two of them 26 minutes
apart, and one of them outside `backups/` where nothing was looking. Exemptions
accumulate fastest exactly when everyone is busy being careful.

## 8. `backups/memory-export/` and `backups/memory-deletions/`

These two live inside `backups/` but were governed by **nothing** until
2026-12-06 — the §7 monthly review only ever looked at database pre-images.
Found during that review (task `3816a3f9`): `memory-export/` had grown to
25 GB (73 files, ~74% of the whole `backups/` directory, 25x the size of the
entire exempt pre-image set §7 watches) with no prune path reaching it.

### 8.1 `memory-export/` — Supabase `neuroclaw_kb` table dump

Written by `scripts/backup-memory-supabase.ts`, scheduled daily via
`neuroclaw-memory-backup.timer` (systemd, 04:30). **Still needed, not a
migration leftover**: long-term memory lives on a separate self-hosted
Supabase reachable only over HTTPS/PostgREST, so this is the *only* local,
independently-controlled copy of `memory_index` / `memory_entities` /
`memory_relationships` — there is no `pg_dump` access from this host.

**Retention horizon** (named constant, keep this doc and the script's
comment in sync): `MEMORY_BACKUP_KEEP` in the script — default **14**
manifested snapshots (~2 weeks of daily point-in-time copies). A snapshot is
"manifested" only once every table in it dumped successfully; rotation is
keyed off `manifest-*.json` files, never off raw `.ndjson.gz` presence alone.

**Root cause of the 25 GB (fixed 2026-12-06):** nightly runs had been failing
since ~2026-11-21 — `journalctl -u neuroclaw-memory-backup.service` shows a
mix of the systemd `TimeoutStartSec=1800` wall and Postgres
`canceling statement due to statement timeout`, both driven by the same
cause: `memory_index` (now ~90k rows, ~19.5 KB/row with its 1536-d embedding)
outgrew `.range(from, to)` **OFFSET** pagination. An OFFSET page costs
`O(offset)` to serve, so a full-table dump cost `O(rows²)` and got slower
every single day the table grew — not an anomaly, a trend. The old
`rotate()` was correct but ran only *after* a successful manifest write, so
every failed night (nearly every night, by the end) skipped pruning
entirely. The code was never broken; it was simply never reached.

Fixed by, in `scripts/backup-memory-supabase.ts`:
1. **Keyset pagination** (`WHERE id > lastId` instead of `OFFSET`) — `O(rows)`
   total via the existing primary-key index, independent of table size.
2. **Atomic write**: each table streams to `<file>.part`, renamed to the
   final name only on success. A killed/errored run can never leave a
   truncated file sitting under a name that looks finished.
3. **Trailing-median floor**: a table coming back at under 50% of the median
   row count of its last 7 manifests is treated as suspect and refused —
   covers a response that completes without erroring but comes back short.
4. **Retention runs in a `finally`**, unconditionally — including an orphan
   sweep for `*.ndjson.gz` / `*.part` files that have no manifest to ever
   claim them (exactly what the 25 GB was mostly made of) and are older than
   `ORPHAN_GRACE_HOURS` (6h, well clear of an in-flight run).

`TimeoutStartSec` was also raised 1800→3600s on the unit as defense-in-depth;
it is not the fix, the pagination change is.

### 8.1.1 The 2026-12-03 / 2026-12-04 size anomaly, explained

`memory_index-2026-12-03*.ndjson.gz` (27 MB, ~2% of normal) and the
2026-12-04 file (523 MB, ~38% of normal) are **not** a content change — they
are truncated partial dumps from runs systemd killed mid-stream, confirmed by
the journal:

```
Dec 03 04:34:16  memory backup → ... (ts=...)
Dec 03 04:35:09  ❌ memory backup failed: memory_index: canceling statement due to statement timeout
Dec 04 04:32:10  memory backup → ... (ts=...)
Dec 04 04:45:09  ❌ memory backup failed: memory_index: canceling statement due to statement timeout
```

No manifest exists for either date — the run never got that far. Before the
2026-12-06 fix, a failed `dumpTable()` left whatever bytes the stream had
already flushed sitting under the **final** filename (no temp/rename step),
so a truncated file was visually indistinguishable from a complete one. The
atomic-write fix in §8.1 makes this structurally impossible going forward: a
truncated dump now stays a `.part` file, never the trusted final name.

### 8.2 `memory-deletions/` — pre-delete archive, deliberately unretained

Written by `archiveForDelete()` (`src/memory/memory-archive.ts`) before every
`DELETE FROM memory_index` the dream-dedupe/prune cycle issues. **Decision:
no retention sweep — by design, not by omission.** The module's own header
argues this explicitly: the files *are* the recovery path for an
unrecoverable, silent failure mode (a wrongly-deleted memory), at a measured
cost of ~250 KB/night (~90 MB/year) — several orders of magnitude below
`memory-export/`'s growth. Measured 2026-12-06: 22 MB total after 2+ months.
This is not the directory the 25 GB finding is about, and it should stay
exempt from any count/age-based prune. If its growth rate ever changes by an
order of magnitude, that is a sign the dedupe/prune cycle itself regressed —
investigate the cycle, not the archive.

`memory-deletions/manifests/` (8.8 MB) is a separate, smaller artifact
written by `scripts/backfill-exempt-tier-dedup.ts` for one-off backfill runs;
same reasoning applies — not a growth risk at this scale.

### 8.3 Coordination

Task `1a6a1144` item 4 extends `listExemptBackups()`/`listPreImageInventory()`
to classify `memory-export/` and `memory-deletions/` as named subdirectories
in the monthly §7 inventory, rather than leaving them outside every
checklist as they were found. This section is the retention policy that
inventory work should classify against — keep them in sync.

## 9. Changelog

- **2026-12-06** — §8 added. `memory-export/` had grown to 25 GB with no
  prune path reaching it (nightly export job failing since ~2026-11-21,
  `rotate()` gated on a manifest that was never written). Fixed in
  `scripts/backup-memory-supabase.ts`: keyset pagination (root cause —
  OFFSET pagination had gone `O(rows²)`), atomic `.part` → rename, a
  trailing-median row-count floor, and unconditional retention (rotation +
  orphan sweep) in a `finally`. `memory-deletions/` reviewed and confirmed
  intentionally unretained (§8.2) — not part of this growth problem.
- **2026-12-06** — Convention introduced. `SCHEDULED_BACKUP_RE` moved behind
  `classifyBackup()`; `forensic-` gets the indefinite exemption, `rollback-` a
  bounded one, `unclassified` is reported as a deviation. Added
  `listExemptBackups()` / `reportExemptBackups()` and this runbook.
- **2026-12-06** — Expiry parsing fixed to read filename timestamps as **UTC**.
  `generateBackupFilename()` uses `toISOString()`, so parsing as local time
  skewed every expiry by the host offset (8h, PST). The bug was fail-safe —
  it always skewed toward *later* expiry, never earlier — but it masked true
  deadlines, so it needed fixing regardless of which way it leaned.
- **2026-12-06** — `listExemptBackups()` replaced by `listPreImageInventory()`
  over a configurable **path-set** (`preImagePaths`, default `/tmp` +
  `/home/nclaw-workspaces`). Out-of-tree copies classify as `untracked`
  (overdue on sight) or `forensic-archive` (policy-required, mode-checked only)
  rather than collapsing into `unclassified` next to a mislabelled file in a
  `700` directory. Entries gained `filepath`, `location`, `mode`, `sizeBytes`
  and `findings`; the scan reports `truncatedRoots` / `unreadableRoots` so a
  short list cannot pass as a complete one. Entry budget is **per root** — a
  shared one was consumed by `/tmp` (~19,600 entries at depth 3) and never
  reached `_shared`. `createPreImage()` added as the sanctioned way to take a
  labelled pre-image; `performBackup()` and it both set the mode on the inode
  before writing and harden sidecars, removing the dependency on the process
  umask. Still no auto-delete, anywhere.
  Covered by `npm run test:preimage-inventory` (11 cases).
- **2026-12-06** — Found by the first live run of the widened inventory:
  `/tmp/ikaros-alfred-dump.db` had been tightened to `600` that morning but its
  `-wal` (8,272 B, non-empty) and `-shm` were still `644` in a `1777` directory.
  The instance was fixed, the class was not — the §5 "audit the whole directory"
  rule now has code behind it. Corrected to `600`, md5 verified unchanged; the
  WAL scanned clean for `glpat-` / `nsapi_` / `sk-` shapes (0 matches).
- **2026-12-06** — §5 corrected: in-place `forensic` copies are `400`, not
  `600`. Permission drift found to be a class defect across four hand-created
  artifacts. §6 added after two world-readable full-DB copies turned up in
  `/tmp` outside any retention policy.

Growth in the exempt set is the signal to watch. Three labelled snapshots
appeared inside eight days during one remediation — two of them 26 minutes
apart. Exemptions accumulate fastest exactly when everyone is busy being
careful.

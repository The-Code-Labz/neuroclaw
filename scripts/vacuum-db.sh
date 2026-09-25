#!/usr/bin/env bash
#
# vacuum-db.sh — reclaim freelist pages from neuroclaw.db safely.
#
# WHY THIS STOPS THE SERVICE FIRST
# --------------------------------
# VACUUM needs an exclusive lock for the whole rebuild (~10s on a 2.7GB file).
# db.ts sets `busy_timeout = 5000`, so a write during that window does NOT queue
# — it hard-fails with SQLITE_BUSY. Measured live load is ~115 jobs/min, so an
# in-place VACUUM against the running service would error roughly 20 jobs.
# Quiescing first turns a 10s burst of write failures into 10s of ordinary
# downtime, which the job queue already tolerates.
#
# auto_vacuum is 0 on this database, so freed pages are never returned to the
# filesystem on their own. They are also copied into every nightly backup, so
# the waste is multiplied by the retention count.
#
# WHY "VACUUM INTO" AND NOT A PLAIN "VACUUM"
# ------------------------------------------
# A plain VACUUM rewrites the original file in place, so verification can only
# happen after the only copy has already been replaced — and a hard link is NOT
# a rollback, because both names share one inode that VACUUM mutates.
# VACUUM INTO builds a brand-new file and leaves the original untouched, so the
# integrity and row-count checks run BEFORE anything is committed. Promotion is
# a single atomic rename. Rollback is simply deleting the temp file.
#
# Usage:  ./scripts/vacuum-db.sh [--dry-run]
#
set -euo pipefail

DB="${DB_PATH:-/home/neuroclaw-v1/neuroclaw.db}"
SERVICE="neuroclaw-dashboard.service"
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

log() { echo "[vacuum-db] $*"; }
die() { echo "[vacuum-db] FATAL: $*" >&2; exit 1; }

counts_of() {
  sqlite3 "$1" "
    SELECT (SELECT COUNT(*) FROM agents)   || '|' ||
           (SELECT COUNT(*) FROM sessions) || '|' ||
           (SELECT COUNT(*) FROM tasks)    || '|' ||
           (SELECT COUNT(*) FROM messages);"
}

# --- guards ---------------------------------------------------------------
[[ -f "$DB" ]] || die "database not found: $DB"
command -v sqlite3 >/dev/null || die "sqlite3 not installed"

size_before=$(stat -c %s "$DB")
(( size_before > 1048576 )) || die "refusing: $DB is only ${size_before}B — wrong target?"

# Integrity is checked before anything else reads the file, so a damaged or
# non-database target is refused with a clear reason rather than surfacing a
# raw sqlite3 parse error from whichever pragma happened to run first.
sqlite3 "$DB" "PRAGMA quick_check;" 2>/dev/null | grep -qx ok \
  || die "$DB is not a readable, intact SQLite database — fix that first, do not vacuum"

freelist=$(sqlite3 "$DB" "SELECT * FROM pragma_freelist_count();")
pagesize=$(sqlite3 "$DB" "SELECT * FROM pragma_page_size();")
log "target: $DB ($(numfmt --to=iec "$size_before"))"
log "freelist: ${freelist} pages = $(numfmt --to=iec $(( freelist * pagesize ))) reclaimable"

# Free space must cover a full second copy.
avail=$(df --output=avail -B1 "$(dirname "$DB")" | tail -1)
(( avail > size_before + 1073741824 )) \
  || die "insufficient free space: need $(numfmt --to=iec $(( size_before + 1073741824 ))), have $(numfmt --to=iec "$avail")"

tmp="${DB}.vacuum.tmp"
rm -f "$tmp"

# --- dry run --------------------------------------------------------------
if (( DRY_RUN )); then
  log "--dry-run: building compacted copy (original untouched, service left running)"
  start=$(date +%s)
  sqlite3 "$DB" "VACUUM INTO '$tmp';"
  log "VACUUM INTO took $(( $(date +%s) - start ))s"
  sqlite3 "$tmp" "PRAGMA quick_check;" | grep -qx ok || { rm -f "$tmp"; die "probe failed integrity"; }
  log "would shrink: $(numfmt --to=iec "$size_before") -> $(numfmt --to=iec "$(stat -c %s "$tmp")")"
  rm -f "$tmp"
  log "dry-run OK — no changes made"
  exit 0
fi

# --- quiesce --------------------------------------------------------------
# (integrity was already verified above, before any other read touched the file)
was_active=0
if systemctl is-active --quiet "$SERVICE"; then
  was_active=1
  log "stopping $SERVICE (writes must not race the copy)"
  systemctl stop "$SERVICE"
fi

# Always bring the service back and never leave a temp file behind.
cleanup() {
  rm -f "$tmp"
  if (( was_active )) && ! systemctl is-active --quiet "$SERVICE"; then
    log "restarting $SERVICE"
    systemctl start "$SERVICE" || echo "[vacuum-db] WARNING: failed to restart $SERVICE" >&2
  fi
}
trap cleanup EXIT

# Counts are read AFTER quiescing so they cannot drift under us mid-run.
counts_before=$(counts_of "$DB")
log "counts (agents|sessions|tasks|messages): $counts_before"

# --- build compacted copy (original still untouched) ----------------------
log "building compacted copy..."
start=$(date +%s)
sqlite3 "$DB" "VACUUM INTO '$tmp';"
log "compaction completed in $(( $(date +%s) - start ))s"

# --- verify the COPY before committing to it ------------------------------
sqlite3 "$tmp" "PRAGMA quick_check;" | grep -qx ok \
  || die "compacted copy failed integrity — original untouched, nothing promoted"

counts_after=$(counts_of "$tmp")
[[ "$counts_before" == "$counts_after" ]] \
  || die "row mismatch before=$counts_before after=$counts_after — original untouched, nothing promoted"

size_after=$(stat -c %s "$tmp")
log "verified copy: counts match, integrity ok, $(numfmt --to=iec "$size_after")"

# --- promote (atomic) -----------------------------------------------------
# The service is stopped, so the WAL has been checkpointed and the copy is
# fully self-contained. Stale -wal/-shm MUST go: SQLite would otherwise try to
# replay the old WAL against the new file.
mv -f "$tmp" "$DB"
rm -f "${DB}-wal" "${DB}-shm"
log "promoted compacted database; stale -wal/-shm removed"

sqlite3 "$DB" "PRAGMA quick_check;" | grep -qx ok || die "post-promotion integrity check failed"

log "size: $(numfmt --to=iec "$size_before") -> $(numfmt --to=iec "$size_after") (freed $(numfmt --to=iec $(( size_before - size_after ))))"
log "done"

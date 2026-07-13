#!/usr/bin/env bash
# backup-minio-archive.sh — nightly disaster-recovery copy of the NeuroArchive bucket.
#
# NeuroArchive MinIO is REMOTE (not hosted on this box). This script pulls the
# current scoped credentials live from the broker (Infisical) via
# scripts/fetch-minio-broker-creds.ts — it never reads local root creds or talks
# to localhost. That was the old (decommissioned) local-MinIO design; see
# infra/minio/README.md for why it was retired.
#
# Two-layer backup story:
#   1. Bucket VERSIONING (live, on the remote) → recovers accidental overwrite/delete.
#   2. This script (off-box, onto this host)   → recovers total loss of the remote bucket.
#
# Mirrors the current object set of the remote archive bucket into a plain
# filesystem tree under backups/minio-archive/mirror/ (object-consistent,
# browsable, rsync-able elsewhere). Run by neuroclaw-minio-backup.timer.
# Idempotent + incremental (only changed objects).
set -euo pipefail

REPO_DIR="/home/neuroclaw-v1"
DEST="${REPO_DIR}/backups/minio-archive/mirror"
MC_IMAGE="minio/mc:RELEASE.2025-04-08T15-39-49Z"

# Pull live creds from the broker (read-only; never writes, never hardcodes an endpoint).
eval "$(cd "${REPO_DIR}" && npx tsx scripts/fetch-minio-broker-creds.ts)"

: "${MINIO_ENDPOINT:?fetch-minio-broker-creds.ts did not set MINIO_ENDPOINT}"
: "${MINIO_ACCESS_KEY:?fetch-minio-broker-creds.ts did not set MINIO_ACCESS_KEY}"
: "${MINIO_SECRET_KEY:?fetch-minio-broker-creds.ts did not set MINIO_SECRET_KEY}"
: "${MINIO_BUCKET_NAME:?fetch-minio-broker-creds.ts did not set MINIO_BUCKET_NAME}"

mkdir -p "${DEST}"

echo "[minio-backup] $(date -u +%FT%TZ) mirroring remote ${MINIO_BUCKET_NAME} -> ${DEST}"
docker run --rm \
  -v "${DEST}:/backup" \
  --entrypoint /bin/sh "${MC_IMAGE}" -c "
    mc alias set remote '${MINIO_ENDPOINT}' '${MINIO_ACCESS_KEY}' '${MINIO_SECRET_KEY}' >/dev/null
    mc mirror --overwrite remote/${MINIO_BUCKET_NAME} /backup
  "

BYTES=$(du -sh "${DEST}" 2>/dev/null | cut -f1 || echo '?')
echo "[minio-backup] $(date -u +%FT%TZ) done — mirror size: ${BYTES}"

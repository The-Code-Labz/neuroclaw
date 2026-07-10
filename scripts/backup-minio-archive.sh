#!/usr/bin/env bash
# backup-minio-archive.sh — nightly disaster-recovery copy of the NeuroArchive bucket.
#
# Two-layer backup story:
#   1. Bucket VERSIONING (live, in-volume) → recovers accidental overwrite/delete.
#   2. This script (off-volume)            → recovers total disk/volume loss.
#
# Mirrors the current object set of neuroclaw-archive into a plain filesystem tree
# under backups/minio-archive/mirror/ (object-consistent, browsable, rsync-able offsite).
# Run by neuroclaw-minio-backup.timer. Idempotent + incremental (only changed objects).
set -euo pipefail

INFRA_DIR="/home/neuroclaw-v1/infra/minio"
DEST="/home/neuroclaw-v1/backups/minio-archive/mirror"
MC_IMAGE="minio/mc:RELEASE.2025-04-08T15-39-49Z"

# shellcheck disable=SC1091
set -a; . "${INFRA_DIR}/.env"; set +a
mkdir -p "${DEST}"

echo "[minio-backup] $(date -u +%FT%TZ) mirroring ${ARCHIVE_BUCKET} -> ${DEST}"
docker run --rm --network host \
  -v "${DEST}:/backup" \
  --entrypoint /bin/sh "${MC_IMAGE}" -c "
    mc alias set local http://127.0.0.1:9000 '${MINIO_ROOT_USER}' '${MINIO_ROOT_PASSWORD}' >/dev/null
    mc mirror --overwrite local/${ARCHIVE_BUCKET} /backup
  "

BYTES=$(du -sh "${DEST}" 2>/dev/null | cut -f1 || echo '?')
echo "[minio-backup] $(date -u +%FT%TZ) done — mirror size: ${BYTES}"

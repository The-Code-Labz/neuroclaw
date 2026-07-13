/**
 * scripts/push-minio-secrets.ts — RETIRED.
 *
 * This script used to provision broker secrets for a LOCAL `nc-minio` container
 * (infra/minio/docker-compose.yml) and — critically — it hardcoded
 * `SHARED_MINIO_ENDPOINT: 'http://127.0.0.1:9000'` unconditionally on every run.
 *
 * NeuroArchive MinIO is NOT hosted on this box. It runs on a remote server; the
 * canonical connection details already live in the broker as
 * SHARED_MINIO_ENDPOINT / SHARED_MINIO_ACCESS_KEY / SHARED_MINIO_SECRET_KEY /
 * SHARED_MINIO_BUCKET_NAME (see src/broker/bootstrap.ts SECRET_REGISTRY).
 *
 * Running this script would silently overwrite the correct remote endpoint back
 * to loopback and break archive-store.ts for every agent until someone noticed —
 * this happened twice. The local infra/minio/ stack has been decommissioned
 * (see infra/minio/README.md), so there is nothing left for this script to read
 * or push. It is kept only as a guard rail / historical marker — it refuses to
 * run rather than silently doing nothing.
 *
 * If NeuroArchive MinIO connection details ever legitimately need to change,
 * update the SHARED_MINIO_* secrets directly in the broker (Infisical UI/API)
 * with the real remote values. Do NOT reintroduce a script that hardcodes an
 * endpoint value.
 */

console.error(
  '✗ push-minio-secrets.ts is retired. Local MinIO infra has been decommissioned; ' +
  'NeuroArchive now uses the remote instance exclusively via SHARED_MINIO_* broker ' +
  'secrets, which are already correct. This script no longer does anything — see ' +
  'the file header for why. Update broker secret values directly if they ever need ' +
  'to change.',
);
process.exit(1);

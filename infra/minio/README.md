# NeuroArchive — MinIO infra runbook

Provisioned by **Oracle** on 2026-07-09 per `.planning/specs/2026-07-09-minio-archive-storage.md`.
This is the **infrastructure** half (spec §3 "Oracle owns"). App-layer build is Jarvis's (spec §4–§6).

## What's running

| Item | Value |
|---|---|
| Container | `nc-minio` (`minio/minio:RELEASE.2025-04-22T22-12-26Z-cpuv1`), `restart: unless-stopped` |
| Compose | `/home/neuroclaw-v1/infra/minio/docker-compose.yml` |
| S3 API | `http://127.0.0.1:9000` (**loopback only**) |
| Console | `http://127.0.0.1:9090` (loopback only — SSH-tunnel to reach: `ssh -L 9090:127.0.0.1:9090 <host>`) |
| Data volume | `./minio-data` (persistent bind mount under `/home`) |
| Bucket | `neuroclaw-archive` — **versioning ENABLED** |
| Scoped IAM user | `ncarchive…` → policy `neuroclaw-archive-rw` (only this bucket; verified denied elsewhere) |

## Network posture — why loopback, not Traefik/TLS

The spec said "behind Traefik/TLS". **This box has no Traefik**, and every sidecar
(`pa-*`, `nc-*`) is bound to `127.0.0.1` — the NeuroClaw app is a **host process** that
reaches them over localhost. So the spec's real requirement — *"private-network-only, NOT
publicly exposed"* — is met by loopback-binding. TLS on a loopback hop adds nothing and would
require exposing MinIO publicly to be meaningful, which the spec forbids. **Decision: bind to
`127.0.0.1`.** If MinIO is ever moved off-box, front it with Traefik + a real cert (label
scaffold is in the git history of the lina-template).

## Credentials

- **Root creds** (`MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`): live **only** in
  `infra/minio/.env` (chmod 600, git-ignored). Never pushed to the broker.
- **Scoped creds** (bucket-limited) pushed to the broker (Infisical) as:
  - `SHARED_MINIO_ENDPOINT`  = `http://127.0.0.1:9000`
  - `SHARED_MINIO_ACCESS_KEY`
  - `SHARED_MINIO_SECRET_KEY`
  - `SHARED_MINIO_BUCKET_NAME` = `neuroclaw-archive`

  > **Jarvis:** the `SECRET_REGISTRY` entry in `src/broker/bootstrap.ts` must include
  > `SHARED_MINIO_*` in `brokerNames` (the spec §5 draft already lists it as the 2nd candidate,
  > e.g. `['MINIO_ENDPOINT','SHARED_MINIO_ENDPOINT']`). Values are already live in the broker.
  > S3 client must set **`forcePathStyle: true`** and `region: 'us-east-1'` (placeholder).

## Backup story (spec §3.6 — required before "long-term")

**Two layers:**
1. **Bucket versioning (live, in-volume)** — recovers accidental overwrite/delete. A delete
   leaves a recoverable delete-marker; prior versions stay retrievable. *This is the primary
   "stays consistent long-term" guarantee.*
2. **Nightly off-volume DR mirror** — `scripts/backup-minio-archive.sh`, run by
   `neuroclaw-minio-backup.timer` daily at **05:00** (staggered after the 04:30 memory backup).
   `mc mirror` → `backups/minio-archive/mirror/` (object-consistent, browsable, rsync-able offsite).

**Next hardening (not blocking v1):** rsync `backups/minio-archive/mirror/` to an off-box target
for true offsite DR, and/or a second MinIO replica target.

## Operations

```bash
# status / logs
docker ps --filter name=nc-minio
docker logs nc-minio --tail 50

# restart / recreate (data survives — bind mount)
cd /home/neuroclaw-v1/infra/minio && docker compose up -d

# run a backup on demand
/home/neuroclaw-v1/scripts/backup-minio-archive.sh

# re-push broker secrets (idempotent)
npx tsx scripts/push-minio-secrets.ts
```

## Acceptance criteria (spec §8.1 — Oracle's slice) — DONE

- [x] MinIO container running, private-network-only (loopback)
- [x] Versioned bucket `neuroclaw-archive`
- [x] Scoped credentials (not root) — least-privilege verified (foreign-bucket create denied)
- [x] 4 secrets in broker
- [x] Backup cadence decided + documented + timer live + dry-run passed

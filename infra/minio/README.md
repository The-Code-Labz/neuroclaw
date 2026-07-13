# NeuroArchive — MinIO infra runbook

**STATUS: local infra DECOMMISSIONED 2026-07-11.** NeuroArchive MinIO is now used
**exclusively via the remote instance** — nothing MinIO-related runs on this box.

## Why

This directory originally stood up a local `nc-minio` container (loopback-bound,
`docker-compose.yml`) on 2026-07-09. That was a mistake — the user had already
specified MinIO would be hosted on a **separate remote server**, and the broker
secrets (`SHARED_MINIO_*`) were provisioned to point at that remote instance from
the start. The local container's existence, plus a provisioning script
(`scripts/push-minio-secrets.ts`, now retired) that hardcoded
`SHARED_MINIO_ENDPOINT: 'http://127.0.0.1:9000'` on every run, meant the correct
remote broker value kept getting silently reverted to loopback every time that
script executed — breaking `archive-store.ts` for every agent until someone
noticed. This happened at least twice (2026-07-10, 2026-07-11).

Root cause is now fully closed:
- Local container: never running (confirmed via `docker ps -a`, was already
  absent before this cleanup).
- `docker-compose.yml`: removed. Nothing here to `up -d` anymore.
- `.env` (local root creds): removed — no local instance to authenticate.
- `archive-policy.json` / `neuroclaw-policy.json`: removed — IAM policy for a
  container that doesn't run here.
- `minio-data/`: removed (was ~528K of empty bucket metadata; the bucket had
  0 `archive_items` rows — nothing lost).
- `scripts/push-minio-secrets.ts`: retired — refuses to run, explains why in
  its header. **Never reintroduce a script that hardcodes a MinIO endpoint.**
- `scripts/backup-minio-archive.sh`: rewritten to pull live scoped credentials
  from the broker (via `scripts/fetch-minio-broker-creds.ts`, read-only) and
  mirror the **remote** bucket — no local root creds, no `127.0.0.1` anywhere.

## Current architecture

| Item | Value |
|---|---|
| Host | Remote server (NOT this box) — owner-managed |
| Bucket | `neuroclaw` (versioning enabled) |
| Connection | Broker secrets only: `SHARED_MINIO_ENDPOINT`, `SHARED_MINIO_ACCESS_KEY`, `SHARED_MINIO_SECRET_KEY`, `SHARED_MINIO_BUCKET_NAME` (Infisical) |
| App code | `src/system/archive-store.ts` — reads `MINIO_ENDPOINT` / `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` / `MINIO_BUCKET_NAME` from `process.env`, populated at boot by the broker (`SECRET_REGISTRY` in `src/broker/bootstrap.ts`, lines mapping `SHARED_MINIO_*` → `MINIO_*`). This code was already correct and needed **no changes**. |
| forcePathStyle | `true` (required — set in `archive-store.ts`) |

**Rule going forward: broker secret values are the single source of truth for
the MinIO endpoint/creds. No script, container, or `.env` file on this box
should ever define or override them. If the endpoint ever needs to change,
update the `SHARED_MINIO_*` secret values directly in Infisical.**

## Backup story (unchanged in intent, now remote-sourced)

**Two layers:**
1. **Bucket versioning (live, on the remote)** — recovers accidental
   overwrite/delete. This is the primary "stays consistent long-term"
   guarantee.
2. **Nightly off-box DR mirror onto this host** —
   `scripts/backup-minio-archive.sh`, run by `neuroclaw-minio-backup.timer`
   daily at **05:00**. Fetches live creds from the broker at run time, then
   `mc mirror` → `backups/minio-archive/mirror/` (object-consistent,
   browsable, rsync-able elsewhere).

## Operations

```bash
# run a backup on demand (fetches creds from broker itself, no local setup needed)
/home/neuroclaw-v1/scripts/backup-minio-archive.sh

# sanity-check the app can currently see MinIO
node -e "require('./src/system/archive-store.ts')" 2>&1 | head -5   # or just call archiveEnabled()

# view current broker secret metadata (values are never printed to you)
# — see the dashboard Secrets tab, or ask Asagi to check with secrets_list
```

## History

- 2026-07-09 — local `nc-minio` stood up (mistake — see "Why" above).
- 2026-07-10 — bucket renamed `neuroclaw-archive` → `neuroclaw` on the (still
  wrongly-local-pointed) instance.
- 2026-07-10/11 — endpoint-revert bug diagnosed twice, traced to
  `push-minio-secrets.ts`'s hardcoded loopback value.
- 2026-07-11 — local infra fully decommissioned. Broker `SHARED_MINIO_ENDPOINT`
  confirmed correctly pointing at the remote host. `archive-store.ts` unchanged
  (it never had the bug — it always read from the broker-populated env).

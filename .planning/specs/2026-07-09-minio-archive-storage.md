# NeuroArchive — MinIO Long-Term Asset Archive

**Author:** A.S.A.G.I. (spec) · Owner: Oracle (infra) → Jarvis (build) · Date: 2026-07-09
**Status:** DRAFT — pending Oracle infra provisioning + Jarvis build

---

## 1. Problem

NeuroClaw already has one object-storage surface: **Media gallery** (`src/system/media-store.ts`),
backed by Cloudflare R2, table `agent_media`. It exists to let the human *watch/hear whatever an
agent just generated* — it is an **ephemeral output stream**, not a library. Nothing about it
implies "keep this forever" or "reuse this in ten other projects."

Content production (video, images, code assets) now needs the opposite primitive:

> A single, durable, **reusable** store for large files we deliberately want to keep — b-roll,
> stock/reference footage, brand assets, reusable image sets, code snippets/templates, and other
> "pull this back out next month" material. Consistency and long-term availability matter more
> than throughput or generation-pipeline convenience.

This must **not** be bolted onto the Media gallery (different lifecycle, different UX, different
retention guarantees) and should **not** point straight at Google Drive (rate limits/quotas bite at
scale — already decided against for hot paths, see *NeuroClaw storage architecture decision* and
*DriveVault Gateway* memory notes). It slots into the tiered plan as a new tier:

| Tier | Backend | Role | Status |
|---|---|---|---|
| Hot/generated | Cloudflare R2 | Media gallery — ephemeral agent output | ✅ LIVE |
| Cold/artifacts | Backblaze B2 | PDFs, artifacts | per prior decision |
| Archive/reuse | **MinIO (self-hosted)** | **NEW — this spec** | 🔜 to build |
| Human mirror | Google Drive | Browse-only mirror (future, parked project) | parked |

## 2. Reality check (verified before writing this spec)

- `docker ps -a` on the app box shows **no MinIO container running**. The "decided to use MinIO"
  memory entry was a decision, not a deployment — infra has to be stood up from scratch.
- A MinIO Docker Compose template already exists at `/tmp/lina-templates/MinIO/compose/` (Dokploy
  template library) — usable as a starting point, not a running service.
- Existing pattern to clone: `src/system/media-store.ts` (S3Client + presigned URLs + SQLite index
  table + CRUD) and its tool pair `register_media` / `list_media` in `src/tools/registry.ts`
  (`src/tools/schemas.ts` for zod shapes). Broker secret wiring convention lives in
  `src/broker/bootstrap.ts` (`SECRET_REGISTRY` array, `brokerNames` → `envVar`).
- No `MINIO_*` broker secrets exist yet — must be added.

## 3. Scope split

### Oracle owns (infrastructure)
1. Stand up a MinIO container (Docker Compose, based on the lina-template) on the appropriate
   host, with a persistent volume (not ephemeral — this is the whole point of the tier).
2. Put it behind Traefik/reverse proxy with TLS, consistent with existing infra patterns (private
   network, `network_mode` or internal Docker network — **not** publicly exposed; NeuroClaw talks
   to it over the private network or an authenticated HTTPS endpoint).
3. Create a dedicated bucket, e.g. `neuroclaw-archive`, and a scoped access key/secret (IAM policy
   limited to that bucket — do not reuse root MinIO credentials).
4. **Enable bucket versioning** on the archive bucket (MinIO supports S3-style versioning) — this
   is the actual "stay consistent long-term" guarantee: accidental overwrite/delete is recoverable.
5. Push the four resulting values into the broker under new secret names (see §5) so Jarvis's code
   never touches raw credentials.
6. Decide and document the backup story for the underlying volume (snapshot/rsync cadence) —
   out of scope for the app-layer build but must exist before this is called "long-term".

### Jarvis owns (application integration)
Everything in `src/`: DB table, storage module, tools, dashboard surface. Detailed in §4–§6.
**Ask Asagi directly if you need help with the MinIO/S3 client API, presigned URL semantics, or
anything in the existing `media-store.ts` pattern** — don't reverse-engineer it solo.

## 4. Data model

New table `archive_items` (mirrors `agent_media`'s shape, extended for reuse/search):

```sql
CREATE TABLE IF NOT EXISTS archive_items (
  id            TEXT PRIMARY KEY,
  category      TEXT NOT NULL DEFAULT 'other'
                CHECK(category IN ('video','image','audio','broll','code','document','other')),
  title         TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  tags          TEXT NOT NULL DEFAULT '[]',   -- JSON array, e.g. ["b-roll","city","night"]
  object_key    TEXT NOT NULL,                -- key within the MinIO archive bucket
  mime_type     TEXT NOT NULL DEFAULT 'application/octet-stream',
  size          INTEGER NOT NULL DEFAULT 0,   -- bytes
  checksum_sha256 TEXT NOT NULL DEFAULT '',   -- integrity check on ingest + on-demand re-verify
  source_tool   TEXT NOT NULL DEFAULT '',
  author        TEXT NOT NULL DEFAULT 'agent',
  agent_id      TEXT REFERENCES agents(id),
  session_id    TEXT,
  pinned        INTEGER NOT NULL DEFAULT 0,   -- pin important/frequently-reused items to the top
  archived      INTEGER NOT NULL DEFAULT 0,   -- soft-delete flag, same convention as agent_media
  created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_used_at  TEXT                          -- bump on every fetch/download — surfaces "actually reused" items
);

CREATE INDEX IF NOT EXISTS idx_archive_recent   ON archive_items(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_archive_category ON archive_items(category);
CREATE INDEX IF NOT EXISTS idx_archive_archived ON archive_items(archived);
```

Object key convention (mirrors media-store): `archive/<category>/<id>.<ext>`.

## 5. Broker secrets (new — add to `src/broker/bootstrap.ts` SECRET_REGISTRY)

```ts
// ── MinIO (NeuroArchive — long-term reusable asset store). Self-hosted,
// S3-compatible. Requires forcePathStyle:true (MinIO, unlike R2/AWS, needs
// path-style addressing unless a wildcard DNS/virtual-host setup exists).
{ brokerNames: ['MINIO_ENDPOINT',    'SHARED_MINIO_ENDPOINT'],    envVar: 'MINIO_ENDPOINT' },
{ brokerNames: ['MINIO_ACCESS_KEY',  'SHARED_MINIO_ACCESS_KEY'],  envVar: 'MINIO_ACCESS_KEY' },
{ brokerNames: ['MINIO_SECRET_KEY',  'SHARED_MINIO_SECRET_KEY'],  envVar: 'MINIO_SECRET_KEY' },
{ brokerNames: ['MINIO_BUCKET_NAME', 'SHARED_MINIO_BUCKET_NAME'], envVar: 'MINIO_BUCKET_NAME' },
```

These four are **Oracle's deliverable** — Jarvis's code should assume they exist once infra is up
and fail closed (mirroring `mediaEnabled()`) if they don't.

## 6. Application module — `src/system/archive-store.ts`

Clone `media-store.ts` structure with these deltas:

- `S3Client` config needs `endpoint: env('MINIO_ENDPOINT')`, `forcePathStyle: true`, region can be
  a static placeholder (`'us-east-1'`) since MinIO ignores it but the SDK requires one.
- On `uploadArchiveItem`, compute `crypto.createHash('sha256')` over the bytes before `PutObjectCommand`
  and store it as `checksum_sha256` — this is the "consistency" guarantee the user asked for
  (any future `verify_archive_item` tool call can re-download and diff the hash).
- Presign TTL can be longer than Media's 1h (archive items are pulled back into workflows, not
  live-streamed) — suggest 6h, still short-lived enough to keep the bucket private.
- Add `bumpLastUsed(id)` called whenever a presigned GET or local-bytes fetch happens, to feed
  `last_used_at` (lets us later report "never reused" candidates for cleanup).

### Tools (`src/tools/registry.ts` + `schemas.ts`)

| Tool | Purpose |
|---|---|
| `register_archive` | Store a file (url or base64) into the archive with category + tags + title/description. Mirrors `register_media`. |
| `list_archive` | List archive items, filterable by category/tag, newest-first or pinned-first. |
| `search_archive` | Filter by tag/category/title substring — this is the "find that b-roll clip again" primitive; keep it simple (SQL LIKE across title/description/tags), no need for vector search in v1. |
| `get_archive_item` | Fetch one item's metadata + presigned URL. |
| `fetch_archive_bytes` | Download an archive object to a local temp path and return the path — for agents/tools that need actual bytes (e.g. video composition pulling a b-roll clip, code-gen pulling a template file), not just a browser-viewable URL. |
| `pin_archive_item` / `archive_item_delete` (soft) | Curation — pin frequently reused items, soft-delete via `archived` flag (never a hard delete without an explicit `permanent=true` flag, matching the caution in `deleteMedia`'s R2-first-then-row ordering). |

### Dashboard (optional, Phase 2 — do not block Phase 1 on this)

A simple "Archive" tab or a `kind=archive` filter added to the existing Media gallery UI
(`page-media.jsx` / `page-gallery.jsx`) showing tags, category, pinned state, and a download button.
Ship the backend + tools first; UI can follow once the human confirms the workflow is useful.

## 7. Non-goals / explicitly out of scope for v1

- **No auto-sync to Google Drive.** That's the separately parked "MinIO → Drive mirror" project —
  don't conflate the two. This spec is the archive tier itself.
- **No automatic migration** of existing Media-gallery (R2) content into the archive. Human/agent
  decides per-item what's "keep forever" material via `register_archive`.
- **No lifecycle/expiry policies.** Unlike caches or the hot Media tier, nothing in this archive
  auto-deletes. That's the entire point of the tier.
- **No vector/semantic search in v1** — tag + category + substring search is enough to start;
  revisit if the archive grows past what manual tagging can navigate.

## 8. Acceptance criteria

1. MinIO container running, private-network-only, versioned bucket, scoped credentials in broker
   (Oracle).
2. `archive_items` table created via `src/db.ts` migration block, following existing `CREATE TABLE
   IF NOT EXISTS` convention.
3. `archive-store.ts` module: upload computes + stores SHA-256, presigned GET/download both work,
   `archiveEnabled()` gates cleanly like `mediaEnabled()`.
4. All six tools registered, gated the same way `register_media`/`list_media` are gated (`gateMedia`
   pattern — reuse or clone a `gateArchive`).
5. End-to-end smoke test: register a test file → list it → search by tag → fetch bytes locally →
   soft-delete → confirm it's excluded from default `list_archive`.
6. No regression to existing Media gallery (`agent_media` untouched, separate table/module/bucket).

## 9. Open questions for Oracle/Jarvis to resolve during build

- ~~Which host runs the MinIO container — same box as the app, or a dedicated storage box?~~
  **RESOLVED 2026-07-10 (user):** MinIO is **remote** — a separate server we do not host on this
  box. This is a hard constraint, not a preference, and changes §3.2 and §6 as follows:
  - `MINIO_ENDPOINT` **must be a routable HTTPS URL** (e.g. `https://minio.example.com` or a
    private-VPN/Tailscale address), not a Docker-network hostname like `http://nc-minio:9000`.
    `new S3Client({ endpoint, forcePathStyle: true })` is unaffected code-side — this only changes
    *what value* Oracle puts into the `MINIO_ENDPOINT` broker secret.
  - The *Private loopback binding simplifies TLS* memory note **does not apply here** — that
    pattern assumes MinIO bound to `127.0.0.1` on the same host as the app. A remote MinIO crosses
    a real network boundary, so TLS must be terminated somewhere in front of it (Traefik/Caddy, or
    MinIO's own TLS certs) — Oracle must confirm the remote endpoint is HTTPS-only and not a bare
    `:9000` port reachable over plaintext.
  - Latency: presigned-URL fetches and `fetch_archive_bytes` downloads now pay real WAN/VPN RTT.
    Not a blocker for v1 (this tier is "pull it back out next month," not a hot path), but don't
    wire archive fetches into any latency-sensitive inline flow later without re-checking this.
  - Oracle: the *NeuroArchive MinIO infra provisioned* memory note references an `nc-minio`
    container already stood up (loopback-only, bind-mounted `./minio-data`, bucket
    `neuroclaw-archive` versioned) — confirm whether that's actually the remote box in question or
    a stale/different deployment, and hand Jarvis the real reachable HTTPS endpoint. Do not let the
    app default to `localhost`/`127.0.0.1` anywhere.
- Approximate expected archive size/growth — affects volume provisioning, not code.
- Should `fetch_archive_bytes` write into the same per-session workspace sandbox
  (`workspaces/<session>/_uploads/`-style convention) so it's covered by existing cleanup/exemption
  rules from *Sandbox cleanup + persistent buckets*? (Recommended: yes, write under a
  `_shared/archive-fetch/` scratch path so it isn't swept by the 5-min orphan sweeper.)

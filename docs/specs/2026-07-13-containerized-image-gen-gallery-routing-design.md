# Route containerized image-gen output into the Supabase gallery

**Date:** 2026-07-13
**Status:** Design — pending review (Asagi)
**Branch:** `agent/image-gallery-routing`

## Problem

The four browser-based image generators run as Pydantic-AI **MCP servers inside Docker
containers**. Each generates an image, writes it to `/data/outputs` **inside its own
container**, and returns a plain-text blob of the form:

```
path: /data/outputs/<uuid>.<ext>
description: <prompt>
```

`/data/outputs` is a **named Docker volume** (`pa-*-outputs`), *not* bind-mounted to the
host. The bytes physically live at `/var/lib/docker/volumes/pa-*-outputs/_data/`, invisible
at the `/data/outputs/...` path the tool reports back.

| Tool | Container | Port | Host wrapper today | Save dir (in container) |
|---|---|---|---|---|
| grok web | `pa-grok-web-agent` | 7113 | **none** (never called) | `/data/outputs` |
| grok API | `pa-grok-image-agent` | 7112 | `proxyMcpImageTool` | `/data/outputs` |
| gemini web | `pa-gemini-web-agent` | 7111 | `gemini_web_generate_image` handler | `/data/outputs/images` |
| chatgpt web | `pa-chatgpt-image-agent` | 7110 | `proxyMcpImageTool` | `/data/outputs` |

### Why the gallery flow never catches them

NeuroClaw already has the correct plumbing: a single chokepoint
`deliverAndArchive()` (`src/tools/registry.ts:477`) → `archiveGeneratedImage()`
(`src/image/image-archive.ts:49`) that (a) delivers the image inline to the user via
`send_image_to_user` and (b) uploads it to the private Supabase **`agent-images`** bucket
and records a row in the `agent_images` table — which is exactly what the Studio **Gallery**
tab reads (`GET /api/gallery` → `getGallery()` → `image-archive.ts:225`).

The direct-API tools (`voidai_image`, `abacus_image`) work because they return **base64 or
`https://` URLs**. The four containerized tools return a container-internal **file path**, and
the host-side code cannot bridge it:

- `proxyMcpImageTool` (`registry.ts:408-468`) guards on `fs.existsSync(filePath)` → **false
  on the host** → falls through, returns raw path text, **no inline delivery, no archive**.
- `gemini_web_generate_image` (`registry.ts:1223-1301`) does `fs.readFileSync(absPath)` →
  **throws** → caught → returns `{ ok:false, error:'Could not read generated image at
  /data/outputs/...' }`.
- `archiveGeneratedImage` (`image-archive.ts:67`) skips local paths by design — it only
  archives when handed **base64** or an **`https://`** URL: `if (!buf || buf.length === 0)
  return; // local-path URL / no bytes → skip silently`.

Net effect: images from these four tools are **neither delivered inline nor added to the
gallery** — they accumulate orphaned inside the container volumes. `grok_web` (7113) has no
host wrapper at all, so it is a running container NeuroClaw never invokes.

## Goal

Every image these four MCP tools produce should flow through the **existing** Supabase
gallery chokepoint — delivered inline to the user and visible in the Studio Gallery tab with
correct prompt/agent metadata — with zero new storage system introduced. Plus a one-time
backfill of the images already orphaned in the volumes.

Non-goals: no new storage backend (Supabase `agent-images` is the target, consistent with
every other image tool); no change to the Gallery UI, `agent_images` schema, or
`archiveGeneratedImage` internals; no MinIO/R2 involvement.

## Approach

### Decision: cross the container boundary with base64 (Approach A)

The root cause is a transport problem — the bytes are stuck inside the container. Options
considered:

- **A. Return the bytes as base64 (chosen).** Each MCP agent appends the image's base64 to
  its returned blob; each host wrapper prefers that base64 and feeds it to the existing
  `deliverAndArchive()`. This is exactly how `voidai_image`/`abacus_image` already behave, and
  `archiveGeneratedImage` already prefers base64 — it plugs straight in. No Docker volume/mount
  surgery; works regardless of where the container runs. `gemini_web` already passes base64
  into `archiveGeneratedImage` host-side once it can read the file, so base64-as-archive-input
  is a proven path; the only new element is base64-as-transport-out-of-the-container (a larger
  string in the MCP text response).
- **B. Bind-mount `/data/outputs` to a host dir + translate the returned path host-side.**
  Rejected as primary: no Python change to the three wrapped agents, but introduces a shared
  host directory that grows unbounded and needs its own cleanup, plus a path-translation shim;
  more ops-fragile, and still needs a `grok_web` wrapper and container recreate anyway.
- **C. Agents upload to Supabase themselves.** Rejected: spreads the Supabase service key into
  four containers and bypasses the single chokepoint.

### Transport contract

Each image MCP agent's return blob gains one delimited field carrying the raw image bytes,
base64-encoded:

```
path: /data/outputs/<uuid>.<ext>
description: <prompt>
image_b64: <base64 of the image bytes>
```

- `path`/`description` are retained unchanged for backward compatibility.
- `image_b64` is the load-bearing field going forward. Host wrappers parse `image_b64:` and,
  when present, hand it to `deliverAndArchive()` as base64 (never touching the filesystem).
- Field is last in the blob (single-line base64) so a naive `image_b64:\s*(\S+)` parse is
  unambiguous and cheap.
- Mime is inferred from the file extension in `path` (fallback `image/png`), matching how the
  existing wrappers tag mime.

### Volume growth

`image_b64` makes the on-disk file non-load-bearing. To avoid unbounded volume growth, each
agent writes its temp file under an **ephemeral** dir (e.g. `/tmp` inside the container)
rather than the named `pa-*-outputs` volume, OR unlinks the file after encoding. The chosen
mechanism per agent is an implementation detail; the invariant is: **no unbounded growth of a
named volume from this path going forward.** (This does not affect the one-time backfill,
which reads the historical volume contents before any cleanup.)

### Changes

**1. MCP agents (Python — `pydantic-agents/`)**
- `grok_image_agent/agent.py`, `grok_web_agent/agent.py`, `gemini_web_agent/agent.py`,
  `chatgpt_image_agent/agent.py` (and any gpt/gemini API agent reached via
  `proxyMcpImageTool`): after producing bytes, append `image_b64: <base64>` to the returned
  text blob. Address volume growth per above.

**2. Host wrappers (`src/tools/registry.ts`) — one shared fix covers most tools**
- `proxyMcpImageTool` (408–468): parse `image_b64:` from the returned text; when present, pass
  it as `base64` to `deliverAndArchive()` and skip the `fs.existsSync`/path branch entirely.
  Retain the existing path branch as a fallback for tools not yet emitting base64. (Covers
  `gpt_image_*`, `grok_image_edit`, `grok_image_compose`, `gemini_image_generate/edit`.)
- `gemini_web_generate_image` handler (1223–1301): same — prefer `image_b64:` over
  `fs.readFileSync`.

**3. New wrapper for `grok_web` (7113)**
- Add the missing host wrapper + tool registration (mirroring the other web-image
  registrations) so `grok_web` is callable and its output archives through the same chokepoint.

**4. One-time backfill script (`scripts/`)**
- Enumerate the orphaned files under `/var/lib/docker/volumes/pa-*-outputs/_data/` (via
  `docker cp` / `docker run` reading the named volume, or direct FS read where permitted).
- For each: upload to the `agent-images` bucket and insert an `agent_images` row via the same
  `archiveGeneratedImage`/`recordAgentImage` path, `source_tool` tagged `backfill:<tool>`.
- **Idempotent:** skip files already imported (dedup on a deterministic key, e.g. original
  filename recorded in metadata), so re-runs are safe.

**5. Rollout**
- Rebuild/recreate the four containers to pick up the new agent output (`docker compose ...`
  in `pydantic-agents/`). Done from this worktree per multi-agent repo discipline — not by
  editing the shared `/home/neuroclaw-v1` deploy tree directly.

## Data flow (after)

```
MCP image tool (container)
  → returns blob incl. image_b64
  → host wrapper (registry.ts) parses image_b64
  → deliverAndArchive()                     [unchanged]
      → send_image_to_user  (inline render — now works)
      → archiveGeneratedImage()             [unchanged]
          → Supabase 'agent-images' bucket
          → recordAgentImage() → agent_images table
              → Studio Gallery tab (GET /api/gallery)
```

## Error handling

- Archive stays **fire-and-forget / never-throws** (`archiveGeneratedImage` contract
  preserved): a failed upload never blocks inline delivery.
- If an agent fails to produce `image_b64` (old container, encode error), the host wrapper
  falls back to today's behavior (path text / `ok:false`) — no regression versus current
  state.
- Backfill failures are per-file isolated and logged; a bad file never aborts the run.
- Base64 payload size: web images are ~0.5–3 MB → ~0.7–4 MB of text over the MCP HTTP
  transport. Acceptable; matches the base64 volume the working tools already move.

## Testing / verification

1. Generate one image via **each** of the four tools (`grok_web`, `grok_image`, `gemini_web`,
   `chatgpt`) → confirm (a) it renders inline in chat and (b) it appears in the Studio Gallery
   tab with correct `prompt` + `agent_name` + `source_tool`.
2. Confirm a fresh generation no longer grows a `pa-*-outputs` named volume unbounded.
3. Run the backfill → confirm orphaned images populate the gallery; run it a **second** time →
   confirm no duplicates (idempotency).
4. `npx tsc --noEmit` clean in the worktree.

## Rollback

- Host wrappers keep the legacy path branch, so reverting the Python agents alone restores
  prior behavior.
- No schema change, no new storage, no config flag flip required — revert is a code revert +
  container recreate.
```

# Route containerized image-gen output into the Supabase gallery

**Date:** 2026-07-13
**Status:** Design — reviewed by Asagi (2026-07-13), revised per review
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

- `proxyMcpImageTool` (`registry.ts:408-462`) guards on `fs.existsSync(filePath)` → **false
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
every other image tool); no change to the Gallery UI, the `agent_images` **schema**, or
`archiveGeneratedImage` internals; no MinIO/R2 involvement.

## Approach

### Decision: cross the container boundary with the image bytes, in-band (Approach A)

The root cause is a transport problem — the bytes are stuck inside the container. Options
considered:

- **A. Return the image bytes in-band from the MCP tool (chosen).** Each MCP agent returns
  the actual image bytes alongside its text; each host wrapper prefers those bytes and feeds
  them to the existing `deliverAndArchive()`. This is how `voidai_image`/`abacus_image` already
  behave (they hand base64 straight to the chokepoint), and `archiveGeneratedImage` already
  prefers base64 — so it plugs in with no change to the chokepoint or the schema. No Docker
  volume/mount surgery; works regardless of where the container runs.
- **B. Bind-mount `/data/outputs` to a host dir + translate the returned path host-side.**
  Rejected: introduces a shared host directory that grows unbounded and needs its own cleanup,
  plus a path-translation shim — "now you own a directory forever" ops debt. Still needs a
  `grok_web` wrapper and a container recreate anyway.
- **C. Agents upload to Supabase themselves.** Rejected: spreads the Supabase service key into
  four containers and bypasses the single chokepoint.

### Transport contract: native MCP `ImageContent`, not a hand-rolled text field

**(Revised per Asagi review.)** The bytes cross the boundary as MCP's **native `ImageContent`
content block** (`{ type: "image", data: <base64>, mimeType: <mime> }`), *not* as a bespoke
`image_b64:` line inside the plaintext blob. The repo already has the plumbing for this:

- `src/mcp/mcp-client.ts:178-183` already special-cases image content blocks (`hasImageBlocks`).
- `src/agent/mcp-backed-agent.ts:228-235` already decodes `c.type === 'image'`.
- FastMCP ships an `Image` helper and supports mixed list returns
  (`fastmcp/tools/base.py:556-581`): a tool can `return [f"path: {p}\ndescription: {prompt}",
  Image(data=body, format=ext)]` and FastMCP emits a proper text block **plus** a proper
  `ImageContent` block automatically.

Why this over a custom `image_b64:` text field (both were on the table; this is the deciding
rationale for the record):

- **No regex fragility.** A `image_b64:\s*(\S+)` parse silently truncates if the base64 ever
  contains whitespace (e.g. `base64.encodebytes()` wraps at 76 chars), archiving corrupt bytes
  with no error surfaced. A typed content block has no such failure mode.
- **No delimiter collision.** `description:` carries the raw, unescaped user prompt; a prompt
  containing a line like `path:` or `image_b64:` would misparse a text pseudo-protocol. The
  content block is out-of-band from the prompt text by construction.
- **One convention, not two.** The fleet already consumes `ImageContent` blocks; adding a
  second hand-rolled image-in-text convention would leave two ways to get an image out of MCP
  living side by side.

The returned **text** block retains `path:`/`description:` unchanged for backward
compatibility and logging. The **image** block is the load-bearing transport going forward.

### Volume growth: bounded retention sweep (no unbounded growth — hard requirement)

The invariant is that no `pa-*-outputs` named volume may grow **unbounded** going forward.

**Implementation decision (revised during code review — supersedes the earlier
"unconditional unlink" wording).** Asagi's review proposed an unconditional `unlink` after
encoding. During implementation the review surfaced that the image agents have a *local-path
recall / edit-chaining* feature that an unconditional per-file delete would break:
`grok_image_agent` stashes `_last_image = saved_path` and `grok_recall_image()` returns it for a
later `grok_image_edit`/`grok_image_compose`, which reads the file off disk; `gemini_edit_image`
and `chatgpt_image_edit` similarly accept a previously-generated local path. Deleting each file
immediately after generating it would leave those recalled paths dangling.

The chosen mechanism therefore bounds growth **without** breaking recall: the shared helper
`image_tool_result()` (`pydantic-agents/shared/image_delivery.py`) reads the freshly-saved file's
bytes for the MCP `Image` block, then runs a **retention sweep** over the output directory that
keeps the newest `IMAGE_OUTPUT_RETAIN` files (default **50**, env-overridable) and deletes only
older ones. The just-generated file is always the newest, so it survives for immediate
recall/edit chaining, while each output directory stays capped at ~50 files. This is exactly the
"size/TTL sweep as defense-in-depth" Asagi's review also endorsed — used here as the primary
bound rather than as an add-on to per-file unlink.

Writing to `/tmp` instead of the named volume was rejected: none of these four containers mount
`/tmp` as `tmpfs` (verified in `pydantic-agents/docker-compose.yml`), so it merely relocates the
leak into the container's overlay2 writable layer — less visible, still unbounded.

The sweep is best-effort and never raises into the tool return; on any failure the helper
degrades to returning the plain text blob (see Error handling).

### Changes

**1. MCP agents (Python — `pydantic-agents/`)**
- `grok_image_agent/agent.py`, `grok_web_agent/agent.py`, `gemini_web_agent/agent.py`,
  `chatgpt_image_agent/agent.py` (and any gpt/gemini API agent reached via
  `proxyMcpImageTool`): return the in-memory image bytes as a FastMCP `Image` block in a mixed
  list return, alongside the existing `path:`/`description:` text. Encode from the in-memory
  `bytes` — no volume write on the transport path (see Volume growth).

**2. Host wrappers (`src/tools/registry.ts`) — one shared fix covers most tools**
- `proxyMcpImageTool` (~408–462): when the MCP result carries an image content block
  (`b?.type === 'image'`), pass `b.data` as `base64` (with `b.mimeType`) to
  `deliverAndArchive()` and skip the `fs.existsSync`/path branch. **Keep the existing path
  branch untouched as the fallback** for results without an image block. (Covers `gpt_image_*`,
  `grok_image_edit`, `grok_image_compose`, `gemini_image_generate/edit`.) The diff is strictly
  additive — do **not** touch `voidai_image`/`abacus_image` (separate handlers; Asagi confirmed
  they never route through `proxyMcpImageTool`, so zero blast radius).
- `gemini_web_generate_image` handler (1223–1301): same — prefer the image content block over
  `fs.readFileSync`. Note this tool has **two** independent host parsers (this bespoke
  raw-fetch handler *and* the registered-MCP route via `proxyMcpImageTool`); both must be
  patched, and this duplication is called out as tech debt (they can drift independently).

**3. New wrapper for `grok_web` (7113)**
- Add the missing host wrapper + tool registration (mirroring the other web-image
  registrations) so `grok_web` is callable and its output archives through the same chokepoint.

**4. One-time backfill script (`scripts/`)**
- **Volume read (concrete choice):** enumerate/copy the orphaned files with a throwaway helper
  container — `docker run --rm -v pa-<tool>-outputs:/data alpine ...` (or `docker cp` from a
  transient container) — rather than assuming host access to `/var/lib/docker/volumes/...`
  (which needs root/docker-group). Committing to the helper-container path avoids the
  "where permitted" ambiguity.
- For each file: upload to the `agent-images` bucket and insert an `agent_images` row via the
  same `archiveGeneratedImage`/`recordAgentImage` path, `source_tool` tagged `backfill:<tool>`.
- **Idempotency (revised):** `agent_images` has **no** metadata/filename column and **no**
  unique constraint (`db.ts:601-616`), and a schema change is out of scope — so dedup lives
  **entirely in a script-local ledger** (e.g. `scripts/.backfill-state.json` or a small
  sidecar SQLite), keyed by `sha256(bytes)`. The script checks the ledger before uploading;
  re-runs skip known hashes. This touches neither the `agent_images` schema nor gallery
  display fields.
- **Post-backfill volume prune:** after a file is successfully archived **and** recorded in the
  ledger, delete it from its source volume (via the same helper container). Otherwise the
  historical bloat sits in the volumes forever — the Volume-growth requirement only covers the
  *new* code path.

**5. Rollout**
- Rebuild/recreate the four containers to pick up the new agent output (`docker compose ...`
  in `pydantic-agents/`), done from this worktree per multi-agent repo discipline — not by
  editing the shared `/home/neuroclaw-v1` deploy tree directly.
- **Login state is safe:** each browser agent's logged-in profile lives in a **separate
  profile volume** (`gemini-web-profile`, `grok-web-profile`, …), distinct from its
  `-outputs` volume (verified in compose). Recreating the compose service does **not** wipe
  login state — no re-auth of the four browser sessions required.

## Data flow (after)

```
MCP image tool (container)
  → returns text block (path/description) + ImageContent block (base64 bytes)
  → host wrapper (registry.ts) reads the image content block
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
- **Old container / new host code:** if a result carries no image content block (agent not yet
  rebuilt, or encode error), the host wrapper falls back to today's path branch — no regression
  versus current state. This ordering (deploy host code before / independent of container
  rebuild) must not throw.
- Backfill failures are per-file isolated and logged; a bad file never aborts the run, and a
  file is pruned from its volume only after both a successful archive and a ledger write.
- Payload size: web images are ~0.5–3 MB → ~0.7–4 MB base64 over the MCP HTTP transport.
  Acceptable; matches the base64 volume the working tools already move. (`send_image_to_user`
  imposes no explicit size cap of its own; it relies on downstream/Express body limits.)

## Testing / verification

1. Generate one image via **each** of the four tools (`grok_web`, `grok_image`, `gemini_web`,
   `chatgpt`) → confirm (a) it renders inline in chat and (b) it appears in the Studio Gallery
   tab with correct `prompt` + `agent_name` + `source_tool`.
2. Confirm a fresh generation writes **no** file to a `pa-*-outputs` named volume.
3. **Fallback case:** run new host code against a not-yet-rebuilt container (no image block) →
   confirm it degrades to today's behavior without throwing.
4. Run the backfill → confirm orphaned images populate the gallery and their source-volume
   files are pruned; run it a **second** time → confirm no duplicates (ledger idempotency).
5. `npx tsc --noEmit` clean in the worktree.

## Rollback

- Host wrappers keep the legacy path branch, so reverting the Python agents alone restores
  prior behavior.
- No schema change, no new storage, no config flag flip required — revert is a code revert +
  container recreate.

## Review trail

- **Asagi (2026-07-13):** "Ship it, with three changes." Applied: (1) native `ImageContent`
  block instead of `image_b64:` text field; (2) no-disk-write made a hard requirement with
  in-memory encoding; (3) backfill idempotency moved to a script-local `sha256` ledger (schema
  has no dedup column). Also folded in: concrete helper-container volume-read, post-backfill
  volume prune, explicit fallback/old-container test case, confirmation that profile volumes
  are distinct from output volumes, and the note that `voidai_image`/`abacus_image` are
  out-of-blast-radius. Asagi confirmed clean: chokepoint reuse, fallback contract,
  non-regression on the direct-API tools, rollback story.

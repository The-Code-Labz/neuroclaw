# Image Delivery — Design Spec
**Date:** 2026-05-23  
**Status:** Approved (rev 2 — review fixes applied)

## Problem

Generated images (ChatGPT Image, Grok, VoidAI gpt-image-2) are saved to disk inside each agent's `outputs/` directory. The files are too large to inline through MCP chat (~2–3 MB), leaving the user with only a local file path and no way to view the image in the dashboard or share it externally.

## Goal

After any image agent generates an image, the agent's response automatically includes a viewable URL — a local dashboard URL for immediate in-browser viewing, and a Supabase public URL for sharing externally or embedding in Discord. Both are optional and degrade gracefully when not configured.

---

## Architecture

Three moving parts:

1. **`pydantic-agents/shared/image_delivery.py`** — shared Python utility called by every image agent after saving a file. Handles: (a) copying the file to the NeuroClaw host's `uploads/images/` dir for local serving, and (b) uploading to a Supabase Storage bucket for a public URL. Returns a `DeliveryResult` dataclass. Never raises — all errors are warnings so generation never fails due to delivery.

2. **Three image agents updated** — `chatgpt_image_agent`, `grok_image_agent`, and `image_agent` each call `deliver_image()` before returning their result string. URLs are appended to the response so they appear inline in chat.

3. **`server.ts` gets `uploads/images/` mkdir** — alongside the existing `avatars/` and `chat/` dir creation at startup, add `images/`. No route changes needed — the existing unprotected `/uploads/*` handler already serves everything under that dir.

---

## Data Flow

```
Agent generates image → saves to its own outputs/ dir (unchanged)
         ↓
   deliver_image(abs_path) called
         ↓
   ┌──────────────────────────────────────────────────────┐
   │ NEUROCLAW_UPLOADS_DIR set?                           │
   │  yes → copy to {UPLOADS_DIR}/images/ (collision-safe)│ → local_url from NEUROCLAW_DASHBOARD_URL
   │  no  → skip, log INFO "Image delivery not configured" │
   └──────────────────────────────────────────────────────┘
         ↓
   ┌──────────────────────────────────────────┐
   │ SUPABASE_URL + SUPABASE_SERVICE_KEY set? │
   │  yes → upload to bucket                  │ → public_url from Supabase Storage
   │  no  → skip                              │
   └──────────────────────────────────────────┘
         ↓
   Return DeliveryResult(local_path, local_url, public_url)
         ↓
Agent response (exact format — lines omitted if URL is None):
  path: /abs/path/uuid.png
  local_url: http://localhost:3141/uploads/images/uuid.png
  public_url: https://<proj>.supabase.co/.../uuid.png
  description: <prompt>
```

---

## Components

### `pydantic-agents/shared/__init__.py`
Empty file — makes `shared` a Python package importable by agents.

### `pydantic-agents/shared/image_delivery.py`

```python
@dataclass
class DeliveryResult:
    local_path: str            # original abs path on disk (always present)
    local_url: str | None      # http://localhost:3141/uploads/images/<file> or None
    public_url: str | None     # Supabase public URL or None

def deliver_image(source_path: str) -> DeliveryResult:
    ...
```

**Not-configured case:**  
If both `NEUROCLAW_UPLOADS_DIR` and Supabase env vars are absent (common on fresh install), log once at `INFO` level: `"Image delivery not configured — returning file path only"` and return `DeliveryResult(local_path=..., local_url=None, public_url=None)`.

**Local copy logic:**
- Read `NEUROCLAW_UPLOADS_DIR` from env. If not set, skip entire block.
- Read `NEUROCLAW_DASHBOARD_URL`. If `NEUROCLAW_UPLOADS_DIR` is set but `NEUROCLAW_DASHBOARD_URL` is absent, log `WARNING: NEUROCLAW_UPLOADS_DIR is set but NEUROCLAW_DASHBOARD_URL is missing — local_url will be None` and proceed with copy but leave `local_url = None`.
- Resolve dest dir as `{NEUROCLAW_UPLOADS_DIR}/images/`, create with `os.makedirs(..., exist_ok=True)`.
- **Collision-safe copy**: if `dest/{filename}` already exists, insert a 4-char UUID suffix before the extension (e.g. `abc123_a1b2.png`). Use the collision-safe filename for both the copy and the `local_url`.
- Copy file using `shutil.copy2` (preserves metadata).
- Construct `local_url` as `{NEUROCLAW_DASHBOARD_URL}/uploads/images/{dest_filename}`.

**MIME type detection:**
- Before the upload block: `mime_type = mimetypes.guess_type(source_path)[0] or "application/octet-stream"`.

**Supabase upload logic:**
- Read `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SUPABASE_IMAGES_BUCKET` (default: `neuroclaw-images`). If any required var is missing, skip.
- Lazy import — inside the conditional block:
  ```python
  try:
      from supabase import create_client
  except ImportError:
      logging.warning("supabase package not installed — skipping Supabase upload")
      return result  # return with whatever local_url was set
  ```
- Read file bytes, call `storage.from_(bucket).upload(filename, file_bytes, {"content-type": mime_type})`.
- Wrap in `try/except Exception as exc` (catches `StorageException` and any network errors). On failure, log `WARNING: Supabase upload failed: {exc}` and set `public_url = None`.
- On success, get public URL with `storage.from_(bucket).get_public_url(filename)`.
- Bucket must exist and have a public read policy — setup is manual (see Supabase Setup below).

**Error handling summary:**
- Each step (local copy, Supabase upload) is independently wrapped in `try/except`.
- Errors are logged as `WARNING` with structured messages.
- `DeliveryResult` is always returned — URLs are `None` on any failure.

### Agent response format (exact, all three agents)

All three agents currently return a plain-text string in `key: value` format. The updated format adds `local_url` and `public_url` lines **only if they are not None** — lines are omitted entirely, not set to empty string:

```
path: /abs/path/uuid.png
local_url: http://localhost:3141/uploads/images/uuid.png
public_url: https://<proj>.supabase.co/.../uuid.png
description: <prompt>
```

Minimum (neither configured):
```
path: /abs/path/uuid.png
description: <prompt>
```

### Agent integration (same pattern for all three)

`chatgpt_image_agent/agent.py` — after `Path(path).write_bytes(body)`:
```python
from shared.image_delivery import deliver_image
delivery = deliver_image(os.path.abspath(path))
lines = [f"path: {delivery.local_path}"]
if delivery.local_url:
    lines.append(f"local_url: {delivery.local_url}")
if delivery.public_url:
    lines.append(f"public_url: {delivery.public_url}")
lines.append(f"description: {prompt}")
return "\n".join(lines)
```

Same change in `grok_image_agent/agent.py` and `image_agent/agent.py` (with their respective prompt variables).

### `server.ts` change

Add one line **grouped with** the existing `mkdirSync` calls at lines 326–327 of `server.ts`:
```typescript
fs.mkdirSync(path.join(UPLOADS_DIR, 'avatars'), { recursive: true });
fs.mkdirSync(path.join(UPLOADS_DIR, 'chat'),    { recursive: true });
fs.mkdirSync(path.join(UPLOADS_DIR, 'images'),  { recursive: true }); // ← add here
```
`{ recursive: true }` makes ordering irrelevant — the call is safe even if `UPLOADS_DIR` itself doesn't exist yet.

### `requirements.txt`

Add:
```
supabase>=2.0.0
```

---

## Environment Variables

All in **`pydantic-agents/.env`** (not the main NeuroClaw `.env`). All optional.

| Variable | Example | Purpose |
|---|---|---|
| `NEUROCLAW_UPLOADS_DIR` | `/home/neuroclaw-v1/uploads` | Host path to NeuroClaw's uploads dir. Only works for host-process agents (`run-all.sh`). Docker container agents skip local copy unless a host-path volume is added. |
| `NEUROCLAW_DASHBOARD_URL` | `http://localhost:3141` | Base URL for constructing `local_url`. Must be set alongside `NEUROCLAW_UPLOADS_DIR` or `local_url` will be `None`. |
| `SUPABASE_URL` | `https://xyz.supabase.co` | Supabase project URL. |
| `SUPABASE_SERVICE_KEY` | `eyJ...` | Service role key (write access to Storage). |
| `SUPABASE_IMAGES_BUCKET` | `neuroclaw-images` | Bucket name. Defaults to `neuroclaw-images` if unset. |

---

## Supabase Setup (manual, one-time)

1. Create a Supabase project at [supabase.com](https://supabase.com).
2. In Storage → New bucket: name it `neuroclaw-images`, set to **Public**.
3. Copy **Project URL** → `SUPABASE_URL`.
4. In Settings → API → **service_role** key → `SUPABASE_SERVICE_KEY`.
5. Add both to `pydantic-agents/.env`.

No custom RLS policy needed — "Public" bucket allows anonymous reads. The service role key is only used for writes (upload).

---

## Docker Consideration

`chatgpt_image_agent` and `grok_image_agent` are not yet in `docker-compose.yml` — they run as host processes via `run-all.sh`. Local copy via `NEUROCLAW_UPLOADS_DIR` works for them without any Docker changes.

`image-agent` runs in a Docker container with a named volume (`image-agent-outputs:/data/outputs`). For that container to write to `uploads/images/`, a host-path volume mount would need to be added to its compose service definition. Until then, `image-agent` should rely on Supabase for URL delivery, with `NEUROCLAW_UPLOADS_DIR` unset (or irrelevant) inside its container.

---

## Out of Scope

- Adding `chatgpt_image_agent` / `grok_image_agent` to `docker-compose.yml` (separate task).
- Host-path volume mount for the `image-agent` Docker container (deferred).
- Dashboard UI changes — URLs appear in the agent's text response, no special rendering needed.
- Presigned/expiring URLs — public bucket with direct URLs is sufficient.

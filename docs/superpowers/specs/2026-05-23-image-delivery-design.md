# Image Delivery — Design Spec
**Date:** 2026-05-23  
**Status:** Approved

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
   ┌──────────────────────────────────────────┐
   │ NEUROCLAW_UPLOADS_DIR set?               │
   │  yes → copy to {UPLOADS_DIR}/images/     │ → local_url built from NEUROCLAW_DASHBOARD_URL
   │  no  → skip                              │
   └──────────────────────────────────────────┘
         ↓
   ┌──────────────────────────────────────────┐
   │ SUPABASE_URL + SUPABASE_SERVICE_KEY set? │
   │  yes → upload to bucket                  │ → public_url from Supabase Storage
   │  no  → skip                              │
   └──────────────────────────────────────────┘
         ↓
   Return DeliveryResult(local_path, local_url, public_url)
         ↓
Agent response:
  path: /abs/path/uuid.png
  local_url: http://localhost:3141/uploads/images/uuid.png   ← omitted if not configured
  public_url: https://<proj>.supabase.co/.../uuid.png        ← omitted if not configured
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

**Local copy logic:**
- Read `NEUROCLAW_UPLOADS_DIR` from env. If not set, skip.
- Resolve `{NEUROCLAW_UPLOADS_DIR}/images/`, create if missing.
- Copy file using `shutil.copy2` (preserves metadata).
- Construct `local_url` as `{NEUROCLAW_DASHBOARD_URL}/uploads/images/{filename}`.

**Supabase upload logic:**
- Read `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SUPABASE_IMAGES_BUCKET` (default: `neuroclaw-images`).
- If any are missing, skip.
- Import `supabase` package lazily (inside the `if` block) to avoid import error when not installed.
- Upload with `storage.from_(bucket).upload(filename, file_bytes, {"content-type": mime_type})`.
- Get public URL with `storage.from_(bucket).get_public_url(filename)`.
- Bucket must exist and have a public read policy — setup is manual (see Supabase Setup below).

**Error handling:**
- Each step (local copy, Supabase upload) is wrapped in `try/except`.
- Errors are logged as warnings via `logging.warning(...)`.
- `DeliveryResult` is always returned — URLs are `None` on failure.

### Agent integration (same pattern for all three)

`chatgpt_image_agent/agent.py` — after `Path(path).write_bytes(body)`:
```python
from shared.image_delivery import deliver_image
result = deliver_image(os.path.abspath(path))
# build return string including result.local_url and result.public_url if present
```

Same change in `grok_image_agent/agent.py` and `image_agent/agent.py`.

### `server.ts` change

Add one line alongside existing mkdir calls:
```typescript
fs.mkdirSync(path.join(UPLOADS_DIR, 'images'), { recursive: true });
```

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
| `NEUROCLAW_DASHBOARD_URL` | `http://localhost:3141` | Base URL for constructing `local_url` in agent responses. |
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

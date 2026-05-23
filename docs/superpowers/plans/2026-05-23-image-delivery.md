# Image Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After any image agent generates an image, the agent's response automatically includes a local dashboard URL and an optional Supabase public URL instead of just a file path.

**Architecture:** A shared Python utility `image_delivery.py` is called by each image agent after saving a file. It copies the image to `uploads/images/` for local serving (via the existing `/uploads/*` static route) and optionally uploads to Supabase Storage. All config is optional — the utility degrades gracefully when not configured.

**Tech Stack:** Python 3.11+, `shutil`, `mimetypes`, `supabase-py>=2.0.0` (optional), TypeScript/Hono (one-line change only)

---

## File Map

| Action | File | Responsibility |
|---|---|---|
| Create | `pydantic-agents/shared/__init__.py` | Makes `shared` a Python package |
| Create | `pydantic-agents/shared/image_delivery.py` | Core delivery logic: local copy + Supabase upload |
| Create | `pydantic-agents/tests/test_image_delivery.py` | Unit tests for delivery utility |
| Modify | `pydantic-agents/requirements.txt` | Add `supabase>=2.0.0` |
| Modify | `pydantic-agents/chatgpt_image_agent/agent.py` | Call `deliver_image()` in generate and edit tools |
| Modify | `pydantic-agents/image_agent/agent.py` | Post-process MCP tool output with delivery URLs |
| Modify | `src/dashboard/server.ts:326-327` | Add `uploads/images/` mkdir at startup |

> **Note:** `grok_image_agent` has no image generation tools implemented yet (only memory/recall tools) — no changes needed there.

---

### Task 1: Scaffold shared package + delivery module skeleton

**Files:**
- Create: `pydantic-agents/shared/__init__.py`
- Create: `pydantic-agents/shared/image_delivery.py`

- [ ] **Step 1: Create the package init**

```bash
touch /home/neuroclaw-v1/pydantic-agents/shared/__init__.py
```

- [ ] **Step 2: Create the delivery module skeleton**

Create `pydantic-agents/shared/image_delivery.py`:

```python
"""image_delivery.py — deliver generated images to local uploads dir and/or Supabase.

Exports:
    deliver_image(source_path: str) -> DeliveryResult
"""
from __future__ import annotations

import logging
import mimetypes
import os
import shutil
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)


@dataclass
class DeliveryResult:
    local_path: str
    local_url: Optional[str]
    public_url: Optional[str]


def deliver_image(source_path: str) -> DeliveryResult:
    """Copy image to uploads dir and/or upload to Supabase. Never raises.

    Returns DeliveryResult with local_path always set. local_url and public_url
    are None when the relevant config is absent or any step fails.
    """
    result = DeliveryResult(local_path=source_path, local_url=None, public_url=None)

    uploads_dir = os.environ.get("NEUROCLAW_UPLOADS_DIR", "").strip()
    dashboard_url = os.environ.get("NEUROCLAW_DASHBOARD_URL", "").strip()
    supabase_url = os.environ.get("SUPABASE_URL", "").strip()
    supabase_key = os.environ.get("SUPABASE_SERVICE_KEY", "").strip()
    bucket = os.environ.get("SUPABASE_IMAGES_BUCKET", "neuroclaw-images").strip()

    if not uploads_dir and not supabase_url:
        logger.info("Image delivery not configured — returning file path only")
        return result

    # ── Local copy ────────────────────────────────────────────────────────────
    if uploads_dir:
        result = _copy_local(result, uploads_dir, dashboard_url)

    # ── Supabase upload ───────────────────────────────────────────────────────
    if supabase_url and supabase_key:
        result = _upload_supabase(result, supabase_url, supabase_key, bucket)

    return result


def _copy_local(result: DeliveryResult, uploads_dir: str, dashboard_url: str) -> DeliveryResult:
    try:
        dest_dir = Path(uploads_dir) / "images"
        dest_dir.mkdir(parents=True, exist_ok=True)

        src = Path(result.local_path)
        dest_filename = src.name
        dest_path = dest_dir / dest_filename

        # Collision-safe: insert 4-char UUID suffix if destination already exists
        if dest_path.exists():
            suffix = uuid.uuid4().hex[:4]
            dest_filename = f"{src.stem}_{suffix}{src.suffix}"
            dest_path = dest_dir / dest_filename

        shutil.copy2(str(src), str(dest_path))

        if not dashboard_url:
            logger.warning(
                "NEUROCLAW_UPLOADS_DIR is set but NEUROCLAW_DASHBOARD_URL is missing "
                "— local_url will be None"
            )
        else:
            result.local_url = f"{dashboard_url.rstrip('/')}/uploads/images/{dest_filename}"
    except Exception as exc:
        logger.warning("Local image copy failed: %s", exc)
    return result


def _upload_supabase(
    result: DeliveryResult,
    supabase_url: str,
    supabase_key: str,
    bucket: str,
) -> DeliveryResult:
    try:
        from supabase import create_client  # lazy import — only runs when configured
    except ImportError:
        logger.warning("supabase package not installed — skipping Supabase upload")
        return result

    try:
        mime_type = mimetypes.guess_type(result.local_path)[0] or "application/octet-stream"
        filename = Path(result.local_path).name
        file_bytes = Path(result.local_path).read_bytes()

        client = create_client(supabase_url, supabase_key)
        client.storage.from_(bucket).upload(
            filename,
            file_bytes,
            {"content-type": mime_type},
        )
        result.public_url = client.storage.from_(bucket).get_public_url(filename)
    except Exception as exc:
        logger.warning("Supabase upload failed: %s", exc)
    return result
```

- [ ] **Step 3: Commit scaffold**

```bash
cd /home/neuroclaw-v1
git add pydantic-agents/shared/__init__.py pydantic-agents/shared/image_delivery.py
git commit -m "feat(image-delivery): scaffold shared delivery module"
```

---

### Task 2: Tests for image_delivery.py (TDD — write tests before they pass)

**Files:**
- Create: `pydantic-agents/tests/test_image_delivery.py`

- [ ] **Step 1: Write tests**

Create `pydantic-agents/tests/test_image_delivery.py`:

```python
"""Tests for shared.image_delivery — local copy and Supabase upload paths."""
from __future__ import annotations

import logging
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch, mock_open

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
import shared.image_delivery as mod


@pytest.fixture()
def fake_image(tmp_path) -> Path:
    """A 4-byte PNG magic-byte file for testing."""
    p = tmp_path / "abc123.png"
    p.write_bytes(b"\x89PNG")
    return p


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    """Remove all delivery env vars before each test."""
    for var in (
        "NEUROCLAW_UPLOADS_DIR",
        "NEUROCLAW_DASHBOARD_URL",
        "SUPABASE_URL",
        "SUPABASE_SERVICE_KEY",
        "SUPABASE_IMAGES_BUCKET",
    ):
        monkeypatch.delenv(var, raising=False)


# ── Not configured ─────────────────────────────────────────────────────────────

def test_not_configured_returns_local_path_only(fake_image, caplog):
    with caplog.at_level(logging.INFO, logger="shared.image_delivery"):
        r = mod.deliver_image(str(fake_image))
    assert r.local_path == str(fake_image)
    assert r.local_url is None
    assert r.public_url is None
    assert "not configured" in caplog.text


# ── Local copy ─────────────────────────────────────────────────────────────────

def test_local_copy_writes_file_to_images_subdir(fake_image, tmp_path, monkeypatch):
    uploads = tmp_path / "uploads"
    monkeypatch.setenv("NEUROCLAW_UPLOADS_DIR", str(uploads))
    monkeypatch.setenv("NEUROCLAW_DASHBOARD_URL", "http://localhost:3141")

    r = mod.deliver_image(str(fake_image))

    dest = uploads / "images" / fake_image.name
    assert dest.exists()
    assert r.local_url == f"http://localhost:3141/uploads/images/{fake_image.name}"


def test_local_copy_creates_images_dir_if_missing(fake_image, tmp_path, monkeypatch):
    uploads = tmp_path / "uploads"
    assert not uploads.exists()
    monkeypatch.setenv("NEUROCLAW_UPLOADS_DIR", str(uploads))
    monkeypatch.setenv("NEUROCLAW_DASHBOARD_URL", "http://localhost:3141")

    mod.deliver_image(str(fake_image))

    assert (uploads / "images").is_dir()


def test_local_copy_collision_appends_suffix(fake_image, tmp_path, monkeypatch):
    uploads = tmp_path / "uploads"
    images_dir = uploads / "images"
    images_dir.mkdir(parents=True)
    # Pre-create a file with the same name
    (images_dir / fake_image.name).write_bytes(b"old")

    monkeypatch.setenv("NEUROCLAW_UPLOADS_DIR", str(uploads))
    monkeypatch.setenv("NEUROCLAW_DASHBOARD_URL", "http://localhost:3141")

    r = mod.deliver_image(str(fake_image))

    # Original file untouched, new file has a different name with suffix
    assert (images_dir / fake_image.name).read_bytes() == b"old"
    assert r.local_url is not None
    # URL uses the suffixed name (not the original)
    assert r.local_url != f"http://localhost:3141/uploads/images/{fake_image.name}"
    # Suffixed file actually exists
    suffixed_name = r.local_url.split("/")[-1]
    assert (images_dir / suffixed_name).exists()


def test_local_copy_missing_dashboard_url_warns(fake_image, tmp_path, monkeypatch, caplog):
    uploads = tmp_path / "uploads"
    monkeypatch.setenv("NEUROCLAW_UPLOADS_DIR", str(uploads))
    # NEUROCLAW_DASHBOARD_URL not set

    with caplog.at_level(logging.WARNING, logger="shared.image_delivery"):
        r = mod.deliver_image(str(fake_image))

    assert r.local_url is None
    assert "NEUROCLAW_DASHBOARD_URL is missing" in caplog.text
    # File was still copied
    assert (uploads / "images" / fake_image.name).exists()


def test_local_copy_error_returns_none_local_url(fake_image, tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("NEUROCLAW_UPLOADS_DIR", "/nonexistent/path/that/cannot/be/created")
    monkeypatch.setenv("NEUROCLAW_DASHBOARD_URL", "http://localhost:3141")

    # Override mkdir to always fail
    with patch("shared.image_delivery.Path.mkdir", side_effect=PermissionError("denied")):
        with caplog.at_level(logging.WARNING, logger="shared.image_delivery"):
            r = mod.deliver_image(str(fake_image))

    assert r.local_url is None
    assert "Local image copy failed" in caplog.text


# ── Supabase upload ────────────────────────────────────────────────────────────

def test_supabase_upload_returns_public_url(fake_image, monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://test.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "service-key")

    mock_client = MagicMock()
    mock_client.storage.from_().get_public_url.return_value = (
        "https://test.supabase.co/storage/v1/object/public/neuroclaw-images/abc123.png"
    )

    with patch("shared.image_delivery.create_client", return_value=mock_client):
        r = mod.deliver_image(str(fake_image))

    assert r.public_url == (
        "https://test.supabase.co/storage/v1/object/public/neuroclaw-images/abc123.png"
    )
    mock_client.storage.from_().upload.assert_called_once()


def test_supabase_upload_failure_logs_warning(fake_image, monkeypatch, caplog):
    monkeypatch.setenv("SUPABASE_URL", "https://test.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "service-key")

    mock_client = MagicMock()
    mock_client.storage.from_().upload.side_effect = Exception("bucket not found")

    with patch("shared.image_delivery.create_client", return_value=mock_client):
        with caplog.at_level(logging.WARNING, logger="shared.image_delivery"):
            r = mod.deliver_image(str(fake_image))

    assert r.public_url is None
    assert "Supabase upload failed" in caplog.text
    assert "bucket not found" in caplog.text


def test_supabase_import_error_logs_warning(fake_image, monkeypatch, caplog):
    monkeypatch.setenv("SUPABASE_URL", "https://test.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "service-key")

    with patch.dict("sys.modules", {"supabase": None}):
        with caplog.at_level(logging.WARNING, logger="shared.image_delivery"):
            r = mod.deliver_image(str(fake_image))

    assert r.public_url is None
    assert "supabase package not installed" in caplog.text


def test_supabase_missing_key_skips_upload(fake_image, monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://test.supabase.co")
    # SUPABASE_SERVICE_KEY not set

    with patch("shared.image_delivery.create_client") as mock_create:
        r = mod.deliver_image(str(fake_image))

    mock_create.assert_not_called()
    assert r.public_url is None


def test_custom_bucket_name(fake_image, monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://test.supabase.co")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "service-key")
    monkeypatch.setenv("SUPABASE_IMAGES_BUCKET", "my-custom-bucket")

    mock_client = MagicMock()
    mock_client.storage.from_().get_public_url.return_value = "https://test.supabase.co/..."

    with patch("shared.image_delivery.create_client", return_value=mock_client):
        mod.deliver_image(str(fake_image))

    mock_client.storage.from_.assert_called_with("my-custom-bucket")
```

- [ ] **Step 2: Run tests — expect failures (module exists but logic not wired to env)**

```bash
cd /home/neuroclaw-v1/pydantic-agents
source .venv/bin/activate
pytest tests/test_image_delivery.py -v 2>&1 | tail -30
```

Expected: most tests pass already since the module is fully implemented in Task 1. Any that fail indicate a bug in the implementation — fix before proceeding.

- [ ] **Step 3: Fix any failures, then confirm all green**

```bash
pytest tests/test_image_delivery.py -v
```

Expected: all tests PASS.

- [ ] **Step 4: Commit tests**

```bash
cd /home/neuroclaw-v1
git add pydantic-agents/tests/test_image_delivery.py
git commit -m "test(image-delivery): full unit test suite for deliver_image"
```

---

### Task 3: Add `uploads/images/` mkdir to server.ts

**Files:**
- Modify: `src/dashboard/server.ts:326-327`

- [ ] **Step 1: Add the mkdir line**

Open `src/dashboard/server.ts`. Find lines 326–327:
```typescript
fs.mkdirSync(path.join(UPLOADS_DIR, 'avatars'), { recursive: true });
fs.mkdirSync(path.join(UPLOADS_DIR, 'chat'),    { recursive: true });
```

Replace with:
```typescript
fs.mkdirSync(path.join(UPLOADS_DIR, 'avatars'), { recursive: true });
fs.mkdirSync(path.join(UPLOADS_DIR, 'chat'),    { recursive: true });
fs.mkdirSync(path.join(UPLOADS_DIR, 'images'),  { recursive: true });
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1
npx tsc --noEmit
```

Expected: zero errors.

- [ ] **Step 3: Commit**

```bash
git add src/dashboard/server.ts
git commit -m "feat(server): create uploads/images dir at startup"
```

---

### Task 4: Add supabase to requirements.txt

**Files:**
- Modify: `pydantic-agents/requirements.txt`

- [ ] **Step 1: Add the dependency**

Open `pydantic-agents/requirements.txt` and append:
```
supabase>=2.0.0
```

- [ ] **Step 2: Commit**

```bash
cd /home/neuroclaw-v1
git add pydantic-agents/requirements.txt
git commit -m "chore(pydantic-agents): add supabase>=2.0.0 to requirements"
```

---

### Task 5: Integrate delivery into chatgpt_image_agent

**Files:**
- Modify: `pydantic-agents/chatgpt_image_agent/agent.py:319-325` (generate tool return)
- Modify: `pydantic-agents/chatgpt_image_agent/agent.py:371-378` (edit tool return)

The agent has two tools that end with `return f"path: {result}\ndescription: {prompt}"` — at lines 325 and 378. Both need the same delivery integration.

- [ ] **Step 1: Add import at top of chatgpt_image_agent/agent.py**

After the existing imports (around line 18, after `from fastmcp import FastMCP`), add:

```python
import sys as _sys
import os as _os
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.dirname(_os.path.abspath(__file__)))))
from shared.image_delivery import deliver_image
```

> **Why the path insert?** The shared package lives one level up from the agent directory. When agents run via `python -m chatgpt_image_agent.agent`, the parent dir (`pydantic-agents/`) is in `sys.path` automatically. When run other ways it may not be. The insert is idempotent.

- [ ] **Step 2: Replace the generate tool return (line 325)**

Find:
```python
            return f"path: {result}\ndescription: {prompt}"
```
(first occurrence, inside `chatgpt_image_generate`)

Replace with:
```python
            delivery = deliver_image(result)
            lines = [f"path: {delivery.local_path}"]
            if delivery.local_url:
                lines.append(f"local_url: {delivery.local_url}")
            if delivery.public_url:
                lines.append(f"public_url: {delivery.public_url}")
            lines.append(f"description: {prompt}")
            return "\n".join(lines)
```

- [ ] **Step 3: Replace the edit tool return (line 378)**

Find the second occurrence:
```python
            return f"path: {result}\ndescription: {prompt}"
```
(inside `chatgpt_image_edit`)

Replace with the identical block:
```python
            delivery = deliver_image(result)
            lines = [f"path: {delivery.local_path}"]
            if delivery.local_url:
                lines.append(f"local_url: {delivery.local_url}")
            if delivery.public_url:
                lines.append(f"public_url: {delivery.public_url}")
            lines.append(f"description: {prompt}")
            return "\n".join(lines)
```

- [ ] **Step 4: Smoke-test the import**

```bash
cd /home/neuroclaw-v1/pydantic-agents
source .venv/bin/activate
python -c "import chatgpt_image_agent.agent; print('import ok')"
```

Expected: `import ok`

- [ ] **Step 5: Commit**

```bash
cd /home/neuroclaw-v1
git add pydantic-agents/chatgpt_image_agent/agent.py
git commit -m "feat(chatgpt-image-agent): integrate deliver_image on generate and edit"
```

---

### Task 6: Integrate delivery into image_agent

**Files:**
- Modify: `pydantic-agents/image_agent/agent.py:144-155` (MCP tool)

`image_agent` is different — the image path is formatted by an LLM (the Pydantic AI agent) into `result.output`. The MCP tool receives that string and must post-process it to insert delivery URLs.

- [ ] **Step 1: Add import at top of image_agent/agent.py**

After existing imports (around line 10), add:

```python
import sys as _sys
_sys.path.insert(0, _os.path.join(_os.path.dirname(_os.path.dirname(_os.path.abspath(__file__)))))
from shared.image_delivery import deliver_image
```

> Note: `os` is already imported in this file as `import os`. Use `os` directly, not `_os`.

Corrected import block:
```python
import sys as _sys
_sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
from shared.image_delivery import deliver_image
```

- [ ] **Step 2: Replace the image_agent MCP tool body (lines 147–155)**

Find:
```python
@mcp.tool()
async def image_agent(query: str) -> str:
    """Generate or edit images from natural language.
    Include a local file path in the query to edit an existing image."""
    try:
        result = await image_ai_agent.run(query, deps=ImageDeps())
        return result.output
    except Exception as exc:
        return f"Error: {exc}"
```

Replace with:
```python
@mcp.tool()
async def image_agent(query: str) -> str:
    """Generate or edit images from natural language.
    Include a local file path in the query to edit an existing image."""
    try:
        result = await image_ai_agent.run(query, deps=ImageDeps())
        output = result.output
        # Post-process: insert delivery URLs after the path: line
        out_lines: list[str] = []
        for line in output.splitlines():
            if line.startswith("path: ") and not any(l.startswith("path: ") for l in out_lines):
                path_val = line[6:].strip()
                delivery = deliver_image(path_val)
                out_lines.append(f"path: {delivery.local_path}")
                if delivery.local_url:
                    out_lines.append(f"local_url: {delivery.local_url}")
                if delivery.public_url:
                    out_lines.append(f"public_url: {delivery.public_url}")
            else:
                out_lines.append(line)
        return "\n".join(out_lines)
    except Exception as exc:
        return f"Error: {exc}"
```

- [ ] **Step 3: Smoke-test the import**

```bash
cd /home/neuroclaw-v1/pydantic-agents
source .venv/bin/activate
python -c "import image_agent.agent; print('import ok')"
```

Expected: `import ok`

- [ ] **Step 4: Commit**

```bash
cd /home/neuroclaw-v1
git add pydantic-agents/image_agent/agent.py
git commit -m "feat(image-agent): integrate deliver_image via output post-processing"
```

---

### Task 7: Add .env.example entries and run full test suite

**Files:**
- Modify: `pydantic-agents/.env.example` (or create if absent)

- [ ] **Step 1: Add env var docs to pydantic-agents .env.example**

Check if it exists:
```bash
ls /home/neuroclaw-v1/pydantic-agents/.env.example 2>/dev/null || echo "missing"
```

If it exists, append. If missing, create it. Either way, ensure these lines are present:

```bash
# Image delivery — local serving
# Set both to enable local_url in image agent responses
# NEUROCLAW_UPLOADS_DIR=/home/neuroclaw-v1/uploads
# NEUROCLAW_DASHBOARD_URL=http://localhost:3141

# Image delivery — Supabase public URLs
# Set all three to enable public_url in image agent responses
# See docs/superpowers/specs/2026-05-23-image-delivery-design.md for setup steps
# SUPABASE_URL=https://<project>.supabase.co
# SUPABASE_SERVICE_KEY=eyJ...
# SUPABASE_IMAGES_BUCKET=neuroclaw-images
```

- [ ] **Step 2: Run the full test suite**

```bash
cd /home/neuroclaw-v1/pydantic-agents
source .venv/bin/activate
pytest tests/ -v
```

Expected: all tests pass, including `test_image_delivery.py` and `test_grok_image_agent.py`.

- [ ] **Step 3: Final commit**

```bash
cd /home/neuroclaw-v1
git add pydantic-agents/.env.example
git commit -m "chore(pydantic-agents): document image delivery env vars in .env.example"
```

---

## Self-Review

**Spec coverage:**
- ✅ `shared/image_delivery.py` with `DeliveryResult` dataclass — Task 1
- ✅ Not-configured INFO log — Task 1 (`deliver_image` body)
- ✅ Collision-safe copy — Task 1 (`_copy_local`)
- ✅ MIME type via `mimetypes.guess_type` — Task 1 (`_upload_supabase`)
- ✅ `ImportError` guard on lazy supabase import — Task 1 (`_upload_supabase`)
- ✅ `DASHBOARD_URL` absent warning — Task 1 (`_copy_local`)
- ✅ Supabase `StorageException` caught via `except Exception` — Task 1 (`_upload_supabase`)
- ✅ Exact response format (`key: value`, lines omitted if None) — Tasks 5 & 6
- ✅ `uploads/images/` mkdir in server.ts — Task 3
- ✅ `supabase>=2.0.0` in requirements — Task 4
- ✅ `chatgpt_image_agent` integration — Task 5 (both generate and edit tools)
- ✅ `image_agent` integration — Task 6 (post-processing MCP output)
- ✅ `grok_image_agent` skip noted — File Map note
- ✅ env var docs — Task 7

**Placeholder scan:** None found.

**Type consistency:**
- `DeliveryResult.local_path`, `.local_url`, `.public_url` — defined in Task 1, used identically in Tasks 5 & 6 ✅
- `deliver_image(source_path)` — defined in Task 1, called with `result` (abs path string) in Tasks 5 & 6 ✅
- `_copy_local`, `_upload_supabase` — internal helpers, not referenced outside Task 1 ✅

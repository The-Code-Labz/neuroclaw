# Gemini Search & Image Editing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend `pydantic-agents/gemini_web_agent/agent.py` with four new MCP tools — `gemini_search`, `gemini_edit_image`, `gemini_remember_image`, and `gemini_recall_image` — plus the internal helpers they require.

**Architecture:** Pure Playwright browser automation, no new API keys or Python dependencies. All new tools share the existing `_gen_lock` / `_gen_context` session infrastructure. Each generation tool navigates to a fresh `/app` URL before operating to prevent conversation context bleed across calls.

**Tech Stack:** Python 3.10+, Playwright async API, FastMCP, asyncio. Tests use pytest + unittest.mock (same pattern as `tests/test_grok_image_agent.py`).

---

## File Map

| File | Action | What changes |
|------|--------|--------------|
| `pydantic-agents/gemini_web_agent/agent.py` | Modify | Add `_MAGIC`, `_get_mime()`, `_image_memory`, `_memory_lock`, `_wait_for_text_response()`, `_upload_file_to_gemini()`, four new `@mcp.tool()` functions, updated module docstring |
| `pydantic-agents/tests/test_gemini_web_agent.py` | Create | Tests for `_get_mime()`, `gemini_remember_image`, `gemini_recall_image`, `gemini_search` (mocked), `gemini_edit_image` (mocked) |

**No other files change.** Docker-compose, `.env`, and volumes are all unchanged.

---

## Insertion points in `agent.py`

- **After line 108** (`_gen_lock = asyncio.Lock()`): add `_image_memory`, `_memory_lock`, `_MAGIC`, `_get_mime()`
- **After line 238** (`_wait_for_stop_button_gone` closes): add `_wait_for_text_response()`, then `_upload_file_to_gemini()`
- **After line 654** (`gemini_generate_audio` closes): add the four new `@mcp.tool()` functions
- **Lines 1–14** (module docstring): update to list new tools

---

## Task 1: MIME check helper + image memory store + memory tools

Add `_get_mime()`, `_image_memory`/`_memory_lock`, and the two memory MCP tools.

**Files:**
- Modify: `pydantic-agents/gemini_web_agent/agent.py` — lines 108–110 (after `_gen_lock`) + end of tools section
- Create: `pydantic-agents/tests/test_gemini_web_agent.py`

- [ ] **Step 1: Add `_MAGIC`, `_get_mime()`, `_image_memory`, `_memory_lock` after `_gen_lock` line**

In `agent.py`, after the line `_gen_lock = asyncio.Lock()` (currently line 108), insert:

```python
# Image memory store — label → absolute path (in-process only)
_image_memory: dict[str, str] = {}
_memory_lock = asyncio.Lock()

# MIME magic-byte check (PNG and JPEG only; WEBP excluded — Gemini upload may reject it)
_MAGIC: list[tuple[bytes, str]] = [
    (b"\x89PNG", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
]


def _get_mime(path: str) -> Optional[str]:
    """Return 'image/png' or 'image/jpeg' if the file header matches; None otherwise."""
    try:
        with open(path, "rb") as f:
            header = f.read(8)
        for magic, mime in _MAGIC:
            if header.startswith(magic):
                return mime
        return None
    except OSError:
        return None
```

- [ ] **Step 2: Add `gemini_remember_image` and `gemini_recall_image` tools before `if __name__`**

In `agent.py`, after the closing of `gemini_generate_audio` (before `if __name__ == "__main__":`), insert:

```python
@mcp.tool()
async def gemini_remember_image(image_path: str, label: str) -> str:
    """Store a local image path under a named label for later retrieval.
    Returns: 'Remembered \\'<label>\\' → <abs_path>' or 'Error: ...'"""
    if not label.strip():
        return "Error: label cannot be empty"
    abs_path = os.path.abspath(image_path)
    if not os.path.exists(abs_path):
        return f"Error: file not found: {abs_path}"
    async with _memory_lock:
        _image_memory[label] = abs_path
    return f"Remembered '{label}' → {abs_path}"


@mcp.tool()
async def gemini_recall_image(label: str) -> str:
    """Retrieve a stored image path by label.
    Returns: '/abs/path/image.png' or 'Error: no image remembered as \\'<label>\\''"""
    if not label.strip():
        return "Error: label cannot be empty"
    async with _memory_lock:
        path = _image_memory.get(label)
    if path is None:
        return f"Error: no image remembered as '{label}'"
    return path
```

- [ ] **Step 3: Verify syntax**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m py_compile gemini_web_agent/agent.py && echo "OK"
```

Expected: `OK`

- [ ] **Step 4: Create test file with tests for `_get_mime` and memory tools**

Create `pydantic-agents/tests/test_gemini_web_agent.py`:

```python
"""Tests for gemini_web_agent.agent — MIME check, image memory tools,
and mocked versions of gemini_search and gemini_edit_image."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
import gemini_web_agent.agent as agent_mod


@pytest.fixture(autouse=True)
def reset_memory():
    """Reset module-level memory state between every test."""
    agent_mod._image_memory.clear()
    yield
    agent_mod._image_memory.clear()


# ── _get_mime ──────────────────────────────────────────────────────────────────

def test_get_mime_png(tmp_path):
    f = tmp_path / "img.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    assert agent_mod._get_mime(str(f)) == "image/png"


def test_get_mime_jpeg(tmp_path):
    f = tmp_path / "img.jpg"
    f.write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 100)
    assert agent_mod._get_mime(str(f)) == "image/jpeg"


def test_get_mime_unknown(tmp_path):
    f = tmp_path / "img.webp"
    f.write_bytes(b"RIFF\x00\x00\x00\x00WEBP" + b"\x00" * 100)
    assert agent_mod._get_mime(str(f)) is None


def test_get_mime_missing_file():
    assert agent_mod._get_mime("/does/not/exist.png") is None


# ── gemini_remember_image ──────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_remember_stores_abs_path(tmp_path):
    f = tmp_path / "test.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n")
    result = await agent_mod.gemini_remember_image(str(f), "hero")
    assert "hero" in result
    assert str(f) in result
    assert agent_mod._image_memory["hero"] == str(f)


@pytest.mark.asyncio
async def test_remember_rejects_empty_label(tmp_path):
    f = tmp_path / "test.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n")
    result = await agent_mod.gemini_remember_image(str(f), "")
    assert result.startswith("Error:")
    assert "empty" in result


@pytest.mark.asyncio
async def test_remember_rejects_whitespace_label(tmp_path):
    f = tmp_path / "test.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n")
    result = await agent_mod.gemini_remember_image(str(f), "   ")
    assert result.startswith("Error:")


@pytest.mark.asyncio
async def test_remember_rejects_missing_file():
    result = await agent_mod.gemini_remember_image("/no/such/file.png", "x")
    assert result.startswith("Error:")
    assert "not found" in result


# ── gemini_recall_image ────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_recall_returns_stored_path(tmp_path):
    f = tmp_path / "img.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n")
    await agent_mod.gemini_remember_image(str(f), "bg")
    result = await agent_mod.gemini_recall_image("bg")
    assert result == str(f)


@pytest.mark.asyncio
async def test_recall_missing_label():
    result = await agent_mod.gemini_recall_image("nonexistent")
    assert result.startswith("Error:")
    assert "nonexistent" in result


@pytest.mark.asyncio
async def test_recall_empty_label():
    result = await agent_mod.gemini_recall_image("")
    assert result.startswith("Error:")
    assert "empty" in result
```

- [ ] **Step 5: Run the new tests**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m pytest tests/test_gemini_web_agent.py -v
```

Expected: All tests PASS (no browser required — pure logic tests).

- [ ] **Step 6: Commit**

```bash
cd /home/neuroclaw-v1/pydantic-agents
git add gemini_web_agent/agent.py tests/test_gemini_web_agent.py
git commit -m "feat(gemini-web): add _get_mime, image memory store, remember/recall tools"
```

---

## Task 2: `_wait_for_text_response()` helper

Add the DOM polling helper that extracts completed text responses from Gemini.

**Files:**
- Modify: `pydantic-agents/gemini_web_agent/agent.py` — insert after `_wait_for_stop_button_gone`

- [ ] **Step 1: Insert `_wait_for_text_response()` after `_wait_for_stop_button_gone()`**

In `agent.py`, after the closing of `_wait_for_stop_button_gone` (after the `pass` on line 238), insert:

```python
async def _wait_for_text_response(page: Page) -> str:
    """Wait for Gemini to produce a complete text response and extract it.

    Returns formatted 'answer: <text>\\nsources:\\n- [title](url)' string.
    Returns 'REFUSAL:<text>' if refusal phrases are detected.
    Raises asyncio.TimeoutError after 60s.

    Note: Citation extraction is best-effort. Gemini renders citations as [1][2]
    footnotes with a collapsible Sources section; links in a collapsed section
    may not be present in the DOM at extraction time.
    """
    # Wait for model-response element to appear (up to 30s)
    try:
        await page.wait_for_selector("model-response", timeout=30_000)
    except Exception:
        pass

    # Use existing stop-button monitor to detect generation completion.
    # Without this, the stability check fires immediately on the empty
    # initial response before Gemini starts generating.
    await _wait_for_stop_button_gone(page, timeout=5.0)

    # Stability check: two consecutive identical non-empty polls = done
    loop = asyncio.get_event_loop()
    deadline = loop.time() + 60
    prev_text = ""
    current_text = ""
    while loop.time() < deadline:
        try:
            els = await page.query_selector_all(
                "model-response p, response-container p"
            )
            parts = []
            for el in els:
                t = await el.inner_text()
                if t:
                    parts.append(t)
            current_text = "\n".join(parts).strip()
        except Exception:
            current_text = ""

        if current_text and current_text == prev_text:
            break
        prev_text = current_text
        await asyncio.sleep(1)
    else:
        raise asyncio.TimeoutError()

    if not current_text:
        raise asyncio.TimeoutError()

    # Refusal detection — matches phrases used in _wait_for_and_save_image/_audio
    for phrase in ("i can't", "i'm unable", "i cannot", "i'm not able"):
        if phrase in current_text.lower():
            return f"REFUSAL:{current_text}"

    # Extract citation links from model-response (best-effort; see docstring)
    sources: list[str] = []
    try:
        link_els = await page.query_selector_all(
            'model-response a[href^="http"], response-container a[href^="http"]'
        )
        seen: set[str] = set()
        for link_el in link_els:
            href = await link_el.get_attribute("href") or ""
            if not href or href in seen:
                continue
            seen.add(href)
            title = (await link_el.inner_text()).strip() or href
            sources.append(f"- [{title}]({href})")
    except Exception:
        pass

    result = f"answer: {current_text}"
    if sources:
        result += "\nsources:\n" + "\n".join(sources)
    return result
```

- [ ] **Step 2: Verify syntax**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m py_compile gemini_web_agent/agent.py && echo "OK"
```

Expected: `OK`

- [ ] **Step 3: Add tests for `_wait_for_text_response`**

Append to `pydantic-agents/tests/test_gemini_web_agent.py`:

```python
# ── _wait_for_text_response ────────────────────────────────────────────────────

def _make_page_with_text(text: str, hrefs: list[str] | None = None) -> MagicMock:
    """Return a mock Page that simulates a completed Gemini text response."""
    page = MagicMock()
    page.url = "https://gemini.google.com/app"

    # wait_for_selector succeeds immediately
    page.wait_for_selector = AsyncMock(return_value=MagicMock())

    # query_selector_all for paragraphs returns one element with the given text
    p_el = MagicMock()
    p_el.inner_text = AsyncMock(return_value=text)
    page.query_selector_all = AsyncMock(side_effect=lambda sel: (
        asyncio.coroutine(lambda: [p_el])()
        if "p" in sel
        else asyncio.coroutine(lambda: [])()
    ))

    # No stop-button (already gone — generation complete)
    async def no_stop(sel, **kw):
        raise Exception("not found")
    page.wait_for_selector = AsyncMock(side_effect=no_stop)

    return page


@pytest.mark.asyncio
async def test_wait_for_text_response_stable_text():
    """Two identical polls should resolve with the answer."""
    page = MagicMock()
    page.wait_for_selector = AsyncMock(side_effect=Exception("skip"))

    call_count = 0

    async def mock_qsa(sel):
        nonlocal call_count
        call_count += 1
        el = MagicMock()
        el.inner_text = AsyncMock(return_value="Paris is the capital of France.")
        return [el] if "p" in sel else []

    page.query_selector_all = mock_qsa

    with patch.object(agent_mod, "_wait_for_stop_button_gone", new=AsyncMock()):
        result = await agent_mod._wait_for_text_response(page)

    assert result.startswith("answer: Paris is the capital of France.")


@pytest.mark.asyncio
async def test_wait_for_text_response_refusal():
    """Refusal phrases should be returned as REFUSAL:<text>."""
    page = MagicMock()
    page.wait_for_selector = AsyncMock(side_effect=Exception("skip"))

    async def mock_qsa(sel):
        el = MagicMock()
        el.inner_text = AsyncMock(return_value="I can't help with that request.")
        return [el] if "p" in sel else []

    page.query_selector_all = mock_qsa

    with patch.object(agent_mod, "_wait_for_stop_button_gone", new=AsyncMock()):
        result = await agent_mod._wait_for_text_response(page)

    assert result.startswith("REFUSAL:")
```

- [ ] **Step 4: Run tests**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m pytest tests/test_gemini_web_agent.py -v
```

Expected: All tests PASS.

- [ ] **Step 5: Commit**

```bash
cd /home/neuroclaw-v1/pydantic-agents
git add gemini_web_agent/agent.py tests/test_gemini_web_agent.py
git commit -m "feat(gemini-web): add _wait_for_text_response helper"
```

---

## Task 3: `gemini_search()` tool

**Files:**
- Modify: `pydantic-agents/gemini_web_agent/agent.py` — add tool before `if __name__`

- [ ] **Step 1: Add `gemini_search()` after `gemini_recall_image()`**

In `agent.py`, after `gemini_recall_image` (before `if __name__ == "__main__":`), insert:

```python
@mcp.tool()
async def gemini_search(query: str) -> str:
    """Search the web via Gemini's Google-grounded AI.
    Requires a saved session (run gemini_setup or gemini_import_cookies first).
    Returns: 'answer: <text>\\nsources:\\n- [title](url)\\n...'
    On refusal: 'REFUSAL:<text>'  On timeout: 'Error: search timed out after 60s'"""
    if not _profile_exists():
        return "Error: run gemini_setup or gemini_import_cookies first"

    async with _gen_lock:
        try:
            _, ctx = await _get_gen_context()
            page = await _get_or_open_page(ctx)
            # Navigate to a fresh conversation to avoid context bleed from
            # prior searches or generation calls in the same session.
            await page.goto(_GEMINI_APP_URL, wait_until="domcontentloaded")
            try:
                await _ensure_gemini_ready(page)
            except RuntimeError as e:
                if "session_expired" in str(e):
                    return "Error: session expired — run gemini_setup or gemini_import_cookies"
                raise

            await _submit_prompt(page, query)

            try:
                result = await _wait_for_text_response(page)
            except asyncio.TimeoutError:
                await _reset_gen_context()
                return "Error: search timed out after 60s"

            return result
        except FileNotFoundError:
            return "Error: run playwright install chromium"
        except Exception as exc:
            await _reset_gen_context()
            return f"Error: {exc}"
```

- [ ] **Step 2: Verify syntax**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m py_compile gemini_web_agent/agent.py && echo "OK"
```

Expected: `OK`

- [ ] **Step 3: Add tests for `gemini_search`**

Append to `pydantic-agents/tests/test_gemini_web_agent.py`:

```python
# ── gemini_search ──────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_gemini_search_no_profile(monkeypatch):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: False)
    result = await agent_mod.gemini_search("test query")
    assert result.startswith("Error:")
    assert "gemini_setup" in result


@pytest.mark.asyncio
async def test_gemini_search_session_expired(monkeypatch):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)

    async def fake_ensure(page):
        raise RuntimeError("session_expired")

    with patch.object(agent_mod, "_get_gen_context", new=AsyncMock(return_value=(MagicMock(), MagicMock()))), \
         patch.object(agent_mod, "_get_or_open_page", new=AsyncMock(return_value=MagicMock())), \
         patch.object(agent_mod, "_ensure_gemini_ready", new=fake_ensure):
        result = await agent_mod.gemini_search("what is python")

    assert "session expired" in result


@pytest.mark.asyncio
async def test_gemini_search_returns_answer(monkeypatch):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)
    page = MagicMock()
    page.goto = AsyncMock()

    with patch.object(agent_mod, "_get_gen_context", new=AsyncMock(return_value=(MagicMock(), MagicMock()))), \
         patch.object(agent_mod, "_get_or_open_page", new=AsyncMock(return_value=page)), \
         patch.object(agent_mod, "_ensure_gemini_ready", new=AsyncMock()), \
         patch.object(agent_mod, "_submit_prompt", new=AsyncMock()), \
         patch.object(agent_mod, "_wait_for_text_response", new=AsyncMock(return_value="answer: Python is a language.")):
        result = await agent_mod.gemini_search("what is python")

    assert result == "answer: Python is a language."


@pytest.mark.asyncio
async def test_gemini_search_timeout_resets_context(monkeypatch):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)
    page = MagicMock()
    page.goto = AsyncMock()

    reset_called = []

    async def fake_reset():
        reset_called.append(True)

    with patch.object(agent_mod, "_get_gen_context", new=AsyncMock(return_value=(MagicMock(), MagicMock()))), \
         patch.object(agent_mod, "_get_or_open_page", new=AsyncMock(return_value=page)), \
         patch.object(agent_mod, "_ensure_gemini_ready", new=AsyncMock()), \
         patch.object(agent_mod, "_submit_prompt", new=AsyncMock()), \
         patch.object(agent_mod, "_wait_for_text_response", new=AsyncMock(side_effect=asyncio.TimeoutError())), \
         patch.object(agent_mod, "_reset_gen_context", new=fake_reset):
        result = await agent_mod.gemini_search("slow query")

    assert "timed out" in result
    assert len(reset_called) == 1
```

- [ ] **Step 4: Run tests**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m pytest tests/test_gemini_web_agent.py -v
```

Expected: All tests PASS.

- [ ] **Step 5: Commit**

```bash
cd /home/neuroclaw-v1/pydantic-agents
git add gemini_web_agent/agent.py tests/test_gemini_web_agent.py
git commit -m "feat(gemini-web): add gemini_search tool"
```

---

## Task 4: `_upload_file_to_gemini()` helper

**Files:**
- Modify: `pydantic-agents/gemini_web_agent/agent.py` — insert after `_wait_for_text_response`

- [ ] **Step 1: Insert `_upload_file_to_gemini()` after `_wait_for_text_response()`**

In `agent.py`, directly after the closing of `_wait_for_text_response`, insert:

```python
async def _upload_file_to_gemini(page: Page, file_path: str) -> None:
    """Attach a local image file to the Gemini chat input.

    Strategy 1: Click upload/attach button → intercept file chooser dialog →
    set_files(). Waits up to 10s for a thumbnail/preview to confirm upload.

    Strategy 2 (fallback): Locate hidden input[type=file] and set_input_files()
    directly without clicking any button.

    Raises RuntimeError('upload_failed') if no strategy succeeds.
    """
    _UPLOAD_BTN_SELS = [
        'button[aria-label*="Upload"]',
        'button[aria-label*="Add image"]',
        'button[aria-label*="attach"]',
        'button[aria-label*="Attach"]',
        '[aria-label*="upload"]',
        '[data-test-id*="upload"]',
    ]
    _THUMBNAIL_SELS = [
        '[class*="upload-preview"]',
        '[class*="attachment"]',
        'img[alt*="upload"]',
        '[aria-label*="Uploaded"]',
        'img[src^="blob:"]',
    ]

    async def _wait_for_thumbnail() -> bool:
        for thumb_sel in _THUMBNAIL_SELS:
            try:
                await page.wait_for_selector(thumb_sel, timeout=10_000)
                return True
            except Exception:
                pass
        return False

    # Strategy 1: click button → file chooser
    for sel in _UPLOAD_BTN_SELS:
        try:
            btn = await page.wait_for_selector(sel, timeout=2_000)
            if not btn:
                continue
            try:
                async with page.expect_file_chooser(timeout=3_000) as fc_info:
                    await btn.click()
                file_chooser = await fc_info.value
                await file_chooser.set_files(file_path)
                await _wait_for_thumbnail()
                return
            except Exception:
                pass
        except Exception:
            pass

    # Strategy 2: hidden input[type=file] directly
    try:
        file_input = await page.query_selector('input[type="file"]')
        if file_input:
            await file_input.set_input_files(file_path)
            await _wait_for_thumbnail()
            return
    except Exception:
        pass

    raise RuntimeError("upload_failed")
```

- [ ] **Step 2: Verify syntax**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m py_compile gemini_web_agent/agent.py && echo "OK"
```

Expected: `OK`

- [ ] **Step 3: Commit** (no new tests — `_upload_file_to_gemini` is pure Playwright browser interaction, only testable live)

```bash
cd /home/neuroclaw-v1/pydantic-agents
git add gemini_web_agent/agent.py
git commit -m "feat(gemini-web): add _upload_file_to_gemini helper"
```

---

## Task 5: `gemini_edit_image()` tool

**Files:**
- Modify: `pydantic-agents/gemini_web_agent/agent.py` — add tool before `if __name__`
- Modify: `pydantic-agents/tests/test_gemini_web_agent.py` — add tests

- [ ] **Step 1: Add `gemini_edit_image()` after `gemini_search()`**

In `agent.py`, after `gemini_search` (before `if __name__ == "__main__":`), insert:

```python
@mcp.tool()
async def gemini_edit_image(image_path: str, prompt: str) -> str:
    """Upload a local image to Gemini and apply an edit prompt.
    Requires a saved session (run gemini_setup or gemini_import_cookies first).
    image_path: absolute path to a PNG or JPEG file.
    Returns: 'path: /abs/path/result.png\\ndescription: <prompt>'"""
    if not _profile_exists():
        return "Error: run gemini_setup or gemini_import_cookies first"

    abs_path = os.path.abspath(image_path)
    if not os.path.exists(abs_path):
        return f"Error: image file not found: {abs_path}"
    if _get_mime(abs_path) is None:
        return "Error: unsupported image format (PNG and JPEG only)"

    async with _gen_lock:
        try:
            _, ctx = await _get_gen_context()
            page = await _get_or_open_page(ctx)
            # Navigate to a fresh conversation — required so stale context from
            # prior searches or generations doesn't cause Gemini to misinterpret
            # the edit prompt.
            await page.goto(_GEMINI_APP_URL, wait_until="domcontentloaded")
            try:
                await _ensure_gemini_ready(page)
            except RuntimeError as e:
                if "session_expired" in str(e):
                    return "Error: session expired — run gemini_setup or gemini_import_cookies"
                raise

            try:
                await _upload_file_to_gemini(page, abs_path)
            except RuntimeError as e:
                if "upload_failed" in str(e):
                    return "Error: could not attach image — check Gemini UI for upload button changes"
                raise

            # Type prompt WITHOUT calling _submit_prompt() — _submit_prompt does
            # Ctrl+A + Delete which deletes the attachment chip from the
            # contenteditable div before the message is sent.
            inp = await _find_input(page)
            await inp.click()
            await page.keyboard.type(prompt, delay=20)
            sent = False
            for sel in _SEND_SELECTORS:
                try:
                    btn = await page.wait_for_selector(sel, timeout=2_000)
                    if btn:
                        await btn.click()
                        sent = True
                        break
                except Exception:
                    pass
            if not sent:
                await page.keyboard.press("Enter")

            try:
                result = await _wait_for_and_save_image(page)
            except asyncio.TimeoutError:
                await _reset_gen_context()
                return "Error: image generation timed out after 270s"

            if result.startswith("REFUSAL:"):
                return result[8:]
            return f"path: {result}\ndescription: {prompt}"
        except FileNotFoundError:
            return "Error: run playwright install chromium"
        except Exception as exc:
            await _reset_gen_context()
            return f"Error: {exc}"
```

- [ ] **Step 2: Verify syntax**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m py_compile gemini_web_agent/agent.py && echo "OK"
```

Expected: `OK`

- [ ] **Step 3: Add tests for `gemini_edit_image`**

Append to `pydantic-agents/tests/test_gemini_web_agent.py`:

```python
# ── gemini_edit_image ──────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_edit_image_no_profile(monkeypatch):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: False)
    result = await agent_mod.gemini_edit_image("/some/img.png", "make it blue")
    assert result.startswith("Error:")
    assert "gemini_setup" in result


@pytest.mark.asyncio
async def test_edit_image_file_not_found(monkeypatch):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)
    result = await agent_mod.gemini_edit_image("/does/not/exist.png", "edit it")
    assert result.startswith("Error:")
    assert "not found" in result


@pytest.mark.asyncio
async def test_edit_image_unsupported_format(monkeypatch, tmp_path):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)
    f = tmp_path / "img.webp"
    f.write_bytes(b"RIFF\x00\x00\x00\x00WEBP" + b"\x00" * 100)
    result = await agent_mod.gemini_edit_image(str(f), "edit it")
    assert result.startswith("Error:")
    assert "unsupported" in result


@pytest.mark.asyncio
async def test_edit_image_upload_failed(monkeypatch, tmp_path):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)
    f = tmp_path / "img.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    page = MagicMock()
    page.goto = AsyncMock()

    async def fail_upload(page, path):
        raise RuntimeError("upload_failed")

    with patch.object(agent_mod, "_get_gen_context", new=AsyncMock(return_value=(MagicMock(), MagicMock()))), \
         patch.object(agent_mod, "_get_or_open_page", new=AsyncMock(return_value=page)), \
         patch.object(agent_mod, "_ensure_gemini_ready", new=AsyncMock()), \
         patch.object(agent_mod, "_upload_file_to_gemini", new=fail_upload):
        result = await agent_mod.gemini_edit_image(str(f), "make it blue")

    assert "could not attach" in result


@pytest.mark.asyncio
async def test_edit_image_success(monkeypatch, tmp_path):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)
    f = tmp_path / "img.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    out = tmp_path / "result.png"
    out.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    page = MagicMock()
    page.goto = AsyncMock()
    page.keyboard = MagicMock()
    page.keyboard.type = AsyncMock()
    page.keyboard.press = AsyncMock()
    inp = MagicMock()
    inp.click = AsyncMock()

    with patch.object(agent_mod, "_get_gen_context", new=AsyncMock(return_value=(MagicMock(), MagicMock()))), \
         patch.object(agent_mod, "_get_or_open_page", new=AsyncMock(return_value=page)), \
         patch.object(agent_mod, "_ensure_gemini_ready", new=AsyncMock()), \
         patch.object(agent_mod, "_upload_file_to_gemini", new=AsyncMock()), \
         patch.object(agent_mod, "_find_input", new=AsyncMock(return_value=inp)), \
         patch.object(agent_mod, "_wait_for_and_save_image", new=AsyncMock(return_value=str(out))):
        result = await agent_mod.gemini_edit_image(str(f), "make background white")

    assert result.startswith("path:")
    assert "make background white" in result


@pytest.mark.asyncio
async def test_edit_image_timeout_resets_context(monkeypatch, tmp_path):
    monkeypatch.setattr(agent_mod, "_profile_exists", lambda: True)
    f = tmp_path / "img.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    page = MagicMock()
    page.goto = AsyncMock()
    page.keyboard = MagicMock()
    page.keyboard.type = AsyncMock()
    page.keyboard.press = AsyncMock()
    inp = MagicMock()
    inp.click = AsyncMock()

    reset_called = []

    async def fake_reset():
        reset_called.append(True)

    with patch.object(agent_mod, "_get_gen_context", new=AsyncMock(return_value=(MagicMock(), MagicMock()))), \
         patch.object(agent_mod, "_get_or_open_page", new=AsyncMock(return_value=page)), \
         patch.object(agent_mod, "_ensure_gemini_ready", new=AsyncMock()), \
         patch.object(agent_mod, "_upload_file_to_gemini", new=AsyncMock()), \
         patch.object(agent_mod, "_find_input", new=AsyncMock(return_value=inp)), \
         patch.object(agent_mod, "_wait_for_and_save_image", new=AsyncMock(side_effect=asyncio.TimeoutError())), \
         patch.object(agent_mod, "_reset_gen_context", new=fake_reset):
        result = await agent_mod.gemini_edit_image(str(f), "add snow")

    assert "timed out" in result
    assert len(reset_called) == 1
```

- [ ] **Step 4: Run tests**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m pytest tests/test_gemini_web_agent.py -v
```

Expected: All tests PASS.

- [ ] **Step 5: Commit**

```bash
cd /home/neuroclaw-v1/pydantic-agents
git add gemini_web_agent/agent.py tests/test_gemini_web_agent.py
git commit -m "feat(gemini-web): add gemini_edit_image tool"
```

---

## Task 6: Update module docstring

**Files:**
- Modify: `pydantic-agents/gemini_web_agent/agent.py` — lines 1–14

- [ ] **Step 1: Replace the module docstring**

Replace the existing docstring (lines 1–14) with:

```python
"""Gemini web agent — image generation (Nano Banana / Imagen), audio generation
(Lyra), web search, and image editing via gemini.google.com, exposed as FastMCP.

Tools:
  gemini_setup()                             — open visible browser for first-time Google login
  gemini_setup_complete()                    — close setup browser, save session profile
  gemini_import_cookies(cookies_path)        — import Cookie-Editor JSON export (VPS setup)
  gemini_generate_image(prompt)              — text → image file (Nano Banana / Imagen 3)
  gemini_generate_audio(prompt)              — text → audio file (Lyra)
  gemini_search(query)                       — Google-grounded web search → answer + cited sources
  gemini_edit_image(image_path, prompt)      — upload local image + edit prompt → edited image
  gemini_remember_image(image_path, label)   — store image path under a named label
  gemini_recall_image(label)                 — retrieve stored image path by label

Returns:
  generate_image:  "path: /abs/path/image.png\\ndescription: <prompt>"
  generate_audio:  "path: /abs/path/audio.mp3\\ndescription: <prompt>"
  search:          "answer: <text>\\nsources:\\n- [title](url)\\n..."
  edit_image:      "path: /abs/path/result.png\\ndescription: <prompt>"
  remember_image:  "Remembered '<label>' → <abs_path>"
  recall_image:    "/abs/path/image.png"
"""
```

- [ ] **Step 2: Verify syntax + run full test suite**

```bash
cd /home/neuroclaw-v1/pydantic-agents
python -m py_compile gemini_web_agent/agent.py && echo "syntax OK"
python -m pytest tests/test_gemini_web_agent.py -v
```

Expected: `syntax OK`, all tests PASS.

- [ ] **Step 3: Final commit**

```bash
cd /home/neuroclaw-v1/pydantic-agents
git add gemini_web_agent/agent.py
git commit -m "feat(gemini-web): update module docstring for new tools

Adds gemini_search, gemini_edit_image, gemini_remember_image,
gemini_recall_image to the module-level tool listing."
```

---

## Post-implementation smoke test (manual, requires running container)

After deploying (`docker compose up -d --build gemini-web-agent`):

1. **Search:** `gemini_search("what is the capital of France")` → expect `answer: Paris ...`
2. **Edit:** `gemini_edit_image("/data/outputs/images/some.png", "make the background white")` → expect `path: /data/outputs/images/<uuid>.png`
3. **Memory round-trip:** `gemini_remember_image("/data/outputs/images/some.png", "hero")` then `gemini_recall_image("hero")` → expect the same path back
4. **Empty label guard:** `gemini_recall_image("")` → expect `Error: label cannot be empty`

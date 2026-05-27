# Gemini Search & Image Editing — Design Spec

**Date:** 2026-05-27  
**Status:** Approved  
**Scope:** Extend `pydantic-agents/gemini_web_agent/agent.py` (port 7111) with web search and image editing capabilities.

---

## Overview

The existing `gemini_web_agent` handles image generation (Imagen 3 / Nano Banana) and audio generation (Lyra) via Playwright browser automation of `gemini.google.com`. This spec adds three new capabilities to the same agent:

1. **Web search** — submit a query, capture Gemini's Google-grounded text response with cited sources
2. **Image editing** — upload a local image + edit prompt, capture the output image
3. **Image memory** — label→path store so agents can reference images by name across turns

All new tools reuse the existing auth/cookie setup, persistent browser session, and output directory config. No new API keys or Python dependencies required.

---

## New Tools

### `gemini_search(query: str) → str`

Submits a text query to Gemini and returns a web-grounded answer with cited sources.

**Input:** Free-text query string  
**Output:**
```
answer: <response text>
sources:
- [Title](https://url)
- [Title](https://url)
```
If no sources are found, sources section is omitted. If a refusal is detected, returns `REFUSAL:<text>`. On timeout (270s), returns `Error: search timed out`.

**Behavior:**
- Requires an active session profile (same gate as `gemini_generate_image`)
- Acquires `_gen_lock`, reuses `_get_gen_context()` + `_get_or_open_page()`
- Navigates to `_GEMINI_APP_URL` for a fresh conversation context before each search
- Calls `_ensure_gemini_ready(page)` — raises `session_expired` if auth wall detected
- Calls `_submit_prompt(page, query)` — existing helper, unchanged
- Calls `_wait_for_text_response(page)` — new helper (see below)
- On `asyncio.TimeoutError`: calls `await _reset_gen_context()` before returning error
- Returns formatted answer + sources string

---

### `gemini_edit_image(image_path: str, prompt: str) → str`

Uploads a local image file to the Gemini chat and applies an edit prompt, returning the edited image.

**Input:**
- `image_path`: Absolute path to a PNG or JPEG file
- `prompt`: Edit instruction (e.g. "make the background white", "add snow")

**Output:** `path: /abs/path/result.png\ndescription: <prompt>`  
On error: `Error: <reason>`

**Behavior:**
- Validates `image_path` exists and is PNG/JPEG (magic-byte check — replicate `_get_mime()` inline from `grok_image_agent`)
- Acquires `_gen_lock`, reuses persistent browser context
- Navigates to `_GEMINI_APP_URL` for a fresh conversation context (required — stale context from prior searches/generations will cause Gemini to misinterpret the edit prompt)
- Calls `_ensure_gemini_ready(page)` — raises `session_expired` if auth wall detected
- Calls `_upload_file_to_gemini(page, image_path)` — new helper (see below)
- Types prompt directly via `page.keyboard.type(prompt, delay=20)` **without** calling `_submit_prompt()` — `_submit_prompt()` does `Ctrl+A + Delete` which deletes the attachment chip from the contenteditable div before the prompt is sent
- Sends via `_SEND_SELECTORS` loop, falls back to `Enter` (same logic as `_submit_prompt`, minus the clear step)
- Calls `_wait_for_and_save_image(page)` — **existing helper, unchanged** — saves output to `GEMINI_IMAGE_OUTPUT_DIR`
- On `asyncio.TimeoutError`: calls `await _reset_gen_context()` before returning error
- Returns `path: /abs/path/result.png\ndescription: <prompt>`

---

### `gemini_remember_image(image_path: str, label: str) → str`

Stores an image path under a named label in the module-level memory store.

**Output:** `Remembered '<label>' → <abs_path>` or `Error: file not found`

---

### `gemini_recall_image(label: str) → str`

Retrieves a stored image path by label.

**Output:** `/abs/path/image.png` or `Error: no image remembered as '<label>'`

Guard: if `label.strip()` is empty, return `Error: label cannot be empty`.

---

## New Internal Helpers

### `_wait_for_text_response(page: Page) → str`

Polls the Gemini DOM for a completed text response.

**Algorithm:**
1. Wait for `model-response` to appear (up to 30s)
2. Call `await _wait_for_stop_button_gone(page, timeout=5.0)` — existing helper that watches for the stop-generation button to appear then disappear, signalling generation is complete. Without this, the stability check fires immediately on the empty initial response before Gemini starts generating.
3. Stability check: poll every 1s, compare response text across two consecutive polls — if identical and non-empty, consider complete
4. Hard timeout: 60s total (text responses typically complete in 5–30s; 60s is ample)
5. Extract text: `model-response p` elements joined with newlines
6. Extract citations: `model-response a[href^="http"]` — title = link text or href domain, url = href. Note: Gemini renders citations as `[1][2]` footnotes with a collapsible Sources section; citation extraction is best-effort and may miss footnote-to-URL associations if the section is collapsed.
7. Return formatted `answer: ...\nsources:\n- ...` string

**Refusal detection:** If response text contains known refusal phrases ("I can't", "I'm unable", "I cannot", "I'm not able"), return `REFUSAL:<text>`.

### `_upload_file_to_gemini(page: Page, file_path: str) → None`

Attaches a local file to the Gemini chat input before submitting a prompt.

**Algorithm:**
1. Try clicking the attachment/image button (selectors: `button[aria-label*="Upload"]`, `button[aria-label*="Add image"]`, `button[data-test-id*="upload"]`, `[aria-label*="attach"]`)
2. If a file input appears (`input[type="file"]`), call `page.set_input_files(selector, file_path)` 
3. Fallback: locate hidden `input[type="file"]` directly and call `set_input_files` without clicking
4. Wait for a thumbnail/preview indicator to confirm upload succeeded (up to 10s)
5. Raise `RuntimeError("upload_failed")` if no confirmation

---

## Session & Locking

All four generation tools (`gemini_generate_image`, `gemini_generate_audio`, `gemini_search`, `gemini_edit_image`) share:

- `_gen_context` / `_gen_playwright` — one persistent Chromium session
- `_gen_lock` — `asyncio.Lock()` — sequential requests, no concurrent DOM corruption
- `_get_gen_context()` — lazy init + reconnect on stale context
- `_ensure_gemini_ready(page)` — navigates if needed, raises `session_expired` if auth wall

No changes to the session/lock infrastructure.

---

## Memory Store

Module-level dict, not persisted to disk (in-memory only, lives as long as the container):

```python
_image_memory: dict[str, str] = {}
_memory_lock = asyncio.Lock()
```

`gemini_remember_image` validates the file exists before storing. `gemini_recall_image` returns an error string (not an exception) if the label is not found — consistent with how `grok_image_agent` handles misses.

---

## Output Directories

| Capability | Output Dir |
|------------|-----------|
| Image generation (existing) | `GEMINI_IMAGE_OUTPUT_DIR` |
| Image editing (new) | `GEMINI_IMAGE_OUTPUT_DIR` (same) |
| Audio generation (existing) | `GEMINI_AUDIO_OUTPUT_DIR` |
| Search (new) | No file output — text only |

No new environment variables or Docker volumes needed.

---

## Error Handling

| Condition | Return value |
|-----------|-------------|
| No session profile | `Error: run gemini_setup or gemini_import_cookies first` |
| Session expired (auth wall) | `Error: session expired — run gemini_setup or gemini_import_cookies` |
| Playwright not installed | `Error: run playwright install chromium` |
| Upload failed | `Error: could not attach image — check Gemini UI for upload button changes` |
| Image file not found | `Error: image file not found: <path>` |
| Unsupported image format | `Error: unsupported image format (PNG and JPEG only)` |
| Search timeout | `Error: search timed out after 60s` |
| Edit image timeout | `Error: image generation timed out after 270s` |
| Refusal | `REFUSAL:<extracted text>` |
| Generic exception | `Error: <exc>` |

---

## Files Changed

| File | Change |
|------|--------|
| `pydantic-agents/gemini_web_agent/agent.py` | Add `_wait_for_text_response()`, `_upload_file_to_gemini()`, `_image_memory`, `_memory_lock`, `gemini_search()`, `gemini_edit_image()`, `gemini_remember_image()`, `gemini_recall_image()` |
| `pydantic-agents/docker-compose.yml` | No changes needed (same container, same port, same volumes) |

No new dependencies. No new Docker volumes. No schema changes.

---

## Out of Scope

- Gemini API key integration (browser automation only)
- Audio editing
- Multi-turn search conversations (single-query tool only)
- Persistent image memory across container restarts
- Parallel/concurrent requests (sequential by design via `_gen_lock`)

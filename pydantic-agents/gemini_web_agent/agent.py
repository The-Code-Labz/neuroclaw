"""Gemini web agent — Google-grounded web search via gemini.google.com, exposed as FastMCP.

Image generation, audio generation, and image editing tools were REMOVED 2026-07-27:
Gemini's image/audio entitlement gate (__Secure-1PSIDTS cookie) expires within
minutes of issuance and does not survive browser automation — this is a known,
widely-reported limitation of scraping gemini.google.com (see GitHub
HanaokaYuzu/Gemini-API#6), not a NeuroClaw bug. Unlike the ChatGPT web sidecar
(whose "270s timeout" was a real, fixable CDP-marshaling bug), there is no code
fix available here. Use abacus_image / voidai_image / venice_image for reliable
image generation instead.

Tools:
  gemini_setup()                             — open visible browser for first-time Google login
  gemini_setup_complete()                    — close setup browser, save session profile
  gemini_import_cookies(cookies_path)        — import Cookie-Editor JSON export (VPS setup)
  gemini_load_storage_state(path)            — import Playwright storage_state.json (extension sync)
  gemini_search(query)                       — Google-grounded web search → answer + cited sources
  gemini_remember_image(image_path, label)   — store image path under a named label
  gemini_recall_image(label)                 — retrieve stored image path by label

Returns:
  search:          "answer: <text>\\nsources:\\n- [title](url)\\n..."
  remember_image:  "Remembered '<label>' → <abs_path>"
  recall_image:    "/abs/path/image.png"
"""

from __future__ import annotations

import asyncio
import os
import uuid
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv
from fastmcp import FastMCP
from playwright.async_api import async_playwright, BrowserContext, Page, Playwright

load_dotenv()

PORT      = int(os.getenv("GEMINI_WEB_AGENT_PORT", "7111"))
HEADLESS  = os.getenv("GEMINI_HEADLESS", "true").lower() != "false"

_AGENT_DIR       = os.path.dirname(os.path.abspath(__file__))
PROFILE_DIR      = os.getenv("GEMINI_PROFILE_DIR")      or "/root/.config/google-chrome"

os.makedirs(PROFILE_DIR,      exist_ok=True)

_GEMINI_APP_URL = "https://gemini.google.com/app"

# Input area selectors (tried in order)
_INPUT_SELECTORS = [
    'div[contenteditable="true"][aria-label]',
    'rich-textarea div[contenteditable="true"]',
    'div[contenteditable="true"].ql-editor',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
    'textarea',
]

# Send button selectors (tried in order)
_SEND_SELECTORS = [
    'button[aria-label="Send message"]',
    'button[data-test-id="send-button"]',
    'button[aria-label*="Send"]',
    'button[jsname*="send"]',
    'button.send-button',
]

# Two-step setup flow state
_setup_playwright: Optional[Playwright] = None
_setup_context:    Optional[BrowserContext] = None

# Persistent generation context — reused across calls so each request continues
# in the same browser session instead of re-authenticating.
_gen_playwright: Optional[Playwright] = None
_gen_context:    Optional[BrowserContext] = None
_gen_lock = asyncio.Lock()

# Image memory store — label → absolute path (in-process only)
_image_memory: dict[str, str] = {}
_memory_lock = asyncio.Lock()

mcp = FastMCP("gemini-web-agent")


def _profile_exists() -> bool:
    p = Path(PROFILE_DIR)
    return p.exists() and any(p.iterdir())


async def _launch_context(headless: bool = True) -> tuple[Playwright, BrowserContext]:
    pw = await async_playwright().start()
    context = await pw.chromium.launch_persistent_context(
        user_data_dir=PROFILE_DIR,
        headless=headless,
        args=["--no-sandbox", "--disable-setuid-sandbox"],
    )
    return pw, context


async def _get_gen_context() -> tuple[Playwright, BrowserContext]:
    """Return the persistent generation context, creating it if needed.
    Caller must already hold _gen_lock."""
    global _gen_playwright, _gen_context
    if _gen_context is not None:
        try:
            _ = _gen_context.pages
            return _gen_playwright, _gen_context  # type: ignore[return-value]
        except Exception:
            _gen_playwright = _gen_context = None
    _gen_playwright, _gen_context = await _launch_context(headless=HEADLESS)
    return _gen_playwright, _gen_context  # type: ignore[return-value]


async def _reset_gen_context() -> None:
    """Tear down the persistent generation context so the next call gets a fresh browser.
    Call this whenever a generation fails or times out — prevents a stuck/stale Chromium
    renderer from being reused on every subsequent request."""
    global _gen_playwright, _gen_context
    ctx, pw = _gen_context, _gen_playwright
    _gen_playwright = _gen_context = None
    try:
        if ctx is not None:
            await ctx.close()
    except Exception:
        pass
    try:
        if pw is not None:
            await pw.stop()
    except Exception:
        pass


async def _get_or_open_page(context: BrowserContext) -> Page:
    if context.pages:
        return context.pages[0]
    return await context.new_page()


async def _find_input(page: Page):
    """Return the first matching input element, trying multiple selectors."""
    for sel in _INPUT_SELECTORS:
        try:
            el = await page.wait_for_selector(sel, timeout=3_000)
            if el:
                return el
        except Exception:
            pass
    raise RuntimeError("Could not find Gemini chat input")


async def _ensure_gemini_ready(page: Page) -> None:
    """Ensure the page is on Gemini with an active input.
    Raises RuntimeError('session_expired') if the Google login wall is detected."""
    current = page.url
    on_gemini = (
        "gemini.google.com" in current
        and "accounts.google.com" not in current
        and "signin" not in current
    )
    if on_gemini:
        try:
            await _find_input(page)
            return
        except Exception:
            pass
    await page.goto(_GEMINI_APP_URL, wait_until="domcontentloaded")
    if "accounts.google.com" in page.url or "signin" in page.url:
        raise RuntimeError("session_expired")
    await _find_input(page)


async def _submit_prompt(page: Page, text: str) -> None:
    """Type a prompt into the Gemini input and send it."""
    inp = await _find_input(page)
    await inp.click()
    # Clear any existing text
    await page.keyboard.press("Control+a")
    await page.keyboard.press("Delete")
    await page.keyboard.type(text, delay=20)
    # Try send button first; fall back to Enter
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


async def _wait_for_stop_button_gone(page: Page, timeout: float = 5.0) -> None:
    """Wait briefly for the stop-generation button to appear, then for it to vanish."""
    stop_sels = [
        'button[aria-label="Stop response"]',
        'button[aria-label*="Stop"]',
        'button[data-test-id="stop-button"]',
    ]
    # Short wait for stop button to appear (generation starts)
    for sel in stop_sels:
        try:
            await page.wait_for_selector(sel, timeout=int(timeout * 1000))
            # Now wait for it to disappear
            await page.wait_for_selector(sel, state="hidden", timeout=300_000)
            return
        except Exception:
            pass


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
    loop = asyncio.get_running_loop()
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

    # Refusal detection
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


# ── MCP Tools ──────────────────────────────────────────────────────────────

@mcp.tool()
async def gemini_setup() -> str:
    """Open a visible browser and navigate to Gemini. Log in with Google, then call gemini_setup_complete."""
    global _setup_playwright, _setup_context
    if _setup_context:
        return "Setup browser already open. Log in and call gemini_setup_complete."
    try:
        _setup_playwright, _setup_context = await _launch_context(headless=False)
        page = await _get_or_open_page(_setup_context)
        await page.goto(_GEMINI_APP_URL, wait_until="domcontentloaded")
        return "Browser open — log in to Gemini with your Google account, then call gemini_setup_complete."
    except Exception as exc:
        _setup_playwright = _setup_context = None
        return f"Error: {exc}"


@mcp.tool()
async def gemini_setup_complete() -> str:
    """Close the setup browser and save the Google session profile to disk."""
    global _setup_playwright, _setup_context
    if not _setup_context:
        return "Error: no setup browser open. Call gemini_setup first."
    try:
        await _setup_context.close()
        await _setup_playwright.stop()
        _setup_context = _setup_playwright = None
        return f"Session profile saved to {PROFILE_DIR}. Ready to generate images and audio."
    except Exception as exc:
        _setup_context = _setup_playwright = None
        return f"Error saving profile: {exc}"


@mcp.tool()
async def gemini_import_cookies(
    cookies_path: str = "/home/neuroclaw-v1/references/gemini-cookies/cookies.json",
) -> str:
    """Import Gemini cookies from a Cookie-Editor JSON export into the session profile.
    Use this on a VPS instead of gemini_setup — export cookies from your local browser
    (while logged into gemini.google.com), copy the JSON to the server, then call this tool."""
    if not os.path.exists(cookies_path):
        return f"Error: cookies file not found at {cookies_path}"

    import json as _json

    _same_site_map = {
        "no_restriction": "None",
        "lax":            "Lax",
        "strict":         "Strict",
        "unspecified":    "Lax",
    }

    try:
        raw = _json.loads(Path(cookies_path).read_text())
    except Exception as exc:
        return f"Error reading cookies file: {exc}"

    pw = None
    ctx = None
    try:
        pw, ctx = await _launch_context(headless=True)
        cookies = []
        for c in raw:
            entry: dict = {
                "name":     c["name"],
                "value":    c["value"],
                "domain":   c["domain"],
                "path":     c.get("path", "/"),
                "httpOnly": bool(c.get("httpOnly", False)),
                "secure":   bool(c.get("secure", False)),
                "sameSite": _same_site_map.get(str(c.get("sameSite", "")).lower(), "Lax"),
            }
            exp = c.get("expirationDate")
            if exp and not c.get("session", False):
                entry["expires"] = float(exp)
            cookies.append(entry)
        await ctx.add_cookies(cookies)
        await ctx.close()
        await pw.stop()
        ctx = pw = None
        return f"Imported {len(cookies)} cookies into {PROFILE_DIR}. Ready to generate images and audio."
    except Exception as exc:
        return f"Error importing cookies: {exc}"
    finally:
        if ctx:
            await ctx.close()
        if pw:
            await pw.stop()


@mcp.tool()
async def gemini_load_storage_state(
    storage_state_path: str = "/root/.gemini/storage_state.json",
) -> str:
    """Import gemini.google.com session cookies from a Playwright storage_state.json file.

    Use this when cookies were synced via the AI Cookie Sync browser extension,
    which writes Playwright-format state to /root/.gemini/storage_state.json.
    No manual cookie export needed — the extension keeps that file fresh.
    """
    import json as _json

    if not os.path.exists(storage_state_path):
        return f"Error: file not found: {storage_state_path}"
    try:
        data = _json.loads(Path(storage_state_path).read_text())
    except Exception as exc:
        return f"Error reading file: {exc}"

    if not isinstance(data, dict) or "cookies" not in data:
        return f"Error: not a Playwright storage_state file (keys: {list(data.keys()) if isinstance(data, dict) else type(data).__name__})"

    cookies = data["cookies"]
    if not cookies:
        return "Error: storage_state file contains no cookies"

    pw = None
    ctx = None
    try:
        pw, ctx = await _launch_context(headless=True)
        await ctx.add_cookies(cookies)
        await ctx.close()
        await pw.stop()
        ctx = pw = None
        return f"Imported {len(cookies)} cookies from {storage_state_path} into {PROFILE_DIR}. Ready to generate images and audio."
    except Exception as exc:
        return f"Error importing cookies: {exc}"
    finally:
        if ctx:
            await ctx.close()
        if pw:
            await pw.stop()


@mcp.tool()
async def gemini_remember_image(image_path: str, label: str) -> str:
    """Store a local image path under a named label for later retrieval.
    Returns: "Remembered '<label>' → <abs_path>" or "Error: ..." """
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
    Returns: "/abs/path/image.png" or "Error: no image remembered as '<label>'" """
    if not label.strip():
        return "Error: label cannot be empty"
    async with _memory_lock:
        path = _image_memory.get(label)
    if path is None:
        return f"Error: no image remembered as '{label}'"
    return path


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


if __name__ == "__main__":
    mcp.run(transport="http", host=os.getenv("HOST", "127.0.0.1"), port=PORT)

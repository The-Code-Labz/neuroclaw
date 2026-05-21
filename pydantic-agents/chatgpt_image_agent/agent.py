"""ChatGPT image agent — generates and edits images via ChatGPT's web UI, exposed as FastMCP.

Tools:
  chatgpt_setup()                          — open visible browser for first-time login
  chatgpt_setup_complete()                 — close setup browser, save session profile
  chatgpt_image_generate(prompt, style)    — text → image file
  chatgpt_image_edit(prompt, image_path)   — image + prompt → edited image file

Returns: "path: /abs/path/image.png\ndescription: <prompt>"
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

PORT       = int(os.getenv("CHATGPT_IMAGE_AGENT_PORT", "7110"))
HEADLESS   = os.getenv("CHATGPT_HEADLESS", "true").lower() != "false"

_AGENT_DIR  = os.path.dirname(os.path.abspath(__file__))
PROFILE_DIR = os.getenv("CHATGPT_PROFILE_DIR") or os.path.join(_AGENT_DIR, "profile")
OUTPUT_DIR  = os.getenv("CHATGPT_IMAGE_OUTPUT_DIR") or os.path.join(_AGENT_DIR, "outputs")

os.makedirs(OUTPUT_DIR, exist_ok=True)
os.makedirs(PROFILE_DIR, exist_ok=True)

# Module-level state for the two-step setup flow.
# chatgpt_setup opens and stores the browser here; chatgpt_setup_complete closes it.
_setup_playwright: Optional[Playwright] = None
_setup_context:    Optional[BrowserContext] = None

mcp = FastMCP("chatgpt-image-agent")


def _style_suffix(style: str) -> str:
    if style == "vivid":
        return " — vivid, saturated, dramatic style"
    if style == "natural":
        return " — natural, photorealistic style"
    return ""


def _profile_exists() -> bool:
    p = Path(PROFILE_DIR)
    return p.exists() and any(p.iterdir())


async def _launch_context(headless: bool = True) -> tuple[Playwright, BrowserContext]:
    """Launch a persistent Chromium context with stealth patches applied."""
    from playwright_stealth import Stealth  # type: ignore[import]
    _stealth = Stealth()

    pw = await async_playwright().start()
    context = await pw.chromium.launch_persistent_context(
        user_data_dir=PROFILE_DIR,
        headless=headless,
        args=["--no-sandbox", "--disable-setuid-sandbox"],
    )
    for page in context.pages:
        await _stealth.apply_stealth_async(page)
    async def _patch_page(p: Page) -> None:
        try:
            await _stealth.apply_stealth_async(p)
        except Exception:
            pass
    context.on("page", lambda p: asyncio.ensure_future(_patch_page(p)))
    return pw, context


async def _get_or_open_page(context: BrowserContext) -> Page:
    if context.pages:
        return context.pages[0]
    return await context.new_page()


async def _navigate_to_chatgpt(page: Page) -> None:
    """Navigate to chatgpt.com and wait for the chat input. Raises RuntimeError on session expiry."""
    await page.goto("https://chatgpt.com/", wait_until="domcontentloaded")
    if "auth" in page.url or "login" in page.url:
        raise RuntimeError("session_expired")
    await page.wait_for_selector("#prompt-textarea", timeout=30_000)


async def _submit_prompt(page: Page, text: str) -> None:
    """Fill the chat input and click Send."""
    textarea = await page.wait_for_selector("#prompt-textarea", timeout=10_000)
    await textarea.click()
    await textarea.fill(text)
    try:
        btn = await page.wait_for_selector('[data-testid="send-button"]', timeout=3_000)
    except Exception:
        btn = await page.wait_for_selector('button[aria-label*="Send"]', timeout=3_000)
    await btn.click()


async def _wait_for_image(page: Page) -> str:
    """Poll for a generated image in the assistant message. Returns URL or 'REFUSAL:<text>'."""
    primary  = '[data-message-author-role="assistant"] img[src*="oaiusercontent"]'
    fallback = '[data-message-author-role="assistant"] img[src]'

    async def _poll() -> str:
        while True:
            # Check for content-policy refusal across all paragraphs
            try:
                els = await page.query_selector_all('[data-message-author-role="assistant"] p')
                for el in els:
                    text = await el.inner_text()
                    if text and any(w in text.lower() for w in
                                    ("i can't", "i'm unable", "i cannot", "i'm not able")):
                        return f"REFUSAL:{text}"
            except Exception:
                pass

            # Primary selector: oaiusercontent CDN image
            try:
                el = await page.query_selector(primary)
                if el:
                    src = await el.get_attribute("src")
                    if src and "oaiusercontent" in src:
                        return src
            except Exception:
                pass

            # Fallback: any new img tag in assistant message
            try:
                el = await page.query_selector(fallback)
                if el:
                    src = await el.get_attribute("src")
                    if src and src.startswith("http"):
                        return src
            except Exception:
                pass

            await asyncio.sleep(1)

    return await asyncio.wait_for(_poll(), timeout=120)


async def _download_image(page: Page, url: str) -> str:
    """Fetch image URL using session cookies. Returns absolute path to saved PNG."""
    response = await page.request.get(url)
    if not response.ok:
        raise RuntimeError(f"image download failed — {response.status}")
    body = await response.body()
    path = os.path.join(OUTPUT_DIR, f"{uuid.uuid4().hex}.png")
    with open(path, "wb") as f:
        f.write(body)
    return os.path.abspath(path)


# ── Tools ─────────────────────────────────────────────────────────────────────

@mcp.tool()
async def chatgpt_setup() -> str:
    """Open a visible browser and navigate to ChatGPT. Log in, then call chatgpt_setup_complete."""
    global _setup_playwright, _setup_context
    if _setup_context:
        return "Setup browser already open. Log in and call chatgpt_setup_complete."
    try:
        _setup_playwright, _setup_context = await _launch_context(headless=False)
        page = await _get_or_open_page(_setup_context)
        await page.goto("https://chatgpt.com/", wait_until="domcontentloaded")
        return "Browser open — log in to ChatGPT, then call chatgpt_setup_complete."
    except Exception as exc:
        _setup_playwright = _setup_context = None
        return f"Error: {exc}"


@mcp.tool()
async def chatgpt_setup_complete() -> str:
    """Close the setup browser and save the session profile to disk."""
    global _setup_playwright, _setup_context
    if not _setup_context:
        return "Error: no setup browser open. Call chatgpt_setup first."
    try:
        await _setup_context.close()
        await _setup_playwright.stop()
        _setup_context = _setup_playwright = None
        return f"Session profile saved to {PROFILE_DIR}. Ready to generate images."
    except Exception as exc:
        _setup_context = _setup_playwright = None
        return f"Error saving profile: {exc}"


@mcp.tool()
async def chatgpt_image_generate(prompt: str, style: str = "auto") -> str:
    """Generate a new image from a text prompt via ChatGPT.
    style: 'auto' | 'vivid' | 'natural'
    Returns: 'path: /abs/path/image.png\\ndescription: <prompt>'"""
    if not _profile_exists():
        return "Error: run chatgpt_setup first"

    full_prompt = f"Generate an image: {prompt}{_style_suffix(style)}"
    pw: Optional[Playwright] = None
    ctx: Optional[BrowserContext] = None
    try:
        pw, ctx = await _launch_context(headless=HEADLESS)
        page = await _get_or_open_page(ctx)
        try:
            await _navigate_to_chatgpt(page)
        except RuntimeError as e:
            if "session_expired" in str(e):
                return "Error: session expired — run chatgpt_setup"
            raise
        await _submit_prompt(page, full_prompt)
        try:
            img_url = await _wait_for_image(page)
        except asyncio.TimeoutError:
            return "Error: generation timed out after 120s"
        if img_url.startswith("REFUSAL:"):
            return img_url[8:]
        path = await _download_image(page, img_url)
        return f"path: {path}\ndescription: {prompt}"
    except FileNotFoundError:
        return "Error: run playwright install chromium"
    except Exception as exc:
        return f"Error: {exc}"
    finally:
        if ctx:
            await ctx.close()
        if pw:
            await pw.stop()


@mcp.tool()
async def chatgpt_image_edit(prompt: str, image_path: str) -> str:
    """Edit an existing image using a prompt via ChatGPT.
    Returns: 'path: /abs/path/image.png\\ndescription: <prompt>'"""
    if not os.path.exists(image_path):
        return "Error: image_path not found"
    if not _profile_exists():
        return "Error: run chatgpt_setup first"

    pw: Optional[Playwright] = None
    ctx: Optional[BrowserContext] = None
    try:
        pw, ctx = await _launch_context(headless=HEADLESS)
        page = await _get_or_open_page(ctx)
        try:
            await _navigate_to_chatgpt(page)
        except RuntimeError as e:
            if "session_expired" in str(e):
                return "Error: session expired — run chatgpt_setup"
            raise

        # Upload the source image via the attachment button
        try:
            attach_btn = await page.wait_for_selector(
                '[data-testid="attach-file-button"], button[aria-label*="ttach"]',
                timeout=5_000,
            )
        except Exception:
            return "Error: could not find attachment button — ChatGPT UI may have changed"

        tag = await attach_btn.evaluate("el => el.tagName.toLowerCase()")
        if tag == "input":
            await attach_btn.set_input_files(image_path)
        else:
            await attach_btn.click()
            file_input = await page.wait_for_selector('input[type="file"]', timeout=5_000)
            await file_input.set_input_files(image_path)

        await asyncio.sleep(1)  # allow upload to register before submitting
        await _submit_prompt(page, prompt)

        try:
            img_url = await _wait_for_image(page)
        except asyncio.TimeoutError:
            return "Error: generation timed out after 120s"
        if img_url.startswith("REFUSAL:"):
            return img_url[8:]
        path = await _download_image(page, img_url)
        return f"path: {path}\ndescription: {prompt}"
    except FileNotFoundError:
        return "Error: run playwright install chromium"
    except Exception as exc:
        return f"Error: {exc}"
    finally:
        if ctx:
            await ctx.close()
        if pw:
            await pw.stop()


@mcp.tool()
async def chatgpt_import_cookies(cookies_path: str = "/home/neuroclaw-v1/references/chatgpt-cookies/cookies.json") -> str:
    """Import ChatGPT cookies from a Cookie-Editor JSON export into the session profile.
    Use this on a VPS instead of chatgpt_setup — export cookies from your local browser,
    copy the JSON file to the server, then call this tool with the file path."""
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

    pw: Optional[Playwright] = None
    ctx: Optional[BrowserContext] = None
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
        return f"Imported {len(cookies)} cookies into {PROFILE_DIR}. Ready to generate images."
    except Exception as exc:
        return f"Error importing cookies: {exc}"
    finally:
        if ctx:
            await ctx.close()
        if pw:
            await pw.stop()


if __name__ == "__main__":
    mcp.run(transport="http", host="127.0.0.1", port=PORT)

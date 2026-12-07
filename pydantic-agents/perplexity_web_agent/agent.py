"""Perplexity web agent — perplexity.ai search via a real logged-in browser session,
exposed as FastMCP. Built to replace the dead `perplexity-web-api-mcp` binary (archived
upstream 2026-09-22), whose cookie-replay approach can't survive Perplexity's short-lived
rotating session cookies (pplx.session-id ~3min TTL, pplx.edge-sid ~23min TTL). A persistent
browser context keeps those naturally alive the same way an open tab does — same pattern
already proven on grok_web_agent / gemini_web_agent.

Tool names are kept IDENTICAL to the dead binary's (perplexity_search/_research/_reason)
so the existing 'perplexity-web' mcp_servers row and every prompt/doc that already
references them keeps working unchanged after the URL swap.

Known limitation (verified live, not assumed): the connected account is on Perplexity's
Free plan, which does not expose a distinct Research/Reasoning mode toggle in the UI —
checked directly (no "Research"/"Reasoning" text anywhere in the DOM, the "Search" pill
near the input is not a mode switch on this plan). perplexity_web_research/_reason
therefore run the exact same search flow as perplexity_web_search right now, just with a
longer completion timeout. If the account is ever upgraded to Pro, re-probe the UI for a
real mode selector and wire it in — don't assume this doc is still accurate.

Tools:
  perplexity_web_setup()                      — open visible browser for first-time login
  perplexity_web_setup_complete()             — close setup browser, save session profile
  perplexity_web_import_cookies(cookies_path) — import Cookie-Editor JSON export (VPS setup)
  perplexity_web_load_storage_state(path)     — import Playwright storage_state.json (extension sync)
  perplexity_search(query)                    — fast web search with citations
  perplexity_research(query)                  — longer-timeout search (see limitation above)
  perplexity_reason(query)                    — longer-timeout search (see limitation above)

Returns: plain text answer, with a trailing "\\nsources:\\n- [title](url)\\n..." block
when citations were found. On refusal: "REFUSAL:<text>". On timeout: "Error: ...".
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv
from fastmcp import FastMCP
from playwright.async_api import async_playwright, BrowserContext, Page, Playwright

load_dotenv()

PORT     = int(os.getenv("PERPLEXITY_WEB_AGENT_PORT", "7210"))
HEADLESS = os.getenv("PERPLEXITY_WEB_HEADLESS", "true").lower() != "false"

PROFILE_DIR = os.getenv("PERPLEXITY_WEB_PROFILE_DIR") or "/data/profile"
os.makedirs(PROFILE_DIR, exist_ok=True)

_PPLX_URL = "https://www.perplexity.ai/"

# Input area selectors (tried in order) — confirmed live: the contenteditable
# with this exact aria-label is the real composer as of 2026-12-06.
_INPUT_SELECTORS = [
    'div[contenteditable="true"][aria-label="Ask anything…"]',
    'div[contenteditable="true"][aria-label*="Ask" i]',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
    'textarea',
]

# Two-step setup flow state
_setup_playwright: Optional[Playwright] = None
_setup_context:    Optional[BrowserContext] = None

# Persistent query context — reused across calls so each request continues
# in the same browser session instead of re-authenticating, and so the
# short-lived rotating session cookies stay naturally alive like a real tab.
_gen_playwright: Optional[Playwright] = None
_gen_context:    Optional[BrowserContext] = None
_gen_lock = asyncio.Lock()

mcp = FastMCP("perplexity-web-agent")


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
    """Return the persistent query context, creating it if needed.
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
    """Tear down the persistent query context so the next call gets a fresh browser.
    Call this whenever a query fails or times out — prevents a stuck/stale Chromium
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
    for sel in _INPUT_SELECTORS:
        try:
            el = await page.wait_for_selector(sel, timeout=3_000)
            if el:
                return el
        except Exception:
            pass
    raise RuntimeError("Could not find Perplexity chat input")


async def _ensure_ready(page: Page) -> None:
    """Ensure the page is on perplexity.ai with an active input.
    Raises RuntimeError('session_expired') if the login wall is detected."""
    current = page.url
    on_pplx = "perplexity.ai" in current and "/login" not in current and "sign" not in current.lower()
    if on_pplx:
        try:
            await _find_input(page)
            return
        except Exception:
            pass
    await page.goto(_PPLX_URL, wait_until="domcontentloaded")
    if "/login" in page.url or "sign" in page.url.lower():
        raise RuntimeError("session_expired")
    await _find_input(page)


async def _submit_prompt(page: Page, text: str) -> None:
    inp = await _find_input(page)
    await inp.click()
    await page.keyboard.press("Control+a")
    await page.keyboard.press("Delete")
    await page.keyboard.type(text, delay=15)
    await page.keyboard.press("Enter")


async def _wait_for_answer(page: Page, timeout: float) -> str:
    """Wait for Perplexity to produce a complete answer and extract it + citations.

    Completion signal: the answer's own "Copy" button appears AND the extracted
    text is non-empty and stable across two consecutive polls — mirrors the
    stability check gemini_web_agent uses for the same class of streaming UI.
    Raises asyncio.TimeoutError if it never stabilizes within `timeout` seconds.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    prev_text = ""
    current_text = ""
    while loop.time() < deadline:
        try:
            copy_btns = await page.query_selector_all('button[aria-label="Copy" i]')
            prose_els = await page.query_selector_all('.prose')
            if copy_btns and prose_els:
                current_text = (await prose_els[-1].inner_text() or "").strip()
            else:
                current_text = ""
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

    for phrase in ("i can't", "i'm unable", "i cannot", "i'm not able"):
        if phrase in current_text.lower():
            return f"REFUSAL:{current_text}"

    sources: list[str] = []
    try:
        main = await page.query_selector("main")
        link_els = await main.query_selector_all('a[href^="http"]') if main else []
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

    result = current_text
    if sources:
        result += "\nsources:\n" + "\n".join(sources)
    return result


async def _run_query(query: str, timeout: float, timeout_label: str) -> str:
    if not _profile_exists():
        return "Error: run perplexity_web_setup, perplexity_web_import_cookies, or perplexity_web_load_storage_state first"

    async with _gen_lock:
        try:
            _, ctx = await _get_gen_context()
            page = await _get_or_open_page(ctx)
            # Fresh conversation each call, to avoid context bleed from prior queries.
            await page.goto(_PPLX_URL, wait_until="domcontentloaded")
            try:
                await _ensure_ready(page)
            except RuntimeError as e:
                if "session_expired" in str(e):
                    return "Error: session expired — run perplexity_web_import_cookies or perplexity_web_load_storage_state"
                raise

            await _submit_prompt(page, query)

            try:
                return await _wait_for_answer(page, timeout)
            except asyncio.TimeoutError:
                await _reset_gen_context()
                return f"Error: {timeout_label} timed out after {int(timeout)}s"
        except FileNotFoundError:
            return "Error: run playwright install chromium"
        except Exception as exc:
            await _reset_gen_context()
            return f"Error: {exc}"


# ── MCP Tools ──────────────────────────────────────────────────────────────

@mcp.tool()
async def perplexity_web_setup() -> str:
    """Open a visible browser and navigate to Perplexity. Log in, then call perplexity_web_setup_complete."""
    global _setup_playwright, _setup_context
    if _setup_context:
        return "Setup browser already open. Log in and call perplexity_web_setup_complete."
    try:
        _setup_playwright, _setup_context = await _launch_context(headless=False)
        page = await _get_or_open_page(_setup_context)
        await page.goto(_PPLX_URL, wait_until="domcontentloaded")
        return "Browser open — log in to Perplexity, then call perplexity_web_setup_complete."
    except Exception as exc:
        _setup_playwright = _setup_context = None
        return f"Error: {exc}"


@mcp.tool()
async def perplexity_web_setup_complete() -> str:
    """Close the setup browser and save the Perplexity session profile to disk."""
    global _setup_playwright, _setup_context
    if not _setup_context:
        return "Error: no setup browser open. Call perplexity_web_setup first."
    try:
        await _setup_context.close()
        await _setup_playwright.stop()
        _setup_context = _setup_playwright = None
        return f"Session profile saved to {PROFILE_DIR}. Ready to search."
    except Exception as exc:
        _setup_context = _setup_playwright = None
        return f"Error saving profile: {exc}"


@mcp.tool()
async def perplexity_web_import_cookies(
    cookies_path: str = "/home/neuroclaw-v1/references/perplexity-cookies/cookies.json",
) -> str:
    """Import Perplexity cookies from a Cookie-Editor JSON export into the session profile.
    Use this on a VPS instead of perplexity_web_setup — export cookies from your local
    browser (while logged into perplexity.ai), copy the JSON to the server, then call this."""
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
        return f"Imported {len(cookies)} cookies into {PROFILE_DIR}. Ready to search."
    except Exception as exc:
        return f"Error importing cookies: {exc}"
    finally:
        if ctx:
            await ctx.close()
        if pw:
            await pw.stop()


@mcp.tool()
async def perplexity_web_load_storage_state(
    storage_state_path: str = "/root/.perplexity/storage_state.json",
) -> str:
    """Import perplexity.ai session cookies from a Playwright storage_state.json file.

    Use this when cookies were synced via the AI Cookie Sync browser extension,
    which writes Playwright-format state to /root/.perplexity/storage_state.json.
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
        return f"Imported {len(cookies)} cookies from {storage_state_path} into {PROFILE_DIR}. Ready to search."
    except Exception as exc:
        return f"Error importing cookies: {exc}"
    finally:
        if ctx:
            await ctx.close()
        if pw:
            await pw.stop()


@mcp.tool()
async def perplexity_search(query: str) -> str:
    """Fast Perplexity web search with real-time citations.
    Requires a saved session (perplexity_web_setup / _import_cookies / _load_storage_state).
    Best for: quick factual questions, current events, recent news.
    """
    return await _run_query(query, timeout=60.0, timeout_label="search")


@mcp.tool()
async def perplexity_research(query: str) -> str:
    """Perplexity search with a longer completion timeout for broader questions.

    NOTE: the connected account is on Perplexity's Free plan, which does not expose
    a separate Research mode in the UI (verified live, no mode toggle present) — this
    currently runs the same underlying search as perplexity_search, just with more time
    to let a longer answer finish rendering.
    """
    return await _run_query(query, timeout=150.0, timeout_label="research")


@mcp.tool()
async def perplexity_reason(query: str) -> str:
    """Perplexity search with a longer completion timeout, for multi-step questions.

    NOTE: same limitation as perplexity_research — the Free-plan account has no
    distinct Reasoning mode toggle in the UI; this runs the same search flow.
    """
    return await _run_query(query, timeout=120.0, timeout_label="reasoning")


if __name__ == "__main__":
    mcp.run(transport="http", host=os.getenv("HOST", "127.0.0.1"), port=PORT)

"""Grok web agent — generates images via grok.com's Grok Imagine (Grok Imagine /
Grok Imagine 2 / Grok Imagine Quality tiers — there is no "Aurora" model) and answers
live-web/X-grounded search queries, exposed as FastMCP.

Drives grok.com with Playwright so image generation uses the web-tier quota (no
xAI API rate limits) instead of the token-based native API.

Tools:
  grok_web_setup()                         — open visible browser for first-time X login
  grok_web_setup_complete()                — close setup browser, save session profile
  grok_web_import_cookies(cookies_path)    — import Cookie-Editor JSON export (VPS setup)
  grok_web_load_storage_state(path)        — import cookies from a Playwright storage_state.json
  grok_web_generate_image(prompt)          — text → image file via grok.com Grok Imagine
  grok_web_generate_image_batch(prompt)    — text → the FULL server-side batch (8-16+ candidates)
  grok_web_search(query)                   — live web/X-grounded search → answer + cited sources
  grok_web_remember_image(image_path, label) — store image under a named label
  grok_web_recall_image(label)             — retrieve stored image path (omit for last generated)

Return format:
  generate_image:       "path: /abs/path/image.png\\ndescription: <prompt>"
  generate_image_batch:  "paths: [p1, p2, ...]\\ndescription: <prompt>"
  search:         "answer: <text>\\nsources:\\n- [title](url)\\n..."
  "Error: <reason>"
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import uuid
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv
from fastmcp import FastMCP
from playwright.async_api import async_playwright, BrowserContext, Page, Playwright

from shared.image_delivery import image_tool_result, images_tool_result

load_dotenv()

PORT      = int(os.getenv("GROK_WEB_AGENT_PORT", "7113"))
HEADLESS  = os.getenv("GROK_WEB_HEADLESS", "true").lower() != "false"

# grok.com's Imagine/Precise-Edit generation usually finishes in well under
# 60s but can occasionally exceed 300s under load or on heavier edits.
# Confirmed live 2026-09-29: an edit request completed and was visible in
# Grok's own library AFTER the old hardcoded 300s ceiling had already given
# up and returned this tool's timeout error — discarding a perfectly good
# result instead of a real failure. Bumped 300 -> 600s and made tunable
# without a rebuild. If you raise this further, also raise MCP_CALL_TIMEOUT_MS
# in .env to stay comfortably above it, or the Node-side client timeout fires
# first and the exact same "already generated, never delivered" bug recurs
# one layer up (see the MCP_CALL_TIMEOUT_MS comment in .env for that history).
_IMAGE_WAIT_TIMEOUT_S = int(os.getenv("GROK_IMAGE_WAIT_TIMEOUT_S", "600"))

_AGENT_DIR  = os.path.dirname(os.path.abspath(__file__))
PROFILE_DIR = os.getenv("GROK_WEB_PROFILE_DIR") or "/root/.config/grok-web"
OUTPUT_DIR  = os.getenv("GROK_WEB_OUTPUT_DIR")  or os.path.join(_AGENT_DIR, "outputs")

os.makedirs(PROFILE_DIR, exist_ok=True)
os.makedirs(OUTPUT_DIR,  exist_ok=True)

# /tmp is bind-mounted READ-ONLY here (Studio stages source images there for
# grok_web_edit_image to read — see docker-compose.yml). Playwright's
# launch_persistent_context() writes its own scratch artifacts (mkdtemp'd
# "playwright-artifacts-*" dirs) into $TMPDIR, which resolves to /tmp unless
# overridden — so the read-only mount makes EVERY browser launch fail with
# EROFS. Redirect Playwright's temp writes to a writable path next to
# OUTPUT_DIR, without touching the read-only mount used for staged-image reads.
#
# Order matters: this must run BEFORE any Playwright import/launch.
_PW_TMP_DIR = os.path.join(os.path.dirname(OUTPUT_DIR) or _AGENT_DIR, "pw-tmp")
os.makedirs(_PW_TMP_DIR, exist_ok=True)
os.environ.setdefault("TMPDIR", _PW_TMP_DIR)

_GROK_URL      = "https://grok.com/imagine"
_GROK_CHAT_URL = "https://grok.com/"

# ── DOM selectors (tried in order, most-specific first) ───────────────────────

# Input textarea / contenteditable area (Imagine page uses ProseMirror editor)
_INPUT_SELECTORS = [
    'div.tiptap',
    'div.ProseMirror',
    'div[contenteditable="true"][class*="tiptap"]',
    'div[contenteditable="true"][class*="ProseMirror"]',
    'textarea[placeholder*="Ask"]',
    'textarea[placeholder*="Message"]',
    'textarea[placeholder*="Grok"]',
    'textarea[data-testid*="input"]',
    'div[contenteditable="true"][aria-label*="message"]',
    'div[contenteditable="true"][aria-label*="Message"]',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
    'textarea',
]

# Send / submit button
_SEND_SELECTORS = [
    'button[aria-label="Submit"]',
    'button[data-testid="send-button"]',
    'button[aria-label="Send message"]',
    'button[aria-label*="Send"]',
    'button[type="submit"]',
    '[class*="send"] button',
]

# Stop-generation indicator — its disappearance signals generation is done
_STOP_SELECTORS = [
    'button[aria-label*="Stop"]',
    'button[data-testid*="stop"]',
    '[class*="stop-generation"] button',
    '[aria-label="Stop generating"]',
]

# Selectors for newly rendered images inside the assistant response.
# Order matters: the redesigned grok.com/imagine page is a gallery of template /
# showcase images (served from imagine-public.x.ai, twimg, grok.com/_next/image).
# The user's ACTUAL generation is now inlined as a base64 data: URI — match that
# FIRST and keep only tight, generation-specific fallbacks so we never capture a
# gallery thumbnail by mistake.
_IMG_SELECTORS = [
    # Grok Imagine inlines generated images as base64 data URIs (no network
    # request, no http/blob src) — primary path, decoded directly below.
    'img[src^="data:image"]',
    # Grok-specific user-asset CDN (if a generation is ever served as a URL).
    'img[src*="assets.grok.com"]',
    'img[src*="cdn.grok.com"]',
    # blob: URLs are always same-origin and fetchable from page context.
    'img[src^="blob:"]',
]

# Network domains that serve the USER'S generated images. Deliberately narrow:
# the redesigned imagine page loads a large public showcase gallery from
# imagine-public.x.ai / twimg, so we must NOT match x.ai/twimg here or we'd
# capture someone else's gallery image. Generations are usually inline data:
# URIs now (caught by the DOM poller); this network path is a fallback only.
_GROK_IMAGE_DOMAINS = (
    "assets.grok.com",
    "cdn.grok.com",
)

# Minimum byte size to consider a network response as a real generated image
# (not a UI icon, loading spinner, etc.)
_MIN_IMAGE_BYTES = 8_192   # 8 KB

# ── Session state ──────────────────────────────────────────────────────────────

_setup_playwright: Optional[Playwright]    = None
_setup_context:    Optional[BrowserContext] = None

_gen_playwright: Optional[Playwright]    = None
_gen_context:    Optional[BrowserContext] = None
_gen_lock = asyncio.Lock()

# Session memory — module-level, shared across all callers (single-user setup).
# Moved here from grok_image_agent: this server protects a real stateful
# resource (the logged-in browser session), so "recall the last thing I
# generated" is a genuinely useful bookmark on top of it.
_memory: dict[str, str] = {}
_last_image: Optional[str] = None
_memory_lock = asyncio.Lock()

mcp = FastMCP("grok-web-agent")


# ── Browser lifecycle helpers ──────────────────────────────────────────────────

def _profile_exists() -> bool:
    p = Path(PROFILE_DIR)
    return p.exists() and any(p.iterdir())


async def _launch_context(headless: bool = True) -> tuple[Playwright, BrowserContext]:
    pw = await async_playwright().start()
    ctx = await pw.chromium.launch_persistent_context(
        user_data_dir=PROFILE_DIR,
        headless=headless,
        args=["--no-sandbox", "--disable-setuid-sandbox"],
    )
    return pw, ctx


async def _get_gen_context() -> tuple[Playwright, BrowserContext]:
    """Return the persistent generation context, creating it if needed.
    Caller must already hold _gen_lock."""
    global _gen_playwright, _gen_context
    if _gen_context is not None:
        try:
            _ = _gen_context.pages   # raises if context was closed
            return _gen_playwright, _gen_context  # type: ignore[return-value]
        except Exception:
            _gen_playwright = _gen_context = None
    _gen_playwright, _gen_context = await _launch_context(headless=HEADLESS)
    return _gen_playwright, _gen_context  # type: ignore[return-value]


async def _reset_gen_context() -> None:
    """Tear down the persistent generation context so the next call gets a fresh browser."""
    global _gen_playwright, _gen_context
    ctx, pw = _gen_context, _gen_playwright
    _gen_playwright = _gen_context = None
    for obj, method in [(ctx, "close"), (pw, "stop")]:
        if obj is not None:
            try:
                await getattr(obj, method)()
            except Exception:
                pass


async def _get_or_open_page(ctx: BrowserContext) -> Page:
    if ctx.pages:
        return ctx.pages[0]
    return await ctx.new_page()


# ── Grok readiness ─────────────────────────────────────────────────────────────

async def _find_input(page: Page):
    """Return the first matching chat input element."""
    for sel in _INPUT_SELECTORS:
        try:
            el = await page.wait_for_selector(sel, timeout=3_000)
            if el:
                return el
        except Exception:
            pass
    raise RuntimeError("Could not find Grok chat input")


async def _ensure_grok_ready(page: Page, url: str = _GROK_URL) -> None:
    """Navigate to `url` (grok.com) if needed and confirm the chat input is present.
    Raises RuntimeError('session_expired') if an X login wall is detected."""
    current = page.url
    on_grok = (
        "grok.com" in current
        and "x.com/i/oauth2" not in current
        and "twitter.com/login" not in current
        and "x.com/login" not in current
        and "accounts.x.com" not in current
    )
    if on_grok:
        try:
            await _find_input(page)
            return
        except Exception:
            pass
    await page.goto(url, wait_until="domcontentloaded")
    # Detect auth redirect
    if any(x in page.url for x in (
        "x.com/i/oauth2", "twitter.com/login", "x.com/login", "accounts.x.com"
    )):
        raise RuntimeError("session_expired")
    await _find_input(page)


# ── Overlay / dialog dismissal ─────────────────────────────────────────────────

# "What's new" onboarding modal buttons (intermittent on grok.com/imagine) —
# tried before the generic close handles so we positively dismiss it.
_ONBOARD_DISMISS_SELECTORS = [
    'button:has-text("Get Started")',
    'button:has-text("Got it")',
    'button:has-text("Continue")',
    'button:has-text("Skip")',
]

_DIALOG_CLOSE_SELECTORS = [
    'button[aria-label*="Close"]',
    'button[aria-label*="close"]',
    'button[aria-label*="Dismiss"]',
    '[data-testid*="close"]',
    '#dialog-portal button',
    '[role="dialog"] button',
]


async def _dismiss_overlays(page: Page, use_escape: bool = True) -> None:
    """Clear intermittent overlays (onboarding "What's new" modal, dialogs) that
    intercept pointer events on grok.com/imagine and otherwise block submit.

    use_escape=False omits the Escape keypress and dismisses via close-button
    selectors only. MANDATORY on the post-upload "Precise Edit" canvas: Escape
    is not scoped to modals there — it TEARS DOWN the edit composer itself and
    drops the page back to the plain generate composer (measured live
    2026-09-29, A/B on the same session and image):

        after upload    Edit=DISABLED  Submit=ABSENT   input @y=595 w=627
        after Escape    Edit=ABSENT    Submit=ABSENT   input @y=200 w=740  <-- editor gone
        after typing    Edit=ABSENT    Submit=enabled  input @y=200 w=740

    The uploaded source image is dropped with it, so the prompt then submits a
    FROM-SCRATCH generation that ignores the source entirely — and because that
    still emits new assets.grok.com/generated/ URLs, the edit watcher accepts
    them and returns a confident, wrong "edit". No error is raised anywhere.
    """
    # Two passes: a modal sometimes re-renders right after the first dismissal.
    for _ in range(2):
        cleared = False
        if use_escape:
            try:
                await page.keyboard.press("Escape")
                await asyncio.sleep(0.3)
            except Exception:
                pass
        for sel in _ONBOARD_DISMISS_SELECTORS + _DIALOG_CLOSE_SELECTORS:
            try:
                el = await page.query_selector(sel)
                if el and await el.is_visible():
                    await el.click(force=True)
                    await asyncio.sleep(0.3)
                    cleared = True
                    break
            except Exception:
                pass
        if not cleared:
            break


# ── Prompt submission ──────────────────────────────────────────────────────────

async def _submit_prompt(
    page: Page,
    text: str,
    extra_send_selectors: Optional[list[str]] = None,
    preserve_composer: bool = False,
) -> None:
    """Type a prompt into the Grok Imagine input and send it.

    extra_send_selectors: page-specific submit-button selectors to try BEFORE
    the generic chat/_SEND_SELECTORS list. Needed for the post-upload edit
    composer on grok.com/imagine, whose submit control is
    `button[aria-label="Edit"]` — not "Submit"/"Send" like the chat composer.
    Without this, `_submit_prompt` silently falls back to pressing Enter,
    which this editor's ProseMirror box does NOT treat as submit (confirmed
    live 2026-09-27: Enter leaves the prompt sitting in the box untouched and
    the canvas idle for the full watcher timeout — see grok_web_edit_image).

    preserve_composer: set True when the caller has already put the page into a
    special composer state that must survive (the post-upload Precise Edit
    canvas). It suppresses the three generate-flow behaviours that silently
    destroy that state or defeat its purpose:

      1. Escape (see _dismiss_overlays) — closes the edit canvas outright.
      2. The `button:text-is("Image")` mode click — a generate-mode control
         that has no meaning once an image is attached.
      3. The generic _SEND_SELECTORS / Enter fallback. This is the dangerous
         one: with the editor torn down, `button[aria-label="Submit"]` IS
         present and enabled, so the fallback happily clicks it and submits a
         brand-new GENERATION from the prompt alone. That emits new
         assets.grok.com/generated/ URLs, which the edit watcher accepts as
         the result — the caller gets a plausible image back that never saw
         the source. Failing loudly is strictly better than returning a
         confident wrong answer, so with preserve_composer=True an
         unreachable specific submit control raises instead.
    """
    await _dismiss_overlays(page, use_escape=not preserve_composer)
    if not preserve_composer:
        # Ensure Image mode is selected (not Agent/Video)
        try:
            img_tab = await page.wait_for_selector('button:text-is("Image")', timeout=3_000)
            if img_tab:
                await img_tab.click()
                await asyncio.sleep(0.3)
        except Exception:
            pass
    inp = await _find_input(page)
    # ProseMirror doesn't support fill() — use click + select-all + type
    await inp.click(force=True)
    await page.keyboard.press("Control+a")
    await page.keyboard.press("Delete")
    await page.keyboard.type(text, delay=15)

    async def _try_click_enabled(selectors: list[str], deadline: float) -> bool:
        """Poll `selectors` in order until one exists AND is enabled, or deadline passes."""
        loop = asyncio.get_running_loop()
        while loop.time() < deadline:
            for sel in selectors:
                try:
                    btn = await page.query_selector(sel)
                    if btn and await btn.is_enabled():
                        await btn.click()
                        return True
                except Exception:
                    pass
            await asyncio.sleep(0.5)
        return False

    # extra_send_selectors are page-context-specific (e.g. aria-label="Edit" on
    # the post-upload editor) and must NOT be mixed into the same poll as the
    # generic chat _SEND_SELECTORS: a generic selector like
    # `button[type="submit"]` or `[class*="send"] button` can match some
    # unrelated, already-enabled control elsewhere on a richer page (e.g. the
    # edit page's Share/Segments panels) and get clicked first, silently
    # submitting nothing while `sent=True` short-circuits the real button.
    # Give the specific selector the full window on its own before ever
    # falling back to the generic list.
    loop = asyncio.get_running_loop()
    sent = False
    if extra_send_selectors:
        sent = await _try_click_enabled(extra_send_selectors, loop.time() + 10)
    if not sent and preserve_composer:
        # Do NOT fall through to the generic list here — see the
        # preserve_composer note on this function. The generic fallback would
        # click the generate composer's Submit and return a from-scratch image
        # dressed up as an edit. Raise so the caller reports a real failure.
        raise RuntimeError(
            "edit composer submit control never became clickable "
            f"(tried {extra_send_selectors!r}). Refusing to fall back to the "
            "generate composer, which would return a new image that ignores "
            "the source. NOTE: callers await _wait_for_edit_canvas() first, so "
            "the canvas WAS mounted and settled — this is the button failing to "
            "enable after text was typed, not a missing canvas (that raises its "
            "own distinct error). Most likely the composer moved again after "
            "settling, or the submit button's enable condition changed. Needs a "
            "selector update, not a retry."
        )
    if not sent:
        sent = await _try_click_enabled(_SEND_SELECTORS, loop.time() + 3)
    if not sent:
        await page.keyboard.press("Enter")


# ── Image capture ──────────────────────────────────────────────────────────────

async def _wait_for_and_save_image(page: Page) -> str:
    """Wait for Grok to produce a generated image and save it to disk.

    Dual strategy:
    1. Network interceptor — catches the CDN image response (fast path).
       Accepts any content-type: image/* response above _MIN_IMAGE_BYTES from
       a known Grok domain, OR any large image/png or image/jpeg from any domain
       (generated images are much larger than UI sprites).
    2. DOM poller — every 2 s scrolls and looks for <img> elements whose src
       is a fetchable URL (http/blob) not seen before prompt submission.

    Returns:
        Absolute path to the saved file on success.
        "REFUSAL:<text>" if Grok declines to generate.

    Raises:
        asyncio.TimeoutError after _IMAGE_WAIT_TIMEOUT_S s (default 600s; see
        GROK_IMAGE_WAIT_TIMEOUT_S).
    """
    loop = asyncio.get_running_loop()
    img_future:     asyncio.Future[bytes] = loop.create_future()
    refusal_future: asyncio.Future[str]   = loop.create_future()

    # The redesigned /imagine page renders results in a masonry feed that already
    # contains the user's existing gallery/history. DOM order does NOT match
    # visual order, and the feed isn't loaded yet at submit time, so "first new
    # img" reliably grabs a stale history thumbnail. Instead: once the existing
    # feed has rendered, record the CURRENT topmost feed image as a baseline; the
    # image generated for THIS prompt then appears as a DIFFERENT image at the top
    # (newest lands first). If nothing new ever tops the baseline we time out —
    # correct, e.g. when generation is unavailable (lapsed SuperGrok billing).
    async def _top_big_src() -> Optional[str]:
        """Full src of the topmost main-feed-sized data: image, or None.
        Sidebar/history thumbnails render small and are excluded by width."""
        try:
            return await page.evaluate(
                """() => {
                    let best = null;
                    for (const im of document.querySelectorAll('img[src^="data:image"]')) {
                        const r = im.getBoundingClientRect();
                        if (r.width < 200 || im.naturalWidth < 400) continue;
                        const top = r.top + window.scrollY;
                        if (best === null || top < best.top) best = {top, s: im.src};
                    }
                    return best ? best.s : null;
                }"""
            )
        except Exception:
            return None

    async def _result_ready() -> bool:
        """True once a finished generation result is on screen. Grok shows
        'Enhance Quality' / 'Think Harder' actions only under a completed result,
        never while merely browsing the feed — so this marks generation done."""
        try:
            return await page.evaluate(
                """() => [...document.querySelectorAll('button')]
                    .some(b => /enhance|think harder/i.test(b.innerText || ''))"""
            )
        except Exception:
            return False

    # Record the topmost result image the INSTANT we start waiting — this runs
    # right after submit, before the new generation has rendered (~10s), so it
    # captures the prior top (a previous result or None), NOT our new image. We
    # must NOT wait here: generation is fast, and waiting would let the fresh
    # image become the baseline and then be wrongly excluded.
    baseline_src: Optional[str] = await _top_big_src()

    # http/blob snapshot for the fallback path (rare now that results are data:).
    _pre_srcs: set[str] = set()
    try:
        for el in await page.query_selector_all("img[src]"):
            src = await el.get_attribute("src")
            if src and not src.startswith("data:image"):
                _pre_srcs.add(src)
    except Exception:
        pass

    # ── Network interceptor ────────────────────────────────────────────────────
    async def on_response(response) -> None:
        if img_future.done():
            return
        ct = response.headers.get("content-type", "")
        if not ct.startswith("image/"):
            return
        # Only accept the user's generation CDN — NOT any large image. The
        # gallery/showcase images (imagine-public.x.ai, grok.com/_next/image)
        # would otherwise be captured as false positives.
        if not any(d in response.url for d in _GROK_IMAGE_DOMAINS):
            return
        try:
            body = await response.body()
        except Exception:
            return
        if not body or len(body) < _MIN_IMAGE_BYTES:
            return
        if not img_future.done():
            img_future.set_result(body)

    page.on("response", on_response)

    # ── DOM poller ─────────────────────────────────────────────────────────────
    async def _poll() -> None:
        while True:
            # Keep the TOP of the feed rendered (newest generation lands there).
            # Deliberately do NOT scroll to the bottom — that lazy-loads older
            # history we never want.
            try:
                await page.evaluate("window.scrollTo(0, 0)")
            except Exception:
                pass

            # Refusal detection — look for canned refusal phrases in response text
            try:
                text_els = await page.query_selector_all(
                    '[class*="message"] p, [class*="response"] p, article p'
                )
                for el in text_els:
                    txt = await el.inner_text()
                    if txt and any(w in txt.lower() for w in (
                        "i can't", "i'm unable", "i cannot", "i'm not able",
                        "can't generate", "cannot generate", "unable to generate",
                        "not able to create", "can't create",
                    )):
                        if not refusal_future.done():
                            refusal_future.set_result(txt)
                        return
            except Exception:
                pass

            # Primary: capture the topmost main-feed image once (a) a completed
            # result is on screen and (b) the top image differs from the baseline
            # we snapshotted at submit time — i.e. our fresh generation has
            # replaced whatever was there. Position-based (not DOM order) so we
            # never grab a history thumbnail; baseline + result-marker gated so we
            # never return a pre-existing image and never fire mid-generation.
            if not img_future.done():
                top = await _top_big_src()
                if top and top != baseline_src and await _result_ready():
                    try:
                        data = base64.b64decode(top.split(",", 1)[1])
                    except Exception:
                        data = b""
                    if len(data) >= _MIN_IMAGE_BYTES and not img_future.done():
                        img_future.set_result(data)
                        return

            # Fallback: a fresh blob:/assets.grok.com image (same-origin or the
            # user's CDN) — kept in case Grok reverts from inline data: URIs.
            if not img_future.done():
                for sel in ('img[src^="blob:"]', 'img[src*="assets.grok.com"]'):
                    try:
                        for el in await page.query_selector_all(sel):
                            src = await el.get_attribute("src")
                            if not src or src in _pre_srcs:
                                continue
                            byte_list = await page.evaluate(
                                """async (url) => {
                                    try {
                                        const resp = await fetch(url, {credentials: 'include'});
                                        if (!resp.ok) return null;
                                        const ct = resp.headers.get('content-type') || '';
                                        if (ct && !ct.startsWith('image/')) return null;
                                        const arr = new Uint8Array(await resp.arrayBuffer());
                                        if (arr.length < 8192) return null;
                                        return Array.from(arr);
                                    } catch (e) { return null; }
                                }""",
                                src,
                            )
                            if byte_list and not img_future.done():
                                img_future.set_result(bytes(byte_list))
                                return
                    except Exception:
                        pass

            await asyncio.sleep(2)

    poll_task = asyncio.create_task(_poll())
    try:
        done, _ = await asyncio.wait(
            {img_future, refusal_future},
            timeout=_IMAGE_WAIT_TIMEOUT_S,
        )
    finally:
        poll_task.cancel()
        try:
            page.remove_listener("response", on_response)
        except Exception:
            pass

    if not done:
        raise asyncio.TimeoutError()

    if refusal_future in done:
        return f"REFUSAL:{refusal_future.result()}"

    body = img_future.result()

    # Detect format from magic bytes
    if body[:4] == b"\x89PNG":
        ext = "png"
    elif body[:3] == b"\xff\xd8\xff":
        ext = "jpg"
    elif body[:4] == b"RIFF":
        ext = "webp"
    else:
        ext = "png"

    path = os.path.join(OUTPUT_DIR, f"{uuid.uuid4().hex}.{ext}")
    Path(path).write_bytes(body)
    return os.path.abspath(path)


async def _wait_for_and_save_image_batch(page: Page) -> list[str]:
    """Batch variant of `_wait_for_and_save_image`.

    Grok Imagine's web UI batch-generates N candidates per prompt server-side
    (confirmed: `mediaGenInput.numOfImages: 8` committed via WebSocket before
    the DOM even renders a result — see routes.ts comment for the full trace).
    Rather than grabbing the first candidate and discarding the rest (which was
    the original, incorrect assumption), this waits for the full batch to land
    and returns every candidate's saved path.

    Detects "batch settled" by requiring the count of new large data:image
    srcs (above the pre-submit baseline) to stay unchanged across two
    consecutive 2s polls, once `_result_ready()` is true — images render
    progressively, so a single snapshot right at result-ready can undercount.

    NOTE: this is the text-to-image (grok_web_generate_image) capture path —
    inline base64 data: URIs only. grok_web_edit_image does NOT use this: its
    post-upload UI serves results as hosted assets.grok.com URLs instead (no
    data: URIs at all — confirmed live 2026-09-27), so it has its own capture
    function, `_wait_for_and_save_edit_result`, below.

    Returns:
        List of absolute paths to saved files (length >= 1 on success).
        Raises asyncio.TimeoutError after _IMAGE_WAIT_TIMEOUT_S s (default 600s;
        see GROK_IMAGE_WAIT_TIMEOUT_S) if nothing ever appears.
    """
    async def _all_big_srcs() -> list[str]:
        """Every large main-feed data: image src currently rendered, newest first."""
        try:
            return await page.evaluate(
                """() => {
                    const out = [];
                    for (const im of document.querySelectorAll('img[src^="data:image"]')) {
                        const r = im.getBoundingClientRect();
                        if (r.width < 200 || im.naturalWidth < 400) continue;
                        out.push({top: r.top + window.scrollY, s: im.src});
                    }
                    out.sort((a, b) => a.top - b.top);
                    return out.map(o => o.s);
                }"""
            )
        except Exception:
            return []

    async def _result_ready() -> bool:
        try:
            return await page.evaluate(
                """() => [...document.querySelectorAll('button')]
                    .some(b => /enhance|think harder/i.test(b.innerText || ''))"""
            )
        except Exception:
            return False

    baseline = set(await _all_big_srcs())

    loop = asyncio.get_running_loop()
    deadline = loop.time() + _IMAGE_WAIT_TIMEOUT_S
    refusal_text: Optional[str] = None
    stable_new: list[str] = []
    prev_count = -1

    while loop.time() < deadline:
        # Refusal detection — same phrases as the single-image path.
        try:
            text_els = await page.query_selector_all(
                '[class*="message"] p, [class*="response"] p, article p'
            )
            for el in text_els:
                txt = await el.inner_text()
                if txt and any(w in txt.lower() for w in (
                    "i can't", "i'm unable", "i cannot", "i'm not able",
                    "can't generate", "cannot generate", "unable to generate",
                    "not able to create", "can't create",
                )):
                    refusal_text = txt
                    break
        except Exception:
            pass
        if refusal_text:
            break

        try:
            await page.evaluate("window.scrollTo(0, 0)")
        except Exception:
            pass

        if await _result_ready():
            current = [s for s in await _all_big_srcs() if s not in baseline]
            if current and len(current) == prev_count:
                stable_new = current
                break
            prev_count = len(current)

        await asyncio.sleep(2)
    else:
        raise asyncio.TimeoutError()

    if refusal_text:
        return [f"REFUSAL:{refusal_text}"]

    if not stable_new:
        raise asyncio.TimeoutError()

    paths: list[str] = []
    for src in stable_new:
        try:
            data = base64.b64decode(src.split(",", 1)[1])
        except Exception:
            continue
        if len(data) < _MIN_IMAGE_BYTES:
            continue
        if data[:4] == b"\x89PNG":
            ext = "png"
        elif data[:3] == b"\xff\xd8\xff":
            ext = "jpg"
        elif data[:4] == b"RIFF":
            ext = "webp"
        else:
            ext = "png"
        path = os.path.join(OUTPUT_DIR, f"{uuid.uuid4().hex}.{ext}")
        Path(path).write_bytes(data)
        paths.append(os.path.abspath(path))

    if not paths:
        raise asyncio.TimeoutError()
    return paths


# Path segment that marks a real generated/edited-result asset on
# assets.grok.com, as opposed to the raw uploaded source (hosted at
# `.../<uuid>/content`) or the user's own avatar
# (`.../<id>/<hash>-profile-picture.webp`). Confirmed live 2026-09-27.
_EDIT_ASSET_MARKER = "/generated/"


async def _generated_asset_urls(page: Page) -> set[str]:
    """Every assets.grok.com "generated" image URL currently in the DOM.

    On the post-upload Precise Edit canvas this includes BOTH the individual
    auto-detected segment thumbnails (already present immediately after
    upload, before any edit is submitted) AND the actual edit result once one
    lands — both are served from the same `/generated/<uuid>/image.jpg` path
    pattern. Callers MUST diff against a pre-submit baseline (see
    `_wait_for_and_save_edit_result`) or every call would incorrectly return
    the original image's segment crops instead of the edit.
    """
    try:
        return set(await page.evaluate(
            """(marker) => [...document.querySelectorAll('img[src*="assets.grok.com"]')]
                .map(im => im.src)
                .filter(s => s.includes(marker))""",
            _EDIT_ASSET_MARKER,
        ))
    except Exception:
        return set()


async def _wait_for_and_save_edit_result(
    page: Page, ctx: BrowserContext, baseline: set[str]
) -> list[str]:
    """Capture the result of a grok_web_edit_image submission.

    Unlike text-to-image generation (inline base64 `data:` URIs — see
    `_wait_for_and_save_image_batch`), the post-upload Precise Edit UI serves
    results as HOSTED URLs (`https://assets.grok.com/users/<id>/generated/
    <uuid>/image.jpg`) — confirmed live 2026-09-27 via DOM dump; there are no
    `data:image` srcs in this UI at all, which is why reusing the generate-flow
    capture function for edits always timed out (it was polling for a src
    pattern that can never appear here).

    `baseline` must be `_generated_asset_urls(page)` captured right after
    upload, BEFORE the edit is submitted — see note on that function for why.

    Done detection: `button[aria-label="Regenerate"]` appears once an edit
    result lands. This UI never renders the generate-flow's "Enhance"/"Think
    Harder" buttons, so that heuristic does not apply here.

    Returns:
        List of absolute paths to saved files (length >= 1 on success).
        Raises asyncio.TimeoutError after _IMAGE_WAIT_TIMEOUT_S s (default 600s;
        see GROK_IMAGE_WAIT_TIMEOUT_S) if nothing new ever appears.
    """
    async def _ready() -> bool:
        try:
            return await page.evaluate(
                '() => !!document.querySelector(\'button[aria-label="Regenerate"]\')'
            )
        except Exception:
            return False

    loop = asyncio.get_running_loop()
    deadline = loop.time() + _IMAGE_WAIT_TIMEOUT_S
    stable_new: list[str] = []
    prev_count = -1

    while loop.time() < deadline:
        if await _ready():
            current = [u for u in await _generated_asset_urls(page) if u not in baseline]
            if current and len(current) == prev_count:
                stable_new = current
                break
            prev_count = len(current)
        await asyncio.sleep(2)
    else:
        raise asyncio.TimeoutError()

    if not stable_new:
        raise asyncio.TimeoutError()

    paths: list[str] = []
    for url in stable_new:
        try:
            resp = await ctx.request.get(url)
            if not resp.ok:
                continue
            data = await resp.body()
        except Exception:
            continue
        if len(data) < _MIN_IMAGE_BYTES:
            continue
        path = os.path.join(OUTPUT_DIR, f"{uuid.uuid4().hex}.jpg")
        Path(path).write_bytes(data)
        paths.append(os.path.abspath(path))

    if not paths:
        raise asyncio.TimeoutError()
    return paths


# ── Text/search response capture ───────────────────────────────────────────────

_REFUSAL_PHRASES = (
    "i can't", "i'm unable", "i cannot", "i'm not able",
)

# Container for one turn's rendered answer on the main grok.com chat surface
# (verified against the live DOM — distinct from /imagine). Both the user's
# own prompt and Grok's reply render as `.response-content-markdown`, in DOM
# order, so the LAST match is always the assistant's latest turn.
_RESPONSE_TEXT_SELECTOR = ".response-content-markdown"
_RESPONSE_LINK_SELECTOR = ".response-content-markdown a[href^=\"http\"]"


async def _wait_for_stop_button_gone(page: Page, timeout: float = 5.0) -> None:
    """Wait briefly for the stop-generation button to appear, then for it to vanish."""
    for sel in _STOP_SELECTORS:
        try:
            await page.wait_for_selector(sel, timeout=int(timeout * 1000))
            await page.wait_for_selector(sel, state="hidden", timeout=300_000)
            return
        except Exception:
            pass


async def _stop_generation_if_active(page: Page) -> None:
    """Best-effort UI stop-click — kept as a first attempt, but NOT relied on.

    Confirmed insufficient: after this ran and returned, the container still
    had live established HTTPS connections to Grok/CDN edges an hour later,
    with no call in flight (checked /proc/net/tcp directly). Grok Imagine's
    continuous generation is driven by something (SSE/WebSocket/long-poll)
    that a DOM button click does not reliably tear down — the button may
    reflect only the single render we already captured, not the underlying
    feed connection. Real termination happens in `_close_gen_page()` below,
    which closes the page/tab outright.
    """
    for sel in _STOP_SELECTORS:
        try:
            btn = await page.query_selector(sel)
            if btn and await btn.is_visible():
                await btn.click()
                # Give the click a moment to register before we move on.
                try:
                    await page.wait_for_selector(sel, state="hidden", timeout=5000)
                except Exception:
                    pass
                return
        except Exception:
            pass


async def _close_gen_page(page: Page) -> None:
    """Forcibly close the page/tab used for a generation — the real stop.

    Grok Imagine's continuous-feed generation survives a UI stop-click and
    even survives page.goto() navigation away from /imagine — confirmed live:
    established TCP connections to Grok/CDN edge IPs persisted for an hour
    after a call returned with nothing in flight. Closing the page tears down
    its network connections at the socket level, which is unconditional
    regardless of what mechanism (SSE/WebSocket/long-poll) is actually behind
    the continuous generation. `_get_or_open_page()` opens a fresh page next
    call, so this never breaks the persistent-profile (login/cookies) reuse —
    only the tab itself is recycled, not the browser context or session.
    """
    try:
        await page.close()
    except Exception:
        pass


async def _wait_for_text_response(page: Page) -> str:
    """Wait for Grok to produce a complete text response and extract it.

    Returns formatted 'answer: <text>\\nsources:\\n- [title](url)' string.
    Returns 'REFUSAL:<text>' if refusal phrases are detected.
    Raises asyncio.TimeoutError after 60s."""
    await _wait_for_stop_button_gone(page, timeout=5.0)

    loop = asyncio.get_running_loop()
    deadline = loop.time() + 60
    prev_text = ""
    current_text = ""
    while loop.time() < deadline:
        try:
            els = await page.query_selector_all(_RESPONSE_TEXT_SELECTOR)
            current_text = (await els[-1].inner_text()).strip() if els else ""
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

    if any(phrase in current_text.lower() for phrase in _REFUSAL_PHRASES):
        return f"REFUSAL:{current_text}"

    sources: list[str] = []
    try:
        link_els = await page.query_selector_all(_RESPONSE_LINK_SELECTOR)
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


# ── MCP Tools ──────────────────────────────────────────────────────────────────

@mcp.tool()
async def grok_web_setup() -> str:
    """Open a visible browser and navigate to grok.com.

    Log in with your X (Twitter) account, then call grok_web_setup_complete.
    Cannot be called while another setup browser is already open."""
    global _setup_playwright, _setup_context
    if _setup_context:
        return "Setup browser already open. Log in and call grok_web_setup_complete."
    try:
        _setup_playwright, _setup_context = await _launch_context(headless=False)
        page = await _get_or_open_page(_setup_context)
        await page.goto(_GROK_URL, wait_until="domcontentloaded")
        return (
            "Browser open — log in to grok.com with your X account, "
            "then call grok_web_setup_complete."
        )
    except Exception as exc:
        _setup_playwright = _setup_context = None
        return f"Error: {exc}"


@mcp.tool()
async def grok_web_setup_complete() -> str:
    """Close the setup browser and persist the X session profile to disk.

    The saved profile is reused for all subsequent grok_web_generate_image calls."""
    global _setup_playwright, _setup_context
    if not _setup_context:
        return "Error: no setup browser open. Call grok_web_setup first."
    try:
        await _setup_context.close()
        await _setup_playwright.stop()
        _setup_context = _setup_playwright = None
        return f"Session profile saved to {PROFILE_DIR}. Ready to generate images."
    except Exception as exc:
        _setup_context = _setup_playwright = None
        return f"Error saving profile: {exc}"


@mcp.tool()
async def grok_web_import_cookies(
    cookies_path: str = "/home/neuroclaw-v1/references/grok-cookies/cookies.json",
) -> str:
    """Import grok.com session cookies from a Cookie-Editor JSON export.

    Use this on a headless server instead of grok_web_setup:
    1. On your local machine, log in to grok.com in Chrome/Firefox.
    2. Export cookies with the Cookie-Editor extension.
    3. Copy the JSON file to the server path specified here.
    4. Call this tool — it injects the cookies into the Chromium profile.
    """
    if not os.path.exists(cookies_path):
        return f"Error: cookies file not found at {cookies_path}"

    _same_site_map = {
        "no_restriction": "None",
        "lax":            "Lax",
        "strict":         "Strict",
        "unspecified":    "Lax",
    }

    try:
        raw = json.loads(Path(cookies_path).read_text())
    except Exception as exc:
        return f"Error reading cookies file: {exc}"

    pw = ctx = None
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
                "sameSite": _same_site_map.get(
                    str(c.get("sameSite", "")).lower(), "Lax"
                ),
            }
            exp = c.get("expirationDate")
            if exp and not c.get("session", False):
                entry["expires"] = float(exp)
            cookies.append(entry)
        await ctx.add_cookies(cookies)
        await ctx.close()
        await pw.stop()
        ctx = pw = None
        return (
            f"Imported {len(cookies)} cookies into {PROFILE_DIR}. "
            "Ready to generate images."
        )
    except Exception as exc:
        return f"Error importing cookies: {exc}"
    finally:
        if ctx:
            try:
                await ctx.close()
            except Exception:
                pass
        if pw:
            try:
                await pw.stop()
            except Exception:
                pass


@mcp.tool(output_schema=None)
async def grok_web_generate_image(prompt: str) -> str:
    """Generate an image via grok.com's Grok Imagine using the web UI quota.

    No xAI API key or API rate limits — uses your logged-in X session.
    Requires a saved session: call grok_web_setup or grok_web_import_cookies first.

    Args:
        prompt: Description of the image to generate.

    Returns:
        "path: /abs/path/image.png\\ndescription: <prompt>" on success.
        "Error: <reason>" on failure.
    """
    if not _profile_exists():
        return (
            "Error: no session profile found — "
            "run grok_web_setup or grok_web_import_cookies first"
        )

    async with _gen_lock:
        try:
            _, ctx = await _get_gen_context()
            page = await _get_or_open_page(ctx)

            # Navigate fresh to /imagine so the pre-snapshot only sees templates,
            # not previously generated images.
            await page.goto(_GROK_URL, wait_until="domcontentloaded")
            await asyncio.sleep(2)

            # Check session is alive
            if any(x in page.url for x in (
                "x.com/i/oauth2", "twitter.com/login", "x.com/login", "accounts.x.com"
            )):
                return "Error: session expired — run grok_web_setup or grok_web_load_storage_state"

            # Start image watcher BEFORE submitting so the network interceptor
            # is active when the generation response arrives (images can appear
            # in <10s on the Imagine page — faster than the old chat flow).
            watcher_task = asyncio.create_task(_wait_for_and_save_image(page))
            await asyncio.sleep(0.5)  # Let interceptor register

            await _submit_prompt(page, prompt)

            try:
                result = await asyncio.wait_for(watcher_task, timeout=_IMAGE_WAIT_TIMEOUT_S)
            except asyncio.TimeoutError:
                watcher_task.cancel()
                await _reset_gen_context()
                return f"Error: image generation timed out after {_IMAGE_WAIT_TIMEOUT_S}s"

            # We have our image — the feed keeps rendering more variations
            # unattended (confirmed: live connections to Grok/CDN edges
            # persisted an hour after a call returned). Try the UI stop
            # click first (harmless, occasionally helps immediately), then
            # unconditionally close the page — that's what actually kills
            # the underlying connection driving continuous generation.
            try:
                await _stop_generation_if_active(page)
            except Exception:
                pass
            await _close_gen_page(page)

            if result.startswith("REFUSAL:"):
                return result[8:]

            async with _memory_lock:
                global _last_image
                _last_image = result

            return image_tool_result(result, f"path: {result}\ndescription: {prompt}")

        except FileNotFoundError:
            return "Error: Playwright Chromium not installed — run: playwright install chromium"
        except Exception as exc:
            await _reset_gen_context()
            return f"Error: {exc}"


@mcp.tool(output_schema=None)
async def grok_web_generate_image_batch(prompt: str) -> str:
    """Generate a full batch of images via grok.com's Grok Imagine web UI.

    Grok Imagine's web tier batch-generates multiple candidates per prompt by
    design (server-committed before any client-side hook could intercept it —
    there is no way to request just one image from this surface). Use this
    when you want the whole batch to pick from. For a single guaranteed image,
    use the direct-API tools instead (grok_image_edit/grok_image_compose, or
    xAI · Grok Imagine in Studio) — those are strictly one-image-per-call.

    Args:
        prompt: Description of the images to generate.

    Returns:
        "paths: [p1, p2, ...]\\ndescription: <prompt>" on success (plus inline
        image blocks for every candidate).
        "Error: <reason>" on failure.
    """
    if not _profile_exists():
        return (
            "Error: no session profile found — "
            "run grok_web_setup or grok_web_import_cookies first"
        )

    async with _gen_lock:
        try:
            _, ctx = await _get_gen_context()
            page = await _get_or_open_page(ctx)

            await page.goto(_GROK_URL, wait_until="domcontentloaded")
            await asyncio.sleep(2)

            if any(x in page.url for x in (
                "x.com/i/oauth2", "twitter.com/login", "x.com/login", "accounts.x.com"
            )):
                return "Error: session expired — run grok_web_setup or grok_web_load_storage_state"

            watcher_task = asyncio.create_task(_wait_for_and_save_image_batch(page))
            await asyncio.sleep(0.5)

            await _submit_prompt(page, prompt)

            try:
                results = await asyncio.wait_for(watcher_task, timeout=_IMAGE_WAIT_TIMEOUT_S)
            except asyncio.TimeoutError:
                watcher_task.cancel()
                await _reset_gen_context()
                return f"Error: image generation timed out after {_IMAGE_WAIT_TIMEOUT_S}s"

            try:
                await _stop_generation_if_active(page)
            except Exception:
                pass
            await _close_gen_page(page)

            if len(results) == 1 and results[0].startswith("REFUSAL:"):
                return results[0][8:]

            async with _memory_lock:
                global _last_image
                _last_image = results[0]

            return images_tool_result(results, f"paths: {results}\ndescription: {prompt}")

        except FileNotFoundError:
            return "Error: Playwright Chromium not installed — run: playwright install chromium"
        except Exception as exc:
            await _reset_gen_context()
            return f"Error: {exc}"


# Attachment control on grok.com/imagine — confirmed live 2026-09-27. Uploading
# drops the page into a "Precise Edit / Segments" canvas that auto-detects
# objects in the image, BUT (also confirmed live) selecting a segment is NOT
# required: typing a whole-image edit into the same bottom composer and
# clicking its submit button (aria-label="Edit") edits the entire image
# directly — verified end-to-end with screenshots (dragon fire orange→blue,
# fully rendered within ~10s, no segment ever clicked). Segments exist for
# users who want to scope an edit to one detected object; grok_web_edit_image
# deliberately skips that entirely and always does a whole-image edit.
_ATTACH_SELECTORS = [
    'button[aria-label*="ttach"]',
    '[data-testid*="attach"]',
    'button[aria-label*="pload"]',
    '[data-testid*="upload"]',
]


async def _upload_image(page: Page, image_path: str) -> None:
    """Attach a local image file to the Grok Imagine composer before submit."""
    file_input = None
    for sel in _ATTACH_SELECTORS:
        try:
            el = await page.wait_for_selector(sel, timeout=2_000)
        except Exception:
            continue
        if not el:
            continue
        tag = await el.evaluate("e => e.tagName.toLowerCase()")
        if tag == "input":
            file_input = el
        else:
            await el.click()
            # File inputs are routinely kept hidden (class="hidden") and
            # revealed only via a proxy button click — set_input_files works
            # fine on a hidden input, so wait for "attached", not "visible".
            file_input = await page.wait_for_selector(
                'input[type="file"]', timeout=5_000, state="attached"
            )
        break
    if file_input is None:
        # Generic fallback: confirmed live 2026-09-27 — grok.com/imagine keeps
        # 3 hidden `input[type="file"].hidden` elements mounted at all times,
        # no visible attach button gating them. Must wait for "attached", not
        # the Playwright default "visible", or this always times out even
        # though the element genuinely exists.
        file_input = await page.wait_for_selector(
            'input[type="file"]', timeout=3_000, state="attached"
        )
    await file_input.set_input_files(image_path)
    # NOTE: deliberately no fixed sleep here. set_input_files only ATTACHES the
    # file — measured live, it returns in ~0.5-0.7s regardless of file size,
    # while the Precise Edit canvas appears much later (upload + segmentation).
    # Callers that need the canvas must await _wait_for_edit_canvas().


# Measured live 2026-09-29 (instrumented DOM poll, same session, headless):
#
#   source size   canvas ready   composer y-position over time
#   4.5 KB        2.8 s          200 -> 619 -> 595   (two-step settle)
#   17.7 MB       9.8 s          200 -> 595
#
# Until the canvas mounts, the page still shows the PLAIN GENERATE composer at
# y=200, and `_find_input` returns it quite happily. Text typed there is thrown
# away when the canvas mounts and replaces the composer — so the real edit box
# ends up EMPTY, `button[aria-label="Edit"]` stays permanently DISABLED, and the
# submit poll times out. That is why a 17.7 MB source failed 100% of the time
# while a 4.5 KB one passed: the old code typed at ~3s and the small-image
# canvas happened to land at 2.8s. It was winning a race by ~0.2s.
#
# 120s default is a CEILING, not a delay — the poll returns as soon as the
# canvas is stable. 17.7 MB took 9.8s on a fast link; leave room for a big
# source on a slow one.
_EDIT_CANVAS_TIMEOUT_S = int(os.getenv("GROK_EDIT_CANVAS_TIMEOUT_S", "120"))

_EDIT_SUBMIT_SELECTOR = 'button[aria-label="Edit"]'


async def _composer_box(page: Page) -> Optional[dict]:
    """Bounding box of the prompt composer, or None. Non-blocking (query_selector,
    not wait_for_selector) because this is called in a poll loop."""
    for sel in _INPUT_SELECTORS:
        try:
            el = await page.query_selector(sel)
            if el:
                box = await el.bounding_box()
                if box:
                    return box
        except Exception:
            pass
    return None


async def _wait_for_edit_canvas(page: Page, timeout_s: Optional[int] = None) -> float:
    """Block until the post-upload "Precise Edit" canvas is mounted AND settled.

    Two conditions, both measured as necessary:

    1. `button[aria-label="Edit"]` is attached — the canvas's own submit control,
       which appears exactly when the composer leaves generate-mode position.
       Same selector the submit step depends on, so readiness and submit cannot
       disagree about what "the edit canvas" means.
    2. The composer's bounding box is unchanged across two consecutive polls.
       Required, not defensive: on small sources the canvas settles in TWO steps
       (y=619 then y=595, ~1s apart) and typing into the intermediate layout is
       discarded by the second re-render exactly as typing into the generate
       composer is.

    Returns:
        Seconds waited, for diagnostics.

    Raises:
        RuntimeError if the canvas never appears. Kept DISTINCT from "submit
        never became clickable": this means the upload produced no editor at all
        (grok.com silently refuses moderated sources), whereas an unclickable
        submit on a mounted canvas means the submit selector moved. Conflating
        them points the next reader at the wrong half of the flow.
    """
    budget = _EDIT_CANVAS_TIMEOUT_S if timeout_s is None else timeout_s
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    deadline = t0 + budget
    last: Optional[tuple[int, int]] = None

    while loop.time() < deadline:
        present = False
        try:
            present = await page.query_selector(_EDIT_SUBMIT_SELECTOR) is not None
        except Exception:
            present = False
        if present:
            box = await _composer_box(page)
            if box is not None:
                # Round: sub-pixel jitter is not a re-render.
                cur = (round(box["y"]), round(box["height"]))
                if last == cur:
                    return loop.time() - t0
                last = cur
        await asyncio.sleep(0.5)

    raise RuntimeError(
        f"Precise Edit canvas never appeared within {budget}s of upload "
        f"(no {_EDIT_SUBMIT_SELECTOR}). The file WAS attached, so this is not a "
        "missing attach control: either grok.com silently refused the source "
        "(it does that for moderated uploads — no DOM error, the editor simply "
        "never opens), or the Precise Edit UI changed. Try a plainly neutral "
        "image; if that fails too, the canvas selectors need updating."
    )


@mcp.tool(output_schema=None)
async def grok_web_edit_image(prompt: str, image_path: str) -> str:
    """Edit an existing image using a prompt via grok.com's Grok Imagine web UI
    (whole-image edit via the post-upload "Precise Edit" composer), using your
    logged-in X session instead of the xAI API.

    Uploading routes into a segment-detection canvas, but this tool does NOT
    select a segment — it types the prompt into the same composer and submits
    a whole-image edit directly (confirmed live: no segment click needed).

    Like grok_web_generate_image, the web tier may return more than one
    candidate per edit — this tool captures and returns whatever the batch
    watcher sees (usually 1, possibly more), instead of assuming exactly one.

    For a guaranteed single edited image with no session/browser dependency,
    prefer grok_image_edit (direct xAI API) instead.

    Args:
        prompt: Description of the change to make.
        image_path: Absolute path to the source image on disk.

    Returns:
        "paths: [p1, ...]\\ndescription: <prompt>" on success (plus inline
        image blocks). "Error: <reason>" on failure — including if grok.com's
        attach control can't be found (UI may have changed since this was
        written; needs a selector update, not a retry).
    """
    if not os.path.exists(image_path):
        return "Error: image_path not found"
    if not _profile_exists():
        return (
            "Error: no session profile found — "
            "run grok_web_setup or grok_web_import_cookies first"
        )

    async with _gen_lock:
        try:
            _, ctx = await _get_gen_context()
            page = await _get_or_open_page(ctx)

            await page.goto(_GROK_URL, wait_until="domcontentloaded")
            await asyncio.sleep(2)

            if any(x in page.url for x in (
                "x.com/i/oauth2", "twitter.com/login", "x.com/login", "accounts.x.com"
            )):
                return "Error: session expired — run grok_web_setup or grok_web_load_storage_state"

            try:
                await _upload_image(page, image_path)
            except Exception as exc:
                return f"Error: could not find attachment control — Grok UI may have changed ({exc})"

            # MUST come before both the baseline capture and the typing below.
            #
            # vs typing: until the canvas mounts, `_find_input` returns the plain
            # GENERATE composer, and text typed there is discarded when the canvas
            # replaces it — leaving the edit box empty and its submit button
            # permanently disabled. Scales with source size (4.5 KB -> 2.8s,
            # 17.7 MB -> 9.8s), so the old fixed 1s sleep failed every large
            # source and merely got lucky on small ones.
            #
            # vs baseline: segment detection keeps ADDING generated/ crop URLs
            # while the canvas builds. Baselining at a fixed 1.5s captured only
            # the first few, so crops that landed afterwards looked "new" to the
            # watcher and could be returned as the edit result. Waiting for the
            # canvas to settle first means segmentation has finished emitting.
            await _wait_for_edit_canvas(page)

            # Must capture BEFORE submit — the segment-detection pass already
            # populates several assets.grok.com/.../generated/ URLs for the
            # ORIGINAL image's auto-detected object crops, and the edit result
            # lands under that exact same path pattern (confirmed live
            # 2026-09-27). Without this baseline, every call would incorrectly
            # return the source image's segment thumbnails instead of the edit.
            baseline = await _generated_asset_urls(page)

            watcher_task = asyncio.create_task(
                _wait_for_and_save_edit_result(page, ctx, baseline)
            )
            await asyncio.sleep(0.5)

            # aria-label="Edit" is this composer's submit button — plain Enter
            # does NOT submit it (confirmed live: leaves the prompt sitting in
            # the box, canvas idle). Must be clicked explicitly.
            #
            # preserve_composer=True is REQUIRED, not defensive: the upload
            # above is the only thing that puts the page into the Precise Edit
            # state, and _submit_prompt's default generate-flow housekeeping
            # (Escape / "Image" mode click / generic-Submit fallback) tears
            # that state down and silently degrades this into a from-scratch
            # generation. See _dismiss_overlays for the measured A/B.
            await _submit_prompt(
                page,
                prompt,
                # Same constant _wait_for_edit_canvas polls on, deliberately:
                # readiness and submit must never disagree about which control
                # identifies the edit canvas.
                extra_send_selectors=[_EDIT_SUBMIT_SELECTOR],
                preserve_composer=True,
            )

            try:
                results = await asyncio.wait_for(watcher_task, timeout=_IMAGE_WAIT_TIMEOUT_S)
            except asyncio.TimeoutError:
                watcher_task.cancel()
                await _reset_gen_context()
                # grok.com moderates uploads, and a refused source is NOT
                # surfaced as a refusal anywhere in the DOM: the composer simply
                # clears and no result is ever produced — externally identical
                # to a hang. Confirmed live 2026-09-29: an explicit source image
                # burned the full 300s here while a neutral one completed in
                # ~40s on the same session, same code path. Name the likely
                # cause instead of making the caller re-diagnose it from
                # scratch (the original message cost a full probe session).
                return (
                    f"Error: no edit result after {_IMAGE_WAIT_TIMEOUT_S}s. The session is probably fine — "
                    "grok.com silently drops moderated source images or prompts "
                    "(the composer clears and nothing renders), which is "
                    "indistinguishable from a hang here. Try a different source image "
                    "or prompt; if a plainly neutral image ALSO fails, the Precise "
                    "Edit UI selectors have changed and need updating — not a retry."
                )

            try:
                await _stop_generation_if_active(page)
            except Exception:
                pass
            await _close_gen_page(page)

            if len(results) == 1 and results[0].startswith("REFUSAL:"):
                return results[0][8:]

            async with _memory_lock:
                global _last_image
                _last_image = results[0]

            return images_tool_result(results, f"paths: {results}\ndescription: {prompt}")

        except FileNotFoundError:
            return "Error: Playwright Chromium not installed — run: playwright install chromium"
        except Exception as exc:
            await _reset_gen_context()
            return f"Error: {exc}"


@mcp.tool()
async def grok_web_remember_image(image_path: str, label: str) -> str:
    """Store an image path under a named label for later retrieval."""
    try:
        async with _memory_lock:
            _memory[label] = image_path
        return f"Remembered '{label}': {image_path}"
    except Exception as e:
        return f"Error: {type(e).__name__}: {e}"


@mcp.tool()
async def grok_web_recall_image(label: str = "") -> str:
    """Retrieve a stored image path. Omit label to get the last generated image."""
    try:
        if label:
            if label not in _memory:
                return f"Error: no image remembered as '{label}'"
            return _memory[label]
        if _last_image is None:
            return "Error: no image in memory yet"
        return _last_image
    except Exception as e:
        return f"Error: {type(e).__name__}: {e}"


@mcp.tool()
async def grok_web_search(query: str) -> str:
    """Search the web via Grok's live web/X-grounded AI on grok.com.

    Requires a saved session: call grok_web_setup or grok_web_import_cookies first.
    Returns: 'answer: <text>\\nsources:\\n- [title](url)\\n...'
    On refusal: 'REFUSAL:<text>'  On timeout: 'Error: search timed out after 60s'"""
    if not _profile_exists():
        return (
            "Error: no session profile found — "
            "run grok_web_setup or grok_web_import_cookies first"
        )

    async with _gen_lock:
        try:
            _, ctx = await _get_gen_context()
            page = await _get_or_open_page(ctx)
            # Always navigate to a fresh chat so this search starts a new
            # conversation instead of continuing a prior generate/search call
            # in the same persistent context (avoids context bleed).
            await page.goto(_GROK_CHAT_URL, wait_until="domcontentloaded")
            try:
                await _ensure_grok_ready(page, url=_GROK_CHAT_URL)
            except RuntimeError as e:
                if "session_expired" in str(e):
                    return "Error: session expired — run grok_web_setup or grok_web_import_cookies"
                raise

            await _submit_prompt(page, query)

            try:
                result = await _wait_for_text_response(page)
            except asyncio.TimeoutError:
                await _reset_gen_context()
                return "Error: search timed out after 60s"

            if result.startswith("REFUSAL:"):
                return result[8:]
            return result
        except FileNotFoundError:
            return "Error: Playwright Chromium not installed — run: playwright install chromium"
        except Exception as exc:
            await _reset_gen_context()
            return f"Error: {exc}"


@mcp.tool()
async def grok_web_load_storage_state(
    storage_state_path: str = "/root/.grok/storage_state.json",
) -> str:
    """Import grok.com session cookies from a Playwright storage_state.json file.

    Use this when cookies were synced via the AI Cookie Sync browser extension,
    which writes Playwright-format state to /root/.grok/storage_state.json.
    """
    if not os.path.exists(storage_state_path):
        return f"Error: file not found: {storage_state_path}"
    try:
        data = json.loads(Path(storage_state_path).read_text())
    except Exception as exc:
        return f"Error reading file: {exc}"

    if not isinstance(data, dict) or "cookies" not in data:
        return f"Error: not a Playwright storage_state file (keys: {list(data.keys()) if isinstance(data, dict) else type(data).__name__})"

    cookies = data["cookies"]
    if not cookies:
        return "Error: storage_state file contains no cookies"

    pw = ctx = None
    try:
        pw, ctx = await _launch_context(headless=True)
        await ctx.add_cookies(cookies)
        await ctx.close()
        await pw.stop()
        ctx = pw = None
        return f"Imported {len(cookies)} cookies from {storage_state_path} into {PROFILE_DIR}. Ready to generate images."
    except Exception as exc:
        return f"Error importing cookies: {exc}"
    finally:
        for obj, method in [(ctx, "close"), (pw, "stop")]:
            if obj is not None:
                try:
                    await getattr(obj, method)()
                except Exception:
                    pass


if __name__ == "__main__":
    mcp.run(transport="http", host=os.getenv("HOST", "127.0.0.1"), port=PORT)

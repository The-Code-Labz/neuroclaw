"""Grok image agent — edits and composes images via xAI Grok, exposed as FastMCP.

Tools:
  grok_image_edit(prompt, image_path, quality)     — edit a single image
  grok_image_compose(prompt, image_paths, quality) — compose/blend multiple images

Returns: "path: /abs/path/image.png\\ndescription: <prompt>" or "Error: ..."

Note: the remember/recall-last-image bookmark tools live on the grok_web_agent
server (grok_remember_image / grok_recall_image), not here — this server is a
stateless REST client with no session to protect, so the bookmark convenience
lives alongside the browser-session server where it's actually useful.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import sys
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import httpx
from dotenv import load_dotenv
from fastmcp import FastMCP

from shared.image_delivery import image_tool_result

load_dotenv()

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO)

PORT = int(os.getenv("GROK_IMAGE_AGENT_PORT", "7112"))

_AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
OUTPUT_DIR = os.environ.get("GROK_IMAGE_OUTPUT_DIR") or os.path.join(_AGENT_DIR, "outputs")

mcp = FastMCP("grok-image-agent")


@dataclass
class XaiCredentials:
    bearer: str
    base_url: str


def resolve_xai_credentials() -> Optional[XaiCredentials]:
    auth_path = Path.home() / ".hermes" / "auth.json"
    try:
        store = json.loads(auth_path.read_text())
        pool = store.get("credential_pool", {}).get("xai-oauth", [])
        if pool:
            entry = next(
                (e for e in pool if e.get("last_status") == "ok" and e.get("access_token")),
                pool[0],
            )
            bearer = str(entry.get("access_token", "")).strip()
            base_url = (
                str(entry.get("base_url", "https://api.x.ai/v1")).strip().rstrip("/")
            )
            if bearer:
                return XaiCredentials(bearer=bearer, base_url=base_url)
    except FileNotFoundError:
        logger.warning("~/.hermes/auth.json not found, trying XAI_API_KEY")
    except PermissionError:
        logger.warning(
            "Cannot read ~/.hermes/auth.json (permission denied), trying XAI_API_KEY"
        )
    except (json.JSONDecodeError, ValueError):
        logger.warning("~/.hermes/auth.json is malformed, trying XAI_API_KEY")

    key = os.environ.get("XAI_API_KEY", "").strip()
    if key:
        logger.warning("Using XAI_API_KEY fallback (Hermes auth not available)")
        return XaiCredentials(bearer=key, base_url="https://api.x.ai/v1")

    return None


# xAI's three live image models (verified against GET /v1/models, 2026-09-29).
# Grok Imagine 1 ships two tiers; Grok Imagine 2 is a SEPARATE model family, not
# a quality tier of the first — "hd" and "v2" are not the same axis.
#
# The 2.0 id uses a DOT. "grok-imagine-image-2-0" is a hard 404 on xAI
# (verified) — that hyphenated spelling belongs to Venice's namespace
# (grok-imagine-image-2-0-edit), a different provider. Never copy an id across.
#
# xAI DOES validate model ids (404 on unknown), so a stale id fails loudly here
# rather than silently substituting a default. All three are confirmed live on
# /images/edits, not only /images/generations (probed 2026-09-29).
IMAGE_MODEL = "grok-imagine-image"                  # Imagine 1, standard
IMAGE_MODEL_HD = "grok-imagine-image-quality"       # Imagine 1, pro tier
IMAGE_MODEL_V2 = "grok-imagine-image-2.0"           # Imagine 2

QUALITY_MODELS: dict[str, str] = {
    "standard": IMAGE_MODEL,
    "hd": IMAGE_MODEL_HD,
    "v2": IMAGE_MODEL_V2,
}


# Formats xAI's /images/edits endpoint actually accepts. Probed live 2026-09-29:
# its own rejection message names "JPG, PNG, WebP, or ICO", and a valid 512x512
# GIF is refused 400 invalid_image. GIF must therefore NOT be sniffed as
# supported here — doing so only defers the failure to xAI and surfaces it as an
# opaque HTTP 400 instead of an actionable local message.
_MAGIC: list[tuple[bytes, str]] = [
    (b"\x89PNG", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
]

# Recognised-but-rejected formats, so the error can name the format instead of
# the uninformative "unsupported file type".
_MAGIC_UNSUPPORTED: list[tuple[bytes, str]] = [
    (b"GIF87a", "GIF"),
    (b"GIF89a", "GIF"),
    (b"BM", "BMP"),
]

# xAI rejects anything below this many TOTAL pixels: an 8x8 (64px) image returns
# 400 "Image has 64 total pixels (8x8), which is below the minimum of 512
# pixels." Checked locally so a thumbnail fails with that reason rather than an
# opaque 400.
MIN_TOTAL_PIXELS = 512

ACCEPTED_FORMATS = "PNG, JPEG or WebP"


def _get_mime(path: str) -> Optional[str]:
    """Return the image mime type if the file header matches a signature xAI's
    edit endpoint accepts (PNG/JPEG/WEBP); None otherwise."""
    try:
        with open(path, "rb") as f:
            header = f.read(12)
        for magic, mime in _MAGIC:
            if header.startswith(magic):
                return mime
        if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
            return "image/webp"
        return None
    except OSError:
        return None


def _named_unsupported(path: str) -> Optional[str]:
    """Name a recognisable-but-rejected format, for a better error message."""
    try:
        with open(path, "rb") as f:
            header = f.read(12)
    except OSError:
        return None
    for magic, name in _MAGIC_UNSUPPORTED:
        if header.startswith(magic):
            return name
    return None


def _check_min_pixels(image_path: str) -> None:
    """Raise ValueError if the image is below xAI's minimum total-pixel count.

    Best-effort: if the image cannot be opened for measurement, say nothing and
    let xAI be the authority, rather than blocking a valid edit on a local
    decode quirk.
    """
    try:
        from PIL import Image  # noqa: PLC0415 — optional, measured lazily

        with Image.open(image_path) as im:
            width, height = im.size
    except Exception:
        return
    if width * height < MIN_TOTAL_PIXELS:
        raise ValueError(
            f"image is too small: {width}x{height} = {width * height} pixels, "
            f"but xAI requires at least {MIN_TOTAL_PIXELS} total pixels"
        )


def _load_data_uri(image_path: str) -> str:
    """Validate and load an image as a base64 data URI.

    Raises ValueError with a user-friendly message for file/type errors.
    """
    if not os.path.exists(image_path):
        raise ValueError(f"image not found: {image_path}")
    mime = _get_mime(image_path)
    if mime is None:
        named = _named_unsupported(image_path)
        if named:
            raise ValueError(
                f"{named} is not accepted by xAI's image-edit endpoint — "
                f"convert to {ACCEPTED_FORMATS} first ({image_path})"
            )
        raise ValueError(
            f"unsupported file type (expected {ACCEPTED_FORMATS}): {image_path}"
        )
    _check_min_pixels(image_path)
    b64 = base64.b64encode(Path(image_path).read_bytes()).decode()
    return f"data:{mime};base64,{b64}"


def _bad_quality(quality: str) -> str:
    """Error string for an unrecognised quality tier.

    Told, not silently downgraded: the previous `if quality == "hd" else
    standard` fallback meant a typo — or a tier this build predates, like
    "v2" — rendered on Imagine 1 while the caller believed otherwise.
    """
    valid = ", ".join(repr(k) for k in QUALITY_MODELS)
    return f"Error: unknown quality {quality!r} — valid options are {valid}"


def _fetch_with_ua(url: str) -> bytes:
    # The xAI image CDN (imgen.x.ai) returns 403 to the default Python-urllib
    # User-Agent; a browser UA is required to fetch the generated image.
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read()


async def _edit_image_via_api(
    creds: XaiCredentials, prompt: str, image_data_uris: list[str], quality: str
) -> str:
    """Call xAI's /images/edits endpoint directly with real image input.

    Uses a raw JSON POST rather than the OpenAI SDK's images.edit() — that
    method forces multipart/form-data, which xAI's edit endpoint rejects
    with 415. Confirmed live: JSON body with "image" as {"url": data_uri}
    for a single image, or a plain list of data_uri strings for multiple,
    both return 200 with a real edited-image result.

    Returns the absolute path to the saved image.
    Raises on HTTP error or if the API returns no image data.
    """
    # Was `"...-quality" if quality == "hd" else "...image"`, which silently sent
    # EVERY non-"hd" tier — including "v2" — to Imagine 1 standard, while the
    # dashboard recorded the model the operator picked. One table, so the tier
    # and the model id cannot drift apart again.
    model = QUALITY_MODELS.get(quality, IMAGE_MODEL)
    image_field: object = (
        {"url": image_data_uris[0]} if len(image_data_uris) == 1 else image_data_uris
    )
    payload = {"model": model, "prompt": prompt, "image": image_field, "n": 1}
    headers = {
        "Authorization": f"Bearer {creds.bearer}",
        "Content-Type": "application/json",
    }
    async with httpx.AsyncClient(timeout=120) as http_client:
        resp = await http_client.post(
            f"{creds.base_url}/images/edits", json=payload, headers=headers
        )
        # raise_for_status() alone throws away the response BODY, which is where
        # xAI puts the only useful part: {"code":"invalid_image","error":"..."}.
        # A bare "400 Bad Request" is undiagnosable from the logs — it cost a
        # full live-probe session to work out that a GIF source was the cause.
        if resp.is_error:
            try:
                body = resp.json()
                detail = body.get("error") or body.get("message") or resp.text
                code = body.get("code")
            except Exception:
                detail, code = resp.text[:400], None
            label = f"{code}: " if code else ""
            raise RuntimeError(
                f"xAI /images/edits {resp.status_code} "
                f"(model={model}, quality={quality}): {label}{detail}"
            )
        data = resp.json()

    items = data.get("data") or []
    if not items:
        raise ValueError("No image data in API response")
    image_obj = items[0]
    path = os.path.join(OUTPUT_DIR, f"{uuid.uuid4().hex}.png")
    if image_obj.get("b64_json"):
        Path(path).write_bytes(base64.b64decode(image_obj["b64_json"]))
    elif image_obj.get("url"):
        Path(path).write_bytes(await asyncio.to_thread(_fetch_with_ua, image_obj["url"]))
    else:
        raise ValueError("No image data in API response")
    return os.path.abspath(path)


@mcp.tool(output_schema=None)
async def grok_image_edit(
    prompt: str, image_path: str, quality: str = "standard"
) -> str:
    """Edit an image using a natural-language prompt via Grok's direct image-edit API.

    Sends your actual source image to xAI's /images/edits endpoint (true
    image-to-image edit, not a describe-then-regenerate approximation).

    Uses the xAI DIRECT API (credentials from ~/.hermes/auth.json xai-oauth, or
    XAI_API_KEY) — NOT a browser session, and this server runs no browser at
    all. For the browser-session Grok, use grok_web_generate_image on the
    grok_web_agent server. Two separate backends; not interchangeable.

    Source image must be PNG, JPEG or WebP and at least 512 total pixels — xAI
    rejects GIF and anything smaller.

    quality: 'standard' (default, grok-imagine-image), 'hd'
        (grok-imagine-image-quality — pro tier of Grok Imagine 1), or 'v2'
        (grok-imagine-image-2.0 — Grok Imagine 2, a different model family).
    Returns: 'path: /abs/path/image.png\\ndescription: <prompt>' or 'Error: ...'
    """
    if quality not in QUALITY_MODELS:
        return _bad_quality(quality)
    try:
        creds = resolve_xai_credentials()
        if not creds:
            return (
                "Error: no xAI credentials — "
                "set XAI_API_KEY or run hermes auth add xai-oauth"
            )

        try:
            data_uri = _load_data_uri(image_path)
        except ValueError as e:
            return f"Error: {e}"

        try:
            saved_path = await _edit_image_via_api(creds, prompt, [data_uri], quality)
        except Exception as e:
            return f"Error: edit failed: {type(e).__name__}: {e}"

        return image_tool_result(saved_path, f"path: {saved_path}\ndescription: {prompt}")
    except Exception as e:
        return f"Error: {type(e).__name__}: {e}"


@mcp.tool(output_schema=None)
async def grok_image_compose(
    prompt: str, image_paths: list[str], quality: str = "standard"
) -> str:
    """Composite or blend multiple images guided by a natural-language prompt,
    via Grok's direct image-edit API (real image input, not a text description).

    Uses the xAI DIRECT API (credentials from ~/.hermes/auth.json xai-oauth, or
    XAI_API_KEY) — NOT a browser session, and this server runs no browser at
    all. For the browser-session Grok, use grok_web_generate_image on the
    grok_web_agent server. Two separate backends; not interchangeable.

    image_paths: ordered list of absolute paths, sent as real image data to
                 xAI's /images/edits endpoint. Each must be PNG, JPEG or WebP
                 and at least 512 total pixels — xAI rejects GIF and smaller.
    quality: 'standard' (default, grok-imagine-image), 'hd'
        (grok-imagine-image-quality — pro tier of Grok Imagine 1), or 'v2'
        (grok-imagine-image-2.0 — Grok Imagine 2, a different model family).
    Returns: 'path: /abs/path/image.png\\ndescription: <prompt>' or 'Error: ...'
    """
    if quality not in QUALITY_MODELS:
        return _bad_quality(quality)
    try:
        creds = resolve_xai_credentials()
        if not creds:
            return (
                "Error: no xAI credentials — "
                "set XAI_API_KEY or run hermes auth add xai-oauth"
            )

        data_uris: list[str] = []
        for i, path in enumerate(image_paths):
            try:
                data_uris.append(_load_data_uri(path))
            except ValueError as e:
                return f"Error: image {i + 1}: {e}"

        try:
            saved_path = await _edit_image_via_api(creds, prompt, data_uris, quality)
        except Exception as e:
            return f"Error: compose failed: {type(e).__name__}: {e}"

        return image_tool_result(saved_path, f"path: {saved_path}\ndescription: {prompt}")
    except Exception as e:
        return f"Error: {type(e).__name__}: {e}"

# ── Startup ────────────────────────────────────────────────────────────────────

try:
    os.makedirs(OUTPUT_DIR, exist_ok=True)
except Exception as _exc:
    logger.error("Cannot create outputs dir %s: %s", OUTPUT_DIR, _exc)
    sys.exit(1)


if __name__ == "__main__":
    mcp.run(transport="http", host="127.0.0.1", port=PORT)


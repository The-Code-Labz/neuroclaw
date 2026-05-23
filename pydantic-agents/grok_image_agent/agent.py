"""Grok image agent — edits and composes images via xAI Grok, exposed as FastMCP.

Tools:
  grok_image_edit(prompt, image_path, quality)     — edit a single image
  grok_image_compose(prompt, image_paths, quality) — compose/blend multiple images
  grok_remember_image(image_path, label)           — store image under a named label
  grok_recall_image(label)                         — retrieve stored image path

Returns: "path: /abs/path/image.png\\ndescription: <prompt>" or "Error: ..."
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

from dotenv import load_dotenv
from fastmcp import FastMCP
from openai import AsyncOpenAI

load_dotenv()

logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO)

PORT = int(os.getenv("GROK_IMAGE_AGENT_PORT", "7112"))

_AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
OUTPUT_DIR = os.environ.get("GROK_IMAGE_OUTPUT_DIR") or os.path.join(_AGENT_DIR, "outputs")

# Session memory — module-level, shared across all callers (single-user setup)
_memory: dict[str, str] = {}
_last_image: Optional[str] = None
_memory_lock = asyncio.Lock()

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


@mcp.tool()
async def grok_remember_image(image_path: str, label: str) -> str:
    """Store an image path under a named label for later retrieval."""
    try:
        async with _memory_lock:
            _memory[label] = image_path
        return f"Remembered '{label}': {image_path}"
    except Exception as e:
        return f"Error: {type(e).__name__}: {e}"


@mcp.tool()
async def grok_recall_image(label: str = "") -> str:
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

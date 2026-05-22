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

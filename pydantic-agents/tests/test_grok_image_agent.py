"""Tests for grok_image_agent.agent — credential resolver, mime detection,
memory tools, vision pipeline, generation pipeline, and edit/compose tools."""

from __future__ import annotations

import asyncio
import base64
import json
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
import grok_image_agent.agent as agent_mod


@pytest.fixture(autouse=True)
def reset_memory():
    """Reset module-level memory state between every test."""
    agent_mod._memory.clear()
    agent_mod._last_image = None
    yield
    agent_mod._memory.clear()
    agent_mod._last_image = None

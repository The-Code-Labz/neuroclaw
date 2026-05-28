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


# ── _wait_for_text_response ────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_wait_for_text_response_stable_text():
    """Two identical polls should resolve with the answer."""
    page = MagicMock()
    page.wait_for_selector = AsyncMock(side_effect=Exception("skip"))

    async def mock_qsa(sel):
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

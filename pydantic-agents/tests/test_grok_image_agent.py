"""Tests for grok_image_agent.agent — credential resolver, mime detection,
vision pipeline, generation pipeline, and edit/compose tools.

Note: remember/recall-last-image bookmark tools live on grok_web_agent now
(see test_grok_web_agent.py), not here — this server is a stateless REST
client with no session to protect."""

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


# ── Credential resolver ────────────────────────────────────────────────────────


def test_resolve_from_hermes_auth(tmp_path, monkeypatch):
    auth = {
        "credential_pool": {
            "xai-oauth": [
                {"last_status": "ok", "access_token": "tok123", "base_url": "https://api.x.ai/v1"}
            ]
        }
    }
    hermes_dir = tmp_path / ".hermes"
    hermes_dir.mkdir()
    (hermes_dir / "auth.json").write_text(json.dumps(auth))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    result = agent_mod.resolve_xai_credentials()
    assert result is not None
    assert result.bearer == "tok123"
    assert result.base_url == "https://api.x.ai/v1"


def test_resolve_falls_back_to_env(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)  # no auth.json
    monkeypatch.setenv("XAI_API_KEY", "env-key-abc")
    result = agent_mod.resolve_xai_credentials()
    assert result is not None
    assert result.bearer == "env-key-abc"
    assert result.base_url == "https://api.x.ai/v1"


def test_resolve_returns_none_if_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.delenv("XAI_API_KEY", raising=False)
    result = agent_mod.resolve_xai_credentials()
    assert result is None


def test_resolve_malformed_auth_falls_back(tmp_path, monkeypatch):
    hermes_dir = tmp_path / ".hermes"
    hermes_dir.mkdir()
    (hermes_dir / "auth.json").write_text("not valid json{{{")
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("XAI_API_KEY", "fallback-key")
    result = agent_mod.resolve_xai_credentials()
    assert result is not None
    assert result.bearer == "fallback-key"


# ── MIME detection ─────────────────────────────────────────────────────────────


def test_get_mime_png(tmp_path):
    f = tmp_path / "img.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100)
    assert agent_mod._get_mime(str(f)) == "image/png"


def test_get_mime_jpeg(tmp_path):
    f = tmp_path / "img.jpg"
    f.write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 100)
    assert agent_mod._get_mime(str(f)) == "image/jpeg"


def test_get_mime_pdf_returns_none(tmp_path):
    f = tmp_path / "doc.pdf"
    f.write_bytes(b"%PDF-1.4" + b"\x00" * 100)
    assert agent_mod._get_mime(str(f)) is None


def test_get_mime_missing_file_returns_none():
    assert agent_mod._get_mime("/nonexistent/definitely_not_here.png") is None


def test_get_mime_empty_file_returns_none(tmp_path):
    f = tmp_path / "empty.png"
    f.write_bytes(b"")
    assert agent_mod._get_mime(str(f)) is None

# ── Format gate ────────────────────────────────────────────────────────────────
#
# xAI's /images/edits endpoint accepts JPG/PNG/WebP/ICO and REFUSES GIF — probed
# live 2026-09-29, a valid 512x512 GIF came back 400 invalid_image with the
# message "Downloaded response does not contain a valid JPG, PNG, WebP, or ICO
# image." A prior build sniffed GIF as supported, which turned a local, fixable
# condition into an opaque HTTP 400 in the dashboard logs.


def test_get_mime_webp(tmp_path):
    f = tmp_path / "img.webp"
    f.write_bytes(b"RIFF" + b"\x00" * 4 + b"WEBP" + b"\x00" * 100)
    assert agent_mod._get_mime(str(f)) == "image/webp"


def test_get_mime_gif_is_not_supported(tmp_path):
    """GIF must NOT sniff as supported — xAI rejects it."""
    for magic in (b"GIF87a", b"GIF89a"):
        f = tmp_path / f"img_{magic.decode()}.gif"
        f.write_bytes(magic + b"\x00" * 100)
        assert agent_mod._get_mime(str(f)) is None


def test_gif_error_names_the_format_and_the_fix(tmp_path):
    f = tmp_path / "anim.gif"
    f.write_bytes(b"GIF89a" + b"\x00" * 100)
    with pytest.raises(ValueError) as exc:
        agent_mod._load_data_uri(str(f))
    msg = str(exc.value)
    assert "GIF" in msg, "error must name the offending format"
    assert "PNG" in msg and "JPEG" in msg, "error must name what IS accepted"


def test_unknown_type_error_names_accepted_formats(tmp_path):
    f = tmp_path / "doc.pdf"
    f.write_bytes(b"%PDF-1.4" + b"\x00" * 100)
    with pytest.raises(ValueError, match="unsupported file type"):
        agent_mod._load_data_uri(str(f))


# ── Minimum pixel gate ─────────────────────────────────────────────────────────
#
# xAI: "Image has 64 total pixels (8x8), which is below the minimum of 512
# pixels." Checked locally so a thumbnail fails with that reason, not a 400.


def _png(tmp_path, name, size):
    from PIL import Image

    p = tmp_path / name
    Image.new("RGB", size, (10, 20, 30)).save(p)
    return str(p)


def test_tiny_image_rejected_locally(tmp_path):
    path = _png(tmp_path, "tiny.png", (8, 8))
    with pytest.raises(ValueError, match="too small"):
        agent_mod._load_data_uri(path)


def test_image_at_or_above_minimum_is_accepted(tmp_path):
    path = _png(tmp_path, "ok.png", (32, 32))  # 1024 px > 512
    uri = agent_mod._load_data_uri(path)
    assert uri.startswith("data:image/png;base64,")


def test_min_pixel_check_is_best_effort_on_undecodable(tmp_path):
    """A valid-magic but undecodable file must not be blocked locally —
    xAI stays the authority rather than a local decode quirk killing an edit."""
    f = tmp_path / "weird.png"
    f.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 200)
    uri = agent_mod._load_data_uri(str(f))  # must not raise
    assert uri.startswith("data:image/png;base64,")


# ── Quality → model mapping ────────────────────────────────────────────────────
#
# REGRESSION: the shipped build read `"...-quality" if quality == "hd" else
# "...image"`, so EVERY non-hd tier — including "v2" — rendered on Imagine 1
# standard while the dashboard logged the model the operator had picked.


def test_quality_models_covers_all_three_tiers():
    assert agent_mod.QUALITY_MODELS == {
        "standard": "grok-imagine-image",
        "hd": "grok-imagine-image-quality",
        "v2": "grok-imagine-image-2.0",
    }


def test_v2_model_id_uses_a_dot_not_a_hyphen():
    """'grok-imagine-image-2-0' is a hard 404 on xAI — that hyphenated spelling
    is Venice's namespace, a different provider. Never copy an id across."""
    assert agent_mod.IMAGE_MODEL_V2 == "grok-imagine-image-2.0"
    assert "2-0" not in agent_mod.IMAGE_MODEL_V2


def _mock_http(status=200, payload=None, captured=None):
    """Patch httpx.AsyncClient so the POST body can be asserted."""
    resp = MagicMock()
    resp.is_error = status >= 400
    resp.status_code = status
    resp.json = MagicMock(return_value=payload if payload is not None else {})
    resp.text = json.dumps(payload) if payload is not None else ""

    async def post(url, json=None, headers=None):
        if captured is not None:
            captured["url"] = url
            captured["json"] = json
        return resp

    client = MagicMock()
    client.post = post
    client.__aenter__ = AsyncMock(return_value=client)
    client.__aexit__ = AsyncMock(return_value=False)
    return client


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "quality,expected",
    [
        ("standard", "grok-imagine-image"),
        ("hd", "grok-imagine-image-quality"),
        ("v2", "grok-imagine-image-2.0"),
    ],
)
async def test_each_quality_sends_its_own_model(tmp_path, quality, expected):
    captured: dict = {}
    creds = agent_mod.XaiCredentials(bearer="t", base_url="https://api.x.ai/v1")
    payload = {"data": [{"b64_json": base64.b64encode(b"img").decode()}]}
    with patch.object(agent_mod, "OUTPUT_DIR", str(tmp_path)), patch.object(
        agent_mod.httpx, "AsyncClient", lambda **kw: _mock_http(200, payload, captured)
    ):
        await agent_mod._edit_image_via_api(creds, "p", ["data:image/png;base64,AA"], quality)
    assert captured["json"]["model"] == expected
    assert captured["url"].endswith("/images/edits")


# ── HTTP error surfacing ───────────────────────────────────────────────────────
#
# raise_for_status() discards the response BODY, where xAI puts the only useful
# part: {"code":"invalid_image","error":"..."}. A bare "400 Bad Request" in the
# logs is undiagnosable — it cost a full live-probe session to find the cause.


@pytest.mark.asyncio
async def test_http_error_includes_api_reason_and_model(tmp_path):
    creds = agent_mod.XaiCredentials(bearer="t", base_url="https://api.x.ai/v1")
    body = {"code": "invalid_image", "error": "Invalid PNG image."}
    with patch.object(agent_mod, "OUTPUT_DIR", str(tmp_path)), patch.object(
        agent_mod.httpx, "AsyncClient", lambda **kw: _mock_http(400, body)
    ):
        with pytest.raises(RuntimeError) as exc:
            await agent_mod._edit_image_via_api(
                creds, "p", ["data:image/png;base64,AA"], "v2"
            )
    msg = str(exc.value)
    assert "Invalid PNG image." in msg, "the API's own reason must reach the caller"
    assert "invalid_image" in msg, "the API error code must reach the caller"
    assert "grok-imagine-image-2.0" in msg, "the model actually sent must be named"
    assert "400" in msg


# ── Quality validation ─────────────────────────────────────────────────────────


def _fn(tool):
    """FastMCP returns a FunctionTool (with .fn) in some versions and the plain
    function in others — unwrap either so these tests pin behaviour, not the
    decorator's packaging."""
    return getattr(tool, "fn", tool)



@pytest.mark.asyncio
async def test_edit_rejects_unknown_quality_instead_of_downgrading():
    out = await _fn(agent_mod.grok_image_edit)(
        prompt="p", image_path="/nonexistent.png", quality="ultra"
    )
    assert "unknown quality" in str(out)
    assert "'v2'" in str(out), "the error must list the valid tiers"


@pytest.mark.asyncio
async def test_compose_rejects_unknown_quality_instead_of_downgrading():
    out = await _fn(agent_mod.grok_image_compose)(
        prompt="p", image_paths=["/nonexistent.png"], quality="HD"  # wrong case
    )
    assert "unknown quality" in str(out)


# ── Source-of-truth guard ──────────────────────────────────────────────────────


def test_edit_path_posts_real_image_not_a_description():
    """This server must send the SOURCE IMAGE to /images/edits. A prior revert
    replaced this with vision-describe-then-regenerate, which silently turned
    every edit into a fresh generation that merely resembled the input."""
    src = Path(agent_mod.__file__).read_text()
    assert "/images/edits" in src
    assert "_describe_image_from_path" not in src, (
        "vision-describe pipeline is a regression — edits must send real image data"
    )


def test_no_raise_for_status_swallowing_the_body():
    src = Path(agent_mod.__file__).read_text()
    code = "\n".join(
        ln for ln in src.splitlines() if not ln.lstrip().startswith("#")
    )
    assert "raise_for_status" not in code, (
        "raise_for_status() discards the API's error body — surface it instead"
    )

"""image_delivery.py — deliver generated images to local uploads dir and/or Supabase.

Exports:
    deliver_image(source_path: str) -> DeliveryResult
"""
from __future__ import annotations

import logging
import mimetypes
import os
import shutil
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

_RETAIN_RECENT = int(os.environ.get("IMAGE_OUTPUT_RETAIN", "50"))


def _prune_output_dir(directory: Path, keep: int) -> None:
    """Keep only the ``keep`` most-recently-modified files in ``directory``,
    deleting older ones. Bounds container-volume growth while preserving recent
    images for local-path recall/edit chaining (grok_recall_image,
    gemini_edit_image, chatgpt_image_edit). Best-effort; never raises."""
    try:
        files = [p for p in directory.iterdir() if p.is_file()]
        files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        for p in files[keep:]:
            try:
                p.unlink()
            except OSError:
                pass
    except OSError:
        pass


@dataclass
class DeliveryResult:
    local_path: str
    local_url: Optional[str]
    public_url: Optional[str]


def deliver_image(source_path: str) -> DeliveryResult:
    """Copy image to uploads dir and/or upload to Supabase. Never raises.

    Returns DeliveryResult with local_path always set. local_url and public_url
    are None when the relevant config is absent or any step fails.
    """
    result = DeliveryResult(local_path=source_path, local_url=None, public_url=None)

    uploads_dir = os.environ.get("NEUROCLAW_UPLOADS_DIR", "").strip()
    dashboard_url = os.environ.get("NEUROCLAW_DASHBOARD_URL", "").strip()
    supabase_url = os.environ.get("SUPABASE_URL", "").strip()
    supabase_key = os.environ.get("SUPABASE_SERVICE_KEY", "").strip()
    bucket = os.environ.get("SUPABASE_IMAGES_BUCKET", "neuroclaw-images").strip()

    if not uploads_dir and not supabase_url:
        logger.info("Image delivery not configured — returning file path only")
        return result

    # ── Local copy ────────────────────────────────────────────────────────────
    if uploads_dir:
        result = _copy_local(result, uploads_dir, dashboard_url)

    # ── Supabase upload ───────────────────────────────────────────────────────
    if supabase_url and supabase_key:
        result = _upload_supabase(result, supabase_url, supabase_key, bucket)

    return result


def _copy_local(result: DeliveryResult, uploads_dir: str, dashboard_url: str) -> DeliveryResult:
    try:
        dest_dir = Path(uploads_dir) / "images"
        dest_dir.mkdir(parents=True, exist_ok=True)

        src = Path(result.local_path)
        dest_filename = src.name
        dest_path = dest_dir / dest_filename

        # Collision-safe: insert 4-char UUID suffix if destination already exists
        if dest_path.exists():
            suffix = uuid.uuid4().hex[:4]
            dest_filename = f"{src.stem}_{suffix}{src.suffix}"
            dest_path = dest_dir / dest_filename

        shutil.copy2(str(src), str(dest_path))
        result.local_path = str(dest_path)

        if not dashboard_url:
            logger.warning(
                "NEUROCLAW_UPLOADS_DIR is set but NEUROCLAW_DASHBOARD_URL is missing "
                "— local_url will be None"
            )
        else:
            result.local_url = f"{dashboard_url.rstrip('/')}/uploads/images/{dest_filename}"
    except Exception as exc:
        logger.warning("Local image copy failed: %s", exc)
    return result


def _upload_supabase(
    result: DeliveryResult,
    supabase_url: str,
    supabase_key: str,
    bucket: str,
) -> DeliveryResult:
    try:
        from supabase import create_client  # lazy import — only runs when configured
    except ImportError:
        logger.warning("supabase package not installed — skipping Supabase upload")
        return result

    try:
        mime_type = mimetypes.guess_type(result.local_path)[0] or "application/octet-stream"
        filename = Path(result.local_path).name
        file_bytes = Path(result.local_path).read_bytes()

        client = create_client(supabase_url, supabase_key)
        client.storage.from_(bucket).upload(
            filename,
            file_bytes,
            {"content-type": mime_type, "upsert": "true"},
        )
        result.public_url = client.storage.from_(bucket).get_public_url(filename)
    except Exception as exc:
        logger.warning("Supabase upload failed: %s", exc)
    return result


def image_tool_result(source_path: str, text: str):
    """Return a FastMCP mixed result ``[text, Image]`` for a generated image and
    cap the output directory so container volumes do not grow unbounded.

    The image bytes cross the MCP boundary as a native ``ImageContent`` block
    (via FastMCP's ``Image`` helper), which the NeuroClaw host wrappers prefer
    over the legacy ``path:`` text. Rather than deleting the source file per
    call (which broke local-path recall/edit chaining — ``grok_recall_image``,
    ``gemini_edit_image``, ``chatgpt_image_edit`` all re-read a previously
    generated path), it prunes the source file's directory to the newest
    ``_RETAIN_RECENT`` files so recent images stay recallable. Falls back to the
    plain ``text`` string when the file cannot be read or FastMCP's ``Image`` is
    unavailable, so callers never regress versus the old text-only contract.
    """
    try:
        from fastmcp.utilities.types import Image  # type: ignore
        data = Path(source_path).read_bytes()
        ext = Path(source_path).suffix.lstrip(".").lower() or "png"
        if ext == "jpg":
            ext = "jpeg"
        img = Image(data=data, format=ext)
        _prune_output_dir(Path(source_path).parent, _RETAIN_RECENT)
        return [text, img]
    except Exception as exc:  # noqa: BLE001 — degrade to text on ANY failure
        logger.warning("image_tool_result: falling back to text-only: %s", exc)
        return text


def images_tool_result(source_paths: list[str], text: str):
    """Batch variant of ``image_tool_result`` — returns ``[text, Image, Image, ...]``
    for callers that legitimately produce multiple images from one call (e.g. a
    provider that batch-generates server-side, such as Grok Imagine's web UI).

    Each path is loaded independently; a single unreadable/corrupt file is
    skipped rather than aborting the whole batch. Falls back to plain ``text``
    only if EVERY path fails to load.
    """
    try:
        from fastmcp.utilities.types import Image  # type: ignore
    except Exception as exc:  # noqa: BLE001
        logger.warning("images_tool_result: FastMCP Image unavailable, falling back to text-only: %s", exc)
        return text

    blocks: list = [text]
    dirs_pruned: set[str] = set()
    for source_path in source_paths:
        try:
            data = Path(source_path).read_bytes()
            ext = Path(source_path).suffix.lstrip(".").lower() or "png"
            if ext == "jpg":
                ext = "jpeg"
            blocks.append(Image(data=data, format=ext))
            parent = str(Path(source_path).parent)
            if parent not in dirs_pruned:
                _prune_output_dir(Path(source_path).parent, _RETAIN_RECENT)
                dirs_pruned.add(parent)
        except Exception as exc:  # noqa: BLE001 — skip this one image, keep the rest
            logger.warning("images_tool_result: skipping unreadable image %s: %s", source_path, exc)

    if len(blocks) == 1:  # every path failed to load
        return text
    return blocks

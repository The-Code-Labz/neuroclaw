"""fal.ai image-generation provider (async media queue) for OpenMontage.

NeuroClaw-authored provider shim. Drops into the vendored OpenMontage tree at
tools/graphics/fal_image.py, where ToolRegistry.register_module discovers it as
a `capability="image_generation"` provider alongside voidai/kie/flux.

fal serves FLUX / Nano-Banana / Seedream fast and cheap behind an async queue.
This shim runs that queue lifecycle synchronously (submit -> poll -> download)
to satisfy the BaseTool ExecutionMode.SYNC contract the asset stage expects.

Auth: the key is injected per-command on the render node by NeuroClaw's
execRemoteWithSecrets (P2) as SHARED_FAL_API_KEY. BaseTool also auto-loads a
repo-root .env, so FAL_API_KEY works for local/dev.

API shape mirrors NeuroClaw's live-verified src/infra/media-adapters/fal.ts:
  SUBMIT: POST queue.fal.run/{model}  <raw input>  -> {request_id, status_url, response_url}
  POLL:   GET  {status_url}   -> {status: IN_QUEUE|IN_PROGRESS|COMPLETED, queue_position, error?}
  RESULT: GET  {response_url} (only once COMPLETED) -> {images:[{url}]}
  auth header is `Key <k>` (not Bearer); submit body is the RAW input object.
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any

from tools.base_tool import (
    BaseTool,
    Determinism,
    ExecutionMode,
    ResourceProfile,
    RetryPolicy,
    ToolResult,
    ToolRuntime,
    ToolStability,
    ToolStatus,
    ToolTier,
)

DEFAULT_MODEL = "fal-ai/flux/schnell"
DEFAULT_BASE_URL = "https://queue.fal.run"
_POLL_INTERVAL_S = 2.0
_POLL_TIMEOUT_S = 120.0
_TRANSIENT_BACKOFF_S = [2.0, 5.0, 10.0]

# OpenMontage passes width/height/aspect; fal wants a named image_size bucket.
_ASPECT_TO_SIZE = {
    "1:1": "square_hd",
    "16:9": "landscape_16_9",
    "9:16": "portrait_16_9",
    "4:3": "landscape_4_3",
    "3:4": "portrait_4_3",
}


def _aspect_from_dims(width: int, height: int) -> str | None:
    w, h = int(width or 0), int(height or 0)
    if w <= 0 or h <= 0:
        return None
    target = w / h
    best, best_err = None, 1e9
    for label, (rw, rh) in {"1:1": (1, 1), "16:9": (16, 9), "9:16": (9, 16),
                            "4:3": (4, 3), "3:4": (3, 4)}.items():
        err = abs((rw / rh) - target)
        if err < best_err:
            best, best_err = label, err
    return best


class FalImage(BaseTool):
    name = "fal_image"
    version = "1.0.0"
    tier = ToolTier.GENERATE
    capability = "image_generation"
    provider = "fal"
    stability = ToolStability.BETA
    execution_mode = ExecutionMode.SYNC
    determinism = Determinism.STOCHASTIC
    runtime = ToolRuntime.API

    dependencies = ["python:requests"]  # key checked dynamically via env
    install_instructions = (
        "Set FAL_API_KEY (or SHARED_FAL_API_KEY).\n"
        "NeuroClaw injects it automatically over SSH via execRemoteWithSecrets."
    )
    agent_skills = ["image-generation", "flux", "nano-banana"]

    capabilities = ["generate_image", "text_to_image", "generate_illustration"]
    supports = {
        "negative_prompt": False,
        "seed": False,
        "custom_size": False,
        "aspect_ratio": True,
        "offline": False,
    }
    best_for = [
        "fast, cheap FLUX/Nano-Banana stills for image-based video",
        "high-throughput storyboard frame generation",
        "reliable paid-tier fallback when the free VoidAI lane is flaky",
    ]
    not_good_for = ["deterministic/seeded reproduction", "offline generation"]

    input_schema = {
        "type": "object",
        "required": ["prompt"],
        "properties": {
            "prompt": {"type": "string"},
            "width": {"type": "integer", "default": 1024},
            "height": {"type": "integer", "default": 1024},
            "aspect_ratio": {"type": "string", "default": "1:1"},
            "image_size": {"type": "string"},
            "model": {"type": "string", "default": DEFAULT_MODEL},
            "output_path": {"type": "string"},
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=512, vram_mb=0, disk_mb=100, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=3, retryable_errors=["rate_limit", "timeout", "503"])
    idempotency_key_fields = ["prompt", "aspect_ratio", "image_size", "model"]
    side_effects = ["writes image file to output_path", "calls fal.ai queue API"]
    user_visible_verification = ["Inspect generated image for relevance and quality"]
    quality_score = 0.79

    # ---- helpers ----

    @staticmethod
    def _api_key() -> str | None:
        return os.environ.get("FAL_API_KEY") or os.environ.get("SHARED_FAL_API_KEY")

    @staticmethod
    def _base_url() -> str:
        return (os.environ.get("FAL_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")

    def get_status(self) -> ToolStatus:
        return ToolStatus.AVAILABLE if self._api_key() else ToolStatus.UNAVAILABLE

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return 0.01

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        api_key = self._api_key()
        if not api_key:
            return ToolResult(success=False, error="No fal API key found. " + self.install_instructions)

        import requests

        start = time.time()
        model = (inputs.get("model") or DEFAULT_MODEL).strip().lstrip("/") or DEFAULT_MODEL
        prompt = inputs["prompt"]
        aspect = (inputs.get("aspect_ratio") or "").strip() or _aspect_from_dims(
            inputs.get("width", 1024), inputs.get("height", 1024)
        ) or "1:1"
        image_size = (inputs.get("image_size") or "").strip() or _ASPECT_TO_SIZE.get(aspect, "square_hd")

        base = self._base_url()
        auth = {"Authorization": f"Key {api_key}"}
        job_input = {"prompt": prompt, "num_images": 1, "image_size": image_size}

        # ── submit (with transient retry) ──
        status_url = response_url = None
        last_err = "unknown error"
        for attempt in range(len(_TRANSIENT_BACKOFF_S) + 1):
            try:
                resp = requests.post(
                    f"{base}/{model}",
                    headers={**auth, "Content-Type": "application/json"},
                    json=job_input,
                    timeout=60,
                )
                if resp.status_code == 200:
                    body = resp.json()
                    status_url = body.get("status_url")
                    response_url = body.get("response_url")
                    if status_url and response_url:
                        break
                    last_err = f"submit returned no status/response url: {str(body)[:200]}"
                else:
                    last_err = f"submit HTTP {resp.status_code}: {resp.text[:200]}"
                transient = resp.status_code in (408, 429) or resp.status_code >= 500
            except Exception as exc:
                last_err = str(exc)
                transient = True
            if transient and attempt < len(_TRANSIENT_BACKOFF_S):
                time.sleep(_TRANSIENT_BACKOFF_S[attempt])
                continue
            break

        if not status_url or not response_url:
            return ToolResult(success=False, error=f"fal submit failed: {last_err}",
                              duration_seconds=round(time.time() - start, 2))

        # ── poll status until COMPLETED/fail/timeout ──
        deadline = time.time() + _POLL_TIMEOUT_S
        while time.time() < deadline:
            try:
                r = requests.get(status_url, headers=auth, timeout=30)
                if r.status_code == 200:
                    st = r.json()
                    status = str(st.get("status") or "").upper()
                    if status == "COMPLETED":
                        if st.get("error") or st.get("error_type"):
                            return ToolResult(success=False,
                                              error=f"fal job failed: {st.get('error') or st.get('error_type')}",
                                              duration_seconds=round(time.time() - start, 2))
                        break
                    # IN_QUEUE | IN_PROGRESS -> keep polling
            except Exception:
                pass
            time.sleep(_POLL_INTERVAL_S)
        else:
            return ToolResult(success=False, error=f"fal job timed out after {int(_POLL_TIMEOUT_S)}s (model {model}).",
                              duration_seconds=round(time.time() - start, 2))

        # ── fetch result (second GET) + download first image ──
        try:
            rr = requests.get(response_url, headers=auth, timeout=30)
            if rr.status_code != 200:
                return ToolResult(success=False, error=f"fal result fetch failed (HTTP {rr.status_code}).",
                                  duration_seconds=round(time.time() - start, 2))
            result = rr.json()
            images = result.get("images") or []
            url = (images[0].get("url") if images and isinstance(images[0], dict) else None)
            if not url:
                return ToolResult(success=False, error="fal job succeeded but returned no image URL.",
                                  duration_seconds=round(time.time() - start, 2))
            img = requests.get(url, timeout=120)
            if img.status_code != 200 or not img.content:
                return ToolResult(success=False, error=f"fal image download failed (HTTP {img.status_code}).",
                                  duration_seconds=round(time.time() - start, 2))
        except Exception as exc:
            return ToolResult(success=False, error=f"fal result error: {exc}",
                              duration_seconds=round(time.time() - start, 2))

        ext = "jpg" if url.split("?")[0].lower().endswith((".jpg", ".jpeg")) else "png"
        out = Path(inputs.get("output_path") or f"fal_image.{ext}")
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(img.content)
        return ToolResult(
            success=True,
            data={"provider": "fal", "model": model, "prompt": prompt,
                  "output": str(out), "aspect_ratio": aspect, "image_size": image_size, "format": ext},
            artifacts=[str(out)],
            cost_usd=self.estimate_cost(inputs),
            duration_seconds=round(time.time() - start, 2),
            model=model,
        )

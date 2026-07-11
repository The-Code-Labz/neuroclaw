"""VoidAI image-generation provider (Nano-Banana / Gemini flash-image) for OpenMontage.

NeuroClaw-authored provider shim. Drops into the vendored OpenMontage tree at
tools/graphics/voidai_image.py, where ToolRegistry.register_module discovers it
as a `capability="image_generation"` provider alongside flux/openai/recraft.

Auth: reads the VoidAI key from the environment. On the render node the key is
injected per-command by NeuroClaw's execRemoteWithSecrets (P2) under the broker
secret name SHARED_VOIDAI_BG_KEY (free-tier fallback SHARED_VOID_API_FREE_KEY).
OpenMontage's BaseTool also auto-loads a repo-root .env at import, so a plain
VOIDAI_API_KEY works for local/dev too.

API shape mirrors NeuroClaw's proven src/image/voidai-image.ts: a chat-completions
"image extension" call with responseModalities:['IMAGE'] and image_config; the
image comes back as a base64 data URL in choices[0].message.images[0].image_url.url.
"""

from __future__ import annotations

import base64
import os
import re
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

DEFAULT_MODEL = "gemini-3.1-flash-image"
DEFAULT_BASE_URL = "https://api.voidai.app/v1"
# aspect-ratio helper: OpenMontage passes width/height; VoidAI wants an aspect
# string + a coarse size bucket ("1K"/"2K"/"4K").
_RESOLUTION_BUCKETS = {"1K": (0, 1280), "2K": (1281, 2048), "4K": (2049, 10000)}
# transient upstream blips clear on a short retry (mirrors voidai-image.ts).
_TRANSIENT_BACKOFF_S = [1.5, 4.0, 8.0]


class VoidAIImage(BaseTool):
    name = "voidai_image"
    version = "1.0.0"
    tier = ToolTier.GENERATE
    capability = "image_generation"
    provider = "voidai"
    stability = ToolStability.BETA
    execution_mode = ExecutionMode.SYNC
    determinism = Determinism.STOCHASTIC
    runtime = ToolRuntime.API

    dependencies = ["python:requests"]  # key checked dynamically via env
    install_instructions = (
        "Set VOIDAI_API_KEY (or SHARED_VOIDAI_BG_KEY / SHARED_VOID_API_FREE_KEY).\n"
        "NeuroClaw injects it automatically over SSH via execRemoteWithSecrets."
    )
    agent_skills = ["image-generation", "nano-banana"]

    capabilities = ["generate_image", "text_to_image", "generate_illustration"]
    supports = {
        "negative_prompt": False,
        "seed": False,
        "custom_size": True,
        "aspect_ratio": True,
        "offline": False,
    }
    best_for = [
        "fast general-purpose stills for image-based video",
        "cheap/free-tier illustration (Gemini Nano-Banana)",
        "storyboard frames the Remotion compose stage animates",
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
            "model": {"type": "string", "default": DEFAULT_MODEL},
            "output_path": {"type": "string"},
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=512, vram_mb=0, disk_mb=100, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=3, retryable_errors=["rate_limit", "timeout", "503"])
    idempotency_key_fields = ["prompt", "width", "height", "aspect_ratio", "model"]
    side_effects = ["writes image file to output_path", "calls VoidAI API"]
    user_visible_verification = ["Inspect generated image for relevance and quality"]
    # Free-tier / cheap: report a nominal 0 so the scorer favours it for the
    # zero-paid-key path. Adjust if a paid VoidAI tier is used.
    quality_score = 0.72

    # ---- helpers ----

    @staticmethod
    def _api_key() -> str | None:
        for name in ("VOIDAI_API_KEY", "SHARED_VOIDAI_BG_KEY", "SHARED_VOID_API_FREE_KEY"):
            v = os.environ.get(name)
            if v:
                return v
        return None

    @staticmethod
    def _base_url() -> str:
        return (os.environ.get("VOIDAI_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")

    @staticmethod
    def _size_bucket(width: int, height: int) -> str:
        longest = max(int(width or 0), int(height or 0))
        for bucket, (lo, hi) in _RESOLUTION_BUCKETS.items():
            if lo <= longest <= hi:
                return bucket
        return "1K"

    def get_status(self) -> ToolStatus:
        return ToolStatus.AVAILABLE if self._api_key() else ToolStatus.UNAVAILABLE

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return 0.0  # free/cheap tier

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        api_key = self._api_key()
        if not api_key:
            return ToolResult(success=False, error="No VoidAI API key found. " + self.install_instructions)

        import requests

        start = time.time()
        model = (inputs.get("model") or DEFAULT_MODEL).strip() or DEFAULT_MODEL
        prompt = inputs["prompt"]
        aspect = (inputs.get("aspect_ratio") or "1:1").strip() or "1:1"
        size = self._size_bucket(inputs.get("width", 1024), inputs.get("height", 1024))

        payload = {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "responseModalities": ["IMAGE"],
            "image_config": {"aspect_ratio": aspect, "image_size": size},
        }
        url = f"{self._base_url()}/chat/completions"
        headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

        last_err = "unknown error"
        for attempt in range(len(_TRANSIENT_BACKOFF_S) + 1):
            try:
                resp = requests.post(url, headers=headers, json=payload, timeout=180)
                if resp.status_code == 200:
                    data = resp.json()
                    images = (
                        (data.get("choices") or [{}])[0].get("message", {}).get("images")
                    )
                    if not images:
                        return ToolResult(success=False, error=f"VoidAI returned no image for {model}.")
                    data_url = (images[0].get("image_url") or {}).get("url", "")
                    m = re.match(r"^data:(image/[\w.+-]+);base64,(.+)$", data_url or "")
                    if not m:
                        return ToolResult(success=False, error="VoidAI image was not a parseable base64 data URL.")
                    ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}.get(m.group(1), "png")
                    out = Path(inputs.get("output_path") or f"voidai_image.{ext}")
                    out.parent.mkdir(parents=True, exist_ok=True)
                    out.write_bytes(base64.b64decode(m.group(2)))
                    return ToolResult(
                        success=True,
                        data={"provider": "voidai", "model": model, "prompt": prompt,
                              "output": str(out), "aspect_ratio": aspect, "size": size, "format": ext},
                        artifacts=[str(out)],
                        cost_usd=0.0,
                        duration_seconds=round(time.time() - start, 2),
                        model=model,
                    )
                # non-200
                last_err = f"HTTP {resp.status_code}: {resp.text[:300]}"
                transient = resp.status_code in (408, 429) or resp.status_code >= 500
            except Exception as exc:  # network-level
                last_err = str(exc)
                transient = True

            if transient and attempt < len(_TRANSIENT_BACKOFF_S):
                time.sleep(_TRANSIENT_BACKOFF_S[attempt])
                continue
            break

        return ToolResult(success=False, error=f"VoidAI image generation failed: {last_err}",
                          duration_seconds=round(time.time() - start, 2))

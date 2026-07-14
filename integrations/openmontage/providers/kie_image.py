"""KIE AI image-generation provider (async media job) for OpenMontage.

NeuroClaw-authored provider shim. Drops into the vendored OpenMontage tree at
tools/graphics/kie_image.py, where ToolRegistry.register_module discovers it as
a `capability="image_generation"` provider alongside voidai/flux/openai.

KIE exposes a premium model catalog (google/nano-banana(-pro), seedream, flux2)
at 30-80% below official APIs, behind ONE async job API. This shim runs that
job lifecycle synchronously (submit -> poll -> download) so it satisfies the
BaseTool ExecutionMode.SYNC contract the asset stage expects.

Auth: the key is injected per-command on the render node by NeuroClaw's
execRemoteWithSecrets (P2) as SHARED_KIE_API_KEY. BaseTool also auto-loads a
repo-root .env, so KIE_API_KEY works for local/dev.

API shape mirrors NeuroClaw's live-verified src/infra/media-adapters/kie.ts:
  CREATE: POST {base}/jobs/createTask  {model, input}          -> {data:{taskId}}
  POLL:   GET  {base}/jobs/recordInfo?taskId=…                 -> {data:{state, resultJson(STRINGIFIED), failMsg}}
  resultJson is a STRINGIFIED JSON blob -> parse -> resultUrls[]; download bytes.
"""

from __future__ import annotations

import json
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

DEFAULT_MODEL = "google/nano-banana"
DEFAULT_BASE_URL = "https://api.kie.ai/api/v1"
_POLL_INTERVAL_S = 3.0
_POLL_TIMEOUT_S = 120.0
_TRANSIENT_BACKOFF_S = [2.0, 5.0, 10.0]


def _aspect_from_dims(width: int, height: int) -> str | None:
    w, h = int(width or 0), int(height or 0)
    if w <= 0 or h <= 0:
        return None
    ratios = {(1, 1): "1:1", (16, 9): "16:9", (9, 16): "9:16", (4, 3): "4:3", (3, 4): "3:4"}
    best, best_err = None, 1e9
    target = w / h
    for (rw, rh), label in ratios.items():
        err = abs((rw / rh) - target)
        if err < best_err:
            best, best_err = label, err
    return best


class KieImage(BaseTool):
    name = "kie_image"
    version = "1.0.0"
    tier = ToolTier.GENERATE
    capability = "image_generation"
    provider = "kie"
    stability = ToolStability.BETA
    execution_mode = ExecutionMode.SYNC
    determinism = Determinism.STOCHASTIC
    runtime = ToolRuntime.API

    dependencies = ["python:requests"]  # key checked dynamically via env
    install_instructions = (
        "Set KIE_API_KEY (or SHARED_KIE_API_KEY).\n"
        "NeuroClaw injects it automatically over SSH via execRemoteWithSecrets."
    )
    agent_skills = ["image-generation", "nano-banana"]

    capabilities = ["generate_image", "text_to_image", "generate_illustration"]
    supports = {
        "negative_prompt": False,
        "seed": False,
        "custom_size": False,
        "aspect_ratio": True,
        "offline": False,
    }
    best_for = [
        "premium stills (Nano-Banana Pro, Seedream) at a discount",
        "high-quality storyboard frames for the compose stage",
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
            "output_format": {"type": "string", "enum": ["png", "jpeg"], "default": "png"},
            "model": {"type": "string", "default": DEFAULT_MODEL},
            "output_path": {"type": "string"},
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=512, vram_mb=0, disk_mb=100, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=3, retryable_errors=["rate_limit", "timeout", "503"])
    idempotency_key_fields = ["prompt", "aspect_ratio", "output_format", "model"]
    side_effects = ["writes image file to output_path", "calls KIE AI job API"]
    user_visible_verification = ["Inspect generated image for relevance and quality"]
    # Paid-but-cheap premium tier — ranked just below the free VoidAI lane so the
    # scorer prefers free first, then reaches for KIE quality when asked/needed.
    quality_score = 0.80

    # ---- helpers ----

    @staticmethod
    def _api_key() -> str | None:
        return os.environ.get("KIE_API_KEY") or os.environ.get("SHARED_KIE_API_KEY")

    @staticmethod
    def _base_url() -> str:
        return (os.environ.get("KIE_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")

    def get_status(self) -> ToolStatus:
        return ToolStatus.AVAILABLE if self._api_key() else ToolStatus.UNAVAILABLE

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return 0.01  # nominal; KIE credits, well below official APIs

    @staticmethod
    def _extract_urls(record: dict[str, Any]) -> list[str]:
        raw = (record.get("data") or {}).get("resultJson")
        parsed: Any = raw
        if isinstance(raw, str):
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = {}
        urls = (parsed or {}).get("resultUrls") or (parsed or {}).get("result_urls") or []
        return [u for u in urls if isinstance(u, str)] if isinstance(urls, list) else []

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        api_key = self._api_key()
        if not api_key:
            return ToolResult(success=False, error="No KIE API key found. " + self.install_instructions)

        import requests

        start = time.time()
        model = (inputs.get("model") or DEFAULT_MODEL).strip() or DEFAULT_MODEL
        prompt = inputs["prompt"]
        fmt = (inputs.get("output_format") or "png").strip() or "png"
        aspect = (inputs.get("aspect_ratio") or "").strip() or _aspect_from_dims(
            inputs.get("width", 1024), inputs.get("height", 1024)
        ) or "1:1"

        base = self._base_url()
        headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
        job_input = {"prompt": prompt, "aspect_ratio": aspect, "output_format": fmt}

        # ── submit (with transient retry) ──
        task_id = None
        last_err = "unknown error"
        for attempt in range(len(_TRANSIENT_BACKOFF_S) + 1):
            try:
                resp = requests.post(
                    f"{base}/jobs/createTask",
                    headers=headers,
                    json={"model": model, "input": job_input},
                    timeout=60,
                )
                if resp.status_code == 200:
                    body = resp.json()
                    task_id = (body.get("data") or {}).get("taskId") or body.get("taskId")
                    if task_id:
                        break
                    last_err = f"createTask returned no taskId: {str(body)[:200]}"
                else:
                    last_err = f"createTask HTTP {resp.status_code}: {resp.text[:200]}"
                transient = resp.status_code in (408, 429) or resp.status_code >= 500
            except Exception as exc:
                last_err = str(exc)
                transient = True
            if transient and attempt < len(_TRANSIENT_BACKOFF_S):
                time.sleep(_TRANSIENT_BACKOFF_S[attempt])
                continue
            break

        if not task_id:
            return ToolResult(success=False, error=f"KIE createTask failed: {last_err}",
                              duration_seconds=round(time.time() - start, 2))

        # ── poll recordInfo until success/fail/timeout ──
        deadline = time.time() + _POLL_TIMEOUT_S
        record = {}
        while time.time() < deadline:
            try:
                r = requests.get(
                    f"{base}/jobs/recordInfo",
                    headers={"Authorization": f"Bearer {api_key}"},
                    params={"taskId": task_id},
                    timeout=30,
                )
                if r.status_code == 200:
                    record = r.json()
                    state = str((record.get("data") or {}).get("state") or "").lower()
                    if state == "success":
                        break
                    if state in ("fail", "failed", "error"):
                        fail = (record.get("data") or {}).get("failMsg") or "job failed"
                        return ToolResult(success=False, error=f"KIE job failed: {fail}",
                                          duration_seconds=round(time.time() - start, 2))
                # else keep polling (waiting/queuing/generating/'' or transient non-200)
            except Exception:
                pass
            time.sleep(_POLL_INTERVAL_S)
        else:
            return ToolResult(success=False, error=f"KIE job timed out after {int(_POLL_TIMEOUT_S)}s (model {model}).",
                              duration_seconds=round(time.time() - start, 2))

        # ── download first result URL ──
        urls = self._extract_urls(record)
        if not urls:
            return ToolResult(success=False, error="KIE job succeeded but returned no result URLs.",
                              duration_seconds=round(time.time() - start, 2))
        try:
            img = requests.get(urls[0], timeout=120)
            if img.status_code != 200 or not img.content:
                return ToolResult(success=False, error=f"KIE result download failed (HTTP {img.status_code}).",
                                  duration_seconds=round(time.time() - start, 2))
        except Exception as exc:
            return ToolResult(success=False, error=f"KIE result download error: {exc}",
                              duration_seconds=round(time.time() - start, 2))

        ext = "jpg" if fmt in ("jpeg", "jpg") else "png"
        out = Path(inputs.get("output_path") or f"kie_image.{ext}")
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(img.content)
        return ToolResult(
            success=True,
            data={"provider": "kie", "model": model, "prompt": prompt,
                  "output": str(out), "aspect_ratio": aspect, "format": ext},
            artifacts=[str(out)],
            cost_usd=self.estimate_cost(inputs),
            duration_seconds=round(time.time() - start, 2),
            model=model,
        )

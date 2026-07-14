"""Kokoro text-to-speech provider for OpenMontage.

NeuroClaw-authored provider shim. Drops into the vendored OpenMontage tree at
tools/audio/kokoro_tts.py, where ToolRegistry.register_module discovers it as a
`capability="tts"` provider alongside piper/elevenlabs/openai.

Kokoro is an OpenAI-compatible TTS service (POST /audio/speech). It's the
NeuroClaw standing TTS default — local-ish, cheap, good quality — so it's the
Phase 1 narration default (Piper stays the pure-offline fallback).

Auth: the key is injected per-command on the render node by NeuroClaw's
execRemoteWithSecrets (P2) as SHARED_KOKORO_API_KEY. BaseTool also auto-loads a
repo-root .env, so KOKORO_API_KEY works for local/dev.

API shape mirrors NeuroClaw's proven src/audio/tts.ts synthesizeKokoro():
  POST {base}/audio/speech  Bearer <key>
  {model, voice, input, response_format, stream:false}  ->  raw audio bytes.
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

DEFAULT_BASE_URL = "https://kokorotts.nb.neurolearninglabs.com/v1"
DEFAULT_VOICE = "af_heart"
DEFAULT_MODEL = "kokoro"
_TRANSIENT_BACKOFF_S = [1.0, 3.0]


class KokoroTTS(BaseTool):
    name = "kokoro_tts"
    version = "1.0.0"
    tier = ToolTier.VOICE
    capability = "tts"
    provider = "kokoro"
    stability = ToolStability.BETA
    execution_mode = ExecutionMode.SYNC
    determinism = Determinism.DETERMINISTIC
    runtime = ToolRuntime.API

    dependencies = ["python:requests"]  # key checked dynamically via env
    install_instructions = (
        "Set KOKORO_API_KEY (or SHARED_KOKORO_API_KEY).\n"
        "NeuroClaw injects it automatically over SSH via execRemoteWithSecrets."
    )
    agent_skills = ["text-to-speech"]

    capabilities = ["text_to_speech"]
    supports = {
        "voice_cloning": False,
        "multilingual": True,
        "offline": False,
        "native_audio": True,
    }
    best_for = [
        "default narration for image-based video",
        "clean, natural-sounding voiceover at near-zero cost",
    ]
    not_good_for = ["voice cloning", "fully offline workflows (use piper_tts)"]

    input_schema = {
        "type": "object",
        "required": ["text"],
        "properties": {
            "text": {"type": "string"},
            "voice": {"type": "string", "default": DEFAULT_VOICE},
            # voice_id/model_id are ALIASES for voice/model. tts_selector (the
            # narration path for explainer/animation/cinematic pipelines) passes
            # voice_id/model_id per its declared schema; without these aliases a
            # selector-routed voice override silently reverts to af_heart. Accept
            # either key so the override works on BOTH the direct-call (MVP) and
            # selector-passthrough paths. (ASAGI-verified v1 fix.)
            "voice_id": {"type": "string"},
            "model": {"type": "string", "default": DEFAULT_MODEL},
            "model_id": {"type": "string"},
            "response_format": {"type": "string", "enum": ["mp3", "wav", "opus", "flac"], "default": "mp3"},
            "output_path": {"type": "string"},
        },
    }

    resource_profile = ResourceProfile(
        cpu_cores=1, ram_mb=256, vram_mb=0, disk_mb=100, network_required=True
    )
    retry_policy = RetryPolicy(max_retries=2, retryable_errors=["rate_limit", "timeout", "503"])
    idempotency_key_fields = ["text", "voice", "model", "response_format"]
    side_effects = ["writes audio file to output_path", "calls Kokoro API"]
    user_visible_verification = ["Listen to generated audio for intelligibility"]
    quality_score = 0.78

    @staticmethod
    def _api_key() -> str | None:
        return os.environ.get("KOKORO_API_KEY") or os.environ.get("SHARED_KOKORO_API_KEY")

    @staticmethod
    def _base_url() -> str:
        return (os.environ.get("KOKORO_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")

    def get_status(self) -> ToolStatus:
        return ToolStatus.AVAILABLE if self._api_key() else ToolStatus.UNAVAILABLE

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return 0.0

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        api_key = self._api_key()
        if not api_key:
            return ToolResult(success=False, error="No Kokoro API key found. " + self.install_instructions)

        import requests

        start = time.time()
        # voice_id/model_id aliases (selector-passthrough path) — see input_schema.
        voice = (inputs.get("voice") or inputs.get("voice_id") or DEFAULT_VOICE).strip() or DEFAULT_VOICE
        model = (inputs.get("model") or inputs.get("model_id") or DEFAULT_MODEL).strip() or DEFAULT_MODEL
        fmt = (inputs.get("response_format") or "mp3").strip() or "mp3"
        text = inputs["text"]

        payload = {"model": model, "voice": voice, "input": text,
                   "response_format": fmt, "stream": False}
        url = f"{self._base_url()}/audio/speech"
        headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

        last_err = "unknown error"
        for attempt in range(len(_TRANSIENT_BACKOFF_S) + 1):
            try:
                resp = requests.post(url, headers=headers, json=payload, timeout=120)
                if resp.status_code == 200 and resp.content:
                    out = Path(inputs.get("output_path") or f"kokoro_tts.{fmt}")
                    out.parent.mkdir(parents=True, exist_ok=True)
                    out.write_bytes(resp.content)
                    return ToolResult(
                        success=True,
                        data={"provider": "kokoro", "model": model, "voice": voice,
                              "text_length": len(text), "output": str(out), "format": fmt},
                        artifacts=[str(out)],
                        cost_usd=0.0,
                        duration_seconds=round(time.time() - start, 2),
                        model=model,
                    )
                last_err = f"HTTP {resp.status_code}: {resp.text[:300]}"
                transient = resp.status_code in (408, 429) or resp.status_code >= 500
            except Exception as exc:
                last_err = str(exc)
                transient = True

            if transient and attempt < len(_TRANSIENT_BACKOFF_S):
                time.sleep(_TRANSIENT_BACKOFF_S[attempt])
                continue
            break

        return ToolResult(success=False, error=f"Kokoro TTS failed: {last_err}",
                          duration_seconds=round(time.time() - start, 2))

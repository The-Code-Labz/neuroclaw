# OpenMontage Integration — Build Reference & Status

**Spec:** `.planning/specs/2026-07-10-openmontage-studio-tab.md` (ASAGI-reviewed)
**Branch:** `feat/openmontage-phase1`
**Upstream:** https://github.com/calesthio/OpenMontage.git (AGPLv3) — cloned for analysis at `/tmp/openmontage`

OpenMontage is an **agent-driven** video framework: no code orchestrator, the agent
(here: **Sachi Komine**) reads pipeline manifests + director skills and drives the
Python `tools/` stage by stage. We **lift** the framework onto our GPU render node and
wire our own providers + a glass-wall dashboard tab. Do NOT run their orchestrator.

---

## Real internal contracts (extracted from source — build against these)

### Provider interface (`tools/base_tool.py`)
A "provider" is a **`BaseTool` subclass**, auto-discovered by
`ToolRegistry.register_module` (introspection over concrete, non-abstract subclasses).
- Family is the `capability` class field: `"image_generation"`, `"tts"`, etc.
- Implement `execute(self, inputs: dict) -> ToolResult`.
- `ToolResult(success, data, artifacts, error, cost_usd, duration_seconds, seed, model)`.
- **Key loading:** declare `dependencies = ["env:VARNAME", "python:requests", "cmd:ffmpeg"]`;
  read keys via `os.environ[...]`. BaseTool auto-loads a repo-root `.env` at import.
- `execute()` is auto-instrumented → emits `start/finish/error` to the project's
  `events.jsonl` (Backlot live ticker) with zero agent involvement.

### Checkpoint / project layout (`lib/checkpoint.py`, `lib/paths.py::PROJECTS_DIR`)
Per project: `PROJECTS_DIR/<project_id>/`
- `project.json` — marker `{version, created_at, project_id, title, pipeline_type, style_playbook}`
- `checkpoint_<stage>.json` — `{version, project_id, pipeline_type, stage, status,
  timestamp, checkpoint_policy, human_approval_required, human_approved, artifacts, ...}`
- `history/` (superseded checkpoints), `decision_log.json` (cost+decision audit),
  `events.jsonl` (live ticker), `artifacts/`, `assets/{images,video,audio,music}/`, `renders/`
- **Status:** `in_progress` | `completed` | `awaiting_human`
- **Stages:** research → proposal → (idea) → script → scene_plan → assets → edit → compose → publish
- **Resume API:** `get_next_stage()`, `get_completed_stages()`, `get_latest_checkpoint()`
- **Gate model:** `awaiting_human` → present artifact → user approves → re-write `completed, human_approved=True`

---

## Phase 1 status

| Piece | State |
|-------|-------|
| **P2 — secrets-aware remote exec** (`src/system/render-node-exec.ts`) | ✅ **LIVE-VERIFIED + committed.** `execRemoteWithSecrets()` injects `SHARED_*` keys into the render-node exec env via a shred-after-use 0600 env file — values never hit the audited command or agent context. Kokoro key (len 32) confirmed reaching remote env. Render node reachable; python3+ffmpeg+node present. |
| **P1 — provider shims** (`integrations/openmontage/providers/`) | ✅ **Written, syntax-OK.** `voidai_image.py` (`image_generation`) + `kokoro_tts.py` (`tts`), faithful to our real VoidAI-image + Kokoro API shapes, reading the exact env names P2 injects. Needs live registry-discovery verification once vendored. |
| Vendor framework onto render node | ⬜ TODO — clone OpenMontage to `~/openmontage`, copy shims into `tools/graphics/` + `tools/audio/`, `pip install` (start minimal: requests, jsonschema, pyyaml), install `remotion-composer` node_modules. |
| P3 — checkpoint-per-stage orchestration (Sachi) | ⬜ TODO (design locked). Each stage = one short `agent_task`; `get_next_stage()` drives the loop; resume across stages via native checkpointing. No new job engine. |
| Backlot tab (`page-*.jsx`) | ⬜ TODO (contract locked). Glass wall over `project.json` + `checkpoint_*.json` + `events.jsonl`; `awaiting_human` → approve button. Checkpoint transport: pull-over-SSH on poll (decision #4). |
| First image-based render E2E | ⬜ TODO — Kokoro voice + VoidAI stills + Remotion compose → MP4 into Studio › Media. |

### The two clean seams (proven, not assumed)
1. **P2 env injection ⇄ OpenMontage `env:VAR` / `os.environ` key loading** — the shims declare
   `env:SHARED_VOIDAI_BG_KEY` etc. and read them; P2 puts them there. Verified end-to-end for Kokoro.
2. **P3 checkpoint-per-stage ⇄ OpenMontage native resume** — `get_next_stage()`/`awaiting_human`
   already implement exactly the short-task-resume shape ASAGI recommended.

### Next-session first action (bounded)
Vendor onto the render node + prove `ToolRegistry` discovers both shims and reports them
`AVAILABLE` with P2-injected keys. That's the capstone verification that P1+P2 compose inside
the real framework, before wiring Sachi's loop and the tab.

## uv dependency bootstrap — ✅ LIVE (2026-07-10)

The render node has python3.12 but **no pip / ensurepip**. Bootstrapped a
self-contained env via the standalone `uv` binary (no root, no system pip):

- `scripts/_bootstrap_openmontage_deps.ts` — idempotent: installs uv →
  `uv venv ~/openmontage/.venv --python 3.12` → `uv pip install -r requirements.txt`.
- **uv 0.11.28** installed to `~/.local/bin/uv`; venv at `~/openmontage/.venv`.
- Full core requirements installed (pydantic, pyyaml, jsonschema, python-dotenv,
  Pillow, numpy, requests, google-auth, google-genai, openai, fastapi, uvicorn,
  watchfiles) — the entire base import surface.

**Full-tree discovery proven under the venv:**
- `TOOLS_DISCOVERED=97`, `IMAGE_GROUP=13`, `TTS_GROUP=8`.
- Both shims register in their capability families
  (`voidai_image`→image_generation, `kokoro_tts`→tts), `status=unavailable`
  (correct: no key injected in the probe; P2 flips to available at exec time).
- **Zero import failures** — proven structurally: `ToolRegistry.discover()` calls
  `importlib.import_module` with no try/except, so it's all-or-nothing. It
  returned a 97-element list instead of raising → every module imported clean.

**Gotcha banked:** `discover()` returns `list[str]` (discovered tool names), NOT
failure tuples. Any probe that unpacks its return as `(module, error)` will throw
*after* discovery already succeeded — a false-negative on a green result.

## Single live tool-execution proof (P2 → shim → real output)

`scripts/_prove_kokoro_exec.ts` runs the WHOLE primitive for the first time:
inject `SHARED_KOKORO_API_KEY` via P2 → shim reads it from remote env → real
Kokoro API call → audio written on the node → `ffprobe` confirms real audio.

**Live result (2026-07-10):**
- `STATUS=available` — the injected key reached the remote process env (the shim
  reports `unavailable` without a key, so `available` *is* the injection proof).
- `SUCCESS=True`, artifact `~/openmontage/nc_kokoro_proof.mp3`, **106,028 bytes**.
- `ffprobe`: `format_name=mp3`, **duration=6.624s** — real, playable audio.

This closes the last unproven seam: every layer (P2 injection, shim discovery,
venv deps, real provider call, artifact) is now verified end-to-end. Sachi's
stage loop is repetition of a proven call, not new risk.

### Phase 1 chain status
1. ✅ P2 — secrets-aware remote exec (live-verified)
2. ✅ P1 — provider shims (registered live on node)
3. ✅ Vendoring — framework on node, discovery proven
4. ✅ uv dep bootstrap — venv ready, full tree loads clean
5. ✅ **Single live tool-execution — P2→shim→real mp3, ffprobe-verified**
6. 🔜 Sachi stage-loop → Backlot tab → first zero-key render

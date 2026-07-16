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

---

## P3.0 — gate review + proof-gap closure (2026-07-13)

A.S.A.G.I re-verified the P3 assessment note (99acd337) directly against the
repo and issued a **conditional sign-off** with a green light on P3.0 only.
Findings + actions taken:

**Condition 1 — done.** `scripts/_vendor_openmontage.ts` and this spec's source
(`.planning/specs/2026-07-10-openmontage-studio-tab.md`) were cherry-picked out
of the entangled `wip/multi-feature-20260712` preservation commit and landed on
`main` cleanly (both only depended on already-merged P1/P2 infra). No longer
parked on WIP.

**Proof gap 1 — VoidAI image live-call, BLOCKED (not a code bug).**
`scripts/_prove_voidai_image_exec.ts` mirrors `_prove_kokoro_exec.ts` exactly
(registry execute → real API call → Pillow-decodes the artifact, the image
analogue of ffprobe). Direct `curl` diagnosis against
`https://api.voidai.app/v1/chat/completions` with `gemini-3.1-flash-image`
confirms this is a **live upstream outage**, not a shim/injection problem:
- Network reachable (`GET /v1/models` → 200 in 0.5s), `requests` present, both
  `SHARED_VOIDAI_BG_KEY` and `SHARED_VOID_API_FREE_KEY` correctly reach the
  remote env.
- Two independent generation calls (one per key) both returned real errors
  after 33s and 121s: `503 "Upstream provider temporarily unavailable"` and
  `api_error "request_failed"`. A third attempt just now timed out at 90s with
  no response at all (`HTTP_000`).
- The shim's own retry loop (3 retries × 180s request timeout) means a full
  run can legitimately exceed our proof script's original 240s ceiling even
  when the seam is healthy — bumped to a longer timeout for the retry, but the
  proof itself is genuinely upstream-blocked right now, not fixable from this
  side. **Re-run `_prove_voidai_image_exec.ts` once VoidAI's image endpoint
  recovers** — everything upstream of the API call (injection, discovery,
  shim code) is already verified correct via this diagnosis.

**Proof gap 2 — ffmpeg render_runtime compose, ✅ PROVEN.**
`scripts/_prove_ffmpeg_compose_exec.ts` drives the REAL `video_compose` tool
(`operation="compose"`) with `edit_decisions.render_runtime` locked to
`"ffmpeg"`, two synthetic H.264 test clips, and the already-proven
`nc_kokoro_proof.mp3` as the audio bed. Live result: `SUCCESS=True`, output
`nc_ffmpeg_compose_proof.mp4` (171,098 bytes), `ffprobe` confirms real
`h264` video + `aac` audio streams, `duration=6.02s` (matches the two 3s
cuts). `get_info()` also reports the node's actual runtime availability:
`{"ffmpeg": true, "remotion": false, "hyperframes": true}` — Remotion still
has zero scaffolding (confirms the gate-review finding), which is exactly why
the MVP locks ffmpeg rather than "typically" picking Remotion per
`cinematic.yaml`.

**Ffmpeg manifest — done.** New
`integrations/openmontage/pipeline_defs/mvp_zero_key.yaml`, vendored onto the
render node's `pipeline_defs/` (parses clean via `yaml.safe_load`, 4 stages:
assets → edit → compose → publish). Unlike `cinematic.yaml`, this manifest
**hard-locks** `render_runtime_lock: ffmpeg` at the manifest level — no
proposal-stage choice, no silent fallback, and every stage's
`success_criteria` asserts `render_runtime == "ffmpeg"` all the way through
`edit_decisions` and `render_report`.

**Conditions carried forward (not yet actioned — correctly scoped to P3.1):**
- Condition 2: P3.1 orchestration loop stays **blocked** until Jarvis gives a
  concrete demonstration (not a design note) that a reaped `agent_task`
  mid-render resumes idempotently from checkpoint. Pinged directly — see
  message log.
- Condition 3: the render-node concurrency cap (429 `user_concurrent_limit`)
  is now **explicit P3.1 scope**, not P3.2 — contention risk exists as soon as
  a second person runs the P3.0 ffmpeg proof concurrently.
- Condition 4: AGPLv3 stays a tracked open item (§8.1 of the spec), no owner
  assigned yet, no action needed for P3.

---

## P3.1 gate proof — checkpoint resume under reaped stage task ✅ (2026-07-13)

**Driver:** `scripts/_prove_checkpoint_resume.ts` — run with `npx tsx scripts/_prove_checkpoint_resume.ts`.

**What it proves (live on the render node):**
1. A minimal schema-valid pipeline (`jarvis-resume-proof`) is written to the
   render node's `pipeline_defs/`.
2. A project is bootstrapped with `assets` and `edit` already `completed`.
3. A `compose` stage child process writes `checkpoint_compose.json` with
   `status=in_progress`, begins long render work, and is killed with **SIGKILL**
   after ~5 s.
4. Post-kill inspection shows:
   - `checkpoint_compose.json` parses cleanly (atomic tmp→replace write).
   - `checkpoint_compose.json` status is `in_progress`.
   - `get_next_stage()` returns **`compose`** — the stage is not skipped and
     not double-marked complete.
5. The `compose` stage is re-run from the same entry point, completes, and
   writes `checkpoint_compose.json` with `status=completed`.
6. `get_next_stage()` then returns **`publish`** — the pipeline advances
   exactly one stage.
7. `history/` contains **no** archived `checkpoint_compose_*.json` entries,
   confirming no duplicate completed checkpoints were produced.

**Result:** checkpoint resume is idempotent at the stage-driver layer. A
reaped `agent_task` mid-stage can be re-driven via `get_next_stage()` without
corrupting the checkpoint JSON, without skipping the stage, and without
double-completing it.

**Caveat:** the tool layer itself (`video_compose` `resume_support =
FROM_START`) restarts the render from scratch on resume. The checkpoint layer
guarantees the *stage* is resumed exactly once; idempotency of the actual
render work inside the tool is a separate concern that P3.1 can address by
writing a deterministic `output_path` and, if needed, segment-level resume
later. For the MVP ffmpeg path this is acceptable because re-executing a
short compose is bounded and cheap.

**Side finding:** `pipeline_defs/mvp_zero_key.yaml` fails schema validation
(`category: mvp` not in enum, `stability: experimental` not in enum,
`render_runtime_lock` is an unexpected top-level property). The proof above
uses a temporary schema-valid manifest for the gate demonstration. The
`mvp_zero_key` manifest should be cleaned up before it is used in a real
Sachi loop.

---

## P3.1 gate follow-ups closed (2026-07-13, same day)

**Independent re-verification.** Re-ran `_prove_checkpoint_resume.ts` myself
(not just reviewed the writeup) — reproduced the identical result: kill mid
`compose`, `checkpoint_compose.json` stays `in_progress` and parses clean,
`get_next_stage()` returns `compose`, resume completes and `get_next_stage()`
then returns `publish`, zero duplicate `history/` entries. Condition 2 is
genuinely closed, not just asserted.

**`mvp_zero_key.yaml` schema fix — done.** Per Jarvis's side finding, fixed
against `schemas/pipelines/pipeline_manifest.schema.json` directly (both
top-level and stage objects are `additionalProperties: false`):
- `category: mvp` → `category: custom` (valid enum: talking_head, generated,
  hybrid, screen_recording, animation, cinematic, custom).
- `stability: experimental` → `stability: beta` (valid enum: production, beta).
- `render_runtime_lock: ffmpeg` moved from a top-level key (rejected) into
  `metadata.render_runtime_lock` (the schema's designated free-form escape
  hatch). Re-vendored and validated with the render node's own `jsonschema`
  validator: `SCHEMA_VALID=True`. The manifest is now real, not just
  YAML-parseable.

**Condition 3 — render-node concurrency cap, ✅ implemented and proven.**
Jarvis added `src/utils/semaphore.ts` (tiny async semaphore, zero deps) and
wired it into `execRemoteWithSecrets` via an opt-in `concurrencyGroup` field
— fully backward-compatible (no group = old unlimited behavior, so nothing
else in the codebase is affected). Default caps: `openmontage`→2 (ffmpeg/
Remotion CPU/IO-heavy), `voidai`→3 (headroom under VoidAI's 100 req/min
`user_concurrent_limit`), `kokoro`→4, override via `NC_EXEC_CONCURRENCY_*`
env vars.

`scripts/_prove_render_node_concurrency.ts` launches 4 concurrent workers
under group `"openmontage"` (cap 2) and each worker prints its own
`date +%s.%N` start/end markers *on the render node* so overlap is measured
from the real remote execution window, not local call-site timing. First run
of this proof produced a false-negative (`max overlap: 4`) because it
measured overlap from the JS call-site timestamp taken *before* the semaphore
acquire — queued workers "start" near t=0 in JS terms, which inflates their
interval to include the queue-wait and makes 4 workers look like they overlap
when only 2 were ever actually executing on the node. Fixed to parse the
embedded remote epoch markers instead. Live corrected result:
`worker-0/1` execute 1783972830.92→1783972837.10 (batch 1),
`worker-2/3` execute 1783972838.10→1783972844.35 (batch 2, after batch 1
fully drains) — **max real overlap = 2**, remote span 13,426ms ≥ the
expected ≥12,000ms for cap-2 serialised scheduling. Cap is genuinely
respected, not just asserted.

**Known limitation (flagged, not blocking):** the semaphore is in-process —
it caps concurrency from a single NeuroClaw process instance, not globally
across every process that might hit the render node or a shared VoidAI key.
Fine for the current single-instance deployment; worth revisiting if that
ever changes.

**P3.1 status:** all four gate conditions are now closed with live proof
(not design notes): vendor-to-main (✅ prior), checkpoint-resume idempotency
(✅ proven + independently reproduced), concurrency cap (✅ implemented +
proven, bug in the proof itself caught and fixed), AGPLv3 (tracked, no owner
needed yet). Ready for A.S.A.G.I's P3.1 kickoff re-review.

**A.S.A.G.I P3.1 kickoff review (2026-07-13): APPROVED.** She independently
re-ran both `_prove_render_node_concurrency.ts` and
`_prove_checkpoint_resume.ts` herself (not just reviewed the writeup) and
reproduced identical results, plus re-checked the manifest fix against the
schema. Conditions 1-3 confirmed closed with evidence she reproduced
personally. Condition 4 (AGPLv3) stays open/tracked — not a P3.1 blocker, but
needs an owner before anything OpenMontage-derived ever ships externally.

**Forward-looking design note requested (not a blocker):** the checkpoint
layer's exactly-once guarantee is at the *stage* level only —
`video_compose` is `resume_support=FROM_START`, so a SIGKILL 90% through a
long compose still means a full redo of that stage's render work. Fine for
the MVP's short synthetic/ffmpeg clips (a few seconds); needs revisiting
before P3.1 scope grows past the zero-key MVP into multi-minute renders.
Sketch, not a spec: if/when real render durations climb, the cheapest
segment-level resume shape is likely (a) `video_compose`'s ffmpeg path
writing each concatenated segment to disk as it completes rather than only
at the end, (b) a `partial_segments` list persisted into
`checkpoint_compose.json` alongside `status=in_progress`, and (c) on resume,
skipping segments already on disk and only re-running the concat+mux tail.
That keeps the same checkpoint-per-stage contract Jarvis proved — it's an
enhancement *inside* the tool's own resume logic, not a change to the
stage-driver loop. Not required to unblock P3.1; flagging so it's designed
deliberately rather than retrofitted under pressure once renders get long.

---

## P3.1 — first END-TO-END STAGE-LOOP run ✅ (2026-07-13)

**Driver:** `scripts/_run_mvp_stage_loop.ts` — `npx tsx scripts/_run_mvp_stage_loop.ts`.

The first run that **composes** the proven primitives instead of testing them in
isolation. Drives ONE real project (`nc-first-montage`) through the full
`mvp_zero_key` pipeline via the native `get_next_stage()` loop —
**assets → edit → compose → publish** — writing the complete Backlot data set
on the render node.

**Live result (green):**
- `PIPELINE_STAGES=["assets","edit","compose","publish"]` (manifest resolved, not
  the 9-stage canonical fallback — proves `mvp_zero_key.yaml` loads correctly).
- **assets** — real AI narration via `kokoro_tts` (`STATUS=available`, 170,540 B),
  two decodable H.264 clips; written `awaiting_human` → approved → `completed`
  (so `history/` carries the gate transition).
- **edit** — schema-valid `edit_decisions` (`render_runtime=ffmpeg`) → `completed`.
- **compose** — REAL `video_compose` (`operation=compose`) → `renders/final.mp4`
  (222,339 B, ffprobe: **h264 video + aac audio, duration 8.02s**) → `completed`.
- **publish** — written `awaiting_human` and **LEFT PARKED at the gate**
  (`human_approved=false`) — the ideal Backlot demo state: three stages done,
  a fully rendered MP4, sitting on a live approve button.

**Complete Backlot data set produced** (`projects/nc-first-montage/`):
`project.json`, `checkpoint_{assets,edit,compose,publish}.json`,
`history/checkpoint_assets_*.json` (gate transition), `decision_log.json`
(two real decisions: the VoidAI-blocked→ffmpeg-synthetic *fallback_decision*,
and the *render_runtime_selection* ffmpeg lock), `events.jsonl` (12 lines),
`assets/{audio,video}/…`, `renders/final.mp4`. All JSON confirmed to parse
and match the tab contract (`project.json` marker + `awaiting_human` publish
checkpoint eyeballed off the node).

**Two banked gotchas** (both cost a re-run, now fixed in the driver):
1. `publish_log.entries[].status` enum is
   `['published','exported','failed','draft','pending_review']` — `"pending"`
   is **not** valid; use `pending_review` for the awaiting-approval state.
2. `decision_log.json` is written **only** when a `decision_log` artifact
   (`{version, project_id, decisions:[…]}`) is passed to `write_checkpoint` —
   `cost_snapshot` alone stores cost inline on the checkpoint but does **not**
   create the standalone audit file the Backlot contract expects.

**Honest scope:** narration is real AI TTS; the visual cuts are synthetic H.264
placeholders because the VoidAI image endpoint is upstream-blocked (P3.0). The
loop is otherwise identical to a real-stills run — swapping placeholders for
VoidAI Ken-Burns stills is a one-stage change once the endpoint recovers, and
that decision is already recorded in `decision_log.json` as a fallback.

### Phase 1/3 chain status
1-5. ✅ (P2, P1, vendoring, uv deps, single-exec, ffmpeg-compose, resume, concurrency)
6. ✅ **First stage-loop run — full mvp_zero_key pipeline, real MP4, parked at publish gate**
7. 🔜 **Backlot tab** — now has real data to build against (this run is its fixture)

### Media-override — Python engine layer (feat/montage-media-override, 2026-07-13)
Image (provider+model) and Kokoro-voice override, engine half — LIVE-VERIFIED on
the render node via surgical delta-vendor (preserves projects/):
- **NEW shims** `tools/graphics/{kie_image,fal_image}.py` — sync submit→poll→download
  BaseTool providers (contracts from src/infra/media-adapters/{kie,fal}.ts). Both
  register `capability=image_generation`; report `unavailable` without a key
  (flip `available` when P2 injects SHARED_KIE_API_KEY / SHARED_FAL_API_KEY).
- **kokoro_tts.py** — accepts `voice_id`/`model_id` as aliases for `voice`/`model`,
  so a selector-passthrough override (explainer/animation/cinematic) no longer
  silently reverts to af_heart. REAL keyed call proved requested am_michael → got
  am_michael.
- **image_selector.py** — `model` first-class; `_normalize_provider` (kie_image→kie);
  `provider_override_honored` objective telemetry. rank confirms kie+fal discovered.
- **lib/checkpoint.py** — `set_project_overrides()`/`get_project_overrides()`
  read-merge-write `project.json["overrides"]` (both axes, one path); round-trip OK.

Tracked in-repo: `providers/{kie_image,fal_image,kokoro_tts}.py` +
`upstream-mods/{tools/graphics/image_selector.py,lib/checkpoint.py}`.

REMAINING (backend/UI layer): overrides route POST /api/openmontage/projects/:id/
overrides (OM_OVERRIDE_PY); Backlot dropdowns (image provider+model, kokoro voice);
directive skills wired into the 3 asset-directors; E2E both axes.

## Phase A — Sachi orchestration loop (agent-driven pipeline) — CODE COMPLETE 2026-07-16

Replaced the hardcoded `_run_mvp_stage_loop.ts` script with **Sachi (agent) driving
the pipeline**. Spec: `.planning/specs/2026-07-16-sachi-orchestration-loop.md` (v2,
ASAGI-reviewed). All on main.

Pieces:
- `run_montage` tool + `runMontageShape/Schema` (registry.ts/schemas.ts, via 6622d360)
  — inits/reuses a project on the node, persists `brief.txt`, assigns Sachi an
  `agent_task` ("Advance montage <pid> to next gate"). Entry point for the loop.
- Backlot `/gate` approve **re-trigger** (routes.ts) — on a genuine first approval
  (OM_GATE_PY returns status=completed, its natural awaiting_human idempotency guard),
  enqueues a follow-on Sachi task to resume to the next gate. Reject holds; no advance.
- `openmontage-sachi-stage-loop-procedure` SKILL — live in `.claude/skills` + tracked
  mirror `integrations/openmontage/skills/` (16db96a3). Encodes: read state → author
  stage → SELF-CONTAINED per-stage python (re-import ToolRegistry, re-derive paths from
  cp.read_checkpoint of prior stages, re-pass secrets) → checkpoint → END TURN at any
  awaiting_human gate. Applies project.overrides at assets. Deterministic decision_ids.

Node contract LIVE-VERIFIED (throwaway probe, cleaned up): init_project → next=assets,
brief.txt persist+re-read (the resume mechanism), get_project_overrides ok, stages
resolve to [assets,edit,compose,publish]. tsc clean.

OPEN (activates post-restart): full agent-driven E2E — the loop needs the run_montage
tool loaded in the running server + Sachi actually executing (real kokoro/compose cost
+ the human approve round-trip in Backlot). Phase A = the 2-segment gated path (assets
gate → approve → edit/compose/publish gate). Phase B = override E2E. Phase C = 7-stage
(verify explainer.yaml vendored first).

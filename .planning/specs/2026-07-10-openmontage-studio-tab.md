# OpenMontage Studio Tab — Integration Spec

**Status:** REVIEWED (ASAGI, 2026-07-10) — 3 prerequisites added (§10), not yet build-ready
**Author:** Oracle
**Date:** 2026-07-10
**Related:** OmniRoute provider (`feat/omniroute-provider` @ 2e0552d9), token-optimization-layer, chat-mode-tools

---

## 1. Thesis

OpenMontage is **not a video app** — it is an agent-driven production *framework*. Its own docs state it plainly:

> "There is no code orchestrator. Your AI coding assistant IS the orchestrator."

It ships three things: **tools** (48 Python scripts), **pipeline definitions** (YAML manifests), and **skills** (400+ markdown instruction files). It expects an agent (Claude Code / Cursor / Codex in their world) to read the manifests + director skills and drive the Python tools stage by stage.

**We already have that agent.** The integration is therefore NOT "run OpenMontage as a service behind a tab." It is:

- **Vendor the framework** (`tools/` + `pipeline_defs/` + `skills/`) onto the **render node**.
- **Sachi Komine** becomes the orchestrator — she plays the exact role their docs assign to Claude Code.
- **VoidAI** is the reasoning brain (research / script / scene-plan).
- **The "Studio tab"** is a *glass wall* — a `page-*.jsx` that reads the project JSON checkpoint files the pipeline writes, showing storyboard → render → preview → approve. The tab is a *window* into the pipeline, not the pipeline itself.

**Design rule (same trap we dodged with OmniRoute-vs-backbone):** lift the framework files onto our existing render-node + job-queue infrastructure. Do NOT run a second orchestration engine.

---

## 2. Pipeline flow (what every video does)

```
research → proposal → script → scene_plan → assets → edit → compose
```

Each stage has a **director skill** (markdown) teaching the agent how to execute it. Then **quality gates**:
pre-compose validation (slideshow-risk score, blocks "animated PowerPoint") → render → post-render self-review (ffprobe + frame sampling + audio-level analysis). Failed self-review = video never presented. State checkpoints to JSON at every step → **resumable, with a full cost + decision audit trail.**

---

## 3. Phase 1 provider matrix (LOCKED — all owned, nothing purchased)

| Stage | Provider | Notes |
|-------|----------|-------|
| **Brain** (research/script/scene-plan) | **VoidAI** | ✅ LOCKED. Default client (~12 subsystems already ride it), prompt-caching proven, reliable, zero new plumbing. Drives reasoning stages fine. |
| **TTS** (narration) | **Kokoro** (default) → VoidAI (fallback) | `SHARED_KOKORO_API_KEY` live; local/cheap; standing TTS default. VoidAI TTS as alt-voice fallback. |
| **Images** (stills) | **Abacus → VoidAI → Venice** (scored fallback) | "if it's up" is a real operational catch — both flake. Feed all three to OpenMontage's provider scorer; it routes around whichever is down. Do NOT hard-pin one. |
| **Compose** | **Remotion** | Hard dependency on render node. Non-negotiable. |

**Explicitly deferred to Phase 2+:** ElevenLabs (premium TTS), HeyGen (avatars), real video-gen models, stock-footage corpus (Archive.org/NASA/Pexels), OmniRoute→Claude brain (blocked on upstream key / tunnel step; free Claude tier is the `theoldllm` 403 graveyard).

---

## 4. Runtime stack (all on the render node, not the app box)

| Dependency | Required? | Why |
|---|---|---|
| Node + Remotion | ✅ hard | React renderer → MP4 |
| Python 3.11+ | ✅ hard | Runs the 48 `tools/` |
| ffmpeg | ✅ hard | Every compose/edit/audio op |
| WhisperX | ⬜ optional | Caption timing (only if burned-in subs) |
| GPU | ⬜ optional | Local video-model gen (image-based path needs none) |

Render node = `SHARED_SSH_RENDERNODE_PASS_KEY` (broker). This is where ffmpeg/Remotion load belongs; the app box stays clean.

---

## 5. Integration components (the actual build)

1. **Vendor framework onto render node** — `tools/` + `pipeline_defs/` + `skills/` as a file tree Sachi reads. Not a service.
2. **Wire Sachi Komine as orchestrator** — reads pipeline manifest, runs Python tools over SSH on the render node, checkpoints state to project JSON.
3. **Point reasoning stages at VoidAI** — research/script/scene-plan use the default VoidAI client (no Claude budget burn).
4. **Backlot tab** (`page-*.jsx`) — reads project JSON checkpoints off the render node; shows storyboard → render → preview → approve.
5. **Job/render runner** — kicks the pipeline, streams progress back to the tab (reuse existing job-queue + agent_task infra, not a new engine).

---

## 6. Phased build

**Phase 1 — prove the render loop (zero paid keys):**
Kokoro (voice) + Abacus/VoidAI/Venice (scored stills) + Remotion (compose) + VoidAI (brain).
Minimum to first render:
1. Render node prepped (Node/Remotion + Python + ffmpeg)
2. Sachi wired to drive tools over SSH
3. Backlot tab to watch/approve
4. One image-based video rendered end-to-end

**Phase 2 — quality providers:** ElevenLabs, real image keys, OmniRoute→Claude brain (after upstream key).
**Phase 3 — real-footage corpus:** CLIP-searchable Archive.org/NASA/Pexels retrieval, GPU video-gen.

---

## 7. Owners

- **Sachi Komine** — orchestrator (video production).
- **Charlotte Dunois** — YouTube ops / publishing.

---

## 8. Open decisions / risks

1. **AGPLv3 license.** Copyleft. Fine internal-only; a real obligation if NeuroClaw is ever distributed/SaaS'd. Conscious call needed, not a surprise.
2. **Vendor vs. lift.** Recommendation: **lift** the framework files onto our render-node + job queue; do NOT run their orchestration engine as a second brain.
3. **Render-node reachability** — the pipeline runs over SSH (`SHARED_SSH_RENDERNODE_PASS_KEY`). Job runner must fail-soft if the node is unreachable (same discipline as any remote dependency).
4. **Checkpoint file transport** — Backlot tab reads project JSON off the render node. Decide: pull-over-SSH on poll, or sync checkpoints back to the app box. (Latency vs. coupling tradeoff — ASAGI input wanted.)
5. **Provider-scorer wiring** — OpenMontage's scorer expects provider capability metadata. We must map our Abacus/VoidAI/Venice/Kokoro adapters into its scoring schema. Contained, but real.

---

## 10. Missing prerequisites (ASAGI review, 2026-07-10) — MUST resolve before Phase 1

These are NOT open decisions — they are blockers the thesis silently assumed away.

**P1 — The provider "scorer" is not pluggable (the real rabbit hole).**
OpenMontage's provider registry is a **fixed catalog of hardcoded vendor classes** (ElevenLabs, OpenAI, Google, FAL, Piper, Recraft) — not a pluggable scoring interface. Kokoro / VoidAI / Abacus / Venice appear **nowhere** in it. "Map our adapters into its scoring schema" (old §5 item, §8.5) actually means **writing new Python provider shims on the render node** for each of our providers. This reclassifies the images/TTS matrix from "feed the scorer" to "build the providers." Scope P1 first slice around the *fewest* shims: one image (VoidAI), one TTS (Kokoro), skip the scorer's multi-provider ranking until shims exist.

**P2 — No secrets-delivery path to the render node.**
The Python shims (P1) need provider API keys, but **SSH remote exec has no broker secret injection** — unlike `bash_run`, which resolves `SHARED_*` broker secrets. Driving tools over SSH gives them no credentials. Prerequisite: a secrets-delivery mechanism for remote render-node exec (extend broker injection to the SSH path, or provision a scoped render-node env). Until this exists, no shim can authenticate. **This is the true first domino for Phase 1**, ahead of any tool wiring.

**P3 — Job infra is the wrong shape for a long adaptive render.**
`agent_task` has a ~15–25 min wedge/liveness cap; a multi-stage render will run longer and would be killed as "stalled." `workflow_run` is a fixed DAG — wrong shape for an *adaptive* agent loop that re-plans per stage. Neither fits as-is. Decide: (a) new long-lived job type with its own liveness contract, or (b) checkpoint-per-stage so each stage is its own short `agent_task` and the pipeline resumes across them (leverages OpenMontage's existing JSON checkpointing — likely the cleaner path). Resolve before wiring the runner (old §5 item 5 / §8 open decision).

## 11. Backlot tab — resolved build plan (Oracle, 2026-07-13)

**Decision #4 RESOLVED — pull-over-SSH on poll.** The Backlot tab reads project state *live* off the render node via a backend route that reuses the already-built P2 transport (`sshRunCommand` / `execRemoteWithSecrets`). No sync-back, no second copy to drift.

Rationale: the checkpoint artifacts are **tiny JSON** (`project.json`, `checkpoint_<stage>.json`, `events.jsonl`, `decision_log.json`) — a whole project is KBs, not MBs (the heavy MP4/PNG assets stay on the node and are surfaced only as archived/served URLs, never streamed through the tab). Pulling them on a poll costs one cheap SSH `cat` per refresh. Sync-back would add a mirror to keep consistent for zero benefit at this data size — reject it. Coupling to the node is acceptable because the tab is *inherently* a window into node-side work; if the node is down there is nothing to show anyway (fail-soft to "render node unreachable").

**Backend route:** `GET /api/openmontage/projects` → SSH `ls ~/openmontage/projects/*/project.json` → list; `GET /api/openmontage/projects/:id` → SSH `cat` the four JSON files for that project, parse, return `{ project, stages[], events[], gate }`. 60s cache; fail-soft on node-unreachable.

**Frontend:** `page-backlot.jsx` as a Studio sub-tab (same `SubTabs` pattern as Photopea) — project list → selected project shows the 7-stage rail (`research→proposal→script→scene_plan→assets→edit→compose`) with per-stage status pills from the checkpoints, the storyboard/asset thumbnails (served URLs), the decision/cost audit log, and — when a stage is `awaiting_human` — an **Approve / Reject** button that POSTs the gate resolution back (flips checkpoint `awaiting_human`→`completed`).

**SEQUENCING (the honest gate):** the Backlot tab is a *glass wall over data that does not exist yet*. Phase 1 delivered shims + discovery + a single live tool-exec — but **no full pipeline has run, so there are zero `project.json` files on the node.** Building the tab now ships an empty shell. Therefore: **build the Backlot tab in lockstep with the first Sachi stage-loop run** (the next OpenMontage domino), so the tab is validated against real checkpoint output instead of a mock. It is spec-ready; it should not ship ahead of the pipeline that feeds it.

---

## 9. What ASAGI should pressure-test

- Does "lift not vendor" actually hold given OpenMontage's tools assume their own directory layout + Python entrypoints? Where's the real seam?
- Is the job-queue/agent_task infra a clean fit for a long, multi-stage, resumable render, or does it need a new job type?
- Checkpoint transport (open decision #4) — pull-on-poll vs. sync-back.
- Provider-scorer schema mapping — is this a small adapter or a hidden rabbit hole?
- Sachi-as-orchestrator: does driving 48 Python tools over SSH from an agent loop fit our exec/tool model, or does it need a dedicated runner?

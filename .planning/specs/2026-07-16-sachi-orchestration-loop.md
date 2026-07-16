# Spec: Sachi Orchestration Loop (OpenMontage agent-driven pipeline)

**Status:** REVIEWED (ASAGI, v2 — 5 binding corrections folded in) — build-ready
**Author:** Oracle
**Date:** 2026-07-16
**Owners (impl):** Sachi Komine (orchestrator agent), Charlotte (YouTube ops consumer)

---

## 1. Problem / goal

OpenMontage is architected so **"the AI assistant IS the orchestrator."** Today it
is driven by a **TypeScript script** (`scripts/_run_mvp_stage_loop.ts`) that runs
one big Python heredoc in a single `execRemoteWithSecrets` call and **hardcodes all
stage content** (asset manifest, edit decisions, narration text, decisions log).

The goal: replace the script with **Sachi (the agent)** driving the pipeline — reading
each stage's director skill, **producing the stage content by reasoning** (VoidAI brain),
and executing the render-node tools via the existing `openmontage_exec` tool, one stage
at a time, with native checkpoint resume.

This is the load-bearing OpenMontage domino. It closes **two** open E2Es:
1. **Backlot tab** currently reads a *script-produced* fixture (`nc-first-montage`).
   The Sachi loop makes it show a **genuinely agent-produced** project.
2. **Media-override** (image provider/model + Kokoro voice) engine/route/UI/skills are
   all built and verified in isolation, but "full E2E activates with the Sachi loop"
   — because the asset stage must *read* `project.overrides` and *apply* it, which is
   Sachi's reasoning step (the directive skills instruct her).

## 2. What is already proven (do NOT re-litigate)

Per `integrations/openmontage/INTEGRATION.md`, every **primitive** is proven live on the
render node:
- `openmontage_exec` tool (`registry.ts:803`) — runs Python/shell in the vendored
  `$HOME/openmontage` venv with provider secrets injected server-side, operator-scoped
  SSH transport, `concurrencyGroup:'openmontage'`. Returns stdout/stderr/exitCode.
- Native stage-loop API: `cp.init_project`, `cp.get_next_stage`, `cp.write_checkpoint`,
  `cp.get_completed_stages`, `cp.get_pipeline_stages`, `cp.get_project_overrides`.
- Provider tools registered: `kokoro_tts`, `voidai_image`, `kie_image`, `fal_image`,
  `video_compose`; `image_selector` honors `preferred_provider`/`model` + emits
  `provider_override_honored`.
- One full **script-driven** run (`nc-first-montage`): assets→edit→compose→publish,
  real Kokoro narration, real ffmpeg MP4 (h264+aac, 8.02s), parked at publish gate;
  complete Backlot data set (`project.json`, checkpoints, `history/`, `decision_log.json`,
  `events.jsonl`, `renders/final.mp4`).

**So this spec is COMPOSITION + agent-authoring, not new primitives.** The risk is in
*how Sachi drives*, not whether the tools work.

## 3. Design

### 3.1 Stage taxonomy — two kinds of stages
| Kind | Stages | How Sachi does it |
|---|---|---|
| **Reasoning** | research, script, scene_plan | Sachi's own model (VoidAI brain) produces the artifact JSON, then writes it via one `openmontage_exec` `write_checkpoint` call |
| **Tool-exec** | assets, edit, compose, publish | Sachi calls the render-node ToolRegistry tool (kokoro/image/video_compose) via `openmontage_exec`, then checkpoints the result |

`mvp_zero_key` = **4 tool-exec stages only** (assets→edit→compose→publish) — no reasoning
stages. `explainer`/`cinematic`/`animation` = full 7 stages incl. reasoning.

### 3.2 Execution model — **per-gate-segment, checkpoint-resumed** (ASAGI-corrected)
The unit of Sachi work is **one gate segment** — everything between two `awaiting_human`
writes — NOT "one stage" and NOT "one session".

**`mvp_zero_key` has `human_approval_default: true` on BOTH `assets` AND `publish`**
(verified in the manifest). And `lib/checkpoint.py::write_checkpoint` (~line 452)
**hard-blocks** writing `status="completed"` on a gated stage unless `human_approved=True`
is passed, with a protocol baked into the exception: *"write awaiting_human, present the
summary, END YOUR TURN, and only after the user approves re-write completed."* The old
script **cheats** this — it self-approves assets inline in the same process. A real agent
**cannot**: she must end her turn at the assets gate.

→ **Phase A is therefore 2 Sachi invocations minimum**, not 1:
  1. Segment 1: `assets` → author manifest → write `awaiting_human` → **END TURN**.
  2. (Backlot **approve** → re-triggers Sachi.)
  3. Segment 2: `edit` → `compose` → `publish` `awaiting_human` → **END TURN** (parked).

- Resume across segments is **native**: `get_next_stage()` re-derives from existing
  checkpoints, so each fresh invocation resumes at the correct stage (P3.1 proved this).
- **No hard `agent_task` timeout exists** (ASAGI corrected my "15-25min cap" premise).
  What exists is `SENTINEL_STALE_MINUTES` (15, `sentinel.ts:30`) — a **stall-detection
  heuristic** gated by `isTaskLive()` (heartbeat-based; busy≠dead). A long stage with
  active tool calls won't be killed, only risks a false-stall ping if heartbeating is
  thin. So the reason to split Phase C into per-stage tasks is **fault-isolation +
  Backlot observability**, NOT a termination cap.

### 3.2a ⚠️ NO cross-call process state (the seam the draft missed)
Every `openmontage_exec` call is a **fresh `python -c` process** (`registry.ts:803-847`).
The proven script works only because it's **ONE Python process** for all 4 stages —
`edit_decisions`, clip paths, the `ToolRegistry` instance, `narr` are all in-memory
variables shared across the heredoc. **Sachi has none of that continuity.**

Therefore **every stage's `python_code` MUST be self-contained**:
- Re-import + `ToolRegistry().discover("tools")` every call.
- Re-derive ALL paths/dicts from `cp.read_checkpoint()` of prior stages — e.g. `compose`
  reads `checkpoint_edit.json`'s `artifacts.edit_decisions` and `checkpoint_assets.json`'s
  `asset_manifest` for the narration/clip paths. Never assume a variable from a previous
  call survives (it doesn't).
- **Re-pass secrets every call** — `args.secrets` is per-call (`registry.ts:829`), so
  `SHARED_KOKORO_API_KEY` (and any provider key) must be passed on *every* exec that needs
  it, not once.

### 3.3 Invocation — `run_montage` trigger tool
New registry tool `run_montage({ pipeline_type, brief, project_id? })`:
1. `openmontage_exec` → `cp.init_project(...)` on the node (or reuse existing pid).
2. Creates/assigns an `agent_task` to **Sachi** ("advance montage `<pid>` to next gate").
3. Returns `{ project_id }` → surfaced in Backlot.

Advancing = Sachi's task pulls the project, loops stages until she hits an
`awaiting_human` gate or the pipeline completes, then reports back. Approve-in-Backlot
re-assigns the follow-on task.

### 3.4 Override activation (closes the media-override E2E)
At the **assets** stage, Sachi:
1. `cp.get_project_overrides(pid)` → `{ image_provider?, image_model?, kokoro_voice? }`.
2. For image gen: pass `preferred_provider`/`model` to `image_selector` (already honored;
   `provider_override_honored` telemetry confirms).
3. For narration: pass `voice`/`voice_id` to `kokoro_tts` (alias already handled).
The **directive skills** (already wired into the 3 asset-directors) are what instruct
Sachi to do this read-and-apply. No new code — this is the reasoning the loop performs.

### 3.5 The reasoning brain
Reasoning stages use **VoidAI** (per prior decision). Sachi's persona already routes
through the backbone; she produces artifact JSON in-context, then persists it via
`openmontage_exec`. **No LLM call happens inside OpenMontage** — Sachi is the brain, the
node just stores/renders (matches the "assistant IS the orchestrator" model).

## 4. Phasing
- **Phase A — prove the agent-driven loop on `mvp_zero_key` (4 tool-exec stages).**
  Sachi drives the SAME sequence the script proved, but via her own `openmontage_exec`
  calls + reasoning-authored manifests, ending parked at the publish gate. Success =
  Backlot shows an agent-authored project indistinguishable-in-shape from the fixture.
  **Use synthetic placeholders for visuals if VoidAI image is still upstream-blocked**
  (the honest fallback the script already records) — do NOT block Phase A on VoidAI.
- **Phase B — override E2E.** Set an override in Backlot (kie/fal/voice), run Phase A,
  confirm `provider_override_honored=true` and the chosen voice in the asset manifest.
- **Phase C — full 7-stage pipeline** (explainer): adds research/script/scene_plan
  reasoning stages, split per-stage for fault-isolation + Backlot observability (§3.2).
  ⚠️ **Verify the manifest exists on the render node first** — only `mvp_zero_key.yaml` is
  in the local mirror; `explainer.yaml` etc. are NOT confirmed vendored. Don't scope Phase C
  against a manifest that hasn't shipped.

## 5. DECISIONS (RESOLVED by ASAGI review)
1. ✅ **RESOLVED → per-gate-segment** (see §3.2). Not "single vs per-stage" — the manifest
   gates `assets` too, so Phase A is 2 segments regardless. Phase C splits further for
   fault-isolation/observability (not a cap).
2. ✅ **RESOLVED → gate-resume works with NO live session.** Reuse the
   `assign_task_to_agent` non-`execute_now` pattern (`registry.ts:2547-2554`):
   `createTask(title, desc, undefined, agentId, prio)` + `enqueueJob('agent_task', {...})`.
   `createTask`'s sessionId is optional; `_runAgentTask` mints its own session (exactly how
   `autonomous-loop` runs unattended). **BUT** the Backlot `/gate` route (`routes.ts:2432`)
   today ONLY flips the checkpoint — zero task-board awareness. → real unwritten work in §6.
3. ✅ **RESOLVED → explicit `run_montage` tool** (no new gating needed — `gateRender`
   has no per-agent ACL, `registry.ts:236`).
4. ✅ **RESOLVED → storage-safe, side-effect-UNSAFE.** `write_checkpoint` archives→replaces
   safely and `get_next_stage` still advances after a re-write. The real risk is re-running
   **side-effecting tool calls** (kokoro/compose/image = real cost; `decision_log` dedupes
   only by `decision_id`; `events.jsonl` has NO dedup → doubled ticker). Bites only on
   **concurrent** double-triggers (approve double-click racing two invocations before either
   checkpoints). → §6 approve route needs an **idempotency guard** (stage-not-already-
   resolved check before enqueuing) + Sachi must use **deterministic `decision_id`s**.

## 6. Build order (Phase A)
1. **`run_montage` trigger tool** — `registry.ts` + schema. `openmontage_exec` →
   `cp.init_project`, then `createTask`+`enqueueJob('agent_task',...)` assigning Sachi
   (mirror `registry.ts:2547-2554`). No new gating (§5#3).
2. **Sachi stage-loop SKILL** — a new `.claude/skills/openmontage-sachi-stage-loop-
   procedure/SKILL.md` (NOT a persona edit — Sachi has no FS persona file; matches the
   existing `.claude/skills/openmontage-*` convention). Must encode: read `get_next_stage`
   → author artifact (VoidAI reasoning) → **self-contained** `openmontage_exec` python_code
   (re-import ToolRegistry, re-derive all paths/dicts from `cp.read_checkpoint()` of prior
   stages, re-pass secrets — §3.2a) → checkpoint → advance → **END TURN at any
   `awaiting_human` gate**. Read+apply `project.overrides` at assets (§3.4). Use
   **deterministic `decision_id`s** (§5#4).
3. **Backlot `/gate` approve route re-trigger** (`routes.ts:2432`) — REAL unwritten code:
   add direct `createTask`+`enqueueJob('agent_task',...)` imports (NOT the MCP tool wrapper
   — the Hono route has no `ToolContext`/`agentId`), firing only `if (action==='approve')`,
   **guarded** by a stage-not-already-resolved check (§5#4 idempotency) before enqueuing.
4. **E2E:** `run_montage(mvp_zero_key, brief)` → Sachi authors assets → parks at assets
   gate → **approve in Backlot** → Sachi resumes edit→compose→publish → parks at publish
   gate. Verify checkpoints/history/events/render present AND that it took the real 2-segment
   gated path (not an inline self-approve).

## 7. Risks / gotchas (banked)
- **`publish_log.status`** must be `pending_review` (not `pending`) — enum guard.
- **`decision_log.json`** only writes from a `decision_log` artifact, not `cost_snapshot`.
- **`openmontage_exec` truncates** stdout/stderr tails — Sachi must not depend on huge
  dumps; read state via targeted `cat checkpoint_*.json`, not full-tree walks.
- **agent_task cap** — the reason for per-stage in Phase C; must not silently truncate a
  research stage mid-web-search.
- **Concurrency** — all node exec rides `concurrencyGroup:'openmontage'` (serialized);
  two montages won't collide, but a long stage blocks the group — acceptable for now.
- **VoidAI image still upstream-blocked** — Phase A must fall back to synthetic visuals
  and RECORD it in `decision_log.json` (don't fake real stills).
- **Deterministic `decision_id`s** — `_merge_decision_log` dedupes only by `decision_id`
  (`checkpoint.py:386`); a re-run with fresh IDs silently duplicates decisions.
- **`events.jsonl` has NO dedup** (append-only, read tails last 60) — a double-trigger
  permanently doubles the Backlot ticker; the approve-route idempotency guard (§6.3) is the
  real defense.
- **No cross-call process state** — see §3.2a; this is the top composition risk, not a
  footnote. Every exec is a fresh process.

## 8. Non-goals
- Remotion render path (node reports `remotion:false`; ffmpeg-locked for MVP).
- The 7 OpenArt video models (`generate_video`) — separate future capability.
- Multi-project parallelism (serialized concurrency group is fine for v1).

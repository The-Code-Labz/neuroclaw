# Spec: Sachi Orchestration Loop (OpenMontage agent-driven pipeline)

**Status:** DRAFT — awaiting ASAGI review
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

### 3.2 Execution model — **per-stage, checkpoint-resumed** (the P3 fix)
`agent_task` has a ~15–25 min soft cap. A full multi-stage render (esp. research =
15–25 web searches per the OM design) will not fit one task. So:

- **One stage = one unit of Sachi work.** After each stage she `write_checkpoint`s and
  advances via `get_next_stage()`.
- Resume across stages is **native**: `get_next_stage()` reads existing checkpoints, so a
  fresh Sachi invocation always resumes at the correct next stage. Crash/timeout mid-run
  → next invocation picks up cleanly (checkpoint-resume idempotency already proven, P3.1).
- **Gate stages** (`awaiting_human`): Sachi writes `awaiting_human` and **stops the run**.
  The Backlot **approve** button (existing `POST /overrides`-adjacent route) flips the
  checkpoint to `completed`/`human_approved` and **re-triggers Sachi** for the next stage.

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
  reasoning stages. This is where the agent_task cap + web-search volume actually bite.

## 5. OPEN DECISIONS (for ASAGI)
1. **One-long-session vs per-stage-agent_task.** §3.2 proposes per-stage
   (checkpoint-resumed) because research blows the cap. But per-stage adds
   re-invocation + task-board round-trips. Is per-stage right, or should Phase A (4
   short tool-exec stages, no research) run as ONE Sachi session and only Phase C split?
   → *My lean: single-session for Phase A (fits the cap easily), per-stage for Phase C.*
2. **Gate-resume mechanism.** Approve-in-Backlot must re-trigger Sachi. Reuse
   `assign_task_to_agent` from the approve route, or a dedicated re-enqueue? Confirm the
   approve route can create a task without a live user session.
3. **`run_montage` vs task-board pickup.** Explicit trigger tool (clean, testable) vs
   Sachi claiming montage tasks off the board. → *My lean: explicit `run_montage` tool.*
4. **Idempotency of a re-run stage.** If Sachi re-executes an already-`completed` stage
   (double-trigger), does `write_checkpoint` overwrite safely, and does `get_next_stage`
   still advance? (P3.1 proved resume; confirm the *double-write* case.)

## 6. Build order (Phase A)
1. `run_montage` trigger tool (init_project + assign Sachi task) — `registry.ts` + schema.
2. Sachi persona/skill: the stage-loop procedure (read next stage → author artifact →
   `openmontage_exec` tool/checkpoint → advance → stop at gate). Lift the exact
   sequence from `_run_mvp_stage_loop.ts` but as agent instructions, not hardcoded JSON.
3. Backlot approve route → re-trigger Sachi for next stage (Open Decision #2).
4. E2E: `run_montage(mvp_zero_key, brief)` → Sachi drives to publish gate → Backlot shows
   the agent-authored project. Verify checkpoints/history/events/render all present.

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

## 8. Non-goals
- Remotion render path (node reports `remotion:false`; ffmpeg-locked for MVP).
- The 7 OpenArt video models (`generate_video`) — separate future capability.
- Multi-project parallelism (serialized concurrency group is fine for v1).

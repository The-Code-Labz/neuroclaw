# Spec: Montage Media (Image + Voice) Provider/Model Override

**Date:** 2026-07-13
**Author:** Oracle
**Status:** REVISED v3 — image half ASAGI-reviewed; VOICE AXIS ADDED + ASAGI delta-reviewed, corrections folded (build-ready)
**Related:** `.planning/specs/2026-07-*-openmontage-*`, KIE/fal media-jobs (`feat/media-jobs-kie-fal`), Backlot tab (`feat/backlot-tab`, merged main `a23082c2`)

> **v3 scope change (user, 2026-07-13):** *"change the provider and model for image AND the voice model for kokoro since void will be finicky."* The TTS/voice override — previously §7 "out of scope, follow-up" — is now **in scope**. It shares the exact 3-seam architecture with the image axis (project field → director directive → Backlot dropdown + selector telemetry). See §8 (Voice axis) below. The two axes ship together on one isolated branch.

---

## 1. Problem

The user wants a **dropdown to select the image provider AND model** for AI-generated video, because we now have many image providers (abacus, voidai, venice, kie, fal) each with multiple models.

Two contexts, and only ONE has a gap:

- **Standalone generation** (Studio › Generate) — **already solved.** `page-imagegen.jsx` renders a provider dropdown + dependent model dropdown fed by `/api/studio/image-providers`. No work needed.
- **Inside the montage pipeline** (OpenMontage asset stage) — **the real gap.** When the asset stage generated images last run, VoidAI was down and it silently fell back to synthetic H.264 placeholders. There is no user-facing control to say "use KIE nano-banana-pro for this montage." That is what this spec addresses.

---

## 2. Grounding findings (read from the live clone `/tmp/openmontage`, 2026-07-13)

The stale assumption from the KIE-integration spec ("OpenMontage's provider scorer is a hardcoded vendor catalog, not pluggable") is **WRONG as of the vendored version.** Verified in code:

**⚠️ CORRECTION (ASAGI, code-verified): TWO SEPARATE REGISTRIES.** My original grounding conflated them. There are two unrelated image-tool registries:
- **OpenMontage Python `BaseTool` registry** (on the render node) — this is what `image_selector` discovers. It contains **only `voidai_image.py`** (`provider="voidai"`). There is **NO `kie_image.py` or `fal_image.py`** in the vendored tree.
- **NeuroClaw dashboard Node/MCP registry** (`src/image/`) — this is where the `feat/media-jobs-kie-fal` `kie_image`/`fal_image` tools live. The montage pipeline **cannot use these** — different codebase, different language, different process.

They share provider *names* but are otherwise unrelated. **Consequence:** as originally scoped, picking "KIE" in the dropdown reproduces the exact silent-fallback bug this spec exists to kill — because the montage has no KIE provider to select. See §3A' (new blocking prerequisite).

**`tools/graphics/image_selector.py` v0.2.0 already:**
- **Auto-discovers** every `BaseTool` with `capability="image_generation"` from the OpenMontage registry. Docstring: *"Adding a new image provider requires only creating the tool file; no changes to this selector are needed."* — but "creating the tool file" is the missing work for kie/fal.
- Accepts **`preferred_provider`** (default `"auto"`). In `_select_best_tool()`, if `preferred != "auto"` it **hard-selects** that provider from the ranking (as long as it's selectable/available), else falls back to scored ranking.
- Accepts **`allowed_providers`** (array) — filters the candidate set.
- Supports `operation: "rank"` — returns scored rankings without generating.
- Strips `preferred_provider`/`allowed_providers` before calling the downstream tool (selector-only keys).

**`model` passthrough (nuance):** the selector copies **all** inputs into `adapted` and only explicitly pops `preferred_provider`/`allowed_providers` + strips a fixed passthrough allowlist of unsupported keys. `model` is **not** in that allowlist and is **never stripped** → it flows opaquely to the provider tool (voidai/kie/fal all accept `model`). This *works today by accident* but is **undeclared** in the selector's `input_schema` → fragile.

**Asset-director skills** (`skills/pipelines/*/asset-director.md`) already tell Sachi she can use `image_selector` with `preferred_provider` — but **only in a budget/cost-routing context** ("switch to cheaper providers if over budget"), NOT as a user-forced selection.

**`lib/checkpoint.py::init_project()`** writes `project.json` and is **idempotent (merges fields on re-run)** — but has no `image_provider`/`image_model` field today.

**Backlot tab** (merged) reads project JSON over SSH and already has the project context to host a UI control.

**Conclusion:** the selection *engine* is done. The gap is a thin **override-plumbing + UI** job across three seams.

---

## 3. Scope — touch points

### (A′) BLOCKING PREREQUISITE — OpenMontage Python provider shims for kie/fal (and abacus/venice)
A provider-override dropdown with **one** provider (voidai) is pointless. To deliver the user's "so many providers" ask, each selectable provider must exist as an **OpenMontage Python `BaseTool`** in `tools/graphics/`. Today only `voidai_image.py` does. So v1 must **write `kie_image.py` / `fal_image.py`** (and optionally `abacus_image.py` / `venice_image.py`) as OpenMontage BaseTools — reusing the REST contracts already proven for KIE/fal this session, and the existing `voidai_image.py` as the exact template (it already reads its key from injected env via P2). These are mechanical shims, but they are **real build work, not a verification step.**

**Decision:** either (i) write kie/fal (+ abacus/venice) OpenMontage shims — the real unlock, recommended — or (ii) explicitly ship **voidai-only** v1 and defer the rest. Do NOT ship a dropdown listing providers that don't exist on the node. Recommendation: (i), scoped to kie + fal + voidai (the three we have live REST contracts + keys for), abacus/venice as a fast-follow.

### (A) Project schema — a durable override field
Add an optional override block to the `project.json` marker:
```json
"image_provider": "kie",          // BARE provider name (see §3E normalization); null/absent = auto
"image_model": "google/nano-banana-pro"  // opaque, passed as `model`; null/absent = provider default
```
**CORRECTION:** `init_project()` CANNOT do this merge — its signature is `(project_id, *, title, pipeline_type, pipeline_dir, style_playbook)`, no room for override fields. Add a dedicated **`set_project_overrides()`** to `lib/checkpoint.py` (read-merge-write, same discipline `init_project` uses internally so it can't clobber `title`/`created_at`), invoked via a pre-baked base64-wrapped script (`OM_OVERRIDE_PY`) matching the **existing `OM_GATE_PY` precedent** (`routes.ts:1782`) — never an ad-hoc `json.dump` one-liner.

### (B) Asset-director directive — honor the override
**CORRECTION (read-back):** nothing in the skill set re-reads `project.json` mid-pipeline (`init_project` fires once at init; stages only touch `checkpoint_<stage>.json`). So the directive MUST explicitly instruct reading `project.json` at assets-stage start:
> **User provider override (hard):** At the START of the assets stage, read `project.json`. If `image_provider` is set, pass it as `preferred_provider` to `image_selector` for **every** image call, and `image_model` as `model`. This is a user-forced override — honor it regardless of cost scoring. If that provider is unavailable, fall back to `auto` and log the fallback to `decision_log.json`.

### (E) Provider-ID normalization map — CONFIRMED-BROKEN seam, not a "check"
`/api/studio/image-providers` ids carry an `_image` suffix (`voidai_image`, `kie_image`, `fal_image`, `abacus_image`, `generate_image_venice`), but OpenMontage `tool.provider` values are **bare** (`voidai`, `kie`, `fal`, …). `_select_best_tool`'s `score_item.provider == preferred` check (line 272) would **never match** → silent auto-fallback for every provider. Requires an explicit map: `voidai_image→voidai`, `kie_image→kie`, `fal_image→fal`, `abacus_image→abacus`, `generate_image_venice→venice`. The Backlot route persists the **bare** name; the dropdown shows the manifest label. This map must land before the directive (B) and UI (C).

### (C) Backlot UI — the dropdown
In `page-backlot.jsx`, add a provider + dependent-model dropdown to the project panel:
- **Reuse `/api/studio/image-providers`** (already lists every provider + its model list — zero new catalog).
- On change → `POST /api/openmontage/projects/:id/overrides` → route calling `set_project_overrides()` via `OM_OVERRIDE_PY` (§3A).
- **Model validator gotcha:** existing routes reuse `isSafeOmId = /^[A-Za-z0-9._-]+$/`, which **rejects** real model ids containing `/` (`fal-ai/flux/schnell`, `google/nano-banana-pro`). `runNodePython` already shell-quotes safely, so no injection risk — but the `model` field needs its **own** validator that permits `/`. Do NOT copy-paste `isSafeOmId` onto it.
- Filter the manifest to providers that exist as **OpenMontage shims** (§3A′) — never list a provider the node can't honor.

### (D) Make `model` first-class + emit override telemetry in the selector
Two changes in `image_selector.py` (one file, re-vendor):
1. Add `model` to `input_schema.properties` (it already flows through opaquely; declaring it prevents a future passthrough-strip regression).
2. **`provider_override_honored` flag (ASAGI):** when `preferred != "auto"`, have `execute()` set `result.data["provider_override_honored"] = (selected_provider == preferred)`. 3-line addition, selection logic untouched (still soft, NOT a hard-gate) — but it converts fallback-detection from "Sachi must remember to diff and log, per-image" into an **objective signal in the tool result**. This is the cheap insurance that makes the soft-directive safe.

---

## 4. The Oracle decision — soft-directive vs hard-gate

Because **Sachi IS the orchestrator** (the framework's core design — "the AI assistant is the orchestrator"), the natural implementation is **(B) a skill directive** Sachi follows, with (A) the project field as the durable source of truth.

- **Soft-directive (recommended):** matches how the entire framework works; flexible; zero new deterministic code on the node. Risk: relies on Sachi honoring the directive.
- **Hard-gate (deferred):** route asset generation through a deterministic Python wrapper that reads `project.image_provider` and forces `preferred_provider`, so the override cannot be ignored. More reliable, less flexible, more code.

**Recommendation:** ship soft-directive first — BUT ASAGI correctly flags the compliance surface is higher-frequency than typical soft directives (Sachi must honor it **per-image/per-scene**, potentially dozens of times per montage, not once per stage). The mitigation that makes this safe is the **`provider_override_honored` telemetry flag** (§3D.2): it makes fallback objective instead of relying on Sachi's per-call diligence. With that flag in place, soft-first is sound. Escalate to a hard-gate wrapper **only if** the telemetry shows the override being ignored in real runs.

---

## 5. Risks / gotchas

1. **Asset-director duplication — no include mechanism exists (verified).** The directive lives in ~10 `skills/pipelines/*/asset-director.md` files. ASAGI checked: `skills/` is plain markdown with **no `@import`/composition system**. So the "shared include" option is off the table — **commit now** to: add the directive to the 1–2 pipelines we actually run (MVP/explainer) + file a follow-up ticket to propagate. Do not leave this as a build-time discovery.
2. **`image_selector` live behavior on the node is UNVERIFIED.** Last stage-loop run used synthetic clips (VoidAI down) and never exercised `image_selector` with our shims. **First build step must be a live `operation=rank` probe on the node** confirming our shims are discovered and `preferred_provider` hard-selects — same "verify the seam before building on it" discipline used all session.
3. **Provider-name matching.** The UI writes `tool.provider` (e.g. `"kie"`, `"fal"`, `"voidai"`), which must match what the shims set as `provider` AND what `/api/studio/image-providers` reports. Confirm the manifest's provider id == the shim's `provider` field before wiring, or the dropdown value won't match.
4. **Re-vendor required.** Touching `image_selector.py` (D) and the asset-director skill (B) means re-running the vendoring pass onto the render node. The skill/tool changes only take effect after re-vendor.
5. **Model validity.** A user-picked `model` that a provider doesn't recognize → provider-level error. The provider tools already surface these; ensure the fallback path logs it rather than hard-failing the stage.

---

## 6. Build order (v3 — image + voice, one branch)

**Probe / verify first (cheap, de-risks both axes):**
0a. **Live `image_selector operation=rank`** on the node — confirm which providers are currently discovered (baseline; will be re-run after shims land).
0b. ~~Probe the Kokoro voice-list endpoint~~ **REMOVED (ASAGI):** endpoint is already known-good — `GET /api/audio/voices?provider=kokoro` (`src/audio/voices.ts::listKokoroVoices`, path `/audio/voices`). No probe; V-C reuses it.

**Image axis:**
1. **(A′) BLOCKING** — write `kie_image.py` / `fal_image.py` OpenMontage BaseTool shims in `tools/graphics/` (template: existing `voidai_image.py`), OR formally cut v1 to voidai-only. Confirm via `image_selector operation=rank` that the chosen providers are **discovered**.
2. **(E)** provider-id normalization map (dashboard `_image` id ↔ bare OpenMontage `provider`).
3. **(D)** `image_selector.py`: `model` first-class + `provider_override_honored` flag.

**Voice axis:**
3v. **(V-shim) `kokoro_tts.py`: accept `voice_id`/`model_id` as aliases** for `voice`/`model` + declare them in `input_schema`. This is the v1 fix for the selector-passthrough mismatch (ASAGI) — makes the override work on both direct-call (MVP) and `tts_selector`-routed (explainer/animation/cinematic) narration.

**Shared plumbing (serves BOTH axes):**
4. **(A + V-A)** `set_project_overrides()` in `lib/checkpoint.py` (read-merge-write) + `OM_OVERRIDE_PY` — accepts image (`image_provider`/`image_model`) **and** voice (`tts_voice`/`tts_provider`/`tts_model`) fields in one write path.
5. **Backlot route** `POST /api/openmontage/projects/:id/overrides` — one route, both axes; `model` validator permitting `/`; `tts_voice` validated against the voice allowlist from `/api/audio/voices?provider=kokoro`.

**Directives (must be REFERENCED from the asset-directors — they're unread otherwise):**
6. **(B)** image override directive → **`skills/creative/image-provider-usage.md`** (one file; also sync its stale provider table to voidai/kie/fal) + explicit `project.json` read-back.
7. **(V-B)** voice override directive → **new `skills/creative/voice-provider-usage.md`** (Kokoro voice, same read-back).
7b. **⚠️ WIRE both directive files** into the **3 asset-directors that route through the selectors** — `explainer/`, `animation/`, `cinematic/asset-director.md` (+ the MVP asset path). No `@import` exists; add an explicit reference line to each (ASAGI: they currently reference zero `skills/creative/*`, so directives are unread today). Propagate-to-remaining ticket for the other ~7 pipelines.

**Re-vendor + verify on node:**
8. **Re-vendor** tools/skills to the render node. Re-run `image_selector` with `preferred_provider` (confirm hard-select + `provider_override_honored:true`) AND a `tts_selector`/`kokoro_tts` call with a non-default `voice_id` (confirm `result.data.voice` echoes the requested voice — this exercises the alias fix on the real selector path).

**UI:**
9. **(C + V-C)** `page-backlot.jsx` — image provider+model dropdowns + Kokoro-voice dropdown (feeds from `/api/studio/image-providers` and the existing `/api/audio/voices?provider=kokoro`). `build:dashboard`.

**E2E — both axes, both paths:**
10. Image: (a) valid override → `decision_log.json` shows chosen provider + `provider_override_honored:true`; (b) unavailable provider → fallback logged + `provider_override_honored:false`.
11. Voice: (a) valid `tts_voice` → rendered narration's `kokoro_tts` result echoes the chosen voice; (b) bogus voice → fallback to `af_heart` logged.

Isolated branch, surgical staging around any live WIP. `build:dashboard` for the `.jsx` change.

---

## 7. Out of scope
- ~~TTS/voice provider overrides~~ → **now IN scope, see §8.**
- **Video/music** provider overrides (same pattern via `video_selector`/music tools — follow-up once image+voice proven).
- Hard-gate deterministic wrapper (deferred; escalate only on observed non-compliance).
- Per-scene provider overrides (project-level only for v1).
- **Standalone TTS/voice control outside the montage pipeline** (agent voice / Discord voice is configured separately; this spec is montage-only). Surfacing a Kokoro-voice picker in agent voice settings is a possible fast-follow, not v1.

---

## 8. VOICE AXIS (Kokoro voice / TTS override) — v3 addition

### 8.0 Grounding findings (live clone `/tmp/openmontage`, 2026-07-13)
The voice axis is **structurally identical** to the image axis but has **NO blocking prerequisite** — the hard part (a working provider shim on the node) already exists:

- **`tools/audio/kokoro_tts.py` EXISTS** (NeuroClaw-authored, live-verified 2026-07-10 ffprobe mp3 proof). Its `input_schema` already declares **`voice`** (default `af_heart`) and **`model`** (default `kokoro`), and `execute()` reads both (`inputs.get("voice")`, `inputs.get("model")`) and echoes the chosen `voice` back in `result.data` + `result.model`. → **voice/model control at the tool level is already done.** Contrast with the image axis, where kie/fal shims (§3A′) must be written from scratch.
- **⚠️ CORRECTION (ASAGI, code-verified) — the `voice_id`/`voice` mismatch IS a v1 blocker, not deferred.** My original claim ("MVP calls `kokoro_tts` directly → no mismatch") is only true for **our bespoke `mvp_zero_key.yaml`** (a NeuroClaw addition in `integrations/openmontage/pipeline_defs/`, which names `tools_available: [voidai_image, kokoro_tts]` directly — that's why the first `nc-first-montage` run worked). But it does **NOT** exist in the upstream tree, and **every real upstream pipeline** (`animated-explainer.yaml`, `animation.yaml`, `cinematic.yaml`) routes narration through **`tts_selector`**, whose schema uses `voice_id`/`model_id` while `kokoro_tts` reads `voice`/`model`. `tts_selector` does a raw `tool.execute(inputs)` passthrough → a caller following the selector's declared schema passes `voice_id`, `kokoro` ignores it and **silently reverts to `af_heart`.** So V-B ("pass `voice` to every `kokoro_tts` call") breaks the moment we use any pipeline richer than the MVP proof.
  - **v1 FIX (in the shim, highest-leverage):** make `kokoro_tts.execute()` accept `voice_id`/`model_id` as **aliases** for `voice`/`model` (`voice = inputs.get("voice") or inputs.get("voice_id") or DEFAULT`), and declare `voice_id`/`model_id` in its `input_schema`. This makes the voice override work on **both** the direct-call path (MVP) **and** the selector-passthrough path (all real pipelines) with a 2-line change — bulletproof regardless of which key any caller uses. This replaces the deferred "map it in the selector" idea.
- **`tools/audio/tts_selector.py` v0.2.0 EXISTS** and mirrors `image_selector` (auto-discovers `capability="tts"`, honors `preferred_provider`/`allowed_providers`). It's the actual narration path for real pipelines (see above), so the shim-alias fix is what makes selector-routed narration honor the override.
- **No `voice-provider-usage.md` shared skill exists** (there's `image-provider-usage.md`, `music-gen-usage.md`, but no voice one). The voice directive gets a **new** shared skill file.

### 8.1 Scope — what "the voice model for kokoro" means
User wants project-level control of the **Kokoro voice** used for montage narration (e.g. `af_heart` → `am_michael`/`bf_emma`/…). Optionally a **TTS provider** switch (kokoro↔piper), but Kokoro is the reliable default and VoidAI is NOT the montage TTS provider — so v1 = **Kokoro voice selection**; TTS-provider switching is a thin add via `tts_selector` if wanted.

### 8.2 Touch points (mirror §3, minus the blocking shim work)

**(V-A) Project schema** — extend the `set_project_overrides()` block (§3A, already being added for image) with:
```json
"tts_voice":    "am_michael",   // Kokoro voice id; null/absent = af_heart default
"tts_provider": "kokoro",       // optional; null/absent = kokoro (pipeline default)
"tts_model":    "kokoro"        // optional; opaque passthrough
```
Same `OM_OVERRIDE_PY` mechanism — **one route, one script, both axes.** No second write path.

**(V-B) Narration/asset-director directive** — at assets-stage start, after reading `project.json` (the read-back the image directive already mandates), if `tts_voice` is set, pass it (as `voice` **and/or** `voice_id` — the shim alias fix makes either work) on the narration call. Same hard-override-then-fallback-and-log semantics as image. Lives in the **new `skills/creative/voice-provider-usage.md`**.
- **⚠️ CORRECTION (ASAGI): propagate to 3 asset-directors, not 1.** No `asset-director.md` references `skills/creative/*` today (they're only catalogued in `skills/INDEX.md` — passive, unread by the stage). The three pipelines that expose `tts_selector`/`image_selector` in their assets stage each have their **own** asset-director: `explainer/`, `animation/`, `cinematic/`. The directive-reference line must be added to **all three** (+ the MVP asset path) or the override silently no-ops on the pipelines it's not wired into. Same fix applies to the image directive (§3B / §5.1) — 3 files, not 1.

**(V-C) Backlot UI** — a **Kokoro-voice dropdown** in the project panel (next to the image provider/model dropdowns from §3C):
- **⚠️ CORRECTION (ASAGI): NO new endpoint, NO live probe — reuse existing.** NeuroClaw already implements this in production: `src/audio/voices.ts::listKokoroVoices()` does `GET {KOKORO_BASE_URL}/audio/voices` (Bearer, parses `{voices:[{id,name}]}`), wired to **`GET /api/audio/voices?provider=kokoro`** (`routes.ts:6270-6288`). The Backlot voice dropdown consumes this existing endpoint directly. Path is `/audio/voices` (confirmed), not `/voices`. Drop the proposed `/api/studio/tts-voices`.
- On change → same `POST /api/openmontage/projects/:id/overrides` route (§3C), now accepting `tts_voice`. Validate against the voice list from `/api/audio/voices` (allowlist), not a regex.

**(V-D) Telemetry** — **nothing to build (confirmed).** `kokoro_tts` sets `data.voice` once before the retry loop and returns it from the single success-return point (reached on first try or after transient retry) — so success never returns without the applied voice. The "honored?" check is a direct compare of requested `tts_voice` vs returned `voice`. No equivalent of the image `provider_override_honored` flag needed.

### 8.3 Why voice is a small rider, not a second project
No shim to write, no selector to fix (direct-call path), no new telemetry, native `voice` result field. v1 voice = **project field + one directive skill + one Backlot dropdown + one tiny `/api/studio/tts-voices` endpoint.** It reuses the image axis's `set_project_overrides()`/`OM_OVERRIDE_PY`/overrides-route wholesale.

# KIE AI + fal Integration — Shared Async-Media-Job Primitive — Spec

**Date:** 2026-07-12 (v2 — fal folded in 2026-07-12)
**Author:** Oracle
**Status:** REVIEWED (ASAGI, 2026-07-12) — KIE corrections folded in; fal delta pending ASAGI re-review
**Branch (planned):** `feat/media-jobs-kie-fal` (off clean main base — NOT off the stacked fix branches)

---

## 0. TL;DR

Two providers, **one shared async-media-job primitive** with two thin adapters.

**KIE AI** (`api.kie.ai`) is **one key, two distinct API surfaces**:
1. **Surface A — Chat models** (synchronous): GPT 5.x, Claude Opus/Sonnet 4.5–5, Gemini 2.5/3.x, Grok 4.x, Codex. Per-model HTTP path, Bearer auth.
2. **Surface B — Media generation** (async task/poll): Image (Nano Banana Pro, Seedream 5, Flux-2, GPT Image 2), Video (Veo 3.1, Kling 3.0, Runway, Seedance 2, Wan 2.7), Music (Suno, ElevenLabs). **One unified job API.**

**fal** (`queue.fal.run`) is a **media-only** async queue: FLUX family, Nano Banana 2, Kling, Veo, Seedance, Runway, Suno, ElevenLabs, etc. `Authorization: Key` auth. Same submit→poll→result-URL lifecycle as KIE Surface B.

**The key architectural fact (live-verified 2026-07-12):** KIE-media and fal are the **same primitive** — submit a job, poll a status, receive **result URLs that expire**. They differ only in auth header, submit-body shape, id/status field names, and result-URL location. So this is **one** `async-media-job` core + **two** ~30-line adapters, not two engines. The KIE spec's non-negotiable **bytes-only rule** (never persist an expiring URL) applies **identically to fal** — its `v3.fal.media` URLs expire too (confirmed live).

Pricing: KIE 30–80% below official; fal pay-per-use, cheapest FLUX/Nano-Banana tier. This is a media-tool family **plus** (KIE only) an optional chat provider. Phase it.

**Live-verification status (2026-07-12):**
- KIE key ✅ authenticates — `/api/v1/chat/credit` → `{code:200, data:742.0}` (742 credits).
- fal key ✅ authenticates + **full lifecycle proven** — submitted `fal-ai/flux/schnell` → `IN_QUEUE` → `COMPLETED` → real image at `v3b.fal.media/...jpg` (0.14s inference). URL is the expiring kind → bytes-only rule confirmed necessary.

---

## 1. Why (value)

- **Surface B is the premium-provider unlock for OpenMontage.** Veo 3.1, Kling 3.0, Runway, Seedance, Nano Banana Pro, Seedream 5 Pro, Suno, ElevenLabs — the exact Tier 1/Tier 2 providers the video studio's scorer wants — all behind **one** key instead of 8 separate accounts. A KIE provider shim (same `BaseTool` pattern just proven live on the render node) makes the whole premium tier available to Sachi in one wire-up.
- **Surface A complements OmniRoute/VoidAI** as another cheap brain lane (discounted Claude/GPT/Gemini/Grok), with real per-call `creditsConsumed` telemetry.
- **Cost visibility** — every response carries `creditsConsumed`; a usage panel drops in next to Grok/OpenRouter/VoidAI.

---

## 2. Confirmed API contracts (pulled live from docs 2026-07-12)

### Surface B — Unified media job API (PRIMARY)
```
CREATE:  POST https://api.kie.ai/api/v1/jobs/createTask
  Headers: Authorization: Bearer <KEY>, Content-Type: application/json
  Body:    { "model":"google/nano-banana",
             "callBackUrl": "<optional webhook>",
             "input": { "prompt":"...", "aspect_ratio":"1:1", "output_format":"png" } }
  → 200 { "code":200, "msg":"success", "data":{ "taskId":"task_..." } }

POLL:    GET https://api.kie.ai/api/v1/jobs/recordInfo?taskId=<taskId>
  → 200 { "code":..., "data":{
            "state":"waiting|queuing|generating|success|fail",
            "resultJson":"{\"resultUrls\":[\"https://...\"]}",   // STRINGIFIED JSON
            "failCode":"", "failMsg":"", "progress":45,
            "creditsConsumed":50, "costTime":15000 } }
```
- **HTTP 200 on create ≠ done.** Must poll `recordInfo` (or use callback) until `state=success|fail`.
- `resultJson` is a **stringified** JSON blob — parse twice: `JSON.parse(data.resultJson).resultUrls`.
- **Result URLs expire in 24h** → download + persist to MinIO/workspace immediately.
- Poll guidance: exponential backoff from 2–3s; hard timeout 10–15 min.
- This one endpoint pair works for **every** Market model (image/video/music). Single primitive.

### fal — Unified media queue API (co-provider of the shared primitive) — LIVE-VERIFIED
```
SUBMIT:  POST https://queue.fal.run/{model}          e.g. fal-ai/flux/schnell
  Headers: Authorization: Key <KEY>, Content-Type: application/json
  Body:    { <raw model input> }   e.g. { "prompt":"...", "num_images":1 }
  → 200 { "request_id":"019f...", "status":"IN_QUEUE",
          "response_url":"https://queue.fal.run/{model}/requests/{id}",
          "status_url":".../status", "cancel_url":".../cancel" }

POLL:    GET {status_url}   (i.e. .../requests/{id}/status)
  Headers: Authorization: Key <KEY>
  → { "status":"IN_QUEUE|IN_PROGRESS|COMPLETED", "queue_position":n, "logs":[...],
      "metrics":{"inference_time":s}, "error":?, "error_type":? }

RESULT:  GET {response_url}   (i.e. .../requests/{id})   — only once COMPLETED
  → model-specific: image → { "images":[{"url":"https://v3.fal.media/...","width","height","content_type"}] }
                    video → { "video":{"url":...} }      audio → { "audio":{"url":...} } / "audio_url"
```
- **Auth header is `Key`, not `Bearer`** — the one hard-difference in the adapter.
- Submit body is the **raw input object**, NOT wrapped in `{model,input}` (KIE wraps; fal doesn't). Model lives in the **URL path**.
- Status/result are **two different URLs** returned in the submit response (KIE reuses one `recordInfo?taskId=`). Adapter stores `status_url`+`response_url` from submit.
- Result JSON is **not** double-stringified (KIE's `resultJson` is; fal's is a normal object).
- **`v3.fal.media` URLs expire** (media-expiration settings) → **same bytes-only download rule as KIE.**
- Reliability: queue never drops; auto-retries failed runners up to 10×. Concurrency limits per account (429-class) — backoff still prudent. Optional `X-Fal-No-Retry`, `webhook_url` (`?fal_webhook=`) supported but Phase 1 uses polling.

### Surface A — Chat completions (per-model path)
```
POST https://api.kie.ai/{model-path}/v1/chat/completions
  e.g. .../gemini-3-5-flash-openai/v1/chat/completions
  Headers: Authorization: Bearer <KEY>
  Body: OpenAI-style { messages, tools?, stream?, ... }
```
- **⚠️ GOTCHA (must live-verify):** the docs' own `gemini-3-5-flash-openai` example returns a **Gemini-native** envelope (`candidates[].content.parts[]`, `finishReason`, `usageMetadata`), **not** OpenAI `choices[].message`. Either a docs copy-paste error or a real per-family divergence. **We cannot assume OpenAI-shape.** First build step for Surface A is a live envelope probe per model family.
- Media in messages uses a **unified structure**: always `{"type":"image_url","image_url":{"url":...}}` even for video/audio/PDF.
- Model lives in the **URL path**, not the request body — awkward for our single-baseURL OpenAI SDK client (see §4 risk).

### Legacy dedicated APIs (secondary, NOT the primary path)
Older families have bespoke endpoints (`/api/v1/gpt4o-image/generate`, `/veo3-api/...`, `/suno-api/...`) with their own generate+detail pairs. **Prefer the unified `/jobs/createTask` Market path** where the model is available there; only fall back to a dedicated API if a needed model isn't on the Market surface.

### Account/limits
- Rate limit: 20 create-requests / 10s → HTTP 429 (rejected, not queued). Backoff required.
- Media retention 14d; result URLs 24h.
- `code:401 {"msg":"You do not have access permissions"}` on bad/missing auth header.

---

## 3. Scope — phased

### Phase 0 — Prereq (BLOCKER)
- **KIE API key provisioned into the broker** as `SHARED_KIE_API_KEY`. No live verification (and no build sign-off) is possible without it. 80 free credits cover all Phase-1/2 verification.

### Phase 1 — Shared media-job primitive + two image tools (highest value, lowest risk)
- `src/infra/media-jobs.ts` — the **provider-agnostic** async primitive:
  - `runMediaJob(adapter, model, input, {secrets, timeoutMs, backoff})` → **always returns bytes** (downloads result URL(s) + returns base64/local path). **Never returns a raw provider URL.**
  - Core owns: submit→poll loop, exponential backoff + jitter, hard timeout cap (image ≤ ~90s; longer → Phase 3 job queue), terminal-state normalization (`success/COMPLETED` vs `fail/error`), immediate URL download, broker-key injection.
  - **🔧 CORE RULE (ASAGI delta #1 — interface leak):** on terminal `success`, the core **ALWAYS re-fetches `resultUrl`** to obtain the result — it does NOT assume the poll response carries it. This is required for fal (its `COMPLETED` status body has no result; needs a 2nd GET to `response_url`) and harmless for KIE (adapter sets `resultUrl === statusUrl` → one redundant GET on the same `recordInfo` payload). Making this an explicit core rule prevents the first engineer from silently special-casing fal.
  - **`MediaJobAdapter` interface** (the only per-provider surface):
    ```
    { authHeader(key): string          // "Bearer <k>"  |  "Key <k>"
      submit(model, input): {submitUrl, body}         // KIE: createTask+{model,input,callBackUrl}; fal: queue.fal.run/{model}+raw
      parseSubmit(resp): {statusUrl, resultUrl}        // KIE: resultUrl===statusUrl (recordInfo); fal: status_url + response_url
      pollState(statusResp): 'pending'|'success'|'fail'   // KIE data.state; fal status
      extractUrls(resultResp, kind): string[]          // kind∈{image,video,audio}; KIE JSON.parse(resultJson).resultUrls; fal images[].url|video.url|audio.url|audio_url
      retryHint(resp): {retryAfterMs?, kind:'rate'|'concurrency'|'none'}   // ASAGI #2: KIE 429=rate(short); fal 429=concurrency(long, key off queue_position)
      errorMsg(resp): string }
    ```
  - **ASAGI delta #2 — backoff is per-adapter-classified, not one curve:** KIE's 429 is a *rate* limit (short retry curve); fal's is a *concurrency* cap (longer/adaptive, ideally keyed off `queue_position` from the poll — free signal). The `retryHint()` hook is in the interface from day one so this doesn't get retrofitted after the first production concurrency-429.
  - **ASAGI delta #3 — `extractUrls` takes a `kind` param** so fal can discriminate its four result shapes (`images[]` / `video` / `audio` / `audio_url`). Moot for Phase 1 (image-only, `kind='image'`) but the signature carries it now so Phase 3 video/music doesn't require an interface change. **Also (Phase 3 flag):** fal's raw/unwrapped submit body means each model may expect a *different* input schema — the "model-selectable, just swap the string" framing is optimistic; non-flux models need a per-model input allowlist/validator before they're exposed (Phase 1 pins `flux/schnell` so this is deferred, not hit).
  - `src/infra/media-adapters/kie.ts` + `src/infra/media-adapters/fal.ts` — ~30 lines each.
- **Two image tools**, both peers of `abacus_image`/`voidai_image`, registered in the unified registry (all 3 adapters):
  - `kie_image` — default model `google/nano-banana`, model-selectable.
  - `fal_image` — default model `fal-ai/flux/schnell`, model-selectable (flux/dev, nano-banana-2, etc.).
- **🔒 NON-NEGOTIABLE (ASAGI finding 4 — silent-corruption bug) — applies to BOTH tools:** the handler MUST call `deliverAndArchive`/`send_image_to_user` with **`base64`, never `url`**. Reason: `send_image_to_user` (registry.ts:984-994) persists a raw `url:` **verbatim** into the saved chat markdown with no download — so a URL-passthrough path renders fine same-turn (passes live-verify) then silently 404s in the transcript ~24h later when the provider URL expires. `abacus_image` takes exactly this URL-passthrough branch when `base64` is falsy; `kie_image` **and `fal_image`** must not. **Both KIE (24h) and fal (`v3.fal.media` expiry) URLs are the expiring kind — confirmed live.** Bytes-only, enforced — the primitive returns bytes so the tool literally cannot pass a URL.
- **Live-verify** end-to-end for BOTH: submit → poll → real image bytes → base64 delivery. (fal's full lifecycle already proven live in §0; the primitive just wraps it.)

### Phase 2 — Chat provider `provider='kie'`
- **⚠️ ASAGI finding 1 — resolve BEFORE writing any P2 code (this is a "which file does it live in" fork, not an impl detail):** `resolveProviderClient` (alfred.ts:277) returns ONE memoized singleton per provider, keyed on apiKey, with `baseURL` **baked in at construction**; model is chosen afterward and passed only in the body. KIE chat needs baseURL to vary **with the model** — which that switch structurally cannot express. So a `case 'kie':` arm is only valid IF a **unified base URL exists**.
  - **Probe this in parallel with Phase 1** (cheap curl vs 80 free credits). Two outcomes:
    - **Unified base exists** → normal `resolveProviderClient` case-arm (Venice/OmniRoute template: config block + dropdown + model catalog; `migrateDeprecatedProviders` NOT touched).
    - **Per-model paths only** → KIE chat CANNOT live in `resolveProviderClient`. It joins the dedicated-branch list (like anthropic/codex/mcp, handled in `chatStream()` and never reaching the switch) with a bespoke per-request client, or an LRU keyed on **model** not a bare singleton.
- **Envelope probe:** live-test `gemini-*-openai`, `gpt-5-*`, `claude-*` for actual response shape (docs show Gemini-native `candidates[]` for an "openai" model — do NOT trust docs).
  - OpenAI-shaped → drop-in. Native → thin per-family translator, or restrict P2 to OpenAI-shaped families.
  - **Bake a RUNTIME shape-guard into the client wrapper** (`'choices' in body` vs `'candidates' in body` → translate/throw), not just a one-time probe. KIE self-documents lower stability; a family that's OpenAI-shaped today can regress silently. Probe proves it once; the guard catches it forever.

### Phase 3 — Video + music tools (OpenMontage tier)
- `kie_video` / `fal_video` (Veo 3.1 / Kling 3.0 / Runway / Seedance) and `kie_music` / `fal_music` (Suno / ElevenLabs) — **same shared primitive + adapters**, longer polls → route through the job queue, NOT a blocking call. Because the primitive is provider-agnostic, adding fal's video/music is just re-using the `fal` adapter with a different model id + the queued execution path — no new engine.
- **⚠️ ASAGI finding 2 — "route through the existing job queue" is NEW work, not reuse:**
  - `job_queue.type` is a hardwired SQLite `CHECK` constraint (db.ts:465/1482) + a hardwired `switch` with `default: throw` (job-worker.ts:143). Adding `kie_video`/`kie_music` needs: a new type string, a **full-table-recreation migration** (mirror the v2→v3 at db.ts:1453 — whose own comment documents a guard-check bug that silently broke the prior migration and crashed the agent loop; do NOT repeat it), a new `_runKieMediaJob` handler, and a typed payload.
  - **No generic "deliver an async result back to the conversation that asked" path exists.** Only precedent is `_runTtsJob` (job-worker.ts:420+) — Discord-only (`postAudioToChannel`, keyed off `TtsPayload.discordContext`). Dashboard-only sessions have NO push-when-done path today. Phase 3 must **design the fan-out** (Discord via TTS-style call; dashboard via event-bus/SSE) and capture "where to deliver" in the KIE job payload **at enqueue time**.
- **⚠️ ASAGI finding 3 — render-node timeout collision (verify BEFORE scoping P3):** the OpenMontage `BaseTool` shim is Python on the render node, driven over `execRemoteWithSecrets` (SSH). The one live shim (`voidai_image.py`) is `execution_mode = SYNC` — one blocking HTTP call in one SSH-exec'd process. But `execRemoteWithSecrets` hardcodes `MAX_TIMEOUT_MS = 9*60_000` ("SSH exec ceiling is 10m; stay under it", render-node-exec.ts:36). A KIE-video shim in the SYNC pattern **cannot poll past 9 min** — it gets killed mid-Veo-render. Resolution: either the Python shim backgrounds the poll and returns early (needs an `ExecutionMode.ASYNC`/poll-status variant — `base_tool.py` is NOT vendored in this repo, only referenced, so **check the render node** before scoping), or raise the exec ceiling for this one caller. Neither the OpenMontage spec nor this one had surfaced this — it's a real blocker.

### Phase 4 — Usage panel (optional)
- Aggregate `creditsConsumed` (per-call) + the account credits endpoint (`common-api/get-account-credits`) → `src/infra/kie-usage.ts` + dashboard panel next to Grok/OpenRouter/VoidAI.

---

## 4. Risks / gotchas

1. **Chat envelope uncertainty (HIGH).** Docs show a Gemini-native envelope for an "(openai)" model. If we wire `provider='kie'` assuming OpenAI-shape and it's native, every chat turn breaks. **Mitigation:** Phase 2 starts with a live probe; the provider is not merged until the real envelope is confirmed. Phase 1 (media) is independent of this and can ship first.
2. **Model-in-path vs single-baseURL client (MED).** Our OpenAI SDK client assumes one baseURL + model-in-body. KIE puts model in the path. **Mitigation:** either construct a per-call baseURL (`.../{model}/v1`) in the KIE client, or confirm a unified endpoint exists (the Claude Code guide implies an Anthropic-compatible base — verify). Resolve in Phase 2.
3. **Async ≠ our sync image tools (MED).** `abacus_image`/`voidai_image` block until done; KIE media must poll. **Mitigation:** the `kie-jobs` primitive blocks up to a cap for images (fast), but video/music (minutes) route through the job queue. Don't block a turn on a 10-min Veo render.
4. **Result URLs expire 24h (MED).** Download-and-persist immediately in the primitive; never hand a raw KIE URL downstream as durable.
5. **429 no-queue (LOW).** 20/10s; exponential backoff + jitter in the primitive.
6. **Stability caveat (LOW).** KIE self-documents lower stability than official providers. Fine for media/BG; keep it OUT of critical user-facing chat defaults until proven.
7. **Branch hygiene.** Current tree has entangled uncommitted WIP (capability-regen, minio/routes) + I'm on a stacked fix branch. Build `feat/kie-ai-provider` off a clean base; stage surgically.

---

## 5. Open questions (for ASAGI)

1. Chat envelope: confirm whether ANY unified base URL exists (vs strictly per-model paths) — changes the client design materially.
2. Phase priority: is the **media/OpenMontage** value (Surface B) the real intent, making Surface A optional? (Oracle's read: yes — lead with media.)
3. Job-queue routing threshold: at what expected duration do we force job-queue vs inline-poll? (proposed: images inline ≤ ~90s cap; video/music always queued.)
4. Do we want the KIE media tools as **standalone NeuroClaw tools** AND an **OpenMontage shim**, or only the shim? (Oracle's read: both — the tools are useful outside the studio.)

---

## 6. Non-goals
- Not replacing VoidAI/Venice/Abacus image lanes — KIE is additive (premium + fallback).
- Not wiring the legacy dedicated APIs where the Market unified path covers the model.
- Not making KIE a default user-facing chat provider until stability + envelope are proven.

---

## 7. Build order (revised per ASAGI; fal folded in)
Phase 0 (keys — **both live-verified ✅**) → **Phase 1 (shared `media-jobs` primitive + `kie` & `fal` adapters + `kie_image` & `fal_image`, bytes-only, live-verified) — run the two gating probes IN PARALLEL (KIE only):** (i) does a **unified KIE chat base URL** exist? (ii) render-node **async execution mode** — check `base_tool.py` on the node. Both are "which file does the work live in" questions that must be answered before P2/P3 start, not discovered mid-build → Phase 2 (**KIE** chat: provider case-arm OR dedicated branch, per probe i; + runtime shape-guard — fal has NO chat surface, N/A) → Phase 3 (video/music job-queue type + migration + delivery fan-out + shim per probe ii; both providers via shared primitive) → Phase 4 (usage panel: KIE `creditsConsumed` + fal account balance).
Media (P1/P3) does not depend on chat (P2).

**ASAGI delta #4 — branch sequencing (explicit, not hand-wavy):** the tree is NOT clean right now (`registry.ts`, `db.ts`, `alfred.ts` + others carry entangled WIP — capability-regen, minio/routes — and `registry.ts` is exactly what tool-registration touches). The new-file core (`media-jobs.ts` + the two adapters) is fully isolated and commits clean. The ONE entanglement point is registering `kie_image`/`fal_image` in `registry.ts`. Procedure: (a) branch preserving the working tree; (b) write all new files; (c) stage the new files fully; (d) **hunk-select only my tool-registration hunks** out of `registry.ts` via `git add -p`, verifying 0 WIP lines leak (same discipline used for the OmniRoute `routes.ts` and attribution `routes.ts` commits this session); (e) leave all WIP hunks untouched in the tree.

**Gate:** do NOT start P2 or P3 until probes (i) and (ii) are answered. Phase 1 (both image tools) is unblocked NOW — keys verified, fal lifecycle proven, primitive design fixed.

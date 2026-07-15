# OpenArt MCP — media provider (generate + edit) wired into Studio

**Status:** REVISED v2 — ASAGI-reviewed, corrections folded, BUILD-READY
**Author:** Oracle
**Date:** 2026-07-14
**Depends on:** OAuth already cleared this session — `SHARED_OPENART_REFRESH_TOKEN` stored in broker (client `5wUuGDLn4m9MMNwh4FJU`), 16-tool surface enumerated, live E2E gen verified (nano-banana-2-lite → real JPEG).

---

## 1. Goal

Integrate **OpenArt** as a native media provider that spans **both image generation and image editing**, wired into the Studio **Generate** and **Edit** tabs, with **every generated/edited image routed to the gallery** (the explicit user requirement).

## 2. The load-bearing architecture facts (all grounded in live probes)

Unlike KIE/fal/Venice (REST), **OpenArt is MCP-only**:

- **Endpoint:** `https://mcp.openart.ai/mcp` — Streamable HTTP MCP, **OAuth 2.1 Bearer** (`Authorization: Bearer <access>`). No REST image endpoint exists.
- **16 tools.** The ones this integration uses:
  | Tool | Role |
  |------|------|
  | `openart_model_list` | discover model ids + modes (`text2image` / `image2image`) |
  | `openart_model_form_get(model, mode)` | JSON-schema of the params for that model+mode |
  | `openart_generate_image({model, mode, params, projectId?})` | submit async → `{ historyId }` (status PENDING; **not ready**) |
  | `openart_creation_wait({historyId, timeoutSeconds})` | poll → `COMPLETED` (with `resources[]`) / `FAILED` / `STILL_RUNNING` (loop) |
  | `openart_upload_sign({mediaType, size, contentType})` | presigned PUT for a reference image (edit path) → `signURL` + `visualReference` |
- **Result shape** (from the live gen): `creation_wait` → `{ status:'COMPLETED', resources:[{ url, thumbnailUrl, metadata:{width,height,format} }] }`. **Result is a URL, not a base64 block.**
- **Edit = a mode, not a tool.** `image2image` = same `openart_generate_image` with `mode:'image2image'` + a reference image passed as `params.visualReferences:[visualReference]`. The reference must first be uploaded via the presigned-PUT dance (`upload_sign` → PUT bytes → use the returned `visualReference`).

### What already exists (≈90% of plumbing)
- `src/mcp/mcp-client.ts` — Streamable HTTP transport, **arbitrary `headers` (Bearer) support**, 420s call timeout, stale-session evict+reconnect. Connection cache is keyed by header signature, so a rotated token → new cache key (old evicted). **No changes needed.**
- `deliverAndArchive()` (registry.ts) — the gallery chokepoint. Fires `archiveGeneratedImage` → Supabase `agent-images` + gallery, even with `agentId:null` (Studio path). **Bytes-in, gallery-out.**
- `resolveImageInput(raw, ctx, format)` — resolves upload-id / local path / data-URI / https to a normalized image (used by the edit input path).
- Broker: `getStorage()` live read/write; `initBrokerStorage()` **runs at server boot** (server.ts:642) so the token manager works in-process.

### The two auth rules that dictate the token-manager design (learned the hard way this session)
1. **Refresh tokens rotate on every use** — each refresh mints a new RT and kills the old.
2. **OAuth 2.1 reuse-detection** — presenting a *stale* RT revokes the **entire token family**. (This is what burned the family during verification.)
→ The token manager MUST: (a) hold a **single-flight lock** around refresh so two callers never present the same RT concurrently, and (b) **write the rotated RT back to the broker immediately** on every refresh.

### ⚠️ Session-narrative correction (important for the build)
The earlier claim *"broker `update()` silently no-ops — adapter bug"* is **wrong**. `SecretStorage.update(name, opts)` takes `{ value }` (storage.ts:93). The failed script called `update(name, valueString)` → `opts.value` was `undefined` → nothing written. **It was a call-signature bug, not a broker bug.** The token manager will use `update(name, { value })` (atomic) for write-back — `delete`+`create` is unnecessary.

## 3. Gallery routing (the explicit requirement)

OpenArt returns a **URL**, so this is the **KIE/fal bytes-only pattern**, not the `deliverMcpImage` base64-block pattern:

```
creation_wait → resources[].url
  → fetch(url) → Buffer → base64
  → deliverAndArchive({ base64, mime_type, alt }, ctx, { source:'openart_image', prompt })
      → send_image_to_user (inline)  AND  archiveGeneratedImage → Supabase agent-images → Gallery
  → return { ok, urls: [served archive url] }
```

Every generate **and** edit result flows through `deliverAndArchive` → **gallery routing is automatic and identical to KIE/fal.** No new gallery code.

## 4. Components to build

**A. `src/infra/openart-auth.ts` — OAuth token manager**
- `getOpenArtAccessToken(): Promise<string>` — returns a cached access token; refreshes on demand.
- In-memory cache: `{ accessToken, expiresAt }`. Refresh when `now > expiresAt - 60s`.
- **Single-flight**: a module-level `Promise` guard — concurrent callers await the one in-flight refresh (never two RT presentations at once).
- Refresh: `POST https://openart.ai/suite/api/auth/oauth/token` `grant_type=refresh_token&refresh_token=<RT>&client_id=5wUuGDLn4m9MMNwh4FJU` → `{ access_token, expires_in, refresh_token }`.
- **Write-back**: on every successful refresh, `getStorage().update('SHARED_OPENART_REFRESH_TOKEN', { value: newRT })` **before** returning the access token. If write-back fails → throw (do NOT hand out an access token whose RT wasn't persisted; the next refresh would present a stale RT and nuke the family).
- Reads the current RT from `getStorage().getValue('SHARED_OPENART_REFRESH_TOKEN')` at refresh time (live, because it rotates — never a boot-time env snapshot).
- `openartConfigured(): boolean` — is there a stored RT.

**B. `src/infra/openart-client.ts` — MCP flow wrapper**
- `openartCall(tool, input)` → `callTool(MCP_URL, tool, input, { Authorization: 'Bearer ' + accessToken }, 'http')`, with **one 401-retry**: on auth error, force one refresh + retry (covers the cache-miss/expired-mid-call window).
- `runOpenArtImage({ prompt, model, mode, params, referenceBytes? })`:
  1. (edit only) `uploadReference(bytes, mime)` → `upload_sign` → PUT → `visualReference`.
  2. `generate_image({ model, mode, params:{ prompt, ...params, ...(ref?{visualReferences:[ref]}:{}) } })` → `historyId`.
  3. Loop `creation_wait({ historyId, timeoutSeconds: 45 })` until `COMPLETED`/`FAILED`; `STILL_RUNNING` → re-wait; hard ceiling (e.g. 6 iterations ≈ 4.5 min) then error.
  4. Return `resources[].url`.

**C. `openart_image` registered tool** (one tool, `operation: generate|edit` — the KIE/fal precedent)
- `operation:'generate'` → `mode:'text2image'`; `operation:'edit'` → `mode:'image2image'` (requires `input_image`).
- Edit input: `resolveImageInput(input_image, ctx, 'data-url')` → decode to Buffer → pass as `referenceBytes`.
- For each result URL: fetch → base64 → `deliverAndArchive(... source:'openart_image' ...)` → collect served urls.
- Returns `{ ok, model, operation, urls }` — the exact shape `/api/studio/gen` + `/edit` already parse.
- `default` model: `nano-banana-2-lite` (verified working, cheapest).

**D. `config.openart` getter** — `{ mcpUrl, clientId, tokenUrl, enabled }`. `enabled` = broker has `SHARED_OPENART_REFRESH_TOKEN` (checked once at boot, cached). `clientId`/urls are non-secret constants (env-overridable).

**E. Studio wiring (routes.ts)**
- **Generate:** add `{ id:'openart_image', label:'OpenArt', tier:1, models:[…image gen ids…], mode:'generate', ... }` to `STUDIO_IMAGE_PROVIDERS`; `isStudioProviderHealthy` case → `config.openart.enabled`; toolArgs branch → `{ operation:'generate', model, prompt, aspect_ratio }`.
- **Edit:** add `{ id:'openart_image', label:'OpenArt', tier:1, models:[…image2image ids…], ... }` to `STUDIO_EDIT_PROVIDERS`; toolArgs branch → `{ operation:'edit', prompt, input_image, model }`.
- The `/gen` + `/edit` dispatch and result-URL parsing are **unchanged** (generic).

**F. Model catalog** — capture the real `model_list` (image-capable ids + which support image2image) during live-verify; seed a `STATIC_OPENART_IMAGE_MODELS` / `STATIC_OPENART_EDIT_MODELS` constant (like KIE/fal statics). Optional live `modelsSource:'openart'` fetch is a nice-to-have, not required for v1.

## 5. Build order
1. Token manager (A) + `config.openart` (D).
2. **Live-verify the token manager** via one clean refresh (this also captures `model_list` + `model_form_get` params shape + account) — the pristine RT stored 19:00 is consumed exactly once here.
3. MCP flow wrapper (B).
4. `openart_image` tool (C) + schemas.
5. Studio manifests + dispatch branches (E) + static model lists (F).
6. Live-verify: generate through `/api/studio/gen` → **confirm a gallery row appears**; edit through `/api/studio/edit` → gallery row.
7. tsc + `build:dashboard`; commit on isolated branch.

## 6. Risks / open questions for ASAGI
- **Q1 — Access-token cache scope.** In-memory per-process is fine for the single dashboard process; but the token manager reads/writes a *shared* broker RT. If a second process (CLI/backbone) ever refreshes concurrently, single-flight only protects within a process. Cross-process is a theoretical race (two processes both refresh, one write-back loses, next refresh nukes the family). **Mitigation:** dashboard is the only caller of `openart_image`; document it, don't over-engineer a distributed lock. Agree?
- **Q2 — Edit params field name.** The reference goes in `params.visualReferences` per `upload_sign` docs, but the exact `prompt` field name per model comes from `model_form_get`. Plan: capture the real form schema at build-time for the default model and map `prompt`→that field; fall back to `prompt`. Acceptable, or should the tool always call `model_form_get` first (extra round-trip)?
- **Q3 — Overlap.** Gen catalog (nano-banana, seedream, gpt-image) overlaps KIE/fal/VoidAI heavily; genuine additive value is the **image2image edit models** + subscription-credit cost model. Confirm we still want the gen side surfaced (my call: yes — consistency + it's cheap to add).
- **Q4 — Credit exhaustion UX.** OpenArt is subscription-credit (Essential, 4000). On credit-exhausted, `generate_image`/`creation_wait` will error — tool should surface it cleanly (like fal's "Exhausted balance"), not phantom-fail. Add an `openart_account_get`-backed note in the manifest? (my call: surface the error, skip a live balance probe in the health check to keep it fast.)
- **Q5 — Reuse-detection blast radius.** If write-back ever fails mid-refresh, the integration self-disables until re-auth. Should the token manager, on a detected family-revocation (`invalid_grant`), emit a `notify_user` so the human knows to re-run the one-time sign-in? (my call: yes — actionable, and it's the only failure that needs a human.)

---

## 7. ASAGI review — corrections folded (v2, BUILD-READY)

**Verified correct:** broker `update(name,{value})` is a live disk read/write (not env snapshot) ✓; one-tool-both-manifests matches voidai/kie/fal precedent, and the edit dispatch fallback branch (routes.ts:1874) is ALREADY `{operation:'edit',prompt,input_image,model}` → openart needs **zero** new edit-toolArgs code, just an array entry ✓; 401 propagates as `StreamableHTTPError(401)` unwrapped ✓.

### 🔴 First-render bugs — fix BEFORE build
1. **`resolveImageInput(..,'data-url')` returns raw https URL unchanged when input is a URL** (image-input.ts:120) — Studio Edit input is virtually always an https gallery URL. "decode to Buffer" crashes. **Fix:** in the edit path, branch `value.startsWith('data:')` → decode base64; else `fetch(value)` → bytes — mirror `stageImageToTemp()` (routes.ts:1761).
2. **`StudioProviderMeta.requiresSession` is non-optional** (routes.ts:1360) — include `requiresSession:false` in the manifest entry or tsc fails.
3. **401 retry must match `(err as any)?.code === 401`** specifically, not a vague auth-string match.

### 🟡 Missed seams — build-in
1. **`config.openart.enabled` = its own async prime**, NOT a `process.env` snapshot. Add `primeOpenArtConfigured()` = `await getStorage().getValue('SHARED_OPENART_REFRESH_TOKEN')` → cache boolean; hook into the same fire-and-forget `.then()` chain off `initBrokerStorage()` in server.ts:642. **`openartConfigured()` is the single source of truth**; `config.openart.enabled` delegates to it. (Cold-boot brief-unhealthy window is tolerated by kie/fal too.)
2. **Do NOT add `SHARED_OPENART_REFRESH_TOKEN` to `SECRET_REGISTRY`** (bootstrap.ts) — that table snapshots to `process.env`, reintroducing the stale-env path for a value that MUST be read live. Add an explicit code comment at the config getter warning against it.
3. **mcp-client.ts connection cache leaks a socket per token rotation** — `connectionKey` includes header sig, but nothing evicts the OLD key on rotation, and `isStaleSession` never matches 401. **Fix:** after a successful refresh, `openart-client.ts` proactively evicts the prior Bearer key (export a small `evictConnection(url, headers, transport)` from mcp-client, or call the existing evict path). Prevents unbounded socket growth over a long-running process.
4. **Poll ceiling: cap total budget ~120–150s** (kie/fal cap at 120s) to stay clear of the 300s `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` wall (memory: Grok/image MCP timeout fix). 6×45s≈270s is in the danger zone if invoked from an agent backbone. Use `timeoutSeconds:45` × 3 iterations ≈ 135s ceiling, then surface "still generating — try again."
5. **Reuse `downloadBytes()` from media-jobs.ts:88** (fetch→sniff-mime→base64) instead of reimplementing. Export + import.
6. **Single-flight guard self-clears on rejection** — null the module-level refresh Promise in `.finally` so one transient 5xx doesn't wedge every future `getOpenArtAccessToken()` behind a rejected promise (mirror mcp-client connect() `promise.catch(...delete)`).
7. **Add a `config.studio.costMap` entry for `openart_image`** (rough flat est) so `estimateCost()` isn't 0 → the org/session USD ledger + spend-breaker call-count throttle still engage (else a runaway loop hammers OpenArt until its own credit wall).

### Q-answers (locked)
- **Q1 — cross-process race is REAL, not theoretical.** `src/index.ts` (CLI) is a *separate process* running the same tool registry; both can refresh concurrently against one shared `.env`. **Fix (cheap): compare-and-check** — after write-back, immediately re-read `getValue()`; if it ≠ what we just wrote, another process rotated concurrently → discard our access token, back off, re-refresh from the now-current RT. (Or a `proper-lockfile` on `.nc-openart-refresh.lock`.) Two-line effort for a family-nuking failure mode — do it.
- **Q2 — cache the `promptField` per (model,mode)**, captured in Component F's static step (`{id, mode, promptField}`), not just the default model. Hardcoding only the default silently breaks every other model on first selection.
- **Q3 — surface the gen side.** Agreed.
- **Q4 — add the costMap entry** (see seam 7) so the ledger doesn't under-count + call-count throttle works even with a rough $ figure.
- **Q5 — `notify_user` on `invalid_grant`/reuse-detection from the REFRESH path** (not the generic 401 retry), with a "already-notified-this-outage" guard so it fires once, not on every subsequent call.

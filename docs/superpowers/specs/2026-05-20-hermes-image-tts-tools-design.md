# Hermes Image Generation & TTS Agent Tools

**Date:** 2026-05-20
**Scope:** Add `generate_image` and `generate_speech` as agent-callable registry tools backed by the Hermes/xAI proxy.

---

## Problem

The Hermes proxy (`hermes proxy start --provider xai`) exposes xAI's full API surface — chat, image generation, TTS, video — under a single OAuth token at `http://127.0.0.1:8645/v1`. NeuroClaw only uses the chat path. Image and TTS capabilities are unused.

---

## Architecture

Three layers:

### 1. Service Layer

**`src/image/image-service.ts`** (new file; `src/image/` directory also created)

- Exports `generateImage(prompt: string, quality?: 'standard' | 'hd'): Promise<{ url: string }>`
- Uses `getHermesProxyClient().images.generate(...)` — xAI uses the standard `/v1/images/generations` path, so the OpenAI SDK works here
- `quality: 'standard'` → model `HERMES_IMAGE_MODEL` (`grok-imagine-image`, ~5–10s); `'hd'` → `HERMES_IMAGE_MODEL_HD` (`grok-imagine-image-quality`, ~10–20s)
- Model names defined as named constants at the top of the file, not hardcoded inline
- Returns `{ url: string }` — xAI returns a URL directly

**`src/audio/tts.ts`** (add hermes provider branch)

- Add `'hermes'` to `TtsProvider` union (line 17)
- `synthesizeHermes()` — raw `fetch` to `${config.hermes.proxyUrl}/tts`

  > **Verify before implementing:** The Hermes docs state xAI uses `/v1/tts`, not `/v1/audio/speech`. Confirm this against the live proxy's `/v1/models` or Hermes changelog before writing the request. If the proxy actually maps to `/v1/audio/speech` (OpenAI-compatible path), use `getHermesProxyClient().audio.speech.create()` instead of raw fetch.

- Request body (tentative, pending verification): `{ model: 'tts-1', voice: voiceId, input: text }`
- Returns `Buffer` + mime type — same shape as other TTS providers
- Voice default: `config.audio.hermes.ttsVoice` (see Config section)

**Scope boundary — db.ts gate not updated:**
`db.ts:1847` has a two-way gate that silently coerces any `tts_provider` value to `'voidai'` unless it equals `'elevenlabs'`. This is intentionally not changed in this pass. `generate_speech` is a **registry tool only** — it is not wired to agent-level `tts_provider` config. Persisting `tts_provider='hermes'` on an agent record will not work until that gate is widened in a future pass.

### 2. Audio File Serving

**`src/dashboard/routes.ts`** (add one route)

- `GET /api/audio/file/:filename` — serves files from `./tmp/audio/` with `Content-Type: audio/mpeg`
- No auth token required (URLs are UUID-based, unguessable; token-gating would break Discord playback)
- `./tmp/audio/` created on first write if absent

**File write path (in registry tool handler):**

- Generate UUID filename: `${randomUUID()}.mp3`
- Write buffer to `./tmp/audio/<uuid>.mp3`
- Return absolute URL: `${config.dashboard.publicUrl}/api/audio/file/<uuid>.mp3`

  `config.dashboard.publicUrl` resolves to `DASHBOARD_PUBLIC_URL` env var or `http://localhost:<port>` as fallback. In production Discord deployments, `DASHBOARD_PUBLIC_URL` must be set to a publicly reachable URL for audio playback to work outside the dashboard.

### 3. Registry Tools

Two new tools added to `src/tools/registry.ts` and their schemas added to `src/tools/schemas.ts`:

**`generate_image`**
```
Parameters:
  prompt:  string   — what to generate (required)
  quality: string?  — "standard" (default) | "hd"

Behavior:
  1. Call generateImage(prompt, quality)
  2. Invoke send_image_to_user tool handler directly with { url, alt: prompt },
     forwarding the same ctx object verbatim (ctx.sessionId, ctx.agentId, ctx.onMeta
     are all required for SSE delivery and message persistence)
  3. Return { url, alt: prompt }
```

**`generate_speech`**
```
Parameters:
  text:  string   — what to speak (required; capped at config.audio.maxTtsChars)
  voice: string?  — xAI voice id override (optional)

Behavior:
  1. Call synthesize({ provider: 'hermes', text, voiceId: voice })
  2. Write buffer to ./tmp/audio/<uuid>.mp3
  3. Return { audio_url: "<config.dashboard.publicUrl>/api/audio/file/<uuid>.mp3" }
```

Both tools are suppressed at spawn depth ≥ 3 (same guard as `spawn_agent`, `registry.ts:95`).

---

## Config

**`src/config.ts` — add `hermes` sub-key to `config.audio`:**

```ts
// Inside the get audio() getter, alongside voidai and elevenlabs:
hermes: {
  ttsVoice: process.env.HERMES_TTS_VOICE?.trim() || 'default',
},
```

Placement under `config.audio.hermes` is consistent with `config.audio.voidai.ttsVoice` and `config.audio.elevenlabs.defaultVoiceId`. The existing `config.hermes` getter is for proxy URL / chat model only and is not changed.

---

## Error Handling

| Scenario | Behavior |
|---|---|
| Proxy unreachable | Return `"Hermes proxy not reachable — run: hermes proxy start --provider xai"` |
| xAI non-200 response | Return HTTP status + first 240 chars of body |
| `tmp/audio/` write failure | Tool errors with filesystem message; no broken URL returned |
| Empty prompt/text | Return validation error before network call |

---

## Follow-up Tasks

Before shipping, create a tracked task for:

**Audio file cleanup cron** — `./tmp/audio/` grows unbounded. A cleanup pass (delete files older than 24h) should be scheduled via the existing `startCleanupScheduler()` pattern in `src/system/cleanup.ts`. Not in scope for this pass but must be tracked.

---

## Files Changed

| File | Change |
|---|---|
| `src/image/` | New directory |
| `src/image/image-service.ts` | New — `generateImage()` |
| `src/audio/tts.ts` | Add `'hermes'` to `TtsProvider`; add `synthesizeHermes()` |
| `src/tools/schemas.ts` | Add schemas for `generate_image` and `generate_speech` |
| `src/tools/registry.ts` | Add `generate_image` + `generate_speech` tool handlers |
| `src/dashboard/routes.ts` | Add `GET /api/audio/file/:filename` |
| `src/config.ts` | Add `config.audio.hermes.ttsVoice` |
| `.gitignore` | Add `tmp/audio/` |

---

## Out of Scope

- Video generation (async polling complexity — separate pass)
- Widening `db.ts:1847` to support `tts_provider='hermes'` on agents
- Agent-level TTS provider config wiring (`tts_provider` field)
- Audio file cleanup / TTL expiry (tracked as follow-up task)
- Transcription tool

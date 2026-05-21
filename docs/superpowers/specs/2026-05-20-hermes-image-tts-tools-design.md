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

**`src/image/image-service.ts`** (new file)

- Exports `generateImage(prompt: string, quality?: 'standard' | 'hd'): Promise<ImageResult>`
- Uses `getHermesProxyClient().images.generate(...)` — xAI uses the standard `/v1/images/generations` path, so the OpenAI SDK works here
- `quality: 'standard'` → model `grok-imagine-image` (~5–10s), `'hd'` → `grok-imagine-image-quality` (~10–20s)
- Returns `{ url: string }` — xAI returns a URL directly

**`src/audio/tts.ts`** (add hermes provider branch)

- Add `'hermes'` to `TtsProvider` union
- `synthesizeHermes()` — raw `fetch` to `${config.hermes.proxyUrl}/tts` (xAI uses `/v1/tts`, not `/v1/audio/speech`; raw fetch avoids SDK path mismatch)
- Request body: `{ model: 'tts-1', voice: voiceId, input: text }` — matches xAI TTS spec
- Returns `Buffer` + mime type, same shape as other TTS providers

### 2. Audio File Serving

**`src/dashboard/routes.ts`** (add one route)

- `GET /api/audio/file/:filename` — serves files from `./tmp/audio/` with `Content-Type: audio/mpeg`
- No auth required (URLs are UUID-based, unguessable)
- `./tmp/audio/` created on first write if absent

**File write path (in registry tool handler):**

- Generate UUID filename: `${randomUUID()}.mp3`
- Write buffer to `./tmp/audio/<uuid>.mp3`
- Return URL: `/api/audio/file/<uuid>.mp3`

### 3. Registry Tools

Two new tools added to `src/tools/registry.ts`:

**`generate_image`**
```
Parameters:
  prompt:  string   — what to generate (required)
  quality: string?  — "standard" (default) | "hd"

Behavior:
  1. Call generateImage(prompt, quality)
  2. Invoke the send_image_to_user tool handler directly with { url, alt: prompt }
     — same code path as the url-passthrough branch; emits agent_image SSE event,
       writes markdown image tag to message content, logs to hive
  3. Return { url, alt: prompt }

Availability guard: only registered when Hermes proxy config is present
  (config.hermes.proxyUrl is always set; the tool is always registered.
   If the proxy is down, the tool returns a clear error rather than silently failing)
```

**`generate_speech`**
```
Parameters:
  text:  string   — what to speak (required; capped at config.audio.maxTtsChars)
  voice: string?  — xAI voice id override (optional)

Behavior:
  1. Call synthesize({ provider: 'hermes', text, voiceId: voice })
  2. Write buffer to ./tmp/audio/<uuid>.mp3
  3. Return { audio_url: "/api/audio/file/<uuid>.mp3" }
```

Both tools are suppressed at spawn depth ≥ 3 (same guard as `spawn_agent`).

---

## Config

No new env vars needed. `config.hermes.proxyUrl` and `config.hermes.model` already exist. The TTS call uses a fixed voice default; an optional `HERMES_TTS_VOICE` env var can be added to `config.hermes` for override.

---

## Error Handling

| Scenario | Behavior |
|---|---|
| Proxy unreachable | Return `"Hermes proxy not reachable — run: hermes proxy start --provider xai"` |
| xAI non-200 response | Return HTTP status + first 240 chars of body |
| `tmp/audio/` write failure | Tool errors with filesystem message; no broken URL returned |
| Empty prompt/text | Return validation error before network call |

`tmp/audio/` is added to `.gitignore`. Audio files are not auto-cleaned in this pass.

---

## Files Changed

| File | Change |
|---|---|
| `src/image/image-service.ts` | New — `generateImage()` |
| `src/audio/tts.ts` | Add `'hermes'` provider + `synthesizeHermes()` |
| `src/dashboard/routes.ts` | Add `GET /api/audio/file/:filename` |
| `src/tools/registry.ts` | Add `generate_image` + `generate_speech` tools |
| `src/config.ts` | Optionally add `HERMES_TTS_VOICE` to `config.hermes` |
| `.gitignore` | Add `tmp/audio/` |

---

## Out of Scope

- Video generation (async polling complexity — separate pass)
- TTS provider config wiring (agents auto-using Hermes TTS based on `tts_provider` field)
- Audio file cleanup / TTL expiry
- Transcription tool

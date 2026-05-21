# Hermes Image Generation & TTS Agent Tools — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `generate_image` and `generate_speech` as agent-callable registry tools backed by the Hermes/xAI proxy.

**Architecture:** Service layer (`src/image/image-service.ts` + new hermes branch in `src/audio/tts.ts`) → audio file serving (public route in `server.ts`) → registry tools in `src/tools/registry.ts`. Each layer is independently testable via TypeScript type-checking and manual curl probes.

**Tech Stack:** TypeScript, Hono (HTTP), OpenAI SDK (image gen via `client.images.generate`), raw `fetch` (xAI TTS), Node.js `fs` (audio file writes), Zod (schemas).

---

## File Map

| File | Action |
|---|---|
| `src/image/image-service.ts` | Create — `generateImage()` service function |
| `src/audio/tts.ts` | Modify — add `'hermes'` to `TtsProvider`; add `synthesizeHermes()` |
| `src/tools/schemas.ts` | Modify — add `generateImageShape/Schema` and `generateSpeechShape/Schema` |
| `src/tools/registry.ts` | Modify — add `generate_image` and `generate_speech` tool defs + imports |
| `src/dashboard/server.ts` | Modify — add public `GET /api/audio/file/:filename` route |
| `src/config.ts` | Modify — add `config.audio.hermes.ttsVoice` |
| `.env.example` | Modify — document `HERMES_TTS_VOICE` |
| `.gitignore` | Modify — add `tmp/audio/` |

---

## Task 1: Add `config.audio.hermes` and document in `.env.example`

**Files:**
- Modify: `src/config.ts:384` (after the `deepgram` block, before the closing `maxFileMb` lines)
- Modify: `.env.example:305` (after the ElevenLabs block)

- [ ] **Step 1: Add `hermes` sub-key to `config.audio` getter**

In `src/config.ts`, inside the `get audio()` getter, add the `hermes` block after `deepgram` (after line 384, before the `maxFileMb` line):

```ts
      hermes: {
        ttsVoice: process.env.HERMES_TTS_VOICE?.trim() || 'default',
      },
```

The full `get audio()` return object should look like:
```ts
    return {
      voidai: { ... },
      elevenlabs: { ... },
      deepgram: { ... },
      hermes: {
        ttsVoice: process.env.HERMES_TTS_VOICE?.trim() || 'default',
      },
      maxFileMb:   ...,
      maxTtsChars: ...,
    };
```

- [ ] **Step 2: Document in `.env.example`**

In `.env.example`, after line 305 (`ELEVENLABS_MODEL=eleven_turbo_v2_5`), add:

```
# Hermes/xAI TTS voice. See xAI docs for available voice ids.
# HERMES_TTS_VOICE=default
```

- [ ] **Step 3: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/config.ts .env.example
git commit -m "feat(hermes): add config.audio.hermes.ttsVoice"
```

---

## Task 2: Create image service

**Files:**
- Create: `src/image/image-service.ts`

- [ ] **Step 1: Create `src/image/image-service.ts`**

```ts
import { getHermesProxyClient } from '../agent/hermes-proxy-client';

const HERMES_IMAGE_MODEL    = 'grok-imagine-image';
const HERMES_IMAGE_MODEL_HD = 'grok-imagine-image-quality';

export interface ImageResult {
  url: string;
}

export async function generateImage(
  prompt: string,
  quality: 'standard' | 'hd' = 'standard',
): Promise<ImageResult> {
  const model = quality === 'hd' ? HERMES_IMAGE_MODEL_HD : HERMES_IMAGE_MODEL;
  const response = await getHermesProxyClient().images.generate({
    prompt,
    model,
    n: 1,
  });
  const url = response.data[0]?.url;
  if (!url) throw new Error('xAI image generation returned no URL');
  return { url };
}
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/image/image-service.ts
git commit -m "feat(hermes): add image-service with generateImage()"
```

---

## Task 3: Add Hermes TTS provider to `src/audio/tts.ts`

**Files:**
- Modify: `src/audio/tts.ts`

- [ ] **Step 1: Verify which TTS path the proxy uses**

With the Hermes proxy running (`hermes proxy start --provider xai`), probe both paths:

```bash
# Path A — xAI-native
curl -s -o /dev/null -w "tts path: %{http_code}\n" \
  -X POST http://127.0.0.1:8645/v1/tts \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer hermes-proxy" \
  -d '{"input":"test","voice":"default","model":"tts-1"}'

# Path B — OpenAI-compatible
curl -s -o /dev/null -w "audio/speech path: %{http_code}\n" \
  -X POST http://127.0.0.1:8645/v1/audio/speech \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer hermes-proxy" \
  -d '{"input":"test","voice":"alloy","model":"tts-1"}'
```

- If Path A returns 200 or 400/422 (reachable, bad params): use `/v1/tts` (the implementation below).
- If Path B returns 200 or 400/422: use `getHermesProxyClient().audio.speech.create(...)` instead of raw fetch.
- If proxy is not running: the tool will error at runtime with a clear message — proceed with Path A as the default.

- [ ] **Step 2: Widen `TtsProvider` union**

In `src/audio/tts.ts`, change line 17:

```ts
// Before:
export type TtsProvider = 'voidai' | 'elevenlabs';

// After:
export type TtsProvider = 'voidai' | 'elevenlabs' | 'hermes';
```

- [ ] **Step 3: Add `synthesizeHermes` function and wire into `synthesize`**

In `src/audio/tts.ts`, add the `synthesizeHermes` function after `synthesizeElevenLabs` (before `safeReadError`):

```ts
async function synthesizeHermes(
  text:   string,
  req:    TtsRequest,
  format: NonNullable<TtsRequest['format']>,
): Promise<TtsResult> {
  const proxyUrl = config.hermes.proxyUrl;
  const voice    = req.voiceId || config.audio.hermes.ttsVoice;
  const model    = req.model   || 'tts-1';

  const res = await fetchRetry(`${proxyUrl}/tts`, {
    method:  'POST',
    headers: {
      'Authorization': 'Bearer hermes-proxy',
      'Content-Type':  'application/json',
    },
    body:      JSON.stringify({ model, voice, input: text }),
    timeoutMs: 30_000,
  });

  if (!res.ok) {
    const detail = await safeReadError(res);
    throw new Error(`tts (hermes): HTTP ${res.status} ${detail}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { buffer: buf, mimeType: FORMAT_MIME[format], provider: 'hermes', voiceId: voice, model };
}
```

> **If Step 1 confirmed Path B** (`/v1/audio/speech`): replace `synthesizeHermes` with this OpenAI-SDK version instead:
> ```ts
> async function synthesizeHermes(
>   text:   string,
>   req:    TtsRequest,
>   format: NonNullable<TtsRequest['format']>,
> ): Promise<TtsResult> {
>   const voice = req.voiceId || config.audio.hermes.ttsVoice;
>   const model = req.model   || 'tts-1';
>   const response = await getHermesProxyClient().audio.speech.create({
>     model,
>     // eslint-disable-next-line @typescript-eslint/no-explicit-any
>     voice: voice as any,
>     input: text,
>     response_format: format === 'wav' ? 'wav' : format === 'opus' ? 'opus' : 'mp3',
>   });
>   const buf = Buffer.from(await response.arrayBuffer());
>   return { buffer: buf, mimeType: FORMAT_MIME[format], provider: 'hermes', voiceId: voice, model };
> }
> ```
> And add `import { getHermesProxyClient } from '../agent/hermes-proxy-client';` to tts.ts imports.

- [ ] **Step 4: Wire `synthesizeHermes` into `synthesize`**

In `src/audio/tts.ts`, update the `synthesize` function to route `'hermes'`:

```ts
export async function synthesize(req: TtsRequest): Promise<TtsResult> {
  const text = (req.text ?? '').trim();
  if (!text) throw new Error('tts: empty text');

  const max = config.audio.maxTtsChars;
  const truncated = text.length > max ? text.slice(0, max) : text;

  const provider: TtsProvider = req.provider ?? 'voidai';
  const format = req.format ?? 'mp3';

  if (provider === 'elevenlabs') return synthesizeElevenLabs(truncated, req, format);
  if (provider === 'hermes')     return synthesizeHermes(truncated, req, format);
  return synthesizeVoidAI(truncated, req, format);
}
```

- [ ] **Step 5: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/audio/tts.ts
git commit -m "feat(hermes): add hermes TTS provider to tts.ts"
```

---

## Task 4: Add public audio file serving route

**Files:**
- Modify: `src/dashboard/server.ts:325–338` (after the uploads static handler, before `registerApiRoutes`)

- [ ] **Step 1: Add audio file route to `server.ts`**

In `src/dashboard/server.ts`, after the `/uploads/*` handler (line 337, after the closing `}`), add before `registerApiRoutes(app)`:

```ts
// Public audio file serving — no auth token (URLs are UUID-based, unguessable).
// Must be registered BEFORE registerApiRoutes to stay outside the /api/* auth middleware.
const AUDIO_TMP_DIR = path.resolve(process.cwd(), 'tmp', 'audio');
app.get('/api/audio/file/:filename', (c) => {
  const filename = c.req.param('filename');
  // Allow only <uuid>.mp3 — reject anything with path separators or unexpected chars.
  if (!/^[a-zA-Z0-9_-]+\.mp3$/.test(filename)) return c.notFound();
  const abs = path.join(AUDIO_TMP_DIR, filename);
  if (!abs.startsWith(AUDIO_TMP_DIR) || !fs.existsSync(abs)) return c.notFound();
  c.header('Content-Type', 'audio/mpeg');
  c.header('Cache-Control', 'public, max-age=3600');
  return c.body(fs.readFileSync(abs) as unknown as ReadableStream);
});
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/dashboard/server.ts
git commit -m "feat(hermes): add public GET /api/audio/file/:filename route"
```

---

## Task 5: Add schemas for new tools

**Files:**
- Modify: `src/tools/schemas.ts` (append at end of file)

- [ ] **Step 1: Append two new schema pairs to `src/tools/schemas.ts`**

At the end of the file, after the `listAttachmentsSchema` export, add:

```ts
export const generateImageShape = {
  prompt:  z.string().describe('What to generate.'),
  quality: z.enum(['standard', 'hd']).optional()
             .describe('"standard" uses grok-imagine-image (~5-10s). "hd" uses grok-imagine-image-quality (~10-20s). Defaults to standard.'),
};
export const generateImageSchema = z.object(generateImageShape);

export const generateSpeechShape = {
  text:  z.string().describe('Text to synthesize into speech.'),
  voice: z.string().optional().describe('xAI voice id override. Omit to use the default configured voice.'),
};
export const generateSpeechSchema = z.object(generateSpeechShape);
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/tools/schemas.ts
git commit -m "feat(hermes): add generateImage and generateSpeech schemas"
```

---

## Task 6: Add `generate_image` registry tool

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Add import for `generateImage` near the top of `registry.ts`**

After the existing imports (after the `import * as S from './schemas';` line), add:

```ts
import { generateImage } from '../image/image-service';
```

- [ ] **Step 2: Add a `gateHermes` helper in `registry.ts`**

After the `gateBrowser` function (around line 113), add:

```ts
function gateHermes(ctx: ToolContext): GateResult {
  const agent = ctx.agentId ? getAgentById(ctx.agentId) : null;
  if ((agent?.spawn_depth ?? 0) >= 3) {
    return { allowed: false, reason: 'hermes media tools not available at spawn depth >= 3' };
  }
  return ALLOW;
}
```

- [ ] **Step 3: Add the `generate_image` tool to the registry array**

Find the `send_image_to_user` tool definition in `registry.ts` (around line 328). Add `generate_image` immediately after it (after the closing `},` of `send_image_to_user`):

```ts
  {
    name:        'generate_image',
    description: `Generate an image using xAI Grok Imagine via the Hermes proxy and display it inline in the chat.

Use this tool when:
- The user asks you to create, draw, generate, or visualize something.
- A visual would communicate better than text.

quality "standard" (default, ~5-10s): everyday generations. quality "hd" (~10-20s): detailed or high-fidelity requests.

Requires: hermes proxy running (hermes proxy start --provider xai).`,
    schema: S.generateImageSchema,
    shape:  S.generateImageShape,
    gate:   gateHermes,
    handler: async (args, ctx) => {
      const prompt = (args.prompt ?? '').trim();
      if (!prompt) return { ok: false, error: 'prompt is required' };

      let result: { url: string };
      try {
        result = await generateImage(prompt, args.quality as 'standard' | 'hd' | undefined);
      } catch (err) {
        const msg = (err as Error).message ?? String(err);
        if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed') || msg.includes('connect ECONNREFUSED')) {
          return { ok: false, error: 'Hermes proxy not reachable — run: hermes proxy start --provider xai' };
        }
        return { ok: false, error: msg.slice(0, 240) };
      }

      // Delegate display to send_image_to_user, forwarding ctx for SSE delivery and message persistence.
      const sendTool = registry.find(t => t.name === 'send_image_to_user');
      if (!sendTool) return { ok: false, error: 'send_image_to_user tool not found in registry' };
      return sendTool.handler({ url: result.url, alt: prompt }, ctx);
    },
  },
```

> Note: `registry.find(...)` inside the handler is safe — handlers execute at runtime after the `registry` array is fully initialized.

- [ ] **Step 4: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/tools/registry.ts src/image/image-service.ts
git commit -m "feat(hermes): add generate_image registry tool"
```

---

## Task 7: Add `generate_speech` registry tool

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Add import for `synthesize` near the top of `registry.ts`**

After the `import { generateImage }` line added in Task 6, add:

```ts
import { synthesize } from '../audio/tts';
```

- [ ] **Step 2: Add the `generate_speech` tool to the registry array**

Immediately after the `generate_image` tool definition added in Task 6, add:

```ts
  {
    name:        'generate_speech',
    description: `Synthesize text into speech using xAI TTS via the Hermes proxy.

Returns a URL to the generated .mp3 file. The URL is absolute and playable in a browser or Discord client. If DASHBOARD_PUBLIC_URL is not set, the URL defaults to http://localhost:<port> and will only work from the same machine.

Requires: hermes proxy running (hermes proxy start --provider xai).`,
    schema: S.generateSpeechSchema,
    shape:  S.generateSpeechShape,
    gate:   gateHermes,
    handler: async (args, ctx) => {
      const text = (args.text ?? '').trim();
      if (!text) return { ok: false, error: 'text is required' };

      let ttsResult: Awaited<ReturnType<typeof synthesize>>;
      try {
        ttsResult = await synthesize({
          provider: 'hermes',
          text,
          voiceId: args.voice?.trim() || undefined,
        });
      } catch (err) {
        const msg = (err as Error).message ?? String(err);
        if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed') || msg.includes('proxy not reachable')) {
          return { ok: false, error: 'Hermes proxy not reachable — run: hermes proxy start --provider xai' };
        }
        return { ok: false, error: msg.slice(0, 240) };
      }

      const tmpDir  = path.resolve(process.cwd(), 'tmp', 'audio');
      fs.mkdirSync(tmpDir, { recursive: true });
      const filename = `${randomUUID()}.mp3`;
      const absPath  = path.join(tmpDir, filename);
      try {
        fs.writeFileSync(absPath, ttsResult.buffer);
      } catch (err) {
        return { ok: false, error: `Failed to write audio file: ${(err as Error).message}` };
      }

      const audioUrl = `${config.dashboard.publicUrl}/api/audio/file/${filename}`;
      logHive('generate_speech_ok', `generate_speech: ${ttsResult.buffer.length}B → ${filename}`, ctx.agentId ?? undefined, { bytes: ttsResult.buffer.length });
      return { ok: true, audio_url: audioUrl };
    },
  },
```

- [ ] **Step 3: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/tools/registry.ts
git commit -m "feat(hermes): add generate_speech registry tool"
```

---

## Task 8: Gitignore, follow-up task, final type check

**Files:**
- Modify: `.gitignore`

- [ ] **Step 1: Add `tmp/audio/` to `.gitignore`**

Append to `.gitignore`:

```
tmp/audio/
```

- [ ] **Step 2: Create the audio cleanup follow-up task in Archon**

Using the Archon MCP `manage_task` tool, create a task:

```
title: "Add audio file cleanup cron for tmp/audio/"
description: "tmp/audio/ grows unbounded as agents call generate_speech. Add a cleanup pass to startCleanupScheduler() in src/system/cleanup.ts that deletes files older than 24h from tmp/audio/. Pattern: use the existing expireTemporaryAgents() structure."
status: todo
task_order: 60
```

- [ ] **Step 3: Final type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors across the entire codebase.

- [ ] **Step 4: Commit**

```bash
git add .gitignore
git commit -m "chore: gitignore tmp/audio/ generated speech files"
```

---

## Verification

After all tasks complete, smoke-test with the Hermes proxy running:

1. **Image gen**: Ask any active agent "generate an image of a sunrise over the ocean" — it should call `generate_image`, display the image inline in the chat bubble.

2. **Speech**: Ask any active agent "say hello world using generate_speech" — it should return a URL like `http://localhost:3141/api/audio/file/<uuid>.mp3`. Open the URL in a browser; audio should play.

3. **Proxy-down error**: Stop the proxy, ask again — both tools should return the `"Hermes proxy not reachable — run: hermes proxy start --provider xai"` error, not crash.

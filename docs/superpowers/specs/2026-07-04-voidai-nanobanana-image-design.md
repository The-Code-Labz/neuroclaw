# VoidAI Nano-Banana image tool — design

**Date:** 2026-07-04
**Branch:** `agent/voidai-nanobanana-image`
**Status:** design approved-in-principle (peer positioning), implementation in progress

## Goal

Add a **direct-API** image generate + edit capability backed by VoidAI's
chat-completions image extension, using the Gemini "Nano-Banana" model
`gemini-3.1-flash-image`. Modeled on the `The-Code-Labz/nanobanana-studio-93`
Supabase edge functions, but stripped of the Supabase auth/storage/DB layer —
in this codebase images are delivered via the existing `send_image_to_user`
tool.

Motivation: the browser-driven `gemini_web` path is broken and not
code-fixable (signed-out sessions, geo-gating — see
`project_gemini_web_logged_out`). A direct VoidAI API path needs no browser or
web session and works reliably like `abacus_image`.

## The VoidAI contract (verified from the studio edge functions)

```
POST {VOIDAI_BASE_URL}/chat/completions
Authorization: Bearer {VOIDAI_API_KEY}
Content-Type: application/json
{
  "model": "gemini-3.1-flash-image",
  "messages": [ ... ],                    // shape differs by operation
  "responseModalities": ["IMAGE"],        // non-standard extension
  "image_config": {
    "aspect_ratio": "1:1",                // e.g. "1:1", "16:9"
    "image_size":   "1K" | "2K" | "4K"
  }
}
```

- **generate** — `messages: [{ role: "user", content: "<prompt>" }]`
- **edit** — `messages: [{ role: "user", content: [
    { type: "image_url", image_url: { url: "<data-url>" } },
    { type: "text", text: "<prompt>" }
  ]}]`

**Response** (non-standard): the image is at
`choices[0].message.images[0].image_url.url` as a
`data:image/<fmt>;base64,<...>` data URL. `usage` carries token counts. More
than one entry in `images[]` is possible; deliver all.

The studio used `gemini-3-pro-image`; we default to `gemini-3.1-flash-image`
(caller-overridable). The Supabase edge functions additionally fetch remote
`image_url` inputs and base64-inline them before the edit call — we replicate
that, since the endpoint wants a data URL.

## Components

### 1. `src/image/voidai-image.ts` (new)

Single-purpose service, mirroring the xAI split in `src/image/image-service.ts`.

```
generateVoidaiImage({
  operation: 'generate' | 'edit',
  prompt: string,
  inputImage?: string,        // edit only: https URL or base64 data URL
  aspectRatio?: string,       // default '1:1'
  resolution?: string,        // 'STANDARD' | '2K' | '4K'  -> '1K'/'2K'/'4K'
  model?: string,             // default 'gemini-3.1-flash-image'
}): Promise<{ items: { base64: string; mime: string }[]; usage?: unknown; model: string }>
```

- Raw `fetch` (not the OpenAI SDK — the SDK strips `responseModalities` /
  `image_config` on the way out and cannot read the `message.images` field
  coming back).
- Reads creds from `config.voidai.{apiKey, baseURL}`.
- For `edit`: a `data:` `inputImage` is passed straight through; an `http(s)`
  `inputImage` is fetched and base64-inlined into a data URL first.
- Resolution map: `STANDARD→1K`, `2K→2K`, `4K→4K` (default `1K`).
- Parses every `choices[0].message.images[].image_url.url` data URL into
  `{ base64, mime }`. Throws with the upstream error text on non-2xx, and a
  clear "no image returned" error on an empty/malformed `images[]`.

### 2. `src/tools/schemas.ts`

`voidaiImageShape` / `voidaiImageSchema`:

| field | type | notes |
|---|---|---|
| `prompt` | string (req) | text to generate, or the edit instruction |
| `operation` | `'generate' \| 'edit'` optional | default `generate`; `edit` requires `input_image` |
| `input_image` | string optional | edit only: https URL or base64 data URL |
| `aspect_ratio` | string optional | default `1:1` |
| `resolution` | `'STANDARD' \| '2K' \| '4K'` optional | default `STANDARD` (→ 1K) |
| `model` | string optional | default `gemini-3.1-flash-image` |
| `alt` | string optional | alt text, defaults to prompt |
| `caption` | string optional | caption under the image |

### 3. `src/tools/registry.ts`

`voidai_image` tool def + handler, structured exactly like `abacus_image`:
validate (prompt required; `edit` requires `input_image`) → call
`generateVoidaiImage` → loop `items` through `send_image_to_user`
(inline chat + Discord) → `logHive('tool_result', ...)` → return
`{ ok, model, operation, urls, usage, instructions }`. Positioned as a
first-class **peer** of `abacus_image` — routing defaults are unchanged;
`abacus_image` remains PRIMARY until nano-banana is proven.

### 4. `.claude/skills/voidai-nanobanana-image/SKILL.md`

Procedural skill teaching agents: this is a direct-API Nano-Banana (Gemini)
generate/edit path — no browser or web session — preferred over the broken
`gemini_web*` browser tools; how to pick generate vs edit; and how the image is
auto-delivered inline.

## Error handling

- Missing `VOIDAI_API_KEY` → `{ ok:false, error: '...not configured' }`.
- `edit` without `input_image` → validation error before any network call.
- Non-2xx from VoidAI → surface the upstream `details` text.
- Empty/malformed `images[]` → explicit "no image returned from VoidAI".
- All images delivered but `send_image_to_user` failed → delivery-failure
  guard (as `abacus_image` does).

## Out of scope (YAGNI)

- The studio's `style_preset` map — agents fold style into the prompt.
- All Supabase auth / storage bucket / `images` table / API-key machinery.
- Changing routing defaults or demoting `abacus_image`.
- Video (VoidAI image extension only covers images here).

## Testing

- `npx tsc --noEmit` clean.
- Regenerate the tool-schema snapshot baseline
  (`src/tools/__snapshots__/…`) since a tool is added.
- Live smoke test against VoidAI: one `generate` and one `edit`, confirming
  `gemini-3.1-flash-image` exists and the `message.images` parse path is
  correct.

## Files

- `src/image/voidai-image.ts` (new)
- `src/tools/schemas.ts` (add shape/schema)
- `src/tools/registry.ts` (add tool)
- `.claude/skills/voidai-nanobanana-image/SKILL.md` (new)
- `docs/superpowers/specs/2026-07-04-voidai-nanobanana-image-design.md` (this)

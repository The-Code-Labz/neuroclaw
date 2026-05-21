# MCP Image Display — Design Spec

**Date:** 2026-05-21  
**Status:** Approved

## Problem

The ChatGPT image agent (and any MCP-backed agent) generates images on disk and returns a text response like:

```
path: /home/neuroclaw-v1/pydantic-agents/chatgpt_image_agent/outputs/<uuid>.png
description: wolf howling at the moon
```

This plain text reaches the dashboard and Discord unchanged — no inline image is displayed. The dashboard already has full `agent_image` SSE infrastructure; Discord already posts file attachments for TTS audio. Both need to be wired to MCP image output.

## Goals

- Dashboard chat: images from MCP tools render inline immediately, persist across reload as markdown
- Discord: images post as file attachments after the text reply, in the same thread

## Non-Goals

- CLI chat (stdout can't display images)
- Image editing pipeline changes
- Any changes to the Python agent

---

## Architecture

Three touch points, no new files.

### 1. `src/agent/mcp-backed-agent.ts` — Image detection + serving

After `textOut = extractText(result)`, run image detection before streaming the text chunk.

**Detection A — `path:` text pattern:**

```
/^path:\s*(.+?\.(png|jpg|jpeg|gif|webp))/im
```

If the path exists on disk:
- Copy file to `uploads/chat/<safeSession>/<timestamp>-<uuid>.<ext>`
- Build `publicUrl = /uploads/chat/<safeSession>/<filename>`
- Extract alt text from `description:` line (fallback: `'generated image'`)
- Emit `agent_image` meta event
- Replace the `path: ...` line in `textOut` with `![alt](publicUrl)`

**Detection B — MCP image content blocks:**

In `extractText`, when a content item has `type === 'image'`, instead of JSON-stringifying it, emit a sentinel:

```
[image:<mimeType>:<base64data>]
```

Back in the main detection pass, recognize this sentinel:
- Decode base64 to `Buffer`
- Write to `uploads/chat/<safeSession>/<timestamp>-<uuid>.<ext>` (ext from mimeType)
- Same emit + replacement as Detection A

### 2. `src/integrations/discord-bot.ts` — Collect + post images

**`streamChatResponse`:** Extend the SSE parsing loop to capture `agent_image` events:

```typescript
} else if (evt.type === 'agent_image') {
  capturedImages.push({ url: evt.url, alt: evt.alt || 'image', mime: evt.mime });
}
```

Add `images` to `ChatStreamResult`:

```typescript
interface ChatStreamResult {
  reply: string;
  sessionId: string | null;
  runId: string | null;
  images: Array<{ url: string; alt: string; mime: string }>;
}
```

**After `liveEditLoop` / text reply finalized**, before TTS:

```
for each img in result.images:
  if img.url starts with /uploads/ → read file from disk (path.join(cwd, img.url))
  else → fetch(img.url) → arrayBuffer → Buffer
  ext = from mime (png/jpg/gif/webp)
  filename = <alt-slug>.<ext>
  msg.reply({ files: [{ attachment: buf, name: filename }] })
```

### 3. `extractText` — MCP image content block handling

Current behavior: only `type === 'text'` content items are included; others become `JSON.stringify(c)`.

New behavior: `type === 'image'` items with `data` and `mimeType` emit the sentinel string instead of raw JSON. All other unknown types continue to `JSON.stringify`.

---

## Data Flow

```
MCP tool result
  ↓
extractText()
  • text items → joined as before
  • image content blocks → [image:<mime>:<b64>] sentinel
  ↓
chatStreamMcp image detection
  • path: pattern → copy file from disk to uploads/
  • [image:...] sentinel → decode base64, write to uploads/
  ↓
onMeta({ type: 'agent_image', url, alt, mime })
  ↓
  ├─ Dashboard SSE → page-chat.jsx agentImages[] → inline render
  │   textOut saved as ![alt](url) → survives reload
  └─ Discord SSE → capturedImages[] → msg.reply({ files: [...] })
```

## Error Handling

| Failure | Behavior |
|---|---|
| File path in response doesn't exist on disk | Skip image, leave original text untouched |
| File copy fails (permissions, disk full) | Log warning, skip image, leave text |
| Base64 decode fails | Log warning, skip that content block |
| Discord file post fails | Log warning; text reply already sent, don't throw |
| External URL fetch fails | Log warning, skip that image |

Errors in image processing never propagate to the main chat turn — the text reply always succeeds.

---

## Implementation Checklist

- [ ] `extractText` in `mcp-backed-agent.ts`: handle `type === 'image'` content blocks → sentinel string
- [ ] `chatStreamMcp`: image detection loop (path pattern + sentinel), file copy, `agent_image` emit, textOut replacement
- [ ] Add `fs`, `path`, `randomUUID` imports to `mcp-backed-agent.ts`
- [ ] `ChatStreamResult` in `discord-bot.ts`: add `images` field
- [ ] `streamChatResponse`: collect `agent_image` SSE events into `images[]`
- [ ] `liveEditLoop` caller in `handleMessage`: post images as file attachments after text reply
- [ ] `streamChatResponse` fallback path: also post images after chunked text send
- [ ] TypeScript type check passes (`npx tsc --noEmit`)

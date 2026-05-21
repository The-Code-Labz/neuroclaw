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

**`safeSession` sanitization:** `sessionId` is a UUID produced by `randomUUID()`, but sanitize defensively to prevent path traversal:

```typescript
const safeSession = (sessionId ?? 'orphan').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
```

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

Static serving: `GET /uploads/*` is already mounted in `server.ts:328` — no new route needed.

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

**`streamChatResponse` + `ChatStreamResult.agentImages`:** Already fully implemented in `discord-bot.ts:379`. The SSE parsing loop already captures `agent_image` events into `capturedImages[]`, `postAgentImages` already posts them as file attachments, and both the `liveEditLoop` and fallback paths already call it. No changes needed here.

Note on Discord file size: if `buf.length > 24 * 1024 * 1024`, log a warning and skip — Discord's cap is 25 MB and ChatGPT/Grok images are well under it, but this prevents a silent API error.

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

All net-new work is in `src/agent/mcp-backed-agent.ts` only.

**Already implemented — no action needed:**
- [x] `ChatStreamResult.agentImages` field — exists at `discord-bot.ts:379`
- [x] `streamChatResponse` captures `agent_image` SSE events — already implemented
- [x] `postAgentImages` posts file attachments after text reply (live + fallback paths) — `discord-bot.ts:649`
- [x] Dashboard SSE `agent_image` handler — `routes.ts:4124`, `page-chat.jsx:601`

**To implement:**
- [ ] Add `import fs from 'fs'`, `import path from 'path'`, `import { randomUUID } from 'crypto'` to `mcp-backed-agent.ts`
- [ ] `extractText`: `type === 'image'` content blocks → `[image:<mime>:<b64>]` sentinel instead of `JSON.stringify`
- [ ] `chatStreamMcp`: `path:` pattern detection → `safeSession` sanitization, `fs.copyFileSync` to `uploads/chat/`, `onMeta({ type: 'agent_image', ... })`, replace in `textOut`
- [ ] `chatStreamMcp`: `[image:...]` sentinel detection → decode base64, `fs.writeFileSync`, same emit + replacement
- [ ] TypeScript type check passes (`npx tsc --noEmit`)

# Agent Document Delivery

**Date:** 2026-05-25  
**Status:** Approved — ready for implementation planning  
**Scope:** Agents can send any file they create to users via dashboard chat and Discord.

---

## Problem

Agents can write files with `fs_write` but have no way to deliver them to the user. The only outbound file primitive today is `send_image_to_user` (images only). Users must manually retrieve files from the server filesystem.

---

## Solution Overview

A new `send_document` tool + `agent_file` SSE event that parallels the existing `agent_image` pipeline end-to-end: tool → `ctx.onMeta()` → SSE → dashboard file card / Discord file attachment.

---

## Architecture

```
Agent calls send_document({ path, caption?, filename? })
  │
  ├─► Tool validates file, copies to uploads/agent-files/<sessionId>/<uuid>__<name>
  │
  ├─► ctx.onMeta({ type: 'agent_file', url, filename, mime, size, caption, fromName })
  │       │
  │       └─► routes.ts onMeta handler → stream.writeSSE({ type: 'agent_file', ... })
  │                                           │
  │                                           ├─► Dashboard: caption bubble + file card rendered
  │                                           │
  │                                           └─► Discord bot SSE reader: capturedFiles[]
  │                                                   │
  │                                                   └─► postAgentFiles(): fetch → msg.reply({ files })
  │
  └─► Tool returns "File sent: <filename> (<size> bytes)" to agent
```

### Files Changed

| File | Change |
|------|--------|
| `src/tools/registry.ts` | New `send_document` tool handler + registration call |
| `src/tools/schemas.ts` | Tool schema (`send_document` parameters + description) |
| `src/agent/alfred.ts` | Add `agent_file` to MetaEvent union type |
| `src/dashboard/routes.ts` | `agent_file` branch in `onMeta`; extend `/uploads/*` for `agent-files/` subdir |
| `src/dashboard/v2/src/` | `agent_file` event handler + `FileCard` component |
| `src/integrations/discord-bot.ts` | Capture `agent_file` in SSE reader; `postAgentFiles()`; extend `ChatStreamResult` |

---

## Component Designs

### 1. `send_document` Tool

**Schema:**
```typescript
{
  name: "send_document",
  description: "Send a file to the user in chat and on Discord. The file must already exist on disk (write it first with fs_write). Supports any file type: markdown, PDF, CSV, JSON, txt, images, etc.",
  parameters: {
    path:     { type: "string", required: true,  description: "Absolute path to the file on disk" },
    caption:  { type: "string", required: false, description: "Message shown above the file card" },
    filename: { type: "string", required: false, description: "Override display name (defaults to basename of path)" }
  }
}
```

**Handler logic:**
1. Validate `path` exists and is a regular file; return clear error if not
2. Resolve `filename` from `path` basename if not provided; sanitize (strip path separators, control chars)
3. Enforce 25 MB max size (matches Discord upload limit); return error if exceeded
4. Copy file to `uploads/agent-files/<sessionId>/<uuid>__<safe-filename>` — preserves source, gives delivery a stable unguessable URL
5. Detect MIME type from file extension via lookup table
6. Call `ctx.onMeta({ type: 'agent_file', fromName, url, filename, mime, size, caption })`
7. Return `"File sent: <filename> (<size> bytes)"` to the agent

**Auth:** `exec_enabled` is **not** required — the tool only reads an existing path, never executes.

**Registration:** Registered in `src/tools/registry.ts` alongside the other tools (same pattern as `send_image_to_user`). Available to **all agents** including sub-agents at any spawn depth — document delivery is a pure output operation with no security surface that warrants restricting it. The existing sub-agent tool lockdown only blocks destructive or privileged tools; `send_document` is neither.

**File storage:** `uploads/agent-files/` — UUID-prefixed names make files unguessable. No TTL sweep in scope (matches agent image behavior).

---

### 2. `agent_file` MetaEvent

Added to the MetaEvent union in `src/agent/alfred.ts`:

```typescript
| {
    type:      'agent_file';
    fromName:  string;
    url:       string;       // e.g. /uploads/agent-files/<sessionId>/<uuid>__<name>
    filename:  string;
    mime:      string;
    size:      number;       // bytes
    caption?:  string;
  }
```

---

### 3. SSE Event + File Serving

**`onMeta` handler in `routes.ts`** (mirrors `agent_image` branch):
```typescript
} else if (e.type === 'agent_file') {
  await stream.writeSSE({ data: JSON.stringify({
    type: 'agent_file', fromName: e.fromName, url: e.url,
    filename: e.filename, mime: e.mime, size: e.size, caption: e.caption,
  }) });
}
```

**File serving:** Extend the existing `GET /uploads/*` route with a branch: if the path starts with `agent-files/`, serve the file for all MIME types (no image-only filter) and add `Content-Disposition: attachment; filename="<name>"` so browsers download rather than render. Path-traversal protection already in place covers this subdir automatically.

---

### 4. Dashboard UI

**Event handling (`live-data.jsx`):** When an `agent_file` SSE event arrives, append a file descriptor to the current message's `files[]` array (parallel to how `agent_image` appends to `images[]`).

**Rendering (chat component):** After the agent's text bubble(s), render a `FileCard` for each entry in `message.files[]`:

```
┌─────────────────────────────────────┐
│  📄  quarterly-report.md            │  ↓  │
│      Markdown · 4.2 KB              │     │
└─────────────────────────────────────┘
```

- Icon chosen by MIME family: 📄 text/md/csv/json · 📕 PDF · 📊 spreadsheet · 🗜️ zip · 📎 everything else
- Download button (`↓`) is an `<a href="{url}" download>` — direct browser download, no extra auth needed since `/uploads/agent-files/*` is publicly served (UUID-prefixed, unguessable)
- Caption (if present) is carried on the `agent_file` event's `caption` field. The dashboard renders it as a styled text line above the file card within the same message component — not a separate chunk, since tool calls don't produce LLM text output

---

### 5. Discord Delivery

**`ChatStreamResult` extension:**
```typescript
agentFiles: Array<{ url: string; filename: string; mime: string; size: number; caption: string }>;
```

**SSE reader capture** (alongside `agent_image` branch):
```typescript
} else if (evt.type === 'agent_file' && typeof evt.url === 'string') {
  capturedFiles.push({
    url: evt.url, filename: evt.filename || 'file',
    mime: evt.mime || '', size: evt.size || 0, caption: evt.caption || '',
  });
}
```

**`postAgentFiles()`** — called at the same call site as `postAgentImages()` after `liveEditLoop` completes:
```typescript
async function postAgentFiles(
  files: Array<{ url: string; filename: string; caption: string }>,
  msg:   Message,
): Promise<void> {
  for (const file of files) {
    const fetchUrl = file.url.startsWith('/')
      ? `http://127.0.0.1:${port}${file.url}?token=${encodeURIComponent(token)}`
      : file.url;
    const res = await fetch(fetchUrl);
    if (!res.ok) { logger.warn('discord-bot: failed to fetch agent file', { url: file.url }); continue; }
    const buf = Buffer.from(await res.arrayBuffer());
    await msg.reply({ content: file.caption || undefined, files: [{ attachment: buf, name: file.filename }] });
  }
}
```

No separate size check needed — the tool enforces the 25 MB cap before the file reaches the SSE stream.

---

## Error Handling

| Scenario | Behavior |
|----------|----------|
| `path` doesn't exist | Tool returns `"Error: file not found: <path>"` — agent sees it, no SSE event emitted |
| File exceeds 25 MB | Tool returns `"Error: file too large (<size> MB, max 25 MB)"` |
| Unsupported path (directory, symlink) | Tool returns `"Error: path is not a regular file"` |
| Copy to uploads fails (disk full) | Tool returns `"Error: could not stage file: <reason>"` |
| Discord fetch fails for a file | Logged as warning, skipped — other files in the same turn still post |
| Dashboard fetch fails (file deleted before download) | Browser gets HTTP 404 — user sees broken download, no crash |

---

## Out of Scope

- File TTL / cleanup sweep (agent images have no TTL either — consistent)
- Per-agent file send permissions (any agent can call `send_document`)
- Inline preview of file content in dashboard (download only)
- PDF generation (agents use `fs_write` to create files before calling `send_document`)
- CLI chat surface (out of scope per user direction — dashboard + Discord only)

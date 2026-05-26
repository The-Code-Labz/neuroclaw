# Eager Server-Side Attachment Parsing

**Date:** 2026-05-25  
**Status:** Approved  
**Scope:** Fix base64 tool-output truncation for document attachments (Discord + dashboard)

---

## Problem

Binary documents (PDF, DOCX, EPUB, HTML) uploaded via Discord or the dashboard are currently stored as raw base64 in the in-memory attachment registry. When an agent wants to parse a file, it calls `get_attachment(id)` → the tool returns the full base64 string → the agent forwards it to the docuflow MCP tool.

The failure mode: the `get_attachment` tool return value passes through a tool-output cap (~64-100 KB). A 64 KB DOCX becomes an 88 KB base64 string — it gets truncated mid-stream. docuflow receives invalid base64. Parse fails silently.

**Root cause:** Base64 exists because MCP tools use JSON, and JSON can't embed raw bytes. The fix is to eliminate base64 from the agent-facing interface entirely by parsing server-side at upload time.

---

## Solution: Parse at Registration Time (Option A)

When `/api/chat` receives a `documents[]` upload, immediately POST the raw bytes to the docuflow REST API server-side — before opening the SSE stream. The agent's first response already has the parsed text available via a single clean `get_attachment_parsed(id)` tool call that returns plain markdown (never base64).

---

## Data Model

### `AttachmentRecord` (attachment-registry.ts)

Add two optional fields:

```typescript
parsedContent?: {
  title:    string;
  markdown: string;    // full extracted text
  stats:    string;    // e.g. "12 pages, 3,400 words"
  parsedAt: number;    // timestamp
};
parseError?: string;   // set if docuflow failed at upload time
```

The raw `base64` field is retained as a fallback for when docuflow is unreachable.

### `AttachmentDescriptor` (the bytes-free descriptor used in context blocks)

Add:

```typescript
isParsed:    boolean;   // true when parsedContent is available
parseError?: string;    // set when parsing failed
```

---

## Parse-at-Registration Flow

```
POST /api/chat  (with documents[])
│
├─ registerAttachment(doc)          ← stores bytes + id, returns descriptor
│
├─ parseAttachmentServerSide(id)    ← NEW
│   ├─ fetch record from registry (has base64)
│   ├─ decode base64 → Buffer
│   ├─ POST Buffer to DOCUFLOW_API_URL/parse (multipart/form-data, raw bytes)
│   ├─ on success → rec.parsedContent = { title, markdown, stats, parsedAt }
│   └─ on failure → rec.parseError = error message
│
└─ open SSE stream → agent prompt includes pre-parsed text reference
```

Parsing is **synchronous before the SSE stream opens** — the client waits ~1-3s per document, then the agent's first turn already has access to the parsed results. No polling, no race conditions.

**When multiple documents are uploaded in one turn**, parse them in parallel:

```typescript
await Promise.allSettled(descriptors.map(d => parseAttachment(d.id)));
```

Use `Promise.allSettled` (not `Promise.all`) so a single parse failure doesn't abort the others. A sequential loop would multiply latency: 3 documents × up to 30s timeout = up to 90s before the SSE stream opens.

The docuflow HTTP call uses raw bytes via `FormData` + `Blob` — no base64 encoding at any point in this path.

**Timeout:** `parseAttachment()` wraps the fetch in `AbortSignal.timeout(30_000)` (Node 18+). Files that cause docuflow to hang don't stall the request indefinitely.

**Docuflow endpoint configuration:**  
The env var `DOCUFLOW_API_URL` already exists in `attachment-registry.ts` with default `https://docuflow-api.neurolearninglabs.com`. The parse endpoint is `POST ${DOCUFLOW_API_URL}/parse`. No new env var needed — `parseAttachment()` reads the same constant.

---

## New Tool: `get_attachment_parsed`

Added to the tool registry alongside the existing `get_attachment`.

**Input:**
```typescript
{ id: string }
```

**Output (success — parse was available):**
```typescript
{
  ok:       true,
  id:       string,
  name:     string,
  mime:     string,
  size:     number,
  title:    string,
  markdown: string,   // plain text, never base64
  stats:    string,
}
```

> **Size caveat:** The `markdown` field is plain text, not base64, so it avoids the encoding overhead. This fix is effective for the motivating case (a 64 KB DOCX → ~88 KB base64 → truncation; the same file's extracted text is typically 5–20 KB). For very large documents (100+ pages), the parsed markdown itself could approach or exceed the tool-output cap. A `get_attachment_parsed_chunk(id, offset, length)` tool is the correct solution for that case and is explicitly out of scope here.

**Output (parse failed at upload time):**
```typescript
{ ok: false, id, name, parseError: "..." }
```

**Output (id not found or expired):**
```typescript
{ ok: false, error: "no attachment with id ..." }
```

---

## Updated Context Block

`buildAttachmentContextBlock` in `attachment-registry.ts` changes its instructions based on `isParsed`:

**When `isParsed = true` (normal path):**
```
"filename.docx" — pre-parsed ✓ (42 KB)
  → Call get_attachment_parsed({ id: "abc-123" }) to get the extracted text.
```

**When `isParsed = false` (docuflow unreachable at upload time — fallback):**
```
"filename.docx" — parse pending, use base64 route (42 KB)
  → Call get_attachment({ id: "abc-123" }) then forward base64 to docuflow MCP.
```

The old base64 / MCP path is preserved in the context block as a fallback. It only appears when `isParsed` is false.

---

## Error Handling

| Failure | Behaviour |
|---|---|
| Docuflow unreachable at upload time | `rec.parseError` set; context block shows base64 fallback path; no user-visible error |
| Docuflow returns error (corrupt file, unsupported format) | `rec.parseError = "<docuflow error>"`; agent reports parse failure honestly via `get_attachment_parsed` |
| Parse timeout (30s via `AbortController`) | `rec.parseError = "parse timed out"`; fallback to base64 path |
| `get_attachment_parsed` called with expired id | `{ ok: false, error: "no attachment with id ... (may have expired)" }` |

---

## Files Changed

| File | Change |
|---|---|
| `src/system/attachment-registry.ts` | Add `parsedContent` + `parseError` to `AttachmentRecord`; add `isParsed`/`parseError` to `AttachmentDescriptor`; add `parseAttachment(id): Promise<'ok' \| 'error' \| 'not_found'>` function; update `buildAttachmentContextBlock` |
| `src/dashboard/routes.ts` | After the `registerAttachment` loop, call `await parseAttachment(descriptor.id)` for each successful registration; pass `isParsed` through to `buildAttachmentContextBlock` |
| `src/tools/registry.ts` (line 1967, alongside `get_attachment`) | Add `get_attachment_parsed` tool definition and handler |

**No changes to:**
- `discord-bot.ts` — Discord already forwards document attachments to `/api/chat` as `documents[]` (same path as the dashboard). The `parseAttachment()` call in `routes.ts` applies to both surfaces. No bot-side change is needed.
- `src/dashboard/v2/src/page-chat.jsx` — frontend is unchanged
- `alfred.ts` or any agent logic
- No new npm packages required (uses native `fetch` + `FormData`, available in Node 18+)

---

## Estimated Size

~120 lines added, ~30 lines modified across three files.

---

## Non-Goals

- DOCX template field detection (bracket placeholders, table cells, bold labels) — separate task
- Dashboard upload UX changes (progress indicators, etc.) — separate task
- Discord upload retry logic — separate task

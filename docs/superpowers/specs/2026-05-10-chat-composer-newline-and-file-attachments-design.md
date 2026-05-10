# Chat Composer: Shift+Enter Newlines & Expanded File Attachments

**Date:** 2026-05-10  
**Scope:** `src/dashboard/chat-mode.html`, `src/dashboard/v2/src/page-chat.jsx`

---

## Problem

Two friction points in the dashboard chat composer:

1. Pressing Enter in `page-chat.jsx` sends the message — there is no way to insert a newline. The composer uses a single-line `<input>`, which cannot hold multiline text.
2. File attachments are image-only in `page-chat.jsx`, and only `.txt .md .csv .json .pdf` in `chat-mode.html`. Users want to attach a broader set of document types (`.docx`, `.yaml`, `.xml`, `.py`, `.ts`, `.html`, etc.).

---

## Changes

### 1. Shift+Enter for Newlines

**`chat-mode.html`** — No change needed. The composer already uses a `<textarea>` and the `onKeyDown` handler only intercepts bare Enter (sends). Shift+Enter falls through to the browser's default newline behaviour.

**`page-chat.jsx`** — Replace the single-line `<input>` with an auto-resizing `<textarea>`:
- Initial height: 1 row (≈ 36 px). Grows up to 6 rows as content is typed.
- Auto-resize: use a `useEffect` on `draft` that sets `style.height = 'auto'` then clamps to `scrollHeight` (max ~140 px), same pattern as `chat-mode.html`.
- `onKeyDown`: Enter (no Shift) → `e.preventDefault(); send()`. Shift+Enter → not caught → browser inserts `\n`. Tab/Enter when slash popup is open → accept the top autocomplete match (existing logic preserved).
- Styling: keep the existing inline styles; change `border-radius` to `4px` (textarea looks awkward fully rounded), set `resize: none`, `overflow-y: auto`.

### 2. Expanded File Attachment Support

#### Supported types

| Category | Extensions | Read method |
|---|---|---|
| Plain text | `.txt .md .csv .json .yaml .yml .xml .py .js .ts .html .css .sh .sql` | `FileReader.readAsText` — inline in message as fenced code block |
| Binary docs | `.pdf .docx` | Named badge only — content flagged as "binary, not extracted" |
| Images | `image/*` | `FileReader.readAsDataURL` — existing vision flow unchanged |

Max text size before truncation: 100 KB (existing limit in `chat-mode.html`; apply same to `page-chat.jsx`).

#### `chat-mode.html`

Current `TEXT_EXTS` is `['.txt', '.md', '.csv', '.json']`. Expand to the full text list above. The `isPdf` helper already exists. Add an `isDoc` helper for `.docx`. The `pickFiles` function already routes to `fileToText` / `fileToDataUrl` / pdf branch — add `isDoc` as a fourth branch that pushes to `pendingDocs` with `text: null`.

Update the `<input type="file">` `accept` attribute to include all new extensions.

#### `page-chat.jsx`

Currently images-only. Needs a parallel `pendingDocs` state alongside the existing `pendingImages`:

- Add `pendingDocs` state: `[{name, text}]` where `text` is null for binary files.
- Add `fileToText` helper (same as `chat-mode.html`): `FileReader.readAsText`, truncate at 100 KB.
- Rename `onPickFiles` → handle both images and text files based on extension/mime.
- In `send()`: prepend doc content as fenced code blocks to the message (same as `chat-mode.html` pattern).
- Composer: show doc badges (filename + × button) above the textarea, matching the image thumbnail row.
- Hidden file input: change `accept` from `"image/*"` to `"image/*,.txt,.md,.json,.csv,.yaml,.yml,.xml,.py,.js,.ts,.html,.sh,.sql,.pdf,.docx"`.
- Outgoing message bubble: show doc names as `📄 filename` tags (same as `chat-mode.html`).

---

## What Is Not Changing

- SSE streaming, session management, agent routing — untouched.
- Voice input, slash command autocomplete — untouched.
- Server side — no new endpoints. All file reading is client-side.
- DOCX text extraction — out of scope. Requires mammoth.js or a server endpoint; the simple badge approach is sufficient for the stated need.

---

## Files Touched

| File | Change |
|---|---|
| `src/dashboard/chat-mode.html` | Expand `TEXT_EXTS`, add `isDoc` helper, update `accept` attr |
| `src/dashboard/v2/src/page-chat.jsx` | `<input>` → `<textarea>`, add `pendingDocs` state, add file-reading helpers, expand file input accept |

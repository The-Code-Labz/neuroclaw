# Eager Attachment Parsing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Parse uploaded documents (PDF/DOCX/EPUB/HTML) server-side at upload time so agents receive clean extracted text via `get_attachment_parsed` instead of a base64 blob that gets truncated by the tool-output cap.

**Architecture:** When `/api/chat` receives `documents[]`, it registers each file in the in-memory attachment registry (existing), then immediately POSTs the raw bytes to the docuflow REST API in parallel before opening the SSE stream. The parsed result is stored on the in-memory record. A new `get_attachment_parsed` tool lets agents retrieve the markdown text with one call. The old base64 path is preserved as a fallback when docuflow is unreachable.

**Tech Stack:** TypeScript, Node 18+ native `fetch` + `FormData` + `AbortSignal.timeout`, Hono SSE (existing), docuflow REST API at `DOCUFLOW_API_URL/parse`.

---

## File Map

| File | Role |
|---|---|
| `src/system/attachment-registry.ts` | Add `parsedContent` / `parseError` to types; add `parseAttachment()`; update `buildAttachmentContextBlock` and `listAttachments` |
| `src/tools/schemas.ts` | Add `getAttachmentParsedShape` / `getAttachmentParsedSchema` |
| `src/tools/registry.ts` | Add `get_attachment_parsed` tool entry after `list_attachments` |
| `src/dashboard/routes.ts` | After registration loop: call `parseAttachment()` in parallel, rebuild descriptors with fresh `isParsed` state |

---

## Task 1: Extend types in `attachment-registry.ts`

**Files:**
- Modify: `src/system/attachment-registry.ts:84-102`

### Background

`AttachmentRecord` is the in-memory store entry. `AttachmentDescriptor` is the bytes-free summary passed around. Both need new fields so the rest of the codebase can tell whether a record has been pre-parsed.

- [ ] **Step 1: Add fields to `AttachmentRecord`**

Open `src/system/attachment-registry.ts`. Replace the `AttachmentRecord` interface (lines 84–93) with:

```typescript
export interface AttachmentRecord {
  id:        string;
  sessionId: string;
  name:      string;
  mime:      string;
  size:      number;       // bytes (decoded)
  base64:    string;       // raw base64, no data-URI prefix
  createdAt: number;
  diskPath?: string;       // set when disk mirror is enabled — absolute path on host
  // ── eager parse fields (set by parseAttachment()) ────────────────────────
  parsedContent?: {
    title:    string;
    markdown: string;
    stats:    string;
    parsedAt: number;
  };
  parseError?: string;     // set when parseAttachment() failed or timed out
}
```

- [ ] **Step 2: Add fields to `AttachmentDescriptor`**

Replace the `AttachmentDescriptor` interface (lines 95–102) with:

```typescript
export interface AttachmentDescriptor {
  id:          string;
  name:        string;
  mime:        string;
  size:        number;
  diskPath?:   string;     // present when disk mirror is enabled
  isLarge:     boolean;    // true when size >= LARGE_FILE_THRESHOLD
  isParsed:    boolean;    // true when parsedContent is available on the record
  parseError?: string;     // set when parsing failed at upload time
}
```

- [ ] **Step 3: Update `registerAttachment` return value to include `isParsed: false`**

Find the return statement inside `registerAttachment` (around line 259). It currently returns:

```typescript
  return {
    ok: true,
    descriptor: {
      id,
      name:     input.name,
      mime,
      size,
      isLarge:  size >= LARGE_FILE_THRESHOLD,
    },
  };
```

Replace with:

```typescript
  return {
    ok: true,
    descriptor: {
      id,
      name:      input.name,
      mime,
      size,
      isLarge:   size >= LARGE_FILE_THRESHOLD,
      isParsed:  false,    // parse hasn't run yet — routes.ts calls parseAttachment() after registration
    },
  };
```

- [ ] **Step 4: Update `listAttachments` to include `isParsed` and `parseError`**

Find `listAttachments` (around line 278). The `out.push(...)` call currently omits both new fields. Replace the push with:

```typescript
    if (rec) out.push({
      id:          rec.id,
      name:        rec.name,
      mime:        rec.mime,
      size:        rec.size,
      diskPath:    rec.diskPath,
      isLarge:     rec.size >= LARGE_FILE_THRESHOLD,
      isParsed:    !!rec.parsedContent,
      parseError:  rec.parseError,
    });
```

- [ ] **Step 5: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -40
```

Expected: zero errors. If you see `Property 'isParsed' is missing`, you missed a callsite — find it and add `isParsed: false` (for construction) or `!!rec.parsedContent` (for read).

- [ ] **Step 6: Commit**

```bash
git add src/system/attachment-registry.ts
git commit -m "feat(attachment-registry): add parsedContent/parseError types"
```

---

## Task 2: Add `parseAttachment()` to `attachment-registry.ts`

**Files:**
- Modify: `src/system/attachment-registry.ts` (add export after `registerAttachment`)

### Background

This function is called server-side after a file is registered. It reads the base64 bytes from the in-memory record, decodes them to a `Buffer`, and POSTs directly to the docuflow REST API — no MCP, no tool-output cap. The result (or error) is written back onto the same record so callers can check `rec.parsedContent` afterward.

- [ ] **Step 1: Add `parseAttachment` export after the `registerAttachment` function**

Insert the following **after** the closing `}` of `registerAttachment` (around line 269):

```typescript
/** Parse an already-registered attachment server-side via the docuflow REST API.
 *  Mutates the record in-place: sets rec.parsedContent on success, rec.parseError
 *  on failure. Never throws — all errors are captured into parseError.
 *
 *  Returns:
 *    'ok'        — rec.parsedContent is now set
 *    'error'     — rec.parseError is now set
 *    'not_found' — id not in the store (expired or invalid)
 */
export async function parseAttachment(id: string): Promise<'ok' | 'error' | 'not_found'> {
  const rec = store.get(id);
  if (!rec) return 'not_found';

  // Decode base64 back to raw bytes for the multipart POST.
  const buf = Buffer.from(rec.base64, 'base64');
  const form = new FormData();
  form.append('file', new Blob([buf], { type: rec.mime }), rec.name);

  try {
    const res = await fetch(`${DOCUFLOW_API_URL}/parse`, {
      method: 'POST',
      body:   form,
      signal: AbortSignal.timeout(30_000),   // 30-second hard timeout
    });

    if (!res.ok) {
      const text = await res.text().catch(() => `HTTP ${res.status}`);
      rec.parseError = `docuflow HTTP ${res.status}: ${text.slice(0, 200)}`;
      logger.warn('attachment-registry: parseAttachment failed', { id, status: res.status, error: rec.parseError });
      return 'error';
    }

    const json = await res.json() as {
      title?:    string;
      markdown?: string;
      stats?:    string;
    };

    rec.parsedContent = {
      title:    json.title    ?? rec.name,
      markdown: json.markdown ?? '',
      stats:    json.stats    ?? '',
      parsedAt: Date.now(),
    };

    logger.debug('attachment-registry: parseAttachment ok', {
      id, name: rec.name, title: rec.parsedContent.title,
    });
    return 'ok';
  } catch (err) {
    rec.parseError = (err as Error).message.slice(0, 200);
    logger.warn('attachment-registry: parseAttachment error', { id, name: rec.name, error: rec.parseError });
    return 'error';
  }
}
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -40
```

Expected: zero errors.

- [ ] **Step 3: Commit**

```bash
git add src/system/attachment-registry.ts
git commit -m "feat(attachment-registry): add parseAttachment() — server-side docuflow POST"
```

---

## Task 3: Update `buildAttachmentContextBlock` for pre-parsed files

**Files:**
- Modify: `src/system/attachment-registry.ts` — `buildAttachmentContextBlock` function (around line 308)

### Background

After eager parsing, each descriptor carries `isParsed: true` or `false`. The agent prompt needs different instructions for each case: pre-parsed files get a lightweight `get_attachment_parsed` call; unparsed files fall back to the existing base64 / REST API paths.

- [ ] **Step 1: Replace `buildAttachmentContextBlock` entirely**

Find the function starting at around line 308. Replace the **entire function** with:

```typescript
/** Build the system-context block injected into the agent's prompt when
 *  attachments are present.
 *  - Pre-parsed files (isParsed = true): direct the agent to get_attachment_parsed.
 *  - Unparsed files (isParsed = false): keep the existing base64 / REST API fallback. */
export function buildAttachmentContextBlock(descriptors: AttachmentDescriptor[]): string {
  if (descriptors.length === 0) return '';

  const lines = descriptors.map(d => {
    const sizeKb = Math.round(d.size / 1024);
    let tag = '';
    if (d.isParsed)          tag = '  ✓ pre-parsed';
    else if (d.parseError)   tag = `  ⚠ parse failed: ${d.parseError.slice(0, 80)}`;
    else if (d.isLarge)      tag = '  ⚠ LARGE FILE — use REST API route below';
    return `  - attachment_id: ${d.id}  name: "${d.name}"  mime: ${d.mime}  size: ${d.size} bytes (${sizeKb} KB)${tag}`;
  });

  const hasParsed   = descriptors.some(d => d.isParsed);
  const hasUnparsed = descriptors.some(d => !d.isParsed);
  const hasLarge    = descriptors.some(d => !d.isParsed && d.isLarge);
  const hasSmall    = descriptors.some(d => !d.isParsed && !d.isLarge);
  const thresholdKb = Math.round(LARGE_FILE_THRESHOLD / 1024);

  const parsedSection = hasParsed ? `
### Pre-parsed documents — use get_attachment_parsed

For each "✓ pre-parsed" document above, call:

    get_attachment_parsed({ id: "<attachment_id>" })
    → returns { ok: true, id, name, mime, size, title, markdown, stats }

Rules:
  - Do NOT call get_attachment for pre-parsed files — use get_attachment_parsed.
  - Use the returned markdown as context to answer the user's question.
  - If it returns { ok: false, parseError: "..." }, report the error verbatim and fall back to the base64 route.
  - Do NOT echo the raw markdown back to the user unprompted — use it as input context.` : '';

  const smallSection = hasSmall ? `
### Small files (< ${thresholdKb} KB) — MCP base64 route (fallback)

Step 1 — Pull the base64 bytes from the registry:

    get_attachment({ id: "<attachment_id>" })
    → returns { ok: true, id, name, mime, size, base64: "<long string>" }

Step 2 — Forward to docuflow MCP:

    mcp__docuflow__parse_document_base64({
      content_base64: "<the base64 from step 1>",
      filename: "<name from step 1>"
    })

    Common parameter mistakes that will fail:
      ✗ \`base64\`        → use \`content_base64\`
      ✗ \`data\`          → use \`content_base64\`
      ✗ \`file\` / \`bytes\` → use \`content_base64\`
      ✗ \`name\`          → use \`filename\`` : '';

  const largeSection = hasLarge ? `
### Large files (>= ${thresholdKb} KB) — REST API route (no base64, no truncation)

Do NOT call get_attachment for these — base64 will be truncated in transit.
Instead POST the file directly to the docuflow REST API using bash_run:

    bash_run({
      command: "curl -s -X POST ${DOCUFLOW_API_URL}/parse -F 'file=@<disk_path>' | python3 -c \\"import json,sys; d=json.load(sys.stdin); print(d['title']); print(d['stats'])\\""
    })

    Where <disk_path> is the attachment's disk_path from get_attachment (only
    available when ATTACHMENT_DISK_MIRROR=1). If disk_path is null, fall back
    to the base64 route and warn the user about possible truncation.

Full parse (title + markdown + chunks + stats):

    bash_run({
      command: "curl -s -X POST ${DOCUFLOW_API_URL}/parse -F 'file=@<disk_path>'"
    })

Raw text only (faster, no chunking):

    bash_run({
      command: "curl -s -X POST ${DOCUFLOW_API_URL}/extract -F 'file=@<disk_path>'"
    })` : '';

  const fallbackHeader = hasUnparsed ? `\n## Fallback routes (for files that could not be pre-parsed)` : '';

  return `

---
The user has uploaded ${descriptors.length} document${descriptors.length === 1 ? '' : 's'} to this turn. The bytes are NOT inlined in the message — they live in a per-session attachment registry. Treat these as first-class context:

${lines.join('\n')}

## How to parse these documents
${parsedSection}${fallbackHeader}${smallSection}${largeSection}

## Rules

- Do NOT claim the file is unavailable, that you can only infer from the filename, or that you "couldn't access" it.
- Do NOT echo the raw base64 back to the user or into chat — it's binary intended for tool input only.
- For large files, ALWAYS use the REST API route via bash_run — do not attempt base64 for files >= ${thresholdKb} KB.
- If \`get_attachment\` returns \`ok: false\`, surface the actual error (likely "no attachment with id …" or "expired (30 min TTL)").
- If \`mcp__docuflow__parse_document_base64\` errors, retry ONCE with \`parse_pdf_base64\` for PDFs. If it still fails, report the error verbatim.`;
}
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -40
```

Expected: zero errors.

- [ ] **Step 3: Commit**

```bash
git add src/system/attachment-registry.ts
git commit -m "feat(attachment-registry): update buildAttachmentContextBlock for pre-parsed files"
```

---

## Task 4: Add `get_attachment_parsed` schema + tool

**Files:**
- Modify: `src/tools/schemas.ts` (after `listAttachmentsSchema`, line 463)
- Modify: `src/tools/registry.ts` (after `list_attachments` entry, line 2007)

### Background

The tool uses the same input shape as `get_attachment` (just `{ id }`). The schema and shape need to be defined in `schemas.ts` first, then referenced from `registry.ts`. The tool reads `rec.parsedContent` from the registry and returns it as plain text.

- [ ] **Step 1: Add schema to `schemas.ts`**

Open `src/tools/schemas.ts`. After the `listAttachmentsSchema` block (line 463), insert:

```typescript
export const getAttachmentParsedShape = {
  id: z.string().describe('The attachment_id from the system context block — the UUID after "attachment_id:". Use this tool for files marked "✓ pre-parsed"; use get_attachment for the base64 fallback path.'),
};
export const getAttachmentParsedSchema = z.object(getAttachmentParsedShape);
```

- [ ] **Step 2: Type-check schemas**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
```

Expected: zero errors.

- [ ] **Step 3: Add tool entry to `registry.ts`**

Open `src/tools/registry.ts`. Find the closing `},` of the `list_attachments` tool (around line 2007). Insert the following **after** it, before the `];` that closes the tools array:

```typescript
  {
    name:        'get_attachment_parsed',
    description: 'Retrieve pre-parsed text from a document the user uploaded. Returns the extracted title, markdown body, and stats from the docuflow parse — no base64 involved. Only works for documents marked "✓ pre-parsed" in the system context block. If the document was not pre-parsed (docuflow was unreachable at upload time), use get_attachment instead.',
    schema:      S.getAttachmentParsedSchema,
    shape:       S.getAttachmentParsedShape,
    handler: async (args, ctx) => {
      const { getAttachment } = await import('../system/attachment-registry');
      const rec = getAttachment(args.id);
      if (!rec) {
        return { ok: false, error: `no attachment with id "${args.id}" — it may have expired (30 min TTL) or never existed` };
      }
      if (ctx.sessionId && rec.sessionId !== ctx.sessionId) {
        return { ok: false, error: 'attachment belongs to a different session' };
      }
      if (rec.parseError) {
        return { ok: false, id: rec.id, name: rec.name, parseError: rec.parseError };
      }
      if (!rec.parsedContent) {
        return {
          ok:   false,
          id:   rec.id,
          name: rec.name,
          error: 'this attachment was not pre-parsed (docuflow may have been unreachable at upload time) — use get_attachment to retrieve base64 and forward to the docuflow MCP tool instead',
        };
      }
      return {
        ok:       true,
        id:       rec.id,
        name:     rec.name,
        mime:     rec.mime,
        size:     rec.size,
        title:    rec.parsedContent.title,
        markdown: rec.parsedContent.markdown,
        stats:    rec.parsedContent.stats,
      };
    },
  },
```

- [ ] **Step 4: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -40
```

Expected: zero errors. If you see `Property 'getAttachmentParsedSchema' does not exist`, verify the export name in `schemas.ts` matches exactly.

- [ ] **Step 5: Commit**

```bash
git add src/tools/schemas.ts src/tools/registry.ts
git commit -m "feat(tools): add get_attachment_parsed tool"
```

---

## Task 5: Wire `parseAttachment()` into `routes.ts`

**Files:**
- Modify: `src/dashboard/routes.ts` — the document registration block (around line 3912–3934)

### Background

The registration loop currently builds `documentDescriptors` and stops. We need to add a parallel-parse step after it, then rebuild the descriptors with updated `isParsed` / `parseError` from the now-mutated in-memory records before passing them to `buildAttachmentContextBlock`.

- [ ] **Step 1: Update the `documentDescriptors` type annotation**

Find this line (around line 3912):

```typescript
    const documentDescriptors: Array<{ id: string; name: string; mime: string; size: number; isLarge: boolean }> = [];
```

Replace with (adds `isParsed` and `parseError?`):

```typescript
    const documentDescriptors: Array<{ id: string; name: string; mime: string; size: number; isLarge: boolean; isParsed: boolean; parseError?: string }> = [];
```

- [ ] **Step 2: Add the parallel-parse block**

Find the end of the registration `if` block:

```typescript
      if (documentRegistrationErrors.length > 0) {
        logger.warn('chat: some document attachments rejected', {
          sessionId, errors: documentRegistrationErrors,
        });
      }
    }
```

Insert the following **immediately after** that closing `}` (still before the Discord context block):

```typescript
    // ── Eager server-side parse ────────────────────────────────────────────
    // Parse all registered documents in parallel before opening the SSE stream.
    // The agent's first turn will see "✓ pre-parsed" in the context block and
    // can call get_attachment_parsed() to get clean markdown — no base64 in
    // the tool-return path, no tool-output-cap truncation.
    if (documentDescriptors.length > 0) {
      const { parseAttachment, getAttachment } = await import('../system/attachment-registry');
      // Promise.allSettled so a single parse failure doesn't abort the rest.
      await Promise.allSettled(documentDescriptors.map(d => parseAttachment(d.id)));
      // Rebuild descriptors from the now-mutated in-memory records to pick up
      // isParsed / parseError written by parseAttachment().
      for (let i = 0; i < documentDescriptors.length; i++) {
        const rec = getAttachment(documentDescriptors[i].id);
        if (rec) {
          documentDescriptors[i] = {
            ...documentDescriptors[i],
            isParsed:   !!rec.parsedContent,
            parseError: rec.parseError,
          };
        }
      }
    }
```

- [ ] **Step 3: Update the `buildAttachmentContextBlock` import call**

Find:

```typescript
      const { buildAttachmentContextBlock } = await import('../system/attachment-registry');
```

This import is already dynamic and correct — no change needed. The function signature hasn't changed, just the `AttachmentDescriptor` type it receives now carries `isParsed`. TypeScript will verify this.

- [ ] **Step 4: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -40
```

Expected: zero errors. If you see errors about `isParsed` missing from the push calls or type mismatches on `documentDescriptors`, re-read the inline type in Step 1 and ensure it matches what you push in Task 1 Step 3.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat(routes): eager-parse attachments before SSE stream opens"
```

---

## Task 6: Smoke test

### Background

There's no automated test suite — TypeScript type-checking is the primary correctness gate. The smoke test confirms the full path works end-to-end with a real file.

- [ ] **Step 1: Confirm a clean build**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: zero errors, zero warnings about the new code.

- [ ] **Step 2: Start the dashboard server**

```bash
cd /home/neuroclaw-v1 && npm run dashboard
```

Leave it running in the background or a second terminal.

- [ ] **Step 3: Upload a small DOCX via the dashboard chat**

Open the dashboard at `http://localhost:3141/dashboard?token=<DASHBOARD_TOKEN>`. Attach any `.docx` file and send a message. In the **server terminal**, you should see a log line like:

```
attachment-registry: parseAttachment ok  { id: "...", name: "...", title: "..." }
```

If you see `parseAttachment failed` or `parseAttachment error`, check that `DOCUFLOW_API_URL` is set correctly in `.env` and the docuflow service is running.

- [ ] **Step 4: Verify the agent uses `get_attachment_parsed`**

In the chat response, the agent should call `get_attachment_parsed` (not `get_attachment`) and return a summary of the document content. If the agent still calls `get_attachment` and forwards base64, the context block update (Task 3) didn't take effect — confirm `buildAttachmentContextBlock` is returning the `parsedSection` text for the uploaded file.

- [ ] **Step 5: Test the fallback (optional)**

Temporarily set `DOCUFLOW_API_URL=http://127.0.0.1:0` in `.env` (unreachable endpoint), restart the server, and upload a file again. The agent should:
1. Not see `✓ pre-parsed` in the context block
2. Instead see the base64 fallback instructions
3. Call `get_attachment` and attempt the old two-step path

Restore `DOCUFLOW_API_URL` afterward.

---

## Self-Review

**Spec coverage check:**

| Spec requirement | Covered by |
|---|---|
| `parsedContent` + `parseError` on `AttachmentRecord` | Task 1 Step 1 |
| `isParsed` + `parseError` on `AttachmentDescriptor` | Task 1 Step 2 |
| `registerAttachment` returns `isParsed: false` | Task 1 Step 3 |
| `listAttachments` includes `isParsed` | Task 1 Step 4 |
| `parseAttachment(id)` export with `'ok'|'error'|'not_found'` return | Task 2 Step 1 |
| Uses `AbortSignal.timeout(30_000)` | Task 2 Step 1 (in the fetch call) |
| Uses `DOCUFLOW_API_URL/parse` with `FormData + Blob` | Task 2 Step 1 |
| Context block shows `get_attachment_parsed` when `isParsed` | Task 3 Step 1 |
| Context block shows base64 fallback when not parsed | Task 3 Step 1 |
| `get_attachment_parsed` schema | Task 4 Step 1 |
| `get_attachment_parsed` tool handler | Task 4 Step 3 |
| `Promise.allSettled` parallel parse in routes | Task 5 Step 2 |
| Rebuild descriptors with updated `isParsed` state | Task 5 Step 2 |
| No changes to `discord-bot.ts` | ✓ — Discord already routes through `/api/chat` `documents[]` |
| No changes to `page-chat.jsx` | ✓ — frontend path unchanged |
| No new npm packages | ✓ — native fetch + FormData + AbortSignal only |

All spec requirements covered. No gaps.

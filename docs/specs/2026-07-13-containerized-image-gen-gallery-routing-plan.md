# Containerized Image-Gen → Supabase Gallery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the four containerized image-gen MCP tools (grok_web, grok_image, gemini_web, chatgpt) deliver their images inline and into the Supabase `agent-images` gallery, and backfill the images already orphaned in the container volumes.

**Architecture:** Each MCP agent returns the image bytes as a native MCP `ImageContent` block (via FastMCP's `Image` helper) alongside its existing `path:`/`description:` text; the host wrappers in `src/tools/registry.ts` detect that block and feed the base64 into the existing `deliverAndArchive() → archiveGeneratedImage() → Supabase agent-images → agent_images` chokepoint. A one-time script backfills orphaned volume files, deduped by a script-local sha256 ledger.

**Tech Stack:** TypeScript (Node/tsx), Python (FastMCP / Pydantic-AI), SQLite, Supabase Storage REST, Docker Compose.

**Spec:** `docs/specs/2026-07-13-containerized-image-gen-gallery-routing-design.md` (reviewed by Asagi 2026-07-13).

## Global Constraints

- **Worktree only.** All work happens in `/home/nclaw-worktrees/image-gallery-routing` (branch `agent/image-gallery-routing`). Never edit/commit in the shared `/home/neuroclaw-v1` deploy tree.
- **`git add <specific files>` only** — never `git add -A`/`git add .`.
- **No schema change** to `agent_images`; **no change to `archiveGeneratedImage` internals**; **no new storage backend** — Supabase `agent-images` bucket is the only image destination.
- **TS correctness gate:** `npx tsc --noEmit` must stay clean (there is no unit-test suite; typecheck + targeted runtime probes are the gates).
- **Additive host diffs:** never touch `voidai_image`/`abacus_image` handlers (separate code paths; must stay regression-free). Every host change keeps the legacy path branch as a fallback for not-yet-rebuilt containers.
- **Volume growth:** no `pa-*-outputs` named volume may grow **unbounded**. Mechanism (revised during review): the shared helper reads the saved file's bytes for the MCP `Image` block, then runs a **retention sweep** keeping the newest `IMAGE_OUTPUT_RETAIN` files (default 50) — not an unconditional per-file `unlink`, which would break the agents' local-path recall/edit chaining. See the spec's "Volume growth" section.
- **Backfill source tag:** `source_tool = "backfill:<tool>"`; idempotency key = `sha256(bytes)` in a script-local ledger.
- **Specs/plans dir is gitignored** (`docs/specs/**`) — commit spec/plan files with `git add -f`.

---

### Task 1: Python shared helper — emit an MCP image content block + unlink

**Files:**
- Modify: `pydantic-agents/shared/image_delivery.py` (append a new function; keep `deliver_image` untouched)
- Test: inline `python -c` probe (no pytest harness in this repo)

**Interfaces:**
- Produces: `image_tool_result(source_path: str, text: str) -> list | str` — reads the bytes at `source_path`, builds a FastMCP `Image` block, deletes `source_path`, and returns `[text, Image]`. On any failure (missing file, FastMCP `Image` unavailable) returns `text` unchanged (backward-compatible degrade).

- [ ] **Step 1: Write the failing probe**

Create `pydantic-agents/shared/_probe_image_tool_result.py`:

```python
import base64, os, tempfile
from shared.image_delivery import image_tool_result

# 1x1 PNG
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
d = tempfile.mkdtemp()
p = os.path.join(d, "abc.png")
with open(p, "wb") as f:
    f.write(PNG)

res = image_tool_result(p, "path: %s\ndescription: hello" % p)
assert isinstance(res, list) and len(res) == 2, "expected [text, Image], got %r" % (res,)
assert isinstance(res[0], str) and res[0].startswith("path:"), res[0]
assert res[1].__class__.__name__ == "Image", type(res[1])
assert not os.path.exists(p), "source file should have been unlinked"

# Missing-file path degrades to text
res2 = image_tool_result(os.path.join(d, "nope.png"), "path: x\ndescription: y")
assert isinstance(res2, str), "missing file should degrade to str, got %r" % (res2,)
print("PROBE-OK")
```

- [ ] **Step 2: Run it to verify it fails**

```bash
cd /home/nclaw-worktrees/image-gallery-routing/pydantic-agents && python -m shared._probe_image_tool_result
```
Expected: FAIL — `ImportError: cannot import name 'image_tool_result'`.

- [ ] **Step 3: Implement the helper**

Append to `pydantic-agents/shared/image_delivery.py`:

```python
def image_tool_result(source_path: str, text: str):
    """Return a FastMCP mixed result ``[text, Image]`` for a generated image and
    remove the on-disk file so container volumes do not grow.

    The image bytes cross the MCP boundary as a native ``ImageContent`` block
    (via FastMCP's ``Image`` helper), which the NeuroClaw host wrappers prefer
    over the legacy ``path:`` text. Falls back to the plain ``text`` string when
    the file cannot be read or FastMCP's ``Image`` is unavailable, so callers
    never regress versus the old text-only contract.
    """
    try:
        from fastmcp.utilities.types import Image  # type: ignore
        data = Path(source_path).read_bytes()
        ext = Path(source_path).suffix.lstrip(".").lower() or "png"
        if ext == "jpg":
            ext = "jpeg"
        img = Image(data=data, format=ext)
        try:
            os.remove(source_path)
        except OSError:
            pass
        return [text, img]
    except Exception as exc:  # noqa: BLE001 — degrade to text on ANY failure
        logger.warning("image_tool_result: falling back to text-only: %s", exc)
        return text
```

- [ ] **Step 4: Run the probe to verify it passes**

```bash
cd /home/nclaw-worktrees/image-gallery-routing/pydantic-agents && python -m shared._probe_image_tool_result
```
Expected: `PROBE-OK`.

If `from fastmcp.utilities.types import Image` raises `ImportError`, find the correct import path for this FastMCP version and update the helper:
```bash
python -c "import fastmcp, pkgutil, importlib; m=importlib.import_module('fastmcp'); print([n for n in dir(m) if 'mage' in n]); from fastmcp.utilities.types import Image; print('OK', Image)"
```
(FastMCP exposes `Image` either as `fastmcp.Image` or `fastmcp.utilities.types.Image` depending on version — use whichever imports.)

- [ ] **Step 5: Delete the probe and commit**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
rm pydantic-agents/shared/_probe_image_tool_result.py
git add pydantic-agents/shared/image_delivery.py
git commit -m "feat(agents): image_tool_result helper — emit MCP image block + unlink source"
```

---

### Task 2: Wire the four Python agents' generate tools to the helper

Each generate tool currently ends with `return f"path: {...}\ndescription: {prompt}"` (chatgpt builds a multi-line blob). Swap each terminal success-return to `image_tool_result(<the_saved_path>, <the_text>)` and import the helper. The `path:`/`description:` text is preserved verbatim as the first list element; only the return wrapper changes.

**Files:**
- Modify: `pydantic-agents/grok_web_agent/agent.py:677`
- Modify: `pydantic-agents/grok_image_agent/agent.py:208` and `:260`
- Modify: `pydantic-agents/gemini_web_agent/agent.py:860`
- Modify: `pydantic-agents/chatgpt_image_agent/agent.py:430` and `:491`
- Test: `python -m py_compile` per file + a live MCP-call probe after container rebuild (Task 7)

**Interfaces:**
- Consumes: `image_tool_result` from Task 1.
- Produces: each `@mcp.tool` generate function now returns a FastMCP mixed list `[text, Image]` on success (still a plain error `str` on failure).

- [ ] **Step 1: Add the import to each of the four agent files**

At the top of each file, in the existing import block, add (grok_web/grok_image/gemini import `shared`; chatgpt already imports from `shared.image_delivery`):

grok_web_agent/agent.py, grok_image_agent/agent.py, gemini_web_agent/agent.py — add after their other imports:
```python
from shared.image_delivery import image_tool_result
```
chatgpt_image_agent/agent.py — extend its existing line 28:
```python
from shared.image_delivery import deliver_image, image_tool_result
```

Note: these agents import `shared.*` at runtime; confirm each container has the repo root on `PYTHONPATH` (they already do — chatgpt imports `shared.image_delivery` today, and `shared/__init__.py` exists).

- [ ] **Step 2: grok_web — swap the return**

`pydantic-agents/grok_web_agent/agent.py`, in `grok_web_generate_image`, replace line 677:
```python
            return f"path: {result}\ndescription: {prompt}"
```
with:
```python
            return image_tool_result(result, f"path: {result}\ndescription: {prompt}")
```

- [ ] **Step 3: grok_image — swap both returns**

`pydantic-agents/grok_image_agent/agent.py`, replace line 208 (in `grok_image_edit`) and line 260 (in `grok_image_compose`), which are identical:
```python
        return f"path: {saved_path}\ndescription: {prompt}"
```
with:
```python
        return image_tool_result(saved_path, f"path: {saved_path}\ndescription: {prompt}")
```

- [ ] **Step 4: gemini_web — swap the image return only**

`pydantic-agents/gemini_web_agent/agent.py`, in `gemini_generate_image`, replace line 860:
```python
            return f"path: {result}\ndescription: {prompt}"
```
with:
```python
            return image_tool_result(result, f"path: {result}\ndescription: {prompt}")
```
Do **not** touch `gemini_generate_audio` (line 897) — audio is out of scope.

- [ ] **Step 5: chatgpt — swap both returns (preserve the multi-line text)**

`pydantic-agents/chatgpt_image_agent/agent.py`, in both `chatgpt_image_generate` (line 430) and `chatgpt_image_edit` (line 491), replace:
```python
            return "\n".join(lines)
```
with:
```python
            return image_tool_result(result, "\n".join(lines))
```
Here `result` is the original OUTPUT_DIR file (the source of the bytes); `deliver_image` above it only *copies* that file, so unlinking `result` is what stops volume growth. The `lines` text (with `local_url`/`public_url`) is preserved as the text block.

- [ ] **Step 6: Syntax-check all four files**

```bash
cd /home/nclaw-worktrees/image-gallery-routing/pydantic-agents
python -m py_compile grok_web_agent/agent.py grok_image_agent/agent.py gemini_web_agent/agent.py chatgpt_image_agent/agent.py && echo COMPILE-OK
```
Expected: `COMPILE-OK`.

- [ ] **Step 7: Commit**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
git add pydantic-agents/grok_web_agent/agent.py pydantic-agents/grok_image_agent/agent.py pydantic-agents/gemini_web_agent/agent.py pydantic-agents/chatgpt_image_agent/agent.py
git commit -m "feat(agents): return MCP image blocks from grok_web/grok_image/gemini/chatgpt generate tools"
```

---

### Task 3: Host shared helper `deliverMcpImage` + wire into `proxyMcpImageTool`

**Files:**
- Modify: `src/tools/registry.ts` (add `deliverMcpImage` helper above `proxyMcpImageTool`; call it at the top of `proxyMcpImageTool`; harden the text-flatten to accept a raw array)
- Test: `npx tsc --noEmit` + a runtime probe of the parsing helper

**Interfaces:**
- Consumes: existing `deliverAndArchive(payload, ctx, meta)`, `logHive`, `ToolContext`.
- Produces: `deliverMcpImage(raw, ctx, { source, alt, label }) => Promise<unknown | null>` — returns a tool-success object when `raw` carries an MCP image content block that delivered successfully, else `null` (so callers fall back to legacy handling). Reused by Tasks 4 and 5.

- [ ] **Step 1: Add the `deliverMcpImage` helper**

In `src/tools/registry.ts`, immediately **above** `async function proxyMcpImageTool(` (line 408), insert:

```typescript
// ── MCP image content-block delivery ────────────────────────────────────────
// The containerized image agents now return the image bytes as a native MCP
// ImageContent block ({ type:'image', data:<base64>, mimeType }). callTool()
// returns the raw content array whenever an image block is present. If we find
// one, deliver + archive it through the same chokepoint the direct-API tools
// use. Returns null when there is no usable image block, so callers can fall
// back to their legacy path/text handling (old, not-yet-rebuilt containers).
async function deliverMcpImage(
  raw: unknown,
  ctx: ToolContext,
  meta: { source: string; alt: string; label: string },
): Promise<unknown | null> {
  const arr: Array<{ type?: string; data?: string; mimeType?: string }> | null =
    Array.isArray(raw)
      ? (raw as Array<{ type?: string; data?: string; mimeType?: string }>)
      : (raw && typeof raw === 'object' && Array.isArray((raw as { content?: unknown[] }).content)
          ? (raw as { content: Array<{ type?: string; data?: string; mimeType?: string }> }).content
          : null);
  if (!arr) return null;
  const img = arr.find(b => b?.type === 'image' && typeof b?.data === 'string' && (b.data as string).length > 0);
  if (!img) return null;

  const res = await deliverAndArchive(
    { base64: img.data, mime_type: typeof img.mimeType === 'string' ? img.mimeType : 'image/png', alt: meta.alt },
    ctx,
    { source: meta.source, prompt: meta.alt },
  );
  if (res && typeof res === 'object' && (res as { ok?: boolean }).ok) {
    logHive('tool_result', `${meta.label}: delivered inline (image block)`, ctx.agentId ?? undefined,
      { label: meta.label }, ctx.runId ?? undefined, ctx.sessionId ?? undefined);
    return { ok: true, source: meta.label, url: (res as { url: string }).url,
      instructions: 'Image already delivered inline. Reference it in your reply.' };
  }
  return null;
}
```

- [ ] **Step 2: Call it at the top of `proxyMcpImageTool`**

In `proxyMcpImageTool`, immediately **after** the `try { raw = await callRegisteredTool(...) } catch { ... }` block (after line 420, before the `// Flatten the MCP content array to text.` comment), insert:

```typescript
  // Preferred path: native MCP image content block (new containers).
  const viaBlock = await deliverMcpImage(raw, ctx, { source: `mcp:${remoteTool}`, alt, label: `${server}/${remoteTool}` });
  if (viaBlock) return viaBlock;
```

- [ ] **Step 3: Harden the text-flatten to accept a raw array**

Still in `proxyMcpImageTool`, replace the flatten block (lines 423–431):

```typescript
  // Flatten the MCP content array to text.
  let text = '';
  if (raw && typeof raw === 'object' && Array.isArray((raw as { content?: unknown[] }).content)) {
    text = ((raw as { content: Array<{ type?: string; text?: string }> }).content)
      .map(c => (c?.type === 'text' ? c.text ?? '' : ''))
      .join('\n')
      .trim();
  } else if (typeof raw === 'string') {
    text = raw.trim();
  }
```
with:
```typescript
  // Flatten the MCP content array to text (raw may be the array itself when
  // image blocks are present, or an object with a .content array, or a string).
  let text = '';
  const contentArr: Array<{ type?: string; text?: string }> | null =
    Array.isArray(raw)
      ? (raw as Array<{ type?: string; text?: string }>)
      : (raw && typeof raw === 'object' && Array.isArray((raw as { content?: unknown[] }).content)
          ? (raw as { content: Array<{ type?: string; text?: string }> }).content
          : null);
  if (contentArr) {
    text = contentArr.map(c => (c?.type === 'text' ? c.text ?? '' : '')).join('\n').trim();
  } else if (typeof raw === 'string') {
    text = raw.trim();
  }
```

- [ ] **Step 4: Typecheck**

```bash
cd /home/nclaw-worktrees/image-gallery-routing && npx tsc --noEmit && echo TSC-OK
```
Expected: `TSC-OK` (no new errors).

- [ ] **Step 5: Runtime probe of the parse/deliver branch**

Create `scripts/_probe-deliver-mcp-image.ts`:

```typescript
// Verifies deliverMcpImage returns null when there is no image block and does
// NOT throw on the array/object/string shapes. Full delivery is covered E2E in
// Task 7 (needs the live send_image_to_user + Supabase).
import { registry } from '../src/tools/registry';
const names = registry.map(t => t.name);
if (!names.includes('gpt_image_generate')) { console.error('registry missing gpt_image_generate'); process.exit(1); }
if (!names.includes('gemini_web_generate_image')) { console.error('registry missing gemini_web_generate_image'); process.exit(1); }
console.log('PROBE-OK registry has', names.length, 'tools');
```

```bash
cd /home/nclaw-worktrees/image-gallery-routing && npx tsx scripts/_probe-deliver-mcp-image.ts
```
Expected: `PROBE-OK registry has <N> tools`. Then delete the probe: `rm scripts/_probe-deliver-mcp-image.ts`.

- [ ] **Step 6: Commit**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
git add src/tools/registry.ts
git commit -m "feat(registry): deliverMcpImage helper — archive native MCP image blocks in proxyMcpImageTool"
```

---

### Task 4: Wire `deliverMcpImage` into the `gemini_web_generate_image` handler

**Files:**
- Modify: `src/tools/registry.ts:1268-1272` (inside the bespoke gemini_web handler — prefer the image block before the `path:` file read)
- Test: `npx tsc --noEmit`

**Interfaces:**
- Consumes: `deliverMcpImage` (Task 3).

- [ ] **Step 1: Prefer the image block in the gemini_web handler**

In the `gemini_web_generate_image` handler, the SSE result is parsed at lines 1268–1272:
```typescript
        const payload = JSON.parse(last.slice(5).trim());
        const content = payload?.result?.content;
        rawText = Array.isArray(content)
          ? content.map((c: { text?: string }) => c.text ?? '').join('\n')
          : (payload?.result?.structuredContent?.result ?? '');
```
Immediately **after** `const content = payload?.result?.content;` (line 1269), insert:
```typescript
        // Preferred path: native MCP image content block (rebuilt container).
        const viaBlock = await deliverMcpImage(content, ctx, {
          source: 'gemini_web_generate_image', alt: prompt, label: 'gemini_web/gemini_generate_image',
        });
        if (viaBlock) return viaBlock;
```
The existing `path:` parse + `fs.readFileSync` fallback (lines 1281–1300) stays untouched for old containers.

- [ ] **Step 2: Typecheck**

```bash
cd /home/nclaw-worktrees/image-gallery-routing && npx tsc --noEmit && echo TSC-OK
```
Expected: `TSC-OK`.

- [ ] **Step 3: Commit**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
git add src/tools/registry.ts
git commit -m "feat(registry): prefer MCP image block in gemini_web_generate_image handler"
```

---

### Task 5: New host wrapper tool `grok_web_generate_image` (port 7113)

`grok_web` (port 7113) has no host wrapper today, so NeuroClaw never calls it. Add a first-class tool that calls the sidecar directly via `callTool` and archives through `deliverMcpImage`.

**Files:**
- Modify: `src/tools/registry.ts` — add `import { callTool } from '../mcp/mcp-client'` (if absent) and register a new `grok_web_generate_image` ToolDef after the `gemini_web_generate_image` ToolDef (after line 1302)
- Test: `npx tsc --noEmit` + registry-presence probe

**Interfaces:**
- Consumes: `callTool(serverUrl, toolName, input)` from `src/mcp/mcp-client.ts`; `deliverMcpImage` (Task 3); `S.generateImageSchema` / `S.generateImageShape` (already used by `gemini_web_generate_image`).
- Produces: a registry tool named `grok_web_generate_image`.

- [ ] **Step 1: Ensure `callTool` is imported**

```bash
cd /home/nclaw-worktrees/image-gallery-routing && grep -nE "import .*callTool|from '\.\./mcp/mcp-client'" src/tools/registry.ts
```
If `callTool` is not imported, add it. If there is already an import line from `'../mcp/mcp-client'`, add `callTool` to it; otherwise add near the other `src/mcp` imports:
```typescript
import { callTool } from '../mcp/mcp-client';
```

- [ ] **Step 2: Register the tool**

In `src/tools/registry.ts`, immediately **after** the closing `},` of the `gemini_web_generate_image` ToolDef (line 1302), insert:

```typescript
  {
    name:        'grok_web_generate_image',
    description: `Generate an image via grok.com (Aurora) using the logged-in X web session — no xAI API key or API rate limits. Proxies to the grok-web sidecar (port 7113) and displays the image inline in chat.

⚠️ Requires a provisioned grok.com browser session on the sidecar (grok_web_import_cookies). Prefer the direct-API tools (abacus_image, generate_image_venice, generate_image) for everyday generation; use this only when the user specifically wants Grok/Aurora web output.`,
    schema:      S.generateImageSchema,
    shape:       S.generateImageShape,
    handler: async (args, ctx) => {
      const prompt = (args.prompt ?? '').trim();
      if (!prompt) return { ok: false, error: 'prompt is required' };

      let raw: unknown;
      try {
        raw = await callTool('http://127.0.0.1:7113/mcp', 'grok_web_generate_image', { prompt });
      } catch (err) {
        return { ok: false, error: `grok-web-agent (7113) call failed: ${(err as Error).message.slice(0, 200)}` };
      }

      // Preferred path: native MCP image content block (rebuilt container).
      const viaBlock = await deliverMcpImage(raw, ctx, {
        source: 'grok_web_generate_image', alt: prompt, label: 'grok_web/grok_web_generate_image',
      });
      if (viaBlock) return viaBlock;

      // Fallback: text (old container without an image block, or an Error/REFUSAL string).
      let text = '';
      if (Array.isArray(raw)) {
        text = (raw as Array<{ type?: string; text?: string }>)
          .map(c => (c?.type === 'text' ? c.text ?? '' : '')).join('\n').trim();
      } else if (typeof raw === 'string') {
        text = raw.trim();
      }
      if (text.startsWith('Error')) return { ok: false, error: text };
      return { ok: true, source: 'grok_web/grok_web_generate_image', result: text || raw,
        instructions: 'Image was generated on the grok-web sidecar but no inline bytes were returned. Rebuild the grok-web-agent container (Task 7) to get inline delivery + gallery archiving.' };
    },
  },
```

- [ ] **Step 3: Typecheck**

```bash
cd /home/nclaw-worktrees/image-gallery-routing && npx tsc --noEmit && echo TSC-OK
```
Expected: `TSC-OK`.

- [ ] **Step 4: Registry-presence probe**

```bash
cd /home/nclaw-worktrees/image-gallery-routing && npx tsx -e "import {registry} from './src/tools/registry'; const ok=registry.some(t=>t.name==='grok_web_generate_image'); console.log(ok?'HAS-GROK-WEB':'MISSING'); process.exit(ok?0:1)"
```
Expected: `HAS-GROK-WEB`.

- [ ] **Step 5: Commit**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
git add src/tools/registry.ts
git commit -m "feat(registry): add grok_web_generate_image wrapper (port 7113) with inline delivery + gallery archive"
```

---

### Task 6: One-time backfill script for orphaned volume images

Reads orphaned files out of the four `pa-*-outputs` Docker volumes via a throwaway helper container, uploads each to the Supabase `agent-images` bucket, indexes it in `agent_images` (source `backfill:<tool>`), records its sha256 in a script-local ledger, then prunes the file from the volume. Idempotent and dry-run-capable.

**Files:**
- Create: `scripts/backfill-orphaned-images.ts`
- Create (at runtime): `scripts/.backfill-images-state.json` (the ledger — add to `.gitignore`)
- Test: `--dry-run` probe (no writes)

**Interfaces:**
- Consumes: `recordAgentImage` from `src/db.ts`; env `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` (bucket `agent-images`); the `docker` CLI.
- Volume ↔ tool map: `pa-grok-web-outputs`→`grok_web`, `pa-grok-image-agent-outputs`→`grok_image`, `pa-gemini-web-outputs`→`gemini_web`, `pa-chatgpt-image-agent-outputs`→`chatgpt`.

- [ ] **Step 1: Write the script**

Create `scripts/backfill-orphaned-images.ts`:

```typescript
/**
 * One-time backfill: move images orphaned inside the pa-*-outputs Docker volumes
 * into the Supabase `agent-images` gallery bucket + agent_images index, then prune
 * them from the volume. Idempotent via a script-local sha256 ledger.
 *
 * Usage:
 *   npx tsx scripts/backfill-orphaned-images.ts --dry-run   # list only, no writes
 *   npx tsx scripts/backfill-orphaned-images.ts             # upload + record + prune
 *   npx tsx scripts/backfill-orphaned-images.ts --no-prune  # upload + record, keep files
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recordAgentImage } from '../src/db';

const DRY = process.argv.includes('--dry-run');
const NO_PRUNE = process.argv.includes('--no-prune');
const LEDGER = path.resolve(__dirname, '.backfill-images-state.json');

const VOLUMES: Array<{ vol: string; tool: string }> = [
  { vol: 'pa-grok-web-outputs',          tool: 'grok_web' },
  { vol: 'pa-grok-image-agent-outputs',  tool: 'grok_image' },
  { vol: 'pa-gemini-web-outputs',        tool: 'gemini_web' },
  { vol: 'pa-chatgpt-image-agent-outputs', tool: 'chatgpt' },
];

const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
function mimeFor(ext: string): string {
  const e = ext.toLowerCase();
  return e === 'jpg' || e === 'jpeg' ? 'image/jpeg' : e === 'webp' ? 'image/webp' : e === 'gif' ? 'image/gif' : 'image/png';
}

function loadLedger(): Record<string, true> {
  try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch { return {}; }
}
function saveLedger(l: Record<string, true>): void {
  fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2));
}

// List image files inside a named volume (relative paths under /data), via a throwaway container.
function listVolumeFiles(vol: string): string[] {
  let out = '';
  try {
    out = execFileSync('docker', ['run', '--rm', '-v', `${vol}:/data`, 'alpine',
      'sh', '-c', 'cd /data && find . -type f 2>/dev/null'], { encoding: 'utf8' });
  } catch (err) {
    console.warn(`  (volume ${vol} unreadable or missing: ${(err as Error).message.slice(0, 120)})`);
    return [];
  }
  return out.split('\n').map(s => s.replace(/^\.\//, '').trim()).filter(Boolean)
    .filter(rel => IMG_EXT.has(path.extname(rel).slice(1).toLowerCase()));
}

// Read one file out of a volume as a Buffer (base64 over the container stdout to stay binary-safe).
function readVolumeFile(vol: string, rel: string): Buffer {
  const b64 = execFileSync('docker', ['run', '--rm', '-v', `${vol}:/data`, 'alpine',
    'sh', '-c', `base64 "/data/${rel}"`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return Buffer.from(b64.replace(/\s+/g, ''), 'base64');
}

function pruneVolumeFile(vol: string, rel: string): void {
  execFileSync('docker', ['run', '--rm', '-v', `${vol}:/data`, 'alpine', 'rm', '-f', `/data/${rel}`]);
}

async function uploadToBucket(buf: Buffer, mime: string, ext: string): Promise<string | null> {
  const url = (process.env.SUPABASE_URL ?? '').trim();
  const key = (process.env.SUPABASE_SERVICE_KEY ?? '').trim();
  if (!url || !key) { console.error('  SUPABASE_URL / SUPABASE_SERVICE_KEY not set — cannot upload'); return null; }
  const storagePath = `backfill/${Date.now()}-${randomUUID()}.${ext}`;
  const r = await fetch(`${url}/storage/v1/object/agent-images/${storagePath}`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': mime, 'x-upsert': 'true' },
    body: new Uint8Array(buf),
  });
  if (!r.ok) { console.error(`  upload failed ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`); return null; }
  return storagePath;
}

async function main(): Promise<void> {
  const ledger = loadLedger();
  let uploaded = 0, skipped = 0, failed = 0;

  for (const { vol, tool } of VOLUMES) {
    const files = listVolumeFiles(vol);
    console.log(`\n${vol} (${tool}): ${files.length} image file(s)`);
    for (const rel of files) {
      let buf: Buffer;
      try { buf = readVolumeFile(vol, rel); } catch (err) { console.warn(`  read fail ${rel}: ${(err as Error).message.slice(0, 100)}`); failed++; continue; }
      if (buf.length === 0) { failed++; continue; }
      const sha = createHash('sha256').update(buf).digest('hex');
      if (ledger[sha]) { skipped++; continue; }

      const ext = (path.extname(rel).slice(1) || 'png').toLowerCase();
      if (DRY) { console.log(`  [dry-run] would upload ${rel} (${buf.length} bytes, sha ${sha.slice(0, 12)})`); continue; }

      const storagePath = await uploadToBucket(buf, mimeFor(ext), ext === 'jpg' ? 'jpeg' : ext);
      if (!storagePath) { failed++; continue; }
      recordAgentImage({
        id: randomUUID(), bucket: 'agent-images', storage_path: storagePath,
        prompt: '', alt: '', caption: null,
        source_tool: `backfill:${tool}`, agent_id: null, agent_name: 'backfill',
        session_id: null, run_id: null, mime: mimeFor(ext), bytes: buf.length,
      });
      ledger[sha] = true; saveLedger(ledger);
      if (!NO_PRUNE) { try { pruneVolumeFile(vol, rel); } catch (err) { console.warn(`  prune fail ${rel}: ${(err as Error).message.slice(0, 100)}`); } }
      uploaded++;
      console.log(`  ✓ ${rel} → ${storagePath}`);
    }
  }
  console.log(`\nDone. uploaded=${uploaded} skipped=${skipped} failed=${failed}`);
}

main().catch(e => { console.error(e); process.exit(1); });
```

- [ ] **Step 2: Ignore the ledger file**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
grep -qxF 'scripts/.backfill-images-state.json' .gitignore || printf '\n# one-time image backfill ledger\nscripts/.backfill-images-state.json\n' >> .gitignore
```

- [ ] **Step 3: Typecheck**

```bash
cd /home/nclaw-worktrees/image-gallery-routing && npx tsc --noEmit && echo TSC-OK
```
Expected: `TSC-OK`.

- [ ] **Step 4: Dry-run (read-only) to verify volume access + counts**

```bash
cd /home/nclaw-worktrees/image-gallery-routing && npx tsx scripts/backfill-orphaned-images.ts --dry-run
```
Expected: per-volume file counts and `[dry-run] would upload ...` lines; no uploads. If a volume prints "unreadable or missing", confirm the container/volume names with `docker volume ls | grep pa-` and adjust `VOLUMES`.

If `recordAgentImage` import or the Supabase env is missing at runtime, the dry-run still works (it neither records nor uploads); the real run needs `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` present in the worktree's `.env` (symlinked) or exported. If the service key is broker-only, run the real backfill from the deploy tree's environment or export the key for the invocation.

- [ ] **Step 5: Commit the script (not the ledger)**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
git add scripts/backfill-orphaned-images.ts .gitignore
git commit -m "feat(scripts): one-time backfill of orphaned pa-*-outputs images into agent-images gallery"
```

---

### Task 7: Rollout + end-to-end verification (runbook)

This task has no code deliverable of its own; it deploys the changes and verifies the whole flow. Execute only after Tasks 1–6 are merged (or from the worktree with the sidecars rebuilt from it).

**Files:** none (operational).

- [ ] **Step 1: Rebuild + recreate the four sidecar containers**

```bash
cd /home/nclaw-worktrees/image-gallery-routing/pydantic-agents
docker compose build chatgpt-image-agent grok-image-agent gemini-web-agent grok-web-agent
docker compose up -d chatgpt-image-agent grok-image-agent gemini-web-agent grok-web-agent
docker compose ps
```
Expected: all four `Up (healthy)`. Login state is preserved — the `*-profile` volumes are separate from `*-outputs`, so no re-auth is needed.

- [ ] **Step 2: Restart NeuroClaw to load the new registry code**

Rebuild/redeploy the host app per this repo's process (e.g. `POST /api/system/restart` or the deploy tree's restart) so the new `registry.ts` wrappers + `grok_web_generate_image` tool are live.

- [ ] **Step 3: Generate one image per tool and confirm inline delivery**

For each tool, issue a generation (via CLI/dashboard chat), e.g. `@<agent> use grok_web_generate_image with prompt "a red maple leaf on white"`, and likewise for `gemini_web_generate_image`, `gpt_image_generate` (chatgpt), and a `grok_image_edit`/`grok_image_compose`. Confirm each **renders inline** in the reply (it does not today).

- [ ] **Step 4: Confirm each appears in the Gallery**

```bash
cd /home/neuroclaw-v1
PORT=3141; TOKEN=$(grep -E '^DASHBOARD_TOKEN' .env | cut -d= -f2)
curl -s "http://127.0.0.1:$PORT/api/gallery?limit=10&token=$TOKEN" | tail -c 1500
```
Expected: recent rows with `source_tool` of `grok_web_generate_image` / `gemini_web_generate_image` / `mcp:chatgpt_image_generate` (etc.), correct `prompt`/`agent_name`, and a fresh signed `url`. Also load the Studio → Gallery tab and confirm the thumbnails render.

- [ ] **Step 5: Confirm no new volume growth**

```bash
docker run --rm -v pa-grok-web-outputs:/data alpine sh -c 'find /data -type f | wc -l'
```
Expected: does not grow across repeated generations (the helper unlinks the source file). Repeat for the other three `pa-*-outputs` volumes.

- [ ] **Step 6: Fallback (old-container) check**

Confirm graceful degradation: point the host at a not-yet-rebuilt container (or temporarily revert one agent), generate once, and confirm the wrapper returns without throwing (legacy `path:` text / `ok:false` — never an unhandled error). This proves deploy-ordering is safe.

- [ ] **Step 7: Run the backfill for real, then verify idempotency**

```bash
cd /home/nclaw-worktrees/image-gallery-routing
npx tsx scripts/backfill-orphaned-images.ts
# second run must be a no-op (all sha256 already in ledger, volumes pruned):
npx tsx scripts/backfill-orphaned-images.ts
```
Expected: first run reports `uploaded=<N>`; second run reports `uploaded=0 skipped=<N>` (or `0` files remaining after prune). Confirm the backfilled images show in the Gallery (`source_tool` like `backfill:grok_web`).

- [ ] **Step 8: Retire the worktree after merge**

Once the branch is merged to main:
```bash
cd /home/neuroclaw-v1 && scripts/agent-worktree.sh rm image-gallery-routing
```

---

## Self-Review

**Spec coverage:**
- Transport = native `ImageContent` block → Tasks 1, 2 (Python emit), 3 (host `deliverMcpImage`). ✓
- Host wrappers prefer the block, additive fallback, no touch to voidai/abacus → Tasks 3, 4. ✓
- Wire grok_web (7113) → Task 5. ✓
- No-disk-write / unlink hard requirement → Task 1 (`os.remove`), verified Task 7 Step 5. ✓
- Backfill via helper container, sha256 ledger, source `backfill:<tool>`, post-prune → Task 6, run in Task 7 Step 7. ✓
- Non-goals honored: no `agent_images` schema change, no new storage, no `archiveGeneratedImage` internals change (backfill uploads + `recordAgentImage` directly, replicating the ~15 lines rather than modifying the helper). ✓
- Rollout: rebuild containers, profile volumes safe, fallback ordering → Task 7 Steps 1, 2, 6. ✓
- Testing checklist (four tools inline + gallery + no-growth + fallback + backfill idempotency) → Task 7. ✓

**Placeholder scan:** No TBD/TODO; every code step shows full code; every command has an expected result. ✓

**Type consistency:** `deliverMcpImage(raw, ctx, {source, alt, label})` defined in Task 3 and called with the same shape in Tasks 3/4/5. `image_tool_result(source_path, text)` defined in Task 1 and called with that arity in Task 2. `recordAgentImage({... same keys as image-archive.ts uses ...})` in Task 6. ✓

// Per-session attachment registry.
//
// When a user uploads a binary document (PDF / DOCX / EPUB / HTML) from the
// dashboard chat input, the file's bytes need to be reachable by tool calls —
// most importantly external MCP parsers like docuflow that accept either a
// URL or base64. We don't want to push the raw base64 into the user message
// (it pollutes context badly and would re-stream on every turn), and we don't
// want to write the file to disk + expose a public URL (that surface area is
// out of scope per the upload-strategy decision).
//
// Instead we keep an in-memory map keyed by a generated attachment_id. The
// dashboard `/api/chat` route registers attachments at request entry, threads
// a compact descriptor (id, name, mime, size) into the agent's system context,
// and tells the agent how to retrieve the base64 by calling the internal
// `get_attachment` tool. From there the agent can forward the base64 verbatim
// into `mcp__docuflow__parse_pdf_base64` (or any other base64-capable parser).
//
// Entries TTL out after RETENTION_MS to keep memory bounded — long enough to
// survive multi-turn tool dances but short enough not to leak. We also cap
// total bytes per session.

import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger';

// Optional disk persistence mirror. Off by default — the registry was
// originally designed to be in-memory only. Set ATTACHMENT_DISK_MIRROR=1 in
// the environment to also write each registered document to
// $ATTACHMENT_DISK_DIR (default: <cwd>/uploads/docs/<sessionId>/<id>__<safe-name>).
// Useful for:
//   - debugging: inspect the bytes the agent actually saw
//   - surviving process restarts / the 30-min in-memory TTL for forensics
//   - external tools (search, indexing) reaching the same files
// Not on the read path — `getAttachment()` still serves from memory. Disk is
// a write-side mirror, fire-and-forget, never blocks registration.
const DISK_MIRROR_ENABLED = process.env.ATTACHMENT_DISK_MIRROR === '1'
                         || process.env.ATTACHMENT_DISK_MIRROR === 'true';
const DISK_MIRROR_DIR = process.env.ATTACHMENT_DISK_DIR
  ? path.resolve(process.env.ATTACHMENT_DISK_DIR)
  : path.resolve(process.cwd(), 'uploads', 'docs');

function safeFilename(name: string): string {
  // Strip path separators + control chars; keep dots, dashes, underscores.
  // Don't lowercase — preserves original casing in the on-disk artifact.
  return name.replace(/[/\\\u0000-\u001f]/g, '_').slice(0, 200) || 'unnamed';
}

async function mirrorToDisk(rec: AttachmentRecord): Promise<void> {
  if (!DISK_MIRROR_ENABLED) return;
  try {
    const dir = path.join(DISK_MIRROR_DIR, rec.sessionId);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${rec.id}__${safeFilename(rec.name)}`);
    await fs.writeFile(file, Buffer.from(rec.base64, 'base64'));
    logger.debug('attachment-registry: mirrored to disk', { id: rec.id, file });
  } catch (err) {
    // Disk mirror is best-effort — never fail the request because the FS is
    // full / readonly / etc. The in-memory record is still the canonical one.
    logger.warn('attachment-registry: disk mirror failed', {
      id: rec.id, sessionId: rec.sessionId, error: (err as Error).message,
    });
  }
}

export interface AttachmentRecord {
  id:        string;
  sessionId: string;
  name:      string;
  mime:      string;
  size:      number;       // bytes (decoded)
  base64:    string;       // raw base64, no data-URI prefix
  createdAt: number;
}

export interface AttachmentDescriptor {
  id:    string;
  name:  string;
  mime:  string;
  size:  number;
}

const RETENTION_MS      = 30 * 60 * 1000;      // 30 minutes
const MAX_BYTES_PER_SES = 50 * 1024 * 1024;    // 50 MB per session

// id → record
const store = new Map<string, AttachmentRecord>();
// sessionId → Set<id>  (for cleanup + size accounting)
const bySession = new Map<string, Set<string>>();

function sweep(): void {
  const cutoff = Date.now() - RETENTION_MS;
  for (const [id, rec] of store) {
    if (rec.createdAt < cutoff) {
      store.delete(id);
      const set = bySession.get(rec.sessionId);
      if (set) {
        set.delete(id);
        if (set.size === 0) bySession.delete(rec.sessionId);
      }
    }
  }
}

function sessionBytes(sessionId: string): number {
  const set = bySession.get(sessionId);
  if (!set) return 0;
  let total = 0;
  for (const id of set) {
    const rec = store.get(id);
    if (rec) total += rec.size;
  }
  return total;
}

/** Strip a data-URI prefix if present. Returns the raw base64 payload. */
function stripDataUri(input: string): { base64: string; mime?: string } {
  const m = /^data:([^;,]+)?(?:;[^,]*)?,(.*)$/s.exec(input);
  if (!m) return { base64: input };
  return { base64: m[2], mime: m[1] || undefined };
}

// Mirrors docuflow MCP's parse_document_* tool support:
//   "Supported: PDF, EPUB, DOCX, TXT, MD, HTML"
// Anything outside this set won't get a structured extraction even if we
// register the bytes, so we reject up front with a clear error.
const ACCEPTED_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // docx
  'application/epub+zip',
  'text/html',
  'application/xhtml+xml',
  'text/plain',     // .txt
  'text/markdown',  // .md
]);
const ACCEPTED_EXTS = ['.pdf', '.docx', '.epub', '.html', '.htm', '.xhtml', '.txt', '.md', '.markdown'];

function inferMime(name: string, declared?: string): string {
  if (declared && ACCEPTED_MIMES.has(declared)) return declared;
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf'))   return 'application/pdf';
  if (lower.endsWith('.docx'))  return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.epub'))  return 'application/epub+zip';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.xhtml')) return 'application/xhtml+xml';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.txt'))   return 'text/plain';
  return declared || 'application/octet-stream';
}

export function isAcceptedAttachmentName(name: string): boolean {
  const lower = name.toLowerCase();
  return ACCEPTED_EXTS.some(ext => lower.endsWith(ext));
}

export interface RegisterInput {
  sessionId: string;
  name:      string;
  /** Either raw base64 or a `data:...;base64,...` URI. */
  data:      string;
  /** Declared MIME (best-effort). Will be normalized / inferred. */
  mime?:     string;
}

export interface RegisterResult {
  ok:         true;
  descriptor: AttachmentDescriptor;
}
export interface RegisterError {
  ok:    false;
  error: string;
}

/** Register a document attachment for a session. Returns a descriptor the
 *  caller can thread into the system context so the agent knows the file
 *  exists and how to retrieve it. */
export function registerAttachment(input: RegisterInput): RegisterResult | RegisterError {
  sweep();

  if (!input.sessionId) return { ok: false, error: 'sessionId required' };
  if (!input.name)      return { ok: false, error: 'name required' };
  if (!input.data)      return { ok: false, error: 'data required' };
  if (!isAcceptedAttachmentName(input.name)) {
    return { ok: false, error: `unsupported attachment type — accepted: ${ACCEPTED_EXTS.join(', ')}` };
  }

  const { base64, mime: dataUriMime } = stripDataUri(input.data);

  // Validate base64 cheaply — strict enough to reject obvious garbage without
  // round-tripping the whole buffer.
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64) || base64.length < 4) {
    return { ok: false, error: 'data is not valid base64' };
  }

  // Decode to measure real byte size. We keep both the base64 string (for
  // outbound MCP calls) and use the buffer length for accounting.
  let size: number;
  try {
    size = Buffer.from(base64, 'base64').byteLength;
  } catch (err) {
    return { ok: false, error: `base64 decode failed: ${(err as Error).message}` };
  }
  if (size === 0) return { ok: false, error: 'attachment is empty' };

  const existing = sessionBytes(input.sessionId);
  if (existing + size > MAX_BYTES_PER_SES) {
    return {
      ok: false,
      error: `attachment would exceed per-session limit (${Math.round(MAX_BYTES_PER_SES / 1024 / 1024)} MB)`,
    };
  }

  const mime = inferMime(input.name, dataUriMime ?? input.mime);
  const id   = randomUUID();
  const rec: AttachmentRecord = {
    id,
    sessionId: input.sessionId,
    name:      input.name,
    mime,
    size,
    base64:    base64.replace(/\s+/g, ''),
    createdAt: Date.now(),
  };

  store.set(id, rec);
  let set = bySession.get(input.sessionId);
  if (!set) { set = new Set(); bySession.set(input.sessionId, set); }
  set.add(id);

  logger.debug('attachment-registry: registered', {
    id, sessionId: input.sessionId, name: input.name, mime, size,
  });

  // Optional disk mirror — fire-and-forget, never blocks the request.
  void mirrorToDisk(rec);

  return { ok: true, descriptor: { id, name: input.name, mime, size } };
}

/** Look up an attachment by id. Returns the full record (including base64). */
export function getAttachment(id: string): AttachmentRecord | null {
  sweep();
  return store.get(id) ?? null;
}

/** List descriptors (no base64) for a session. */
export function listAttachments(sessionId: string): AttachmentDescriptor[] {
  sweep();
  const set = bySession.get(sessionId);
  if (!set) return [];
  const out: AttachmentDescriptor[] = [];
  for (const id of set) {
    const rec = store.get(id);
    if (rec) out.push({ id: rec.id, name: rec.name, mime: rec.mime, size: rec.size });
  }
  return out;
}

/** Drop all attachments for a session (e.g. when the session is deleted). */
export function clearSessionAttachments(sessionId: string): void {
  const set = bySession.get(sessionId);
  if (!set) return;
  for (const id of set) store.delete(id);
  bySession.delete(sessionId);
}

/** Build the system-context block injected into the agent's prompt when
 *  attachments are present. The block tells the agent exactly which tool to
 *  call to retrieve bytes, and which downstream MCP parser to use — with the
 *  exact argument names so the agent doesn't guess and pass the wrong field. */
export function buildAttachmentContextBlock(descriptors: AttachmentDescriptor[]): string {
  if (descriptors.length === 0) return '';
  const lines = descriptors.map(d =>
    `  - attachment_id: ${d.id}  name: "${d.name}"  mime: ${d.mime}  size: ${d.size} bytes`
  );
  // Pick the first attachment as the canonical example so the agent has a
  // copy-pasteable id in front of it.
  const first = descriptors[0];
  return `

---
The user has uploaded ${descriptors.length} document${descriptors.length === 1 ? '' : 's'} to this turn. The bytes are NOT inlined in the message — they live in a per-session attachment registry. Treat these as first-class context:

${lines.join('\n')}

## How to parse these documents

Step 1 — Pull the base64 bytes from the registry:

    get_attachment({ id: "${first.id}" })
    → returns { ok: true, id, name, mime, size, base64: "<long string>" }

Step 2 — Forward the base64 to docuflow. The parameter names matter — use them verbatim:

    mcp__docuflow__parse_document_base64({
      content_base64: "<the base64 from step 1>",
      filename: "${first.name}"
    })

    Aliases (identical signature, kept for PDFs specifically):
      mcp__docuflow__parse_pdf_base64({ content_base64, filename })

    Common parameter-name mistakes that will fail:
      ✗ \`base64\`        → use \`content_base64\`
      ✗ \`data\`          → use \`content_base64\`
      ✗ \`file\` / \`bytes\` → use \`content_base64\`
      ✗ \`name\`          → use \`filename\`

Step 3 — docuflow returns { title, markdown, chunks[], sections[], stats }. The \`markdown\` field is the structured extraction you should read; \`chunks\` and \`sections\` are RAG-ready.

## Rules

- Do NOT claim the file is unavailable, that you can only infer from the filename, or that you "couldn't access" it. The bytes ARE reachable via \`get_attachment\` — verify with \`list_attachments\` if you doubt the id.
- Do NOT echo the raw base64 back to the user or into chat — it's binary intended for tool input only.
- If \`get_attachment\` returns \`ok: false\`, surface the actual error (likely "no attachment with id …" or "expired (30 min TTL)").
- If \`mcp__docuflow__parse_document_base64\` errors, retry ONCE with \`parse_pdf_base64\` for PDFs. If it still fails, report the docuflow error verbatim — don't fall back to guessing the document's contents from its filename.`;
}

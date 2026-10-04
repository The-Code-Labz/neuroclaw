// Shared image-input resolution for edit-capable tools (venice_image_edit,
// abacus_image, voidai_image, voidai_gpt_image, voidai_gemini_pro_image,
// kie_image, fal_image).
//
// Problem: agents were reading multi-MB local images (uploads or generated
// files), base64-encoding them CLIENT-SIDE (in their own context), and
// inlining the resulting megabyte-scale string as a tool_use argument. That
// balloons the tool-call payload and gets rejected/mis-handled well before it
// ever reaches the provider. Fix: accept a session upload id or a local file
// path and resolve+read the bytes SERVER-SIDE — the raw bytes never touch the
// agent's context at all.
//
// Three output "formats", matching what each provider actually expects:
//  - 'bare-base64' (Venice): bare base64 string, or an https URL passed
//    through unchanged — Venice's /image/edit accepts either directly.
//  - 'data-url' (Abacus, VoidAI trio): a full `data:<mime>;base64,...` URI,
//    or an https URL passed through unchanged (their own code fetches it).
//  - 'public-url' (KIE, fal): these REQUIRE a public https URL — base64 is
//    not accepted at all. Local bytes are staged to the public /uploads/
//    dir and returned as an absolute URL.

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getUpload } from '../system/session-uploads';
import { resolveWorkspace } from '../system/workspace';
import { checkFsBoundary } from '../system/exec-tools';

const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
};
const MIME_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The dashboard's own public static-file root — everything served under the
// `/uploads/*` web route (server.ts) lives on disk here, e.g.
// `<PUBLIC_UPLOADS_ROOT>/chat/<session>/<file>.png`.
const PUBLIC_UPLOADS_ROOT = path.resolve(process.cwd(), 'uploads');

/**
 * send_image_to_user / abacus_image / voidai_image / etc. all return a
 * server-relative web path like "/uploads/chat/<session>/<file>.png" as their
 * success `url`. That string is OS-absolute-looking (leading "/") but is NOT
 * a real filesystem path from root — it's relative to this server's own
 * `uploads/` directory (process.cwd()/uploads), the same root server.ts's
 * `/uploads/*` route serves from.
 *
 * Without this, an agent that later reuses a previously-returned image URL as
 * a `path`/`input_image` argument (e.g. "let me re-deliver the file at
 * /uploads/chat/.../foo.png") hits `path.isAbsolute('/uploads/...')` === true,
 * resolves to the literal (nonexistent) `/uploads/...` at the real filesystem
 * root, and fails checkFsBoundary with a confusing "outside EXEC_ROOT
 * (/home, /tmp)" — even though the real file lives under this server's own
 * process.cwd(), which normally IS inside the allowed roots. Recognize the
 * server's own public-URL shape first and resolve it against the real root
 * instead of falling through to the generic absolute-path branch.
 */
function resolvePublicUploadsPath(raw: string): string | null {
  if (raw !== '/uploads' && !raw.startsWith('/uploads/')) return null;
  const rel = raw.slice('/uploads/'.length).replace(/^\/+/, '');
  // path.join collapses '..' segments lexically; still boundary-checked by
  // the caller afterward, same as every other resolved path.
  return path.join(PUBLIC_UPLOADS_ROOT, rel);
}

/** Best-effort mime sniff from magic bytes — used when a bare base64 blob
 *  gives us no extension/mime hint to work with. */
function sniffMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.slice(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return 'image/png';
}

export interface ResolveCtx { agentId?: string | null; sessionId?: string | null }
export type ResolvedImage = { ok: true; value: string } | { ok: false; error: string };

/** Read raw bytes if `raw` is a session upload id (from list_uploads/get_upload),
 *  a local file path (absolute, or relative to the agent's workspace), or this
 *  server's own "/uploads/..." public web path (e.g. an image a tool already
 *  generated/archived and the caller is now re-feeding into an edit).
 *  Returns null (not an error) if it's neither, so callers fall through to
 *  their own URL/base64 handling.
 *
 * Exported so other local-file-staging call sites (e.g. the Studio /api/studio/edit
 * route's stageImageToTemp, used by grok_image_edit/grok_image_compose/gpt_image_edit)
 * can share this exact "/uploads/*" + upload-id + workspace-path resolution instead of
 * re-deriving it and drifting — see resolvePublicUploadsPath's own history of that bug.
 */
export async function readLocalBytes(raw: string, ctx: ResolveCtx): Promise<{ buf: Buffer; mime: string } | null> {
  if (UUID_RE.test(raw) && ctx.sessionId) {
    const rec = getUpload(ctx.sessionId, raw);
    if (rec?.path) {
      const buf = await fsp.readFile(rec.path);
      const ext = path.extname(rec.path).toLowerCase();
      return { buf, mime: rec.mime || IMAGE_EXT_MIME[ext] || sniffMime(buf) };
    }
  }

  // Local file path — detected by path separators + a recognized image
  // extension. A bare base64 blob never has that shape (no '/' structure,
  // no trailing dotted extension).
  const ext = path.extname(raw).toLowerCase();
  const looksLikePath = (raw.includes('/') || raw.includes('\\')) && !!IMAGE_EXT_MIME[ext];
  if (looksLikePath) {
    const resolved = resolvePublicUploadsPath(raw)
      ?? (path.isAbsolute(raw)
        ? path.resolve(raw)
        : path.resolve(resolveWorkspace(ctx.sessionId ?? null, ctx.agentId ?? null), raw));
    checkFsBoundary(resolved); // throws if outside EXEC_ROOT
    const buf = await fsp.readFile(resolved);
    return { buf, mime: IMAGE_EXT_MIME[ext] };
  }

  return null;
}

/** Stage raw bytes into the public, unauthenticated /uploads/edit-src/ dir
 *  (same serving pattern as /uploads/chat/) and return an absolute https URL
 *  built from config.dashboard.publicUrl. */
function stagePublicUrl(buf: Buffer, mime: string, ctx: ResolveCtx): string {
  const ext = MIME_EXT[mime] ?? 'png';
  const safeSession = (ctx.sessionId ?? 'orphan').replace(/[^a-zA-Z0-9._-]/g, '_');
  const filename = `${Date.now()}-${randomUUID()}.${ext}`;
  const dir = path.resolve(process.cwd(), 'uploads', 'edit-src', safeSession);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), buf);
  const url = `${config.dashboard.publicUrl}/uploads/edit-src/${safeSession}/${filename}`;
  logger.info('image-input: staged local image as public URL', { sessionId: ctx.sessionId, url, bytes: buf.length });
  return url;
}

/**
 * Resolve a tool's `input_image` argument into the exact string shape that
 * provider expects, reading local uploads/files server-side so their bytes
 * never have to round-trip through the agent's own context.
 *
 * Accepts, in all three formats: an https URL, a `data:` URI, a bare base64
 * string, a session upload id (from list_uploads), or a local file path
 * (absolute, or relative to the agent's workspace) ending in a recognized
 * image extension.
 */
export async function resolveImageInput(
  raw: string,
  ctx: ResolveCtx,
  format: 'bare-base64' | 'data-url' | 'public-url',
): Promise<ResolvedImage> {
  const input = (raw ?? '').trim();
  if (!input) return { ok: false, error: 'input_image is empty' };

  // https URL — every format accepts (or itself fetches) a URL unchanged.
  if (/^https?:\/\//i.test(input)) return { ok: true, value: input };

  if (format === 'public-url') {
    let buf: Buffer;
    let mime = 'image/png';
    try {
      if (input.startsWith('data:')) {
        const match = /^data:([^;]+);base64,(.+)$/s.exec(input);
        if (!match) return { ok: false, error: 'malformed data: URI — expected data:<mime>;base64,<payload>' };
        mime = match[1];
        buf = Buffer.from(match[2], 'base64');
      } else {
        const local = await readLocalBytes(input, ctx);
        if (local) {
          buf = local.buf; mime = local.mime;
        } else {
          buf = Buffer.from(input, 'base64');
          if (buf.length === 0) {
            return { ok: false, error: 'input_image must be a public https URL, a session upload id, a local file path, or a base64 string.' };
          }
          mime = sniffMime(buf);
        }
      }
    } catch (err) {
      return { ok: false, error: `failed to read input_image '${input.slice(0, 120)}': ${(err as Error).message}` };
    }
    if (buf.length === 0) return { ok: false, error: 'input_image resolved to 0 bytes' };
    try {
      return { ok: true, value: stagePublicUrl(buf, mime, ctx) };
    } catch (err) {
      return { ok: false, error: `failed to stage input_image for upload: ${(err as Error).message}` };
    }
  }

  // bare-base64 / data-url formats
  if (input.startsWith('data:')) {
    if (format === 'data-url') return { ok: true, value: input };
    const b64 = input.split(',')[1] ?? '';
    return b64 ? { ok: true, value: b64 } : { ok: false, error: 'malformed data: URI — no base64 payload found' };
  }

  try {
    const local = await readLocalBytes(input, ctx);
    if (local) {
      return format === 'data-url'
        ? { ok: true, value: `data:${local.mime};base64,${local.buf.toString('base64')}` }
        : { ok: true, value: local.buf.toString('base64') };
    }
  } catch (err) {
    return { ok: false, error: `failed to read input_image '${input.slice(0, 120)}': ${(err as Error).message}` };
  }

  // Not a URL, data: URI, upload id, or local path — assume it's already a
  // bare base64 string (legacy behavior).
  if (format === 'data-url') {
    try {
      const buf = Buffer.from(input, 'base64');
      if (buf.length === 0) return { ok: false, error: 'input_image is not a valid https URL, upload id, file path, or base64 string.' };
      return { ok: true, value: `data:${sniffMime(buf)};base64,${input}` };
    } catch {
      return { ok: false, error: 'input_image is not a valid https URL, upload id, file path, or base64 string.' };
    }
  }
  return { ok: true, value: input };
}

// ── Output-side helpers (send_image_to_user) ────────────────────────────────
// Same root cause as the input side documented at the top of this file, but in
// the opposite direction: an agent that emits image bytes as a base64 tool-call
// ARGUMENT has to generate that string token-by-token through the model. A
// ~100KB image is ~140KB of base64 ≈ 35k+ tokens, which blows past output
// limits and arrives truncated. Buffer.from() decodes a truncated base64 string
// without complaint, so the corruption was silent — a short, half-decoded JPEG
// written to disk and served as if it were real.
//
// Two guards below: read bytes server-side from a path (so they never enter the
// token stream at all), and verify container integrity before anything is
// served.

/** Container-level integrity check. Confirms the buffer both STARTS with a
 *  known image signature and ENDS with that format's terminator — the latter
 *  is what a truncated payload always fails. */
export function validateImageIntegrity(buf: Buffer): { ok: true; mime: string } | { ok: false; error: string } {
  if (buf.length < 12) return { ok: false, error: `payload is only ${buf.length} bytes — not a decodable image.` };

  const trunc = (mime: string, detail: string) => ({
    ok: false as const,
    error: `Truncated/corrupt ${mime} payload (${buf.length} bytes): ${detail}. `
         + 'This is almost always caused by passing image bytes through the `base64` argument — '
         + 'the string is generated token-by-token by the model and gets cut off. '
         + 'Write the image to disk and call send_image_to_user with `path` instead.',
  });

  // Terminator search window. Encoders and transports legitimately append a
  // little trailing padding, so an EXACT end-of-buffer match produces false
  // rejections on otherwise-valid files. A small window absorbs that. It stays
  // deliberately small: a JPEG's EXIF thumbnail is itself a complete JPEG with
  // its own EOI, and a wide window could match that thumbnail in a badly
  // truncated file and wave the corruption through.
  const TAIL = 32;

  // JPEG — SOI ffd8ff … EOI ffd9. FF D9 cannot occur inside entropy-coded data
  // (it would be byte-stuffed as FF 00), so finding it means the scan completed.
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const tail = buf.subarray(Math.max(3, buf.length - TAIL));
    if (tail.indexOf(Buffer.from([0xff, 0xd9])) === -1) {
      return trunc('image/jpeg', 'missing EOI (ffd9) marker at end of file');
    }
    return { ok: true, mime: 'image/jpeg' };
  }

  // PNG — 8-byte signature … IEND chunk terminating the stream.
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    const tail = buf.subarray(Math.max(8, buf.length - TAIL));
    if (tail.indexOf('IEND', 0, 'ascii') === -1) {
      return trunc('image/png', 'missing IEND chunk at end of file');
    }
    return { ok: true, mime: 'image/png' };
  }

  // GIF — 'GIF8' … trailer 0x3b.
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') {
    if (buf.subarray(Math.max(6, buf.length - TAIL)).indexOf(0x3b) === -1) {
      return trunc('image/gif', 'missing 0x3b trailer');
    }
    return { ok: true, mime: 'image/gif' };
  }

  // WEBP — RIFF header carries an explicit payload length; short file = truncated.
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    const declared = buf.readUInt32LE(4) + 8;
    if (buf.length < declared) {
      return trunc('image/webp', `RIFF header declares ${declared} bytes but only ${buf.length} arrived`);
    }
    return { ok: true, mime: 'image/webp' };
  }

  return {
    ok: false,
    error: 'Payload does not start with a recognized image signature (PNG/JPEG/GIF/WEBP). '
         + 'If this was sent via `base64`, the string was very likely truncated in transit — use `path` instead.',
  };
}

/** Read an image from a local path, server-side. The bytes never pass through
 *  the model's token stream, which sidesteps the truncation entirely.
 *  Path is boundary-checked (EXEC_ROOT + workspace + tmp) exactly like fs_read. */
export async function readLocalImageFile(
  rawPath: string,
  ctx: ResolveCtx,
): Promise<{ ok: true; buf: Buffer; mime: string } | { ok: false; error: string }> {
  try {
    const resolved = resolvePublicUploadsPath(rawPath)
      ?? (path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(resolveWorkspace(ctx.sessionId ?? null, ctx.agentId ?? null), rawPath));

    checkFsBoundary(resolved);  // throws if outside the allowed roots

    const st = await fsp.stat(resolved).catch(() => null);
    if (!st)          return { ok: false, error: `No such file: ${resolved}` };
    if (!st.isFile()) return { ok: false, error: `Not a regular file: ${resolved}` };
    if (st.size === 0) return { ok: false, error: `File is empty: ${resolved}` };
    if (st.size > 25 * 1024 * 1024) {
      return { ok: false, error: `Image too large (${st.size} bytes, max 25 MB): ${resolved}` };
    }

    const buf = await fsp.readFile(resolved);

    // Magic-byte + terminator validation. Also means a non-image file can never
    // be laundered into the public /uploads/ dir by renaming it .png.
    const verdict = validateImageIntegrity(buf);
    if (!verdict.ok) return { ok: false, error: `${resolved}: ${verdict.error}` };

    return { ok: true, buf, mime: verdict.mime };
  } catch (err) {
    return { ok: false, error: `failed to read image path '${rawPath}': ${(err as Error).message}` };
  }
}

// Venice /image/edit models that actually accept a `resolution` field.
// Verified live against GET /api/v1/models?type=all — model_spec.constraints
// only carries a `resolutions` array for these; the rest (qwen-edit-uncensored,
// seedream-v5-lite-edit, firered-image-edit, etc.) 400 with "Resolution is
// not supported by model '<id>'" if the field is sent at all. 2026-08-17.
export const VENICE_EDIT_RESOLUTION_MODELS = new Set([
  'grok-imagine-edit',
  'grok-imagine-quality-edit',
  'grok-imagine-image-2-0-edit',
  'wan-2-7-pro-edit',
  'gpt-image-2-edit',
  'nano-banana-2-edit',
  'nano-banana-pro-edit',
  'seedream-v5-pro-edit',
  'qwen-image-3-edit',
  'qwen-image-3-pro-edit',
]);

// ───────────────────────────────────────────────────────────────────────────────
// Sidecar file staging
//
// Four MCP image tools take a FILESYSTEM PATH rather than bytes or a URL, because
// their sidecars drive a real browser upload input (grok_web_edit_image,
// gpt_image_edit) or post multipart to the xAI API from inside the container
// (grok_image_edit, grok_image_compose). Those containers mount ONLY the host's
// /tmp (read-only) — verified 2026-10-03 on pa-grok-web-agent, pa-grok-image-agent
// and pa-chatgpt-image-agent. They do NOT mount the agent workspace root.
//
// So every path the upload system legitimately produces — a session workspace
// path from get_upload, a "/uploads/chat/..." web path, a bare upload id — is
// structurally invisible inside the sidecar. The tool descriptions used to tell
// the AGENT to stage the file manually first ("Studio's stageImageToTemp already
// does"), which is a workaround written into documentation instead of into code:
// agents that followed the path they were handed got ENOENT and then flailed,
// copying the file around until they stumbled onto /tmp by accident.
//
// This stages server-side instead, on the same resolution rules as
// resolveImageInput, so the tools accept everything the rest of the image surface
// already accepts. Mode 0600, not the 0644 default: /tmp is world-readable and
// these are user-supplied images, so the staged copy is owner-only for the few
// seconds it exists. Callers MUST pass the returned paths to cleanupStagedImages()
// in a finally block.
// ───────────────────────────────────────────────────────────────────────────────

/** Is `p` already inside the host /tmp the sidecars mount? If so it needs no copy. */
function alreadyInTmp(p: string): boolean {
  const tmp = path.resolve(os.tmpdir());
  const resolved = path.resolve(p);
  return resolved === tmp || resolved.startsWith(tmp + path.sep);
}

export type StagedImage = { ok: true; path: string; copied: boolean } | { ok: false; error: string };

/**
 * Resolve any accepted image reference into a real file path that is readable
 * INSIDE the image sidecar containers (i.e. under host /tmp).
 *
 * Accepts: a session upload id, an absolute path, a workspace-relative path,
 * this server's own "/uploads/..." public path, a `data:` URI, or an https URL.
 *
 * Returns `copied: false` when the source was already inside /tmp and was passed
 * through untouched — cleanup must not delete that, it is not ours.
 */
export async function stageImageForSidecar(raw: string, ctx: ResolveCtx): Promise<StagedImage> {
  const input = (raw ?? '').trim();
  if (!input) return { ok: false, error: 'image path is empty' };

  let buf: Buffer;
  let mime = 'image/png';

  try {
    if (input.startsWith('data:')) {
      const match = /^data:([^;]+);base64,(.+)$/s.exec(input);
      if (!match) return { ok: false, error: 'malformed data: URI — expected data:<mime>;base64,<payload>' };
      mime = match[1];
      buf  = Buffer.from(match[2], 'base64');
    } else if (/^https?:\/\//i.test(input)) {
      // Remote URL — through safeFetch's SSRF guard + streaming size cap, never
      // a bare fetch(). Same door as the Studio edit route (routes.ts).
      const { fetchRemoteBytes } = await import('../system/safe-fetch');
      const got = await fetchRemoteBytes(input, {
        timeoutMs: 20_000, maxBytes: 25 * 1024 * 1024,
        label: 'sidecar source image', defaultMime: 'image/png',
      });
      buf = got.buf; mime = got.mime;
    } else {
      // Local: upload id, workspace-relative, absolute, or "/uploads/..." path.
      // readLocalImageFile boundary-checks AND magic-byte validates; prefer it
      // for plain paths so a renamed non-image can't be staged. Upload ids and
      // "/uploads/..." shapes go through readLocalBytes, which understands them.
      const viaUpload = await readLocalBytes(input, ctx);
      if (viaUpload) {
        buf = viaUpload.buf; mime = viaUpload.mime;
        // Pass-through: if this resolved to a file already in /tmp, don't copy.
        if (!UUID_RE.test(input) && alreadyInTmp(
          resolvePublicUploadsPath(input)
            ?? (path.isAbsolute(input) ? input
              : path.resolve(resolveWorkspace(ctx.sessionId ?? null, ctx.agentId ?? null), input)),
        )) {
          const passthrough = path.isAbsolute(input) ? path.resolve(input) : null;
          if (passthrough) return { ok: true, path: passthrough, copied: false };
        }
      } else {
        const got = await readLocalImageFile(input, ctx);
        if (!got.ok) return { ok: false, error: got.error };
        buf = got.buf; mime = got.mime;
      }
    }
  } catch (err) {
    return { ok: false, error: `could not read source image: ${(err as Error).message}` };
  }

  if (!buf.length) return { ok: false, error: 'source image resolved to zero bytes' };

  // Validate before it lands on disk — a non-image must not be staged into a
  // world-readable dir under an image extension.
  const verdict = validateImageIntegrity(buf);
  if (!verdict.ok) return { ok: false, error: verdict.error };

  const ext  = MIME_EXT[verdict.mime] ?? MIME_EXT[mime] ?? 'png';
  const dest = path.join(os.tmpdir(), `nc-sidecar-src-${Date.now()}-${randomUUID()}.${ext}`);
  try {
    // 0600 — /tmp is world-readable (four abandoned production DB copies were
    // found there 2026-10-03). Owner-only for the lifetime of the call.
    await fsp.writeFile(dest, buf, { mode: 0o600 });
  } catch (err) {
    return { ok: false, error: `could not stage image to tmp: ${(err as Error).message}` };
  }

  logger.info('image-input: staged source image for sidecar', {
    sessionId: ctx.sessionId, dest, bytes: buf.length, mime: verdict.mime,
  });
  return { ok: true, path: dest, copied: true };
}

/** Best-effort removal of staged temp copies. Never throws; pass-through
 *  (copied:false) entries are skipped — those files belong to the caller. */
export async function cleanupStagedImages(staged: StagedImage[]): Promise<void> {
  await Promise.all(staged.map(async s => {
    if (!s.ok || !s.copied) return;
    await fsp.unlink(s.path).catch(() => {});
  }));
}

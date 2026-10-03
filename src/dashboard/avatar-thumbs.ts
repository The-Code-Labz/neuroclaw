/* avatar-thumbs.ts — on-demand avatar thumbnail generation with a disk cache.
 *
 * WHY: agent avatars are stored at upload resolution — 81 referenced files
 * averaging 2.09 MB each, up to 2048x2048. Every surface that renders the
 * roster (Overview, Agents, NeuroRoom, Chat, NeuroLab) pulls the full-size
 * originals, so a single roster render is ~170 MB and 81 multi-megapixel
 * decodes. Measured, not estimated: see the referenced-bytes probe in the
 * commit that introduced this file.
 *
 * At 96px the same roster is ~370 KB (556x smaller), which is what makes a
 * per-agent avatar floor in NeuroLab feasible at all.
 *
 * DESIGN NOTES
 *
 * - jimp, not sharp. sharp is not installed and needs a native build; jimp
 *   is already a dependency and is pure JS. The cost is that jimp 0.22 has
 *   NO WebP encoder (MIME constants are JPEG/PNG/BMP/TIFF/GIF only), so we
 *   emit JPEG. Measured: WebP via PIL would be ~1.6x smaller again, but that
 *   needs a Python subprocess on the request path — not worth 140 KB.
 *
 * - KNOWN GAP: jimp cannot DECODE WebP either, so a WebP source gets no
 *   thumbnail and the route serves the original instead. Measured impact
 *   today: 2 of 81 avatars (Sentinel, LogAnalyst) at ~100 KB each, against a
 *   roster that drops from 169.7 MB to 1.7 MB — so the exception costs ~0.2 MB
 *   and is bounded by the upload route's existing 5 MB cap. It is a graceful
 *   fallback, not a failure, and `webp source falls back` in the test file
 *   pins that behaviour. Installing `sharp` would close it properly; that is
 *   a dependency decision, not something to smuggle in here.
 *
 * - JPEG for opaque sources, PNG when the source actually uses alpha. All 123
 *   readable avatars on disk today are fully opaque (modes RGB/P, zero pixels
 *   below alpha 255), but a future upload could have transparency and silently
 *   getting a black box behind a cut-out portrait is the kind of bug nobody
 *   files. We detect instead of assuming.
 *
 * - Sizes are an ALLOWLIST, deliberately. An open `?w=` resize endpoint is a
 *   disk-fill and CPU-exhaustion vector: an unauthenticated caller walks
 *   w=1..4000 and writes 4000 cache entries per avatar. /uploads is public
 *   (it is already, this file does not change that), so the allowlist is the
 *   only thing standing between the cache dir and an attacker's loop.
 *
 * - ROUTE ORDER IS LOAD-BEARING, not a nicety. The thumbnail route in
 *   server.ts MUST be registered before the generic /uploads/* handler.
 *   The cache path mirrors the URL path in directory but NOT in extension:
 *   a request for `.../thumb/96/<name>.png` is served from `<name>.jpg`
 *   whenever the source is opaque, because the encoder is chosen by alpha
 *   content, not by the requested name. So the generic static handler cannot
 *   stand in for this route — it looks for the literal path and 404s. If the
 *   ordering is ever inverted, every avatar silently loses its thumbnail and
 *   falls back to... nothing, because the frontend is already pointing at the
 *   thumb URL. `thumbUrl matches the route shape the server registers` in the
 *   test file pins the shape; the ordering itself is enforced by this comment
 *   and the one at the call site.
 */

import fs from 'node:fs';
import path from 'node:path';
import Jimp from 'jimp';

/** Allowed thumbnail edge sizes, in px. See the DoS note in the file header. */
export const THUMB_SIZES = [48, 96, 192] as const;
export type ThumbSize = (typeof THUMB_SIZES)[number];

/** JPEG quality for opaque thumbnails. 82 measured at ~4.6 KB for a 96px avatar. */
const JPEG_QUALITY = 82;

// Resolved per call, not at module load. Binding these at import time makes
// the module depend on whatever cwd happened to be when it was first required
// — which is both untestable and a silent landmine if anything ever chdirs.
// A path.resolve per request is free next to a disk read.
function avatarsDir(): string {
  return path.resolve(process.cwd(), 'uploads', 'avatars');
}
function thumbsDir(): string {
  return path.join(avatarsDir(), 'thumb');
}

/**
 * Avatar filenames are generated server-side as `${uuid}-${Date.now()}.${ext}`
 * (see the POST /api/agents/:id/avatar route). Anything that is not a plain
 * basename is rejected outright rather than normalised — we never want to
 * reason about whether `..` survived a decode.
 */
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeAvatarFilename(name: string): boolean {
  if (!SAFE_FILENAME.test(name)) return false;
  // Defence in depth: the regex already forbids '/' and a leading '.', but an
  // embedded '..' segment is the single thing worth an explicit check.
  if (name.includes('..')) return false;
  return true;
}

export function isThumbSize(n: number): n is ThumbSize {
  return (THUMB_SIZES as readonly number[]).includes(n);
}

/** Absolute on-disk cache path for a given avatar filename + size. */
export function thumbDiskPath(filename: string, size: ThumbSize, ext: 'jpg' | 'png'): string {
  const base = filename.replace(/\.[^.]+$/, '');
  return path.join(thumbsDir(), String(size), `${base}.${ext}`);
}

/** Public URL for a thumbnail, mirroring {@link thumbDiskPath}. */
export function thumbUrl(avatarUrl: string, size: ThumbSize): string {
  const filename = avatarUrl.split('/').pop() ?? '';
  return `/uploads/avatars/thumb/${size}/${filename}`;
}

/**
 * True when the image has at least one pixel that is not fully opaque.
 * jimp always exposes an alpha channel, so a bare `hasAlpha()` is useless here
 * — it is true for every PNG regardless of content. We scan actual values.
 */
function usesTransparency(img: Jimp): boolean {
  const { data } = img.bitmap;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true;
  }
  return false;
}

/**
 * In-flight generation map. Without this, N concurrent first-loads of the same
 * roster all miss the cache for the same 81 files and each decode a 2 MB image
 * — 81 decodes becomes 81xN. Keyed by disk path so different sizes of the same
 * avatar still proceed in parallel.
 */
const inFlight = new Map<string, Promise<string | null>>();

export interface ThumbResult {
  /** Absolute path to the thumbnail on disk. */
  path: string;
  /** Content type to serve it with. */
  contentType: string;
  /** True when this call generated the file rather than finding it cached. */
  generated: boolean;
}

/**
 * Resolve a thumbnail, generating and caching it on first request.
 *
 * Returns null when the source avatar does not exist or cannot be decoded —
 * callers should fall back to serving the original rather than 404ing, so a
 * corrupt-but-displayable source still renders.
 */
export async function ensureThumb(filename: string, size: ThumbSize): Promise<ThumbResult | null> {
  if (!isSafeAvatarFilename(filename) || !isThumbSize(size)) return null;

  const jpgPath = thumbDiskPath(filename, size, 'jpg');
  const pngPath = thumbDiskPath(filename, size, 'png');

  // Fast path: already cached. Checked before any source stat so the steady
  // state is a single existsSync.
  if (fs.existsSync(jpgPath)) return { path: jpgPath, contentType: 'image/jpeg', generated: false };
  if (fs.existsSync(pngPath)) return { path: pngPath, contentType: 'image/png', generated: false };

  const dir = avatarsDir();
  const srcPath = path.join(dir, filename);
  // Re-assert containment even though the filename is already validated — this
  // is the line that actually protects the filesystem, so it should not depend
  // on a regex elsewhere staying correct. The trailing separator matters:
  // `startsWith(dir)` alone would also accept a sibling `avatars-evil/`.
  if (!srcPath.startsWith(dir + path.sep) || !fs.existsSync(srcPath)) return null;

  const key = `${size}:${filename}`;
  let job = inFlight.get(key);
  if (!job) {
    job = generate(srcPath, filename, size).finally(() => inFlight.delete(key));
    inFlight.set(key, job);
  }

  const out = await job;
  if (!out) return null;
  return {
    path: out,
    contentType: out.endsWith('.png') ? 'image/png' : 'image/jpeg',
    generated: true,
  };
}

async function generate(srcPath: string, filename: string, size: ThumbSize): Promise<string | null> {
  try {
    const img = await Jimp.read(srcPath);
    // cover() crops to fill the square, matching the CSS `object-fit: cover`
    // every avatar call site already uses. contain() would letterbox and the
    // circular mask would then clip background instead of face.
    img.cover(size, size);

    const alpha = usesTransparency(img);
    const outPath = thumbDiskPath(filename, size, alpha ? 'png' : 'jpg');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    const buf = alpha
      ? await img.getBufferAsync(Jimp.MIME_PNG)
      : await img.quality(JPEG_QUALITY).getBufferAsync(Jimp.MIME_JPEG);

    // Write to a temp name then rename. A partially-written cache file would
    // be served forever by the existsSync fast path above; rename is atomic
    // within a filesystem so a reader sees either nothing or a complete file.
    const tmp = `${outPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, outPath);
    return outPath;
  } catch {
    // Unreadable or unsupported source. Caller falls back to the original.
    return null;
  }
}

/**
 * Best-effort pre-generation, used by the upload route so the first viewer
 * does not pay the decode. Never throws — a failed warm just means the
 * thumbnail is generated on demand later.
 */
export async function warmThumbs(filename: string): Promise<void> {
  for (const size of THUMB_SIZES) {
    try { await ensureThumb(filename, size); } catch { /* best effort */ }
  }
}

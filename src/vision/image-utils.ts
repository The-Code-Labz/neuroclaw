// Image downscaling for the vision describer.
//
// Images are handed to the describer inline as base64 data URIs (see
// routes.ts toDataUri — we encode server-side so the backend never has to
// re-fetch an expired Discord CDN link). The hermes/xAI proxy caps the
// request body at exactly 1 MiB, so a large screenshot (>~780 KB raw →
// >1 MiB base64) overflows the cap and the describe call fails with
// "413 Maximum request body size 1048576 exceeded". Gemini/OpenRouter and
// xAI have their own image-size ceilings too.
//
// This shrinks oversized data URIs in place: resize the longest edge down and
// re-encode as JPEG, stepping quality until the base64 payload fits under the
// cap with headroom. Small images and remote URLs pass through untouched.
// Best-effort: any failure returns the original URL so the call still runs.

import Jimp from 'jimp';
import { logger } from '../utils/logger';

// Ceiling for the base64 STRING length. The proxy limit is 1 MiB (1048576) on
// the raw request body; the JSON envelope and field add overhead, so we aim
// well under to leave room.
const MAX_DATA_URI_CHARS = 900_000;
// Practical vision resolution ceiling (longest edge, px). Models gain little
// above this for description tasks, and it keeps token cost/latency down.
const MAX_EDGE = 1568;

/**
 * If `url` is an oversized base64 data URI, downscale + recompress it to fit
 * under the request-body cap. Non-data URLs and already-small data URIs pass
 * through unchanged. Never throws — returns the original on any failure.
 */
export async function shrinkDataUriIfLarge(url: string, forceMaxEdge?: number): Promise<string> {
  if (!url.startsWith('data:')) return url;          // remote URL — body stays tiny
  // forceMaxEdge is the LOCAL describer lane: it must clamp resolution even
  // when the payload already fits the request-body cap, because its cost is
  // wall-clock on a single-slot CPU encoder rather than bytes on the wire.
  // Without this the byte-cap early-return below lets a 1920px screenshot
  // through untouched -- measured 22.8 s and 2064 prompt tokens, vs 17.7 s at
  // 1024px, because the vision encoder goes multi-tile above ~768px.
  const edgeCap = forceMaxEdge && forceMaxEdge > 0 ? Math.min(forceMaxEdge, MAX_EDGE) : MAX_EDGE;
  if (url.length <= MAX_DATA_URI_CHARS && !forceMaxEdge) return url;  // already fits comfortably

  const comma = url.indexOf(',');
  if (comma < 0) return url;
  const meta = url.slice(5, comma); // e.g. "image/png;base64"
  if (!/base64/i.test(meta)) return url;

  try {
    const inputBytes = Buffer.from(url.slice(comma + 1), 'base64');
    const img = await Jimp.read(inputBytes);
    const { width, height } = img.bitmap;
    const needsResize = width > edgeCap || height > edgeCap;
    // Nothing to do: already within the edge cap AND within the byte cap. Only
    // reachable on the forceMaxEdge path (the plain path returned above), so
    // returning the ORIGINAL matters -- re-encoding a small PNG as JPEG here
    // would cost quality for zero benefit.
    if (!needsResize && url.length <= MAX_DATA_URI_CHARS) return url;
    if (needsResize) {
      img.scaleToFit(edgeCap, edgeCap);
    }
    // Re-encode as JPEG, stepping quality down until the base64 fits.
    let quality = 82;
    let outB64 = '';
    for (;;) {
      img.quality(quality);
      const out = await img.getBufferAsync(Jimp.MIME_JPEG);
      outB64 = out.toString('base64');
      if (outB64.length <= MAX_DATA_URI_CHARS || quality <= 35) break;
      quality -= 12;
    }
    const result = `data:image/jpeg;base64,${outB64}`;
    logger.info('vision: downscaled oversized image', {
      fromChars: url.length,
      toChars: result.length,
      fromDims: `${width}x${height}`,
      toDims: `${img.bitmap.width}x${img.bitmap.height}`,
      quality,
      edgeCap,
    });
    return result;
  } catch (err) {
    logger.warn('vision: image downscale failed, sending original', { err: (err as Error).message });
    return url;
  }
}

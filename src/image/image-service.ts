import { resolveXaiCredentials } from './xai-credentials';

// xAI's three live image models (verified against GET /v1/models, 2026-09-29).
// Grok Imagine 1 ships two tiers; Grok Imagine 2 is a separate model, NOT a
// quality tier of the first — 'hd' and 'v2' are different families.
//
// The 2.0 id uses a DOT, not hyphens. `grok-imagine-image-2-0` is a hard 404 on
// xAI (verified) — that hyphenated spelling is Venice's namespace
// (grok-imagine-image-2-0-edit), which is a different provider entirely. Do not
// copy an id across the two.
const IMAGE_MODEL    = 'grok-imagine-image';          // Imagine 1, standard
const IMAGE_MODEL_HD = 'grok-imagine-image-quality';  // Imagine 1, pro tier
const IMAGE_MODEL_V2 = 'grok-imagine-image-2.0';      // Imagine 2

export type ImageQuality = 'standard' | 'hd' | 'v2';

const QUALITY_MODELS: Record<ImageQuality, string> = {
  standard: IMAGE_MODEL,
  hd:       IMAGE_MODEL_HD,
  v2:       IMAGE_MODEL_V2,
};

export interface ImageResult {
  url: string;
  /**
   * The model actually sent to xAI. Callers MUST record this rather than
   * re-deriving the id from `quality`: a caller that maps quality->model
   * independently can archive a model that was never requested (the exact bug
   * this field exists to prevent — 'v2' used to silently render on Imagine 1
   * standard while the gallery recorded grok-imagine-image-2.0).
   */
  model: string;
}

// Calls xAI's /images/generations endpoint directly using credentials from the
// Hermes auth store (~/.hermes/auth.json). Bypasses the Hermes proxy because
// that proxy's xAI adapter does not forward /images/generations requests.
export async function generateImage(
  prompt: string,
  quality: ImageQuality = 'standard',
): Promise<ImageResult> {
  const creds = await resolveXaiCredentials();
  if (!creds) {
    throw new Error(
      'No xAI credentials found. ' +
      'Authenticate with `hermes auth add xai-oauth --type oauth` or set XAI_API_KEY.',
    );
  }

  // Table lookup, not a ternary chain: an unrecognised quality falls back to
  // standard explicitly rather than silently inheriting whatever the last
  // `else` branch happened to be.
  const model = QUALITY_MODELS[quality] ?? IMAGE_MODEL;

  const res = await fetch(`${creds.baseUrl}/images/generations`, {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${creds.bearer}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({ model, prompt, n: 1 }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`xAI image generation failed (${res.status}): ${detail.slice(0, 300)}`);
  }

  const body = await res.json() as { data?: Array<{ url?: string; b64_json?: string }> };
  const first = body.data?.[0];

  if (first?.url) return { url: first.url, model };

  if (first?.b64_json) {
    return { url: `data:image/png;base64,${first.b64_json}`, model };
  }

  throw new Error('xAI image generation returned no image data');
}

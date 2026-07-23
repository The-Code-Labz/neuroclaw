// fal adapter for the shared media-jobs primitive.
// Unified media queue (queue.fal.run). Contract pulled + lifecycle proven live 2026-07-12.
//
//   SUBMIT: POST queue.fal.run/{model}  <raw input> → { request_id, status_url, response_url }
//   POLL:   GET  {status_url}  → { status: IN_QUEUE|IN_PROGRESS|COMPLETED, queue_position, error?, error_type? }
//   RESULT: GET  {response_url} (only once COMPLETED) → { images:[{url}] } | { video:{url} } | { audio:{url} }|{ audio_url }
//
// Differences vs KIE the shared core absorbs via this adapter:
//   • auth header is `Key`, not `Bearer`
//   • submit body is the RAW input object (not wrapped in {model,input})
//   • status and result are TWO different URLs (KIE reuses one)
//   • result JSON is a normal object (KIE's resultJson is double-stringified)

import type { MediaJobAdapter, MediaKind, PollState, RetryHint } from '../media-jobs';

const BASE = 'https://queue.fal.run';

// ── Video: per-model allowed generic fields ──────────────────────────────────
// Spec: media-studio-video-audio-provider-fix Fix 1. Verified live 2026-07-23
// against fal's OpenAPI schema (queue.fal.run openapi.json?endpoint_id=<id>) —
// each model's real required/optional fields differ; blind pass-through of
// {duration, aspect_ratio, resolution} silently no-ops or gets rejected.
const FAL_VIDEO_FIELDS: Record<string, Array<'duration' | 'aspect_ratio' | 'resolution'>> = {
  'fal-ai/kling-video/v2/master/text-to-video':        ['duration', 'aspect_ratio'],
  'fal-ai/kling-video/v2/master/image-to-video':       ['duration'],
  'fal-ai/minimax/hailuo-02/standard/text-to-video':   ['duration'],
  'fal-ai/minimax/hailuo-02/standard/image-to-video':  ['duration', 'resolution'],
  'fal-ai/wan/v2.2-5b/text-to-video':                  ['aspect_ratio', 'resolution'],
  'fal-ai/wan/v2.2-5b/image-to-video':                 ['aspect_ratio', 'resolution'],
  'fal-ai/ltx-video-13b-distilled':                    ['aspect_ratio', 'resolution'],
};

// text-to-video id → its dedicated image-to-video endpoint variant. fal has no
// single model that does both — registry.ts swaps `model` to this before
// calling runMediaJob when input_image is supplied.
export const FAL_IMAGE_TO_VIDEO: Record<string, string> = {
  'fal-ai/kling-video/v2/master/text-to-video':      'fal-ai/kling-video/v2/master/image-to-video',
  'fal-ai/minimax/hailuo-02/standard/text-to-video': 'fal-ai/minimax/hailuo-02/standard/image-to-video',
  'fal-ai/wan/v2.2-5b/text-to-video':                'fal-ai/wan/v2.2-5b/image-to-video',
};

function mapFalVideoInput(model: string, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { prompt: raw.prompt };
  if (raw.image_url !== undefined) out.image_url = raw.image_url;
  const allowed = FAL_VIDEO_FIELDS[model];
  // Unknown model (user override) — best-effort pass-through, unchanged legacy behavior.
  const fields: Array<'duration' | 'aspect_ratio' | 'resolution'> = allowed ?? ['duration', 'aspect_ratio', 'resolution'];
  for (const f of fields) if (raw[f] !== undefined) out[f] = raw[f];
  return out;
}

// ── Audio: per-model field reshaping ──────────────────────────────────────
// Spec Fix 2 + ASAGI corrections C3 (stable-audio-25/diffrhythm required-field
// framing). Verified live 2026-07-23 against each model's real schema.
function mapFalAudioInput(model: string, raw: Record<string, unknown>): Record<string, unknown> {
  const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
  const duration = raw.duration;
  const lyrics = typeof raw.lyrics === 'string' && raw.lyrics.trim() ? raw.lyrics : undefined;
  switch (model) {
    case 'cassetteai/music-generator':
      return { prompt, duration: duration ?? 30 };
    case 'fal-ai/ace-step': {
      const out: Record<string, unknown> = { tags: prompt };
      if (lyrics) out.lyrics = lyrics;
      if (duration !== undefined) out.duration = duration;
      return out;
    }
    case 'fal-ai/diffrhythm': {
      const out: Record<string, unknown> = { lyrics: lyrics ?? prompt, style_prompt: prompt };
      if (duration !== undefined) out.music_duration = duration;
      return out;
    }
    case 'fal-ai/minimax-music':
      // Requires reference_audio_url, which this tool has no param to collect —
      // scoped OUT (spec Q3). Callers get a clear pre-flight error in registry.ts
      // before this is ever reached; this branch is a safety-net pass-through.
      return { prompt };
    case 'fal-ai/stable-audio-25/text-to-audio': {
      const out: Record<string, unknown> = { prompt };
      if (duration !== undefined) out.seconds_total = duration;
      return out;
    }
    case 'fal-ai/lyria2':
      return { prompt }; // no duration/lyrics field on this model — drop silently, schema-aware
    default:
      // Unknown model (user override) — best-effort pass-through, unchanged legacy behavior.
      return raw;
  }
}

export const falAdapter: MediaJobAdapter = {
  provider: 'fal',

  authHeader: (apiKey) => `Key ${apiKey}`,

  mapInput(model, input, kind) {
    if (kind === 'video') return mapFalVideoInput(model, input);
    if (kind === 'audio') return mapFalAudioInput(model, input);
    return input; // image: fal_image has its own established field handling, untouched
  },

  submit(model, input) {
    // Model lives in the path; body is the raw input object.
    return { url: `${BASE}/${model.replace(/^\/+/, '')}`, body: input };
  },

  parseSubmit(resp) {
    const statusUrl = resp?.status_url ?? '';
    const resultUrl = resp?.response_url ?? '';
    return { statusUrl, resultUrl };
  },

  pollState(statusResp): PollState {
    const s = String(statusResp?.status ?? '').toUpperCase();
    if (s === 'COMPLETED') {
      // A COMPLETED status that carries an error is a failure, not a success.
      return statusResp?.error || statusResp?.error_type ? 'fail' : 'success';
    }
    // IN_QUEUE | IN_PROGRESS → still working.
    return 'pending';
  },

  extractUrls(resultResp, kind: MediaKind): string[] {
    // ASAGI #3: fal returns different shapes per modality; discriminate on kind.
    if (kind === 'video') {
      const u = resultResp?.video?.url ?? resultResp?.video_url;
      return typeof u === 'string' ? [u] : [];
    }
    if (kind === 'audio') {
      // fal music/audio models vary: {audio:{url}} | {audio_url} | {audio_file:{url}} (cassetteai)
      const u = resultResp?.audio?.url ?? resultResp?.audio_url
        ?? resultResp?.audio_file?.url ?? resultResp?.audio_file
        ?? resultResp?.output?.url;
      return typeof u === 'string' ? [u] : [];
    }
    // image (default): images[].url
    const imgs = resultResp?.images ?? [];
    if (!Array.isArray(imgs)) return [];
    return imgs.map((i: any) => i?.url).filter((u: unknown) => typeof u === 'string');
  },

  retryHint(statusOrErr): RetryHint {
    // fal 429 is a CONCURRENCY cap (retry-later), not a per-second rate limit.
    // Prefer a longer curve; if queue_position is present, wait proportionally.
    const code = statusOrErr?.status_code ?? statusOrErr?.status;
    const pos  = typeof statusOrErr?.queue_position === 'number' ? statusOrErr.queue_position : undefined;
    if (code === 429 || (typeof code === 'string' && code === 'TOO_MANY_REQUESTS')) {
      return { kind: 'concurrency', retryAfterMs: pos !== undefined ? Math.min(2000 + pos * 1000, 15_000) : 5000 };
    }
    if (pos !== undefined && pos > 0) {
      // Not an error — a queued position. Nudge the poll interval up with depth.
      return { kind: 'none', retryAfterMs: Math.min(2000 + pos * 500, 10_000) };
    }
    return { kind: 'none' };
  },

  errorMsg(resp): string {
    return String(resp?.error || resp?.error_type || resp?.detail || resp?.message || '').slice(0, 300);
  },
};

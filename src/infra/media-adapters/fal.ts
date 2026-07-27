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
import { logger } from '../../utils/logger';

const BASE = 'https://queue.fal.run';

// ── Per-model schema cache (value domains, not just field names) ─────────────
// Verified live 2026-07-26 against https://fal.ai/api/openapi/queue/openapi.json
// with endpoint_id=<model>. Value-domain snapping matters because models that
// share a field name (e.g. `duration`) often have incompatible enums/types.

interface FieldSchema {
  type: 'string' | 'integer' | 'number';
  enum?: (string | number)[];
}

const FAL_VIDEO_SCHEMA: Record<string, Record<string, FieldSchema>> = {
  'fal-ai/kling-video/v2/master/text-to-video': {
    prompt:          { type: 'string' },
    negative_prompt: { type: 'string' },
    aspect_ratio:    { type: 'string', enum: ['16:9', '9:16', '1:1'] },
    duration:        { type: 'string', enum: ['5', '10'] },
  },
  'fal-ai/kling-video/v2/master/image-to-video': {
    prompt:          { type: 'string' },
    image_url:       { type: 'string' },
    negative_prompt: { type: 'string' },
    duration:        { type: 'string', enum: ['5', '10'] },
  },
  'fal-ai/minimax/hailuo-02/standard/text-to-video': {
    prompt:   { type: 'string' },
    duration: { type: 'string', enum: ['6', '10'] },
  },
  'fal-ai/minimax/hailuo-02/standard/image-to-video': {
    prompt:     { type: 'string' },
    image_url:  { type: 'string' },
    resolution: { type: 'string', enum: ['512P', '768P'] },
    duration:   { type: 'string', enum: ['6', '10'] },
  },
  'fal-ai/wan/v2.2-5b/text-to-video': {
    prompt:          { type: 'string' },
    negative_prompt: { type: 'string' },
    aspect_ratio:    { type: 'string', enum: ['16:9', '9:16', '1:1'] },
    resolution:      { type: 'string', enum: ['580p', '720p'] },
  },
  'fal-ai/wan/v2.2-5b/image-to-video': {
    prompt:          { type: 'string' },
    image_url:       { type: 'string' },
    negative_prompt: { type: 'string' },
    aspect_ratio:    { type: 'string', enum: ['auto', '16:9', '9:16', '1:1'] },
    resolution:      { type: 'string', enum: ['580p', '720p'] },
  },
  'fal-ai/ltx-video-13b-distilled': {
    prompt:          { type: 'string' },
    negative_prompt: { type: 'string' },
    aspect_ratio:    { type: 'string', enum: ['9:16', '1:1', '16:9'] },
    resolution:      { type: 'string', enum: ['480p', '720p'] },
  },
};

const FAL_AUDIO_SCHEMA: Record<string, Record<string, FieldSchema>> = {
  'cassetteai/music-generator': {
    prompt:   { type: 'string' },
    duration: { type: 'integer' },
  },
  'fal-ai/ace-step': {
    tags:   { type: 'string' },
    lyrics: { type: 'string' },
    duration: { type: 'number' },
  },
  'fal-ai/diffrhythm': {
    lyrics:        { type: 'string' },
    style_prompt:  { type: 'string' },
    music_duration:{ type: 'string', enum: ['95s', '285s'] },
    reference_audio_url: { type: 'string' },
  },
  'fal-ai/minimax-music': {
    prompt:              { type: 'string' },
    reference_audio_url: { type: 'string' },
  },
  'fal-ai/stable-audio-25/text-to-audio': {
    prompt:       { type: 'string' },
    seconds_total:{ type: 'integer' },
  },
  'fal-ai/lyria2': {
    prompt:          { type: 'string' },
    negative_prompt: { type: 'string' },
  },
};

// text-to-video id → its dedicated image-to-video endpoint variant. fal has no
// single model that does both — registry.ts swaps `model` to this before
// calling runMediaJob when input_image is supplied.
export const FAL_IMAGE_TO_VIDEO: Record<string, string> = {
  'fal-ai/kling-video/v2/master/text-to-video':      'fal-ai/kling-video/v2/master/image-to-video',
  'fal-ai/minimax/hailuo-02/standard/text-to-video': 'fal-ai/minimax/hailuo-02/standard/image-to-video',
  'fal-ai/wan/v2.2-5b/text-to-video':                'fal-ai/wan/v2.2-5b/image-to-video',
};

// Parse a string-enum whose values are pure numbers or share an identical unit
// suffix (e.g. ["5","10"] or ["95s","285s"]) into numeric scores. Returns
// undefined for heterogeneous/categorical enums like aspect_ratio.
function extractNumericEnumScores(values: string[]): Map<number, string> | undefined {
  const scores = new Map<number, string>();
  let suffix: string | undefined;
  for (const v of values) {
    const m = v.match(/^(\d+)(\D*)$/);
    if (!m) return undefined;
    if (suffix === undefined) suffix = m[2];
    else if (suffix !== m[2]) return undefined;
    scores.set(Number(m[1]), v);
  }
  return scores;
}

function nearestValue(nums: number[], target: number): number {
  return nums.reduce((best, n) =>
    (Math.abs(n - target) <= Math.abs(best - target) ? n : best));
}

// Parse a raw string that may carry the same unit suffix as the enum
// (e.g. "720p" against enum ["512P","768P"]). Returns undefined if the suffix
// does not match (case-insensitive) or no numeric part is present.
function parseNumericWithSuffix(raw: string, enumSuffix: string): number | undefined {
  const m = raw.match(/^(\d+)(\D*)$/);
  if (!m) return undefined;
  const num = Number(m[1]);
  const rawSuffix = m[2];
  if (Number.isNaN(num)) return undefined;
  if (enumSuffix && rawSuffix.toLowerCase() !== enumSuffix.toLowerCase()) return undefined;
  return num;
}

// Snap + coerce a raw value to a declared schema. Returns undefined when the
// value is absent or cannot be mapped (caller should log the drop).
function snapValue(value: unknown, schema: FieldSchema): unknown | undefined {
  if (value === undefined || value === null || value === '') return undefined;

  if (schema.enum) {
    if (schema.type === 'string') {
      const strEnum = schema.enum.map(String);
      const strValue = String(value);
      if (strEnum.includes(strValue)) return strValue;
      const scores = extractNumericEnumScores(strEnum);
      if (scores) {
        const enumSuffix = strEnum[0].match(/^(\d+)(\D*)$/)?.[2] ?? '';
        const parsed = Number(value);
        const num = Number.isNaN(parsed)
          ? parseNumericWithSuffix(strValue, enumSuffix)
          : parsed;
        if (num !== undefined) {
          const nums = Array.from(scores.keys());
          const nearest = nearestValue(nums, num);
          return scores.get(nearest);
        }
      }
      return undefined;
    }
    // numeric enum
    const num = Number(value);
    if (Number.isNaN(num)) return undefined;
    const nums = schema.enum as number[];
    if (nums.includes(num)) return num;
    return schema.type === 'integer' ? Math.round(nearestValue(nums, num)) : nearestValue(nums, num);
  }

  // No enum: coerce to declared scalar type.
  if (schema.type === 'string') return String(value);
  if (schema.type === 'integer') {
    const n = Math.round(Number(value));
    return Number.isNaN(n) ? undefined : n;
  }
  if (schema.type === 'number') {
    const n = Number(value);
    return Number.isNaN(n) ? undefined : n;
  }
  return value;
}

function mapFalVideoInput(model: string, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const schema = FAL_VIDEO_SCHEMA[model];
  const dropped: string[] = [];

  if (!schema) {
    // Unknown model (user override) — best-effort pass-through, unchanged legacy behavior.
    logger.debug('fal video mapInput: unknown model, pass-through', { model });
    return raw;
  }

  // Always-required creative field.
  if (raw.prompt !== undefined) out.prompt = String(raw.prompt);

  // Generic fields we may receive from the tool call.
  const genericFields: Array<keyof typeof raw & string> = ['duration', 'aspect_ratio', 'resolution'];
  for (const f of genericFields) {
    if (raw[f] === undefined) continue;
    const fieldSchema = schema[f];
    if (!fieldSchema) {
      dropped.push(f);
      continue;
    }
    const v = snapValue(raw[f], fieldSchema);
    if (v === undefined) dropped.push(f);
    else out[f] = v;
  }

  // image_url is injected by registry.ts when input_image is supplied.
  if (raw.image_url !== undefined) {
    if (schema.image_url) out.image_url = String(raw.image_url);
    else dropped.push('image_url');
  }

  if (dropped.length) logger.debug('fal video mapInput dropped fields', { model, dropped });
  return out;
}

// ── Audio: per-model field reshaping ──────────────────────────────────────
// Spec Fix 2 + ASAGI corrections C3 (stable-audio-25/diffrhythm required-field
// framing). Verified live 2026-07-26 against each model's real schema.
function mapFalAudioInput(model: string, raw: Record<string, unknown>): Record<string, unknown> {
  const schema = FAL_AUDIO_SCHEMA[model];
  const dropped: string[] = [];

  if (!schema) {
    // Unknown model (user override) — best-effort pass-through, unchanged legacy behavior.
    logger.debug('fal audio mapInput: unknown model, pass-through', { model });
    return raw;
  }

  const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
  const lyrics = typeof raw.lyrics === 'string' && raw.lyrics.trim() ? raw.lyrics : undefined;
  const duration = raw.duration;

  switch (model) {
    case 'cassetteai/music-generator': {
      const out: Record<string, unknown> = { prompt };
      if (duration !== undefined) {
        const v = snapValue(duration, schema.duration);
        if (v === undefined) dropped.push('duration');
        else out.duration = v;
      }
      return out;
    }
    case 'fal-ai/ace-step': {
      const out: Record<string, unknown> = { tags: prompt };
      if (lyrics) out.lyrics = lyrics;
      if (duration !== undefined) {
        const v = snapValue(duration, schema.duration);
        if (v === undefined) dropped.push('duration');
        else out.duration = v;
      }
      return out;
    }
    case 'fal-ai/diffrhythm': {
      const out: Record<string, unknown> = { lyrics: lyrics ?? prompt, style_prompt: prompt };
      if (duration !== undefined) {
        const v = snapValue(duration, schema.music_duration);
        if (v === undefined) dropped.push('duration');
        else out.music_duration = v;
      }
      return out;
    }
    case 'fal-ai/minimax-music':
      // Requires reference_audio_url, which this tool has no param to collect —
      // scoped OUT (spec Q3). Callers get a clear pre-flight error in registry.ts
      // before this is ever reached; this branch is a safety-net pass-through.
      return { prompt };
    case 'fal-ai/stable-audio-25/text-to-audio': {
      const out: Record<string, unknown> = { prompt };
      if (duration !== undefined) {
        const v = snapValue(duration, schema.seconds_total);
        if (v === undefined) dropped.push('duration');
        else out.seconds_total = v;
      }
      return out;
    }
    case 'fal-ai/lyria2': {
      // No duration/lyrics field on this model — drop silently, schema-aware.
      if (duration !== undefined) dropped.push('duration');
      if (lyrics !== undefined) dropped.push('lyrics');
      return { prompt };
    }
    default:
      // Defensive fallback; unknown models are handled at the top.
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
    // fal 422 bodies are Pydantic {detail:[{loc,msg,type}]} arrays. Flatten them
    // into readable "loc: msg; loc: msg" form instead of "[object Object]".
    if (resp?.detail && Array.isArray(resp.detail)) {
      const parts = resp.detail.map((d: any) => {
        const loc = Array.isArray(d.loc)
          ? d.loc.filter((x: unknown) => typeof x === 'string' || typeof x === 'number').join('.')
          : '';
        const msg = d.msg ?? d.message ?? '';
        return loc ? `${loc}: ${msg}` : String(msg);
      });
      return parts.join('; ').slice(0, 500);
    }
    return String(resp?.error || resp?.error_type || resp?.detail || resp?.message || '').slice(0, 300);
  },
};

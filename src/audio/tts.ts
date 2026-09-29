// Text-to-speech. Two providers behind one synthesize() entry point so callers
// (dashboard /api/audio/speak, Discord bot reply path) don't have to know which
// backend an agent is configured for.
//
// VoidAI: OpenAI-compatible POST /audio/speech. Returns audio bytes directly
// in the response body; mime defaults to audio/mpeg unless `response_format`
// is overridden.
//
// ElevenLabs: POST /text-to-speech/{voice_id}. Auth via xi-api-key header.
// Default model is eleven_turbo_v2_5 — cheap and fast; swap to a higher-fidelity
// model via ELEVENLABS_MODEL when quality matters more than latency.

// Piper: self-hosted piper.http_server. POST /synthesize returns WAV bytes
// directly in ~60-90ms, which is what makes a 70+ agent fleet viable. Replaced
// Chatterbox (real-time cloning, up to 120s/request) as the agent backend.
// CAVEAT: the server loads ONE model at startup and IGNORES per-request voice
// selection — see synthesizePiper.

import { config } from '../config';
import { logger } from '../utils/logger';
import { fetchRetry } from './retry';
import { pcmToWav } from '../agent/abacus-media';
import { normalizeForTts } from './tts-normalize';
import { loadedPiperVoice } from './voices';

export type TtsProvider = 'voidai' | 'elevenlabs' | 'hermes' | 'kokoro' | 'piper';

const KNOWN_TTS_PROVIDERS: TtsProvider[] = ['voidai', 'elevenlabs', 'hermes', 'kokoro', 'piper'];

/**
 * Fallback provider used when a caller passes none and when an agent has no
 * tts_provider set. Driven by TTS_PROVIDER so a provider outage is a one-env-var
 * reroute, not a code edit. An unrecognised value warns and falls back to voidai
 * rather than throwing — TTS must degrade, never hard-fail at request time.
 */
function defaultTtsProvider(): TtsProvider {
  const raw = config.audio.defaultTtsProvider;
  if (KNOWN_TTS_PROVIDERS.includes(raw as TtsProvider)) return raw as TtsProvider;
  logger.warn('tts: unrecognised TTS_PROVIDER, falling back to voidai', { TTS_PROVIDER: raw });
  return 'voidai';
}

export interface TtsRequest {
  text:       string;
  provider?:  TtsProvider;     // defaults to 'voidai'
  voiceId?:   string;          // provider-specific (alloy/echo/... or an ElevenLabs voice id)
  model?:     string;          // override default tts model
  format?:    'mp3' | 'wav' | 'opus';   // response_format hint; mp3 is universal
  agentName?: string;          // forwarded to TTS normalizer for per-agent profile lookup
}

export interface TtsResult {
  buffer:   Buffer;
  mimeType: string;           // 'audio/mpeg' | 'audio/wav' | 'audio/ogg'
  provider: TtsProvider;
  voiceId:  string;
  model:    string;
}

const FORMAT_MIME: Record<NonNullable<TtsRequest['format']>, string> = {
  mp3:  'audio/mpeg',
  wav:  'audio/wav',
  opus: 'audio/ogg',
};

async function maybeNormalize(text: string, agentName?: string): Promise<string> {
  const url = process.env.TTS_NORMALIZER_URL;
  if (!url) return text;
  try {
    const res = await fetch(`${url}/normalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // No `mode` — normalizer resolves from agent profile. Never hardcode 'mixed'
      // here; that would force LLM assist on every call and bypass per-agent settings.
      body: JSON.stringify({ text, agent: agentName }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return text;
    const data = await res.json() as { normalized?: string };
    return data.normalized ?? text;
  } catch {
    return text;
  }
}

export async function synthesize(req: TtsRequest): Promise<TtsResult> {
  const text = (req.text ?? '').trim();
  if (!text) throw new Error('tts: empty text');

  const max = config.audio.maxTtsChars;
  const truncated = text.length > max ? text.slice(0, max) : text;

  // In-process normalization FIRST (pure string work, no network), then the
  // optional remote hook so an LLM-assisted normalizer can still layer on top.
  // Gated by TTS_NORMALIZE_ENABLED. Before this wiring the rules module existed
  // with zero callers and the remote URL was unset, so NO normalization ran at
  // all — agents literally said "tilde" for `~`.
  const preNormalized = config.audio.normalizeText
    ? normalizeForTts(truncated, { voiceId: req.voiceId })
    : truncated;

  const normalized = await maybeNormalize(preNormalized, req.agentName);
  // Normalization can EXPAND text (e.g. "$5" → "five dollars", abbreviation
  // expansion), so re-clamp to the cap. Without this, a near-cap input can be
  // pushed back over maxTtsChars and reach the provider (cost / HTTP 413 risk).
  const finalText = normalized.length > max ? normalized.slice(0, max) : normalized;

  const provider: TtsProvider = req.provider ?? defaultTtsProvider();
  const format = req.format ?? 'mp3';

  if (provider === 'elevenlabs') return synthesizeElevenLabs(finalText, req, format);
  if (provider === 'hermes')     return synthesizeHermes(finalText, req, format);
  if (provider === 'kokoro')     return synthesizeKokoro(finalText, req, format);
  if (provider === 'piper')      return synthesizePiper(finalText, req, format);
  return synthesizeVoidAI(finalText, req, format);
}

async function synthesizeVoidAI(
  text:   string,
  req:    TtsRequest,
  format: NonNullable<TtsRequest['format']>,
): Promise<TtsResult> {
  const cfg   = config.voidai;
  if (!cfg.apiKey) throw new Error('tts: VOIDAI_API_KEY is not set');
  const voice = req.voiceId || config.audio.voidai.ttsVoice;
  const model = req.model   || config.audio.voidai.ttsModel;

  const res = await fetchRetry(`${cfg.baseURL}/audio/speech`, {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${cfg.apiKey}`,
      'Content-Type':  'application/json',
    },
    body:      JSON.stringify({ model, voice, input: text, response_format: format }),
    timeoutMs: 30_000,
  });

  if (!res.ok) {
    const detail = await safeReadError(res);
    throw new Error(`tts (voidai): HTTP ${res.status} ${detail}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { buffer: buf, mimeType: FORMAT_MIME[format], provider: 'voidai', voiceId: voice, model };
}

async function synthesizeElevenLabs(
  text:   string,
  req:    TtsRequest,
  format: NonNullable<TtsRequest['format']>,
): Promise<TtsResult> {
  const el = config.audio.elevenlabs;
  if (!el.enabled) throw new Error('tts: ELEVENLABS_API_KEY is not set');
  const voice = req.voiceId || el.defaultVoiceId;
  if (!voice) throw new Error('tts: no ElevenLabs voice id (set agent tts_voice or ELEVENLABS_DEFAULT_VOICE_ID)');
  const model = req.model || el.model;
  const outputFormat =
    format === 'wav'   ? 'pcm_16000'
    : format === 'opus' ? 'opus_48000_64'
    : 'mp3_44100_128';

  const url = `${el.baseURL}/text-to-speech/${encodeURIComponent(voice)}?output_format=${outputFormat}`;

  const res = await fetchRetry(url, {
    method:  'POST',
    headers: {
      'xi-api-key':   el.apiKey,
      'Content-Type': 'application/json',
      'Accept':       FORMAT_MIME[format],
    },
    body:      JSON.stringify({ text, model_id: model }),
    timeoutMs: 30_000,
  });

  if (!res.ok) {
    const detail = await safeReadError(res);
    throw new Error(`tts (elevenlabs): HTTP ${res.status} ${detail}`);
  }
  const raw = Buffer.from(await res.arrayBuffer());
  // ElevenLabs has no WAV container output — `wav` is requested as pcm_16000
  // (headerless 16 kHz / mono / 16-bit raw PCM). Wrap it in a RIFF header so the
  // 'audio/wav' mime is truthful; otherwise consumers (<audio>, Discord) play
  // raw PCM as static.
  const buf = format === 'wav' ? pcmToWav(raw, 16000, 1, 16) : raw;
  return { buffer: buf, mimeType: FORMAT_MIME[format], provider: 'elevenlabs', voiceId: voice, model };
}

async function synthesizeHermes(
  text:   string,
  req:    TtsRequest,
  format: NonNullable<TtsRequest['format']>,
): Promise<TtsResult> {
  const proxyUrl = config.hermes.proxyUrl;
  if (!proxyUrl) throw new Error('tts: HERMES_PROXY_URL is not set (Hermes TTS unavailable)');
  const voice    = req.voiceId || config.audio.hermes.ttsVoice;
  const model    = req.model   || 'tts-1';

  const res = await fetchRetry(`${proxyUrl}/tts`, {
    method:  'POST',
    headers: {
      'Authorization': 'Bearer hermes-proxy',
      'Content-Type':  'application/json',
    },
    body:      JSON.stringify({ model, voice, input: text }),
    timeoutMs: 30_000,
  });

  if (!res.ok) {
    const detail = await safeReadError(res);
    throw new Error(`tts (hermes): HTTP ${res.status} ${detail}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { buffer: buf, mimeType: FORMAT_MIME[format], provider: 'hermes', voiceId: voice, model };
}

async function synthesizeKokoro(
  text:   string,
  req:    TtsRequest,
  format: NonNullable<TtsRequest['format']>,
): Promise<TtsResult> {
  const k = config.audio.kokoro;
  if (!k.enabled) throw new Error('tts: KOKORO_API_KEY is not set');
  const voice = req.voiceId || k.defaultVoiceId;
  const model = req.model   || k.model;

  const res = await fetchRetry(`${k.baseURL}/audio/speech`, {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${k.apiKey}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      model,
      voice,
      input: text,
      response_format: format,
      stream: false, // buffer full response for Discord/dashboard attachment
    }),
    timeoutMs: 60_000,
  });

  if (!res.ok) {
    const detail = await safeReadError(res);
    throw new Error(`tts (kokoro): HTTP ${res.status} ${detail}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { buffer: buf, mimeType: FORMAT_MIME[format], provider: 'kokoro', voiceId: voice, model };
}

// ── Piper ──────────────────────────────────────────────────────────────────
// Self-hosted piper.http_server (piper1-gpl). POST /synthesize {text} -> WAV
// bytes in one hop. No auth; reached over the NetBird mesh by IP.
//
// NO CONCURRENCY GATE — deliberate. Chatterbox needed a semaphore(1) because it
// cloned in real time (up to 120s). Piper is a threaded server: measured 5
// parallel requests at 1.14s wall vs 0.70s for one, so parallelism costs ~1.6x
// latency, not 5x. Serialising here would make the fleet SLOWER for no benefit.
//
// ⚠ SINGLE-MODEL SERVER — the important caveat.
// piper.http_server loads exactly one voice at startup (`--model`) and has no
// per-request voice selection. Measured against this deployment: `voice`,
// `model`, `voice_id`, `model_name`, `speaker`, `name`, `voice_name`, `model_id`
// and the query-string forms were ALL ignored — every request returned
// en_US-lessac-medium, and an unknown voice returned HTTP 200 with default-voice
// audio rather than an error. That silent-fallback is exactly the shape that
// hides misconfiguration, so we send the voice field anyway (forward-compatible
// if the server gains multi-model support) and WARN when the loaded model does
// not match what the caller asked for. Never assume the request was honoured.
const PIPER_VOICE_MISMATCH_LOG_MS = 10 * 60 * 1000;
let lastPiperMismatchLog = 0;

async function synthesizePiper(
  text:   string,
  req:    TtsRequest,
  format: NonNullable<TtsRequest['format']>,
): Promise<TtsResult> {
  const p = config.audio.piper;
  if (!p.enabled) throw new Error('tts: Piper is disabled (set PIPER_ENABLED=true)');

  const requestedVoice = req.voiceId?.trim() || p.defaultVoice || '';

  const res = await fetchRetry(`${p.baseURL}/synthesize`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'audio/wav' },
    // `voice` is sent for forward compatibility; this server version ignores it.
    body:    JSON.stringify(requestedVoice ? { text, voice: requestedVoice } : { text }),
    timeoutMs: 30_000,
  }, 2);  // idempotent — safe to retry once

  if (!res.ok) {
    const detail = await safeReadError(res);
    throw new Error(`tts (piper): HTTP ${res.status} ${detail}`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  // A 44-byte body is a WAV header with no samples — synthesis silently produced
  // nothing.
  // Piper answers 200 on a bad request, so size is the only real success signal.
  if (buf.length <= 44) {
    throw new Error(`tts (piper): empty audio (${buf.length} bytes) — check the text and the loaded model`);
  }

  // Report the voice the server ACTUALLY used, not the one we asked for, so
  // X-Voice-Id on /api/audio/speak and the audio cache key never claim a voice
  // that was not rendered. Rate-limited because every fleet synthesis with a
  // per-agent voice would otherwise log.
  let effectiveVoice = requestedVoice;
  const loaded = await loadedPiperVoice();
  if (loaded) {
    effectiveVoice = loaded;
    if (requestedVoice && loaded !== requestedVoice) {
      const now = Date.now();
      if (now - lastPiperMismatchLog > PIPER_VOICE_MISMATCH_LOG_MS) {
        lastPiperMismatchLog = now;
        logger.warn('tts (piper): voice ignored by single-model server', {
          requested: requestedVoice,
          served:    loaded,
          hint:      'piper.http_server loads one --model at startup; run one instance per voice or switch to a multi-model server',
        });
      }
    }
  }

  // Piper always returns WAV (measured: RIFF, 16-bit mono 22050 Hz) regardless
  // of the caller's requested format. Report the real mime rather than the
  // requested one — lying here produces a file the browser cannot decode.
  const ct = res.headers.get('content-type') ?? '';
  const mimeType = ct.includes('wav') || !ct ? 'audio/wav' : ct.split(';')[0].trim();
  if (format !== 'wav') {
    logger.debug('tts (piper): returns WAV; requested format ignored', { requested: format });
  }

  return { buffer: buf, mimeType, provider: 'piper', voiceId: effectiveVoice, model: 'piper' };
}
async function safeReadError(res: Response): Promise<string> {
  try {
    const t = (await res.text()).slice(0, 240);
    return t || res.statusText;
  } catch {
    return res.statusText;
  }
}

/**
 * Split text into chunks that fit within maxChars, breaking at sentence
 * boundaries where possible. Used by enqueue sites to avoid single-job
 * timeouts on long replies.
 */
export function chunkTextForTts(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    const lastBoundary = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('.\n'),
      window.lastIndexOf('!\n'),
      window.lastIndexOf('?\n'),
    );

    const cutAt = lastBoundary > 0 ? lastBoundary + 2 : maxChars;
    chunks.push(remaining.slice(0, cutAt).trim());
    remaining = remaining.slice(cutAt).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks.filter(c => c.length > 0);
}

/** Resolve TTS provider+voice for an agent record, falling back to env defaults. */
export function resolveAgentVoice(agent: { tts_provider?: string | null; tts_voice?: string | null }): { provider: TtsProvider; voiceId: string } {
  const raw = agent.tts_provider;
  // Surface misconfiguration: a non-empty provider string we don't recognise
  // (e.g. a typo like '11labs') silently falls through to the default below,
  // which otherwise masks the error with the wrong voice.
  if (raw && raw.trim() && !KNOWN_TTS_PROVIDERS.includes(raw as TtsProvider)) {
    logger.warn('tts: unrecognised tts_provider, using default', { tts_provider: raw });
  }
  // An agent with no explicit provider inherits TTS_PROVIDER, so clearing the
  // column is how you hand an agent back to the system-wide default.
  const provider: TtsProvider =
    raw === 'elevenlabs' ? 'elevenlabs'
    : raw === 'hermes'   ? 'hermes'
    : raw === 'kokoro'   ? 'kokoro'
    : raw === 'piper'    ? 'piper'
    : raw === 'voidai'   ? 'voidai'
    : defaultTtsProvider();
  const voiceId =
    (agent.tts_voice && agent.tts_voice.trim()) ||
    (provider === 'elevenlabs' ? config.audio.elevenlabs.defaultVoiceId
    : provider === 'hermes'    ? config.audio.hermes.ttsVoice
    : provider === 'kokoro'    ? config.audio.kokoro.defaultVoiceId
    : provider === 'piper'     ? config.audio.piper.defaultVoice
    : config.audio.voidai.ttsVoice);
  return { provider, voiceId };
}

export function logTtsFailure(where: string, err: unknown): void {
  logger.error(`tts: ${where}`, { err: (err as Error)?.message });
}

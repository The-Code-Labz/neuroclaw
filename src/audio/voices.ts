// Voice catalog for the dashboard picker.
//
// VoidAI: the OpenAI TTS voices are a fixed enum (no /voices endpoint), so
// they're hardcoded here.
//
// ElevenLabs: GET /v1/voices returns the user's full library (premade +
// cloned). Cached for 5 minutes to keep the picker snappy without hammering
// the API every time the agents page mounts.

import { config } from '../config';

export interface VoiceOption {
  id:       string;
  name:     string;
  // Optional metadata for the UI (preview URL, language, gender) — we surface
  // whatever the provider returns but always include id+name as the contract.
  preview?: string | null;
  labels?:  Record<string, string>;
}

const VOIDAI_VOICES: VoiceOption[] = [
  { id: 'alloy',   name: 'Alloy'   },
  { id: 'echo',    name: 'Echo'    },
  { id: 'fable',   name: 'Fable'   },
  { id: 'onyx',    name: 'Onyx'    },
  { id: 'nova',    name: 'Nova'    },
  { id: 'shimmer', name: 'Shimmer' },
];

export function listVoidAIVoices(): VoiceOption[] {
  return VOIDAI_VOICES;
}

interface ElevenCacheEntry {
  fetchedAt: number;
  voices:    VoiceOption[];
}

const ELEVEN_CACHE_TTL_MS = 5 * 60 * 1000;
let elevenCache: ElevenCacheEntry | null = null;

export async function listElevenLabsVoices(force = false): Promise<VoiceOption[]> {
  const el = config.audio.elevenlabs;
  if (!el.enabled) return [];

  const now = Date.now();
  if (!force && elevenCache && now - elevenCache.fetchedAt < ELEVEN_CACHE_TTL_MS) {
    return elevenCache.voices;
  }

  const res = await fetch(`${el.baseURL}/voices`, {
    headers: { 'xi-api-key': el.apiKey, 'Accept': 'application/json' },
  });
  if (!res.ok) {
    // Fall back to the cached list if we have one — better than crashing the picker.
    if (elevenCache) return elevenCache.voices;
    throw new Error(`elevenlabs voices: HTTP ${res.status}`);
  }
  const body = await res.json().catch(() => null) as { voices?: Array<{ voice_id: string; name: string; preview_url?: string; labels?: Record<string, string> }> } | null;
  const voices: VoiceOption[] = (body?.voices ?? []).map(v => ({
    id:      v.voice_id,
    name:    v.name,
    preview: v.preview_url ?? null,
    labels:  v.labels,
  }));
  elevenCache = { fetchedAt: now, voices };
  return voices;
}

let kokoroCache:      { fetchedAt: number; voices: VoiceOption[] } | null = null;
let piperCache:       { fetchedAt: number; voices: VoiceOption[] } | null = null;

export async function listKokoroVoices(force = false): Promise<VoiceOption[]> {
  const k = config.audio.kokoro;
  if (!k.enabled) return [];

  const now = Date.now();
  if (!force && kokoroCache && now - kokoroCache.fetchedAt < ELEVEN_CACHE_TTL_MS) {
    return kokoroCache.voices;
  }

  const res = await fetch(`${k.baseURL}/audio/voices`, {
    headers: { 'Authorization': `Bearer ${k.apiKey}`, 'Accept': 'application/json' },
  });
  if (!res.ok) {
    if (kokoroCache) return kokoroCache.voices;
    throw new Error(`kokoro voices: HTTP ${res.status}`);
  }
  const body = await res.json().catch(() => null) as { voices?: Array<{ id: string; name: string }> } | null;
  const voices: VoiceOption[] = (body?.voices ?? []).map((v) => ({
    id:   v.id,
    name: v.name,
  }));
  kokoroCache = { fetchedAt: now, voices };
  return voices;
}

// Piper TTS — self-hosted piper.http_server (piper1-gpl).
//
// GET /voices returns a MAP keyed by model name, where each value is the full
// model config INCLUDING a ~2 KB phoneme_id_map. Measured: 30 voices = 73 KB.
// Never proxy that raw to the browser — we project it down to {id,name,labels}
// (~2 KB) here, which is the whole reason this function exists rather than a
// pass-through.
//
// IMPORTANT — this lists what is INSTALLED ON DISK, not what the running server
// can synthesize. piper.http_server loads exactly ONE model at startup
// (`--model`) and silently ignores any per-request voice selection, so a voice
// appearing here is NOT a promise it can be used. See `loadedPiperVoice()` and
// the PIPER_SINGLE_MODEL note in tts.ts.
export async function listPiperVoices(force = false): Promise<VoiceOption[]> {
  const p = config.audio.piper;
  if (!p.enabled) return [];

  const now = Date.now();
  if (!force && piperCache && now - piperCache.fetchedAt < ELEVEN_CACHE_TTL_MS) {
    return piperCache.voices;
  }

  const res = await fetch(`${p.baseURL}/voices`, {
    headers: { 'Accept': 'application/json' },
    signal:  AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    if (piperCache) return piperCache.voices;
    throw new Error(`piper voices: HTTP ${res.status}`);
  }

  // Measured shape: { "en_US-oracle-medium": { audio:{sample_rate}, espeak:{voice},
  // num_speakers, phoneme_id_map:{...}, ... }, ... }. Tolerate an array or a
  // {voices:[]} envelope too in case a future server version changes it.
  const body = await res.json().catch(() => null) as
    | Record<string, PiperVoiceConfig>
    | Array<{ name?: string }>
    | { voices?: Array<{ name?: string }> }
    | null;

  let voices: VoiceOption[];
  if (body && !Array.isArray(body) && !('voices' in body)) {
    voices = Object.entries(body as Record<string, PiperVoiceConfig>).map(([id, cfg]) => ({
      id,
      name: prettifyPiperName(id),
      labels: {
        language:    cfg?.espeak?.voice ?? '',
        sample_rate: String(cfg?.audio?.sample_rate ?? ''),
        speakers:    String(cfg?.num_speakers ?? 1),
      },
    }));
  } else {
    const rawList = Array.isArray(body) ? body : (body as { voices?: Array<{ name?: string }> })?.voices ?? [];
    voices = rawList.map(v => ({ id: v.name ?? '', name: prettifyPiperName(v.name ?? '') })).filter(v => v.id);
  }

  voices.sort((a, b) => a.id.localeCompare(b.id));
  piperCache = { fetchedAt: now, voices };
  return voices;
}

interface PiperVoiceConfig {
  audio?:        { sample_rate?: number };
  espeak?:       { voice?: string };
  num_speakers?: number;
}

/** "en_US-oracle-v2-medium" -> "Oracle v2 (en_US, medium)". Cosmetic only. */
function prettifyPiperName(id: string): string {
  const m = /^([a-z]{2}_[A-Z]{2})-(.+)-([a-z]+)$/.exec(id);
  if (!m) return id;
  const [, locale, stem, quality] = m;
  const label = stem.replace(/[-_]/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
  return `${label} (${locale}, ${quality})`;
}

/**
 * The model the running Piper server actually has loaded, read from GET /info.
 *
 * This is the ONLY reliable answer to "what voice will I get", because
 * piper.http_server ignores per-request voice selection. Returns null when the
 * server is unreachable or disabled — callers must treat null as "unknown",
 * never as "matches".
 */
export async function loadedPiperVoice(): Promise<string | null> {
  const p = config.audio.piper;
  if (!p.enabled) return null;
  try {
    const res = await fetch(`${p.baseURL}/info`, {
      headers: { 'Accept': 'application/json' },
      signal:  AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null) as { voice?: { name?: string } } | null;
    return body?.voice?.name?.trim() || null;
  } catch {
    return null;
  }
}

/** Return the picker payload for all providers in a single call (used by /api/audio/voices). */
export async function listAllVoices(): Promise<{
  voidai: VoiceOption[];
  elevenlabs: VoiceOption[];
  kokoro: VoiceOption[];
  piper: VoiceOption[];
  elevenlabsAvailable: boolean;
  kokoroAvailable: boolean;
  piperAvailable: boolean;
  /** Model the Piper server actually has loaded; null = unknown/unreachable. */
  piperLoadedVoice: string | null;
  /** True when Piper ignores per-request voice selection (single-model server). */
  piperSingleModel: boolean;
}> {
  const elevenAvailable = config.audio.elevenlabs.enabled;
  const kokoroAvailable = config.audio.kokoro.enabled;
  const piperAvailable  = config.audio.piper.enabled;
  const [ elevenlabs, kokoro, piper, piperLoadedVoice ] = await Promise.all([
    elevenAvailable ? listElevenLabsVoices().catch(() => [] as VoiceOption[]) : Promise.resolve([] as VoiceOption[]),
    kokoroAvailable ? listKokoroVoices().catch(() => [] as VoiceOption[])     : Promise.resolve([] as VoiceOption[]),
    piperAvailable  ? listPiperVoices().catch(() => [] as VoiceOption[])      : Promise.resolve([] as VoiceOption[]),
    piperAvailable  ? loadedPiperVoice()                                      : Promise.resolve(null),
  ]);
  return {
    voidai: listVoidAIVoices(),
    elevenlabs,
    kokoro,
    piper,
    elevenlabsAvailable: elevenAvailable,
    kokoroAvailable,
    piperAvailable,
    piperLoadedVoice,
    // Measured against piper1-gpl http_server: every request returns the model
    // loaded at startup regardless of the body's voice field. Surfaced so the UI
    // can say so instead of implying 30 selectable voices.
    piperSingleModel: piperAvailable,
  };
}

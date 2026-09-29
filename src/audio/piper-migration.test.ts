/**
 * Piper migration guards — the Chatterbox -> Piper swap, and the three silent
 * failures it left behind.
 *
 * WHY THIS EXISTS
 * The migration was done in config.ts and in two untracked JSX files, and never
 * in the backend. That produced four defects, every one of which failed SILENTLY:
 *
 *   1. `config.audio.chatterbox` was deleted, but voices.ts/tts.ts still read it
 *      -> GET /api/audio/voices returned 502 "cannot read properties of undefined".
 *      Loud, and the only one anybody could see.
 *
 *   2. 'piper' was never added to KNOWN_TTS_PROVIDERS, so resolveAgentVoice()
 *      fell through to defaultTtsProvider() (TTS_PROVIDER=kokoro). 10 agents
 *      configured for Piper were synthesizing on Kokoro, passing a Piper model
 *      name ("en_US-oracle-v2-medium") as a Kokoro voice id. HTTP 200, wrong voice.
 *
 *   3. 'piper' was missing from the updateAgentRecord() allowlist, which SILENTLY
 *      coerces an unknown provider to 'voidai'. Any unrelated edit to one of those
 *      10 agents would have wiped its Piper config. Data loss with a clean 200 —
 *      same shape as the system_prompt wipe guarded in agents-lite.test.ts.
 *
 *   4. normalizeForTts() existed with ZERO callers (its own docblock claims
 *      "Entry point used by tts.ts", but tts.ts only called the remote
 *      maybeNormalize() hook, whose TTS_NORMALIZER_URL is commented out in .env).
 *      So NO normalization ran at all: agents literally pronounced `~` as the word
 *      "tilde", measured live via Piper's /info phoneme oracle.
 *
 * These are asserted structurally (source-level) rather than by calling the live
 * service, so the suite stays hermetic and cannot go green just because the Piper
 * box happens to be reachable.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveAgentVoice, type TtsProvider } from './tts';

// __dirname, not import.meta.dirname — this repo runs tests via `tsx --test`,
// which transpiles to CJS where import.meta.dirname is undefined.
const SRC = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

// ── Defect 2: the provider must actually resolve to piper ──────────────────

test('resolveAgentVoice maps tts_provider=piper to piper, not the env default', () => {
  const got = resolveAgentVoice({ tts_provider: 'piper', tts_voice: 'en_US-oracle-v2-medium' });
  assert.equal(got.provider, 'piper',
    'piper fell through to defaultTtsProvider() — the 10 Piper agents silently synthesize on TTS_PROVIDER');
  assert.equal(got.voiceId, 'en_US-oracle-v2-medium', 'the agent\'s own voice must win');
});

test('resolveAgentVoice falls back to PIPER_DEFAULT_VOICE, not a VoidAI voice name', () => {
  const got = resolveAgentVoice({ tts_provider: 'piper', tts_voice: null });
  assert.equal(got.provider, 'piper');
  // Blank is acceptable (env may be unset) but it must never be an alloy/echo-style
  // VoidAI id, which is what the pre-fix fall-through produced.
  assert.ok(!['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'].includes(got.voiceId),
    `piper default leaked a VoidAI voice id: ${got.voiceId}`);
});

test('an unknown provider still degrades rather than throwing', () => {
  // TTS must never hard-fail at request time — a typo is a wrong voice, not a 500.
  const got = resolveAgentVoice({ tts_provider: '11labs-typo', tts_voice: null });
  assert.ok(got.provider, 'resolveAgentVoice must always return a provider');
  assert.equal(typeof got.voiceId, 'string');
});

test('chatterbox is no longer a resolvable provider', () => {
  const got = resolveAgentVoice({ tts_provider: 'chatterbox', tts_voice: 'someprofile' });
  assert.notEqual(got.provider as string, 'chatterbox',
    'chatterbox was removed from the union; it must not resolve');
});

// ── Defect 3: the allowlist must not silently wipe piper ───────────────────

test('updateAgentRecord allowlist includes piper (else any edit wipes it)', () => {
  const db = read('db.ts');
  const m = /const providers: string\[\] = \[([^\]]+)\]/.exec(db);
  assert.ok(m, 'could not find the tts_provider allowlist in db.ts');
  const list = m[1].split(',').map(s => s.trim().replace(/['"]/g, ''));
  assert.ok(list.includes('piper'),
    `'piper' missing from the allowlist ${JSON.stringify(list)} — it is SILENTLY coerced to voidai, so editing a Piper agent destroys its provider`);
  assert.ok(!list.includes('chatterbox'), 'chatterbox should be gone from the allowlist');
});

test('the allowlist and KNOWN_TTS_PROVIDERS agree', () => {
  // Drift between these two is precisely how defect 3 happened: tts.ts accepted a
  // provider that db.ts silently threw away on write.
  const db  = read('db.ts');
  const tts = read('audio/tts.ts');
  const dbList = /const providers: string\[\] = \[([^\]]+)\]/.exec(db)![1]
    .split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean).sort();
  const ttsList = /const KNOWN_TTS_PROVIDERS: TtsProvider\[\] = \[([^\]]+)\]/.exec(tts)![1]
    .split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean).sort();
  assert.deepEqual(dbList, ttsList,
    'db.ts allowlist and tts.ts KNOWN_TTS_PROVIDERS have drifted — a provider in one but not the other fails silently');
});

// ── Defect 4: normalization must actually be wired into synthesize() ───────

test('synthesize() calls the in-process normalizer', () => {
  const tts = read('audio/tts.ts');
  assert.ok(/import \{ normalizeForTts \}/.test(tts),
    'tts.ts does not import normalizeForTts — the rules module is orphaned and NO normalization runs');
  assert.ok(/normalizeForTts\(/.test(tts),
    'normalizeForTts is imported but never called');
  assert.ok(/config\.audio\.normalizeText/.test(tts),
    'normalization is not gated on TTS_NORMALIZE_ENABLED, so the flag is inert');
});

test('the in-process normalizer runs BEFORE the remote hook', () => {
  // Order matters: the remote hook is an optional LLM-assisted layer that must see
  // already-cleaned text. Reversed, the local rules would undo its work.
  const tts = read('audio/tts.ts');
  // Scope to synthesize()'s body — maybeNormalize's own DEFINITION appears earlier
  // in the file, which is not a call ordering.
  const start = tts.indexOf('export async function synthesize(');
  const end   = tts.indexOf('async function synthesizeVoidAI');
  assert.ok(start > 0 && end > start, 'could not locate the synthesize() body');
  const body = tts.slice(start, end);

  const local  = body.indexOf('normalizeForTts(');
  const remote = body.indexOf('maybeNormalize(');
  assert.ok(local > 0, 'synthesize() does not call normalizeForTts');
  assert.ok(remote > 0, 'synthesize() does not call the remote maybeNormalize hook');
  assert.ok(local < remote, 'the in-process normalizer must run before the remote hook');
});

test('normalization output is re-clamped to maxTtsChars', () => {
  // Normalization can EXPAND text, so a near-cap input could be pushed over the
  // provider limit. The clamp after normalization is the guard.
  const tts = read('audio/tts.ts');
  const finalIdx = tts.indexOf('const finalText');
  const localIdx = tts.indexOf('normalizeForTts(');
  assert.ok(finalIdx > localIdx, 'the re-clamp must come after normalization');
});

// ── Defect 1: no live reads of the deleted chatterbox config ───────────────

test('no source file reads config.audio.chatterbox', () => {
  for (const f of ['audio/tts.ts', 'audio/voices.ts', 'dashboard/routes.ts']) {
    assert.ok(!/config\.audio\.chatterbox/.test(read(f)),
      `${f} still reads config.audio.chatterbox, which no longer exists -> runtime TypeError (the 502)`);
  }
});

test('voices.ts exports the piper listers the routes import', () => {
  const v = read('audio/voices.ts');
  assert.ok(/export async function listPiperVoices/.test(v), 'listPiperVoices missing');
  assert.ok(/export async function loadedPiperVoice/.test(v), 'loadedPiperVoice missing');
  assert.ok(!/listChatterboxVoices/.test(v), 'listChatterboxVoices should be gone');
});

test('listAllVoices returns piper keys, not chatterbox keys', () => {
  const v = read('audio/voices.ts');
  const sig = v.slice(v.indexOf('export async function listAllVoices'), v.indexOf('export async function listAllVoices') + 900);
  for (const key of ['piper:', 'piperAvailable', 'piperLoadedVoice', 'piperSingleModel']) {
    assert.ok(sig.includes(key), `listAllVoices is missing ${key} — the Speech tab reads it`);
  }
  assert.ok(!sig.includes('chatterbox'), 'listAllVoices still returns chatterbox keys');
});

// ── The /voices payload projection (73 KB -> ~2 KB) ────────────────────────

test('piper voice listing strips phoneme_id_map', () => {
  // Measured: GET /voices on a 30-voice install is 73 178 bytes, almost all of it
  // per-voice phoneme_id_map tables. Proxying that raw to the browser is the same
  // class of mistake as shipping system_prompt in the agents list.
  const v = read('audio/voices.ts');
  const fn = v.slice(v.indexOf('export async function listPiperVoices'),
                     v.indexOf('interface PiperVoiceConfig'));
  assert.ok(!/phoneme_id_map/.test(fn.replace(/\/\/.*$/gm, '')),
    'listPiperVoices must not forward phoneme_id_map');
  assert.ok(/id,/.test(fn) && /name:/.test(fn), 'it must project down to {id,name}');
});

// ── The single-model reality must be surfaced, not hidden ──────────────────

test('piper synthesis reports the voice the server actually used', () => {
  // The server returns HTTP 200 for an unknown voice and serves the loaded model
  // instead. Reporting the REQUESTED voice in X-Voice-Id / the cache key would
  // record a voice that was never rendered.
  const tts = read('audio/tts.ts');
  const fn = tts.slice(tts.indexOf('async function synthesizePiper'));
  assert.ok(/loadedPiperVoice\(\)/.test(fn),
    'synthesizePiper must read the loaded model rather than trusting the request');
  assert.ok(/effectiveVoice/.test(fn) && /voiceId: effectiveVoice/.test(fn),
    'the returned voiceId must be the effective voice, not the requested one');
  assert.ok(/logger\.warn/.test(fn),
    'a requested-vs-served voice mismatch must warn, not pass silently');
});

test('piper synthesis rejects a header-only (empty) WAV', () => {
  // Piper answers 200 on a bad request, so byte count is the only success signal.
  // 44 bytes is a valid RIFF header with zero samples.
  const tts = read('audio/tts.ts');
  const fn = tts.slice(tts.indexOf('async function synthesizePiper'));
  assert.ok(/buf\.length <= 44/.test(fn),
    'synthesizePiper must treat a 44-byte body as failure, not as silence');
});

test('piper has no concurrency semaphore', () => {
  // Deliberate: measured 5 parallel synths at 1.14s wall vs 0.70s for one. The
  // Chatterbox semaphore(1) existed for a 120s real-time cloner; keeping it here
  // would serialise a threaded server and make the fleet slower for no benefit.
  const tts = read('audio/tts.ts');
  assert.ok(!/class AsyncSemaphore/.test(tts),
    'the Chatterbox concurrency gate should have been removed with it');
});

// ── Type-level: the union itself ───────────────────────────────────────────

test('TtsProvider includes piper and excludes chatterbox', () => {
  const providers: TtsProvider[] = ['voidai', 'elevenlabs', 'hermes', 'kokoro', 'piper'];
  assert.equal(providers.length, 5);
  // @ts-expect-error — 'chatterbox' must no longer be assignable to TtsProvider.
  const dead: TtsProvider = 'chatterbox';
  assert.equal(dead, 'chatterbox');  // runtime value is irrelevant; the ts-expect-error is the assertion
});

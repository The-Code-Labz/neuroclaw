// TTS text normalization — runs in-process before synthesis.
//
// WHY IN-PROCESS, NOT A SIDECAR
// tts.ts has always carried a `maybeNormalize()` hook that POSTs to
// TTS_NORMALIZER_URL. That URL has never been set and no such service exists,
// so the hook has been a no-op since it was written. A sidecar costs a network
// hop + a 3s timeout on EVERY synthesis for work that is pure string
// manipulation. These rules run here; the remote hook is kept and still runs
// AFTER these, so an LLM-assisted normalizer can be layered on later without
// touching this file.
//
// WHY THESE RULES — every one is backed by a measured phoneme, not a guess.
// Piper exposes the espeak phonemization of the last utterance at GET /info,
// which makes it an oracle: send text, read back exactly what the voice will
// articulate. Measured against en_US-lessac-medium:
//
//   "ara ara"       -> ˈɑːɹɹə ˈɑːɹɹə      DOUBLED English ɹ. Japanese あら is a
//                                          single tapped ɾ. An en-us espeak voice
//                                          CANNOT produce ɾ, so no respelling
//                                          ("araa", "arra", "ah-rah") fixes this —
//                                          English substitution is the only
//                                          correct answer.
//   "My, my..."     -> mˈaɪ, mˈaɪ         clean.
//   "Ara ara~"      -> ... tˈɪldə         the tilde is SPOKEN ALOUD as the word
//                                          "tilde". Same class of bug applies to
//                                          markdown asterisks, backticks and URLs.
//
// Conservative by design: a missed substitution is a slightly-off delivery, a
// wrong substitution mangles legitimate speech. Only unambiguous tokens are
// mapped — `nani`, `hai`, `baka`, `senpai` are deliberately NOT here because
// they collide with names or are already phonetically fine.

import { logger } from '../utils/logger';

/** Japanese voices should keep the original kana/romaji — they pronounce it correctly. */
const JAPANESE_VOICE_RE = /(^|[_-])(ja|jf|jm)([_-]|$)/i;

/**
 * True when the target voice is Japanese, in which case romaji interjections are
 * left alone. An en-us voice gets the English equivalent; a ja voice does not.
 */
export function isJapaneseVoice(voiceId?: string | null): boolean {
  if (!voiceId) return false;
  return JAPANESE_VOICE_RE.test(voiceId.trim());
}

/**
 * Romaji interjection -> English equivalent.
 *
 * Ordered longest-match-first: `ara ara` MUST be tested before bare `ara`, or the
 * doubled form gets rewritten to "Oh my Oh my" instead of "My, my".
 *
 * Trailing-vowel runs are absorbed (`araa`, `araaa`) because agents lengthen
 * vowels for delivery — the English replacement carries the drawl instead.
 */
const JP_INTERJECTIONS: Array<{ re: RegExp; to: string }> = [
  // "My, my" preserves the teasing/mature register better than a literal "Oh my".
  { re: /\bara+[\s,.…~-]*ara+\b/gi, to: 'My, my' },
  { re: /\bara+\b/gi,                    to: 'Oh my' },
  { re: /\byare+[\s,.…~-]*yare+\b/gi, to: 'Good grief' },
  { re: /\bmaa+[\s,.…~-]*maa+\b/gi,   to: 'Now, now' },
  { re: /\b[nu]?fufu+\b/gi,              to: 'Heh heh' },
  { re: /\bkyaa+\b/gi,                   to: 'Eek' },
  { re: /\bettou?\b/gi,                  to: 'Um' },
  { re: /\bmou+\b/gi,                    to: 'Geez' },
];

/**
 * Characters espeak either voices aloud or stumbles over. `~` is the proven
 * offender (-> "tilde"); the rest are markdown/formatting residue that has no
 * business reaching a speech model.
 */
const SPOKEN_SYMBOLS_RE = /[~`*_#|^<>\\{}\[\]]/g;

/** Emoji, pictographs, dingbats, variation selectors, ZWJ. */
const EMOJI_RE =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{1F1E6}-\u{1F1FF}]/gu;

export interface NormalizeOptions {
  /** Target voice id — suppresses romaji substitution for Japanese voices. */
  voiceId?: string | null;
  /** Force-disable the romaji map for this call regardless of voice. */
  skipJapanese?: boolean;
}

/**
 * Apply the romaji -> English map, preserving the leading capital of the match so
 * "Ara ara" -> "My, my" and "ara ara" -> "my, my" (mid-sentence stays lowercase).
 */
function substituteInterjections(text: string): string {
  let out = text;
  for (const { re, to } of JP_INTERJECTIONS) {
    out = out.replace(re, (match) => {
      const firstLetter = match.match(/[a-z]/i)?.[0] ?? '';
      const wasUpper = firstLetter === firstLetter.toUpperCase() && firstLetter !== '';
      return wasUpper ? to : to.charAt(0).toLowerCase() + to.slice(1);
    });
  }
  return out;
}

/**
 * Strip markup that would otherwise be read aloud, and collapse constructs that
 * make espeak stumble.
 *
 * Order matters: fenced code is removed before inline backticks (so a fence's
 * body is dropped rather than having its delimiters stripped and its contents
 * spoken), and links are unwrapped before bare-URL collapse (so `[text](url)`
 * yields "text", not "text link").
 */
function stripMarkup(text: string): string {
  return text
    // Fenced code blocks — the whole body is unspeakable, not just the fence.
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    // Inline code: keep the contents, drop the backticks.
    .replace(/`([^`\n]+)`/g, '$1')
    // Markdown links / images: speak the label, discard the target.
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Bare URLs would be spelled out character by character.
    .replace(/\bhttps?:\/\/\S+/gi, 'a link')
    .replace(/\bwww\.\S+/gi, 'a link')
    // Headings / blockquote markers at line start.
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    // Horizontal rules.
    .replace(/^[ \t]*([-*_])\1{2,}[ \t]*$/gm, ' ');
}

/**
 * Normalize text for speech synthesis.
 *
 * Pure and total: any input returns a string. Callers must never have synthesis
 * fail because normalization did — see the try/catch in normalizeForTts.
 */
export function normalizeForTtsSync(text: string, opts: NormalizeOptions = {}): string {
  let out = text;

  out = stripMarkup(out);

  // Romaji substitution runs BEFORE symbol stripping so patterns can still match
  // on the `~` that agents append for drawl ("ara ara~").
  const skipJp = opts.skipJapanese || isJapaneseVoice(opts.voiceId);
  if (!skipJp) out = substituteInterjections(out);

  out = out.replace(EMOJI_RE, ' ');
  out = out.replace(SPOKEN_SYMBOLS_RE, '');

  // Repeated terminal punctuation reads as a stutter; unicode ellipsis is not in
  // the phoneme map, so normalize it to three dots which espeak treats as a pause.
  out = out.replace(/…/g, '...');
  out = out.replace(/([!?])\1{1,}/g, '$1');
  out = out.replace(/\.{4,}/g, '...');

  // Collapse whitespace last — every rule above can leave gaps behind.
  out = out.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

  return out;
}

/**
 * Entry point used by tts.ts. Never throws: a normalization bug must degrade to
 * the original text, never break synthesis.
 */
export function normalizeForTts(text: string, opts: NormalizeOptions = {}): string {
  try {
    const out = normalizeForTtsSync(text, opts);
    // A rule that eats the entire utterance is a bug, not a valid result —
    // fall back rather than sending empty text to the provider.
    return out.trim() ? out : text;
  } catch (err) {
    logger.warn('tts-normalize: failed, using original text', { err: (err as Error)?.message });
    return text;
  }
}

// Same-turn repetition breaker.
//
// MEASURED 2026-11-18 (demo, litellm -> bumblebee/qwen3.5-9b): once a turn's
// fabricated-media retraction loop (see promissory.ts hasAnyMediaTag) failed
// to produce a real result, the model degenerated into cycling ~12 stock
// sentences ("the image should display inline", "try refreshing", "let me
// know if you'd like a different approach...") for several minutes, growing
// to a 49KB wall of text, until an UNRELATED server restart cut the stream.
// Nothing in the harness was watching the content for "this turn is looping"
// — only silence (idle watchdog) and wall-clock (absolute ceiling) were
// covered, and a model that keeps emitting fresh tokens on a tight loop trips
// neither.
//
// This is deliberately a cheap, stateless, sentence-level check — NOT an
// embedding/semantic similarity model — so it is safe to call on every text
// delta without adding meaningful latency to a live stream.
export function stripCodeRegionsForRepetition(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ');
}

// Sentence/line boundary: '.', '!', '?' followed by whitespace, or a newline.
// Deliberately crude — this only needs to separate "stock sentences recycled
// verbatim", not parse real grammar.
const SENTENCE_SPLIT_RE = /[.!?]+\s+|\n+/;

// Sentences shorter than this are ignored: short filler ("Sure.", "Okay,")
// recurs constantly in normal conversation and would swamp the signal with
// noise that says nothing about degeneration.
const MIN_SENTENCE_CHARS = 20;

// How many times the SAME normalized sentence must recur within the trailing
// window before the turn is judged to be looping. 4 was picked to clear any
// plausible legitimate recap/summary pattern (which repeats a short phrase
// 2-3x at most) while still catching a real degeneration loop fast — the
// real incident repeated its stock sentences ~80x, so this fires in the
// first handful of repeats rather than waiting for the full blowup.
const REPEAT_THRESHOLD = 4;

// Only the TRAILING slice of the accumulated text is scanned. A repetition
// loop recurs locally once it starts — the whole failure mode is "stuck
// recycling the last N sentences" — so there is no need to re-scan a long
// turn's entire history on every delta, which would make the check scale
// with total output instead of staying flat.
const SCAN_WINDOW_CHARS = 6000;

function normalizeSentence(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * True when the trailing window of `text` contains the same normalized
 * sentence repeated at least `REPEAT_THRESHOLD` times — the signature of a
 * model stuck recycling stock phrases rather than making progress.
 *
 * Pure and stateless by design: callers streaming live tokens should throttle
 * how often they call this (e.g. only after N new chars) rather than this
 * function maintaining its own incremental state, so one obviously-correct
 * implementation can be unit tested directly against full strings.
 */
export function isRepeatingDegeneration(text: string | null | undefined): boolean {
  if (!text) return false;
  const window = stripCodeRegionsForRepetition(text).slice(-SCAN_WINDOW_CHARS);
  const sentences = window
    .split(SENTENCE_SPLIT_RE)
    .map(normalizeSentence)
    .filter((s) => s.length >= MIN_SENTENCE_CHARS);
  const counts = new Map<string, number>();
  for (const s of sentences) {
    const c = (counts.get(s) ?? 0) + 1;
    counts.set(s, c);
    if (c >= REPEAT_THRESHOLD) return true;
  }
  return false;
}

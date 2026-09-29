/**
 * Guard: Discord stream pacing — the rules that decide WHEN a user sees
 * something during a turn.
 *
 * Why this exists — two measured problems:
 *
 *  1. The flush loop slept its full steady interval (750ms) BEFORE its first
 *     flush, so the first token sat in the buffer up to 750ms after arriving.
 *     That is dead air added on top of time-to-first-token, on every reply.
 *
 *  2. Between the ▌ placeholder (posted in milliseconds) and the first token
 *     there is a multi-second window — process spawn + prefill, plus every tool
 *     call on a tool-using turn — during which the message never changed. A
 *     static cursor is indistinguishable from a hung bot. The pre-existing
 *     "still working" notice is gated at DISCORD_SOFT_TIMEOUT_MS (90s), so it
 *     never fired in a normal turn.
 *
 * The single most important property asserted here is the INVERSE of the
 * feature: a progress paint must never happen once real content exists, because
 * the paint replaces the whole message body and would wipe the user's reply.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  flushGapMs,
  shouldPaintProgress,
  progressLabel,
  type ProgressGate,
} from './discord-stream-pacing';

const STEADY = 750;
const POLL   = 100;

// Baseline gate: threshold already passed, nothing painted yet, nobody else
// owns the message. Individual tests override one field at a time so a failure
// names exactly which rule broke.
function gate(over: Partial<ProgressGate> = {}): ProgressGate {
  return {
    firstContentFlushed: false,
    deliveryBroken:      false,
    streamDone:          false,
    bufferLen:           0,
    elapsedMs:           5_000,
    lastProgressAt:      0,
    now:                 100_000,
    force:               false,
    afterMs:             1_200,
    refreshMs:           4_000,
    minGapMs:            1_500,
    ...over,
  };
}

// ── 1. flush cadence ────────────────────────────────────────────────────────

test('flushGapMs: polls tight before first content, steady after', () => {
  assert.equal(flushGapMs(false, STEADY, POLL), POLL,   'pre-first-content must use the tight poll');
  assert.equal(flushGapMs(true,  STEADY, POLL), STEADY, 'after first content must use the steady cadence');
});

test('flushGapMs: the pre-content gap is strictly smaller — this is the whole point', () => {
  // Regression sentinel. If someone collapses this back to a single fixed
  // interval, the first token goes back to waiting the full steady gap.
  assert.ok(
    flushGapMs(false, STEADY, POLL) < flushGapMs(true, STEADY, POLL),
    'first-token gap must be smaller than the steady gap',
  );
});

// ── 2. progress gating: who owns the message ────────────────────────────────

test('shouldPaintProgress: NEVER paints once content is buffered (would wipe the reply)', () => {
  // The paint is a full-content edit. Painting while tokens are pending would
  // replace real reply text with a spinner.
  assert.equal(shouldPaintProgress(gate({ bufferLen: 1 })), false);
  assert.equal(shouldPaintProgress(gate({ bufferLen: 9_999 })), false);
});

test('shouldPaintProgress: NEVER paints after first content flushed (latch holds)', () => {
  // firstContentFlushed is latched, never reset — including across message
  // splits, which reset lastFlushed to '' and would otherwise look like "no
  // content yet".
  assert.equal(shouldPaintProgress(gate({ firstContentFlushed: true })), false);
  // Still false even with an empty buffer, which is exactly the post-split state.
  assert.equal(shouldPaintProgress(gate({ firstContentFlushed: true, bufferLen: 0 })), false);
});

test('shouldPaintProgress: yields to delivery self-heal and to stream end', () => {
  assert.equal(shouldPaintProgress(gate({ deliveryBroken: true })), false);
  assert.equal(shouldPaintProgress(gate({ streamDone: true })), false);
});

// ── 3. progress gating: timing ──────────────────────────────────────────────

test('shouldPaintProgress: fast turns never flash a spinner', () => {
  assert.equal(shouldPaintProgress(gate({ elapsedMs: 0 })),     false);
  assert.equal(shouldPaintProgress(gate({ elapsedMs: 1_199 })), false, 'just under threshold');
  assert.equal(shouldPaintProgress(gate({ elapsedMs: 1_200 })), true,  'at threshold');
});

test('shouldPaintProgress: first paint is immediate once past threshold', () => {
  assert.equal(shouldPaintProgress(gate({ lastProgressAt: 0 })), true);
});

test('shouldPaintProgress: idle refresh respects refreshMs', () => {
  const now = 100_000;
  assert.equal(
    shouldPaintProgress(gate({ now, lastProgressAt: now - 3_999 })), false,
    'under refresh interval — no repaint',
  );
  assert.equal(
    shouldPaintProgress(gate({ now, lastProgressAt: now - 4_000 })), true,
    'at refresh interval — repaint so elapsed seconds advance',
  );
});

test('shouldPaintProgress: a tool event repaints sooner, but not unboundedly', () => {
  const now = 100_000;
  // Forced (real activity) uses the tighter floor so a tool change surfaces
  // promptly instead of waiting out a full refresh interval.
  assert.equal(
    shouldPaintProgress(gate({ now, lastProgressAt: now - 2_000, force: true })), true,
    'forced past minGap should paint even though refreshMs has not elapsed',
  );
  assert.equal(
    shouldPaintProgress(gate({ now, lastProgressAt: now - 2_000, force: false })), false,
    'same instant unforced must NOT paint — proves force is what changed it',
  );
  // Rate-limit protection: rapid-fire tool starts cannot spam Discord.
  assert.equal(
    shouldPaintProgress(gate({ now, lastProgressAt: now - 1_499, force: true })), false,
    'forced inside minGap must be suppressed',
  );
});

test('shouldPaintProgress: ownership beats timing (both forced and overdue)', () => {
  // A forced, long-overdue paint still loses to content existing.
  const g = gate({ force: true, elapsedMs: 60_000, lastProgressAt: 0, bufferLen: 5 });
  assert.equal(shouldPaintProgress(g), false);
});

// ── 4. label ────────────────────────────────────────────────────────────────

test('progressLabel: names the real tool when one is active', () => {
  assert.equal(progressLabel('search_memory', 3_000), '*(⏳ working — search_memory… 3s)*');
  assert.equal(progressLabel(null, 3_000),            '*(⏳ thinking… 3s)*');
});

test('progressLabel: carries elapsed seconds so a long wait visibly advances', () => {
  // A static string is what makes a slow turn read as a hung one.
  const a = progressLabel(null, 2_000);
  const b = progressLabel(null, 9_000);
  assert.notEqual(a, b, 'label must change as time passes');
  assert.match(a, /2s/);
  assert.match(b, /9s/);
});

test('progressLabel: clamps to a sane number (never negative, rounds)', () => {
  assert.match(progressLabel(null, -500), /0s/);
  assert.match(progressLabel(null, 1_500), /2s/);
  assert.match(progressLabel(null, 1_400), /1s/);
});

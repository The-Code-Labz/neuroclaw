// Pacing decisions for the Discord live-edit stream.
//
// These live in their own module (rather than as closures inside
// liveEditLoop) for one reason: they are the parts with real edge cases —
// thresholds, throttles, latches — and a closure inside a function that needs a
// live discord.js Message is not independently verifiable. Pure functions here
// mean the gating rules can be asserted exhaustively without a Discord client,
// a database, or a running agent.
//
// Everything in this file is about PERCEIVED latency: when the user sees
// something, not how fast the model is. None of it may ever influence delivery
// integrity (lastFlushed / flushFailures / deliveryBroken) — that state governs
// whether the user actually receives the reply, and is deliberately not
// represented here.

/**
 * How long the flush loop waits before its next flush attempt.
 *
 * The loop sleeps BEFORE flushing, so this gap is dead air added on top of
 * time-to-first-token: a token that arrives 1ms after a tick waits the full gap
 * before it is displayed. Polling tight until the first content commits removes
 * that, and costs nothing — the flush step early-returns without touching
 * Discord while the buffer still matches what was last sent.
 *
 * Once real content is on screen, back off to the steady cadence to stay well
 * inside Discord's per-route edit budget.
 */
export function flushGapMs(
  firstContentFlushed: boolean,
  steadyMs: number,
  firstTokenPollMs: number,
): number {
  return firstContentFlushed ? steadyMs : firstTokenPollMs;
}

export interface ProgressGate {
  /** Latched true once any real content has been written to the message. */
  firstContentFlushed: boolean;
  /** Delivery is known-broken; the chunked self-heal owns the reply now. */
  deliveryBroken: boolean;
  /** Stream finished (cleanly or by error) — the final edit owns the message. */
  streamDone: boolean;
  /** Length of the pending token buffer. */
  bufferLen: number;
  /** Elapsed since the turn began. */
  elapsedMs: number;
  /** Timestamp of the last progress paint; 0 means never painted. */
  lastProgressAt: number;
  now: number;
  /** True when driven by a real activity event (a tool starting) rather than the tick. */
  force: boolean;
  /** Don't paint anything before this — fast turns should never flash a spinner. */
  afterMs: number;
  /** Gap between idle refreshes. */
  refreshMs: number;
  /** Hard floor between paints, even when activity events arrive rapidly. */
  minGapMs: number;
}

/**
 * Whether to paint a liveness indicator right now.
 *
 * Ordering matters: the three "someone else owns the message" checks come
 * first, because painting after content exists would wipe the user's reply.
 */
export function shouldPaintProgress(g: ProgressGate): boolean {
  // Another writer owns the message content.
  if (g.firstContentFlushed || g.deliveryBroken || g.streamDone) return false;
  // Content is pending — the flush step is about to render it; don't race it.
  if (g.bufferLen > 0) return false;
  // Below the threshold: a turn that answers quickly should never show a spinner.
  if (g.elapsedMs < g.afterMs) return false;
  // Throttle. First paint is immediate; subsequent ones respect a gap. Activity
  // events use the tighter floor so a tool change surfaces promptly instead of
  // waiting out a full refresh interval.
  if (g.lastProgressAt !== 0) {
    const gap = g.force ? g.minGapMs : g.refreshMs;
    if (g.now - g.lastProgressAt < gap) return false;
  }
  return true;
}

/**
 * Indicator text. Carries elapsed seconds so a long wait visibly advances —
 * a static string is what makes a slow turn read as a hung one.
 */
export function progressLabel(tool: string | null, elapsedMs: number): string {
  const secs = Math.max(0, Math.round(elapsedMs / 1000));
  return tool
    ? `*(⏳ working — ${tool}… ${secs}s)*`
    : `*(⏳ thinking… ${secs}s)*`;
}

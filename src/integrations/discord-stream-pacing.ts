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

// ── Live activity log ────────────────────────────────────────────────────────
// A running checklist of what the agent is actually doing, mirroring the
// dashboard's live bubble (page-chat.jsx renders the same ◌/✓ pairs from the
// same tool_start/tool_done SSE events). Discord previously showed only the
// single most recent tool name and never marked anything finished, so a
// multi-tool turn read as one frozen label.
//
// Pure data + pure render, for the same reason the gates above are: these are
// the parts with real edge cases (parallel calls, repeats, unbounded turns,
// Discord's 2000-char ceiling) and they must be assertable without a Discord
// client attached.

export type ActivityKind = 'tool' | 'step';

/** One lifecycle edge, as carried from the SSE reader to the live-edit loop. */
export interface ActivityEvent {
  phase: 'start' | 'done';
  kind:  ActivityKind;
  label: string;
}

export interface ActivityEntry {
  kind:  ActivityKind;
  label: string;
  /** Outstanding invocations. 0 ⇒ finished. >1 ⇒ genuinely parallel. */
  running: number;
  /** Total invocations collapsed into this row, for the `×N` suffix. */
  total: number;
}

/** Keep the backing array bounded; a 200-tool agentic run must not grow forever. */
const ACTIVITY_MAX_ENTRIES = 40;

/**
 * Strip the `mcp__<server>__` transport prefix so the user sees `search_memory`
 * rather than `mcp__neuroclaw__search_memory`. Purely cosmetic — the raw name is
 * never used for matching decisions outside this module.
 */
export function prettyToolName(raw: string): string {
  const m = /^mcp__[^_]+(?:_[^_]+)*?__(.+)$/.exec(raw);
  const name = m ? m[1] : raw;
  return name.length > 40 ? name.slice(0, 39) + '…' : name;
}

/**
 * Record that something started.
 *
 * Collapses into the PREVIOUS row when it is the same thing — an agent looping
 * on `web_search` produces one `web_search ×4` row rather than four rows that
 * push everything else out of the visible window. Collapsing is deliberately
 * limited to the adjacent row: merging non-adjacent matches would reorder the
 * log and misrepresent what actually happened when.
 */
export function activityStart(
  log: ActivityEntry[],
  kind: ActivityKind,
  label: string,
): ActivityEntry[] {
  const last = log[log.length - 1];
  if (last && last.kind === kind && last.label === label) {
    last.running += 1;
    last.total   += 1;
    return log;
  }
  log.push({ kind, label, running: 1, total: 1 });
  // Drop from the head — the tail is what the user is shown.
  if (log.length > ACTIVITY_MAX_ENTRIES) log.splice(0, log.length - ACTIVITY_MAX_ENTRIES);
  return log;
}

/**
 * Record that something finished.
 *
 * Scans backwards for the most recent still-running row with this identity,
 * which is what makes genuinely parallel calls resolve correctly: three
 * concurrent `web_search` calls land as running=3 and each completion
 * decrements one. A `tool_done` with no matching start is ignored rather than
 * inventing a row — events can be dropped by a reconnect, and a phantom ✓ for
 * work that never started is worse than a missing one.
 */
export function activityDone(
  log: ActivityEntry[],
  kind: ActivityKind,
  label: string,
): ActivityEntry[] {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.kind === kind && e.label === label && e.running > 0) {
      e.running -= 1;
      return log;
    }
  }
  return log;
}

export interface ActivityRenderOpts {
  /** Most recent rows to show. Older rows are summarised as a count. */
  maxLines: number;
  /** Hard ceiling on the rendered block, well under Discord's 2000-char limit. */
  maxChars: number;
}

/**
 * Render the header + checklist.
 *
 * Bounded twice on purpose: by row count (readability — a wall of ✓ is noise)
 * and by characters (correctness — this is edited into a Discord message, and
 * an over-length edit is rejected outright, which would silently kill the
 * liveness indicator for the rest of the turn).
 */
export function renderActivity(
  log: ActivityEntry[],
  elapsedMs: number,
  opts: ActivityRenderOpts,
): string {
  const secs   = Math.max(0, Math.round(elapsedMs / 1000));
  const header = `*(⏳ working… ${secs}s)*`;
  if (log.length === 0) return progressLabel(null, elapsedMs);

  const shown  = log.slice(-Math.max(1, opts.maxLines));
  const hidden = log.length - shown.length;

  const lines: string[] = [header];
  if (hidden > 0) lines.push(`-# … ${hidden} earlier step${hidden === 1 ? '' : 's'}`);
  for (const e of shown) {
    const mark  = e.running > 0 ? '◌' : '✓';
    const count = e.total > 1 ? ` ×${e.total}` : '';
    lines.push(`${mark} \`${e.label}\`${count}`);
  }

  let out = lines.join('\n');
  if (out.length > opts.maxChars) {
    // Trim rows off the top rather than truncate mid-line: a half-written entry
    // reads as corruption, and the header must survive so elapsed time still ticks.
    while (lines.length > 2 && out.length > opts.maxChars) {
      lines.splice(1, 1);
      out = lines.join('\n');
    }
    if (out.length > opts.maxChars) out = header;
  }
  return out;
}

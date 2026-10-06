/**
 * log-throttle.ts — collapses identical repeated log lines into a counted summary.
 *
 * WHY THIS AND NOT JUST ROTATION: rotation caps the disk cost of a storm but
 * not its other costs. The 2026-08-28..09-01 Discord gateway incident emitted
 * 1,186,089 copies of one WARN at ~8.5/sec sustained. Each one did a synchronous
 * file append, a stdout write, an SSE broadcast to every dashboard listener, and
 * (because it is warn-level) an analytics row insert. Rotation would have
 * shredded the evidence into archives while leaving all four costs in place.
 *
 * KEYED ON LEVEL+MESSAGE, DELIBERATELY NOT ON `data`:
 *   discord-bot: shard WebSocket error {"botId":"fab3366a-…","shardId":0,…}
 * The message is identical across all 1.18M lines; only the data blob varies
 * (botId). Folding `data` into the signature would make every line unique and
 * collapse nothing — the exact storm this exists to absorb would pass straight
 * through. The cost of this choice is that a collapsed burst reports a count,
 * not the set of distinct botIds; the first BURST_LIMIT lines are always
 * emitted in full, so the distinct values are still visible in the log.
 *
 * ANALYTICS FIDELITY: a throttled line is suppressed before the analytics
 * insert, so a storm is represented by its summary lines (one per
 * FLUSH_EVERY suppressed) rather than per-occurrence. Volume is therefore
 * recorded at reduced fidelity but never at zero, and the suppressed count is
 * carried in the summary text.
 */

/**
 * How long a signature must go unseen before its burst allowance re-arms.
 *
 * MEASURED, NOT CHOSEN: this started life as a fixed 10s *window* that reset on
 * a clock tick. Replaying 60k real log lines showed that caps a signature at
 * BURST_LIMIT/window forever — 172,800 lines/day, which against the measured
 * 1,186,089-line storm is a 1.72x reduction. Effectively nothing. Every unit
 * test passed because they replay at a frozen timestamp, so the window never
 * lapsed and the re-arm was never exercised.
 *
 * A burst ends when it goes QUIET, not when a clock ticks. Measuring the gap
 * from the LAST occurrence means a continuous storm never re-arms, so it costs
 * BURST_LIMIT full lines plus one summary per FLUSH_EVERY for its whole
 * duration — ~500x instead of ~1.7x — while a periodic job (the stale-run
 * sweeper logs once per 60s) still gets through on every tick.
 */
export const QUIET_GAP_MS = 10_000;
/** Occurrences emitted in full before a burst starts being collapsed. */
export const BURST_LIMIT = 20;
/** Emit a running summary every N suppressed lines, so a long storm stays visible. */
export const FLUSH_EVERY = 500;
/** Hard cap on tracked signatures, so a high-cardinality flood cannot grow memory. */
export const MAX_SIGNATURES = 500;

export interface ThrottleVerdict {
  /** Whether the original line should be written. */
  emit: boolean;
  /** A summary line to write in addition, or null. */
  summary: string | null;
}

interface SigState {
  /**
   * Timestamp of the most recent occurrence. The re-arm decision is made from
   * THIS, not from when the burst began — see QUIET_GAP_MS.
   */
  lastSeen: number;
  /** Occurrences in the current burst (emitted + suppressed). */
  seen: number;
  /** Occurrences suppressed and not yet reported in a summary. */
  pending: number;
}

const states = new Map<string, SigState>();

const PASS: ThrottleVerdict = { emit: true, summary: null };

function signature(level: string, message: string): string {
  return `${level}\u0000${message}`;
}

function summaryLine(level: string, message: string, count: number): string {
  return `log-throttle: suppressed ${count} repeat(s) of [${level.toUpperCase()}] ${message}`;
}

/**
 * Drop tracked signatures whose window has lapsed; if still over the cap,
 * clear outright. Pending counts in evicted entries are lost — bounded by
 * FLUSH_EVERY, and preferable to unbounded growth under a cardinality attack.
 */
function enforceCap(now: number): void {
  if (states.size <= MAX_SIGNATURES) return;
  for (const [sig, st] of states) {
    if (now - st.lastSeen >= QUIET_GAP_MS && st.pending === 0) states.delete(sig);
  }
  if (states.size > MAX_SIGNATURES) states.clear();
}

/**
 * Decide whether a line should be written, and whether a summary is owed.
 *
 * `data` is intentionally not a parameter — see the module docblock.
 */
export function throttle(level: string, message: string, now = Date.now()): ThrottleVerdict {
  const sig = signature(level, message);
  const st = states.get(sig);

  if (!st) {
    states.set(sig, { lastSeen: now, seen: 1, pending: 0 });
    enforceCap(now);
    return PASS;
  }

  // Quiet for long enough == the burst is over. A storm that never pauses never
  // re-arms, which is the whole point.
  const wentQuiet = now - st.lastSeen >= QUIET_GAP_MS;
  st.lastSeen = now;

  if (wentQuiet) {
    const owed = st.pending;
    st.seen = 1;
    st.pending = 0;
    return owed > 0
      ? { emit: true, summary: summaryLine(level, message, owed) }
      : PASS;
  }

  st.seen++;
  if (st.seen <= BURST_LIMIT) return PASS;

  st.pending++;
  if (st.pending >= FLUSH_EVERY) {
    const count = st.pending;
    st.pending = 0;
    return { emit: false, summary: summaryLine(level, message, count) };
  }
  return { emit: false, summary: null };
}

/**
 * Emit summaries for every signature still holding a suppressed count, and
 * clear them. Intended for shutdown or an explicit drain; the FLUSH_EVERY cap
 * already bounds how much a running process can be holding.
 */
export function drainThrottleSummaries(): string[] {
  const out: string[] = [];
  for (const [sig, st] of states) {
    if (st.pending > 0) {
      const [level, message] = sig.split('\u0000');
      out.push(summaryLine(level, message, st.pending));
      st.pending = 0;
    }
  }
  return out;
}

/** Test seam. */
export function _resetThrottleForTests(): void { states.clear(); }
/** Diagnostics: how many signatures are currently tracked. */
export function trackedSignatureCount(): number { return states.size; }

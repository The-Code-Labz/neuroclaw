/**
 * Resolves `TurnState.currentActivity` — the label the heartbeat broadcasts and
 * Discord renders as "⏳ Working on it… [<label>]".
 *
 * WHY THIS EXISTS: turn-state.ts has exported `updateActivity()` since it was
 * written, with its own passing test and a docblock promising it is called
 * "before each LLM call / before each tool dispatch". Measured 2026-10-03: it
 * has ZERO production callers. Nothing ever moved the label off its
 * `startTurn()` default, so every heartbeat said the same word — 10,256 rows of
 * 'thinking' against 2 that ever carried a real tool name.
 *
 * That label is the ONLY progress signal on the detached path: once a turn
 * outlives the inline stream, system/discord-placeholder-monitor.ts and the
 * discord-bot's own fallback both render `e.currentActivity` on every heartbeat
 * tick. So a constant there means the longest turns — the ones that actually
 * need a progress signal — were the ones showing none.
 *
 * ── WHY A STACK AND NOT A COUNTER ──
 * Tools run in parallel on both planes. With a bare depth counter the label
 * would have to fall back to 'thinking' on the first completion, so a turn
 * running three tools would announce "thinking" the moment the fastest one
 * returned — reporting idle while two calls were still in flight. The
 * heartbeat only ticks every 10s (DASHBOARD_HEARTBEAT_INTERVAL_MS), so a wrong
 * label is not a flicker: it is the user's whole view for up to ten seconds.
 *
 * Keeping the running names means a completion reveals whatever is still
 * running underneath it, and 'thinking' is reported only when nothing is.
 */

import { prettyToolName } from '../integrations/discord-stream-pacing';

/** Label used whenever no tool is in flight. Matches startTurn()'s default. */
export const IDLE_LABEL = 'thinking';

/**
 * Hard ceiling on tracked concurrent calls. A runaway turn cannot grow this
 * unboundedly: the label only ever reflects the newest entry, so dropping the
 * oldest beyond the cap costs nothing a reader could observe.
 */
const MAX_TRACKED = 64;

/**
 * Per-turn label state. One instance per chat turn, held in the route's
 * closure alongside the sessionId it labels.
 *
 * `prettyToolName` is reused rather than re-implemented: it already strips the
 * `mcp__<server>__` prefix and caps length, and it lives in a zero-import pure
 * module so there is no layering weight in importing it. Re-deriving the same
 * formatting here is the exact duplicate-formatter bug fixed in d6bc5141.
 */
export class ActivityLabeler {
  private readonly running: string[] = [];

  /** Tools currently in flight. Test/diagnostic surface. */
  get depth(): number { return this.running.length; }

  /** Record a starting tool. @returns the label to publish. */
  start(toolName: string): string {
    const pretty = prettyToolName(toolName || '');
    if (pretty) {
      this.running.push(pretty);
      if (this.running.length > MAX_TRACKED) this.running.shift();
    }
    return this.label();
  }

  /**
   * Record a finished tool. Removes the MOST RECENT matching entry so a tool
   * the model called twice concurrently decrements once per completion rather
   * than clearing both.
   *
   * An unmatched name is ignored — it cannot be allowed to pop an unrelated
   * entry, which would make the label name a tool that had already finished.
   *
   * @returns the label to publish.
   */
  done(toolName: string): string {
    const pretty = prettyToolName(toolName || '');
    const i = this.running.lastIndexOf(pretty);
    if (i !== -1) this.running.splice(i, 1);
    return this.label();
  }

  /** Current label: the newest still-running tool, else IDLE_LABEL. */
  label(): string {
    const top = this.running[this.running.length - 1];
    return top ? `tool: ${top}` : IDLE_LABEL;
  }
}

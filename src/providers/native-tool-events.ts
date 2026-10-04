/**
 * Native-plane tool progress events — makes the Claude Agent SDK's own tool
 * calls visible on the live stream (Discord activity feed, dashboard SSE,
 * terminal websocket).
 *
 * WHY THIS EXISTS: the Discord perceived-latency feed (discord-bot.ts
 * `noteActivity` → discord-stream-pacing.ts `renderActivity`) reacts to the
 * SSE `tool_start` / `tool_done` frames that routes.ts derives from the
 * `mcp_call_start` / `mcp_call_done` MetaEvents. Measured 2026-10-03: the ONLY
 * production emitters of those events are agent/types/backend-event.ts (the
 * OpenAI/backbone plane), agent/mcp-backed-agent.ts and one `onProgress`
 * bridge in alfred.ts. The Claude plane emitted neither — so for the 69 of 82
 * agents that run on it (`anthropic` + the `kimi`/`minimax`/`claude-gateway`
 * gateway providers + `claude-interactive`), that whole feed ran correctly
 * against a permanently empty log and the user got a bare spinner.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * DEDUP: THIS RULE IS THE INVERSE OF native-trace.ts's. READ BEFORE EDITING.
 * ──────────────────────────────────────────────────────────────────────────
 * NativeSpanTracker skips `mcp__neuroclaw__*` because tools/tool-middleware.ts
 * already writes a run_steps span for them, and dual-writing is what made the
 * hive_mind copy of that data untrustworthy.
 *
 * That skip MUST NOT be reused here. The middleware writes trace rows but
 * emits NO MetaEvent — verified by grep: tool-middleware.ts only *wraps* a
 * caller-supplied `onMeta` (safeOnMeta) and never calls it with mcp_call_start
 * or mcp_call_done; neither does tools/adapters/claude-sdk.ts. So inheriting
 * the tracer's skip list would leave exactly the tools agents use MOST
 * (search_memory, write_vault_note, message_agent, run_subtask …) invisible in
 * Discord while everything else lit up — a worse bug than the one being fixed,
 * and one that would look like a correct "shared rule".
 *
 * Two writers, two different choke points, two different dedup rules. They
 * only *look* like the same rule.
 *
 * Name cosmetics are deliberately NOT done here: discord-stream-pacing.ts
 * `prettyToolName` already strips the `mcp__<server>__` prefix and caps length
 * at the consumer. Emitting the raw SDK name keeps one formatter.
 */

import type { MetaEvent } from '../agent/alfred';
import { logger } from '../utils/logger';

/**
 * `server` on these events is advisory — routes.ts, terminal-ws.ts and the
 * Discord bot all read only `.tool`. Derived rather than hardcoded so a reader
 * that ever does care can tell an in-process NeuroClaw call from a Bash call.
 */
export function eventServerFor(toolName: string): string {
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(toolName);
  return m ? m[1] : 'native';
}

/**
 * Correlates SDK tool_use → tool_result so a completion edge can name the tool
 * it completes.
 *
 * Keyed by `tool_use_id`, never a single "pending" slot: the model routinely
 * emits several tool_use blocks in one assistant message, and `tool_result`
 * carries only the id — with one slot every `done` would be attributed to
 * whichever call happened to return last, and the Discord log's running-count
 * bookkeeping (activityStart/activityDone) would drift permanently.
 *
 * Non-throwing by contract: this is driven from `trackActivity`, which runs
 * before `extractTextChunk` in the SDK message loop, so a throw out of here
 * would kill the turn's entire output stream. Liveness must never cost a turn.
 */
export class NativeToolEventTracker {
  private readonly names = new Map<string, string>();

  /** Calls awaiting a result. Test/diagnostic surface. */
  get openCount(): number { return this.names.size; }

  /**
   * Register a starting call and return the event to emit, or null when there
   * is nothing to say (no id, no name, or this id is already open — a
   * duplicate assistant block must not double-count the running tally).
   */
  open(toolUseId: string, toolName: string): MetaEvent | null {
    try {
      if (!toolUseId || !toolName) return null;
      if (this.names.has(toolUseId)) return null;
      this.names.set(toolUseId, toolName);
      return { type: 'mcp_call_start', server: eventServerFor(toolName), tool: toolName };
    } catch (err) {
      logger.warn('native-tool-events: open failed (liveness only, turn continues)', { err: String(err) });
      return null;
    }
  }

  /**
   * Resolve one returned call. Returns null for an unknown id rather than
   * guessing a name — an unmatched `done` would decrement a running count that
   * was never incremented.
   *
   * `length` is 0 because the native plane has no cheap byte count for a tool
   * result at this point and no consumer reads it: routes.ts maps
   * mcp_call_done → `{ type:'tool_done', tool }` and drops the field.
   */
  settle(toolUseId: string): MetaEvent | null {
    try {
      if (!toolUseId) return null;
      const toolName = this.names.get(toolUseId);
      if (!toolName) return null;
      this.names.delete(toolUseId);
      return { type: 'mcp_call_done', server: eventServerFor(toolName), tool: toolName, length: 0 };
    } catch (err) {
      logger.warn('native-tool-events: settle failed (liveness only, turn continues)', { err: String(err) });
      return null;
    }
  }

  /**
   * Close out every still-open call. Call from a `finally`.
   *
   * A turn can end with tools in flight on every bail path there is — give-up,
   * soft timeout, the absolute backstop, the context-overflow return, or the
   * caller simply breaking the for-await loop — and none of those deliver a
   * tool_result. Without this the Discord log keeps a row pinned at "running"
   * for a call that will never return, which is the same class of lie as the
   * phantom in-flight span fixed in 50e26500: a spinner that outlives its work.
   *
   * @returns one done event per abandoned call, oldest first (Map preserves
   *          insertion order), so the consumer's tally lands back at zero.
   */
  settleAll(): MetaEvent[] {
    const out: MetaEvent[] = [];
    for (const [, toolName] of this.names) {
      out.push({ type: 'mcp_call_done', server: eventServerFor(toolName), tool: toolName, length: 0 });
    }
    this.names.clear();
    return out;
  }
}

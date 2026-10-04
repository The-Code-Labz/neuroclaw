/**
 * Native-plane tracing — wires the Claude Agent SDK's own tool calls into the
 * run_steps tracer.
 *
 * WHY THIS EXISTS: system/run-steps.ts is written exclusively by
 * tools/tool-middleware.ts, which only sees tools dispatched through
 * NeuroClaw's own registry. Tools the SDK executes itself — Bash / Read /
 * Write / Edit / Grep / Glob / Task, plus any EXTERNAL MCP server mounted into
 * the turn — bypass that choke point entirely and had never produced a single
 * span. Measured 2026-10-03: 0 rows for every native tool name, which is why an
 * agent running on this plane shows an empty activity lane while visibly
 * working.
 *
 * The observer already existed. `trackActivity` in claude-cli.ts parses
 * tool_use (name, args, id) and tool_result (id, is_error, body) for the stall
 * watchdog and the give-up heuristics. This module consumes that same
 * already-correlated stream; it adds no new SDK parsing.
 *
 * ORDERING PREMISE (verified, not assumed): the SDK emits the assistant message
 * carrying `tool_use` BEFORE it runs the tool, then goes quiet until the
 * `tool_result`. Production evidence: 378 stall-watchdog log lines with a
 * non-null `pendingTool` — a tool_use seen with no result for 120s+ — including
 * bare `Bash`. So the gap between open() and settle() is the call's real
 * execution window, which is what makes an in-flight span meaningful here.
 *
 * Lives in its own file so the correlation, dedup and settle-on-abort rules are
 * unit-testable; the closure inside claude-cli.ts's runQuery is not reachable
 * from a test.
 */

import { startRunStep, finishRunStep } from '../system/run-steps';
import { redactTracePreview } from '../system/hive-mind';
import { scrubOutput } from '../broker/scrubber';
import { logger } from '../utils/logger';

/**
 * DEDUP — the one rule that matters.
 *
 * The in-process NeuroClaw MCP server is mounted under the name `neuroclaw`, so
 * its tools arrive from the SDK as `mcp__neuroclaw__<tool>` — and every one of
 * them routes through `invokeTool` (tools/adapters/claude-sdk.ts), which
 * already opens a span. Tracing those here too would dual-write one logical
 * call: the exact failure mode that makes the hive_mind copy of this data
 * untrustworthy. So they are skipped.
 *
 * Known, accepted gap: `search_tools` / `get_tool_schema` are the only two
 * `mcp__neuroclaw__*` tools that do NOT go through `invokeTool`, so they stay
 * untraced. Deliberate — an exact-name exception list here would silently start
 * dual-writing the moment someone wires invokeTool into them. A small gap on
 * two discovery lookups beats a duplicate of unknown size.
 */
export const TRACED_PLANE_SKIP_PREFIX = 'mcp__neuroclaw__';

/** True when this plane, not the registry, is the tool's only tracer. */
export function shouldTraceNativeTool(toolName: string): boolean {
  return !!toolName && !toolName.startsWith(TRACED_PLANE_SKIP_PREFIX);
}

/**
 * Categorise a span by which plane actually executed it. Purely descriptive —
 * the only behavioural reader of `category` is the middleware's `retrieval`
 * output-compression exemption, which never sees these rows.
 */
export function nativeSpanCategory(toolName: string): string {
  return toolName.startsWith('mcp__') ? 'external-mcp' : 'native';
}

/** Cap for text written to run_steps.error_text. */
const ERROR_TEXT_CAP = 600;

/**
 * Cap + scrub text destined for `run_steps.error_text`.
 *
 * A native tool_result body is raw subprocess output — a materially higher
 * secret-exposure risk than the registry path's authored `Error.message`. And
 * this plane has something the registry choke point explicitly does NOT (see
 * the §4.2 spec-gap note in run-steps.ts): the per-call map of literal resolved
 * secret values for this exact turn. So scrub with that first — the control the
 * spec actually asks for — then run the pattern redactor as defence in depth.
 */
export function traceErrorText(raw: string, secrets: Record<string, string>): string {
  const literal = scrubOutput(raw.slice(-ERROR_TEXT_CAP), secrets).scrubbed;
  return redactTracePreview(literal).slice(0, ERROR_TEXT_CAP);
}

/** Settle text for a span whose turn ended before the tool came back. */
export const TURN_ENDED_TEXT = 'turn ended before the tool returned (aborted, timed out, or gave up)';

interface OpenSpan { stepId: string; toolName: string }

export interface OpenSpanInput {
  toolUseId: string;
  toolName:  string;
  agentId:   string | null | undefined;
  runId:     string | null | undefined;
  /** Scrubbed, truncated preview of the call's args. */
  argsPreview: string;
}

/**
 * Tracks one turn's in-flight native tool calls.
 *
 * Keyed by `tool_use_id`, never a single "pending" slot: the model routinely
 * emits SEVERAL tool_use blocks in one assistant message, and with a single
 * slot every duration would be attributed to whichever call happened to return
 * last. Entries are deleted on settle, so the map only ever holds genuinely
 * in-flight calls and cannot grow with turn length.
 *
 * Every method is non-throwing by contract. `trackActivity` runs before
 * `extractTextChunk` in the SDK message loop, so a throw out of here would kill
 * the turn's entire output stream — tracing must never cost a turn.
 */
export class NativeSpanTracker {
  private readonly spans = new Map<string, OpenSpan>();

  /** Number of calls currently in flight. Test/diagnostic surface. */
  get openCount(): number { return this.spans.size; }

  /**
   * Open a span for a tool this plane is about to execute. No-ops when the tool
   * is traced elsewhere, when there is no agent to attribute it to (the
   * activity reader filters `agent_id IS NOT NULL`, so such a row would be
   * invisible write cost), or when this id is already open.
   */
  open(input: OpenSpanInput): void {
    try {
      if (!input.toolUseId || !input.agentId) return;
      if (!shouldTraceNativeTool(input.toolName)) return;
      if (this.spans.has(input.toolUseId)) return;
      const stepId = startRunStep({
        runId:    input.runId ?? null,
        agentId:  input.agentId,
        toolName: input.toolName,
        category: nativeSpanCategory(input.toolName),
        args:     input.argsPreview,
      });
      if (stepId) this.spans.set(input.toolUseId, { stepId, toolName: input.toolName });
    } catch (err) {
      logger.warn('native-trace: span open failed (tracing only, turn continues)', { err: String(err) });
    }
  }

  /**
   * Settle the span for one returned tool call.
   *
   * `output` is deliberately never passed to finishRunStep: buildOutputPreview
   * in run-steps.ts currently fails CLOSED and would stamp its ~100-char
   * "withheld" placeholder into every row. Omitting it leaves output_preview
   * NULL, which is exactly what the activity reader already expects.
   *
   * @returns true when a span was found and settled.
   */
  settle(toolUseId: string, isError: boolean, body: string, secrets: Record<string, string>): boolean {
    try {
      if (!toolUseId) return false;
      const span = this.spans.get(toolUseId);
      if (!span) return false;
      this.spans.delete(toolUseId);
      finishRunStep(span.stepId, {
        toolName:          span.toolName,
        status:            isError ? 'error' : 'success',
        attempts:          1,
        retriedInternally: false,
        error: isError
          ? (body ? traceErrorText(body, secrets) : 'tool reported an error with no body')
          : null,
      });
      return true;
    } catch (err) {
      logger.warn('native-trace: span settle failed (tracing only, turn continues)', { err: String(err) });
      return false;
    }
  }

  /**
   * Close every still-open span. Call from a `finally`.
   *
   * A turn can end with tools in flight on every bail path there is — give-up
   * (failures/repeat), soft-timeout, hard timeout, the context-overflow return,
   * or the caller simply `break`ing the for-await loop — and each aborts without
   * the SDK ever delivering a tool_result. Left alone those rows stay
   * status='running' until a sweeper collects them, which is precisely the
   * phantom-in-flight bug fixed in 50e26500. Closing them here keeps that the
   * rare genuine-crash case it is meant to be rather than routine.
   *
   * @returns how many spans were settled.
   */
  settleAll(reason = TURN_ENDED_TEXT): number {
    let n = 0;
    for (const [, span] of this.spans) {
      try {
        finishRunStep(span.stepId, {
          toolName:          span.toolName,
          status:            'error',
          attempts:          1,
          retriedInternally: false,
          error:             reason,
        });
        n++;
      } catch { /* tracing must never mask the real outcome of the turn */ }
    }
    this.spans.clear();
    return n;
  }
}

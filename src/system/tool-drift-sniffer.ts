/**
 * Tool-call drift detection — last-resort sniffer for silent local-model failure.
 *
 * THE FAILURE MODE
 * ----------------
 * A model that should emit a structured tool call instead writes tool-call-SHAPED
 * TEXT into the plain `content` field. The HTTP response is 200, `tool_calls` is
 * empty or absent, and nothing anywhere errors. The harness sees "the model chose
 * to reply in prose" and returns that prose to the user as if it were an answer.
 *
 * It is invisible by construction. That is what makes it dangerous — a loud 500
 * is retryable, this ships broken work and nobody notices.
 *
 * Known triggers:
 *   - too many tool schemas in one request (attention spread past the model's
 *     reliable ceiling) — the reason the tool-retrieval layer exists
 *   - reasoning-parser interaction: a call emitted INSIDE a <think> block never
 *     reaches the tool parser, which only reads `content`
 *   - a GGUF whose chat template has no tool support (then it can ONLY drift)
 *
 * llama.cpp with --jinja grammar-constrains the sampler and should make this
 * mechanically impossible. This exists because "should" is not "does", and the
 * cost of being wrong is silent corruption. Keep it on even when confident.
 *
 * KNOWN RESIDUAL FALSE POSITIVES
 * ------------------------------
 * Until 2026-09-24 this module had ZERO call sites, so its false positives were
 * free. Wiring it into finalizeBackboneTurn makes them real, so they are stated
 * rather than discovered later:
 *
 * An assistant reply that quotes genuinely call-shaped JSON while making no call
 * still flags — e.g. an MCP server config block (`"name": "blender"` alongside
 * `"parameters": {...}`), or a tool-RESULT summarised back to the user. These
 * are structurally indistinguishable from a real call without knowing the live
 * tool names, which this module deliberately does not depend on.
 *
 * Impact is bounded: it is a WARN + one hive row, escalation is opt-in, and the
 * check only runs when toolCallCount === 0. If these become noisy, the right fix
 * is to pass the request's tool names in via DriftContext and require the `name`
 * value to be one of them — NOT to loosen the patterns, which is how the
 * falcon-h1-3b reversed-key miss survived undetected in the first place.
 */

import { logger } from '../utils/logger';
import { logHive } from './hive-mind';

/** Patterns that indicate the model TRIED to call a tool but wrote text instead. */
const DRIFT_PATTERNS: Array<{ id: string; re: RegExp }> = [
  // Qwen / Hermes style
  { id: 'xml_tool_call',   re: /<tool_call>[\s\S]*?<\/tool_call>/i },
  { id: 'xml_tool_open',   re: /<tool_call\b/i },
  // Qwen3-Coder XML function style
  { id: 'xml_function',    re: /<function\s*=\s*["']?[\w.-]+/i },
  { id: 'xml_invoke',      re: /<invoke\b[^>]*name\s*=/i },
  // Llama 3.x
  { id: 'python_tag',      re: /<\|python_tag\|>/i },
  // Fenced JSON that is really a call.
  //
  // KEY ORDER IS NOT GUARANTEED. The original patterns required `name` BEFORE
  // `arguments`; falcon-h1-3b emits `arguments` first and slipped through
  // undetected (measured 2026-09-24). A model that inverts the keys is drifting
  // exactly as hard as one that does not, so both orders are matched. Distances
  // are bounded to keep the scan linear and stop two unrelated JSON blobs far
  // apart in one reply from being stitched into a false positive.
  //
  // VALUE SHAPES ARE CHECKED, not just key presence. Widening the key distance
  // (above) also widened what counts as a match, and an audit caught a real
  // regression: the plain data dict `{"id":7,"name":"alice","parameters":null}`
  // started flagging. A genuine call ALWAYS has a quoted tool-name value and an
  // arguments value that opens an object or a JSON string — so both are now
  // required. That kills the regression without losing any real drift shape.
  { id: 'fenced_json_call',     re: /```(?:json|tool_call)?\s*\{[\s\S]{0,400}?["'](?:name|function)["']\s*:\s*["'][\w.-]+["'][\s\S]{0,400}?["'](?:arguments|parameters)["']\s*:\s*[{"]/i },
  { id: 'fenced_json_call_rev', re: /```(?:json|tool_call)?\s*\{[\s\S]{0,400}?["'](?:arguments|parameters)["']\s*:\s*[{"][\s\S]{0,400}?["'](?:name|function)["']\s*:\s*["'][\w.-]+["']/i },
  // Bare JSON object with the call shape, either key order.
  { id: 'bare_json_call',       re: /\{[\s\S]{0,400}?["'](?:name|function)["']\s*:\s*["'][\w.-]+["'][\s\S]{0,400}?["'](?:arguments|parameters)["']\s*:\s*[{"]/i },
  { id: 'bare_json_call_rev',   re: /\{[\s\S]{0,400}?["'](?:arguments|parameters)["']\s*:\s*[{"][\s\S]{0,400}?["'](?:name|function)["']\s*:\s*["'][\w.-]+["']/i },
];

export interface DriftReport {
  drifted:  boolean;
  pattern?: string;
  excerpt?: string;
}

/**
 * Inspect an assistant turn for drift.
 *
 * Only flags when `toolCallCount === 0` — a model that emitted a real tool call
 * AND mentioned `<tool_call>` in prose (e.g. an agent explaining this very bug)
 * is not drifting, and flagging it would train everyone to ignore the alarm.
 */
export function detectToolCallDrift(content: string | null | undefined, toolCallCount: number): DriftReport {
  if (toolCallCount > 0) return { drifted: false };
  const text = (content ?? '').trim();
  if (!text) return { drifted: false };

  for (const p of DRIFT_PATTERNS) {
    const m = p.re.exec(text);
    if (m) {
      return {
        drifted: true,
        pattern: p.id,
        excerpt: text.slice(Math.max(0, m.index - 40), m.index + 240),
      };
    }
  }
  return { drifted: false };
}

export interface DriftContext {
  agentId?:   string | null;
  sessionId?: string | null;
  runId?:     string | null;
  provider?:  string;
  model?:     string;
  toolCount?: number;
}

/**
 * Detect + record. Returns true if the caller should treat this turn as FAILED
 * and escalate to a cloud model rather than returning the content to the user.
 *
 * Escalation is opt-in (TOOL_DRIFT_ESCALATE, default on) but logging is
 * unconditional — even with escalation off we want the incident recorded, since
 * the whole point is that these are otherwise invisible.
 */
export function checkToolCallDrift(
  content: string | null | undefined,
  toolCallCount: number,
  ctx: DriftContext,
): boolean {
  const report = detectToolCallDrift(content, toolCallCount);
  if (!report.drifted) return false;

  logger.warn('tool-drift: model emitted tool-call-shaped TEXT instead of a structured call', {
    pattern:   report.pattern,
    provider:  ctx.provider,
    model:     ctx.model,
    agentId:   ctx.agentId,
    toolCount: ctx.toolCount,
    excerpt:   report.excerpt,
  });

  try {
    logHive(
      'llm_error',
      `tool-call drift (${report.pattern}) on ${ctx.provider ?? '?'}/${ctx.model ?? '?'}`,
      ctx.agentId ?? undefined,
      {
        kind: 'tool_call_drift',
        pattern: report.pattern,
        provider: ctx.provider,
        model: ctx.model,
        toolCount: ctx.toolCount,
        excerpt: report.excerpt,
      },
      ctx.runId ?? undefined,
      ctx.sessionId ?? undefined,
    );
  } catch { /* logging must never break the turn */ }

  return process.env.TOOL_DRIFT_ESCALATE !== 'false';
}

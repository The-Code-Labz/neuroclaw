/**
 * token-guard.ts — Unified token estimation and budget enforcement
 *
 * Centralises all pre-call token logic that was previously copy-pasted into
 * each provider function in alfred.ts.  Every LLM call site should call
 * `enforceTokenBudget` before dispatching to the provider, and
 * `logTokenBudgetHeader` to emit a structured INFO log line.
 *
 * Environment variables
 * ─────────────────────
 * MAX_INPUT_TOKENS            — global hard ceiling (default 300 000)
 * TOKEN_TRUNCATE_STRATEGY     — 'throw' | 'truncate_oldest' | 'truncate_tools'
 *                               (default 'truncate_oldest')
 * AGENT_TOKEN_BUDGET_<NAME>   — per-agent override, e.g.
 *                               AGENT_TOKEN_BUDGET_ORACLE=200000
 */

import { logger } from './logger';

// ─── Estimation ──────────────────────────────────────────────────────────────

/**
 * Rough token estimate: ~4 chars per token (no external dep).
 * Identical to the function already in src/system/langfuse.ts so both can
 * coexist without diverging.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Serialized char cost of a message's `content` — what the provider actually
 * bills, including Anthropic `tool_use`/`tool_result` blocks and OpenAI
 * `tool_calls` that the compactor's text renderers deliberately skip.
 *
 * Reported separately from the rendered text (see HistoryTurn.chars) so token
 * accounting can be honest without pouring raw tool JSON into a summarizer
 * prompt. Measured before this existed: a tool_result turn carrying 4 000
 * chars of command output rendered as `text: ''` and was therefore counted as
 * ZERO tokens by the compactor — a tool-heavy session could sit far above the
 * compaction trigger while the compactor believed it was nearly empty.
 */
export function contentCharCost(content: unknown): number {
  return toText(content).length;
}

/** Stringify any value to a token-countable string. */
function toText(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  return JSON.stringify(content);
}

export interface MessageTokenBreakdown {
  histTokens:   number;
  toolTokens:   number;
  systemTokens: number;
  totalEst:     number;
}

/**
 * Estimate tokens for an entire message history plus optional tool schemas.
 * Handles string content, content arrays (vision / tool_calls), and raw
 * objects (Anthropic-style tool_use / tool_result blocks).
 */
export function estimateMessagesTokens(
  messages: Array<{ role?: string; content: unknown }>,
  tools?: unknown[],
  systemPrompt?: string,
): MessageTokenBreakdown {
  let histTokens   = 0;
  let systemTokens = 0;

  for (const m of messages) {
    const text = toText(m.content);
    const est  = estimateTokens(text);
    if (m.role === 'system') {
      systemTokens += est;
    } else {
      histTokens += est;
    }
  }

  // Explicit system prompt (e.g. Anthropic `system` param) counted separately
  if (systemPrompt) {
    systemTokens += estimateTokens(systemPrompt);
  }

  const toolTokens = tools && tools.length > 0
    ? Math.round(JSON.stringify(tools).length / 4)
    : 0;

  return {
    histTokens,
    toolTokens,
    systemTokens,
    totalEst: histTokens + toolTokens + systemTokens,
  };
}

// ─── Budget resolution ───────────────────────────────────────────────────────

const DEFAULT_BUDGET = 300_000;

/**
 * Resolve the token budget for an agent.
 * Resolution order:
 *   1. AGENT_TOKEN_BUDGET_<NAME_UPPERCASE>  (per-agent env var)
 *   2. MAX_INPUT_TOKENS                     (global env var)
 *   3. DEFAULT_BUDGET (300 000)
 */
export function getAgentTokenBudget(agentId?: string, agentName?: string): number {
  if (agentName) {
    const key = `AGENT_TOKEN_BUDGET_${agentName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
    const v = process.env[key];
    if (v) {
      const n = parseInt(v, 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  const global = process.env.MAX_INPUT_TOKENS;
  if (global) {
    const n = parseInt(global, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_BUDGET;
}

// ─── Logging ─────────────────────────────────────────────────────────────────

/**
 * Emit a structured INFO log line before every LLM call.
 * Format (structured JSON via logger):
 *   [TOKEN BUDGET] agent=<name> provider=<p> model=<m>
 *                  est=<n>/<budget> (<pct>%) hist=<msgs> tools=<n>
 */
export function logTokenBudgetHeader(
  provider:   string,
  agentId:    string | undefined,
  agentName:  string | undefined,
  totalEst:   number,
  budget:     number,
  model:      string,
  historyLen: number,
  toolCount:  number,
): void {
  const pct = budget > 0 ? Math.round((totalEst / budget) * 100) : 0;
  const label = agentName ?? agentId ?? 'unknown';
  logger.info(
    `[TOKEN BUDGET] agent=${label} provider=${provider} model=${model} est=${totalEst}/${budget} (${pct}%) hist=${historyLen} tools=${toolCount}`,
    {
      event:      'token_budget',
      agent:      label,
      agentId,
      provider,
      model,
      estimated:  totalEst,
      budget,
      pct,
      historyLen,
      toolCount,
    },
  );
}

// ─── Byte-budget capping (history boundary) ──────────────────────────────────

/*
 * WHY A SEPARATE BYTE CAP, AND WHY IT RUNS ON EVERY TURN
 * ──────────────────────────────────────────────────────
 * `getOrCreate*History()` restored session history from the DB with no LIMIT,
 * so a long-lived session rebuilt its ENTIRE transcript into the prompt after
 * every process restart. Two distinct pathologies were measured in the live
 * corpus, and they need two different remedies:
 *
 *   1. One oversized message. A Discord text attachment is inlined verbatim
 *      into the message body and then persisted, so it rides along in every
 *      later prompt. Worst live case: a single 819,546-char message that was
 *      75% of its whole session, sitting at rank 2 from the newest.
 *      → Remedy: truncate that message's text IN PLACE (pass 1).
 *
 *   2. Many normal messages. One live session holds 535 messages totalling
 *      1.38 MB with no oversized message at all — a per-message cap changes
 *      literally nothing for it.
 *      → Remedy: drop oldest (pass 2).
 *
 * Measured: a per-message cap ALONE still left 20 of 23 over-budget sessions
 * over budget. Both passes are load-bearing; neither is sufficient.
 *
 * ORDERING IS THE FIX, NOT AN IMPLEMENTATION DETAIL.
 * Pass 1 runs before any tail protection. The pre-existing `truncateOldest`
 * protected the last 2 messages BY COUNT, so the 819k message at rank 2 was
 * protected whole and the budget could never be met — a count-based tail rule
 * cannot bound a byte-based problem. Truncating in place first means an
 * oversized message is clipped even when it sits inside the protected tail.
 *
 * WHY PASS 1 ONLY TOUCHES STRING CONTENT.
 * Array content carries Anthropic `tool_use`/`tool_result` blocks keyed by id.
 * Rewriting a block's text risks desyncing those ids, and the API rejects the
 * turn with "tool_use ids must have corresponding tool_result blocks". String
 * content cannot carry that structure, so clipping it is pair-safe by
 * construction. DB-restored content is always a string.
 */

/** Default ceiling on a whole history, in characters (~4 chars/token). */
const DEFAULT_MAX_HISTORY_CHARS = 480_000;  // ~120k tokens

/** Default ceiling on any SINGLE message, in characters. */
const DEFAULT_MAX_MESSAGE_CHARS = 60_000;   // ~15k tokens

function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function envFloat(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = parseFloat(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/*
 * ONE BUDGET, TWO TIERS — AND WHY THE ORDERING IS COMPUTED, NOT CONFIGURED
 * ────────────────────────────────────────────────────────────────────────
 * Two independent mechanisms bound conversation history, and until now they
 * shared no number:
 *
 *   tier 1  maybeCompactHistory()  — summarizes the cold range via an LLM.
 *                                    Lossy but MEANING-PRESERVING.
 *   tier 2  capHistoryByBytes()    — clips and drops. Cheap, and AMNESIC.
 *
 * Tier 1 must fire first; tier 2 is the backstop for what tier 1 cannot fix
 * (a single oversized message, a summarizer outage, a tail that alone exceeds
 * budget). That ordering INVERTED in production and nobody noticed for days:
 *
 *   cap trigger   480 000 chars            = 120k tokens (chars/4)
 *   compact trigger  cw × 0.70 = 700k tokens for a 1M-window model
 *                                          → 5.8× ABOVE the cap
 *
 * capHistoryByBytes runs inside getOrCreate*History(), and every compaction
 * call site reads that accessor on the line immediately before compacting —
 * so the array handed to the compactor is ALREADY capped. Not a race: the
 * compactor's input was structurally incapable of reaching its own trigger.
 * Measured: last compaction 2026-10-28 08:11, first cap event 10:47, then
 * zero compactions in four days while the cap fired 21 times in three.
 *
 * The user-visible result is the reason this matters. Live cap log, one
 * session: 683 478 → 477 248 chars, dropped=153 — then dropped=1 again at
 * 10:50, and again at 11:09. A treadmill: pinned at the ceiling, shedding the
 * oldest message every turn, with no summary of what fell off. That is what
 * "the agent forgets things and repeats itself" actually looks like.
 *
 * So the trigger is now DERIVED from the cap rather than configured beside it.
 * TRIGGER_FRACTION is clamped below 1, which makes `trigger < cap` an
 * invariant of the arithmetic — no combination of env vars can re-invert it.
 * A comment saying "keep these in order" would not have survived; this does.
 */

/** Share of a model's context window that conversation history may occupy. */
const DEFAULT_HISTORY_WINDOW_SHARE = 0.35;

/**
 * Fraction of the history budget at which compaction fires. Hard-clamped
 * below 1 — see the ordering invariant above.
 */
const DEFAULT_COMPACTION_TRIGGER_FRACTION = 0.70;

/** Never squeeze history below this, however small the model's window. */
const MIN_HISTORY_CHARS = 40_000;

/**
 * Characters of conversation history permitted for a model with `contextWindow`
 * tokens. This is the TIER-2 ceiling — the hard backstop.
 *
 * Why a share rather than the whole window: the window also has to hold the
 * system prompt, tool schemas (measured at 232 KB before the MCP gate landed)
 * and the model's own response. And `estimateTokens` is chars/4, which
 * undercounts structured content roughly 2×, so a 0.35 share of estimated
 * tokens lands nearer 70% of the window in reality.
 *
 * Why it is also capped by MAX_HISTORY_CHARS: the share alone would hand a
 * 1M-window model 1.4M chars of history, which is far more than any useful
 * conversation and re-billed in full every turn (history is concatenated after
 * the cached stable tier, so it gets no cache discount).
 */
export function historyBudgetChars(contextWindow?: number): number {
  const ceiling = envInt('MAX_HISTORY_CHARS', DEFAULT_MAX_HISTORY_CHARS);
  if (!contextWindow || contextWindow <= 0) return ceiling;
  const share = envFloat('HISTORY_WINDOW_SHARE', DEFAULT_HISTORY_WINDOW_SHARE);
  const fromWindow = Math.floor(contextWindow * share * 4);
  return Math.max(MIN_HISTORY_CHARS, Math.min(ceiling, fromWindow));
}

/**
 * Estimated-token count at which compaction should fire for this model.
 * Always strictly below `historyBudgetChars(cw) / 4`, so tier 1 gets a chance
 * before tier 2 starts deleting.
 */
export function compactionTriggerTokens(contextWindow?: number): number {
  const raw = envFloat('COMPACTION_TRIGGER_FRACTION', DEFAULT_COMPACTION_TRIGGER_FRACTION);
  // Clamp is the invariant, not a courtesy: 0.95 leaves the cap strictly above
  // the trigger even if someone sets the env var to 5.
  const frac = Math.min(0.95, Math.max(0.1, raw));
  return Math.max(1, Math.floor((historyBudgetChars(contextWindow) / 4) * frac));
}

export interface CapHistoryResult {
  dropped:      number;
  clipped:      number;
  charsBefore:  number;
  charsAfter:   number;
}

/**
 * Does this message carry a tool RESULT (i.e. it is the second half of a
 * tool-call pair)? Dropping its partner while keeping it orphans the result
 * and the provider rejects the turn. Covers both wire formats:
 *   - OpenAI:    { role: 'tool', ... }
 *   - Anthropic: { role: 'user', content: [{ type: 'tool_result', ... }] }
 */
function carriesToolResult(m: { role?: string; content?: unknown }): boolean {
  if (m.role === 'tool') return true;
  if (!Array.isArray(m.content)) return false;
  return m.content.some(
    (b) => typeof b === 'object' && b !== null && (b as { type?: string }).type === 'tool_result',
  );
}

/**
 * Bound a history IN PLACE by byte weight. Mutating the caller's array is
 * deliberate: the history maps hand out the same array reference every turn,
 * so clipping in place makes the reduction persist instead of being re-paid
 * on each turn.
 *
 * Always keeps the newest message, and keeps index 0 when it is the system
 * message (it holds the persona/stable prefix — dropping it would change the
 * agent's identity rather than merely shortening its memory).
 */
export function capHistoryByBytes<T extends { role?: string; content?: unknown }>(
  history: T[],
  opts: { maxTotalChars?: number; maxMessageChars?: number; label?: string } = {},
): CapHistoryResult {
  const maxTotal = opts.maxTotalChars
    ?? envInt('MAX_HISTORY_CHARS', DEFAULT_MAX_HISTORY_CHARS);
  const maxMsg = opts.maxMessageChars
    ?? envInt('MAX_MESSAGE_CHARS', DEFAULT_MAX_MESSAGE_CHARS);

  const cost = (m: { content?: unknown }) => toText(m.content).length;
  const charsBefore = history.reduce((n, m) => n + cost(m), 0);
  let clipped = 0;

  // ── Pass 1: clip oversized STRING content in place (pair-safe) ────────────
  const notice = (elided: number, orig: number) =>
    `\n\n[... ${elided} chars elided by history cap `
    + `(message was ${orig} chars; re-send the file if it is needed again) ...]\n\n`;

  for (const m of history) {
    if (typeof m.content !== 'string' || m.content.length <= maxMsg) continue;
    const original = m.content.length;

    // The elision notice is part of the result, so it has to be charged against
    // maxMsg BEFORE the slices are sized. The first version of this sized
    // head+tail to maxMsg and then appended the notice on top, which landed the
    // result at maxMsg + notice.length — i.e. still over the limit. Because this
    // cap runs on every turn, that message was re-clipped forever: a fixed point
    // at 60111 chars against a 60000 cap, re-chewing the same string and
    // emitting a spurious [HISTORY CAP] warning every single turn. Measured in
    // production as clipped=1 with charsBefore === charsAfter, which made the
    // metric lie — "we clipped something new" was indistinguishable from "we
    // re-clipped the thing we already clipped."
    //
    // Size the notice from `original` rather than the true elided count: elided
    // is always < original, so it can never have more digits, making this an
    // upper bound on the notice length. That guarantees the result is <= maxMsg
    // on the first pass, so the length check above skips it from then on.
    const reserve = notice(original, original).length;
    const keep = Math.max(0, maxMsg - reserve);
    // Keep the head (the actual request usually leads) and the tail (a closing
    // ask often trails), elide the bulk in the middle.
    const headLen = Math.floor(keep * 0.7);
    const tailLen = keep - headLen;
    m.content = (
      m.content.slice(0, headLen)
      + notice(original - keep, original)
      + m.content.slice(original - tailLen)
    ) as T['content'];
    clipped++;
  }

  // ── Pass 2: drop oldest until under the total budget ──────────────────────
  const hasSystem = history[0]?.role === 'system';
  const firstDroppable = hasSystem ? 1 : 0;
  const systemCost = hasSystem ? cost(history[0]!) : 0;

  let dropped = 0;
  const total = () => history.reduce((n, m) => n + cost(m), 0);

  if (total() > maxTotal) {
    // Walk backward from the newest, keeping as much tail as fits. The system
    // message is mandatory, so its cost is charged up front.
    let kept = systemCost;
    let cutBefore = history.length; // exclusive index of oldest kept message
    for (let i = history.length - 1; i >= firstDroppable; i--) {
      const c = cost(history[i]!);
      // Always keep the newest message even if it alone exceeds the budget —
      // a turn with no current message is useless, and pass 1 already bounded
      // any string content it carries.
      if (kept + c > maxTotal && i < history.length - 1) break;
      kept += c;
      cutBefore = i;
    }

    // Don't orphan a tool_result whose matching tool_use was just dropped.
    while (cutBefore < history.length - 1 && carriesToolResult(history[cutBefore]!)) {
      cutBefore++;
    }

    if (cutBefore > firstDroppable) {
      dropped = cutBefore - firstDroppable;
      history.splice(firstDroppable, dropped);
    }
  }

  const charsAfter = total();
  if (clipped > 0 || dropped > 0) {
    logger.warn(
      `[HISTORY CAP] bounded history${opts.label ? ` for ${opts.label}` : ''}: `
      + `${charsBefore} → ${charsAfter} chars (clipped=${clipped} dropped=${dropped})`,
      {
        event: 'history_capped',
        label: opts.label,
        charsBefore, charsAfter, clipped, dropped,
        maxTotal, maxMsg,
        remaining: history.length,
      },
    );
  }

  return { dropped, clipped, charsBefore, charsAfter };
}

// ─── Truncation strategies ───────────────────────────────────────────────────

export type TruncateStrategy = 'throw' | 'truncate_oldest' | 'truncate_tools';

/**
 * Drop oldest non-system messages until the total estimated token count
 * falls below budget, always preserving:
 *   - message[0] if it is the system message
 *   - the 2 most recent turns (so the agent never loses its last exchange)
 *
 * Returns the (possibly shortened) history and whether truncation occurred.
 */
function truncateOldest(
  messages: Array<{ role?: string; content: unknown }>,
  tools:     unknown[],
  systemPrompt: string | undefined,
  budget:    number,
): { history: Array<{ role?: string; content: unknown }>; truncated: boolean } {
  let working = [...messages];
  let truncated = false;

  // A count-based tail rule cannot bound a byte-based problem: the protected
  // last-2 window held an 819,546-char message in the live corpus, so the
  // drop loop below would exhaust every droppable message and still be over
  // budget. Clip oversized STRING content first so the protected tail is
  // bounded by size as well as count. Clones rather than mutating, because
  // `working` is only a shallow copy of the caller's array and this function
  // is contractually side-effect-free on the caller's message objects.
  const maxMsg = envInt('MAX_MESSAGE_CHARS', DEFAULT_MAX_MESSAGE_CHARS);
  working = working.map((m) => {
    if (typeof m.content !== 'string' || m.content.length <= maxMsg) return m;
    const clipped = { ...m };
    capHistoryByBytes([clipped], { maxTotalChars: Number.MAX_SAFE_INTEGER, maxMessageChars: maxMsg });
    truncated = true;
    return clipped;
  });

  // Identify the floor index: never drop below 3 messages total
  //   index 0  → system message (if present)
  //   index -2 → second-to-last message (preserve last 2 turns)
  const minLen = Math.min(3, working.length);

  while (working.length > minLen) {
    const { totalEst } = estimateMessagesTokens(working, tools, systemPrompt);
    if (totalEst <= budget) break;

    // Find the oldest droppable message: skip role=system at index 0
    const dropIdx = working[0]?.role === 'system' ? 1 : 0;
    if (dropIdx >= working.length - 2) break; // protect last 2

    working.splice(dropIdx, 1);
    truncated = true;
  }

  return { history: working, truncated };
}

/**
 * Drop tool schema objects from the tools array one-by-one (cheapest first
 * by JSON size) until under budget, then fall back to truncate_oldest if
 * still over.
 */
function truncateTools(
  messages: Array<{ role?: string; content: unknown }>,
  tools:     unknown[],
  systemPrompt: string | undefined,
  budget:    number,
): { history: Array<{ role?: string; content: unknown }>; tools: unknown[]; truncated: boolean } {
  let workingTools = [...tools];
  let truncated = false;

  // Sort tools by schema size descending so we drop biggest first
  workingTools.sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length);

  while (workingTools.length > 0) {
    const { totalEst } = estimateMessagesTokens(messages, workingTools, systemPrompt);
    if (totalEst <= budget) break;
    workingTools.pop();
    truncated = true;
  }

  // If still over budget after all tools dropped, truncate history
  const { totalEst } = estimateMessagesTokens(messages, workingTools, systemPrompt);
  if (totalEst > budget) {
    const r = truncateOldest(messages, workingTools, systemPrompt, budget);
    return { history: r.history, tools: workingTools, truncated: r.truncated || truncated };
  }

  return { history: messages, tools: workingTools, truncated };
}

// ─── Main API ────────────────────────────────────────────────────────────────

export interface EnforceTokenBudgetOpts {
  provider:         string;
  agentId?:         string;
  agentName?:       string;
  model:            string;
  history:          Array<{ role?: string; content: unknown }>;
  tools?:           unknown[];
  systemPrompt?:    string;
  truncateStrategy?: TruncateStrategy;
}

export interface EnforceTokenBudgetResult extends MessageTokenBreakdown {
  budget:    number;
  truncated: boolean;
  history:   Array<{ role?: string; content: unknown }>;
  tools:     unknown[];
}

/**
 * Compute token estimates, apply the configured strategy if over budget,
 * and return the (possibly mutated) history and tools.
 *
 * Callers must replace their history/tools arrays with the returned values
 * when `truncated === true`.
 */
export function enforceTokenBudget(opts: EnforceTokenBudgetOpts): EnforceTokenBudgetResult {
  const {
    provider,
    agentId,
    agentName,
    model,
    systemPrompt,
  } = opts;

  const tools    = opts.tools   ?? [];
  const strategy = opts.truncateStrategy
    ?? ((process.env.TOKEN_TRUNCATE_STRATEGY as TruncateStrategy | undefined) ?? 'truncate_oldest');

  const budget = getAgentTokenBudget(agentId, agentName);
  const breakdown = estimateMessagesTokens(opts.history, tools, systemPrompt);

  if (breakdown.totalEst <= budget) {
    return { ...breakdown, budget, truncated: false, history: opts.history, tools };
  }

  // Over budget — apply strategy
  if (strategy === 'throw') {
    const label = agentName ?? agentId ?? 'unknown';
    logger.error(
      `Token hard limit exceeded — aborting ${provider} turn`,
      { estimated: breakdown.totalEst, budget, agentId, model, historyMessages: opts.history.length, toolCount: tools.length },
    );
    throw new Error(
      `[${label}] Token budget exceeded on ${provider}: ~${breakdown.totalEst} tokens (limit: ${budget}). ` +
      `Use compact_context or start a fresh session.`,
    );
  }

  if (strategy === 'truncate_tools') {
    const r = truncateTools(opts.history, tools, systemPrompt, budget);
    const final = estimateMessagesTokens(r.history, r.tools, systemPrompt);
    if (r.truncated) {
      logger.warn(
        `[TOKEN BUDGET] Over budget — truncated tools/history for ${provider}`,
        { provider, agentId, agentName, model, before: breakdown.totalEst, after: final.totalEst, budget },
      );
    }
    return { ...final, budget, truncated: r.truncated, history: r.history, tools: r.tools };
  }

  // Default: truncate_oldest
  const r = truncateOldest(opts.history, tools, systemPrompt, budget);
  const final = estimateMessagesTokens(r.history, tools, systemPrompt);
  if (r.truncated) {
    logger.warn(
      `[TOKEN BUDGET] Over budget — oldest messages dropped for ${provider}`,
      { provider, agentId, agentName, model, before: breakdown.totalEst, after: final.totalEst, budget, remaining: r.history.length },
    );
  }
  return { ...final, budget, truncated: r.truncated, history: r.history, tools };
}

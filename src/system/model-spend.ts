// model_spend tracking — one row per LLM call.
// Used by the budget guard in pickModelAsync and the future spend panel.

import { randomUUID } from 'crypto';
import { getDb } from '../db';
import { logger } from '../utils/logger';
import { classifyTier } from './model-catalog';

export interface SpendInput {
  provider:      string;
  model_id:      string;
  tier?:         string;
  input_tokens:  number;
  output_tokens: number;
  /** Provider-reported prompt-cache hits (subset of input_tokens). WS1 metric. */
  cached_input_tokens?: number;
  /** Studio Phase 1: per-call USD cost for non-token spend (image gen, etc.). */
  cost_usd?:     number;
  /** Abacus metering: provider-reported compute points consumed this call. */
  compute_points?: number;
  agent_id?:     string | null;
  session_id?:   string | null;
  /**
   * Non-interactive task label. Two producers today:
   *   - bgChatCompletion opts.label — 'dream:analyze', 'memory-extractor',
   *     'decomposer:gate', etc.
   *   - 'vision:describe' from the vision preprocessor.
   * Null for interactive agent turns.
   *
   * Separate from agent_id on purpose: agent_id feeds the per-agent budget guard
   * (spendForAgentWindow), so a task label in there would charge background work
   * against some agent's cap.
   */
  caller?:       string | null;
}

export function logSpend(input: SpendInput): void {
  try {
    const tier = input.tier ?? classifyTier(input.model_id);
    getDb().prepare(`
      INSERT INTO model_spend
        (id, provider, model_id, tier, input_tokens, output_tokens, cached_input_tokens, cost_usd, compute_points, agent_id, session_id, caller)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      input.provider,
      input.model_id,
      tier,
      input.input_tokens,
      input.output_tokens,
      input.cached_input_tokens ?? 0,
      input.cost_usd ?? 0,
      input.compute_points ?? 0,
      input.agent_id ?? null,
      input.session_id ?? null,
      input.caller ?? null,
    );
  } catch (err) {
    logger.warn('model-spend: insert failed', { error: (err as Error).message });
  }
}

export interface SpendTotals {
  total_tokens:  number;
  input_tokens:  number;
  output_tokens: number;
  call_count:    number;
}

export function spendForSession(sessionId: string): SpendTotals {
  const row = getDb().prepare(`
    SELECT
      COALESCE(SUM(input_tokens + output_tokens), 0) as total_tokens,
      COALESCE(SUM(input_tokens), 0)  as input_tokens,
      COALESCE(SUM(output_tokens), 0) as output_tokens,
      COUNT(*) as call_count
    FROM model_spend WHERE session_id = ?
  `).get(sessionId) as SpendTotals;
  return row;
}

export function spendLastHour(): SpendTotals {
  const row = getDb().prepare(`
    SELECT
      COALESCE(SUM(input_tokens + output_tokens), 0) as total_tokens,
      COALESCE(SUM(input_tokens), 0)  as input_tokens,
      COALESCE(SUM(output_tokens), 0) as output_tokens,
      COUNT(*) as call_count
    FROM model_spend WHERE created_at > datetime('now', '-1 hour')
  `).get() as SpendTotals;
  return row;
}

// ── Wave-3 Item F: per-agent cumulative budget hard-stop ─────────────────────
// Rolling-window per-agent token spend. Self-resetting: as old model_spend rows
// age out of the window an over-budget agent auto-un-pauses — no cron/calendar
// reset. Backed by idx_model_spend_agent_window (db.ts) so the per-claim read
// doesn't range-scan the whole created_at index and residual-filter agent_id.
export function spendForAgentWindow(agentId: string, windowMs: number): SpendTotals {
  const mins = Math.max(1, Math.round(windowMs / 60_000));
  const row = getDb().prepare(`
    SELECT
      COALESCE(SUM(input_tokens + output_tokens), 0) as total_tokens,
      COALESCE(SUM(input_tokens), 0)  as input_tokens,
      COALESCE(SUM(output_tokens), 0) as output_tokens,
      COUNT(*) as call_count
    FROM model_spend WHERE agent_id = ? AND created_at > datetime('now', ?)
  `).get(agentId, `-${mins} minutes`) as SpendTotals;
  return row;
}

// Config (module-level, mirrors sentinel.ts's proven process.env pattern).
// ALL DEFAULT OFF / unlimited — the mechanism is inert until explicitly armed.
// Evidence pass (ASAGI, 7,289 model_spend rows / 74 days): recommend a 1-hour
// rolling window on cumulative TOKENS (not USD — codex/kimi report $0 regardless
// of volume, so a cost guard has a runaway blind spot; USD is also currently
// mis-scaled 1000x in the cost columns). Highest legit single-hour burst ever
// observed = 8.27M tok (Asia, document-load). Arm the DEFAULT at 15_000_000
// (~1.8x that peak, ~40x p99) when flipping AGENT_BUDGET_ENABLED. Asia is the
// closest false-positive risk — heads-up before arming, same as Rossweisse was
// for the wall-clock ceiling.
export const AGENT_BUDGET_ENABLED   = process.env.AGENT_BUDGET_ENABLED === 'true';
export const AGENT_BUDGET_INTERRUPT = process.env.AGENT_BUDGET_INTERRUPT === 'true';
const AGENT_SPEND_WINDOW_MS     = parseInt(process.env.AGENT_SPEND_WINDOW_MS ?? String(60 * 60_000), 10);
const AGENT_SPEND_BUDGET_DEFAULT = parseInt(process.env.AGENT_SPEND_BUDGET_DEFAULT ?? '0', 10);
const AGENT_SPEND_WARN_PCT      = parseInt(process.env.AGENT_SPEND_WARN_PCT ?? '80', 10);

// Per-agent override AGENT_SPEND_BUDGET_<NAME> (tokens), name upper-cased with
// non-alphanumerics → '_'. Resolution: <NAME> → DEFAULT → 0 (= exempt/unlimited).
export function resolveAgentBudget(agentName: string | null): number {
  if (agentName) {
    const key = 'AGENT_SPEND_BUDGET_' + agentName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const raw = process.env[key];
    if (raw && raw.trim()) {
      const n = parseInt(raw, 10);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return AGENT_SPEND_BUDGET_DEFAULT;
}

export interface AgentBudgetState {
  enabled:  boolean;   // master flag on AND this agent has a non-zero budget
  over:     boolean;   // spent >= budget (pause new claims)
  warn:     boolean;   // spent >= warnPct of budget (visibility only)
  spent:    number;    // tokens in window
  budget:   number;    // resolved token ceiling (0 = exempt)
  pct:      number;    // spent/budget * 100 (0 when exempt)
  windowMs: number;
}

// One call the claim gate + interrupt pass share. Returns enabled=false (and
// never over/warn) whenever the master flag is off OR the agent is exempt
// (budget 0), so callers can treat it as a single guard.
export function checkAgentBudget(agentId: string, agentName: string | null): AgentBudgetState {
  const budget = resolveAgentBudget(agentName);
  if (!AGENT_BUDGET_ENABLED || budget <= 0) {
    return { enabled: false, over: false, warn: false, spent: 0, budget, pct: 0, windowMs: AGENT_SPEND_WINDOW_MS };
  }
  const spent = spendForAgentWindow(agentId, AGENT_SPEND_WINDOW_MS).total_tokens;
  const pct   = Math.round((spent / budget) * 100);
  return {
    enabled:  true,
    over:     spent >= budget,
    warn:     pct >= AGENT_SPEND_WARN_PCT,
    spent, budget, pct,
    windowMs: AGENT_SPEND_WINDOW_MS,
  };
}

export interface SpendBreakdown {
  tier:         string;
  total_tokens: number;
  call_count:   number;
  est_cost_usd: number;
}

export function spendByTierLastHour(): SpendBreakdown[] {
  return getDb().prepare(`
    SELECT s.tier,
           COALESCE(SUM(s.input_tokens + s.output_tokens), 0) as total_tokens,
           COUNT(*) as call_count,
           COALESCE(SUM(
             (s.input_tokens  / 1000000.0) * COALESCE(c.cost_per_1k_input,  0) +
             (s.output_tokens / 1000000.0) * COALESCE(c.cost_per_1k_output, 0)
           ), 0) as est_cost_usd
    FROM model_spend s
    LEFT JOIN model_catalog c
      ON c.provider = s.provider AND c.model_id = s.model_id
    WHERE s.created_at > datetime('now', '-1 hour')
    GROUP BY s.tier
    ORDER BY est_cost_usd DESC, total_tokens DESC
  `).all() as SpendBreakdown[];
}

export interface SpendByModel {
  provider:     string;
  model_id:     string;
  tier:         string;
  total_tokens: number;
  call_count:   number;
  est_cost_usd: number;
}

export interface ProviderUsageRow {
  provider:     string;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  call_count:   number;
  est_cost_usd: number;
}

export interface ProviderAgentRow {
  provider:   string;
  agent_id:   string | null;
  agent_name: string;
  total_tokens: number;
  call_count:   number;
}

export function spendByModelLastHour(limit = 20): SpendByModel[] {
  return getDb().prepare(`
    SELECT s.provider, s.model_id, s.tier,
           COALESCE(SUM(s.input_tokens + s.output_tokens), 0) as total_tokens,
           COUNT(*) as call_count,
           COALESCE(SUM(
             (s.input_tokens  / 1000000.0) * COALESCE(c.cost_per_1k_input,  0) +
             (s.output_tokens / 1000000.0) * COALESCE(c.cost_per_1k_output, 0)
           ), 0) as est_cost_usd
    FROM model_spend s
    LEFT JOIN model_catalog c
      ON c.provider = s.provider AND c.model_id = s.model_id
    WHERE s.created_at > datetime('now', '-1 hour')
    GROUP BY s.provider, s.model_id, s.tier
    ORDER BY est_cost_usd DESC, total_tokens DESC
    LIMIT ?
  `).all(limit) as SpendByModel[];
}

export interface SpendCostTotals extends SpendTotals {
  est_cost_usd: number;
}

export function spendForSessionWithCost(sessionId: string): SpendCostTotals {
  const row = getDb().prepare(`
    SELECT
      COALESCE(SUM(s.input_tokens + s.output_tokens), 0) as total_tokens,
      COALESCE(SUM(s.input_tokens), 0)  as input_tokens,
      COALESCE(SUM(s.output_tokens), 0) as output_tokens,
      COUNT(*) as call_count,
      COALESCE(SUM(
        (s.input_tokens  / 1000000.0) * COALESCE(c.cost_per_1k_input,  0) +
        (s.output_tokens / 1000000.0) * COALESCE(c.cost_per_1k_output, 0)
      ), 0) as est_cost_usd
    FROM model_spend s
    LEFT JOIN model_catalog c
      ON c.provider = s.provider AND c.model_id = s.model_id
    WHERE s.session_id = ?
  `).get(sessionId) as SpendCostTotals;
  return row;
}

export function spendLastHourWithCost(): SpendCostTotals {
  const row = getDb().prepare(`
    SELECT
      COALESCE(SUM(s.input_tokens + s.output_tokens), 0) as total_tokens,
      COALESCE(SUM(s.input_tokens), 0)  as input_tokens,
      COALESCE(SUM(s.output_tokens), 0) as output_tokens,
      COUNT(*) as call_count,
      COALESCE(SUM(
        (s.input_tokens  / 1000000.0) * COALESCE(c.cost_per_1k_input,  0) +
        (s.output_tokens / 1000000.0) * COALESCE(c.cost_per_1k_output, 0)
      ), 0) as est_cost_usd
    FROM model_spend s
    LEFT JOIN model_catalog c
      ON c.provider = s.provider AND c.model_id = s.model_id
    WHERE s.created_at > datetime('now', '-1 hour')
  `).get() as SpendCostTotals;
  return row;
}

/**
 * SQLite stores created_at via datetime('now') → 'YYYY-MM-DD HH:MM:SS' (space
 * separator, no zone). A JS `new Date().toISOString()` cutoff is
 * 'YYYY-MM-DDTHH:MM:SS.sssZ' — and these are compared as TEXT, byte by byte.
 * At index 10 the row has ' ' (0x20) and the cutoff has 'T' (0x54), so any row
 * from the cutoff's own day sorts BELOW it and is dropped. Measured on the live
 * ledger: an ISO cutoff matched 0 rows where datetime('now','-24 hours')
 * matched 178. That silently emptied the usage page.
 *
 * Fix: build the cutoff with SQLite's own datetime() so both sides are the same
 * format. Passing the modifier as a bound parameter keeps it injection-safe.
 */
function hoursModifier(hours: number): string {
  return `-${Math.max(0, Math.floor(hours))} hours`;
}

export function spendByProvider(hours: number): ProviderUsageRow[] {
  const cutoff = hoursModifier(hours);
  return getDb().prepare(`
    SELECT
      s.provider,
      COALESCE(SUM(s.input_tokens + s.output_tokens), 0) AS total_tokens,
      COALESCE(SUM(s.input_tokens),  0) AS input_tokens,
      COALESCE(SUM(s.output_tokens), 0) AS output_tokens,
      COUNT(*) AS call_count,
      COALESCE(SUM(
        (s.input_tokens  / 1000000.0) * COALESCE(c.cost_per_1k_input,  0) +
        (s.output_tokens / 1000000.0) * COALESCE(c.cost_per_1k_output, 0)
      ), 0) AS est_cost_usd
    FROM model_spend s
    LEFT JOIN model_catalog c
      ON c.provider = s.provider AND c.model_id = s.model_id
    WHERE s.created_at > datetime('now', ?)
    GROUP BY s.provider
    ORDER BY total_tokens DESC
  `).all(cutoff) as ProviderUsageRow[];
}

export function spendByProviderAndAgent(hours: number): ProviderAgentRow[] {
  const cutoff = hoursModifier(hours);
  return getDb().prepare(`
    SELECT
      s.provider,
      s.agent_id,
      COALESCE(a.name, 'unknown') AS agent_name,
      COALESCE(SUM(s.input_tokens + s.output_tokens), 0) AS total_tokens,
      COUNT(*) AS call_count
    FROM model_spend s
    LEFT JOIN agents a ON a.id = s.agent_id
    WHERE s.created_at > datetime('now', ?)
    GROUP BY s.provider, s.agent_id
    ORDER BY s.provider, total_tokens DESC
  `).all(cutoff) as ProviderAgentRow[];
}

export interface CallerUsageRow {
  caller:        string;
  provider:      string;
  model_id:      string;
  total_tokens:  number;
  input_tokens:  number;
  output_tokens: number;
  call_count:    number;
  est_cost_usd:  number;
}

/**
 * Per-background-task spend. This is the question the ledger could not answer
 * before: which of the 14 bgChatCompletion consumers is actually spending?
 *
 * Grouped by model as well as caller because a caller's lane can be retargeted
 * (openrouterModel / voidaiModel overrides), and a migration's whole point is
 * comparing the same task's cost across two models — collapsing that into one
 * row would hide exactly the delta we want to read.
 *
 * Rows with caller IS NULL are interactive agent turns and are excluded, so
 * this is strictly the non-interactive plane: the background lane plus
 * 'vision:describe' (the preprocessor is triggered by a user turn but is its own
 * billed call against its own model, so it belongs here rather than folded into
 * the agent's row).
 */
export function spendByCaller(hours: number): CallerUsageRow[] {
  const cutoff = hoursModifier(hours);
  return getDb().prepare(`
    SELECT
      s.caller,
      s.provider,
      s.model_id,
      COALESCE(SUM(s.input_tokens + s.output_tokens), 0) AS total_tokens,
      COALESCE(SUM(s.input_tokens),  0) AS input_tokens,
      COALESCE(SUM(s.output_tokens), 0) AS output_tokens,
      COUNT(*) AS call_count,
      COALESCE(SUM(
        (s.input_tokens  / 1000000.0) * COALESCE(c.cost_per_1k_input,  0) +
        (s.output_tokens / 1000000.0) * COALESCE(c.cost_per_1k_output, 0)
      ), 0) AS est_cost_usd
    FROM model_spend s
    LEFT JOIN model_catalog c
      ON c.provider = s.provider AND c.model_id = s.model_id
    WHERE s.created_at > datetime('now', ?)
      AND s.caller IS NOT NULL
    GROUP BY s.caller, s.provider, s.model_id
    ORDER BY est_cost_usd DESC, total_tokens DESC
  `).all(cutoff) as CallerUsageRow[];
}

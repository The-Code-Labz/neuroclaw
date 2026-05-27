// src/system/sub-agent-triage.ts
// Sub-agent model triage — two-provider system:
//
//   code tasks  → kimi-api  (Kimi K2.6 cloud, model from KIMI_API_MODEL)
//   everything  → litellm   (MiniMax 2.7, model from LITELLM_MODEL)
//
// No other providers or models are used for sub-agents.

import { logger } from '../utils/logger';
import { config } from '../config';
import { getDb } from '../db';

export type SubAgentProvider  = 'kimi-api' | 'litellm';
export type SubAgentComplexity = 'simple' | 'complex' | 'frontier';

export interface SubAgentTriage {
  provider:   SubAgentProvider;
  model:      string;
  complexity: SubAgentComplexity;
  family:     string;   // provider family for quota-fallback routing
}

// Pass 1 — code task detection
const CODE_KEYWORDS = [
  'implement', 'code', 'write', 'fix', 'refactor', 'build',
  'script', 'function', 'debug', 'test', 'compile', 'deploy',
];

// Pass 2 — complexity (retained for future per-tier pricing signals)
const SIMPLE_KEYWORDS   = ['quick', 'brief', 'check', 'lookup', 'list', 'short'];
const COMPLEX_KEYWORDS  = ['deep', 'thorough', 'full', 'complete', 'comprehensive', 'detailed', 'multi-step', 'architecture'];
const FRONTIER_KEYWORDS = ['critical', 'production', 'novel', 'groundbreaking', 'mission', 'enterprise', 'best possible', 'highest quality'];

function score(text: string, keywords: string[]): number {
  const lower = text.toLowerCase();
  return keywords.reduce((n, kw) => n + (lower.includes(kw) ? 1 : 0), 0);
}

function resolveComplexity(text: string, override?: string): SubAgentComplexity {
  if (override === 'simple' || override === 'complex' || override === 'frontier') return override;
  if (score(text, FRONTIER_KEYWORDS) > 0) return 'frontier';
  if (score(text, COMPLEX_KEYWORDS) > score(text, SIMPLE_KEYWORDS)) return 'complex';
  return 'simple';
}

/**
 * LiteLLM (MiniMax) model string — also used as the quota-fallback model
 * when kimi-api is exhausted.
 */
export function getLiteLlmFallbackModel(_complexity?: SubAgentComplexity): string {
  return config.litellm.model;
}

/**
 * Returns true if the given model has an explicit chat_capable=0 entry in
 * model_catalog. Defaults to true (capable) when no entry exists.
 */
function isChatCapableModel(model: string): boolean {
  try {
    const row = getDb()
      .prepare(`SELECT chat_capable FROM model_catalog WHERE model_id = ? LIMIT 1`)
      .get(model) as { chat_capable: number } | undefined;
    return row === undefined ? true : row.chat_capable !== 0;
  } catch {
    return true; // fail-open: assume capable if DB unavailable
  }
}

export function triageSubAgentModel(
  taskText: string,
  priorityOverride?: string,
): SubAgentTriage {
  const codeScore  = score(taskText, CODE_KEYWORDS);
  const complexity = resolveComplexity(taskText, priorityOverride);

  // Route: coding → Kimi K2.6 cloud; anything else → MiniMax 2.7 via LiteLLM
  let provider: SubAgentProvider = codeScore > 0 ? 'kimi-api' : 'litellm';
  let model                      = codeScore > 0 ? config.kimiApi.model : config.litellm.model;

  // Guard: if model_catalog explicitly marks this model as non-chat, fall back
  // to litellm rather than sending a request that will fail at the API layer.
  if (!isChatCapableModel(model)) {
    logger.warn('sub-agent-triage: selected model is not chat_capable — falling back to litellm', { model, provider });
    provider = 'litellm';
    model    = config.litellm.model;
  }

  logger.debug('sub-agent triage', { provider, model, complexity, codeScore });

  return { provider, model, complexity, family: provider };
}

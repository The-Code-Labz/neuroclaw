// src/system/sub-agent-triage.ts
// Keyword-scoring triage: resolves { provider, model, complexity } for a
// sub-agent task. Three passes: (1) task type → provider family based on
// model strengths, (2) depth signal → complexity tier, (3) matrix lookup
// → concrete model string.
//
// Provider selection uses model family strengths, not the calling agent's
// provider — a VoidAI or Hermes agent gets the right specialist:
//   code tasks    → codex   (GPT-5.x, code-optimized)
//   reasoning     → claude-cli (Claude family, analytical strength)
//   general/chat  → voidai  (Claude family via VoidAI, flexible fallback)

import { logger } from '../utils/logger';

export type SubAgentProvider = 'codex' | 'claude-cli' | 'voidai' | 'ollama' | 'kimi-api';
export type SubAgentComplexity = 'simple' | 'complex' | 'frontier';

export interface SubAgentTriage {
  provider:   SubAgentProvider;
  model:      string;
  complexity: SubAgentComplexity;
  family:     string;   // provider family for quota-fallback routing
}

// Pass 1 — task type keywords
const CODE_KEYWORDS      = ['implement', 'code', 'write', 'fix', 'refactor', 'build', 'script', 'function', 'debug'];
const REASONING_KEYWORDS = ['analyze', 'research', 'summarize', 'explain', 'review', 'compare', 'plan', 'investigate'];

// Pass 2 — complexity keywords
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

// Pass 3 — model matrix
// claude-cli and voidai both use Claude family models; voidai is the
// general-purpose fallback when the task doesn't clearly signal code or reasoning.
const MODEL_MATRIX: Record<SubAgentProvider, Record<SubAgentComplexity, string>> = {
  codex:        { simple: 'gpt-5.4-mini',    complex: 'gpt-5.4',           frontier: 'gpt-5.5'          },
  'claude-cli': { simple: 'claude-haiku-4-5', complex: 'claude-sonnet-4-6', frontier: 'claude-opus-4-7'  },
  voidai:       { simple: 'gpt-4.1',         complex: 'gpt-5.4',           frontier: 'gpt-5.5'          },
  ollama:       { simple: 'kimi-k2:6',       complex: 'kimi-k2:6',         frontier: 'kimi-k2:6'        },
  'kimi-api':   { simple: 'kimi-k2',         complex: 'kimi-k2',           frontier: 'kimi-k2'          },
};

/** Return the VoidAI model for a given complexity — used as a rate-limit fallback. */
export function getVoidAiFallbackModel(complexity: SubAgentComplexity): string {
  return MODEL_MATRIX['voidai'][complexity];
}

export function triageSubAgentModel(
  taskText: string,
  priorityOverride?: string,
): SubAgentTriage {
  // Pass 1: route to the provider family best suited to the task type.
  const codeScore      = score(taskText, CODE_KEYWORDS);
  const reasoningScore = score(taskText, REASONING_KEYWORDS);

  let provider: SubAgentProvider;
  if (codeScore > reasoningScore) {
    provider = 'codex';
  } else if (reasoningScore > 0) {
    provider = 'claude-cli';
  } else {
    provider = 'voidai';
  }

  // Pass 2: complexity
  const complexity = resolveComplexity(taskText, priorityOverride);

  const model = MODEL_MATRIX[provider][complexity];
  logger.debug('sub-agent triage', { provider, model, complexity, codeScore, reasoningScore });

  return { provider, model, complexity, family: provider };
}

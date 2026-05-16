// src/system/sub-agent-triage.ts
// Keyword-scoring triage: resolves { provider, model, complexity } for a
// sub-agent task. Three passes: (1) task type → provider, (2) depth signal
// → complexity tier, (3) matrix lookup → concrete model string.

import { config } from '../config';
import { logger } from '../utils/logger';

export type SubAgentProvider = 'codex' | 'claude-cli' | 'voidai' | 'ollama' | 'gemini-api';
export type SubAgentComplexity = 'simple' | 'complex' | 'frontier';

export interface SubAgentTriage {
  provider:   SubAgentProvider;
  model:      string;
  complexity: SubAgentComplexity;
}

// Pass 1 — task type keywords
const CODE_KEYWORDS      = ['implement', 'code', 'write', 'fix', 'refactor', 'build', 'script', 'function', 'debug'];
const REASONING_KEYWORDS = ['analyze', 'research', 'summarize', 'explain', 'review', 'compare', 'plan', 'investigate'];
const GEMINI_KEYWORDS    = ['gemini', 'vision', 'multimodal', 'image analysis', 'visual'];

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

function preferKimi(): boolean {
  return config.subAgent.preferKimiFrontier;
}

// Pass 3 — model matrix
const MODEL_MATRIX: Record<SubAgentProvider, Record<SubAgentComplexity, string>> = {
  codex:        { simple: 'gpt-5.4-mini', complex: 'gpt-5.4',         frontier: 'gpt-5.5'           },
  'claude-cli': { simple: 'claude-haiku-4-5', complex: 'claude-sonnet-4-6', frontier: 'claude-opus-4' },
  voidai:       { simple: 'gpt-4.1',      complex: 'gpt-5.4',         frontier: 'gpt-5.5'           },
  ollama:       { simple: 'kimi-k2:6',    complex: 'kimi-k2:6',       frontier: 'kimi-k2:6'         },
  'gemini-api': { simple: 'gemini-2.5-flash', complex: 'gemini-2.5-pro', frontier: 'gemini-2.5-pro' },
};

export function triageSubAgentModel(
  taskText: string,
  priorityOverride?: string,
): SubAgentTriage {
  // Pass 1: provider
  const codeScore      = score(taskText, CODE_KEYWORDS);
  const reasoningScore = score(taskText, REASONING_KEYWORDS);

  let provider: SubAgentProvider;
  const geminiScore = score(taskText, GEMINI_KEYWORDS);
  if (taskText.toLowerCase().includes('kimi') || taskText.toLowerCase().includes('ollama')) {
    provider = 'ollama';
  } else if (geminiScore > 0 && config.geminiApi.apiKey) {
    provider = 'gemini-api';
  } else if (codeScore > reasoningScore) {
    provider = 'codex';
  } else if (reasoningScore > 0) {
    provider = 'claude-cli';
  } else {
    provider = 'voidai';
  }

  // Pass 2: complexity
  const complexity = resolveComplexity(taskText, priorityOverride);

  // Frontier fallback: prefer Kimi or fall back on unavailability
  if (complexity === 'frontier' && preferKimi()) {
    if (provider === 'claude-cli' || provider === 'voidai') {
      provider = 'ollama';
    }
  }

  const model = MODEL_MATRIX[provider][complexity];
  logger.debug('sub-agent triage', { provider, model, complexity, codeScore, reasoningScore });

  return { provider, model, complexity };
}

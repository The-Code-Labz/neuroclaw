// VoidAI retry policy and per-model circuit breaker.
// See specs/voidai-502-retry.md for full context.
//
// ⚠️ Process-scoped state: circuitState is a Map, not Redis.
// Works correctly in single-process deployments. Multi-process (PM2 cluster)
// requires moving this to a shared Redis store (non-blocking follow-up).

import { logger } from '../utils/logger';

const RETRIABLE_STATUSES = new Set([502, 503, 504]);
const BACKOFF_MS = [200, 1_000, 3_000]; // gateway errors usually resolve in <200ms; cut first wait from 1s

export async function voidaiChatWithRetry<T>(
  fn: () => Promise<T>,
  opts: { model: string; agentId?: string; maxAttempts?: number }
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = (err as any)?.status ?? (err as any)?.httpStatus;

      if (!RETRIABLE_STATUSES.has(status) || attempt === maxAttempts - 1) {
        throw err;
      }

      const jitter   = Math.floor(Math.random() * 300);
      const backoffMs = (BACKOFF_MS[attempt] ?? 7_000) + jitter;

      logger.warn('voidai: retrying after transient error', {
        attempt:  attempt + 1,
        status,
        model:    opts.model,
        agentId:  opts.agentId,
        backoffMs,
      });

      recordVoidAiFailure(opts.model);
      await new Promise(r => setTimeout(r, backoffMs));
    }
  }

  throw new Error('voidai: unreachable — retry loop exhausted without returning or throwing');
}

// ── Circuit breaker ────────────────────────────────────────────────────────

const circuitState = new Map<string, { failures: number; openUntil: number }>();
const CIRCUIT_THRESHOLD  = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;

export function recordVoidAiFailure(model: string): void {
  const state = circuitState.get(model) ?? { failures: 0, openUntil: 0 };
  state.failures += 1;

  if (state.failures >= CIRCUIT_THRESHOLD) {
    state.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    logger.warn('voidai: circuit open', { model, consecutiveFailures: state.failures });
  }

  circuitState.set(model, state);
}

export function isVoidAiCircuitOpen(model: string): boolean {
  const state = circuitState.get(model);
  if (!state || state.openUntil === 0) return false;

  if (Date.now() >= state.openUntil) {
    circuitState.set(model, { failures: 0, openUntil: 0 });
    logger.info('voidai: circuit closed', { model });
    return false;
  }

  return true;
}

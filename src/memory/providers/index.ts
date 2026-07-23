// Memory provider registry + resolver. Adding a new MemoryProvider is a
// one-line registration here — no edits to alfred.ts or the prompt builder.
//
// Single-select model: an agent's `memory_provider` column names exactly one
// entry from this registry. Unknown names fall back to `semantic` with a
// hive-mind warning, so a typo can never silently disable memory.

import { config } from '../../config';
import type { MemoryProvider } from '../memory-provider';
import { SemanticMemoryProvider } from './semantic-memory-provider';
import { NoneMemoryProvider } from './none-memory-provider';

// Providers are stateless wrappers over shared singletons (store, job queue),
// so a single instance per type is safe to share across sessions.
const semantic = new SemanticMemoryProvider();
const none = new NoneMemoryProvider();

export const MEMORY_PROVIDERS: Record<string, MemoryProvider> = {
  semantic,
  none,
};

/** Hard floor if even the configured fleet-default is bogus. */
export const DEFAULT_MEMORY_PROVIDER = 'semantic';

/** Names exposed to the dashboard agent-editor dropdown. */
export function listMemoryProviderNames(): string[] {
  return Object.keys(MEMORY_PROVIDERS);
}

/**
 * Fleet-default provider: `MEMORY_PROVIDER` (via `config.memory.provider`) when
 * it names a known provider, else the hard floor. This is the knob a per-agent
 * NULL/empty `memory_provider` falls back to.
 */
export function fleetDefaultProvider(): string {
  const cfg = (config.memory.provider ?? '').trim().toLowerCase();
  return cfg && MEMORY_PROVIDERS[cfg] ? cfg : DEFAULT_MEMORY_PROVIDER;
}

/**
 * Resolve a provider name to an instance. An empty/undefined name uses the
 * configured fleet-default; an *unknown* name falls back to it and emits a
 * hive-mind warning (best-effort). Never throws.
 */
export function getMemoryProvider(name?: string | null): MemoryProvider {
  const key = (name ?? '').trim().toLowerCase();
  if (key && MEMORY_PROVIDERS[key]) return MEMORY_PROVIDERS[key];
  const fallback = fleetDefaultProvider();
  if (key && key !== fallback) {
    // Fire-and-forget warning; import lazily to avoid a load-time cycle.
    void import('../../system/hive-mind')
      .then(({ logHive }) => logHive(
        'memory_provider_fallback',
        `unknown memory_provider '${key}', falling back to '${fallback}'`,
        undefined,
        { requested: key, fallback },
      ))
      .catch(() => { /* best-effort */ });
  }
  return MEMORY_PROVIDERS[fallback] ?? MEMORY_PROVIDERS[DEFAULT_MEMORY_PROVIDER];
}

export { SemanticMemoryProvider, NoneMemoryProvider };

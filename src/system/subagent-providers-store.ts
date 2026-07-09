// src/system/subagent-providers-store.ts
//
// Per-family enablement store for sub-agent provider selection (Layer 4).
//
// The sub-agent runner routes code tasks to one provider family (kimi) and prose
// tasks to another (minimax), with a dynamic fallback chain built from whichever
// families are ENABLED. "Enabled" has two layers:
//
//   1. A key must be present   — an empty key 401s every request, so a keyless
//      family is never usable no matter what.
//   2. It must not be turned off — either by the env default (config.subAgent.*
//      .enabled, which defaults to "on when a key exists") OR by an explicit
//      dashboard override stored in the `subagent_providers` table.
//
// The dashboard override lets an operator flip a family on/off LIVE from
// Settings › Sub-Agents without editing .env or restarting — the runner calls
// resolveFamilyEnabled() on every task, and this module caches the DB rows in
// memory (invalidated on write) so it stays cheap.
//
// This is the single source of truth for "is family X usable?" — both the runner
// and the API route read it, so there's no second place for the logic to drift.

import { getDb } from '../db';
import { config } from '../config';
import { logger } from '../utils/logger';

export type SubAgentFamily = 'kimi' | 'minimax';
export const SUB_AGENT_FAMILIES: SubAgentFamily[] = ['kimi', 'minimax'];

interface FamilyConfig {
  label:      string;
  role:       string;   // human-facing "what this family is for"
  model:      string;
  baseURL:    string;
  apiKey:     string;
  envDefault: boolean;   // config.subAgent.<family>.enabled
}

function familyConfig(family: string): FamilyConfig | null {
  if (family === 'kimi') {
    return {
      label:      'Kimi',
      role:       'code tasks (primary)',
      model:      config.subAgent.kimi.model,
      baseURL:    config.subAgent.kimi.baseURL,
      apiKey:     config.subAgent.kimi.apiKey,
      envDefault: config.subAgent.kimi.enabled,
    };
  }
  if (family === 'minimax') {
    return {
      label:      'MiniMax',
      role:       'prose / general tasks (primary)',
      model:      config.subAgent.minimax.model,
      baseURL:    config.subAgent.minimax.baseURL,
      apiKey:     config.subAgent.minimax.apiKey,
      envDefault: config.subAgent.minimax.enabled,
    };
  }
  return null;
}

// ── In-memory override cache (lazy-loaded, invalidated on write) ───────────
let cache: Map<string, boolean> | null = null;

function ensureLoaded(): Map<string, boolean> {
  if (cache) return cache;
  const c = new Map<string, boolean>();
  try {
    const rows = getDb()
      .prepare('SELECT family, enabled FROM subagent_providers')
      .all() as Array<{ family: string; enabled: number }>;
    for (const r of rows) c.set(r.family, !!r.enabled);
  } catch (e) {
    // Table may not exist yet on a very early call — treat as "no overrides".
    logger.warn('subagent-providers-store: override load failed', { error: String(e) });
  }
  cache = c;
  return cache;
}

/**
 * The dashboard override for a family, or `undefined` if none has been set
 * (in which case the env/key-presence default applies).
 */
export function getFamilyOverride(family: string): boolean | undefined {
  const c = ensureLoaded();
  return c.has(family) ? c.get(family) : undefined;
}

/**
 * Canonical "is this family usable for routing?" — the single source of truth.
 * Usable only if a key is present AND (dashboard override ?? env default) is on.
 */
export function resolveFamilyEnabled(family: string): boolean {
  const fc = familyConfig(family);
  if (!fc) return false;
  if (!fc.apiKey) return false;              // no key ⇒ never usable
  const override = getFamilyOverride(family);
  return override !== undefined ? override : fc.envDefault;
}

/**
 * Persist a live enable/disable for a family and update the cache immediately,
 * so the very next sub-agent task respects it (no restart). Enabling a family
 * with no API key is rejected — it would just 401.
 */
export function setFamilyEnabled(family: string, enabled: boolean): void {
  const fc = familyConfig(family);
  if (!fc) throw new Error(`unknown sub-agent family: ${family}`);
  if (enabled && !fc.apiKey) {
    throw new Error(`cannot enable "${family}" — no API key configured for this family`);
  }
  getDb()
    .prepare(
      `INSERT INTO subagent_providers (family, enabled, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
       ON CONFLICT(family) DO UPDATE SET
         enabled    = excluded.enabled,
         updated_at = excluded.updated_at`,
    )
    .run(family, enabled ? 1 : 0);
  ensureLoaded().set(family, enabled);
  logger.info('subagent-providers-store: family toggled', { family, enabled });
}

/**
 * Full status for every known family — for the Settings › Sub-Agents panel.
 * Never leaks the key itself, only whether one is present.
 */
export function listSubAgentProviderStatus() {
  return SUB_AGENT_FAMILIES.map((family) => {
    const fc = familyConfig(family)!;
    const override = getFamilyOverride(family);
    return {
      family,
      label:      fc.label,
      role:       fc.role,
      model:      fc.model,
      baseURL:    fc.baseURL,
      keyPresent: !!fc.apiKey,
      envDefault: fc.envDefault,
      override:   override === undefined ? null : override,
      enabled:    resolveFamilyEnabled(family),
    };
  });
}

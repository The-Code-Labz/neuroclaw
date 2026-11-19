/* Provider enable/disable toggle — lets an admin turn a model provider off
 * from the dashboard without touching env vars or deleting API keys. Backed
 * by a single JSON array in config_items so it survives restarts and needs
 * no migration. Enforcement lives at the dispatch chokepoint in alfred.ts
 * (chatStream) — a disabled provider throws before any client/network call
 * is constructed, so no API request is ever sent. */
import { getDb } from '../db';

const CONFIG_KEY = 'disabled_providers';

function readSet(): Set<string> {
  try {
    const row = getDb().prepare('SELECT value FROM config_items WHERE key = ?').get(CONFIG_KEY) as
      | { value: string }
      | undefined;
    if (!row?.value) return new Set();
    const parsed = JSON.parse(row.value);
    return new Set(Array.isArray(parsed) ? parsed.map(v => String(v).toLowerCase()) : []);
  } catch {
    return new Set();
  }
}

/** Normalized (lowercase) list of provider ids currently disabled by the admin. */
export function getDisabledProviders(): string[] {
  return Array.from(readSet()).sort();
}

export function isProviderDisabled(provider: string | null | undefined): boolean {
  if (!provider) return false;
  return readSet().has(String(provider).toLowerCase());
}

/** Enable/disable a provider id. Returns the full updated disabled list. */
export function setProviderDisabled(provider: string, disabled: boolean): string[] {
  const key = String(provider).trim().toLowerCase();
  if (!key) return getDisabledProviders();
  const set = readSet();
  if (disabled) set.add(key); else set.delete(key);
  const arr = Array.from(set).sort();
  getDb()
    .prepare('INSERT OR REPLACE INTO config_items (key, value, description, updated_at) VALUES (?, ?, ?, strftime(\'%Y-%m-%dT%H:%M:%SZ\', \'now\'))')
    .run(CONFIG_KEY, JSON.stringify(arr), 'Provider ids the admin has manually disabled — blocked before any API call is made.');
  return arr;
}

export class ProviderDisabledError extends Error {
  constructor(public readonly provider: string) {
    super(`Provider '${provider}' is disabled in Connect → Providers. Re-enable it there to resume use.`);
    this.name = 'ProviderDisabledError';
  }
}

/** Throws ProviderDisabledError if this provider has been turned off. Call at
 * every chat-dispatch chokepoint before a client/network call is built. */
export function assertProviderEnabled(provider: string | null | undefined): void {
  if (!provider) return;
  if (isProviderDisabled(provider)) throw new ProviderDisabledError(String(provider).toLowerCase());
}

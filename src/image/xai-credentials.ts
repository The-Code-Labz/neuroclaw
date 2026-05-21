import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export interface XaiCredentials {
  bearer:  string;
  baseUrl: string;
}

// Reads the first active xAI OAuth token from ~/.hermes/auth.json.
// Falls back to XAI_API_KEY env var if Hermes auth is not present.
export function resolveXaiCredentials(): XaiCredentials | null {
  try {
    const authPath = join(homedir(), '.hermes', 'auth.json');
    const store    = JSON.parse(readFileSync(authPath, 'utf-8'));
    const pool     = store?.credential_pool?.['xai-oauth'];
    if (Array.isArray(pool) && pool.length > 0) {
      const entry = pool.find((e: Record<string, unknown>) =>
        e.last_status === 'ok' && typeof e.access_token === 'string' && e.access_token
      ) ?? pool[0];
      const bearer  = String(entry.access_token ?? '').trim();
      const baseUrl = String(entry.base_url ?? 'https://api.x.ai/v1').trim().replace(/\/$/, '');
      if (bearer) return { bearer, baseUrl };
    }
  } catch {
    // auth.json missing or malformed — fall through to env
  }

  const key = process.env.XAI_API_KEY?.trim();
  if (key) return { bearer: key, baseUrl: 'https://api.x.ai/v1' };

  return null;
}

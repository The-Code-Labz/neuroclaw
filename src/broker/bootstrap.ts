/**
 * broker/bootstrap.ts — initialise the broker at process start.
 *
 * Loads the HMAC key (v1: from `NC_BROKER_HMAC_KEY` env var, base64-encoded;
 * later: from OS keyring per spec §6.1). Auto-generates a key on first run
 * and warns the operator to persist it.
 *
 * Also selects the storage adapter from `NC_BROKER_STORAGE`:
 *   - 'env-manager' (default) — secrets live in .env
 *   - 'infisical'             — self-hosted Infisical (see docker-compose.yml)
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';
import { initTokenKey, isTokenKeyInitialised } from './agentToken';
import { setStorage, getStorage } from './storage';

const ENV_KEY = 'NC_BROKER_HMAC_KEY';
const KEY_FILE = path.resolve(process.cwd(), '.nc-broker-hmac-key');

let _storageBackend: 'env-manager' | 'infisical' = 'env-manager';
let _storageInitialised = false;

/** Which storage backend is currently mounted (after initBrokerStorage). */
export function getStorageBackend(): 'env-manager' | 'infisical' {
  return _storageBackend;
}

/**
 * Initialise the storage adapter from env. Logs (and falls back to env-manager)
 * if the requested backend can't be brought up. Idempotent.
 */
export async function initBrokerStorage(): Promise<{ backend: 'env-manager' | 'infisical' }> {
  if (_storageInitialised) return { backend: _storageBackend };
  _storageInitialised = true;

  const want = (process.env.NC_BROKER_STORAGE ?? 'env-manager').trim().toLowerCase();
  if (want !== 'infisical') {
    _storageBackend = 'env-manager';
    logger.info('broker: storage backend = env-manager (.env)');
    return { backend: 'env-manager' };
  }

  try {
    const { InfisicalAdapter } = await import('./storage-infisical');
    const siteUrl = process.env.NC_BROKER_INFISICAL_SITE_URL ?? 'http://127.0.0.1:8222';
    if (siteUrl.startsWith('http://') && !/^http:\/\/(127\.|localhost|::1|\[::1\])/.test(siteUrl)) {
      logger.warn('broker: NC_BROKER_INFISICAL_SITE_URL uses plain http:// for a non-loopback host — use https:// in production', { siteUrl });
    }
    const clientId = (process.env.NC_BROKER_INFISICAL_CLIENT_ID ?? '').trim();
    const clientSecret = (process.env.NC_BROKER_INFISICAL_CLIENT_SECRET ?? '').trim();
    const projectId = (process.env.NC_BROKER_INFISICAL_PROJECT_ID ?? '').trim();
    const environment = (process.env.NC_BROKER_INFISICAL_ENVIRONMENT ?? 'prod').trim();
    const secretPath = (process.env.NC_BROKER_INFISICAL_PATH ?? '/').trim();

    if (!clientId || !clientSecret || !projectId) {
      throw new Error(
        'missing NC_BROKER_INFISICAL_CLIENT_ID / _CLIENT_SECRET / _PROJECT_ID in .env',
      );
    }

    const adapter = new InfisicalAdapter({
      siteUrl, clientId, clientSecret, projectId, environment, secretPath,
    });

    // Best-effort health probe — log but don't fail boot. The first real
    // request will surface the auth error properly to the caller.
    adapter.ping().then((r) => {
      if (r.ok) {
        logger.info('broker: storage backend = infisical (connected)', {
          siteUrl, environment, secretCount: r.secretCount,
        });
      } else {
        logger.error('broker: Infisical health probe failed', { error: r.error });
      }
    }).catch((err) => {
      logger.error('broker: Infisical health probe threw', { err: err.message });
    });

    setStorage(adapter);
    _storageBackend = 'infisical';
    return { backend: 'infisical' };
  } catch (err) {
    // Fail closed — do NOT silently fall back to env-manager when the operator
    // explicitly requested Infisical. Falling back would silently expose whatever
    // secrets happen to be in .env to all broker consumers.
    logger.error(
      'broker: NC_BROKER_STORAGE=infisical but adapter failed to mount — ' +
        'broker storage is CLOSED until server restarts with a working Infisical config',
      { err: (err as Error).message },
    );
    const errMsg = `Infisical adapter failed: ${(err as Error).message}`;
    setStorage({
      list:   () => Promise.reject(new Error(errMsg)),
      getValue: () => Promise.reject(new Error(errMsg)),
      create: () => Promise.reject(new Error(errMsg)),
      update: () => Promise.reject(new Error(errMsg)),
      delete: () => Promise.reject(new Error(errMsg)),
      rotate: () => Promise.reject(new Error(errMsg)),
    });
    _storageBackend = 'infisical';
    return { backend: 'infisical' };
  }
}

/**
 * Resolve the background VoidAI API key from the broker at startup.
 *
 * Looks for `SHARED_VOIDAI_BG_KEY` (then `NEUROCLAW_VOIDAI_BG_KEY`) in broker
 * storage and injects the value into `process.env.VOIDAI_BG_API_KEY` so the
 * lazy `getBgClient()` picks it up on first call. No-ops if neither secret is
 * present (falls back to VOIDAI_BG_API_KEY from .env, or ultimately to the
 * primary key). Must be called after `initBrokerStorage()`.
 */
export async function resolveBgApiKeyFromBroker(): Promise<void> {
  if (process.env.VOIDAI_BG_API_KEY?.trim()) return; // already set in .env — don't clobber

  const candidates = ['SHARED_VOIDAI_BG_KEY', 'NEUROCLAW_VOIDAI_BG_KEY'];
  for (const name of candidates) {
    try {
      const val = await getStorage().getValue(name);
      if (val?.trim()) {
        process.env.VOIDAI_BG_API_KEY = val.trim();
        logger.info(`broker: resolved VOIDAI background API key from ${name}`);
        return;
      }
    } catch (err) {
      logger.warn('broker: error reading bg API key candidate', { name, err: (err as Error).message });
    }
  }
  logger.debug('broker: VOIDAI_BG_API_KEY not found in broker; bg calls will share the primary key');
}

/**
 * Resolve the Venice API key from the broker at startup.
 *
 * Looks for `SHARED_VENICE_API_KEY` (then `NEUROCLAW_VENICE_API_KEY`) in broker
 * storage and injects the value into `process.env.VENICE_API_KEY` so the lazy
 * `getVeniceClient()` and the `config.venice` getters pick it up on first use.
 * No-ops if `VENICE_API_KEY` is already set in .env (env wins — don't clobber)
 * or if neither secret is present. Must be called after `initBrokerStorage()`.
 */
export async function resolveVeniceApiKeyFromBroker(): Promise<void> {
  if (process.env.VENICE_API_KEY?.trim()) return; // already set in .env — don't clobber

  const candidates = ['SHARED_VENICE_API_KEY', 'NEUROCLAW_VENICE_API_KEY'];
  for (const name of candidates) {
    try {
      const val = await getStorage().getValue(name);
      if (val?.trim()) {
        process.env.VENICE_API_KEY = val.trim();
        logger.info(`broker: resolved Venice API key from ${name}`);
        return;
      }
    } catch (err) {
      logger.warn('broker: error reading Venice API key candidate', { name, err: (err as Error).message });
    }
  }
  logger.debug('broker: VENICE_API_KEY not found in broker; Venice stays disabled unless set in .env');
}

/**
 * Resolve the Kimi Code API key from the broker at startup.
 *
 * Looks for `SHARED_KIMI_API_KEY` (then `NEUROCLAW_KIMI_API_KEY`) in broker
 * storage and injects the value into `process.env.KIMI_API_KEY` so the lazy
 * `getKimiApiClient()` and the `config.kimiApi` getters pick it up on first use.
 * No-ops if `KIMI_API_KEY` is already set in .env (env wins — don't clobber)
 * or if neither secret is present. Must be called after `initBrokerStorage()`.
 */
export async function resolveKimiApiKeyFromBroker(): Promise<void> {
  if (process.env.KIMI_API_KEY?.trim()) return; // already set in .env — don't clobber

  const candidates = ['SHARED_KIMI_API_KEY', 'NEUROCLAW_KIMI_API_KEY'];
  for (const name of candidates) {
    try {
      const val = await getStorage().getValue(name);
      if (val?.trim()) {
        process.env.KIMI_API_KEY = val.trim();
        logger.info(`broker: resolved Kimi API key from ${name}`);
        return;
      }
    } catch (err) {
      logger.warn('broker: error reading Kimi API key candidate', { name, err: (err as Error).message });
    }
  }
  logger.debug('broker: KIMI_API_KEY not found in broker; Kimi Code API stays disabled unless set in .env');
}

export async function resolveN8nConfig(): Promise<{ baseUrl: string; apiKey: string }> {
  if (!process.env.N8N_API_KEY?.trim()) {
    const candidates = ['N8N_API_KEY', 'SHARED_N8N_API_KEY'];
    for (const name of candidates) {
      try {
        const val = await getStorage().getValue(name);
        if (val?.trim()) {
          process.env.N8N_API_KEY = val.trim();
          logger.info(`broker: resolved N8N API key from ${name}`);
          break;
        }
      } catch (err) {
        logger.warn('broker: error reading N8N API key candidate', { name, err: (err as Error).message });
      }
    }
  }
  return {
    baseUrl: process.env.N8N_BASE_URL?.trim() || 'http://localhost:5678',
    apiKey:  process.env.N8N_API_KEY?.trim()  || '',
  };
}

export function initBrokerHmacKey(): { source: 'env' | 'file' | 'generated' } {
  if (isTokenKeyInitialised()) return { source: 'env' };

  const envVal = process.env[ENV_KEY];
  if (envVal && envVal.trim()) {
    try {
      const buf = Buffer.from(envVal.trim(), 'base64');
      if (buf.length !== 32) throw new Error(`expected 32 raw bytes (base64), got ${buf.length}`);
      initTokenKey(buf);
      logger.info('broker: HMAC key loaded from env');
      return { source: 'env' };
    } catch (err) {
      logger.error('broker: NC_BROKER_HMAC_KEY env var is malformed; falling back to key file', {
        err: (err as Error).message,
      });
    }
  }

  if (fs.existsSync(KEY_FILE)) {
    try {
      const raw = fs.readFileSync(KEY_FILE, 'utf8').trim();
      const buf = Buffer.from(raw, 'base64');
      if (buf.length === 32) {
        initTokenKey(buf);
        logger.info('broker: HMAC key loaded from .nc-broker-hmac-key');
        return { source: 'file' };
      }
      logger.warn('broker: .nc-broker-hmac-key wrong length, regenerating');
    } catch (err) {
      logger.warn('broker: failed to read .nc-broker-hmac-key, regenerating', {
        err: (err as Error).message,
      });
    }
  }

  const newKey = randomBytes(32);
  const b64 = newKey.toString('base64');
  try {
    fs.writeFileSync(KEY_FILE, b64 + '\n', { mode: 0o600 });
  } catch (err) {
    logger.error('broker: failed to persist generated HMAC key', { err: (err as Error).message });
  }
  initTokenKey(newKey);
  logger.warn(
    'broker: generated a new HMAC key at .nc-broker-hmac-key — ' +
      'copy this to NC_BROKER_HMAC_KEY in .env and into 1Password to persist across rebuilds',
  );
  return { source: 'generated' };
}

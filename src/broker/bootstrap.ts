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
import { setStorage } from './storage';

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
    logger.error(
      'broker: NC_BROKER_STORAGE=infisical but adapter failed to mount; ' +
        'falling back to env-manager',
      { err: (err as Error).message },
    );
    _storageBackend = 'env-manager';
    return { backend: 'env-manager' };
  }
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

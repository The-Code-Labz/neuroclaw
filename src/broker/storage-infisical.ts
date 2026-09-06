/**
 * broker/storage-infisical.ts — Infisical-backed SecretStorage (spec v3 §4).
 *
 * Drop-in replacement for `EnvManagerAdapter`. Selected via the env switch
 * `NC_BROKER_STORAGE=infisical` (see bootstrap.ts).
 *
 * Auth model: Universal Auth machine identity (client_id + client_secret).
 * Tokens auto-renew every `RENEW_INTERVAL_MS`; if renew fails we fall back to
 * a fresh login on the next call.
 *
 * Notes:
 *   - All secrets live in environment "prod" at path "/" by default. Override
 *     with NC_BROKER_INFISICAL_ENVIRONMENT and NC_BROKER_INFISICAL_PATH.
 *   - Tags are stored as `metadata.tags = "tag1,tag2"` on each Infisical
 *     secret. Infisical's tag system requires preregistration on the project
 *     side which we can't bootstrap automatically — metadata strings work
 *     everywhere out of the box.
 *   - Notes round-trip via `secretComment`.
 *   - `rotate()` without a value just bumps `metadata.lastRotatedAt` so the
 *     dashboard rotation timestamp updates without changing the value.
 */
import { InfisicalSDK } from '@infisical/sdk';
import { logger } from '../utils/logger';
import type { SecretStorage, StoredSecret } from './storage';

const RENEW_INTERVAL_MS = 9 * 60 * 1000; // re-login every 9 minutes (tokens last 10)
const SDK_CALL_TIMEOUT_MS = 8000; // hard ceiling — Infisical SDK calls have no built-in timeout

/**
 * How long a full listSecrets() result stays servable without re-hitting Infisical.
 *
 * list() is a *recursive* listing of every secret in the project, and the Secrets
 * UI calls it via /name/preview on EVERY KEYSTROKE. Without this, typing a secret
 * name fires N concurrent full listings; they pile up on Infisical, each burns the
 * 8s SDK ceiling, and the whole burst fails together — which is what produced the
 * ~5s 502 clusters on POST /api/broker/admin/name/preview (the gateway was fine;
 * the requests were simply never answered in time).
 *
 * 3s is deliberately short: it is long enough to collapse a typing burst into a
 * single upstream call, but short enough that it is not a real staleness window.
 * Every write path calls invalidateList(), so mutations are reflected immediately.
 */
const LIST_CACHE_TTL_MS = 3000;

/** Races a promise against a hard deadline so a stalled Infisical call can't hang the request forever. */
function withTimeout<T>(promise: Promise<T>, label: string, ms = SDK_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`infisical_${label}_timeout_${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

export interface InfisicalAdapterOptions {
  siteUrl: string;
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment?: string;
  secretPath?: string;
}

export class InfisicalAdapter implements SecretStorage {
  private sdk: InfisicalSDK;
  private opts: Required<InfisicalAdapterOptions>;
  private lastLogin = 0;
  private loginInFlight: Promise<void> | null = null;
  /** Shared in-flight list() call — collapses a concurrent burst into one upstream request. */
  private listInFlight: Promise<StoredSecret[]> | null = null;
  /** Last successful list() result, served for LIST_CACHE_TTL_MS. Cleared by invalidateList(). */
  private listCache: { at: number; rows: StoredSecret[] } | null = null;

  constructor(opts: InfisicalAdapterOptions) {
    if (!opts.siteUrl) throw new Error('InfisicalAdapter: siteUrl required');
    if (!opts.clientId) throw new Error('InfisicalAdapter: clientId required');
    if (!opts.clientSecret) throw new Error('InfisicalAdapter: clientSecret required');
    if (!opts.projectId) throw new Error('InfisicalAdapter: projectId required');

    this.opts = {
      siteUrl: opts.siteUrl,
      clientId: opts.clientId,
      clientSecret: opts.clientSecret,
      projectId: opts.projectId,
      environment: opts.environment ?? 'prod',
      secretPath: opts.secretPath ?? '/',
    };
    this.sdk = new InfisicalSDK({ siteUrl: this.opts.siteUrl });
  }

  /**
   * Authenticate or refresh the SDK access token. Idempotent / cheap.
   *
   * Single-flighted: without this, N concurrent calls (e.g. a burst of
   * boot-time getValue()s, or a user rapid-typing in the Secrets UI right
   * after a restart when lastLogin===0) each see "not logged in" and fire
   * their own universalAuth.login() simultaneously. Infisical throttles/
   * serializes concurrent logins from the same client_id, so the whole
   * burst stalls together until the shared 8s call timeout trips on every
   * one of them at once — this is what produced the "infisical_list_
   * timeout_8000ms" pileups and the resulting 502s. Sharing one in-flight
   * login promise across all callers collapses the burst to one request.
   */
  private async ensureAuth(): Promise<void> {
    const age = Date.now() - this.lastLogin;
    if (this.lastLogin !== 0 && age <= RENEW_INTERVAL_MS) return;
    if (this.loginInFlight) return this.loginInFlight;

    this.loginInFlight = (async () => {
      try {
        await withTimeout(
          this.sdk.auth().universalAuth.login({
            clientId: this.opts.clientId,
            clientSecret: this.opts.clientSecret,
          }),
          'login',
        );
        this.lastLogin = Date.now();
      } catch (err) {
        throw new Error(`infisical_auth_failed: ${(err as Error).message}`);
      } finally {
        this.loginInFlight = null;
      }
    })();
    return this.loginInFlight;
  }

  /** One-shot health probe — pings the API and returns project metadata or null. */
  async ping(): Promise<{ ok: true; secretCount: number } | { ok: false; error: string }> {
    try {
      await this.ensureAuth();
      const res = await withTimeout(
        this.sdk.secrets().listSecrets({
          projectId: this.opts.projectId,
          environment: this.opts.environment,
          secretPath: this.opts.secretPath,
          viewSecretValue: false,
          recursive: true,
        }),
        'ping',
      );
      return { ok: true, secretCount: res.secrets?.length ?? 0 };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Drop any cached/in-flight listing. Called after every mutation so writes are visible at once. */
  private invalidateList(): void {
    this.listCache = null;
    this.listInFlight = null;
  }

  /**
   * Full recursive listing of the project's secrets.
   *
   * Cached for LIST_CACHE_TTL_MS and single-flighted. Concurrent callers share one
   * upstream request instead of each firing their own recursive listing — see the
   * LIST_CACHE_TTL_MS comment for why that mattered.
   *
   * Pass { fresh: true } to bypass the cache when you need read-after-write accuracy.
   */
  async list(opts: { fresh?: boolean } = {}): Promise<StoredSecret[]> {
    if (opts.fresh) this.invalidateList();

    const cached = this.listCache;
    if (cached && Date.now() - cached.at <= LIST_CACHE_TTL_MS) return cached.rows;

    // A burst of callers all land here; only the first creates the promise.
    if (this.listInFlight) return this.listInFlight;

    this.listInFlight = (async () => {
      await this.ensureAuth();
      const res = await withTimeout(
        this.sdk.secrets().listSecrets({
          projectId: this.opts.projectId,
          environment: this.opts.environment,
          secretPath: this.opts.secretPath,
          viewSecretValue: false,
          recursive: true,
        }),
        'list',
      );
      const rows = (res.secrets ?? []).map((s) => parseRowMeta(s));
      this.listCache = { at: Date.now(), rows };
      return rows;
    })();

    try {
      return await this.listInFlight;
    } finally {
      // Clear unconditionally: on success the cache now serves subsequent callers,
      // and on failure we must not pin a rejected promise for every future caller.
      this.listInFlight = null;
    }
  }

  async getValue(name: string): Promise<string | null> {
    await this.ensureAuth();
    try {
      const sec = await this.sdk.secrets().getSecret({
        projectId: this.opts.projectId,
        environment: this.opts.environment,
        secretPath: this.opts.secretPath,
        secretName: name,
        viewSecretValue: true,
      });
      if (sec?.secretValue == null) {
        logger.warn('broker(infisical): getSecret returned without a value', {
          name, env: this.opts.environment, path: this.opts.secretPath,
          secKeys: sec ? Object.keys(sec as object) : null,
        });
      }
      return sec?.secretValue ?? null;
    } catch (err) {
      const msg = (err as Error).message ?? '';
      const treatedAsNotFound = /not.?found|404/i.test(msg);
      logger.warn('broker(infisical): getSecret threw', {
        name, env: this.opts.environment, treatedAsNotFound, msg,
      });
      if (treatedAsNotFound) return null;
      throw err;
    }
  }

  async create(
    name: string,
    value: string,
    opts: { tags?: string[]; notes?: string } = {},
  ): Promise<void> {
    await this.ensureAuth();
    try {
      await this.sdk.secrets().createSecret(name, {
        projectId: this.opts.projectId,
        environment: this.opts.environment,
        secretPath: this.opts.secretPath,
        secretValue: value,
        secretComment: opts.notes ?? '',
        metadata: encodeMeta({ tags: opts.tags ?? [], createdAt: nowIso() }),
      });
      this.invalidateList();
    } catch (err) {
      const msg = (err as Error).message ?? '';
      if (/exist|duplicate|conflict/i.test(msg)) {
        throw new Error(`secret_already_exists: ${name}`);
      }
      throw new Error(`storage_write_failed: ${msg}`);
    }
  }

  async update(
    name: string,
    upd: { value?: string; tags?: string[]; notes?: string },
  ): Promise<void> {
    await this.ensureAuth();
    // Read current secret first so we can preserve unchanged metadata fields
    // (Infisical replaces metadata wholesale on updateSecret).
    let current: StoredSecret | null = null;
    try {
      const sec = await this.sdk.secrets().getSecret({
        projectId: this.opts.projectId,
        environment: this.opts.environment,
        secretPath: this.opts.secretPath,
        secretName: name,
        viewSecretValue: false,
      });
      current = parseRowMeta(sec);
    } catch {
      throw new Error(`secret_not_found: ${name}`);
    }

    const tags = upd.tags ?? current?.tags ?? [];
    const notes = upd.notes ?? current?.notes ?? '';
    const meta = encodeMeta({
      tags,
      createdAt: current?.createdAt || nowIso(),
      lastRotatedAt: nowIso(),
    });

    const payload: Record<string, unknown> = {
      projectId: this.opts.projectId,
      environment: this.opts.environment,
      secretPath: this.opts.secretPath,
      secretComment: notes,
      metadata: meta,
    };
    if (typeof upd.value === 'string') payload.secretValue = upd.value;

    try {
      // Cast: the SDK's UpdateSecretOptions is exact-typed but we want to pass
      // metadata which is part of BaseSecretOptions. Cast through unknown to
      // keep TS happy without dropping strict mode.
      await this.sdk.secrets().updateSecret(name, payload as Parameters<InfisicalSDK['secrets']>[number] extends never ? never : Parameters<ReturnType<InfisicalSDK['secrets']>['updateSecret']>[1]);
      this.invalidateList();
    } catch (err) {
      throw new Error(`storage_write_failed: ${(err as Error).message}`);
    }
  }

  async delete(name: string): Promise<void> {
    await this.ensureAuth();
    try {
      await this.sdk.secrets().deleteSecret(name, {
        projectId: this.opts.projectId,
        environment: this.opts.environment,
        secretPath: this.opts.secretPath,
      });
      this.invalidateList();
    } catch (err) {
      throw new Error(`storage_delete_failed: ${(err as Error).message}`);
    }
  }

  async rotate(name: string, newValue?: string): Promise<void> {
    if (newValue !== undefined) {
      await this.update(name, { value: newValue });
      return;
    }
    // Metadata-only rotation: bump lastRotatedAt without touching the value.
    await this.update(name, {});
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Metadata helpers
// ────────────────────────────────────────────────────────────────────────────

interface SecretMeta {
  tags: string[];
  createdAt: string;
  lastRotatedAt?: string;
}

/**
 * Encode SecretMeta as the flat string-map Infisical accepts.
 * (Infisical metadata is `Record<string, string>`; arrays must be serialised.)
 */
function encodeMeta(meta: SecretMeta): Record<string, string> {
  const out: Record<string, string> = {
    tags: meta.tags.join(','),
    createdAt: meta.createdAt,
  };
  if (meta.lastRotatedAt) out.lastRotatedAt = meta.lastRotatedAt;
  return out;
}

interface InfisicalSecretLike {
  secretKey?: string;
  secretValue?: string;
  secretComment?: string;
  createdAt?: string | Date;
  updatedAt?: string | Date;
  metadata?: Record<string, unknown> | null;
}

function parseRowMeta(s: InfisicalSecretLike): StoredSecret {
  const meta = (s.metadata ?? {}) as Record<string, unknown>;
  const tagStr = typeof meta.tags === 'string' ? meta.tags : '';
  const tags = tagStr ? tagStr.split(',').filter(Boolean) : [];
  const createdMeta = typeof meta.createdAt === 'string' ? meta.createdAt : '';
  const rotatedMeta = typeof meta.lastRotatedAt === 'string' ? meta.lastRotatedAt : '';

  return {
    name: s.secretKey ?? '',
    tags,
    notes: s.secretComment ?? '',
    createdAt: createdMeta || toIso(s.createdAt),
    updatedAt: rotatedMeta || toIso(s.updatedAt) || toIso(s.createdAt),
  };
}

function toIso(v: string | Date | undefined): string {
  if (!v) return '';
  if (v instanceof Date) return v.toISOString();
  return v;
}

function nowIso(): string {
  return new Date().toISOString();
}

// Silence unused-import warnings in case `logger` is dead-code-eliminated.
void logger;

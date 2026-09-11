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
/**
 * Hard ceiling — Infisical SDK calls have no built-in timeout.
 *
 * MUST stay comfortably BELOW the reverse-proxy/gateway timeout. At the old 8s the
 * budget was inverted: during an upstream stall the gateway gave up first, so the
 * app's carefully-degraded response never reached the browser and the client saw a
 * raw 502 instead of a clean "storage unavailable" state. 4s keeps us inside the
 * gateway window so a stall always surfaces as OUR error, with OUR message.
 */
const SDK_CALL_TIMEOUT_MS = 4000;

/**
 * After a list() failure, fail subsequent calls fast for this long instead of making
 * every caller burn the full SDK_CALL_TIMEOUT_MS.
 *
 * Without this, an upstream outage degrades super-linearly: each request waits the
 * full ceiling, requests stack, and the whole dashboard hangs. With it, the first
 * caller absorbs the timeout and everyone behind them gets an instant, honest error.
 * Cleared on any success and by invalidateList().
 */
const LIST_NEGATIVE_CACHE_MS = 5000;

/**
 * Total wall-clock budget for a full list(), covering login AND the listing.
 *
 * SDK_CALL_TIMEOUT_MS bounds each SDK call INDIVIDUALLY, but list() awaits
 * ensureAuth() and then listSecrets() sequentially — so the per-call ceiling alone
 * permits 2x that in the worst case. Measured in production: a cold call with a slow
 * login took 14.3s under the old 8s per-call ceiling and still returned 200, blowing
 * straight past the gateway. This is the bound that actually guarantees the HTTP
 * route answers in time; the per-call ceiling is the inner backstop.
 */
const LIST_TOTAL_TIMEOUT_MS = 5000;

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

/**
 * Total wall-clock budget for a single mutation (create/update/delete/getValue),
 * covering ensureAuth() AND the SDK write.
 *
 * The list() path was bounded (LIST_TOTAL_TIMEOUT_MS) but the WRITE paths were left
 * completely unbounded — no withTimeout anywhere — so a mutation could run past the
 * gateway ceiling indefinitely. That produced the worst possible failure shape on
 * POST /api/broker/admin/create: the gateway gave up and returned 502 while the app
 * kept going and the write SUCCEEDED. The user then retried the same name and got
 * 409 secret_already_exists, making a completed write look like two failures.
 * Confirmed in the audit log — `create ... outcome:"ok"` immediately followed by
 * `create ... secret_already_exists` for the same secret.
 *
 * Writes are worse than reads here: update() chains getSecret -> updateSecret after
 * auth, so the unbounded worst case was three sequential network calls deep.
 *
 * 4500ms keeps the whole mutation inside the gateway window, so a stall surfaces as
 * OUR error with OUR message instead of an opaque 502 that hides a successful write.
 */
const WRITE_TOTAL_TIMEOUT_MS = 4500;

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
  /** Last list() failure, replayed for LIST_NEGATIVE_CACHE_MS so an outage fails fast. */
  private listFailure: { at: number; message: string } | null = null;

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
    this.listFailure = null;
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

    // Upstream is known-bad — fail immediately rather than making this caller wait
    // out the full SDK ceiling behind everyone else. Honest, and fast.
    const failed = this.listFailure;
    if (failed && Date.now() - failed.at <= LIST_NEGATIVE_CACHE_MS) {
      throw new Error(`infisical_unavailable (cached ${failed.message})`);
    }

    // A burst of callers all land here; only the first creates the promise.
    if (this.listInFlight) return this.listInFlight;

    // Bound login + listing together — see LIST_TOTAL_TIMEOUT_MS.
    this.listInFlight = withTimeout((async () => {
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
      this.listFailure = null; // upstream recovered
      return rows;
    })(), 'list_total', LIST_TOTAL_TIMEOUT_MS);

    try {
      return await this.listInFlight;
    } catch (err) {
      // Arm the negative cache so the next 5s of callers fail fast instead of
      // each burning the full ceiling and stacking into a dashboard-wide hang.
      const message = (err as Error).message;
      this.listFailure = { at: Date.now(), message };
      logger.warn('broker: infisical list failed — negative cache armed', {
        error: message,
        failFastMs: LIST_NEGATIVE_CACHE_MS,
      });
      throw err;
    } finally {
      // Clear unconditionally: on success the cache now serves subsequent callers,
      // and on failure we must not pin a rejected promise for every future caller.
      this.listInFlight = null;
    }
  }

  async getValue(name: string): Promise<string | null> {
    // Bound auth + read together — see WRITE_TOTAL_TIMEOUT_MS. This path feeds both
    // the dashboard reveal AND agent secret injection, so an unbounded stall here
    // hangs a tool call, not just a page.
    return withTimeout(this.getValueInner(name), 'get_total', WRITE_TOTAL_TIMEOUT_MS);
  }

  private async getValueInner(name: string): Promise<string | null> {
    await this.ensureAuth();
    try {
      const sec = await withTimeout(this.sdk.secrets().getSecret({
        projectId: this.opts.projectId,
        environment: this.opts.environment,
        secretPath: this.opts.secretPath,
        secretName: name,
        viewSecretValue: true,
      }), 'get');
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
    // Bound auth + write together — see WRITE_TOTAL_TIMEOUT_MS.
    return withTimeout((async () => {
      await this.ensureAuth();
      try {
        await withTimeout(this.sdk.secrets().createSecret(name, {
          projectId: this.opts.projectId,
          environment: this.opts.environment,
          secretPath: this.opts.secretPath,
          secretValue: value,
          secretComment: opts.notes ?? '',
          metadata: encodeMeta({ tags: opts.tags ?? [], createdAt: nowIso() }),
        }), 'create');
        this.invalidateList();
      } catch (err) {
        const msg = (err as Error).message ?? '';
        if (/exist|duplicate|conflict/i.test(msg)) {
          throw new Error(`secret_already_exists: ${name}`);
        }
        throw new Error(`storage_write_failed: ${msg}`);
      }
    })(), 'create_total', WRITE_TOTAL_TIMEOUT_MS);
  }

  async update(
    name: string,
    upd: { value?: string; tags?: string[]; notes?: string },
  ): Promise<void> {
    // update() is the deepest write path — auth -> getSecret -> updateSecret, three
    // sequential network calls. Bounding them individually still permits 3x the
    // per-call ceiling, so the TOTAL is what actually keeps us inside the gateway.
    return withTimeout(this.updateInner(name, upd), 'update_total', WRITE_TOTAL_TIMEOUT_MS);
  }

  private async updateInner(
    name: string,
    upd: { value?: string; tags?: string[]; notes?: string },
  ): Promise<void> {
    await this.ensureAuth();
    // Read current secret first so we can preserve unchanged metadata fields
    // (Infisical replaces metadata wholesale on updateSecret).
    let current: StoredSecret | null = null;
    try {
      const sec = await withTimeout(this.sdk.secrets().getSecret({
        projectId: this.opts.projectId,
        environment: this.opts.environment,
        secretPath: this.opts.secretPath,
        secretName: name,
        viewSecretValue: false,
      }), 'update_read');
      current = parseRowMeta(sec);
    } catch (err) {
      // A stall is NOT a missing secret. Mislabelling a timeout as secret_not_found
      // would tell the user their secret vanished during an upstream blip.
      const msg = (err as Error).message ?? '';
      if (/_timeout_/.test(msg)) throw err;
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
      await withTimeout(this.sdk.secrets().updateSecret(name, payload as Parameters<InfisicalSDK['secrets']>[number] extends never ? never : Parameters<ReturnType<InfisicalSDK['secrets']>['updateSecret']>[1]), 'update_write');
      this.invalidateList();
    } catch (err) {
      throw new Error(`storage_write_failed: ${(err as Error).message}`);
    }
  }

  async delete(name: string): Promise<void> {
    // Bound auth + delete together — see WRITE_TOTAL_TIMEOUT_MS.
    return withTimeout((async () => {
      await this.ensureAuth();
      try {
        await withTimeout(this.sdk.secrets().deleteSecret(name, {
          projectId: this.opts.projectId,
          environment: this.opts.environment,
          secretPath: this.opts.secretPath,
        }), 'delete');
        this.invalidateList();
      } catch (err) {
        throw new Error(`storage_delete_failed: ${(err as Error).message}`);
      }
    })(), 'delete_total', WRITE_TOTAL_TIMEOUT_MS);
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

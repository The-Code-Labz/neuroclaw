/**
 * Oracle: prove the broker READ paths are cached, coalesced, and degrade safely.
 *
 * WHY THIS EXISTS
 * getValue() shipped with no cache and no single-flight. Every CLI-backed agent
 * turn calls buildAgentScopedEnv() -> resolveEnvBundleForName(), which resolves
 * EVERY scoped secret name, so an agent scoped to ~100 secrets fired ~100
 * upstream getSecret() calls per turn, 16-wide. Measured in production:
 * 1094 `infisical_get_timeout_4000ms` in 3 hours (~399/h) versus 267 on the list
 * path, spread EVENLY across every secret name — the signature of a full-set
 * loop, not a hot key. Audit purpose on every one: `resolveByName`.
 *
 * The list path had a cache but it was 3s while its NEGATIVE cache was 5s, so a
 * single slow call hard-failed every caller for longer than a success was even
 * remembered. ~5% slow calls amplified into a 37% observed failure rate.
 *
 * Strategy: instantiate the real adapter and replace its SDK with a counting
 * fake, so every assertion is behavioural (upstream call counts), not a
 * restatement of the implementation. The load-reduction and read-after-write
 * assertions below FAIL if the cache or the invalidation is removed.
 */
import { InfisicalAdapter } from '../../src/broker/storage-infisical';

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name} ${detail}`); }
  else { fail++; console.log(`  FAIL  ${name} ${detail}`); }
}

interface Counts { valueReads: number; metaReads: number; lists: number; writes: number }

interface FakeOpts {
  /** When true, every value/list read rejects — simulates the upstream stall. */
  failReads?: boolean;
}

function makeAdapter(opts: FakeOpts = {}) {
  const counts: Counts = { valueReads: 0, metaReads: 0, lists: 0, writes: 0 };
  const state = { failReads: opts.failReads ?? false };

  const sdk = {
    auth: () => ({ universalAuth: { login: async () => undefined } }),
    secrets: () => ({
      getSecret: async (args: { secretName: string; viewSecretValue?: boolean }) => {
        if (args.viewSecretValue) {
          counts.valueReads++;
          if (state.failReads) throw new Error('infisical_get_timeout_4000ms');
          return { secretKey: args.secretName, secretValue: `v_${args.secretName}`, secretComment: '' };
        }
        counts.metaReads++;
        return { secretKey: args.secretName, secretComment: '' };
      },
      listSecrets: async () => {
        counts.lists++;
        if (state.failReads) throw new Error('infisical_list_timeout_4000ms');
        return { secrets: [{ secretKey: 'SHARED_A_API_KEY', secretComment: '' }] };
      },
      updateSecret: async () => { counts.writes++; return {}; },
      createSecret: async () => { counts.writes++; return {}; },
      deleteSecret: async () => { counts.writes++; return {}; },
    }),
  };

  const raw = new InfisicalAdapter({
    siteUrl: 'https://example.invalid',
    clientId: 'x', clientSecret: 'y', projectId: 'p',
  }) as unknown as Record<string, unknown>;
  raw.sdk = sdk;
  raw.lastLogin = Date.now(); // auth already warm — isolate the READ, not login

  return { adapter: raw as unknown as InfisicalAdapter, counts, state, raw };
}

/** Age every cached entry by `ms`, so TTL expiry is deterministic (no sleeping). */
function backdateValues(raw: Record<string, unknown>, ms: number) {
  const cache = raw.valueCache as Map<string, { at: number; value: string | null }>;
  for (const [k, v] of cache) cache.set(k, { ...v, at: v.at - ms });
}
function backdateList(raw: Record<string, unknown>, ms: number) {
  const c = raw.listCache as { at: number } | null;
  if (c) c.at -= ms;
}

const VALUE_TTL = 60_000;
const STALE_WINDOW = 10 * 60 * 1000;

(async () => {
  // Warm the logger: its first call lazily initialises sqlite SYNCHRONOUSLY and
  // would otherwise block the loop mid-measurement. Same reason as write-bounds.ts.
  const { logger } = await import('../../src/utils/logger');
  logger.warn('broker-read-cache-test: warmup');
  await new Promise((r) => setTimeout(r, 250));

  console.log('\n=== getValue is cached ===');
  {
    const { adapter, counts } = makeAdapter();
    const a = await adapter.getValue('SHARED_A_API_KEY');
    const b = await adapter.getValue('SHARED_A_API_KEY');
    check('value correct', a === 'v_SHARED_A_API_KEY' && b === a, `got ${a}`);
    // Bug-detecting: uncached this is 2.
    check('second read served from cache', counts.valueReads === 1, `valueReads=${counts.valueReads}`);
  }

  console.log('\n=== getValue is single-flighted per name ===');
  {
    const { adapter, counts } = makeAdapter();
    const results = await Promise.all(
      Array.from({ length: 24 }, () => adapter.getValue('SHARED_A_API_KEY')),
    );
    check('all callers get the value', results.every((r) => r === 'v_SHARED_A_API_KEY'));
    // Bug-detecting: without single-flight a concurrent burst is 24 upstream calls.
    check('burst collapsed to one upstream call', counts.valueReads === 1, `valueReads=${counts.valueReads}`);
  }

  console.log('\n=== production shape: a second agent turn costs nothing ===');
  {
    const names = Array.from({ length: 100 }, (_, i) => `SHARED_SVC${i}_API_KEY`);
    const { adapter, counts } = makeAdapter();
    await Promise.all(names.map((n) => adapter.getValue(n)));
    const afterTurn1 = counts.valueReads;
    await Promise.all(names.map((n) => adapter.getValue(n)));
    check('turn 1 reads every secret once', afterTurn1 === 100, `${afterTurn1}`);
    // THE load assertion. Uncached this is 200 — which is the production defect.
    check('turn 2 adds zero upstream calls', counts.valueReads === 100, `valueReads=${counts.valueReads}`);
  }

  console.log('\n=== TTL expiry still refreshes (cache is not permanent) ===');
  {
    const { adapter, counts, raw } = makeAdapter();
    await adapter.getValue('SHARED_A_API_KEY');
    backdateValues(raw, VALUE_TTL + 1000);
    await adapter.getValue('SHARED_A_API_KEY');
    check('expired entry re-read upstream', counts.valueReads === 2, `valueReads=${counts.valueReads}`);
  }

  console.log('\n=== a write invalidates values (protects the *-auth.ts readback) ===');
  {
    const { adapter, counts } = makeAdapter();
    await adapter.getValue('SHARED_A_API_KEY');
    check('primed', counts.valueReads === 1);
    await adapter.update('SHARED_A_API_KEY', { value: 'rotated' });
    await adapter.getValue('SHARED_A_API_KEY');
    // Bug-detecting: without invalidation the readback compares against the
    // PRE-write value and openart/higgsfield rotation silently "drifts".
    check('post-write read goes upstream', counts.valueReads === 2, `valueReads=${counts.valueReads}`);
  }

  console.log('\n=== a read overtaken by a write must not repopulate the cache ===');
  {
    // The generation guard. Without it, a read that started before a write
    // resolves after it and resurrects the stale value for a full TTL.
    const counts: Counts = { valueReads: 0, metaReads: 0, lists: 0, writes: 0 };
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const raw = new InfisicalAdapter({
      siteUrl: 'https://example.invalid', clientId: 'x', clientSecret: 'y', projectId: 'p',
    }) as unknown as Record<string, unknown>;
    raw.lastLogin = Date.now();
    raw.sdk = {
      auth: () => ({ universalAuth: { login: async () => undefined } }),
      secrets: () => ({
        getSecret: async (args: { secretName: string; viewSecretValue?: boolean }) => {
          if (!args.viewSecretValue) { counts.metaReads++; return { secretKey: args.secretName, secretComment: '' }; }
          counts.valueReads++;
          await gate; // hold the read open across the write
          return { secretKey: args.secretName, secretValue: 'stale', secretComment: '' };
        },
        listSecrets: async () => ({ secrets: [] }),
        updateSecret: async () => { counts.writes++; return {}; },
      }),
    };
    const adapter = raw as unknown as InfisicalAdapter;

    const inflight = adapter.getValue('SHARED_A_API_KEY');
    await adapter.update('SHARED_A_API_KEY', { value: 'fresh' }); // lands mid-read
    release();
    await inflight;
    const cache = raw.valueCache as Map<string, unknown>;
    check('stale in-flight result not cached', cache.size === 0, `cacheSize=${cache.size}`);
  }

  console.log('\n=== upstream failure serves a bounded-stale value ===');
  {
    const { adapter, state, raw } = makeAdapter();
    await adapter.getValue('SHARED_A_API_KEY');
    backdateValues(raw, VALUE_TTL + 1000); // expired, but inside the stale window
    state.failReads = true;
    let out: string | null | undefined; let err: string | null = null;
    try { out = await adapter.getValue('SHARED_A_API_KEY'); }
    catch (e) { err = (e as Error).message; }
    check('stale value served instead of throwing', err === null && out === 'v_SHARED_A_API_KEY',
      `err=${err} out=${out}`);
  }

  console.log('\n=== NEGATIVE CONTROL: no cached value means a real error ===');
  {
    // Without this, the stale-serve above would pass equally well if getValue
    // had simply been made to swallow all failures.
    const { adapter, state } = makeAdapter({ failReads: true });
    void state;
    let err: string | null = null;
    try { await adapter.getValue('SHARED_A_API_KEY'); }
    catch (e) { err = (e as Error).message; }
    check('cold failure still throws', err !== null && /_timeout_/.test(err ?? ''), `err=${err}`);
  }

  console.log('\n=== the stale window is bounded, not infinite ===');
  {
    const { adapter, state, raw } = makeAdapter();
    await adapter.getValue('SHARED_A_API_KEY');
    backdateValues(raw, STALE_WINDOW + 60_000); // beyond the stale window
    state.failReads = true;
    let err: string | null = null;
    try { await adapter.getValue('SHARED_A_API_KEY'); }
    catch (e) { err = (e as Error).message; }
    check('too-old value is not served', err !== null, `err=${err}`);
  }

  console.log('\n=== list degrades to stale instead of collapsing ===');
  {
    const { adapter, state, raw } = makeAdapter();
    const first = await adapter.list();
    check('list primed', first.length === 1, `rows=${first.length}`);
    backdateList(raw, 60_000); // past the 30s TTL
    state.failReads = true;
    let rows: unknown[] | null = null; let err: string | null = null;
    try { rows = await adapter.list(); }
    catch (e) { err = (e as Error).message; }
    // Bug-detecting: previously this threw, and the 5s negative cache then
    // threw for every caller behind it.
    check('stale listing served', err === null && rows?.length === 1, `err=${err}`);

    // And the armed negative cache must also prefer stale over failing fast.
    let rows2: unknown[] | null = null; let err2: string | null = null;
    try { rows2 = await adapter.list(); }
    catch (e) { err2 = (e as Error).message; }
    check('negative cache prefers stale', err2 === null && rows2?.length === 1, `err=${err2}`);
  }

  console.log('\n=== NEGATIVE CONTROL: fresh:true is never served stale ===');
  {
    const { adapter, state, raw } = makeAdapter();
    await adapter.list();
    backdateList(raw, 60_000);
    state.failReads = true;
    let err: string | null = null;
    try { await adapter.list({ fresh: true }); }
    catch (e) { err = (e as Error).message; }
    check('fresh read-after-write still throws', err !== null, `err=${err}`);
  }

  console.log('\n=== a LISTING overtaken by a write must not repopulate the cache ===');
  {
    // Same class as the value case: invalidateList() nulls listInFlight but cannot
    // stop an already-running listing from caching a pre-write snapshot afterwards.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const raw = new InfisicalAdapter({
      siteUrl: 'https://example.invalid', clientId: 'x', clientSecret: 'y', projectId: 'p',
    }) as unknown as Record<string, unknown>;
    raw.lastLogin = Date.now();
    raw.sdk = {
      auth: () => ({ universalAuth: { login: async () => undefined } }),
      secrets: () => ({
        getSecret: async (a: { secretName: string }) => ({ secretKey: a.secretName, secretComment: '' }),
        listSecrets: async () => { await gate; return { secrets: [{ secretKey: 'SHARED_OLD_API_KEY', secretComment: '' }] }; },
        updateSecret: async () => ({}),
      }),
    };
    const adapter = raw as unknown as InfisicalAdapter;

    const inflight = adapter.list();
    await adapter.update('SHARED_NEW_API_KEY', { value: 'fresh' }); // lands mid-listing
    release();
    await inflight;
    check('stale in-flight listing not cached', raw.listCache === null,
      `listCache=${raw.listCache === null ? 'null' : 'populated'}`);
  }

  console.log('\n=== value cache is bounded ===');
  {
    const { adapter, raw } = makeAdapter();
    const names = Array.from({ length: 600 }, (_, i) => `SHARED_BULK${i}_API_KEY`);
    for (const n of names) await adapter.getValue(n);
    const cache = raw.valueCache as Map<string, unknown>;
    check('cache capped at 512', cache.size === 512, `size=${cache.size}`);
    check('newest entry retained', cache.has('SHARED_BULK599_API_KEY'));
    check('oldest entry evicted', !cache.has('SHARED_BULK0_API_KEY'));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();

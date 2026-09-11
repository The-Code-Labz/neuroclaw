/**
 * Oracle: prove the broker write paths are now BOUNDED.
 *
 * Before this fix create/update/delete/getValue had zero withTimeout coverage, so a
 * stalled Infisical call ran past the gateway ceiling — gateway 502'd while the write
 * still landed, and the user's retry hit 409 secret_already_exists.
 *
 * Strategy: instantiate the real adapter, then replace its SDK with one whose calls
 * NEVER settle. A bounded implementation must reject in ~WRITE_TOTAL_TIMEOUT_MS.
 * An unbounded one hangs forever (test would time out).
 */
import { InfisicalAdapter } from '../../src/broker/storage-infisical';

const BUDGET_MS = 4500;
const SLACK_MS = 1200; // allow scheduler jitter

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name} ${detail}`); }
  else { fail++; console.log(`  FAIL  ${name} ${detail}`); }
}

function hangingSdk() {
  const never = () => new Promise(() => { /* never settles */ });
  return {
    auth: () => ({ universalAuth: { login: never } }),
    secrets: () => ({
      createSecret: never, updateSecret: never,
      deleteSecret: never, getSecret: never, listSecrets: never,
    }),
  };
}

/** Adapter whose auth is already warm, so we isolate the WRITE call, not login. */
function adapterWithHangingWrites() {
  const a = new InfisicalAdapter({
    siteUrl: 'https://example.invalid',
    clientId: 'x', clientSecret: 'y', projectId: 'p',
  }) as unknown as Record<string, unknown>;
  a.sdk = hangingSdk();
  a.lastLogin = Date.now(); // skip ensureAuth login
  return a as unknown as InfisicalAdapter;
}

async function timed<T>(fn: () => Promise<T>) {
  const t0 = Date.now();
  try { await fn(); return { ms: Date.now() - t0, err: null as string | null }; }
  catch (e) { return { ms: Date.now() - t0, err: (e as Error).message }; }
}

(async () => {
  // Warm the logger first. Its first call lazily initialises the sqlite DB, which is
  // SYNCHRONOUS and blocks the event loop for seconds — that delays timer callbacks
  // and would be misread as the adapter blowing its budget. In production the DB is
  // long since initialised before any broker call.
  const { logger } = await import('../../src/utils/logger');
  logger.warn('broker-bounds-test: warmup');
  await new Promise((r) => setTimeout(r, 250));

  console.log(`\n=== write paths must reject within ~${BUDGET_MS}ms, not hang ===`);

  for (const [label, run] of [
    ['create', () => adapterWithHangingWrites().create('SHARED_T_API_KEY', 'v')],
    ['update', () => adapterWithHangingWrites().update('SHARED_T_API_KEY', { value: 'v' })],
    ['delete', () => adapterWithHangingWrites().delete('SHARED_T_API_KEY')],
    ['getValue', () => adapterWithHangingWrites().getValue('SHARED_T_API_KEY')],
  ] as Array<[string, () => Promise<unknown>]>) {
    const r = await timed(run);
    check(`${label} rejects (does not hang)`, r.err !== null, `err=${r.err}`);
    check(`${label} within budget`, r.ms <= BUDGET_MS + SLACK_MS, `${r.ms}ms`);
    check(`${label} error is classifiable as timeout`, /_timeout_/.test(r.err ?? ''), '');
  }

  console.log('\n=== a stalled read must NOT be reported as "secret_not_found" ===');
  const u = await timed(() => adapterWithHangingWrites().update('SHARED_T_API_KEY', { value: 'v' }));
  check('update timeout not mislabelled not_found',
    !/secret_not_found/.test(u.err ?? ''), `err=${u.err}`);

  console.log('\n=== route classification (mirrors admin.ts create catch) ===');
  const route = (msg: string) =>
    /_timeout_/.test(msg) ? 504 : msg.startsWith('secret_already_exists') ? 409 : 500;
  check('timeout -> 504', route('infisical_create_total_timeout_4500ms') === 504);
  check('duplicate -> 409', route('secret_already_exists: SHARED_X_API_KEY') === 409);
  check('other -> 500', route('storage_write_failed: boom') === 500);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();

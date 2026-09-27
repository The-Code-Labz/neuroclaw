/**
 * Guards the bounded-concurrency secret resolution in resolveEnvBundleForName.
 *
 * WHY THIS EXISTS
 * This loop shipped as a sequential `for … await`, one HTTP round-trip per
 * secret. Every CLI-backed provider calls buildAgentScopedEnv() → here on EVERY
 * turn, so an agent scoped to 54 secrets paid ~3.8s of pure network latency
 * before the model was asked for a single token. Measured on Alfred:
 * sequential 3741ms vs 748ms at concurrency 16 (5.0x).
 *
 * These assertions are deliberately BEHAVIOURAL, against a fake storage with
 * injected latency — no network, deterministic, and they FAIL if the loop is
 * ever reverted to sequential. A test that cannot detect the original bug is
 * worthless, so `concurrency observed` below is the load-bearing assertion.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setStorage, type SecretStorage, type StoredSecret } from './storage';
import { resolveEnvBundleForName } from './agentSecrets';

/** Per-call latency of the fake backend. Sequential cost = N * this. */
const FAKE_LATENCY_MS = 30;

interface FakeState { peak: number; inflight: number; calls: number }

function installFakeStorage(names: string[]): FakeState {
  const state: FakeState = { peak: 0, inflight: 0, calls: 0 };
  // StoredSecret is METADATA only — no `value` field. That is precisely why each
  // secret needs its own getValue() round-trip, which is what this test guards.
  const now = new Date().toISOString();
  const rows: StoredSecret[] = names.map((name) => ({
    name, tags: [], notes: '', createdAt: now, updatedAt: now,
  }));
  const fake: Partial<SecretStorage> = {
    list: async () => rows,
    getValue: async (name: string) => {
      state.calls++;
      state.inflight++;
      state.peak = Math.max(state.peak, state.inflight);
      await new Promise((r) => setTimeout(r, FAKE_LATENCY_MS));
      state.inflight--;
      const row = rows.find((r) => r.name === name);
      return row ? `v_${name}` : null;
    },
  };
  setStorage(fake as SecretStorage);
  return state;
}

/** 24 well-formed SHARED_* names — SHARED scope is readable by any prefix. */
const NAMES = Array.from({ length: 24 }, (_, i) => `SHARED_SVC${i}_API_KEY`);

test('resolves every scoped secret (parity with sequential behaviour)', async () => {
  installFakeStorage(NAMES);
  const bundle = await resolveEnvBundleForName('tester', 'tester', NAMES, 'unit-test');
  assert.equal(Object.keys(bundle.env).length, NAMES.length, 'all names resolved');
  assert.equal(bundle.denied.length, 0, 'no spurious denials');
  assert.equal(bundle.missing.length, 0, 'no spurious missing');
  for (const n of NAMES) assert.equal(bundle.env[n], `v_${n}`, `${n} carries its own value`);
});

test('env key ordering is deterministic despite out-of-order completion', async () => {
  installFakeStorage(NAMES);
  const a = await resolveEnvBundleForName('tester', 'tester', NAMES, 'unit-test');
  const b = await resolveEnvBundleForName('tester', 'tester', NAMES, 'unit-test');
  assert.deepEqual(Object.keys(a.env), NAMES, 'keys follow input order');
  assert.deepEqual(Object.keys(a.env), Object.keys(b.env), 'ordering stable across runs');
});

test('concurrency observed — FAILS if the loop is reverted to sequential', async () => {
  const state = installFakeStorage(NAMES);
  await resolveEnvBundleForName('tester', 'tester', NAMES, 'unit-test');
  assert.equal(state.calls, NAMES.length, 'one backend read per secret, no duplication');
  // Sequential would peak at exactly 1. This is the bug-detecting assertion.
  assert.ok(state.peak > 1, `expected overlapping reads, peak inflight was ${state.peak}`);
});

test('concurrency is bounded — never fans out one request per secret', async () => {
  const many = Array.from({ length: 64 }, (_, i) => `SHARED_BULK${i}_API_KEY`);
  const state = installFakeStorage(many);
  await resolveEnvBundleForName('tester', 'tester', many, 'unit-test');
  // Default bound is 16; assert we stay at/below it rather than scaling with N.
  assert.ok(state.peak <= 16, `peak inflight ${state.peak} exceeded the 16 bound`);
  assert.ok(state.peak < many.length, 'must not be unbounded fan-out');
});

test('wall-clock beats the sequential floor', async () => {
  installFakeStorage(NAMES);
  const t = Date.now();
  await resolveEnvBundleForName('tester', 'tester', NAMES, 'unit-test');
  const ms = Date.now() - t;
  const sequentialFloor = NAMES.length * FAKE_LATENCY_MS; // 24 * 30 = 720ms
  assert.ok(ms < sequentialFloor * 0.6, `took ${ms}ms, sequential floor is ${sequentialFloor}ms`);
});

test('empty name list is a no-op and touches no storage', async () => {
  const state = installFakeStorage(NAMES);
  const bundle = await resolveEnvBundleForName('tester', 'tester', [], 'unit-test');
  assert.deepEqual(bundle, { env: {}, denied: [], missing: [] });
  assert.equal(state.calls, 0, 'no backend reads for an empty batch');
});

test('a single failing secret does not reject the whole batch', async () => {
  const state = installFakeStorage(NAMES);
  const boom = 'SHARED_EXPLODES_API_KEY';
  const prev = (await import('./storage')).getStorage();
  setStorage({
    ...prev,
    getValue: async (name: string) => {
      if (name === boom) throw new Error('simulated backend fault');
      return prev.getValue(name);
    },
  } as SecretStorage);
  const bundle = await resolveEnvBundleForName('tester', 'tester', [...NAMES, boom], 'unit-test');
  assert.equal(Object.keys(bundle.env).length, NAMES.length, 'healthy secrets still resolved');
  assert.ok(bundle.missing.includes(boom), 'the faulting secret is reported missing');
  assert.equal(state.calls > 0, true, 'backend was exercised');
});

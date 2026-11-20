/**
 * .env DELETIONS must reach the live process.
 *
 * THE DEFECT (found 2026-11-19, live for ~2.5h undetected)
 * ───────────────────────────────────────────────────────────────────────────
 * config-watcher polls .env every 2s and calls
 *   dotenv.config({ override: true })
 * which SETS every key in the file. It never UNSETS a key that left the file.
 *
 * So the reload is asymmetric:
 *   add a line      → live in 2s
 *   change a line   → live in 2s
 *   DELETE a line   → stale until a full process restart, silently
 *
 * That makes "remove the override so the measured code default governs" a
 * no-op that looks like it worked. Concretely: VISION_TRIAGE_TIMEOUT_MS=8000
 * was removed so a measured 15000 default could govern. The watcher fired,
 * logged ".env changed — config reloaded", and the live value stayed 8000.
 *
 * This is the FIFTH instance of the same silent-config family in this tree
 * (DB_PATH default-if-unset that was really a passthrough; LITELLM_TOOLS_ENABLED
 * reading like a switch with no consumer; a graph flag duplicated on two lines
 * so setting one let the other win; a measured default mirrored in .env). The
 * shared shape: config that reads as if it took effect and did not.
 *
 * WHAT IS PINNED HERE
 * ───────────────────────────────────────────────────────────────────────────
 * Behavioural, via the exported `applyEnvDeletions` seam:
 *   - a removed key is unset, so code falls back to its default
 *   - a key still in the file is untouched
 *   - PROTECTED_ENV_KEYS (PATH etc.) are never unset — breaking the process is
 *     not an acceptable way to reconfigure it
 *   - a bulk removal is REFUSED, because mtime fires on the first write chunk
 *     and a half-written .env would otherwise strip most of the config
 *
 * Source-invariant only where the defect is an ABSENCE (ordering of the
 * deletion pass relative to the reload, and the null-parse guard) — those have
 * no return value to assert on.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  applyEnvDeletions,
  MAX_ENV_DELETIONS_PER_RELOAD,
} from './config-watcher';
import { config } from '../config';

const SRC = fs.readFileSync(
  path.resolve(process.cwd(), 'src/system/config-watcher.ts'),
  'utf8',
);

/**
 * Comments must be stripped before asserting on code. This file's own prose
 * quotes `dotenv.config({ override: true })` and the key names, so an unstripped
 * assertion would match the explanation of the bug instead of the fix — the
 * trap that has produced four toothless assertions in this tree already.
 */
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const CODE = stripComments(SRC);

function set(...keys: string[]): Set<string> {
  return new Set(keys);
}

// ── Core deletion behaviour ────────────────────────────────────────────────

test('1. a key removed from .env is unset from the live env', () => {
  const env: NodeJS.ProcessEnv = { FOO: 'bar', KEEP: '1' };
  const r = applyEnvDeletions(set('FOO', 'KEEP'), set('KEEP'), env);
  assert.deepEqual(r.removed, ['FOO']);
  assert.equal('FOO' in env, false, 'FOO must be deleted, not blanked');
  assert.equal(env.KEEP, '1');
});

test('2. a key still present in .env is left alone', () => {
  const env: NodeJS.ProcessEnv = { FOO: 'bar' };
  const r = applyEnvDeletions(set('FOO'), set('FOO'), env);
  assert.deepEqual(r.removed, []);
  assert.equal(env.FOO, 'bar');
});

test('3. removed-and-re-added in one edit is not a deletion candidate', () => {
  // The whole point of delete-then-reload ordering: a key present in `next` is
  // never a candidate, so re-adding with a new value cannot lose the value.
  const env: NodeJS.ProcessEnv = { FOO: 'old' };
  const r = applyEnvDeletions(set('FOO'), set('FOO', 'NEW'), env);
  assert.deepEqual(r.removed, []);
  assert.equal(env.FOO, 'old', 'left for dotenv.config to override');
});

test('4. a key absent from the live env is a silent no-op, not a crash', () => {
  const env: NodeJS.ProcessEnv = {};
  const r = applyEnvDeletions(set('GONE'), set(), env);
  assert.deepEqual(r.removed, [], 'nothing was live, so nothing was reverted');
});

// ── Safety: never break the process ───────────────────────────────────────

test('5. PATH is never unset even if it disappears from .env', () => {
  // ExecStart is node_modules/.bin/tsx and child spawns resolve through PATH.
  // Unsetting it would not reconfigure the service, it would break it.
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', FOO: 'x' };
  const r = applyEnvDeletions(set('PATH', 'FOO'), set(), env);
  assert.equal(env.PATH, '/usr/bin', 'PATH must survive');
  assert.deepEqual(r.removed, ['FOO']);
});

test('6. every OS/systemd var the live unit actually boots with is protected', () => {
  // Measured from /proc/<pid>/environ on the running service: these 11 are the
  // entire boot environment. If a future edit narrows PROTECTED_ENV_KEYS, this
  // names exactly what would start getting stripped.
  //
  // Checked ONE KEY AT A TIME, deliberately. Passing all 11 at once exceeds
  // MAX_ENV_DELETIONS_PER_RELOAD (10), so an unprotected run would be REFUSED
  // as a bulk removal and still report removed:[] — the assertion would pass
  // vacuously and this test would be theater. Caught by mutation M2.
  const bootEnv = [
    'HOME', 'INVOCATION_ID', 'JOURNAL_STREAM', 'LANG', 'LOGNAME',
    'MEMORY_PRESSURE_WATCH', 'MEMORY_PRESSURE_WRITE', 'PATH',
    'SHELL', 'SYSTEMD_EXEC_PID', 'USER',
  ];
  assert.ok(bootEnv.length > MAX_ENV_DELETIONS_PER_RELOAD,
    'if this stops exceeding the ceiling, a batched assertion would be safe ' +
    'again — but keep it per-key so the test cannot silently go vacuous');

  for (const k of bootEnv) {
    const env: NodeJS.ProcessEnv = { [k]: 'v' };
    const r = applyEnvDeletions(set(k), set(), env);
    assert.deepEqual(r.removed, [], `${k} is not protected`);
    assert.deepEqual(r.refused, [], `${k} was refused, not protected — ` +
      'the ceiling is masking a missing PROTECTED_ENV_KEYS entry');
    assert.equal(env[k], 'v', `${k} was stripped`);
  }
});

// ── Safety: partial-write blast radius ────────────────────────────────────

test('7. a bulk removal is refused, not applied', () => {
  // mtime fires on the FIRST write chunk, so a poll can land on a .env that is
  // 10% written. Under set-only reload that was benign. With deletion it would
  // strip most of the config, which is why this ceiling exists.
  const keys = Array.from({ length: MAX_ENV_DELETIONS_PER_RELOAD + 1 },
    (_, i) => `K${i}`);
  const env: NodeJS.ProcessEnv = {};
  for (const k of keys) env[k] = 'v';

  const r = applyEnvDeletions(new Set(keys), set(), env);
  assert.deepEqual(r.removed, [], 'nothing may be deleted on a refusal');
  assert.equal(r.refused.length, keys.length);
  for (const k of keys) {
    assert.equal(env[k], 'v', `${k} must keep its live value on refusal`);
  }
});

test('8. a removal exactly at the ceiling still applies', () => {
  // The guard bounds a catastrophe; it must not block a legitimate bulk edit.
  const keys = Array.from({ length: MAX_ENV_DELETIONS_PER_RELOAD },
    (_, i) => `K${i}`);
  const env: NodeJS.ProcessEnv = {};
  for (const k of keys) env[k] = 'v';

  const r = applyEnvDeletions(new Set(keys), set(), env);
  assert.equal(r.removed.length, keys.length, 'at-ceiling must apply');
  assert.deepEqual(r.refused, []);
});

test('9. a refusal is reported, never silent', () => {
  // A silent refusal is the same defect in a new coat: the operator would
  // believe the deletion landed. The caller logs `refused` at warn level.
  const keys = Array.from({ length: MAX_ENV_DELETIONS_PER_RELOAD + 1 },
    (_, i) => `K${i}`);
  const env: NodeJS.ProcessEnv = {};
  for (const k of keys) env[k] = 'v';
  const r = applyEnvDeletions(new Set(keys), set(), env);
  assert.ok(r.refused.length > 0, 'refused list must be populated');

  const code = CODE;
  assert.ok(/refused/.test(code) && /logger\.warn/.test(code),
    'refusals must reach logger.warn');
});

// ── The actual regression ─────────────────────────────────────────────────

test('10. REGRESSION: removing VISION_TRIAGE_TIMEOUT_MS reverts to the measured 15000', () => {
  // This is the exact 2026-11-19 incident, end to end through the real config
  // getters: an operator removes the override so the measured default governs.
  const saved = process.env.VISION_TRIAGE_TIMEOUT_MS;
  try {
    process.env.VISION_TRIAGE_TIMEOUT_MS = '8000';
    assert.equal(config.vision.triage.timeoutMs, 8000, 'override should be live');

    const r = applyEnvDeletions(
      set('VISION_TRIAGE_TIMEOUT_MS'), set(), process.env);
    assert.deepEqual(r.removed, ['VISION_TRIAGE_TIMEOUT_MS']);

    assert.equal(config.vision.triage.timeoutMs, 15000,
      'with the override gone the measured code default must govern');
  } finally {
    if (saved === undefined) delete process.env.VISION_TRIAGE_TIMEOUT_MS;
    else process.env.VISION_TRIAGE_TIMEOUT_MS = saved;
  }
});

test('11. the two triage budgets revert independently', () => {
  // They were one knob until 2026-11-19. A deletion must not move the sibling.
  const savedT = process.env.VISION_TRIAGE_TIMEOUT_MS;
  const savedQ = process.env.VISION_TRIAGE_QUEUE_WAIT_MS;
  try {
    process.env.VISION_TRIAGE_TIMEOUT_MS = '8000';
    process.env.VISION_TRIAGE_QUEUE_WAIT_MS = '3000';

    applyEnvDeletions(set('VISION_TRIAGE_TIMEOUT_MS'), set(), process.env);

    assert.equal(config.vision.triage.timeoutMs, 15000, 'ceiling reverted');
    assert.equal(config.vision.triage.queueWaitMs, 3000,
      'queue budget must be untouched by an unrelated deletion');
  } finally {
    if (savedT === undefined) delete process.env.VISION_TRIAGE_TIMEOUT_MS;
    else process.env.VISION_TRIAGE_TIMEOUT_MS = savedT;
    if (savedQ === undefined) delete process.env.VISION_TRIAGE_QUEUE_WAIT_MS;
    else process.env.VISION_TRIAGE_QUEUE_WAIT_MS = savedQ;
  }
});

// ── Wiring invariants (the defect is an absence — no value to assert) ──────

test('12. the deletion pass runs BEFORE the set-only reload', () => {
  // Ordering is load-bearing for the re-add case. If dotenv.config ran first,
  // a key removed-and-re-added would be set and then immediately deleted.
  const code = CODE;
  const iDel = code.indexOf('applyEnvDeletions(envFileKeys');
  const iCfg = code.indexOf('dotenv.config(');
  assert.ok(iDel > -1, 'applyEnvDeletions must be called from the watcher');
  assert.ok(iCfg > -1, 'dotenv.config must still be called');
  assert.ok(iDel < iCfg,
    'deletions must be applied before the reload that re-sets keys');
});

test('13. an unparseable .env applies NO deletions', () => {
  // Treating an unreadable file as "every key removed" would strip the entire
  // config. parseEnvKeys returns null and the pass is skipped entirely.
  const code = CODE;
  assert.ok(/return null/.test(code),
    'parseEnvKeys must return null rather than an empty set on failure');
  assert.ok(/if\s*\(\s*nextKeys\s*\)/.test(code),
    'the deletion pass must be guarded on a successful parse');
});

test('14. the deletion baseline is seeded at startup', () => {
  // Without seeding, the first reload sees an empty prev set, finds nothing
  // "removed", and behaves exactly like the old set-only path.
  const code = CODE;
  assert.ok(/envFileKeys\s*=\s*parseEnvKeys\(envPath\)/.test(code),
    'startConfigWatcher must seed envFileKeys from the current .env');
});

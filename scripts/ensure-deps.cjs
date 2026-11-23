#!/usr/bin/env node
/* Dependency self-heal — Layer 0, runs as systemd ExecStartPre.
 *
 * The unit's ExecStart is `node_modules/.bin/tsx`. If node_modules is missing
 * or emptied, systemd cannot exec the entrypoint at all: every start dies with
 * status=203/EXEC in ~2ms, ten of those trip StartLimitBurst inside 30s, and
 * the dashboard stays dead until a human notices and runs `npm ci` by hand.
 * That is exactly how the 2026-08-28 06:31→07:10 outage happened, and every
 * agent worktree symlinks node_modules here, so the blast radius is the whole
 * fleet, not just the dashboard.
 *
 * Like update-precheck.cjs this is pure CJS with zero project imports — it has
 * to run before tsx exists, so it cannot import anything tsx would transpile.
 *
 * FAIL-OPEN: any unexpected error → exit 0. A broken healer must never be the
 * reason the service won't boot; if deps really are missing, ExecStart will
 * fail immediately after with the real, legible error.
 *
 * NO-OP in the steady state: when the tsx entrypoint resolves, this exits in
 * about a millisecond without touching the filesystem.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT      = process.cwd();                                   // = WorkingDirectory
const PROBE     = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const STAMP     = path.join(ROOT, '.ensure-deps-attempt.json');
// A failed install costs ~2min. With RestartSec=3 an unguarded retry would burn
// ~20min of thrash across the restart budget, so back off instead of re-running.
const COOLDOWN_MS = parseInt(process.env.ENSURE_DEPS_COOLDOWN_MS || '300000', 10);
const TIMEOUT_MS  = parseInt(process.env.ENSURE_DEPS_TIMEOUT_MS  || '600000', 10);

function log(msg) { try { process.stderr.write(`[ensure-deps] ${msg}\n`); } catch (_) {} }

function install(args) {
  log(`running: npm ${args.join(' ')}`);
  execFileSync('npm', args, { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], timeout: TIMEOUT_MS });
}

try {
  if (process.env.ENSURE_DEPS_ENABLED === 'false') process.exit(0);   // kill switch

  // existsSync follows symlinks, so a dangling .bin/tsx link counts as missing —
  // which is what we want: systemd would fail to exec it just the same.
  if (fs.existsSync(PROBE)) {
    try { fs.unlinkSync(STAMP); } catch (_) {}                       // healthy → clear backoff
    process.exit(0);
  }

  let last = 0;
  try { last = JSON.parse(fs.readFileSync(STAMP, 'utf8')).at || 0; } catch (_) { last = 0; }
  const age = Date.now() - last;
  if (last && age < COOLDOWN_MS) {
    log(`deps still missing but an install was attempted ${Math.round(age / 1000)}s ago — backing off (cooldown ${Math.round(COOLDOWN_MS / 1000)}s)`);
    process.exit(0);
  }

  log(`${PROBE} missing — node_modules looks wiped; reinstalling before boot`);
  try { fs.writeFileSync(STAMP, JSON.stringify({ at: Date.now() })); } catch (_) {}

  // `npm ci` first: it honours package-lock.json exactly and leaves the tracked
  // lockfile untouched. Fall back to `install` only if the lock is unusable
  // (absent, or out of sync with package.json), which `ci` refuses outright.
  try {
    install(['ci', '--no-audit', '--no-fund']);
  } catch (_) {
    log('npm ci failed — falling back to npm install (this may rewrite package-lock.json)');
    install(['install', '--no-audit', '--no-fund']);
  }

  if (fs.existsSync(PROBE)) {
    log('dependencies restored — continuing boot');
    try { fs.unlinkSync(STAMP); } catch (_) {}
  } else {
    log('install completed but tsx entrypoint is still missing — letting ExecStart report the real error');
  }
} catch (err) {
  log(`fail-open: ${err && err.message ? err.message : String(err)}`);
}
process.exit(0);

#!/usr/bin/env node
/* Self-update boot canary — Layer A (spec 2026-07-15-github-self-update §9 C5).
 *
 * Runs as systemd ExecStartPre, BEFORE tsx transpiles/imports the app — so it
 * is the only place that can react to an import-time / syntax crash in a bad
 * pull (no in-process hook can observe those; tsx dies before our code runs).
 *
 * Pure CJS, zero project imports. FAIL-OPEN: any error → exit 0, never block a
 * normal boot. It is a no-op whenever no update marker is present (the dormant
 * / steady state), so it is safe to leave wired permanently.
 *
 * Marker lifecycle (written by src/system/self-update.ts on a successful apply):
 *   {phase:'restarting',attempts:0}  ← just applied, about to restart
 *   → this boot flips it to {phase:'verifying',attempts:1}
 *   → healthy boot: server.ts markBootHealthy() DELETES it
 *   → crashed boot: process dies, next boot re-enters here, attempts++
 *   → attempts >= MAX: `git reset --hard <fromSha>` + delete marker (auto-revert)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_ATTEMPTS = parseInt(process.env.UPDATE_CANARY_MAX_ATTEMPTS || '2', 10);
const ROOT = process.cwd();
const MARKER = path.join(ROOT, '.update-marker.json');

function log(msg) { try { process.stderr.write(`[update-precheck] ${msg}\n`); } catch (_) {} }

try {
  if (!fs.existsSync(MARKER)) process.exit(0); // dormant / steady state — no-op

  let m;
  try { m = JSON.parse(fs.readFileSync(MARKER, 'utf8')); }
  catch (_) { log('unreadable marker — ignoring'); process.exit(0); }

  if (!m || m.phase === 'ok') process.exit(0);

  if (m.phase === 'restarting') {
    m.phase = 'verifying';
    m.attempts = 1;
    fs.writeFileSync(MARKER, JSON.stringify(m, null, 2));
    log(`first post-update boot (attempt 1) toSha=${(m.toSha || '').slice(0, 8)}`);
    process.exit(0);
  }

  if (m.phase === 'verifying') {
    if ((m.attempts || 0) >= MAX_ATTEMPTS) {
      log(`boot failed ${m.attempts}x — auto-reverting to ${(m.fromSha || '').slice(0, 8)}`);
      try {
        if (m.fromSha) execFileSync('git', ['reset', '--hard', m.fromSha], { cwd: ROOT, stdio: 'ignore' });
      } catch (e) { log(`git reset failed: ${e.message}`); }
      try { fs.unlinkSync(MARKER); } catch (_) {}
      log('auto-revert complete — booting known-good code');
      process.exit(0);
    }
    m.attempts = (m.attempts || 0) + 1;
    fs.writeFileSync(MARKER, JSON.stringify(m, null, 2));
    log(`retrying post-update boot (attempt ${m.attempts}/${MAX_ATTEMPTS})`);
    process.exit(0);
  }

  process.exit(0);
} catch (e) {
  log(`unexpected error (ignored, boot continues): ${e && e.message}`);
  process.exit(0);
}

import fs from 'fs';
import path from 'path';

// ── Deploy-tree dependency guard ─────────────────────────────

// The deploy tree's node_modules is load-bearing for the whole fleet: systemd's
// ExecStart is `node_modules/.bin/tsx`, so wiping it fails every start with
// 203/EXEC, and all agent worktrees symlink node_modules at that same directory
// (see scripts/agent-worktree.sh). One `rm -rf node_modules` in /home/neuroclaw-v1
// therefore takes the dashboard down AND breaks every worktree at once — that is
// the 2026-08-28 06:31→07:10 outage. scripts/ensure-deps.cjs heals it at the next
// boot; this stops it being wiped in the first place.
//
// Deliberately narrow: deleting a workspace's OWN node_modules is normal agent
// work and stays allowed. Only paths that resolve onto the deploy tree's copy
// are refused, so this is a no-op for everything outside /home/neuroclaw-v1.

/** realpath when it resolves, plain resolve when the path does not exist yet. */
function realresolve(p: string): string {
  try { return fs.realpathSync(path.resolve(p)); }
  catch { return path.resolve(p); }
}

const RM_INVOCATION = /(?:^|[\s;&|(`])rm(?:[\s]|$)/;

/** Split a shell command into candidate path operands — crude on purpose: we
 *  only need enough to spot a node_modules operand, and over-matching here can
 *  only produce a refusal, never a silent deletion. */
function pathOperands(command: string): string[] {
  return command
    .split(/[\s;&|()`]+/)
    .map(t => t.replace(/^['"]+|['"]+$/g, ''))
    .filter(t => t && !t.startsWith('-'));
}

/** Returns a human-readable reason when `command` would delete the deploy
 *  tree's node_modules (directly, through a worktree symlink, or by removing an
 *  ancestor of it), else null. Exported for tests. */
export function isProtectedDepsWipe(command: string, cwd: string, appRoot: string = process.cwd()): string | null {
  if (!RM_INVOCATION.test(command)) return null;

  const protectedDir = realresolve(path.join(appRoot, 'node_modules'));

  for (const raw of pathOperands(command)) {
    // Trailing slash matters to rm on a symlink (it follows), but not to us:
    // both spellings are refused, so normalize it away.
    const operand = raw.replace(/\/+$/, '');
    if (!operand || !/node_modules|^[./~]|^\//.test(operand)) continue;

    const abs = path.isAbsolute(operand) ? operand : path.resolve(cwd, operand);
    const resolved = realresolve(abs);

    if (resolved === protectedDir) {
      return `'${raw}' resolves to the deploy tree's dependency directory (${protectedDir})`;
    }
    if (protectedDir.startsWith(resolved + path.sep)) {
      return `'${raw}' resolves to ${resolved}, an ancestor of the deploy tree's dependency directory (${protectedDir})`;
    }
    if (resolved.startsWith(protectedDir + path.sep)) {
      return `'${raw}' resolves inside the deploy tree's dependency directory (${protectedDir})`;
    }
  }
  return null;
}

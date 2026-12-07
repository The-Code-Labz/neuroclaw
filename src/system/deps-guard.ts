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
//
// Operands are scoped to the `rm` command they belong to. The first version
// scanned the whole command string, so `cd /home/neuroclaw-v1 && rm -rf /tmp/x`
// was refused because the *cd* argument looked like a delete target — a false
// positive on a command that deletes nothing in the tree. Scoping alone would
// have opened the mirror-image hole (`cd <deploy tree> && rm -rf node_modules`
// was only ever caught by that same accident), so `cd` is tracked below.

/** realpath when it resolves, plain resolve when the path does not exist yet. */
function realresolve(p: string): string {
  try { return fs.realpathSync(path.resolve(p)); }
  catch { return path.resolve(p); }
}

// The optional path prefix matters: `/bin/rm -rf node_modules` bypassed the
// original anchor entirely, because `rm` there is preceded by `/` rather than
// whitespace. The group must end in `/`, so a word that merely ends in "rm"
// (`npm run charm`, `./confirm`) still does not match.
const RM_INVOCATION = /(?:^|[\s;&|(`])(?:[\w.\-/]*\/)?rm(?:[\s]|$)/;

/** Operators that end one simple command and begin the next. Crude on purpose:
 *  we need command boundaries, not a real shell parser. */
const SEGMENT_SPLIT = /(?:\|\||&&|[;\n|&()`]|\$\()/;

/** Words that may precede the real command word without being it, so that
 *  `sudo rm …`, `xargs rm …` and `if …; then rm …; fi` are all still seen. */
const PREFIX_WORDS = new Set([
  'sudo', 'env', 'nohup', 'time', 'nice', 'ionice', 'command', 'exec', 'builtin',
  'xargs', 'then', 'else', 'elif', 'do', 'done', 'fi', '!', '{', '}',
]);

function tokenize(segment: string): string[] {
  return segment
    .split(/\s+/)
    .map(t => t.replace(/^['"]+|['"]+$/g, ''))
    .filter(Boolean);
}

/** The command word of one simple command plus its remaining tokens, skipping
 *  leading env assignments and wrapper words. */
function splitHead(tokens: string[]): { cmd: string; rest: string[] } {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; } // VAR=value prefix
    if (PREFIX_WORDS.has(t)) { i++; continue; }
    if (t.startsWith('-')) { i++; continue; }                  // flags to a wrapper
    break;
  }
  return { cmd: (tokens[i] ?? '').replace(/^.*\//, ''), rest: tokens.slice(i + 1) };
}

/** Why `resolved` is off-limits, or null when it is fine to delete. */
function verdict(raw: string, resolved: string, protectedDir: string): string | null {
  if (resolved === protectedDir) {
    return `'${raw}' resolves to the deploy tree's dependency directory (${protectedDir})`;
  }
  if (protectedDir.startsWith(resolved + path.sep)) {
    return `'${raw}' resolves to ${resolved}, an ancestor of the deploy tree's dependency directory (${protectedDir})`;
  }
  if (resolved.startsWith(protectedDir + path.sep)) {
    return `'${raw}' resolves inside the deploy tree's dependency directory (${protectedDir})`;
  }
  return null;
}

/** Returns a human-readable reason when `command` would delete the deploy
 *  tree's node_modules (directly, through a worktree symlink, or by removing an
 *  ancestor of it), else null. Exported for tests. */
export function isProtectedDepsWipe(command: string, cwd: string, appRoot: string = process.cwd()): string | null {
  if (!RM_INVOCATION.test(command)) return null;

  const protectedDir = realresolve(path.join(appRoot, 'node_modules'));

  // Where a relative operand lands. `cd` inside the command moves it; an
  // unexpandable `cd` target (`cd $DIR`, bare `cd`) means we no longer know, so
  // relative operands are then checked against the deploy tree as well — the
  // guard is fail-safe, and over-matching can only produce a refusal.
  let effectiveCwd = cwd;
  let cwdUncertain = false;

  for (const segment of command.split(SEGMENT_SPLIT)) {
    if (!segment || !segment.trim()) continue;
    const { cmd, rest } = splitHead(tokenize(segment));

    if (cmd === 'cd' || cmd === 'pushd') {
      const target = rest.find(t => !t.startsWith('-'));
      if (!target || /[$*?~]/.test(target)) {
        cwdUncertain = true;
      } else {
        effectiveCwd = path.isAbsolute(target) ? target : path.resolve(effectiveCwd, target);
        cwdUncertain = false;
      }
      continue;
    }

    if (cmd !== 'rm') continue;

    for (const rawToken of rest) {
      if (rawToken.startsWith('-')) continue; // flags, and the `--` terminator
      // Trailing slash matters to rm on a symlink (it follows), but not to us:
      // both spellings are refused, so normalize it away.
      const operand = rawToken.replace(/\/+$/, '');
      if (!operand) continue;

      if (path.isAbsolute(operand)) {
        const reason = verdict(rawToken, realresolve(operand), protectedDir);
        if (reason) return reason;
        continue;
      }
      for (const base of cwdUncertain ? [effectiveCwd, appRoot] : [effectiveCwd]) {
        const reason = verdict(rawToken, realresolve(path.resolve(base, operand)), protectedDir);
        if (reason) return reason;
      }
    }
  }
  return null;
}

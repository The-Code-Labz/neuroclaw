/** Relocate foreign git repositories that have been cloned inside the deploy tree.
 *
 *  A top-level directory in /home/neuroclaw-v1 with its own .git is, by
 *  definition, another project living in the deploy tree — NeuroClaw
 *  legitimately has zero. Catching them on the 5-minute tick means the mistake
 *  surfaces minutes after the clone rather than when someone resets the deploy
 *  tree onto it and takes the dashboard down. */

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

import { logger } from '../utils/logger';

const execFileAsync = promisify(execFile);

export const EXTERNAL_ROOT = '/home/nclaw-external';

/** Resolve the real git binary. scripts/git-shim/git execs nc-git.sh, which
 *  takes the checkout lock — never let that happen from a background sweep. */
const REAL_GIT = '/usr/bin/git';

/** A .git *file* (rather than directory) means a worktree or submodule. If it
 *  points back into this repo's own git dir it is one of our agent worktrees,
 *  which must never be relocated. */
function isOwnWorktree(gitPath: string, root: string): boolean {
  try {
    if (fs.statSync(gitPath).isDirectory()) return false;
    const body = fs.readFileSync(gitPath, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(body);
    if (!m) return false;
    return path.resolve(m[1].trim()).startsWith(path.resolve(root, '.git'));
  } catch {
    return false;
  }
}

/** Pick a non-colliding destination: name, name-2, name-3, … */
function freeDestination(external: string, name: string): string {
  let dest = path.join(external, name);
  let n = 2;
  while (fs.existsSync(dest)) dest = path.join(external, `${name}-${n++}`);
  return dest;
}

/** Sweep `root`, relocating nested repos into `external`. Returns the count. */
export async function sweepNestedReposIn(root: string, external: string): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }

  fs.mkdirSync(external, { recursive: true });
  let moved = 0;

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '.git') continue;

    const dir = path.join(root, entry.name);
    const gitPath = path.join(dir, '.git');
    if (!fs.existsSync(gitPath)) continue;
    if (isOwnWorktree(gitPath, root)) continue;

    // Clear a 160000 gitlink first. Moving the files while the outer index
    // still holds the entry leaves a dangling submodule reference that
    // resurfaces as index corruption for the next unrelated agent — exactly
    // the huashu-design failure from the 2026-07-28 recovery. If a gitlink
    // is confirmed present but we fail to clear it (e.g. a concurrent
    // nc-git.sh operation holding .git/index.lock), we must NOT relocate on
    // this tick — that would reproduce the exact corruption this task exists
    // to prevent. Only a *confirmed, uncleared* gitlink blocks the move; if
    // we can't even determine whether one exists (ls-files itself failing),
    // that's not evidence of a real gitlink, so fall through as before.
    let skipRelocate = false;
    try {
      const { stdout } = await execFileAsync(REAL_GIT, ['-C', root, 'ls-files', '-s', '--', entry.name]);
      if (stdout.startsWith('160000 ')) {
        try {
          // -f: a gitlink that was only `git add`-ed (never committed) has
          // "staged content different from HEAD" by git's own accounting —
          // plain `rm --cached` refuses it. That's exactly the state we
          // expect to find here (caught minutes after the accidental `git
          // add`), so forcing is the deliberate, intended outcome, not data
          // loss.
          await execFileAsync(REAL_GIT, ['-C', root, 'rm', '--cached', '-f', '-q', '--', entry.name]);
          logger.warn('nested-repo-sweep: cleared gitlink from index', { path: entry.name });
        } catch (err) {
          logger.error('nested-repo-sweep: failed to clear a confirmed gitlink — skipping relocation this tick, will retry next tick', {
            path: entry.name, error: (err as Error).message,
          });
          skipRelocate = true;
        }
      }
    } catch (err) {
      logger.warn('nested-repo-sweep: gitlink check failed', {
        path: entry.name, error: (err as Error).message,
      });
    }

    if (skipRelocate) continue;

    const dest = freeDestination(external, entry.name);
    try {
      fs.renameSync(dir, dest);   // same filesystem → atomic
      moved++;
      logger.warn('nested-repo-sweep: relocated a foreign repo out of the deploy tree', {
        from: dir, to: dest,
      });
    } catch (err) {
      logger.error('nested-repo-sweep: relocation failed', {
        from: dir, to: dest, error: (err as Error).message,
      });
    }
  }

  return moved;
}

/** Production entry point: sweep the deploy tree into /home/nclaw-external. */
export async function sweepNestedRepos(): Promise<number> {
  return sweepNestedReposIn(process.cwd(), EXTERNAL_ROOT);
}

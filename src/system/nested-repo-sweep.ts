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

    // Ask the index what this directory IS before touching it.
    //
    // A directory THIS repo tracks normally (mode 100644 files) that happens
    // to acquire a nested .git — someone runs `git init` inside
    // pydantic-agents/ — is not a foreign clone, it is part of the checkout.
    // Relocating it deletes tracked source out of the working tree (`git
    // status` then shows every file as `D`) and, on the live box, drags a
    // running process's .venv out from under it. Only two index states permit
    // a move: no entries at all (untracked → genuinely foreign), or exactly
    // one 160000 gitlink (an accidentally `git add`-ed nested clone).
    let indexEntries: string[];
    try {
      const { stdout } = await execFileAsync(REAL_GIT, ['-C', root, 'ls-files', '-s', '--', entry.name]);
      indexEntries = stdout.split('\n').map(l => l.trim()).filter(Boolean);
    } catch (err) {
      // Unknown is not the same as empty. Without an answer we cannot tell a
      // foreign clone from our own tracked tree, and the destructive default
      // is the one that loses data — so stand down for this tick.
      logger.error('nested-repo-sweep: could not read the index for a candidate — skipping relocation this tick', {
        path: entry.name, error: (err as Error).message,
      });
      continue;
    }

    const isLoneGitlink = indexEntries.length === 1 && indexEntries[0].startsWith('160000 ');
    if (indexEntries.length > 0 && !isLoneGitlink) {
      logger.error('nested-repo-sweep: REFUSING to relocate a directory this repository tracks — a nested .git appeared inside our own checkout; remove the nested .git instead', {
        path: entry.name,
        trackedEntries: indexEntries.length,
        sample: indexEntries.slice(0, 3),
      });
      continue;
    }

    // Clear the 160000 gitlink first. Moving the files while the outer index
    // still holds the entry leaves a dangling submodule reference that
    // resurfaces as index corruption for the next unrelated agent — exactly
    // the huashu-design failure from the 2026-07-28 recovery. If we fail to
    // clear it (e.g. a concurrent nc-git.sh operation holding
    // .git/index.lock), we must NOT relocate on this tick — that would
    // reproduce the exact corruption this task exists to prevent.
    if (isLoneGitlink) {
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
        continue;
      }
    }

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

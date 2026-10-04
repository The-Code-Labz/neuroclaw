// Per-agent workspace scoping.
//
// Single source of truth for where an agent's file output lands. We relocate the
// *default home* of the in-process exec tools (bash_run, fs_*, run_skill_script,
// broker /exec) from the repo root into a scoped, ephemeral directory keyed by
// session + agent: `<WORKSPACE_ROOT>/<sessionId>/<agentId>/`.
//
// This is workspace SCOPING, not OS/container isolation. The `EXEC_ROOT`
// boundary (checkFsBoundary) still governs what an agent may touch; here we only
// change where relative paths and the default cwd resolve to, so generated files
// stop crowding the repo root and storage stays organized + sweepable. Agents
// can still READ the repo via absolute paths (shared-read model).
//
// Design spec: docs/superpowers/specs/2026-06-02-agent-workspace-scoping-design.md

import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getSessionById, evictSessionUploadsBySession, pruneEvictedSessionUploads } from '../db';

/** Restrict an id to a safe path segment. Prevents `../` traversal and unsafe
 *  characters via crafted session/agent ids. Empty → the supplied fallback. */
export function sanitizeId(id: string | null | undefined, fallback: string): string {
  const raw = (id ?? '').trim();
  const safe = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')  // collapse anything unsafe
    .replace(/^[.]+/, '_')              // never a leading-dot segment ('.', '..')
    .slice(0, 128);
  return safe || fallback;
}

// HARD RULE: agent scratch must NEVER live inside the deploy tree.
//
// The deploy tree is a git checkout that agents also edit, and a workspace root
// inside it puts every generated file in the blast radius of a deploy-time
// `git clean -fdx` / `reset --hard`, while permanently polluting `git status`
// (which is what deploy-clobber detection reads). A relative default like
// `./workspaces` silently resolves *into* the repo, so the safe path has to be
// enforced here rather than trusted to configuration.
//
// If the configured root lands inside the app tree we refuse it and relocate to
// a sibling directory, loudly. Fail-safe (relocate + log), not fail-closed
// (throw), so a misconfigured deployment still boots.
let rootCache: { input: string; resolved: string } | null = null;
let warnedInTree = false;

/** Absolute workspace root, resolved against cwd and forced outside the deploy
 *  tree. Set `WORKSPACE_ROOT` to an absolute path outside the app directory. */
export function workspaceRoot(): string {
  const input = config.workspace.root;
  if (rootCache && rootCache.input === input) return rootCache.resolved;

  const configured = path.resolve(input);
  const appRoot    = path.resolve(process.cwd());
  const inAppTree  = configured === appRoot || configured.startsWith(appRoot + path.sep);

  let resolved = configured;
  // Only override for an actual source checkout — a packaged install may
  // legitimately keep its data dir beside the binary.
  if (inAppTree && fs.existsSync(path.join(appRoot, '.git'))) {
    resolved = path.join(path.dirname(appRoot), `${path.basename(appRoot)}-workspaces`);
    if (!warnedInTree) {
      warnedInTree = true;
      logger.error('workspace: root is inside the deploy tree — relocated', {
        configured, appRoot, relocatedTo: resolved,
        fix: 'set WORKSPACE_ROOT to an absolute path outside the app directory',
      });
    }
  }

  rootCache = { input, resolved };
  return resolved;
}

// Persistent sandbox buckets — direct children of the workspace root that the
// orphan/TTL sweep NEVER reaps. `_shared` is the sessionless scratch bucket (was
// already orphan-exempt; now TTL-exempt too, matching its documented "persistent
// scratch" intent). `_persistent` is an explicit home for long-lived files that
// live in the agent sandbox by design (e.g. relocated out of the repo root).
// Both survive restarts and the 5-minute cleanup tick. See persistentDir().
const PERSISTENT_BUCKETS = new Set(['_shared', '_persistent']);

/** Absolute path to a persistent sandbox bucket that the sweep never reaps,
 *  optionally a sanitized sub-path within it. Created on demand; mirrors the
 *  resolveWorkspace fallbacks (tmpdir on mkdir failure). Defaults to the
 *  `_persistent` bucket. */
export function persistentDir(sub?: string): string {
  const leaf = sub ? sanitizeId(sub, 'misc') : '';
  const dir = path.join(workspaceRoot(), '_persistent', leaf);
  if (tryMkdir(dir)) return dir;
  const tmp = path.join(os.tmpdir(), 'neuroclaw-workspaces', '_persistent', leaf);
  if (tryMkdir(tmp)) return tmp;
  return os.tmpdir();
}

function tryMkdir(dir: string): boolean {
  try { fs.mkdirSync(dir, { recursive: true }); return true; }
  catch (err) {
    logger.warn('workspace: mkdir failed', { dir, error: (err as Error).message });
    return false;
  }
}

// ── Deploy-tree workspace redirects ──────────────────────────────────────────
//
// resolveAgentPath() lets ABSOLUTE paths through unchanged — deliberately, since
// agents legitimately edit `<repo>/src` (shared-read model). And bash_run only
// resolves `cwd`: a shell redirect or a generated script writes whatever
// absolute path it constructed, never passing through resolveAgentPath at all.
//
// So an agent that builds `<deployTree>/_shared/<project>` pollutes the repo,
// and NO code-level path rewrite can cover the shell case. The only universal
// defense is at the filesystem layer: keep the workspace-ish names inside the
// deploy tree as SYMLINKS into the real workspace root.
//
// Verified 2026-08-05: a write to `<deployTree>/_shared/x` landed physically at
// `<workspaceRoot>/_shared/x` with `git status` clean. The symlink is
// LOAD-BEARING, not a migration artifact — deleting it silently re-opens the
// hole. ensureWorkspaceRedirects() re-creates it at boot so a cleanup pass
// (human or agent) can't leave the tree unprotected.
const REDIRECT_NAMES = ['workspaces', '_shared', '_persistent'] as const;

/** Where a deploy-tree redirect should point. `workspaces` mirrors the root
 *  itself; the persistent buckets mirror their directory inside it. */
function redirectTarget(name: string): string {
  return name === 'workspaces' ? workspaceRoot() : path.join(workspaceRoot(), name);
}

/** Rewrite an absolute path that points into a deploy-tree redirect
 *  (`<repo>/_shared/foo`) to its real workspace location. Idempotent, and a
 *  no-op for every other path — agents keep full absolute access to the repo.
 *  Belt-and-braces for the in-process tool paths, so correctness doesn't depend
 *  solely on the symlink surviving. */
export function normalizeWorkspacePath(abs: string): string {
  if (!config.workspace.enabled) return abs;
  const appRoot = path.resolve(process.cwd());
  for (const name of REDIRECT_NAMES) {
    const prefix = path.join(appRoot, name);
    if (abs === prefix) return redirectTarget(name);
    if (abs.startsWith(prefix + path.sep)) {
      return path.join(redirectTarget(name), abs.slice(prefix.length + 1));
    }
  }
  return abs;
}

/** Ensure the deploy-tree redirects exist and point at the real workspace root.
 *  Fail-safe: a REAL directory sitting where a redirect belongs is reported
 *  loudly and left ALONE — relocating data at boot could race a live process,
 *  and work has already been lost that way. */
export function ensureWorkspaceRedirects(): void {
  if (!config.workspace.enabled) return;
  const appRoot = path.resolve(process.cwd());
  // Source checkout only — a packaged install shouldn't sprout symlinks.
  if (!fs.existsSync(path.join(appRoot, '.git'))) return;

  for (const name of REDIRECT_NAMES) {
    const link   = path.join(appRoot, name);
    const target = redirectTarget(name);
    try {
      if (!tryMkdir(target)) continue;   // never symlink to a nonexistent target

      let st: fs.Stats | null = null;
      try { st = fs.lstatSync(link); } catch { st = null; }

      if (!st) {
        fs.symlinkSync(target, link);
        logger.warn('workspace: recreated deploy-tree redirect', { link, target });
        continue;
      }

      if (st.isSymbolicLink()) {
        const current = path.resolve(appRoot, fs.readlinkSync(link));
        if (current === target) continue;  // already correct — the common case
        fs.unlinkSync(link);
        fs.symlinkSync(target, link);
        logger.warn('workspace: repointed deploy-tree redirect', { link, was: current, target });
        continue;
      }

      logger.error('workspace: deploy-tree redirect is a REAL path — agent writes will pollute the repo', {
        link, target,
        fix: `move its contents into ${target}, remove ${link}, then restart`,
      });
    } catch (err) {
      logger.error('workspace: could not ensure deploy-tree redirect', {
        link, target, error: (err as Error).message,
      });
    }
  }
}

/**
 * Resolve the scoped working directory for (session, agent), creating it on
 * demand. NEVER returns the repo root:
 *   - missing sessionId → the `_shared` session bucket
 *   - missing agentId   → the `_system` agent bucket
 *   - mkdir failure     → an os.tmpdir()-based workspace (last resort: tmpdir)
 */
export function resolveWorkspace(
  sessionId: string | null | undefined,
  agentId: string | null | undefined,
): string {
  const ses   = sanitizeId(sessionId, '_shared');
  const agent = sanitizeId(agentId, '_system');
  const dir   = path.join(workspaceRoot(), ses, agent);
  if (tryMkdir(dir)) return dir;

  // Fallback: a tmpdir-based workspace. Still scoped, still never the repo root.
  const tmp = path.join(os.tmpdir(), 'neuroclaw-workspaces', ses, agent);
  if (tryMkdir(tmp)) return tmp;
  return os.tmpdir();
}

/** Inject the resolved workspace dir into a child-process env so scripts can
 *  reference it explicitly (e.g. write to `$WORKSPACE_DIR/out.png`). */
export function workspaceEnv(dir: string): Record<string, string> {
  return { WORKSPACE_DIR: dir };
}

/** Session-shared inbound-uploads dir: `<root>/<sessionId>/_uploads/`. Created on
 *  demand; never the repo root (same fallbacks as resolveWorkspace). `_uploads`
 *  is a reserved session segment — real agent ids are UUIDs and never collide. */
export function sessionUploadsDir(sessionId: string | null | undefined): string {
  const ses = sanitizeId(sessionId, '_shared');
  const dir = path.join(workspaceRoot(), ses, '_uploads');
  if (tryMkdir(dir)) return dir;
  const tmp = path.join(os.tmpdir(), 'neuroclaw-workspaces', ses, '_uploads');
  if (tryMkdir(tmp)) return tmp;
  return os.tmpdir();
}

// ── Cleanup / lifecycle ──────────────────────────────────────────────────────

/** Remove a single session's workspace subtree (all its agents). Best-effort. */
export async function cleanupSession(sessionId: string): Promise<void> {
  const ses = sanitizeId(sessionId, '');
  if (!ses || PERSISTENT_BUCKETS.has(ses)) return;  // never blow away a persistent bucket
  const dir = path.join(workspaceRoot(), ses);
  try {
    await fsp.rm(dir, { recursive: true, force: true });
    // Evict, don't delete: the bytes are gone but the manifest row still carries
    // the content hash and the derived work (vision description / transcript /
    // parsed markdown), so a later re-upload of the same file reattaches to it
    // instead of paying to re-derive. Rows are pruned on their own longer clock.
    try { evictSessionUploadsBySession(sessionId); } catch { /* non-fatal */ }
    logger.debug('workspace: cleaned session workspace', { sessionId, dir });
  } catch (err) {
    logger.warn('workspace: cleanupSession failed', { sessionId, error: (err as Error).message });
  }
}

/**
 * Remove session-workspace dirs whose session no longer exists in the DB, or
 * whose mtime exceeds the TTL. Persistent buckets (`_shared`, `_persistent`) are
 * never reaped — neither for "no session" nor by TTL. Capped per run; returns
 * the count removed.
 */
export async function sweepOrphans(opts?: { maxPerRun?: number }): Promise<number> {
  const root = workspaceRoot();
  const max  = opts?.maxPerRun ?? config.workspace.sweepMaxPerRun;
  const ttlMs = Math.max(0, config.workspace.ttlHours) * 60 * 60 * 1000;
  const cutoff = ttlMs > 0 ? Date.now() - ttlMs : 0;

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return 0;  // root doesn't exist yet — nothing to sweep
  }

  let removed = 0;
  for (const ent of entries) {
    if (removed >= max) break;
    if (!ent.isDirectory()) continue;
    if (PERSISTENT_BUCKETS.has(ent.name)) continue;  // never reap persistent buckets
    const sesDir = path.join(root, ent.name);

    let aged = false;
    if (cutoff > 0) {
      try { aged = (await fsp.stat(sesDir)).mtimeMs < cutoff; }
      catch { continue; }
    }

    const orphaned = !getSessionById(ent.name);

    if (orphaned || aged) {
      try {
        await fsp.rm(sesDir, { recursive: true, force: true });
        try { evictSessionUploadsBySession(ent.name); } catch { /* non-fatal */ }
        removed++;
      } catch (err) {
        logger.warn('workspace: sweepOrphans rm failed', { dir: sesDir, error: (err as Error).message });
      }
    }
  }
  if (removed > 0) logger.info('workspace: swept orphaned/aged session workspaces', { removed });
  return removed;
}

// ── Uploads bounding ─────────────────────────────────────────────────────────
//
// Generated media in uploads/ (chat images, TTS audio, rendered PDFs, doc disk
// mirrors) is written directly by tools and is NOT row-tracked, so it grows
// unbounded. We age it out by mtime, capped per run. Deliverables and UI assets
// (agent-files/, avatars/, images/) are intentionally NEVER auto-deleted.

const UPLOADS_ROOT = path.resolve(process.cwd(), 'uploads');
const UPLOADS_SWEEP_CATEGORIES = ['chat', 'carbone_renders', 'docs'];

async function sweepDirByAge(dir: string, cutoff: number, budget: number): Promise<number> {
  let removed = 0;
  let entries: fs.Dirent[];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch { return 0; }

  for (const ent of entries) {
    if (removed >= budget) break;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      removed += await sweepDirByAge(full, cutoff, budget - removed);
      // Drop the directory if it's now empty.
      try {
        if ((await fsp.readdir(full)).length === 0) await fsp.rmdir(full);
      } catch { /* not empty / race — leave it */ }
      continue;
    }
    try {
      if ((await fsp.stat(full)).mtimeMs < cutoff) {
        await fsp.rm(full, { force: true });
        removed++;
      }
    } catch { /* vanished mid-sweep — fine */ }
  }
  return removed;
}

/** Age-based TTL sweep over the ephemeral uploads categories. Returns files removed. */
export async function sweepUploads(opts?: { maxPerRun?: number }): Promise<number> {
  if (!config.workspace.uploadsSweepEnabled) return 0;
  const ttlMs = Math.max(0, config.workspace.uploadsTtlHours) * 60 * 60 * 1000;
  if (ttlMs <= 0) return 0;  // 0 = disabled
  const cutoff = Date.now() - ttlMs;
  const max = opts?.maxPerRun ?? config.workspace.sweepMaxPerRun;

  let removed = 0;
  for (const cat of UPLOADS_SWEEP_CATEGORIES) {
    if (removed >= max) break;
    removed += await sweepDirByAge(path.join(UPLOADS_ROOT, cat), cutoff, max - removed);
  }
  if (removed > 0) logger.info('workspace: swept aged uploads', { removed, ttlHours: config.workspace.uploadsTtlHours });
  return removed;
}

/**
 * Final prune for upload-manifest rows whose bytes were evicted longer ago than
 * UPLOADS_MANIFEST_RETENTION_DAYS. Without this the eviction change would trade a
 * bounded table for an unbounded one — rows are small, but "small and forever" is
 * how the memory index reached 80k rows. Returns rows pruned.
 */
export function pruneUploadManifest(opts?: { maxPerRun?: number }): number {
  const days = Math.max(0, config.uploads.manifestRetentionDays);
  // 0 means "prune as soon as the bytes are gone" — cutoff = now, so every
  // evicted row qualifies. Guard against a negative/NaN env value collapsing
  // into a cutoff in the future that would delete live rows.
  const cutoff = Number.isFinite(days) ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;
  if (!Number.isFinite(cutoff)) return 0;
  try {
    const pruned = pruneEvictedSessionUploads(cutoff, opts?.maxPerRun ?? config.workspace.sweepMaxPerRun);
    if (pruned > 0) logger.info('workspace: pruned evicted upload manifest rows', { pruned, retentionDays: days });
    return pruned;
  } catch (err) {
    logger.warn('workspace: pruneUploadManifest failed', { error: (err as Error).message });
    return 0;
  }
}

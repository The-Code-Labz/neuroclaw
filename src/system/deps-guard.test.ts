// Self-contained tests for the deploy-tree dependency guard. Run with:
//   npx tsx --test src/system/deps-guard.test.ts

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isProtectedDepsWipe } from './deps-guard';

// A throwaway stand-in for the real deploy tree, so the tests never depend on
// (or touch) /home/neuroclaw-v1.
let root = '';        // fake deploy tree
let worktree = '';    // fake agent worktree, node_modules symlinked at root's
let workspace = '';   // unrelated agent workspace with its own node_modules

before(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-guard-'));
  root = path.join(base, 'neuroclaw-v1');
  worktree = path.join(base, 'worktrees', 'some-task');
  workspace = path.join(base, 'workspaces', 'agent-1');
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(worktree, 'node_modules'));
  fs.mkdirSync(path.join(workspace, 'node_modules'), { recursive: true });
});

after(() => {
  try { fs.rmSync(path.dirname(root), { recursive: true, force: true }); } catch {}
});

// ── Refused ──────────────────────────────────────────────────────────────────

test('relative wipe from the deploy tree is refused', () => {
  assert.ok(isProtectedDepsWipe('rm -rf node_modules', root, root));
});

test('trailing slash (the spelling that follows a symlink) is refused', () => {
  assert.ok(isProtectedDepsWipe('rm -rf node_modules/', root, root));
});

test('absolute path to the deploy tree deps is refused from any cwd', () => {
  assert.ok(isProtectedDepsWipe(`rm -rf ${root}/node_modules`, '/tmp', root));
});

test('wiping only the contents is refused', () => {
  assert.ok(isProtectedDepsWipe('rm -rf node_modules/.bin', root, root));
});

test('a worktree symlink pointing at the deploy tree deps is refused', () => {
  assert.ok(isProtectedDepsWipe('rm -rf node_modules', worktree, root));
});

test('removing an ancestor of the deps directory is refused', () => {
  assert.ok(isProtectedDepsWipe(`rm -rf ${root}`, '/tmp', root));
});

test('guard fires when rm is not the first word of the command', () => {
  assert.ok(isProtectedDepsWipe('npm cache clean --force && rm -rf node_modules', root, root));
});

test('refusal message names the resolved directory', () => {
  const reason = isProtectedDepsWipe('rm -rf node_modules', root, root);
  assert.match(String(reason), /node_modules/);
});

// ── Allowed ──────────────────────────────────────────────────────────────────

test("an agent workspace's own node_modules is still deletable", () => {
  assert.equal(isProtectedDepsWipe('rm -rf node_modules', workspace, root), null);
});

test('deleting other things inside the deploy tree is unaffected', () => {
  assert.equal(isProtectedDepsWipe('rm -rf dist', root, root), null);
  assert.equal(isProtectedDepsWipe('rm -f /tmp/scratch.log', root, root), null);
});

test('non-rm commands that merely mention node_modules are unaffected', () => {
  assert.equal(isProtectedDepsWipe('ls -la node_modules', root, root), null);
  assert.equal(isProtectedDepsWipe('npm ci', root, root), null);
  assert.equal(isProtectedDepsWipe('grep -r foo node_modules/pkg', root, root), null);
});

test('a command whose name merely ends in rm is not treated as rm', () => {
  assert.equal(isProtectedDepsWipe('npm run charm node_modules', root, root), null);
});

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

// ── Operand scoping (2026-11-27 false-positive fix) ──────────────────────────
// The first version scanned every token in the command, so any command that
// merely MENTIONED the deploy tree was refused even when its rm target was
// somewhere else entirely. Operands now belong to the rm that owns them.

test('a cd into the deploy tree does not make an unrelated rm a wipe', () => {
  assert.equal(isProtectedDepsWipe(`cd ${root} && rm -rf /tmp/unrelated-scratch`, '/tmp', root), null);
  assert.equal(isProtectedDepsWipe(`cd ${root} && rm -rf dist`, '/tmp', root), null);
  assert.equal(isProtectedDepsWipe(`cd ${root}/src && rm -f /tmp/a.log`, '/tmp', root), null);
});

test('naming the deploy tree as a non-rm argument is not a wipe', () => {
  assert.equal(isProtectedDepsWipe(`tar -czf /tmp/a.tgz ${root}/src && rm -f /tmp/a.tgz`, '/tmp', root), null);
  assert.equal(isProtectedDepsWipe(`cp -r ${root}/node_modules /tmp/backup && rm -rf /tmp/backup`, '/tmp', root), null);
});

// The mirror image of the fix above: scoping operands to the rm would have
// opened this hole, because `cd <tree> && rm -rf node_modules` was previously
// caught only as a side effect of the cd argument being scanned. The guard
// tracks cd so the relative operand still resolves onto the deploy tree.
test('cd into the deploy tree then wiping relative deps is still refused', () => {
  assert.ok(isProtectedDepsWipe(`cd ${root} && rm -rf node_modules`, '/tmp', root));
  assert.ok(isProtectedDepsWipe(`cd ${root} && rm -rf ./node_modules/`, '/tmp', root));
  assert.ok(isProtectedDepsWipe(`cd ${root}/src && rm -rf ../node_modules`, '/tmp', root));
  assert.ok(isProtectedDepsWipe(`cd ${worktree} && rm -rf node_modules`, '/tmp', root));
});

test('an unexpandable cd target makes relative operands fail closed', () => {
  // We can no longer prove where `node_modules` lands, so it is refused.
  assert.ok(isProtectedDepsWipe('cd $SOME_DIR && rm -rf node_modules', '/tmp', root));
  assert.ok(isProtectedDepsWipe('cd && rm -rf node_modules', '/tmp', root));
  // An absolute operand is unaffected by the unknown cwd and stays allowed.
  assert.equal(isProtectedDepsWipe('cd $SOME_DIR && rm -rf /tmp/scratch', '/tmp', root), null);
});

test('rm reached through a wrapper or shell keyword is still seen', () => {
  assert.ok(isProtectedDepsWipe('sudo rm -rf node_modules', root, root));
  assert.ok(isProtectedDepsWipe('FOO=bar rm -rf node_modules', root, root));
  assert.ok(isProtectedDepsWipe('if true; then rm -rf node_modules; fi', root, root));
  assert.ok(isProtectedDepsWipe('/bin/rm -rf node_modules', root, root));
  assert.ok(isProtectedDepsWipe('find . -name x | xargs rm -rf node_modules', root, root));
});

test('the -- operand terminator is not mistaken for a path', () => {
  assert.ok(isProtectedDepsWipe('rm -rf -- node_modules', root, root));
  assert.equal(isProtectedDepsWipe('rm -rf -- dist', root, root), null);
});

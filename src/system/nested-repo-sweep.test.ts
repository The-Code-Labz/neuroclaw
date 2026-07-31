import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

import { sweepNestedReposIn } from './nested-repo-sweep';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', cwd, ...args], { encoding: 'utf8' });

function mkRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
  git(dir, 'add', 'f.txt');
  git(dir, 'commit', '-qm', 'init');
}

describe('sweepNestedRepos', () => {
  let root: string, external: string;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-root-'));
    external = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-ext-'));
    mkRepo(root);
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  });

  it('relocates a nested clone out of the tree', async () => {
    const nested = path.join(root, 'someproject');
    mkRepo(nested);

    const moved = await sweepNestedReposIn(root, external);

    assert.equal(moved, 1);
    assert.equal(fs.existsSync(nested), false, 'nested dir should be gone');
    assert.equal(fs.existsSync(path.join(external, 'someproject', '.git')), true);
  });

  it('clears a 160000 gitlink from the outer index when one exists', async () => {
    const nested = path.join(root, 'linked');
    mkRepo(nested);
    git(root, 'add', 'linked');
    assert.match(git(root, 'ls-files', '-s', 'linked'), /^160000 /,
      'precondition: gitlink staged');

    await sweepNestedReposIn(root, external);

    assert.equal(git(root, 'ls-files', '-s', 'linked').trim(), '',
      'gitlink entry must be removed from the index');
  });

  it('leaves ordinary directories alone', async () => {
    const plain = path.join(root, 'plaindir');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, 'a.txt'), 'a');

    await sweepNestedReposIn(root, external);

    assert.equal(fs.existsSync(plain), true);
  });

  it('does not collide when the destination name is taken', async () => {
    fs.mkdirSync(path.join(external, 'dup'), { recursive: true });
    const nested = path.join(root, 'dup');
    mkRepo(nested);

    await sweepNestedReposIn(root, external);

    assert.equal(fs.existsSync(nested), false);
    const entries = fs.readdirSync(external).filter(e => e.startsWith('dup'));
    assert.ok(entries.length >= 2, `expected a suffixed dir, got ${entries.join(',')}`);
  });

  it('does not relocate a directory this repo tracks that gains a nested .git', async () => {
    // The live shape: /home/neuroclaw-v1/pydantic-agents is tracked normally
    // (mode 100644 files) AND has a running process from its .venv. Someone
    // runs `git init` inside it and the old sweep — which only looked for a
    // 160000 gitlink — renamed it out of the tree, leaving every file showing
    // as `D` in `git status`.
    const tracked = path.join(root, 'pydantic-agents');
    fs.mkdirSync(tracked, { recursive: true });
    fs.writeFileSync(path.join(tracked, 'app.py'), 'print("hi")\n');
    git(root, 'add', 'pydantic-agents/app.py');
    git(root, 'commit', '-qm', 'add pydantic-agents');
    assert.match(git(root, 'ls-files', '-s', 'pydantic-agents'), /^100644 /,
      'precondition: tracked as ordinary files, not a gitlink');

    // …and now it acquires its own .git.
    git(tracked, 'init', '-q', '-b', 'main');

    const moved = await sweepNestedReposIn(root, external);

    assert.equal(moved, 0, 'a tracked directory must never count as relocated');
    assert.equal(fs.existsSync(tracked), true, 'tracked directory must stay in place');
    assert.equal(fs.existsSync(path.join(tracked, 'app.py')), true,
      'the tracked file must still be there');
    assert.equal(fs.existsSync(path.join(external, 'pydantic-agents')), false);
    assert.equal(git(root, 'status', '--porcelain', '--', 'pydantic-agents/app.py').trim(), '',
      'the tracked file must not show as deleted');
  });

  it('does not relocate when clearing a confirmed gitlink fails', async () => {
    const nested = path.join(root, 'stuck');
    mkRepo(nested);
    git(root, 'add', 'stuck');
    assert.match(git(root, 'ls-files', '-s', 'stuck'), /^160000 /,
      'precondition: gitlink staged');

    // Force `git rm --cached` to fail deterministically by holding the
    // index lock the way a concurrent nc-git.sh operation would. `ls-files`
    // is read-only and still succeeds with the lock present, but `rm
    // --cached` needs to write the index and fails — this is the real-world
    // trigger the reviewer called out, not a synthetic stand-in for it.
    const lockPath = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lockPath, '');
    try {
      const moved = await sweepNestedReposIn(root, external);

      assert.equal(moved, 0, 'the stuck entry must not count as relocated');
      assert.equal(fs.existsSync(nested), true, 'nested dir must stay in place');
      assert.equal(fs.existsSync(path.join(external, 'stuck')), false);
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  });
});

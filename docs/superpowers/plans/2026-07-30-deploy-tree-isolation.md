# Deploy-Tree Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make it structurally impossible for a foreign repository to become `refs/heads/main` in the deploy tree, and make a refused write a true no-op that leaves the service running.

**Architecture:** Four independent layers. A lineage-anchor check in the `reference-transaction` hook refuses any `main` value not descended from this repo's root commit, running before — and never gated by — the existing lock/enforce logic. A `$PPID`-keyed marker lets the `aborted` phase restore the working tree that `git reset --hard` has already overwritten. A 5-minute sweep relocates nested foreign clones out of the deploy tree. A helper script makes `/home/nclaw-external/` the easy default for non-NeuroClaw work.

**Tech Stack:** Bash (git hooks, `scripts/hooks/`), TypeScript (Node, `src/system/`), git plumbing (`merge-base --is-ancestor`, `read-tree --reset -u`).

**Spec:** `docs/superpowers/specs/2026-07-30-deploy-tree-isolation-design.md`

## Global Constraints

- Target repo root is `/home/neuroclaw-v1`, overridable in the hook via `NC_GIT_REPO_ROOT` (already the existing convention — tests rely on it).
- The NeuroClaw root commit is `c928eb6ef07cb002b75a8a2e9bab615b945f70a9`. It is the sole `--max-parents=0` commit reachable from `main`.
- **Never invoke bare `git` from a hook.** `scripts/git-shim/git` is a PATH shim that `exec`s `nc-git.sh`, which holds an `flock` on `.git/nc-checkout.lock` for the whole wrapped invocation — including hook subprocesses. Always resolve the real binary:
  ```bash
  REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
  [ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git
  ```
  `NC_GIT_REAL_GIT` is defined at `scripts/nc-git.sh:40` but **not exported**, so it cannot be inherited.
- `scripts/hooks/reference-transaction` runs under `set -euo pipefail`. A bare `cmd && var=1` as the last statement of a list **will exit the hook** when `cmd` fails. Always use an explicit `if cmd; then var=1; fi`.
- Hooks are edited in `scripts/hooks/` (tracked) and deployed with `scripts/install-git-hooks.sh`, which copies into the shared `--git-common-dir` hooks directory. Editing `.git/hooks/*` directly is wrong — it is overwritten on next install.
- All work happens in an agent worktree (`scripts/agent-worktree.sh new <name>`), never directly in `/home/neuroclaw-v1`. Merge with `scripts/nc-git.sh merge --ff-only agent/<name>`.
- `git add <specific paths>` only. Never `git add -A`.

---

### Task 1: Lineage anchor guard

**Files:**
- Create: `.git/nc-git-anchor` (untracked, runtime file — created by Step 6)
- Modify: `scripts/hooks/reference-transaction` (insert after the `main_hit` check, before the `NC_GIT_LOCK_DISABLED` branch at line 107)
- Create: `tests/hooks/run-all.sh`
- Create: `tests/hooks/lib.sh`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `.git/nc-git-anchor` (a file containing one full 40-char OID); audit records with `mode:"foreign-lineage-refused"`; and `tests/hooks/lib.sh`, which Tasks 2 and 4 source for `mk_repo`, `mk_foreign_commit`, `install_hook`, `root_commit`, `assert_eq`, `assert_contains`, `pass`, `fail`, plus the `REAL_GIT` and `FAILURES` variables.

- [ ] **Step 1: Write the test harness library**

Create `tests/hooks/lib.sh`:

```bash
#!/usr/bin/env bash
# Shared helpers for git-hook tests. Every test builds a throwaway repo and
# points the hook at it via NC_GIT_REPO_ROOT, so nothing touches the real
# deploy tree.
set -uo pipefail

REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
[ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git

FAILURES=0

pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; FAILURES=$((FAILURES + 1)); }

assert_eq() { # desc expected actual
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi
}

assert_contains() { # desc haystack needle
  case "$2" in *"$3"*) pass "$1" ;; *) fail "$1 (missing '$3')" ;; esac
}

# Build a scratch repo with two commits on main; echoes its path.
mk_repo() {
  local d
  d="$(mktemp -d)"
  "$REAL_GIT" init -q -b main "$d"
  "$REAL_GIT" -C "$d" config user.email t@example.com
  "$REAL_GIT" -C "$d" config user.name  t
  echo one > "$d/file.txt"
  "$REAL_GIT" -C "$d" add file.txt
  "$REAL_GIT" -C "$d" commit -qm one
  echo two > "$d/file.txt"
  "$REAL_GIT" -C "$d" commit -qam two
  echo "$d"
}

# Create a commit with a completely unrelated history in $1; echoes its sha and
# leaves the repo back on a clean `main`.
#
# The `rm -f`/`checkout -f`/cleanup steps are all load-bearing. Without them
# the orphan branch leaves file.txt untracked, `checkout main` aborts with
# "untracked working tree files would be overwritten", and the repo is
# stranded on `foreign` — which silently breaks every test that calls this.
mk_foreign_commit() { # repo_dir
  local d="$1" sha
  "$REAL_GIT" -C "$d" checkout -q --orphan foreign
  "$REAL_GIT" -C "$d" rm -rfq --cached . 2>/dev/null || true
  rm -f "$d/file.txt"
  echo alien > "$d/alien.txt"
  "$REAL_GIT" -C "$d" add alien.txt
  "$REAL_GIT" -C "$d" commit -qm "foreign root"
  sha="$("$REAL_GIT" -C "$d" rev-parse HEAD)"
  "$REAL_GIT" -C "$d" checkout -q -f main
  rm -f "$d/alien.txt"
  echo "$sha"
}

install_hook() { # repo_dir  hook_src
  mkdir -p "$1/.git/hooks"
  cp "$2" "$1/.git/hooks/reference-transaction"
  chmod +x "$1/.git/hooks/reference-transaction"
}

root_commit() { # repo_dir
  "$REAL_GIT" -C "$1" rev-list --max-parents=0 main | tail -1
}
```

- [ ] **Step 2: Write the failing test**

Create `tests/hooks/run-all.sh`:

```bash
#!/usr/bin/env bash
# Behavioural tests for the reference-transaction hook. Run: bash tests/hooks/run-all.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
. "$HERE/lib.sh"

HOOK_SRC="$REPO/scripts/hooks/reference-transaction"

echo "== anchor guard =="

# 1. A foreign-lineage reset is refused, and HEAD does not move.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
out="$(NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" 2>&1)" || true
after="$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq       "foreign reset leaves HEAD unmoved" "$before" "$after"
assert_contains "refusal explains itself"           "$out"    "foreign"
assert_contains "audit records the refusal" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" "foreign-lineage-refused"
rm -rf "$d"

# 2. A same-lineage commit still succeeds.
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
echo three > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -qam three 2>/dev/null
assert_eq "same-lineage commit succeeds" "three" "$(cat "$d/file.txt")"
rm -rf "$d"

# 3. NC_GIT_UNSAFE cannot bypass the anchor.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
NC_GIT_REPO_ROOT="$d" NC_GIT_UNSAFE=1 "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "NC_GIT_UNSAFE=1 cannot bypass anchor" "$before" "$("$REAL_GIT" -C "$d" rev-parse main)"
rm -rf "$d"

# 4. Shadow mode (NC_GIT_ENFORCE=0) still refuses foreign lineage.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
NC_GIT_REPO_ROOT="$d" NC_GIT_ENFORCE=0 "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "shadow mode still refuses foreign lineage" "$before" "$("$REAL_GIT" -C "$d" rev-parse main)"
rm -rf "$d"

# 5. Deleting refs/heads/main is refused.
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
"$REAL_GIT" -C "$d" checkout -q -b side
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" branch -D main >/dev/null 2>&1 || true
assert_eq "main deletion refused" "refs/heads/main" \
  "$("$REAL_GIT" -C "$d" for-each-ref --format='%(refname)' refs/heads/main)"
rm -rf "$d"

# 6. An agent branch is unaffected by the guard.
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
"$REAL_GIT" -C "$d" checkout -q -b agent/thing
echo x > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -qam x 2>/dev/null
assert_eq "agent/* branch unaffected" "x" "$(cat "$d/file.txt")"
rm -rf "$d"

# 7. No anchor file → guard is inert (fresh clone / opt-in).
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "no anchor file → inert" "$foreign" "$("$REAL_GIT" -C "$d" rev-parse main)"
rm -rf "$d"

echo
if [ "$FAILURES" -eq 0 ]; then echo "ALL PASS"; exit 0; fi
echo "$FAILURES FAILURE(S)"; exit 1
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `bash tests/hooks/run-all.sh`

Expected: FAIL. Tests 1, 3, 4, 5 fail because the guard does not exist yet — the foreign reset succeeds and `HEAD` moves. Tests 2, 6, 7 pass already (they assert the guard does *not* interfere).

- [ ] **Step 4: Implement the anchor check**

In `scripts/hooks/reference-transaction`, insert this block immediately after the line `[ "$main_hit" = "1" ] || exit 0` and immediately before the comment `# Kill switch disables the gate entirely.`:

```bash
# ── Lineage anchor — UNCONDITIONAL, and structurally first ────────────────────
# Refuse any value of refs/heads/main not descended from this repo's root
# commit. This deliberately runs BEFORE the kill switch, the UNSAFE override
# and the token check, and is NEVER consulted against NC_GIT_ENFORCE.
#
# WHY unconditional: the 2026-07-30 clobber arrived with a *valid* lock and no
# bypass flags at all (audit: lock_held:1, token_ok:1, mode:allowed). A check
# placed after the lock logic would approve it again, and one gated on
# NC_GIT_ENFORCE would log-and-allow it in shadow mode — which is the default
# when .git/nc-git-enforce is absent.
ANCHOR_FILE="$REPO_ROOT/.git/nc-git-anchor"
ZERO_OID='0000000000000000000000000000000000000000'

if [ -r "$ANCHOR_FILE" ]; then
  anchor="$(tr -d '[:space:]' < "$ANCHOR_FILE" 2>/dev/null || echo '')"
  if [ -n "$anchor" ]; then
    # Never a bare `git`: scripts/git-shim/git execs nc-git.sh, which holds the
    # checkout flock across this very hook. NC_GIT_REAL_GIT is not exported.
    REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
    [ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git

    lineage_ok=0
    if [ -n "$newval" ] && [ "$newval" != "$ZERO_OID" ]; then
      # Explicit `if`, not `cmd && var=1`: under `set -e` a failing final
      # command in an && list exits the hook instead of setting the flag.
      if "$REAL_GIT" -C "$REPO_ROOT" merge-base --is-ancestor "$anchor" "$newval" 2>/dev/null; then
        lineage_ok=1
      fi
    fi

    if [ "$lineage_ok" != "1" ]; then
      append_audit \
        ts "$(ts)" \
        pid "$$" \
        agent "$NC_AGENT" \
        session "$NC_SESSION" \
        op "reference-transaction" \
        args "refs/heads/main" \
        old_head "$oldval" \
        new_head "$newval" \
        lock_held "0" \
        token_ok "0" \
        mode "foreign-lineage-refused" \
        result "1"

      cat >&2 <<EOF

✗ Blocked: refs/heads/main would point at a commit outside this repository's
  history (foreign lineage), or would be deleted.

    anchor : $anchor
    target : $newval

  This is almost always another project being worked on inside the deploy
  tree. Put it in its own workspace instead:

    scripts/external-project.sh <name> [git-url]     → /home/nclaw-external/<name>

  No environment variable overrides this check. If the repository's history
  was legitimately rebuilt, update the anchor on disk:

    .git/nc-git-anchor

EOF
      exit 1
    fi
  fi
fi
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bash tests/hooks/run-all.sh`

Expected: `ALL PASS` (7 assertions groups, 9 assertions).

- [ ] **Step 6: Install the hook and create the live anchor**

```bash
cd /home/neuroclaw-v1
git rev-list --max-parents=0 main | tail -1 > .git/nc-git-anchor
chmod 0644 .git/nc-git-anchor
cat .git/nc-git-anchor   # must print c928eb6ef07cb002b75a8a2e9bab615b945f70a9
scripts/install-git-hooks.sh
```

- [ ] **Step 7: Verify the guard live, without breaking anything**

```bash
cd /home/neuroclaw-v1
BEFORE=$(git rev-parse main)
# e3a02cb5 is the 2026-07-30 novel-sanctuary clobber commit — still in the
# object store via reflog, and disjoint from this history.
scripts/nc-git.sh reset --hard e3a02cb5 ; echo "exit=$?"
git rev-parse main            # MUST equal $BEFORE
grep -c foreign-lineage-refused logs/git-audit.log
```

Expected: non-zero exit, refusal message naming `external-project.sh`, `main` unmoved, one new audit line. The working tree **will** be dirty at this point — that is exactly what Task 2 fixes. Restore it manually for now:

```bash
git read-tree --reset -u HEAD && git status --porcelain | wc -l   # expect 0 tracked changes
```

- [ ] **Step 8: Commit**

```bash
git add scripts/hooks/reference-transaction tests/hooks/lib.sh tests/hooks/run-all.sh
git commit -m "feat(nc-git): refuse foreign-lineage writes to refs/heads/main

Unconditional anchor check ahead of the lock/UNSAFE/enforce logic. The
2026-07-30 clobber passed the existing gate with a valid lock, so the
check cannot sit behind it or be gated on NC_GIT_ENFORCE."
```

---

### Task 2: Worktree auto-restore on refusal

**Files:**
- Modify: `scripts/hooks/reference-transaction` (phase dispatch near the top; marker write in the Task 1 refusal branch)
- Modify: `tests/hooks/run-all.sh` (append a second section)

**Interfaces:**
- Consumes: Task 1's refusal branch and `.git/nc-git-anchor`; `tests/hooks/lib.sh` helpers `mk_repo`, `mk_foreign_commit`, `install_hook`, `root_commit`, `assert_eq`, `assert_contains`.
- Produces: marker directory `.git/nc-git-refusal/` containing files named `<PPID>` whose content is a unix timestamp; audit records with `op:"worktree-restore"`.

- [ ] **Step 1: Write the failing test**

Append to `tests/hooks/run-all.sh`, immediately before the final `echo` / summary block:

```bash
echo
echo "== worktree auto-restore =="

# 8. A refused reset leaves the working tree matching HEAD.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "tree restored to HEAD after refusal" "two" "$(cat "$d/file.txt")"
assert_eq "index clean after refusal" "0" \
  "$(NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" status --porcelain | grep -vc '^??' || true)"
assert_contains "restore is audited" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" "worktree-restore"
rm -rf "$d"

# 9. Untracked files survive the restore.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
echo keep > "$d/untracked.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "untracked file untouched by restore" "keep" "$(cat "$d/untracked.txt" 2>/dev/null || echo MISSING)"
rm -rf "$d"

# 10. An unrelated aborted transaction does NOT trigger a restore.
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
echo dirty > "$d/file.txt"
# Aborting a ref update on a *different* ref must leave the dirty tree alone.
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" update-ref refs/heads/other HEAD 2>/dev/null || true
assert_eq "unrelated transaction leaves tree alone" "dirty" "$(cat "$d/file.txt")"
rm -rf "$d"

# 11. Orphaned markers are swept, so a recycled PID can't trigger a late restore.
#
# NOTE: this asserts the *sweep*, not the TTL branch. A test cannot plant a
# marker under the PPID of a git process that hasn't started yet, so a
# "stale marker is ignored" test would key on a PID the hook never looks up and
# would pass without exercising anything. The sweep is the observable half.
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
mkdir -p "$d/.git/nc-git-refusal"
echo 0 > "$d/.git/nc-git-refusal/99999"
touch -d '1 hour ago' "$d/.git/nc-git-refusal/99999"
echo three > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -qam three 2>/dev/null
assert_eq "orphaned marker swept on next prepared phase" "no" \
  "$([ -e "$d/.git/nc-git-refusal/99999" ] && echo yes || echo no)"
assert_eq "unrelated commit's tree left alone" "three" "$(cat "$d/file.txt")"
rm -rf "$d"
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bash tests/hooks/run-all.sh`

Expected: FAIL on "tree restored to HEAD after refusal" (`file.txt` contains `alien`-era content or `one`, not `two`) and on "index clean after refusal". Tests 10 and 11 pass already, since no restore exists yet.

- [ ] **Step 3: Add phase dispatch and the restore**

In `scripts/hooks/reference-transaction`, **replace** this line:

```bash
[ "${1:-}" = "prepared" ] || exit 0
```

with:

```bash
PHASE="${1:-}"
```

Then insert the following block immediately after the `token_ok()` function definition (after its closing `}`) and immediately before the comment `# The hook receives lines: <old-value> <new-value> <ref-name> on stdin.`:

```bash
# ── Phase dispatch ────────────────────────────────────────────────────────────
# Git runs this hook as a SEPARATE child process per phase, so $$ differs
# between "prepared" and "aborted"; only $PPID — the invoking git process — is
# common to both. Measured: $$ 2043074 then 2043077, $PPID 2043073 both times.
# Keying the marker on $$ would write a file nobody ever reads, and the restore
# would silently never fire.
MARKER_DIR="$REPO_ROOT/.git/nc-git-refusal"
MARKER="$MARKER_DIR/$PPID"
MARKER_TTL_S=120

if [ "$PHASE" = "aborted" ]; then
  if [ -f "$MARKER" ]; then
    marker_ts="$(cat "$MARKER" 2>/dev/null || echo 0)"
    rm -f "$MARKER"
    now="$(date +%s)"
    # TTL guard: a git process killed between phases orphans its marker, and
    # PIDs are recycled — without this an unrelated abort could restore.
    if [ "$((now - marker_ts))" -le "$MARKER_TTL_S" ] 2>/dev/null; then
      REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
      [ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git
      # read-tree --reset -u writes NO ref, so it starts no reference
      # transaction and cannot recurse into this hook. It resets tracked files
      # and the index to HEAD and leaves untracked files alone.
      restore_rc=0
      "$REAL_GIT" -C "$REPO_ROOT" read-tree --reset -u HEAD 2>/dev/null || restore_rc=$?
      append_audit \
        ts "$(ts)" \
        pid "$$" \
        agent "$NC_AGENT" \
        session "$NC_SESSION" \
        op "worktree-restore" \
        args "read-tree --reset -u HEAD" \
        old_head "" \
        new_head "" \
        lock_held "0" \
        token_ok "0" \
        mode "restored" \
        result "$restore_rc"
    fi
  fi
  exit 0
fi

# Sweep markers orphaned by killed git processes.
if [ -d "$MARKER_DIR" ]; then
  find "$MARKER_DIR" -type f -mmin +5 -delete 2>/dev/null || true
fi

[ "$PHASE" = "prepared" ] || exit 0
```

- [ ] **Step 4: Write the marker in the refusal branch**

In the Task 1 anchor block, inside `if [ "$lineage_ok" != "1" ]; then`, insert these two lines immediately **before** the `append_audit` call:

```bash
      # Claim this transaction so the "aborted" phase knows the tree it is
      # about to see was overwritten by US refusing, not by anything else.
      ( umask 077; mkdir -p "$MARKER_DIR" ) 2>/dev/null || true
      date +%s > "$MARKER" 2>/dev/null || true
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `bash tests/hooks/run-all.sh`

Expected: `ALL PASS`.

- [ ] **Step 6: Verify live — the full refusal is now a no-op**

```bash
cd /home/neuroclaw-v1
scripts/install-git-hooks.sh
BEFORE=$(git rev-parse main)
scripts/nc-git.sh reset --hard e3a02cb5 ; echo "exit=$?"
git rev-parse main                          # equals $BEFORE
git status --porcelain | grep -v '^??' | wc -l   # expect 0 — tree self-healed
grep -c worktree-restore logs/git-audit.log
systemctl is-active neuroclaw-dashboard.service  # expect: active
```

Expected: refusal, `main` unmoved, **zero** tracked changes without any manual repair, one `worktree-restore` audit line, service still up.

- [ ] **Step 7: Commit**

```bash
git add scripts/hooks/reference-transaction tests/hooks/run-all.sh
git commit -m "feat(nc-git): restore the working tree when a ref write is refused

git reset --hard writes the tree before finalising the ref, so a blocked
ref update still leaves the tree overwritten. The aborted phase now
re-syncs via read-tree --reset -u HEAD.

Marker is keyed on \$PPID: git runs the hook as a separate process per
phase, so \$\$ differs between prepared and aborted and a marker keyed on
it would never be found."
```

---

### Task 3: Nested-repo tripwire

**Files:**
- Create: `src/system/nested-repo-sweep.ts`
- Modify: `src/system/cleanup.ts` (import at top; call inside `startCleanupScheduler`, both the startup path and the 5-minute interval)
- Create: `src/system/nested-repo-sweep.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `export async function sweepNestedRepos(): Promise<number>` returning the count relocated; `export const EXTERNAL_ROOT = '/home/nclaw-external'`.

- [ ] **Step 1: Write the failing test**

Create `src/system/nested-repo-sweep.test.ts`:

```ts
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
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx tsx --test src/system/nested-repo-sweep.test.ts`

Expected: FAIL — `Cannot find module './nested-repo-sweep'`.

- [ ] **Step 3: Implement the sweep**

Create `src/system/nested-repo-sweep.ts`:

```ts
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
    // the huashu-design failure from the 2026-07-28 recovery.
    try {
      const { stdout } = await execFileAsync(REAL_GIT, ['-C', root, 'ls-files', '-s', '--', entry.name]);
      if (stdout.startsWith('160000 ')) {
        await execFileAsync(REAL_GIT, ['-C', root, 'rm', '--cached', '-q', '--', entry.name]);
        logger.warn('nested-repo-sweep: cleared gitlink from index', { path: entry.name });
      }
    } catch (err) {
      logger.warn('nested-repo-sweep: gitlink check failed', {
        path: entry.name, error: (err as Error).message,
      });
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
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx tsx --test src/system/nested-repo-sweep.test.ts`

Expected: 4 passing.

- [ ] **Step 5: Wire into the cleanup tick**

In `src/system/cleanup.ts`, add to the imports after the `sweepOrphans` line:

```ts
import { sweepNestedRepos } from './nested-repo-sweep';
```

Add this helper immediately after the `sweepWorkspaces()` function definition:

```ts
// Relocate foreign repos cloned into the deploy tree. Fire-and-forget; a sweep
// failure must never block the tick.
function sweepNested(): void {
  void sweepNestedRepos()
    .then(n => { if (n > 0) logger.warn(`nested-repo-sweep: relocated ${n} foreign repo(s) out of the deploy tree`); })
    .catch(err => logger.warn('cleanup: nested-repo sweep failed', { error: (err as Error).message }));
}
```

Add `sweepNested();` on its own line immediately after the existing `sweepWorkspaces();` call in the startup path (around line 62), and again immediately after the `sweepWorkspaces();` call inside the `setInterval` callback (around line 80).

- [ ] **Step 6: Typecheck**

Run: `npx tsc --noEmit`

Expected: exit 0.

- [ ] **Step 7: Verify live against the two known clones**

```bash
cd /home/neuroclaw-v1
ls -d novel-sanctuary-check novel-sanctuary-redesign     # both present
npx tsx -e "import('./src/system/nested-repo-sweep').then(async m => console.log('moved', await m.sweepNestedRepos()))"
ls -d novel-sanctuary-check novel-sanctuary-redesign 2>&1   # expect: No such file
ls -d /home/nclaw-external/novel-sanctuary-check /home/nclaw-external/novel-sanctuary-redesign
git status --porcelain | grep -E 'novel-sanctuary' || echo "index clean of both"
```

Expected: `moved 2`, both gone from the deploy tree, both present under `/home/nclaw-external/`, index clean.

- [ ] **Step 8: Commit**

```bash
git add src/system/nested-repo-sweep.ts src/system/nested-repo-sweep.test.ts src/system/cleanup.ts
git commit -m "feat(cleanup): relocate foreign repos cloned into the deploy tree

Top-level dirs with their own .git are other projects living in the
deploy tree; NeuroClaw has zero. Sweeps them to /home/nclaw-external on
the existing 5-minute tick, clearing any 160000 gitlink from the index
first so relocation doesn't leave a dangling submodule entry."
```

---

### Task 4: External-project routing and documentation

**Files:**
- Create: `scripts/external-project.sh`
- Modify: `CLAUDE.md` (new section after the worktree-discipline block)

**Interfaces:**
- Consumes: `EXTERNAL_ROOT` convention (`/home/nclaw-external`) established in Task 3; the refusal message from Task 1 already names this script.
- Produces: `scripts/external-project.sh <name> [git-url]`, printing the created path on stdout.

- [ ] **Step 1: Write the failing test**

Append to `tests/hooks/run-all.sh`, before the summary block:

```bash
echo
echo "== external-project.sh =="

EP="$REPO/scripts/external-project.sh"

# 12. Refuses a name that would land inside the deploy tree.
out="$(NC_EXTERNAL_ROOT=/tmp "$EP" ../neuroclaw-v1/evil 2>&1)" || true
assert_contains "rejects path traversal" "$out" "refus"

# 13. Creates the workspace and prints its path.
tmproot="$(mktemp -d)"
out="$(NC_EXTERNAL_ROOT="$tmproot" "$EP" demoproj 2>&1)" || true
assert_eq "creates the workspace dir" "yes" "$([ -d "$tmproot/demoproj" ] && echo yes || echo no)"
assert_contains "prints the destination path" "$out" "$tmproot/demoproj"
rm -rf "$tmproot"
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bash tests/hooks/run-all.sh`

Expected: FAIL — `scripts/external-project.sh: No such file or directory`.

- [ ] **Step 3: Implement the script**

Create `scripts/external-project.sh`:

```bash
#!/usr/bin/env bash
# external-project.sh — provision a workspace for a project that is NOT
# NeuroClaw.
#
# WHY: the deploy tree at /home/neuroclaw-v1 runs the live dashboard. Cloning
# another project into it has taken the service down twice (2026-07-28,
# 2026-07-30) because a routine `git pull` or `reset --hard origin/main` then
# overwrites the running app with a different codebase.
set -euo pipefail

EXTERNAL_ROOT="${NC_EXTERNAL_ROOT:-/home/nclaw-external}"
DEPLOY_TREE="${NC_GIT_REPO_ROOT:-/home/neuroclaw-v1}"

usage() {
  cat >&2 <<EOF
usage: scripts/external-project.sh <name> [git-url]

  Creates $EXTERNAL_ROOT/<name> and, when a git-url is given, clones into it.
  Prints the resulting path.
EOF
  exit 2
}

[ "$#" -ge 1 ] || usage
NAME="$1"
URL="${2:-}"

case "$NAME" in
  ""|*/*|.*)
    echo "refused: <name> must be a plain directory name (got '$NAME')" >&2
    exit 1
    ;;
esac

DEST="$EXTERNAL_ROOT/$NAME"

# Belt and braces: never provision inside the deploy tree, however we got here.
case "$(readlink -f "$DEST" 2>/dev/null || echo "$DEST")" in
  "$DEPLOY_TREE"|"$DEPLOY_TREE"/*)
    echo "refused: $DEST resolves inside the deploy tree $DEPLOY_TREE" >&2
    exit 1
    ;;
esac

if [ -e "$DEST" ]; then
  echo "$DEST already exists" >&2
  echo "$DEST"
  exit 0
fi

mkdir -p "$DEST"

if [ -n "$URL" ]; then
  REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
  [ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git
  "$REAL_GIT" clone "$URL" "$DEST"
fi

echo "$DEST"
```

Then: `chmod +x scripts/external-project.sh`

- [ ] **Step 4: Run the tests to verify they pass**

Run: `bash tests/hooks/run-all.sh`

Expected: `ALL PASS`.

- [ ] **Step 5: Document it in CLAUDE.md**

In `CLAUDE.md`, immediately after the worktree-discipline block (the bullet list ending `Don't force-update or delete branches you didn't create.`), insert:

```markdown
**Working on a project that is NOT NeuroClaw?** It does not go in this tree.
`/home/neuroclaw-v1` runs the live dashboard, and cloning another project into
it has taken the service down twice — a routine `git pull` or
`reset --hard origin/main` then overwrites the running app. Use:

```bash
scripts/external-project.sh <name> [git-url]    # → /home/nclaw-external/<name>
```

A `refs/heads/main` write that would point at a commit outside this
repository's history is refused outright by the `reference-transaction` hook —
no environment variable overrides it. Nested clones found at the top level of
the deploy tree are relocated automatically within 5 minutes.
```

- [ ] **Step 6: Correct the stale backup claim in CLAUDE.md**

In the same file, replace the sentence `There is no remote backup — origin is hundreds of commits behind and push auth is broken —` with:

```markdown
`origin` is `The-Code-Labz/neuroclaw-private-backup` and is pushed automatically
every 6 hours (`startGitBackupScheduler`), so local commits are no longer the
only copy —
```

- [ ] **Step 7: Commit**

```bash
git add scripts/external-project.sh tests/hooks/run-all.sh CLAUDE.md
git commit -m "feat(scripts): external-project.sh + document the isolation rules

Gives non-NeuroClaw work an obvious home and refuses any destination
that resolves inside the deploy tree. Also corrects CLAUDE.md's stale
'no remote backup / push auth is broken' claim."
```

---

## Verification (run after all four tasks)

```bash
cd /home/neuroclaw-v1
bash tests/hooks/run-all.sh                       # ALL PASS
npx tsx --test src/system/nested-repo-sweep.test.ts
npx tsc --noEmit                                  # exit 0
npx tsx tests/broker/run-all.ts 2>&1 | tail -1    # 90 passed, 6 failed (pre-existing baseline)
systemctl is-active neuroclaw-dashboard.service   # active
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3141/   # 302
```

The 6 broker failures are a **pre-existing baseline**, confirmed identical before any of this work by running the suite at commit `33833bfd`. They are unrelated reference-equality assertions; do not treat them as a regression.

## Rollback

Each layer disables independently, without a code change:

| Layer | Disable |
|---|---|
| Anchor guard | `rm /home/neuroclaw-v1/.git/nc-git-anchor` |
| Auto-restore | `rm -rf /home/neuroclaw-v1/.git/nc-git-refusal` (markers stop matching) |
| Nested-repo sweep | revert the two `sweepNested();` call sites in `cleanup.ts`, restart |
| Whole hook | `NC_GIT_LOCK_DISABLED=1` still bypasses the *lock* gate, but **not** the anchor — the anchor is removed by deleting its file only |

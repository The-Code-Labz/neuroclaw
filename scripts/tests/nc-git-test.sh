#!/usr/bin/env bash
# nc-git-test.sh — test suite for the main-checkout coordination lock.
#
# Runs against a disposable scratch repo that mirrors the real topology
# (bare upstream + main checkout + worktrees sharing a common gitdir) so the
# real /home/neuroclaw-v1 tree is never mutated during testing.
#
# Usage:
#   bash scripts/tests/nc-git-test.sh
#   NC_GIT_VERBOSE=1 bash scripts/tests/nc-git-test.sh
set -euo pipefail

VERBOSE="${NC_GIT_VERBOSE:-0}"
PASSED=0
FAILED=0

say()  { printf '\033[1;36m▸ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m✓ %s\033[0m\n' "$*"; PASSED=$((PASSED+1)); }
bad()  { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; FAILED=$((FAILED+1)); }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }

TMPDIR="$(mktemp -d /tmp/nc-git-test.XXXXXX)"
trap 'rm -rf "$TMPDIR"' EXIT

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_HOOKS="$(cd "$SCRIPT_DIR/../hooks" && pwd)"
SRC_NCGIT="$SCRIPT_DIR/../nc-git.sh"

UPSTREAM="$TMPDIR/upstream.git"
MAIN="$TMPDIR/main"
WT_ROOT="$TMPDIR/worktrees"

# Build a scratch repo with a main branch and a couple of feature branches.
git init --bare "$UPSTREAM" -q
git clone "$UPSTREAM" "$MAIN" -q
cd "$MAIN"
git checkout -q -b main
echo "root" > README
git add README
git commit -q -m "initial"
git push -q origin main

# Feature branch A (fast-forwardable).
git checkout -q -b feat-a
echo "a" > a.txt
git add a.txt
git commit -q -m "feat a"
SHA_A="$(git rev-parse feat-a)"

# Feature branch B.
git checkout -q -b feat-b
echo "b" > b.txt
git add b.txt
git commit -q -m "feat b"
SHA_B="$(git rev-parse feat-b)"

# Return main checkout to main.
git checkout -q main

# Install hooks + wrapper into the scratch main checkout.
mkdir -p "$MAIN/.git/hooks"
cp "$SRC_HOOKS/reference-transaction" "$MAIN/.git/hooks/"
cp "$SRC_HOOKS/post-checkout" "$MAIN/.git/hooks/"
chmod +x "$MAIN/.git/hooks/"*

NC_GIT="$MAIN/scripts/nc-git.sh"
mkdir -p "$MAIN/scripts"
cp "$SRC_NCGIT" "$NC_GIT"
chmod +x "$NC_GIT"

# Point every script at the scratch repo.
export NC_GIT_REPO_ROOT="$MAIN"

# Helper: run git in the main checkout.
run_git() { git -C "$MAIN" "$@"; }

# Helper: count audit log entries matching a pattern.
audit_hits() {
  local n
  n=$(grep -c "$1" "$MAIN/logs/git-audit.log" 2>/dev/null || true)
  echo "${n:-0}"
}

# Helper: ensure a branch exists for merge tests.
ensure_branch() {
  local name="$1" file="$2"
  if ! git -C "$MAIN" show-ref --verify --quiet "refs/heads/$name"; then
    git -C "$MAIN" checkout -q -b "$name"
    echo "$file" > "$file.txt"
    git -C "$MAIN" add "$file.txt"
    git -C "$MAIN" commit -q -m "$name"
    git -C "$MAIN" checkout -q main
  fi
}

# (a) Worktree commit is unaffected.
test_a_worktree_unaffected() {
  say "test (a) worktree commit unaffected"
  mkdir -p "$WT_ROOT"
  git -C "$MAIN" worktree add -q -b agent/test-a "$WT_ROOT/test-a" main
  echo "wt-a" > "$WT_ROOT/test-a/wt-a.txt"
  git -C "$WT_ROOT/test-a" add wt-a.txt
  if git -C "$WT_ROOT/test-a" commit -q -m "worktree commit"; then
    ok "worktree commit succeeded"
  else
    bad "worktree commit was blocked"
  fi
  git -C "$MAIN" worktree remove "$WT_ROOT/test-a" || true
  git -C "$MAIN" branch -D agent/test-a >/dev/null 2>&1 || true
}

# (b) Direct git merge on main is blocked in enforce / logged in shadow.
test_b_direct_merge_shadow_and_enforce() {
  say "test (b) direct merge on main (shadow + enforce)"
  ensure_branch feat-b-direct b-direct
  local before
  before="$(audit_hits would-block)"

  # Shadow mode (default): merge succeeds but logs a would-block audit.
  git -C "$MAIN" checkout -q main
  if git -C "$MAIN" merge --ff-only feat-b-direct -q; then
    ok "shadow-mode direct merge succeeded"
  else
    bad "shadow-mode direct merge failed"
  fi
  local after
  after="$(audit_hits would-block)"
  if [ "$after" -gt "$before" ]; then
    ok "shadow would-block audit logged"
  else
    bad "missing shadow would-block audit"
  fi

  # Reset main for the enforce half.
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true
  # Recreate feat branch because reset may have left main behind.
  ensure_branch feat-b-direct2 b-direct2

  # Enforce mode: direct merge fails.
  git -C "$MAIN" checkout -q main
  if NC_GIT_ENFORCE=1 git -C "$MAIN" merge --ff-only feat-b-direct2 -q 2>/dev/null; then
    bad "enforce-mode direct merge should have been blocked"
  else
    ok "enforce-mode direct merge blocked"
  fi
}

# (c) nc-git merge succeeds.
test_c_ncgit_merge_succeeds() {
  say "test (c) nc-git merge succeeds"
  ensure_branch feat-c c-file
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true
  if "$NC_GIT" merge --ff-only feat-c -q; then
    ok "nc-git merge succeeded"
  else
    bad "nc-git merge failed"
  fi
}

# (d) Two concurrent nc-git merges serialize.
test_d_concurrent_serialize() {
  say "test (d) concurrent nc-git merges serialize"
  ensure_branch feat-d1 d1
  ensure_branch feat-d2 d2
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  local out1 out2 rc1 rc2
  out1="$TMPDIR/d1.out"; out2="$TMPDIR/d2.out"
  LOCK_WAIT_S=10 "$NC_GIT" merge --no-edit --no-ff feat-d1 -q >"$out1" 2>&1 &
  p1=$!
  LOCK_WAIT_S=10 "$NC_GIT" merge --no-edit --no-ff feat-d2 -q >"$out2" 2>&1 &
  p2=$!
  wait "$p1"; rc1=$?
  wait "$p2"; rc2=$?

  # Both should succeed (one waits for the other).
  if [ "$rc1" -eq 0 ] && [ "$rc2" -eq 0 ]; then
    ok "both concurrent merges completed (serialized)"
  else
    bad "concurrent merge failed (rc1=$rc1 rc2=$rc2)"
    [ "$VERBOSE" = "1" ] && { cat "$out1" >&2; cat "$out2" >&2; }
  fi
}

# (e) Stale lock (dead PID) is reclaimed cosmetically.
test_e_stale_reclaim() {
  say "test (e) stale lock reclaimed cosmetically"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  # Spawn a background shell that grabs the lock and then is killed.
  local lock="$MAIN/.git/nc-checkout.lock"
  local state="$MAIN/.git/nc-checkout.lock.state"

  # Force a stale state with a known-dead PID.
  printf '%s\n' "999999 dead-token test test op $(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$state"

  if "$NC_GIT" rev-parse HEAD >/dev/null 2>&1; then
    ok "nc-git reclaimed stale lock and completed"
  else
    bad "nc-git failed on stale lock"
  fi

  if [ -f "$lock" ]; then
    ok "lockfile was kept (not unlinked)"
  else
    bad "lockfile was unlinked — TOCTOU risk"
  fi
}

# (f) Kill switch disables enforcement.
test_f_kill_switch() {
  say "test (f) kill switch disables enforcement"
  ensure_branch feat-f f-file
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  if NC_GIT_LOCK_DISABLED=1 NC_GIT_ENFORCE=1 git -C "$MAIN" merge --ff-only feat-f -q; then
    ok "kill-switch allowed direct merge despite enforce"
  else
    bad "kill-switch did not bypass enforcement"
  fi
}

# (g) update.sh-style detached HEAD is not treated as drift.
test_g_self_update_detached() {
  say "test (g) sanctioned update detached HEAD allowed"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true
  local before
  before="$(audit_hits would-restore)"
  if NC_GIT_SELF_UPDATE=1 git -C "$MAIN" checkout -q "${SHA_A}"; then
    ok "detached self-update checkout succeeded"
  else
    bad "detached self-update checkout failed"
  fi
  local after
  after="$(audit_hits would-restore)"
  if [ "$after" -eq "$before" ]; then
    ok "no drift restore triggered for sanctioned detached HEAD"
  else
    bad "drift guard fired on sanctioned detached HEAD"
  fi
  git -C "$MAIN" checkout -q main
}

# (h) Drift guard restores main in enforce mode.
test_h_drift_restore() {
  say "test (h) drift guard restores main in enforce mode"
  ensure_branch feat-h h-file
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true
  local before
  before="$(audit_hits would-restore)"
  if NC_GIT_ENFORCE=1 git -C "$MAIN" checkout -q feat-h 2>/dev/null; then
    : # checkout succeeds; post-checkout should restore
  else
    bad "drift checkout failed unexpectedly"
    return
  fi
  local current
  current="$(git -C "$MAIN" symbolic-ref --short HEAD 2>/dev/null || echo detached)"
  if [ "$current" = "main" ]; then
    ok "drift guard restored main"
  else
    bad "drift guard left HEAD on $current"
  fi
  local after
  after="$(audit_hits would-restore)"
  if [ "$after" -gt "$before" ]; then
    ok "drift restore audit logged"
  else
    bad "missing drift restore audit"
  fi
}

# (i) Audit-log write failure must never abort a valid operation.
test_i_audit_log_unwritable() {
  say "test (i) unwritable audit log degrades gracefully"
  ensure_branch feat-i i-file
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  local readonly_dir
  readonly_dir="$TMPDIR/readonly-logs"
  mkdir -p "$readonly_dir"
  chmod 000 "$readonly_dir"

  # Valid wrapped merge in shadow mode must succeed despite unwritable log.
  if LOG_FILE="$readonly_dir/git-audit.log" "$NC_GIT" merge --ff-only feat-i -q; then
    ok "nc-git merge succeeded with unwritable audit log"
  else
    bad "nc-git merge failed due to unwritable audit log"
  fi

  # Direct merge in shadow mode must also degrade gracefully (never transaction-abort).
  ensure_branch feat-i2 i2-file
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true
  if LOG_FILE="$readonly_dir/git-audit.log" git -C "$MAIN" merge --ff-only feat-i2 -q; then
    ok "shadow direct merge succeeded with unwritable audit log"
  else
    bad "shadow direct merge failed due to unwritable audit log"
  fi

  chmod 755 "$readonly_dir" || true
}

# Run all tests.
test_a_worktree_unaffected
test_b_direct_merge_shadow_and_enforce
test_c_ncgit_merge_succeeds
test_d_concurrent_serialize
test_e_stale_reclaim
test_f_kill_switch
test_g_self_update_detached
test_h_drift_restore
test_i_audit_log_unwritable

printf '\n'
if [ "$FAILED" -eq 0 ]; then
  ok "ALL TESTS PASSED ($PASSED/$((PASSED+FAILED)))"
  exit 0
else
  bad "TESTS FAILED ($PASSED passed, $FAILED failed)"
  exit 1
fi

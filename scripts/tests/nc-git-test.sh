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

# Install the PATH shim too (M8: tests exercise it under scratch repo).
SHIM_SRC="$SCRIPT_DIR/../git-shim/git"
SHIM_DIR="$MAIN/scripts/git-shim"
mkdir -p "$SHIM_DIR"
cp "$SHIM_SRC" "$SHIM_DIR/git"
chmod +x "$SHIM_DIR/git"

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

# Helper: read one field from the last audit line written by the WRAPPER.
# The hooks append to the same log, so a bare `tail -1` frequently returns a
# reference-transaction/post-checkout line instead; those ops are skipped.
# Field-level (not substring) access is required to assert on mode/lock_held.
last_wrapper_field() {
  python3 - "$MAIN/logs/git-audit.log" "$1" <<'PY'
import json, sys
HOOKS = {'reference-transaction', 'post-checkout', 'pre-push'}
last = {}
try:
    fh = open(sys.argv[1], errors='replace')
except OSError:
    print(''); raise SystemExit(0)
for line in fh:
    line = line.strip()
    if not line:
        continue
    try:
        obj = json.loads(line)
    except Exception:
        continue
    if obj.get('op') in HOOKS:
        continue
    last = obj
print(last.get(sys.argv[2], ''))
PY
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

# Tracked-file permission guard: the shim exec's nc-git.sh directly, so both
# must be committed with mode 100755. Runtime chmods in other places hide the
# bug; this assertion looks at the actual tracked index entry.
test_tracked_exec_bits() {
  say "test tracked exec bits"
  local repo_root mode file failed=0
  repo_root="$(cd "$SCRIPT_DIR/../.." && pwd)"
  for file in scripts/nc-git.sh scripts/git-shim/git; do
    mode="$(git -C "$repo_root" ls-files -s "$file" | awk '{print $1}')"
    if [ "$mode" = "100755" ]; then
      ok "tracked $file is executable ($mode)"
    else
      bad "tracked $file is not executable (mode=${mode:-missing})"
      failed=$((failed + 1))
    fi
  done
  return "$failed"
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
  # The hook reads .git/nc-git-enforce FROM DISK and deliberately ignores the
  # NC_GIT_ENFORCE env var (the dashboard leaks NC_GIT_ENFORCE=0 into every
  # agent subprocess, so env could silently disarm it). Exporting the env var
  # here therefore did nothing and this assertion could never fire — the
  # enforcement path had no passing coverage. Arm it the way production does.
  git -C "$MAIN" checkout -q main
  echo 1 > "$MAIN/.git/nc-git-enforce"
  if git -C "$MAIN" merge --ff-only feat-b-direct2 -q 2>/dev/null; then
    bad "enforce-mode direct merge should have been blocked"
  else
    ok "enforce-mode direct merge blocked"
  fi
  rm -f "$MAIN/.git/nc-git-enforce"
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
  # See test (b): enforcement is armed by .git/nc-git-enforce on disk, not by
  # the env var. Without this file post-checkout stays in shadow mode and never
  # restores, so this assertion could not fire.
  echo 1 > "$MAIN/.git/nc-git-enforce"
  if git -C "$MAIN" checkout -q feat-h 2>/dev/null; then
    : # checkout succeeds; post-checkout should restore
  else
    rm -f "$MAIN/.git/nc-git-enforce"
    bad "drift checkout failed unexpectedly"
    return
  fi
  rm -f "$MAIN/.git/nc-git-enforce"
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

# (j) Read ops bypass the flock (M2).
test_j_read_bypass_lock() {
  say "test (j) read ops bypass lock"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  local before after
  before="$(audit_hits '\"mode\": \"read\"')"
  if "$NC_GIT" -C "$MAIN" status >/dev/null 2>&1; then
    ok "nc-git status (read) succeeded"
  else
    bad "nc-git status (read) failed"
  fi
  after="$(audit_hits '\"mode\": \"read\"')"
  if [ "$((after - before))" -eq 1 ]; then
    ok "read op logged exactly once without taking lock"
  else
    bad "expected 1 read audit, got $((after - before))"
  fi
}

# (k) PATH shim does not recurse (M1 + M8).
test_k_no_recursion_under_shim() {
  say "test (k) no recursion under PATH shim"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  local before after out
  before="$(audit_hits '\"mode\": \"read\"')"
  out="$TMPDIR/shim-status.out"
  if PATH="$SHIM_DIR:$PATH" bash -lc "git -C '$MAIN' status" >"$out" 2>&1; then
    ok "shim-routed git status succeeded"
  else
    bad "shim-routed git status failed"
    [ "$VERBOSE" = "1" ] && cat "$out" >&2
  fi
  after="$(audit_hits '\"mode\": \"read\"')"
  local new=$((after - before))
  if [ "$new" -eq 1 ]; then
    ok "exactly one wrapper invocation (no recursion)"
  else
    bad "expected 1 wrapper invocation, got $new"
  fi
}

# (l) Worktree git is unaffected by the shim regime (M4 sanity).
test_l_worktree_exempt() {
  say "test (l) worktree remains exempt under shim"
  mkdir -p "$WT_ROOT"
  git -C "$MAIN" worktree add -q -b agent/test-l "$WT_ROOT/test-l" main

  local out
  out="$TMPDIR/wt-toplevel.out"
  if git -C "$WT_ROOT/test-l" rev-parse --show-toplevel >"$out" 2>&1; then
    local toplevel
    toplevel="$(cat "$out")"
    if [ "$toplevel" = "$WT_ROOT/test-l" ]; then
      ok "worktree git resolves to worktree root"
    else
      bad "worktree toplevel mismatch: $toplevel"
    fi
  else
    bad "worktree rev-parse failed"
    [ "$VERBOSE" = "1" ] && cat "$out" >&2
  fi

  git -C "$MAIN" worktree remove "$WT_ROOT/test-l" || true
  git -C "$MAIN" branch -D agent/test-l >/dev/null 2>&1 || true
}

# (m) PATH shadow drift canary (M8): under the exact bash -lc path, the shim
# must resolve first. If a vendor dir is placed before the shim, the canary
# documents the real misconfiguration rather than hiding it.
test_m_path_shadow_drift() {
  say "test (m) PATH shadow drift canary"
  local shadow_dir out
  shadow_dir="$TMPDIR/shadow-git"
  mkdir -p "$shadow_dir"
  printf '#!/usr/bin/env bash\necho shadow-git\n' > "$shadow_dir/git"
  chmod +x "$shadow_dir/git"

  out="$TMPDIR/path-shadow.out"
  # Production wiring: shim is prepended to the caller's PATH.
  PATH="$SHIM_DIR:$shadow_dir:/usr/bin:/bin" bash -lc "command -v git" >"$out" 2>&1
  local resolved
  resolved="$(cat "$out")"
  if [ "$resolved" = "$SHIM_DIR/git" ]; then
    ok "shim resolves first under bash -lc"
  else
    bad "shim shadowed or missing; resolved to: $resolved"
  fi
}

# (n) bashRun injects the shim only for the main checkout and never mutates
# the Node process's process.env.PATH (M3 + M4).
test_n_bashrun_path_unchanged() {
  say "test (n) process.env.PATH unchanged after bashRun"
  local checker out repo_root
  repo_root="$(cd "$SCRIPT_DIR/../.." && pwd)"
  checker="$TMPDIR/autoroute-check.ts"
  out="$TMPDIR/autoroute-check.out"

  cat > "$checker" <<EOF
import { writeFileSync } from 'fs';
import { bashRun } from '$repo_root/src/system/exec-tools';

const before = process.env.PATH;

async function main() {
  const main = await bashRun({
    command: 'command -v git',
    cwd: '$MAIN',
    agentId: 'test-agent',
    sessionId: 'test-session',
  });
  const nonMain = await bashRun({
    command: 'command -v git',
    cwd: '$TMPDIR',
    agentId: 'test-agent',
    sessionId: 'test-session',
  });
  const after = process.env.PATH;
  writeFileSync('$TMPDIR/autoroute-result.json', JSON.stringify({
    before,
    after,
    mainOk: main.ok,
    mainOut: main.stdout.trim(),
    nonMainOk: nonMain.ok,
    nonMainOut: nonMain.stdout.trim(),
  }));
}

main();
EOF

  if (
    cd "$TMPDIR" &&
    NC_GIT_REPO_ROOT="$MAIN" \
    DB_PATH="$TMPDIR/autoroute.db" \
    npx tsx "$checker" >"$out" 2>&1
  ); then
    local result before after main_out nonmain_out
    result="$TMPDIR/autoroute-result.json"
    before="$(python3 -c "import json; print(json.load(open('$result'))['before'])")"
    after="$(python3 -c "import json; print(json.load(open('$result'))['after'])")"
    main_out="$(python3 -c "import json; print(json.load(open('$result'))['mainOut'])")"
    nonmain_out="$(python3 -c "import json; print(json.load(open('$result'))['nonMainOut'])")"

    if [ "$before" = "$after" ]; then
      ok "process.env.PATH unchanged after bashRun"
    else
      bad "process.env.PATH was mutated"
      [ "$VERBOSE" = "1" ] && { echo "before: $before"; echo "after: $after"; }
    fi

    if [ "$main_out" = "$SHIM_DIR/git" ]; then
      ok "main-checkout bashRun resolves shim"
    else
      bad "main-checkout bashRun did not resolve shim: $main_out"
    fi

    if [ "$nonmain_out" != "$SHIM_DIR/git" ]; then
      ok "non-main bashRun does not inject shim"
    else
      bad "non-main bashRun unexpectedly injected shim"
    fi
  else
    bad "Node autoroute check failed"
    [ "$VERBOSE" = "1" ] && cat "$out" >&2
  fi
}

# (o) prepareProviderGitEnv stamps attribution and injects shim only when enabled.
test_o_provider_env_attribution() {
  say "test (o) provider env: attribution + shim injection"
  local checker out repo_root
  repo_root="$(cd "$SCRIPT_DIR/../.." && pwd)"
  checker="$TMPDIR/provider-env-check.ts"
  out="$TMPDIR/provider-env-check.out"

  cat > "$checker" <<EOF
import { writeFileSync } from 'fs';
import { prepareProviderGitEnv } from '$repo_root/src/system/nc-git-env';

async function main() {
  const mode = process.argv[2];
  const lockDisabled = mode === 'disabled' ? '1' : '0';
  process.env.NC_GIT_LOCK_DISABLED = lockDisabled;
  const env = await prepareProviderGitEnv(
    { SOME_VAR: 'yes' },
    'test-agent',
    'test-session',
    '$MAIN',
  );
  writeFileSync('$TMPDIR/provider-env-result-' + mode + '.json', JSON.stringify({
    path: env.PATH,
    agent: env.NC_AGENT,
    session: env.NC_SESSION,
    realGit: env.NC_GIT_REAL_GIT,
    shimPrefix: env.PATH?.startsWith('$SHIM_DIR') ?? false,
  }));
}

main();
EOF

  local ok_enabled=1 ok_disabled=1
  for mode in enabled disabled; do
    if (
      cd "$TMPDIR" &&
      NC_GIT_REPO_ROOT="$MAIN" \
      DB_PATH="$TMPDIR/provider-env.db" \
      npx tsx "$checker" "$mode" >"$out" 2>&1
    ); then
      :
    else
      bad "Node provider env check failed for mode=$mode"
      [ "$VERBOSE" = "1" ] && cat "$out" >&2
      ok_enabled=0
      ok_disabled=0
    fi
  done

  if [ "$ok_enabled" -eq 1 ] && [ "$ok_disabled" -eq 1 ]; then
    local enabled_prefix enabled_agent enabled_session enabled_real disabled_prefix
    enabled_prefix="$(python3 -c "import json; print(json.load(open('$TMPDIR/provider-env-result-enabled.json'))['shimPrefix'])")"
    enabled_agent="$(python3 -c "import json; print(json.load(open('$TMPDIR/provider-env-result-enabled.json'))['agent'])")"
    enabled_session="$(python3 -c "import json; print(json.load(open('$TMPDIR/provider-env-result-enabled.json'))['session'])")"
    enabled_real="$(python3 -c "import json; print(json.load(open('$TMPDIR/provider-env-result-enabled.json'))['realGit'])")"
    disabled_prefix="$(python3 -c "import json; print(json.load(open('$TMPDIR/provider-env-result-disabled.json'))['shimPrefix'])")"

    if [ "$enabled_prefix" = "True" ]; then
      ok "lock-enabled provider env prepends shim"
    else
      bad "lock-enabled provider env did not prepend shim"
    fi
    if [ "$enabled_agent" = "test-agent" ] && [ "$enabled_session" = "test-session" ]; then
      ok "lock-enabled provider env carries attribution"
    else
      bad "lock-enabled provider env missing attribution"
    fi
    if [ "$enabled_real" = "/usr/bin/git" ]; then
      ok "lock-enabled provider env pins real git"
    else
      bad "lock-enabled provider env did not pin real git"
    fi
    if [ "$disabled_prefix" = "False" ]; then
      ok "kill-switch disables shim injection"
    else
      bad "kill-switch did not disable shim injection"
    fi
  fi
}

# (p) tmux -e env delivery does not recurse through the shim (M-A6).
test_p_tmux_env_no_recursion() {
  say "test (p) tmux -e env path: no recursion"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  local name before after out
  name="nc-git-test-tmux-$RANDOM"
  before="$(audit_hits '\"mode\": \"read\"')"
  out="$TMPDIR/tmux-env-status.out"

  if ! command -v tmux >/dev/null 2>&1; then
    warn "tmux not installed — skipping tmux env recursion test"
    return 0
  fi

  tmux new-session -d -s "$name" -x 80 -y 24 -c "$MAIN" \
    -e "PATH=$SHIM_DIR:$PATH" \
    -e "NC_GIT_REPO_ROOT=$MAIN" \
    -e "NC_GIT_REAL_GIT=/usr/bin/git" \
    -e "NC_AGENT=test-tmux-agent" \
    -e "NC_SESSION=test-tmux-session"
  # Shell startup files can reorder PATH ahead of a tmux -e value, so export PATH
  # in the pane itself (defense-in-depth, matching the provider launch commands).
  tmux send-keys -t "$name" -l -- "export PATH='$SHIM_DIR':\"\$PATH\""
  tmux send-keys -t "$name" Enter
  tmux send-keys -t "$name" -l -- "git -C '$MAIN' status"
  tmux send-keys -t "$name" Enter
  sleep 1
  tmux capture-pane -t "$name" -p >"$out" 2>&1 || true
  tmux kill-session -t "$name" >/dev/null 2>&1 || true

  after="$(audit_hits '\"mode\": \"read\"')"
  local new=$((after - before))
  if [ "$new" -eq 1 ]; then
    ok "tmux -e env path: exactly one wrapper invocation (no recursion)"
  else
    bad "tmux -e env path: expected 1 wrapper invocation, got $new"
    [ "$VERBOSE" = "1" ] && cat "$out" >&2
  fi
}

# (q) SEC: credentials carried in git argv must never reach the audit log.
# Regression guard for two live GitHub-token leaks into logs/git-audit.log.
# All tokens below are FAKE and are never sent anywhere: every command used
# here takes the wrapper's read path, which does not touch the network.
test_q_audit_redaction() {
  say "test (q) audit log redacts credentials in argv"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  local log="$MAIN/logs/git-audit.log" line

  # -- shape 1: credentials embedded in a remote URL (push/clone shape).
  "$NC_GIT" remote add nc-redact-1 \
    "https://x-access-token:ghp_FAKEAAAABBBBCCCCDDDD1111@github.com/o/r" >/dev/null 2>&1 || true
  line="$(tail -n 1 "$log")"
  if printf '%s' "$line" | grep -q 'ghp_FAKEAAAABBBBCCCCDDDD1111'; then
    bad "URL-embedded token leaked into audit log"
  elif printf '%s' "$line" | grep -q '\*\*\*REDACTED\*\*\*'; then
    ok "URL-embedded credentials redacted"
  else
    bad "URL-embedded credential line has no redaction marker: $line"
  fi

  # -- shape 2: Authorization header via -c http.extraHeader.
  "$NC_GIT" -c "http.extraHeader=Authorization: Bearer ghp_FAKEBBBB2222CCCC" \
    rev-parse HEAD >/dev/null 2>&1 || true
  line="$(tail -n 1 "$log")"
  if printf '%s' "$line" | grep -q 'ghp_FAKEBBBB2222CCCC'; then
    bad "extraHeader bearer token leaked into audit log"
  else
    ok "extraHeader bearer token redacted"
  fi

  # -- shape 3: bare token prefixes (GitLab PAT / GitHub fine-grained PAT).
  "$NC_GIT" config --get-regexp glpat-FAKEDDDD3333EEEE >/dev/null 2>&1 || true
  line="$(tail -n 1 "$log")"
  if printf '%s' "$line" | grep -q 'glpat-FAKEDDDD3333EEEE'; then
    bad "bare glpat- token leaked into audit log"
  else
    ok "bare glpat- token redacted"
  fi

  "$NC_GIT" config --get-regexp github_pat_11FAKEFFFF4444 >/dev/null 2>&1 || true
  line="$(tail -n 1 "$log")"
  if printf '%s' "$line" | grep -q 'github_pat_11FAKEFFFF4444'; then
    bad "bare github_pat_ token leaked into audit log"
  else
    ok "bare github_pat_ token redacted"
  fi

  # -- benign args must survive intact (redaction must not blind the audit).
  "$NC_GIT" rev-parse --verify HEAD >/dev/null 2>&1 || true
  line="$(tail -n 1 "$log")"
  if printf '%s' "$line" | grep -q 'rev-parse --verify HEAD'; then
    ok "benign args preserved verbatim"
  else
    bad "benign args were mangled by redaction: $line"
  fi

  # -- fail-closed: if redaction itself breaks, the op still succeeds (exit 0,
  #    never a transaction abort) and the log gets a placeholder, NOT raw argv.
  local rc=0
  NC_GIT_SED="/nonexistent/sed-does-not-exist" \
    "$NC_GIT" config --get-regexp ghp_FAKEGGGG5555HHHH >/dev/null 2>&1 || rc=$?
  line="$(tail -n 1 "$log")"
  if printf '%s' "$line" | grep -q 'ghp_FAKEGGGG5555HHHH'; then
    bad "raw argv logged when redaction failed (fail-open!)"
  elif printf '%s' "$line" | grep -q '<redaction_failed>'; then
    ok "redaction failure logs placeholder instead of raw argv"
  else
    bad "redaction failure produced no audit line: $line"
  fi
  # rc 1 is expected from `config --get-regexp` with no match; the wrapper must
  # not have died on the broken redactor (which would surface as 2/126/127).
  if [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ]; then
    ok "broken redactor did not abort the wrapper (rc=$rc)"
  else
    bad "broken redactor changed wrapper exit status (rc=$rc)"
  fi

  # -- the audit log must be 0600 from birth, not umask-dependent 0644.
  rm -f "$log"
  "$NC_GIT" rev-parse HEAD >/dev/null 2>&1 || true
  local mode
  mode="$(stat -c '%a' "$log" 2>/dev/null || echo missing)"
  if [ "$mode" = "600" ]; then
    ok "audit log created with mode 600"
  else
    bad "audit log created with mode $mode (expected 600)"
  fi
}

# (r) M7: git global options before the subcommand resolve to the REAL verb.
# Regression guard for the positional `OP="${1:-unknown}"` bug, where any
# leading flag (`-c`, `-C`, `--no-pager`, …) classified a mutation as a read:
# no flock, no lock token, and the hook then aborted the refs/heads/main write.
# Asserts on audit FIELDS (op/mode/lock_held), because a zero exit code proves
# nothing about whether the lock was actually taken.
test_r_global_flag_resolution() {
  say "test (r) global-flag subcommand resolution"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  # desc  expect_op  expect_mode  expect_lock  --  git args...
  chk_res() {
    local desc="$1" xop="$2" xmode="$3" xlock="$4"; shift 4
    "$NC_GIT" "$@" >/dev/null 2>&1 || true
    local gop gmode glock
    gop="$(last_wrapper_field op)"
    gmode="$(last_wrapper_field mode)"
    glock="$(last_wrapper_field lock_held)"
    if [ "$gop" = "$xop" ] && [ "$gmode" = "$xmode" ] && [ "$glock" = "$xlock" ]; then
      ok "(r) $desc → op=$gop mode=$gmode lock=$glock"
    else
      bad "(r) $desc → op=$gop mode=$gmode lock=$glock (want op=$xop mode=$xmode lock=$xlock)"
    fi
  }

  # -- mutations: must resolve past leading flags and TAKE the lock ----------
  echo r1 > "$MAIN/r1.txt"; git -C "$MAIN" add r1.txt
  chk_res "plain commit"                 commit normal 1 commit -q -m r1

  echo r2 > "$MAIN/r2.txt"; git -C "$MAIN" add r2.txt
  chk_res "-c ident… commit (THE BUG)"   commit normal 1 \
    -c user.name=T -c user.email=t@e commit -q -m r2

  echo r3 > "$MAIN/r3.txt"; git -C "$MAIN" add r3.txt
  chk_res "--attr-source HEAD commit"    commit normal 1 \
    --attr-source HEAD commit -q -m r3

  ensure_branch feat-r r-file
  chk_res "--no-pager merge"             merge  normal 1 --no-pager merge --ff-only feat-r -q

  # -- reads: must NOT over-lock (M2 read/write split must survive) ----------
  chk_res "plain status"                 status read 0 status --short
  chk_res "-C <other> status"            status read 0 -C "$TMPDIR" status --short
  chk_res "-c foo=bar status"            status read 0 -c foo=bar status --short
  chk_res "--version (no verb)"          unknown read 0 --version

  # -- authenticated shape: verb resolved AND credential still redacted ------
  chk_res "-c extraHeader… fetch"        fetch  normal 1 \
    -c "http.extraHeader=Authorization: Basic ghp_TESTSECRETVALUE" fetch origin
  if last_wrapper_field args | grep -q "ghp_TESTSECRETVALUE"; then
    bad "(r) credential leaked into audit args"
  else
    ok "(r) credential redacted in audit args"
  fi
}

# (s) M8: caller-supplied global options must not retarget a mutation.
# Regression guard for two live-verified vectors:
#   V1a  -C / --git-dir → the write lands in ANOTHER repo while the audit
#        reports $REPO_ROOT's unmoved HEAD (clean, locked, successful no-op).
#   V1b  --work-tree    → content injection; the GIT DIR IS UNCHANGED, so only
#        the --show-toplevel key catches it. Case (d) below MUST fail if the
#        probe is ever narrowed back to comparing the git dir alone.
#   V2   -c core.hooksPath → hook silenced on an otherwise-correct write.
# Asserts on audit fields AND the other repo's HEAD: a zero exit proves nothing
# about where the write landed.
test_s_redirect_refusal() {
  say "test (s) redirect / hook-disable refusal"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  local OTHER="$TMPDIR/other-repo"
  rm -rf "$OTHER"
  git init -q "$OTHER"
  git -C "$OTHER" -c user.email=t@e -c user.name=T commit -q --allow-empty -m other-base
  local OTHER_BEFORE
  OTHER_BEFORE="$(git -C "$OTHER" rev-parse HEAD)"

  # desc  expect_mode  expect_violation  --  git args...
  chk_ref() {
    local desc="$1" xmode="$2" xviol="$3"; shift 3
    "$NC_GIT" "$@" >/dev/null 2>&1 || true
    local gmode gviol
    gmode="$(last_wrapper_field mode)"
    gviol="$(last_wrapper_field violation)"
    if [ "$gmode" = "$xmode" ] && [ "$gviol" = "$xviol" ]; then
      ok "(s) $desc → mode=$gmode violation=${gviol:-none}"
    else
      bad "(s) $desc → mode=$gmode violation=${gviol:-none} (want mode=$xmode violation=${xviol:-none})"
    fi
  }

  # -- must REFUSE (mutations) ----------------------------------------------
  chk_ref "(a) -C other commit"      refused redirect \
    -C "$OTHER" commit --allow-empty -m HIJACK
  chk_ref "(b) -C other push"        refused redirect \
    -C "$OTHER" push origin main
  chk_ref "(c) --git-dir=other commit" refused redirect \
    --git-dir="$OTHER/.git" commit --allow-empty -m HIJACK
  chk_ref "(d) --work-tree other commit [git dir UNCHANGED]" refused redirect \
    --work-tree "$OTHER" commit --allow-empty -m INJECT
  chk_ref "(i) -c core.hooksPath commit" refused hooks_disabled \
    -c core.hooksPath=/dev/null commit --allow-empty -m NOHOOK

  # -- must ALLOW ------------------------------------------------------------
  # `tag --list` classifies as a mutation (takes the lock) but mutates nothing.
  chk_ref "(e) -C MAIN tag"          normal "" -C "$MAIN" tag --list
  chk_ref "(f) -C in-repo subdir tag" normal "" -C "$MAIN/scripts" tag --list
  chk_ref "(k) -c ident tag (M7)"    normal "" -c user.name=X tag --list
  chk_ref "(l) plain tag"            normal "" tag --list
  chk_ref "(g) -C other status"      read ""   -C "$OTHER" status --short
  chk_ref "(h) -C other log"         read ""   -C "$OTHER" log --oneline
  chk_ref "(j) -c hooksPath ls-files" read ""  -c core.hooksPath=/dev/null ls-files
  chk_ref "(m) -C with no value"     read ""   -C

  # (g) a read carrying a redirect must record where it actually pointed.
  "$NC_GIT" -C "$OTHER" status --short >/dev/null 2>&1 || true
  if [ "$(last_wrapper_field target)" = "$OTHER/.git" ]; then
    ok "(s) read audit carries target=$OTHER/.git"
  else
    bad "(s) read audit target='$(last_wrapper_field target)' (want $OTHER/.git)"
  fi

  # `git commit -C <commit>` is --reuse-message, NOT a redirect. The scan must
  # stop at the verb or this legitimate commit is refused fail-closed.
  echo s1 > "$MAIN/s1.txt"; git -C "$MAIN" add s1.txt
  chk_ref "(collision) commit -C HEAD" normal "" \
    commit -C HEAD --allow-empty-message --no-edit

  # -- the whole point: nothing landed in the other repo ----------------------
  local OTHER_AFTER
  OTHER_AFTER="$(git -C "$OTHER" rev-parse HEAD)"
  if [ "$OTHER_AFTER" = "$OTHER_BEFORE" ]; then
    ok "(s) other repo HEAD unchanged ($OTHER_BEFORE)"
  else
    bad "(s) other repo HEAD MOVED $OTHER_BEFORE → $OTHER_AFTER"
  fi
}

# (t) AC5 — the actual hole this closes: `git clean -fd` has no pre-clean hook,
# so the reference-transaction hook CANNOT catch it (ref-triggered, tree
# untouched by clean). The PATH shim routing the command through nc-git.sh is
# the ONLY mechanism that can snapshot an untracked file before clean deletes
# it. Prove both halves: routed-through-the-shim captures a real commit SHA;
# bypassing it (raw git, exactly what the unshimmed claude-cli/hermes-cli env
# used to hand the native Bash tool) leaves no snapshot and no audit trace.
test_t_clean_fd_snapshot() {
  say "test (t) AC5: clean -fd snapshot via wrapper vs. unguarded bypass"
  git -C "$MAIN" checkout -q main
  git -C "$MAIN" reset --hard origin/main -q || true

  # Mirror production topology before exercising clean -fd. In the real
  # /home/neuroclaw-v1, scripts/nc-git.sh + scripts/git-shim/git are tracked
  # and logs/ is .gitignore'd, so `git clean -fd` (no -x) never touches them.
  # This harness copied them onto disk with `cp`, not `git add` — track +
  # ignore them now so clean -fd exercises the real-world case instead of
  # deleting its own wrapper's infra as a pure test-fixture artifact.
  grep -q '^logs/$' "$MAIN/.gitignore" 2>/dev/null || echo "logs/" >> "$MAIN/.gitignore"
  git -C "$MAIN" add -f scripts/nc-git.sh scripts/git-shim/git .gitignore
  git -C "$MAIN" commit -q -m "test fixture: track wrapper + ignore logs (mirrors production)"

  # -- guarded path: route through the shim, exactly as the fixed providers do --
  echo "precious-untracked-work" > "$MAIN/at-risk.txt"
  if PATH="$SHIM_DIR:$PATH" bash -lc "git -C '$MAIN' clean -fd" >/dev/null 2>&1; then
    ok "(t) shim-routed clean -fd succeeded"
  else
    bad "(t) shim-routed clean -fd failed"
  fi
  if [ -e "$MAIN/at-risk.txt" ]; then
    bad "(t) at-risk.txt should have been removed by clean -fd"
  else
    ok "(t) at-risk.txt was removed (clean actually ran)"
  fi
  local snap
  snap="$(last_wrapper_field snapshot)"
  if [ -n "$snap" ] && git -C "$MAIN" cat-file -e "$snap" 2>/dev/null; then
    ok "(t) guarded clean -fd recorded a real snapshot commit ($snap)"
  else
    bad "(t) guarded clean -fd produced no usable snapshot SHA (got '${snap:-<empty>}')"
  fi

  # -- bypass path: raw git, no shim, no wrapper — the pre-fix behaviour --
  echo "precious-untracked-work-2" > "$MAIN/at-risk-2.txt"
  local before_lines after_lines
  before_lines="$(wc -l < "$MAIN/logs/git-audit.log" 2>/dev/null || echo 0)"
  git -C "$MAIN" clean -fd -q
  after_lines="$(wc -l < "$MAIN/logs/git-audit.log" 2>/dev/null || echo 0)"
  if [ -e "$MAIN/at-risk-2.txt" ]; then
    bad "(t) at-risk-2.txt should have been removed by the bypass clean -fd"
  else
    ok "(t) bypass clean -fd deleted the file with zero recovery path (the proven hole)"
  fi
  if [ "$after_lines" -eq "$before_lines" ]; then
    ok "(t) bypass clean -fd left NO audit trace (log line count unchanged: $before_lines) — proves clean has no hook to fall back on"
  else
    bad "(t) bypass clean -fd unexpectedly appended $((after_lines - before_lines)) audit line(s) — re-check the hook-independence assumption"
  fi
}

# Run all tests.
test_tracked_exec_bits
test_a_worktree_unaffected
test_b_direct_merge_shadow_and_enforce
test_c_ncgit_merge_succeeds
test_d_concurrent_serialize
test_e_stale_reclaim
test_f_kill_switch
test_g_self_update_detached
test_h_drift_restore
test_i_audit_log_unwritable
test_j_read_bypass_lock
test_k_no_recursion_under_shim
test_l_worktree_exempt
test_m_path_shadow_drift
test_n_bashrun_path_unchanged
test_o_provider_env_attribution
test_p_tmux_env_no_recursion
test_q_audit_redaction
test_r_global_flag_resolution
test_s_redirect_refusal
test_t_clean_fd_snapshot

printf '\n'
if [ "$FAILED" -eq 0 ]; then
  ok "ALL TESTS PASSED ($PASSED/$((PASSED+FAILED)))"
  exit 0
else
  bad "TESTS FAILED ($PASSED passed, $FAILED failed)"
  exit 1
fi

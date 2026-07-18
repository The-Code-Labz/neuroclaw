#!/usr/bin/env bash
# nc-git.sh — serialized, audited git wrapper for the shared main checkout.
#
# WHY: /home/neuroclaw-v1 is the stable deploy tree. Direct `git merge`/`checkout`
# from any session races and has caused concurrent/wrong-state merges and branch
# drift. This wrapper serializes writers, carries a lock token, and writes a
# forensic audit log. Worktrees are NOT affected — this only governs the main
# checkout.
#
# USAGE:
#   scripts/nc-git.sh <git-args...>
#   NC_GIT_SELF_UPDATE=1 scripts/nc-git.sh fetch origin main
#   NC_GIT_UNSAFE=1 scripts/nc-git.sh merge --ff-only some-branch
#
# ENV:
#   NC_GIT_REPO_ROOT       repo to guard (default: /home/neuroclaw-v1)
#   LOCK_WAIT_S            max seconds to wait for the flock (default: 60)
#   NC_GIT_ENFORCE         1=reference-transaction hook hard-blocks raw writes
#   NC_GIT_LOCK_DISABLED   1=kill switch — skip lock entirely
#   NC_GIT_UNSAFE          1=audited emergency override (still takes the lock)
#   NC_GIT_SELF_UPDATE     1=update.sh sanctioned path (detached HEAD allowed)
#   NC_GIT_LOCK_TOKEN      inherited token for nested calls
set -euo pipefail

REPO_ROOT="${NC_GIT_REPO_ROOT:-/home/neuroclaw-v1}"
LOCK_FILE="$REPO_ROOT/.git/nc-checkout.lock"
STATE_FILE="$REPO_ROOT/.git/nc-checkout.lock.state"
LOG_FILE="$REPO_ROOT/logs/git-audit.log"
LOCK_WAIT_S="${LOCK_WAIT_S:-60}"
NC_GIT_ENFORCE="${NC_GIT_ENFORCE:-0}"
NC_GIT_LOCK_DISABLED="${NC_GIT_LOCK_DISABLED:-0}"
NC_GIT_UNSAFE="${NC_GIT_UNSAFE:-0}"

# M1: pin a shim-immune real git binary. Internal bare `git` calls in this
# script must never re-resolve through a PATH shim, or an exec-path shim
# would recursively re-exec this wrapper and fork-bomb the host.
# Note: `command -p type -P git` is NOT safe because `type` is a shell builtin
# and its `-P` flag searches the inherited PATH. We reset PATH to the system
# default via `getconf PATH` (with a portable fallback) before resolving `git`.
NC_GIT_REAL_GIT="${NC_GIT_REAL_GIT:-$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git)}"
if [ -z "$NC_GIT_REAL_GIT" ] || [ ! -x "$NC_GIT_REAL_GIT" ]; then
  echo "nc-git: cannot locate a real git binary" >&2
  exit 1
fi
# Ensure git's own internal subprocesses find the real git first, even if a
# PATH shim is active in the caller. This prevents noisy (but reentrancy-token
# safe) recursive wrapper forks during porcelain operations.
REAL_GIT_DIR="$(dirname "$NC_GIT_REAL_GIT")"
export PATH="$REAL_GIT_DIR${PATH:+:$PATH}"

# Inherit or default agent/session attribution.
NC_AGENT="${NC_AGENT:-${AGENT:-}}"
NC_SESSION="${NC_SESSION:-${SESSION:-}}"

# Make sure the audit log directory exists (best-effort: an unwritable log must
# never abort a valid git operation).
mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true

# --- helpers ---------------------------------------------------------------

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Lightweight JSON audit line. Pass key/value pairs.
write_audit() {
  python3 - "$@" <<'PY'
import json, sys
pairs = sys.argv[1:]
obj = {}
for i in range(0, len(pairs), 2):
    obj[pairs[i]] = pairs[i+1] if i+1 < len(pairs) else ""
print(json.dumps(obj, ensure_ascii=False))
PY
}

append_audit() {
  local line
  line="$(write_audit "$@")" || line='{"error":"audit_json_failed"}'
  printf '%s\n' "$line" >> "$LOG_FILE" 2>/dev/null || true
}

# Read the lock state file if it exists and looks like ours.
read_state() {
  [ -f "$STATE_FILE" ] || return 1
  # Expected format: PID TOKEN AGENT SESSION OP TS
  cat "$STATE_FILE"
}

# Check whether a pid is alive.
pid_alive() {
  kill -0 "$1" 2>/dev/null
}

# Generate a random token.
make_token() {
  openssl rand -hex 16 2>/dev/null || cat /dev/urandom | tr -dc 'a-f0-9' | head -c 32
}

# Determine HEAD commit before/after.
head_sha() {
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo "unknown"
}

# --- main ------------------------------------------------------------------

OP="${1:-unknown}"
ARGS="$*"

# M2: read/write split. Mutating ops take the flock; read-only ops bypass
# lock+state entirely so a long merge cannot hard-fail `git status` after 60s.
# Matches self-update.ts NC_GIT_MUTATIONS plus rebase/cherry-pick/push/commit/
# update-ref.
is_mutation() {
  case "$1" in
    fetch|checkout|merge|reset|tag|stash|rebase|cherry-pick|push|commit|update-ref) return 0 ;;
    *) return 1 ;;
  esac
}

if ! is_mutation "$OP"; then
  OLD_HEAD="$(head_sha)"
  set +e
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
  RC=$?
  set -e
  NEW_HEAD="$(head_sha)"
  append_audit \
    ts "$(ts)" \
    pid "$$" \
    agent "$NC_AGENT" \
    session "$NC_SESSION" \
    op "$OP" \
    args "$ARGS" \
    old_head "$OLD_HEAD" \
    new_head "$NEW_HEAD" \
    lock_held "0" \
    token_ok "0" \
    mode "read" \
    result "$RC"
  exit "$RC"
fi

# Kill switch: still log, but skip all locking.
if [ "$NC_GIT_LOCK_DISABLED" = "1" ]; then
  OLD_HEAD="$(head_sha)"
  set +e
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
  RC=$?
  set -e
  NEW_HEAD="$(head_sha)"
  append_audit \
    ts "$(ts)" \
    pid "$$" \
    agent "$NC_AGENT" \
    session "$NC_SESSION" \
    op "$OP" \
    args "$ARGS" \
    old_head "$OLD_HEAD" \
    new_head "$NEW_HEAD" \
    lock_held "0" \
    token_ok "0" \
    mode "disabled" \
    result "$RC"
  exit "$RC"
fi

# Reentrancy (M4): if we already hold the token from an outer nc-git invocation,
# skip re-acquiring the flock to avoid self-deadlock.
if [ -n "${NC_GIT_LOCK_TOKEN:-}" ]; then
  STATE="$(read_state)" || STATE=""
  if [ -n "$STATE" ]; then
    OLD_PID="$(printf '%s' "$STATE" | awk '{print $1}')"
    OLD_TOKEN="$(printf '%s' "$STATE" | awk '{print $2}')"
    if [ "$OLD_TOKEN" = "$NC_GIT_LOCK_TOKEN" ] && pid_alive "$OLD_PID"; then
      OLD_HEAD="$(head_sha)"
      set +e
      "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
      RC=$?
      set -e
      NEW_HEAD="$(head_sha)"
      append_audit \
        ts "$(ts)" \
        pid "$$" \
        agent "$NC_AGENT" \
        session "$NC_SESSION" \
        op "$OP" \
        args "$ARGS" \
        old_head "$OLD_HEAD" \
        new_head "$NEW_HEAD" \
        lock_held "1" \
        token_ok "1" \
        mode "nested" \
        result "$RC"
      exit "$RC"
    fi
  fi
fi

TOKEN="$(make_token)"

# Acquire the flock with a timeout. We keep the fd in a dedicated variable so
# the kernel releases it automatically when this process exits.
exec {LOCK_FD}>>"$LOCK_FILE"

if ! flock -w "$LOCK_WAIT_S" "$LOCK_FD"; then
  HOLDER=""
  STATE="$(read_state)" || STATE=""
  if [ -n "$STATE" ]; then
    HOLDER_PID="$(printf '%s' "$STATE" | awk '{print $1}')"
    HOLDER_OP="$(printf '%s' "$STATE" | awk '{print $5}')"
    HOLDER_TS="$(printf '%s' "$STATE" | awk '{print $6}')"
    if pid_alive "$HOLDER_PID"; then
      HOLDER=" pid=$HOLDER_PID op=$HOLDER_OP since=$HOLDER_TS"
    else
      HOLDER=" (recorded holder pid=$HOLDER_PID is dead; kernel will auto-release)"
    fi
  fi
  cat >&2 <<EOF

✗ checkout lock is held by another session.$HOLDER
  Wait up to ${LOCK_WAIT_S}s or investigate the holder. To bypass (audited):
    NC_GIT_UNSAFE=1 scripts/nc-git.sh $*
  To disable the lock entirely:
    NC_GIT_LOCK_DISABLED=1 git $*

EOF
  append_audit \
    ts "$(ts)" \
    pid "$$" \
    agent "$NC_AGENT" \
    session "$NC_SESSION" \
    op "$OP" \
    args "$ARGS" \
    old_head "$(head_sha)" \
    new_head "$(head_sha)" \
    lock_held "0" \
    token_ok "0" \
    mode "timeout" \
    result "1"
  exit 1
fi

# We now hold the lock. Reclaim stale state cosmetically (M5): never unlink
# the lockfile — just overwrite the state.
STATE="$(read_state)" || STATE=""
if [ -n "$STATE" ]; then
  OLD_PID="$(printf '%s' "$STATE" | awk '{print $1}')"
  if [ -n "${OLD_PID:-}" ] && ! pid_alive "$OLD_PID"; then
    echo "nc-git: reclaiming stale lock state from dead pid $OLD_PID (lockfile kept)" >&2
  fi
fi

printf '%s\n' "$$ $TOKEN $NC_AGENT $NC_SESSION $OP $(ts)" > "$STATE_FILE"

OLD_HEAD="$(head_sha)"

set +e
NC_GIT_LOCK_TOKEN="$TOKEN" "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
RC=$?
set -e

NEW_HEAD="$(head_sha)"

append_audit \
  ts "$(ts)" \
  pid "$$" \
  agent "$NC_AGENT" \
  session "$NC_SESSION" \
  op "$OP" \
  args "$ARGS" \
  old_head "$OLD_HEAD" \
  new_head "$NEW_HEAD" \
  lock_held "1" \
  token_ok "1" \
  mode "normal" \
  result "$RC"

exit "$RC"

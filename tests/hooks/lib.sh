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

#!/usr/bin/env bash
# Tests for two defects that took the deploy tree down on 2026-07-31:
#   1. nc-git.sh ran `git -C "$REPO_ROOT" "$@"` unconditionally, so a command
#      issued in ANOTHER repo was silently redirected onto the deploy tree.
#   2. The hooks read $NC_GIT_ENFORCE before .git/nc-git-enforce, and .env sets
#      NC_GIT_ENFORCE=0 which every agent subprocess inherits — so the guards
#      were advisory for exactly the callers they were written to stop.
#
# Everything runs in throwaway repos under /tmp. Nothing touches the real tree.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
NCGIT="$REPO/scripts/nc-git.sh"

REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
[ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git

FAILURES=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; FAILURES=$((FAILURES + 1)); }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi; }

mk_repo() { # dir  first-file-content
  local d="$1"
  mkdir -p "$d"
  "$REAL_GIT" init -q -b main "$d"
  "$REAL_GIT" -C "$d" config user.email t@example.com
  "$REAL_GIT" -C "$d" config user.name  t
  echo "$2" > "$d/marker.txt"
  "$REAL_GIT" -C "$d" add marker.txt
  "$REAL_GIT" -C "$d" commit -qm init
}

echo "== nc-git.sh caller-cwd gate =="

# 1. A command issued inside ANOTHER repo must act on that repo, not REPO_ROOT.
#    This is the 2026-07-31 vector: `checkout -b` in /tmp landed on the deploy tree.
DEPLOY="$(mktemp -d)/deploy"; OTHER="$(mktemp -d)/other"
mk_repo "$DEPLOY" deploy-content
mk_repo "$OTHER"  other-content
( cd "$OTHER" && NC_GIT_REPO_ROOT="$DEPLOY" bash "$NCGIT" checkout -q -b feature-x ) >/dev/null 2>&1
assert_eq "branch created in the CALLER's repo" "feature-x" \
  "$("$REAL_GIT" -C "$OTHER" rev-parse --abbrev-ref HEAD)"
assert_eq "deploy tree left on main" "main" \
  "$("$REAL_GIT" -C "$DEPLOY" rev-parse --abbrev-ref HEAD)"
rm -rf "$DEPLOY" "$OTHER"

# 2. A command issued from a NON-repo directory must not be redirected either.
#    (`git clone /tmp/...` from /tmp was the first line of the real incident.)
DEPLOY="$(mktemp -d)/deploy"; NOWHERE="$(mktemp -d)"
mk_repo "$DEPLOY" deploy-content
out="$( cd "$NOWHERE" && NC_GIT_REPO_ROOT="$DEPLOY" bash "$NCGIT" rev-parse --show-toplevel 2>&1 )"
case "$out" in
  *"$DEPLOY"*) fail "non-repo cwd must not resolve to the deploy tree (got '$out')" ;;
  *)           pass "non-repo cwd is not redirected to the deploy tree" ;;
esac
rm -rf "$DEPLOY" "$NOWHERE"

# 3. Inside the deploy tree itself the wrapper must still wrap (not regress).
DEPLOY="$(mktemp -d)/deploy"
mk_repo "$DEPLOY" deploy-content
( cd "$DEPLOY" && NC_GIT_REPO_ROOT="$DEPLOY" bash "$NCGIT" checkout -q -b wrapped ) >/dev/null 2>&1
assert_eq "wrapper still operates on its own root" "wrapped" \
  "$("$REAL_GIT" -C "$DEPLOY" rev-parse --abbrev-ref HEAD)"
rm -rf "$DEPLOY"

echo
echo "== hooks: on-disk enforce flag is authoritative =="

# 4. NC_GIT_ENFORCE=0 in the environment must NOT disarm a hook whose on-disk
#    flag says 1. This is the exact shape of the .env leak.
d="$(mktemp -d)"
mk_repo "$d" content
echo 1 > "$d/.git/nc-git-enforce"
mkdir -p "$d/.git/hooks"
cp "$REPO/scripts/hooks/post-checkout" "$d/.git/hooks/post-checkout"
chmod +x "$d/.git/hooks/post-checkout"
NC_GIT_REPO_ROOT="$d" NC_GIT_ENFORCE=0 \
  "$REAL_GIT" -C "$d" checkout -q -b drifted >/dev/null 2>&1
assert_eq "env NC_GIT_ENFORCE=0 cannot disarm the drift guard" "main" \
  "$("$REAL_GIT" -C "$d" rev-parse --abbrev-ref HEAD)"
assert_eq "audit records enforce as 1 from the file" "1" \
  "$(grep -ao '"mode": "would-restore", "result": "[01]"' "$d/logs/git-audit.log" 2>/dev/null | tail -1 | grep -o '[01]"$' | tr -d '"')"
rm -rf "$d"

# 5. With the on-disk flag absent, the guard stays permissive (fresh clone).
d="$(mktemp -d)"
mk_repo "$d" content
mkdir -p "$d/.git/hooks"
cp "$REPO/scripts/hooks/post-checkout" "$d/.git/hooks/post-checkout"
chmod +x "$d/.git/hooks/post-checkout"
NC_GIT_REPO_ROOT="$d" NC_GIT_ENFORCE=1 \
  "$REAL_GIT" -C "$d" checkout -q -b drifted >/dev/null 2>&1
assert_eq "no flag file => permissive, and env cannot arm it" "drifted" \
  "$("$REAL_GIT" -C "$d" rev-parse --abbrev-ref HEAD)"
rm -rf "$d"

echo
if [ "$FAILURES" -eq 0 ]; then echo "ALL PASS"; exit 0; fi
echo "$FAILURES FAILURE(S)"; exit 1

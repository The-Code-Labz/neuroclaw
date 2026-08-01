#!/usr/bin/env bash
# Tests for the four holes left open after the isolation branch merged:
#   1. post-checkout let NC_GIT_UNSAFE / NC_GIT_LOCK_DISABLED skip the drift
#      restore — the same flag agents already reach for to get past the lock.
#   2. A foreign `git merge` passed the lineage anchor, because a merge commit
#      descends from the anchor via its FIRST parent.
#   3. built_on_main suppressed the restore for merge/cherry-pick/revert, which
#      DO write the working tree, stranding foreign content.
#   4. install-git-hooks.sh installed with a truncating cp.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
HOOK="$REPO/scripts/hooks/reference-transaction"
PCO="$REPO/scripts/hooks/post-checkout"

REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
[ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git

FAILURES=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; FAILURES=$((FAILURES + 1)); }
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi; }

mk() { # dir -> repo on main with two commits; echoes anchor (root commit)
  local d="$1"
  "$REAL_GIT" init -q -b main "$d"
  "$REAL_GIT" -C "$d" config user.email t@e.com
  "$REAL_GIT" -C "$d" config user.name t
  echo one > "$d/file.txt"; "$REAL_GIT" -C "$d" add file.txt; "$REAL_GIT" -C "$d" commit -qm one
  echo two > "$d/file.txt"; "$REAL_GIT" -C "$d" commit -qam two
  "$REAL_GIT" -C "$d" rev-list --max-parents=0 main | tail -1
}

foreign_branch() { # dir -> creates disjoint branch 'alien'; echoes its sha
  local d="$1" sha
  "$REAL_GIT" -C "$d" checkout -q --orphan alien
  "$REAL_GIT" -C "$d" rm -rfq --cached . 2>/dev/null || true
  rm -f "$d/file.txt"
  echo alien > "$d/alien.txt"; "$REAL_GIT" -C "$d" add alien.txt
  "$REAL_GIT" -C "$d" commit -qm "alien root"
  sha="$("$REAL_GIT" -C "$d" rev-parse HEAD)"
  "$REAL_GIT" -C "$d" checkout -q -f main
  rm -f "$d/alien.txt"
  echo "$sha"
}

echo "== 1. drift guard ignores the unsafe bypass =="
for flag in NC_GIT_UNSAFE NC_GIT_LOCK_DISABLED ALLOW_MAIN_COMMIT; do
  d="$(mktemp -d)"; mk "$d" >/dev/null
  mkdir -p "$d/.git/hooks"; cp "$PCO" "$d/.git/hooks/post-checkout"; chmod +x "$d/.git/hooks/post-checkout"
  echo 1 > "$d/.git/nc-git-enforce"
  "$REAL_GIT" -C "$d" branch -q side
  env NC_GIT_REPO_ROOT="$d" "$flag"=1 "$REAL_GIT" -C "$d" checkout -q side >/dev/null 2>&1
  assert_eq "$flag=1 cannot skip the drift restore" "main" \
    "$("$REAL_GIT" -C "$d" rev-parse --abbrev-ref HEAD)"
  rm -rf "$d"
done

echo
echo "== 2. a foreign merge is refused even under a GOOD anchor =="
d="$(mktemp -d)"; anchor="$(mk "$d")"
alien="$(foreign_branch "$d")"
mkdir -p "$d/.git/hooks"; cp "$HOOK" "$d/.git/hooks/reference-transaction"; chmod +x "$d/.git/hooks/reference-transaction"
echo "$anchor" > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" merge --allow-unrelated-histories --no-edit "$alien" >/dev/null 2>&1
assert_eq "foreign merge does not move main" "$before" "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq "foreign merge leaves no alien file" "no" \
  "$([ -e "$d/alien.txt" ] && echo yes || echo no)"
rm -rf "$d"

echo
echo "== 3. an ORDINARY commit and merge still succeed under a good anchor =="
d="$(mktemp -d)"; anchor="$(mk "$d")"
mkdir -p "$d/.git/hooks"; cp "$HOOK" "$d/.git/hooks/reference-transaction"; chmod +x "$d/.git/hooks/reference-transaction"
echo "$anchor" > "$d/.git/nc-git-anchor"
echo three > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -qam three >/dev/null 2>&1
assert_eq "same-lineage commit still allowed" "three" "$(cat "$d/file.txt")"
"$REAL_GIT" -C "$d" checkout -q -b topic
echo four > "$d/other.txt"; "$REAL_GIT" -C "$d" add other.txt; "$REAL_GIT" -C "$d" commit -qm four
"$REAL_GIT" -C "$d" checkout -q main
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" merge --no-ff --no-edit topic >/dev/null 2>&1
assert_eq "same-lineage MERGE still allowed" "yes" \
  "$([ -e "$d/other.txt" ] && echo yes || echo no)"
rm -rf "$d"

echo
echo "== 4. install-git-hooks.sh installs atomically =="
grep -q 'mv -f' "$REPO/scripts/install-git-hooks.sh" \
  && pass "installer uses an atomic rename" \
  || fail "installer still installs with a truncating cp"
if grep -qE '^\s*cp "\$src" "\$dest"' "$REPO/scripts/install-git-hooks.sh"; then
  fail "installer still contains the direct cp onto the live hook"
else
  pass "no direct cp onto the live hook path"
fi

echo
if [ "$FAILURES" -eq 0 ]; then echo "ALL PASS"; exit 0; fi
echo "$FAILURES FAILURE(S)"; exit 1

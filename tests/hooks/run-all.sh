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
assert_contains "refusal explains itself"           "$out"    "foreign lineage"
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

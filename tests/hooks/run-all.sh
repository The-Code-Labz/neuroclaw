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

# 10. A prepared/committed transaction (no refusal) does NOT trigger a restore.
#
# `update-ref refs/heads/other HEAD` succeeds — it never hits the anchor's
# refusal branch, so no marker is ever written and no "aborted" phase fires
# with a marker present. This verifies the restore path stays silent on the
# ordinary allow path, not that an unrelated abort is ignored (see test 11
# for the latter, via the sweep).
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
echo dirty > "$d/file.txt"
# Aborting a ref update on a *different* ref must leave the dirty tree alone.
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" update-ref refs/heads/other HEAD 2>/dev/null || true
assert_eq "no-refusal transaction leaves tree alone" "dirty" "$(cat "$d/file.txt")"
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

echo
if [ "$FAILURES" -eq 0 ]; then echo "ALL PASS"; exit 0; fi
echo "$FAILURES FAILURE(S)"; exit 1

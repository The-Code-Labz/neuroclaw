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
# NC_GIT_REPO_ROOT on EVERY hook-firing command, including ones that touch no
# main ref: the hook defaults REPO_ROOT to the real deploy tree, so an unset
# invocation would run the hook against /home/neuroclaw-v1.
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" checkout -q -b side
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" branch -D main >/dev/null 2>&1 || true
assert_eq "main deletion refused" "refs/heads/main" \
  "$("$REAL_GIT" -C "$d" for-each-ref --format='%(refname)' refs/heads/main)"
rm -rf "$d"

# 6. An agent branch is unaffected by the guard.
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" checkout -q -b agent/thing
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
# refusal branch, so no marker is ever written. This verifies the restore
# machinery stays silent on the ordinary allow path. It does NOT exercise an
# "aborted" phase at all — no abort happens here (see test 12 for a genuine
# "aborted, but not by us" case).
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
echo dirty > "$d/file.txt"
# update-ref succeeds — no "aborted" phase ever fires here, so of course the
# tree is untouched; this is checking the allow path, not an abort.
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

# 12. An abort NOT caused by our refusal must not restore.
#
# This is the property the brief names explicitly: the restore must fire
# ONLY when this hook refused the transaction. Tests 8-11 never produce a
# genuine "aborted, but not by us" phase, so none of them exercise the
# `[ -f "$MARKER" ]` guard. This one does, via the hook's pre-existing
# would-block path: NC_GIT_ENFORCE=1 with no valid NC_GIT_LOCK_TOKEN refuses
# a *same-lineage* write to refs/heads/main and exits 1 from the bottom of
# the hook — a real "aborted" phase fires — but the anchor's refusal branch
# (the only place that writes a marker) is never entered, since lineage_ok=1
# for a same-lineage value. No marker exists for this PPID, so the restore
# must not fire.
#
# Uses a no-op `update-ref <sha> <sha>` rather than `git commit` to trigger
# the would-block path deliberately: a failed `git commit` still holds
# `.git/index.lock` when its own "aborted" phase runs, which makes
# `read-tree --reset -u` fail regardless of the marker guard — a discovery
# made while verifying this test actually discriminates (see task-2-report.md).
# That would make this test pass for the wrong reason. update-ref holds no
# such lock, so it cleanly isolates the guard being tested.
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
echo dirty > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" NC_GIT_ENFORCE=1 \
  "$REAL_GIT" -C "$d" update-ref refs/heads/main "$before" "$before" >/dev/null 2>&1 || true
assert_eq "main unmoved by would-block abort" "$before" "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq "unrelated abort leaves dirty tree alone" "dirty" "$(cat "$d/file.txt")"
rm -rf "$d"

# 13. A refused write that never touched the working tree must NOT restore.
#
# This is the C1 regression. `update-ref` writes no working tree at all, yet
# the old unconditional `read-tree --reset -u HEAD` in the "aborted" phase ran
# anyway and reverted the user's tracked modification back to HEAD.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
echo MY-UNCOMMITTED-WORK > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" update-ref refs/heads/main "$foreign" >/dev/null 2>&1 || true
assert_eq "refused update-ref leaves main unmoved" "$before" "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq "refused update-ref preserves uncommitted tracked work" \
  "MY-UNCOMMITTED-WORK" "$(cat "$d/file.txt")"
assert_contains "skipped restore is audited" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" "restore-skipped"
rm -rf "$d"

# 14. A refused `reset --hard` DOES still restore — git wrote the tree before
# finalising the ref, so the tree it leaves behind is the foreign content, not
# anybody's work. Guards the fix in test 13 from over-correcting into a no-op.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "refused reset --hard still restores the tree" "two" "$(cat "$d/file.txt")"
assert_eq "foreign file removed by the restore" "no" \
  "$([ -e "$d/alien.txt" ] && echo yes || echo no)"
assert_contains "restore is audited as performed" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" '"mode": "restored"'
rm -rf "$d"

# 15. A refusal raised FROM A WORKTREE must not touch the deploy tree.
#
# The hook's REPO_ROOT is the deploy tree no matter who invoked it, so the old
# code reset the deploy tree's files for a command issued in a worktree that
# never went near them.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" > "$d/.git/nc-git-anchor"
wtparent="$(mktemp -d)"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" worktree add -q -b agent/thing "$wtparent/wt" main >/dev/null 2>&1
echo MY-UNCOMMITTED-WORK > "$d/file.txt"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$wtparent/wt" update-ref refs/heads/main "$foreign" >/dev/null 2>&1 || true
assert_eq "worktree-raised refusal leaves main unmoved" "$before" "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq "worktree-raised refusal leaves the deploy tree untouched" \
  "MY-UNCOMMITTED-WORK" "$(cat "$d/file.txt")"
rm -rf "$d" "$wtparent"

echo
echo "== anchor observability =="

# 16. A missing anchor stays permissive but is audited (C4).
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "missing anchor → still inert" "$foreign" "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_contains "missing anchor is audited" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" "anchor-absent"
rm -rf "$d"

# 17. A whitespace-only anchor is likewise inert AND audited.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
printf '   \n\t\n' > "$d/.git/nc-git-anchor"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "blank anchor → still inert" "$foreign" "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_contains "blank anchor is audited" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" "anchor-absent"
rm -rf "$d"

# 18. An anchor naming an object that isn't in the store gets its OWN message
# and audit mode — not "foreign lineage", which would send an operator hunting
# for a foreign repository that does not exist (C5).
d="$(mk_repo)"
install_hook "$d" "$HOOK_SRC"
echo 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
echo three > "$d/file.txt"
out="$(NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -qam three 2>&1)" || true
assert_eq "unresolvable anchor blocks a legitimate commit" "$before" \
  "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_contains "message blames the anchor file, not a foreign repo" \
  "$out" "lineage anchor file itself is unusable"
assert_contains "message names the anchor path" "$out" ".git/nc-git-anchor"
assert_contains "unresolvable anchor has its own audit mode" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" "anchor-unresolvable"
assert_eq "unresolvable-anchor refusal never restores" "three" "$(cat "$d/file.txt")"
rm -rf "$d"

# 19. A TRUNCATED anchor still resolves — abbreviated OIDs are valid to git, so
# they must not be misreported as a bad anchor file.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
root_commit "$d" | cut -c1-8 > "$d/.git/nc-git-anchor"
echo three > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -qam three >/dev/null 2>&1 || true
assert_eq "truncated anchor still allows same-lineage work" "three" "$(cat "$d/file.txt")"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
out="$(NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" 2>&1)" || true
assert_eq "truncated anchor still refuses foreign lineage" "$before" \
  "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_contains "truncated anchor refuses as foreign, not as unresolvable" \
  "$out" "foreign lineage"
rm -rf "$d"

echo
echo "== restore discrimination under a broken anchor =="

# These all run with the anchor in a state where it refuses EVERYTHING —
# resolvable but not an ancestor of main (a legitimate history rebuild, or a
# human doing post-clobber recovery), or unresolvable. That is precisely when
# an operator is working by hand, and precisely when wiping their tree is worst.

# 20. A commit refused because the anchor is not an ancestor of main must NOT
# restore. The tree matches the new commit because the commit was built FROM
# it, not because git overwrote it.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
echo "$foreign" > "$d/.git/nc-git-anchor"   # resolvable, but NOT an ancestor of main
before="$("$REAL_GIT" -C "$d" rev-parse main)"
echo STAGED-WORK > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" add file.txt
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -qm staged >/dev/null 2>&1 || true
assert_eq "non-ancestor anchor still refuses the commit" "$before" \
  "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq "refused commit does not wipe staged work" "STAGED-WORK" "$(cat "$d/file.txt")"
assert_contains "refused commit is audited as restore-skipped" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" "restore-skipped"
rm -rf "$d"

# 21. Same, for `commit --amend`. This one does NOT satisfy
# `merge-base --is-ancestor <old> <new>` — an amend replaces main's tip rather
# than extending it — so it is caught by the matching-first-parent half of
# built_on_main. Without that half the amend's work is wiped.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
echo "$foreign" > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
echo AMEND-WORK > "$d/file.txt"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" add file.txt
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" commit -q --amend -m amended >/dev/null 2>&1 || true
assert_eq "non-ancestor anchor still refuses the amend" "$before" \
  "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq "refused amend does not wipe the work being amended" "AMEND-WORK" "$(cat "$d/file.txt")"
rm -rf "$d"

# 22. A `reset --hard` refused because the anchor is UNRESOLVABLE must still
# restore. Git had already overwritten the tree, so skipping the restore here
# leaves the deploy tree — and therefore the running dashboard — on another
# project's files.
d="$(mk_repo)"
foreign="$(mk_foreign_commit "$d")"
install_hook "$d" "$HOOK_SRC"
echo 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' > "$d/.git/nc-git-anchor"
before="$("$REAL_GIT" -C "$d" rev-parse main)"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" reset --hard "$foreign" >/dev/null 2>&1 || true
assert_eq "unresolvable anchor still refuses the reset" "$before" \
  "$("$REAL_GIT" -C "$d" rev-parse main)"
assert_eq "reset refused on a bad anchor still restores the tree" "two" \
  "$(cat "$d/file.txt" 2>/dev/null || echo MISSING)"
assert_eq "foreign content does not survive a bad-anchor refusal" "no" \
  "$([ -e "$d/alien.txt" ] && echo yes || echo no)"
assert_contains "bad-anchor reset is audited as restored" \
  "$(cat "$d/logs/git-audit.log" 2>/dev/null || echo '')" '"mode": "restored"'
rm -rf "$d"

# 23. Branch CREATION writes the tree first, so it must restore. `checkout -b
# main <foreign>` reports $oldval as all-zeros, which merge-base cannot be asked
# about — the reason built_on_main falls through to the diff there instead of
# assuming "not a write".
d="$(mktemp -d)"
"$REAL_GIT" init -q -b trunk "$d"
"$REAL_GIT" -C "$d" config user.email t@example.com
"$REAL_GIT" -C "$d" config user.name t
echo one > "$d/file.txt"
"$REAL_GIT" -C "$d" add file.txt
"$REAL_GIT" -C "$d" commit -qm one
"$REAL_GIT" -C "$d" checkout -q --orphan foreign
"$REAL_GIT" -C "$d" rm -rfq --cached . 2>/dev/null || true
rm -f "$d/file.txt"
echo alien > "$d/alien.txt"
"$REAL_GIT" -C "$d" add alien.txt
"$REAL_GIT" -C "$d" commit -qm "foreign root"
foreign="$("$REAL_GIT" -C "$d" rev-parse HEAD)"
"$REAL_GIT" -C "$d" checkout -q -f trunk
rm -f "$d/alien.txt"
install_hook "$d" "$HOOK_SRC"
"$REAL_GIT" -C "$d" rev-list --max-parents=0 trunk | tail -1 > "$d/.git/nc-git-anchor"
NC_GIT_REPO_ROOT="$d" "$REAL_GIT" -C "$d" checkout -q -b main "$foreign" >/dev/null 2>&1 || true
assert_eq "foreign branch creation refused" "" \
  "$("$REAL_GIT" -C "$d" for-each-ref --format='%(refname)' refs/heads/main)"
assert_eq "refused creation does not strand foreign content" "no" \
  "$([ -e "$d/alien.txt" ] && echo yes || echo no)"
rm -rf "$d"

echo
echo "== external-project.sh =="

EP="$REPO/scripts/external-project.sh"

# 12. Refuses a name containing path separators (guard #1: name format).
out="$(NC_EXTERNAL_ROOT=/tmp "$EP" ../neuroclaw-v1/evil 2>&1)" || true
assert_contains "rejects path traversal" "$out" "refus"

# 12b. Refuses a clean name whose destination resolves inside the deploy tree (guard #2: readlink check).
out="$(NC_EXTERNAL_ROOT=/home/neuroclaw-v1/subdir "$EP" evil 2>&1)" || true
assert_contains "rejects destination inside deploy tree" "$out" "refus"

# 13. Creates the workspace and prints its path.
tmproot="$(mktemp -d)"
out="$(NC_EXTERNAL_ROOT="$tmproot" "$EP" demoproj 2>&1)" || true
assert_eq "creates the workspace dir" "yes" "$([ -d "$tmproot/demoproj" ] && echo yes || echo no)"
assert_contains "prints the destination path" "$out" "$tmproot/demoproj"
rm -rf "$tmproot"

echo
if [ "$FAILURES" -eq 0 ]; then echo "ALL PASS"; exit 0; fi
echo "$FAILURES FAILURE(S)"; exit 1

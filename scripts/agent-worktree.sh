#!/usr/bin/env bash
# agent-worktree.sh — per-agent isolated git worktrees.
#
# WHY: multiple agents editing the shared /home/neuroclaw-v1 checkout collide —
# they switch each other's branch, sweep each other's WIP into commits, and race
# on the index. The fix is one worktree per agent: a separate working directory
# with its own branch, sharing the same git object store. No collisions, full
# history, and the shared main checkout stays the stable deploy tree.
#
# SANCTIONED MERGE FLOW: when your branch is ready, merge to main must use the
# serialized wrapper from the main checkout:
#     cd /home/neuroclaw-v1
#     scripts/nc-git.sh merge --ff-only agent/<name>
# See CLAUDE.md for the full coordination-lock rules.
#
# USAGE:
#   scripts/agent-worktree.sh new <name> [base-branch]   # create isolated worktree (base default: main)
#   scripts/agent-worktree.sh list                        # show all worktrees (path + branch + HEAD)
#   scripts/agent-worktree.sh status                      # staleness audit: ahead/behind main, uncommitted
#                                                          #   files, days since last commit — flags what's
#                                                          #   safe to prune vs needs a look
#   scripts/agent-worktree.sh rm  <name>                  # remove one worktree (must be clean; any root)
#   scripts/agent-worktree.sh prune [--yes] [--branches]  # bulk-retire every worktree that is provably
#                                                          #   done: 0 ahead of main AND 0 uncommitted AND
#                                                          #   branch merged. Dry-run unless --yes.
#
# ---- NOTES (not shown in --help) ----
# Each new worktree gets node_modules + .env symlinked from the main checkout so
# `npx tsc --noEmit` and config work immediately. NOTE: the app uses a relative
# DB_PATH (./neuroclaw.db), so running the server inside a worktree creates its
# OWN db — fine for isolation; symlink ./neuroclaw.db yourself if you need shared
# state.
#
# HYGIENE: run `status` at the start of a session (or weekly) to catch
# worktrees that have gone stale. A worktree is worth a second look when it
# has uncommitted changes older than ~3 days, or 0 commits ahead of main (its
# work already landed — safe to `rm`). Never blind-delete a DIVERGED worktree
# (many commits ahead) without checking whether that content is unique first.
set -euo pipefail

REPO=/home/neuroclaw-v1
WT_ROOT=/home/nclaw-worktrees        # worktrees live OUTSIDE the repo so they never show up as untracked
STALE_DAYS=3                          # uncommitted work older than this triggers a nudge in `status`
ACTIVE_GUARD_MIN=${ACTIVE_GUARD_MIN:-60}  # `prune` skips worktrees whose index was touched this recently

# Print the header block up to the NOTES marker. Deliberately NOT a fixed line
# range (it used to be `sed -n '2,22p'`): adding a command pushed the new lines
# past the hardcoded end and silently dropped it from --help. Anchoring on the
# marker means the help text stays correct however many commands get added.
usage() {
  awk 'NR>1 && /^# ---- NOTES/ {exit} NR>1 {print}' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

require_name() { [ -n "${1:-}" ] || { echo "error: <name> required" >&2; usage 1; }; }

# Uncommitted-change count, excluding the node_modules/.env symlinks `new`
# creates — they always show as untracked but are not real work. Shared by
# `status` and `prune` so the two can never disagree about what "clean" means.
count_uncommitted() {
  git -C "$1" status --porcelain 2>/dev/null \
    | { grep -Ev '^\?\? (node_modules|\.env)/?$' || true; } \
    | wc -l | tr -d ' '
}

# Find a worktree directory by its basename across EVERY root git knows about.
# Worktrees exist under three roots for historical reasons ($WT_ROOT, the
# external-projects root, and a legacy /home/worktrees); resolving by name
# rather than assuming a root is what makes `rm` work on all of them.
resolve_wt() {
  local want=$1 dir
  while IFS= read -r dir; do
    [ "$dir" = "$REPO" ] && continue
    [ "$(basename "$dir")" = "$want" ] && { printf '%s\n' "$dir"; return 0; }
  done < <(git -C "$REPO" worktree list --porcelain | awk '/^worktree /{print $2}')
  return 1
}

# Remove one worktree. Drops only the symlinks WE created, so they cannot
# count as "untracked" and block removal — git still refuses if real
# uncommitted work remains, which is the safety net we want to keep.
remove_wt() {
  local dir=$1
  [ -L "$dir/node_modules" ] && rm -f "$dir/node_modules"
  [ -L "$dir/.env" ] && rm -f "$dir/.env"
  git -C "$REPO" worktree remove "$dir"
}

case "${1:-}" in
  new)
    require_name "${2:-}"
    name=$2
    base=${3:-main}
    dir="$WT_ROOT/$name"
    branch="agent/$name"

    [ -e "$dir" ] && { echo "error: $dir already exists" >&2; exit 1; }
    if git -C "$REPO" show-ref --verify --quiet "refs/heads/$branch"; then
      echo "error: branch $branch already exists (pick another name, or 'rm' the old worktree)" >&2; exit 1
    fi

    mkdir -p "$WT_ROOT"
    git -C "$REPO" worktree add -b "$branch" "$dir" "$base"

    ln -sfn "$REPO/node_modules" "$dir/node_modules"
    [ -f "$REPO/.env" ] && ln -sfn "$REPO/.env" "$dir/.env"

    echo
    echo "✅ Isolated worktree ready:"
    echo "   dir:    $dir"
    echo "   branch: $branch  (off $base)"
    echo "   work there: cd $dir   # tsc + deps + config work via symlinks"
    echo "   when done:  scripts/agent-worktree.sh rm $name   (after merging your branch)"
    ;;

  list)
    git -C "$REPO" worktree list
    ;;

  status)
    printf '%-45s %-38s %6s %6s %11s %8s\n' "WORKTREE" "BRANCH" "AHEAD" "UNCOMM" "LAST-COMMIT" "AGE(d)"
    now=$(date +%s)
    git -C "$REPO" worktree list --porcelain | awk '/^worktree /{print $2}' | while read -r dir; do
      [ "$dir" = "$REPO" ] && continue   # skip the main checkout itself
      branch=$(git -C "$dir" symbolic-ref --short HEAD 2>/dev/null || echo "(detached)")
      ahead=$(git -C "$dir" log --oneline main..HEAD 2>/dev/null | wc -l | tr -d ' ')
      uncommitted=$(count_uncommitted "$dir")
      last_ts=$(git -C "$dir" log -1 --format=%ct 2>/dev/null || echo "$now")
      age_days=$(( (now - last_ts) / 86400 ))
      flag=""
      if [ "$ahead" = "0" ] && [ "$uncommitted" = "0" ]; then
        flag="  ← fully merged, safe to: agent-worktree.sh rm"
      elif [ "$uncommitted" != "0" ] && [ "$age_days" -ge "$STALE_DAYS" ]; then
        flag="  ← uncommitted work is ${age_days}d old, commit or discard it"
      fi
      printf '%-45s %-38s %6s %6s %11s %8s%s\n' "$dir" "$branch" "$ahead" "$uncommitted" "$(date -d @"$last_ts" +%Y-%m-%d 2>/dev/null || date -r "$last_ts" +%Y-%m-%d)" "$age_days" "$flag"
    done
    ;;

  rm)
    require_name "${2:-}"
    name=$2
    # Resolve by NAME across every root git actually knows about, not just
    # $WT_ROOT. Historically this hardcoded "$WT_ROOT/$name", so worktrees
    # created under /home/nclaw-external or the legacy /home/worktrees could
    # not be retired by this tool at all — you had to drop to raw git, which
    # nobody did. That is how 9 un-removable worktrees accumulated.
    dir=$(resolve_wt "$name") || {
      echo "error: no worktree named '$name' (try: $0 list)" >&2; exit 1; }
    remove_wt "$dir"
    echo "removed worktree $dir (branch kept — delete with: git -C $REPO branch -d <branch>)"
    ;;

  prune)
    # Bulk-retire worktrees that are provably done. This exists because
    # creation was one command and cleanup was N commands — that asymmetry is
    # the mechanism behind the sprawl, not agent laziness. `status` already
    # FLAGGED these ("← fully merged, safe to rm"); there was just no way to
    # act on the flag in bulk.
    #
    # SAFETY — a worktree is only touched when ALL THREE hold:
    #   1. 0 commits ahead of main       (nothing unique in the branch)
    #   2. 0 uncommitted changes         (nothing unique in the working dir)
    #   3. its branch is merged into main (content is provably in main)
    # Anything failing any check is listed as KEEP and left alone. Dry-run is
    # the default; --yes is required to actually remove.
    apply=0; do_branches=0
    for arg in "${@:2}"; do
      case "$arg" in
        --yes|-y)    apply=1 ;;
        --branches)  do_branches=1 ;;
        *) echo "error: unknown flag '$arg' (use --yes, --branches)" >&2; exit 1 ;;
      esac
    done

    merged=$(git -C "$REPO" branch --merged main --format='%(refname:short)' | grep -v '^main$' || true)
    safe=(); keep=0; now_min=$(( $(date +%s) / 60 ))

    while IFS= read -r dir; do
      [ "$dir" = "$REPO" ] && continue
      [ -d "$dir" ] || continue
      branch=$(git -C "$dir" symbolic-ref --short HEAD 2>/dev/null || echo "(detached)")
      ahead=$(git -C "$dir" log --oneline main..HEAD 2>/dev/null | wc -l | tr -d ' ')
      uncommitted=$(count_uncommitted "$dir")
      is_merged=no
      printf '%s\n' "$merged" | grep -qx "$branch" && is_merged=yes

      # Activity guard. A worktree can be merged+clean and STILL be someone's
      # live working directory — they merged a minute ago and are about to keep
      # going. Nothing is lost by pruning it (the content is in main and `new`
      # recreates it), but yanking the directory out from under a running agent
      # breaks their shell mid-session. Skip anything whose git index was
      # touched recently; one observed case had a commit 37 seconds before the
      # scan.
      #
      # Signal choice matters here. The obvious pick — the git index mtime —
      # is WRONG: the first `git status` after an idle period rewrites the
      # stat cache, so merely auditing a worktree makes it look active. Proven
      # on this repo: oracle-unit8-authz reported an index touched 7 minutes
      # ago when its real last activity was 3.4 days earlier, purely because
      # an audit loop had just read it. That would make the guard tighten
      # every time anyone ran `status` — and `status` is the documented first
      # step of a session.
      #
      # HEAD mtime and last-commit time both track real work (commit,
      # checkout, reset) and are NOT perturbed by reads. Take whichever is
      # more recent.
      gd=$(git -C "$dir" rev-parse --git-dir 2>/dev/null || echo "")
      head_ts=0; [ -n "$gd" ] && head_ts=$(stat -c %Y "$gd/HEAD" 2>/dev/null || echo 0)
      commit_ts=$(git -C "$dir" log -1 --format=%ct 2>/dev/null || echo 0)
      newest=$(( head_ts > commit_ts ? head_ts : commit_ts ))
      idx_age=$(( (now_min * 60 - newest) / 60 ))
      recent=no
      [ "$newest" -gt 0 ] && [ "$idx_age" -lt "$ACTIVE_GUARD_MIN" ] && recent=yes

      if [ "$ahead" = "0" ] && [ "$uncommitted" = "0" ] && [ "$is_merged" = "yes" ] && [ "$recent" = "no" ]; then
        safe+=("$dir|$branch")
      else
        reason=""
        [ "$ahead" != "0" ]        && reason="$reason ahead=$ahead"
        [ "$uncommitted" != "0" ]  && reason="$reason uncommitted=$uncommitted"
        [ "$is_merged" != "yes" ]  && reason="$reason not-merged"
        [ "$recent" = "yes" ]      && reason="$reason active(${idx_age}m-ago)"
        printf 'KEEP   %-50s %-36s %s\n' "$dir" "$branch" "$reason"
        keep=$((keep + 1))
      fi
    done < <(git -C "$REPO" worktree list --porcelain | awk '/^worktree /{print $2}')

    echo
    for entry in "${safe[@]:-}"; do
      [ -n "$entry" ] || continue
      printf 'PRUNE  %-50s %-36s\n' "${entry%%|*}" "${entry##*|}"
    done
    echo
    echo "summary: ${#safe[@]} prunable, $keep kept"

    if [ "$apply" != "1" ]; then
      echo "dry-run — nothing removed. Re-run with --yes to apply (add --branches to delete the merged refs too)."
      exit 0
    fi

    for entry in "${safe[@]:-}"; do
      [ -n "$entry" ] || continue
      d=${entry%%|*}; b=${entry##*|}
      remove_wt "$d" && echo "removed $d"
      if [ "$do_branches" = "1" ] && [ "$b" != "(detached)" ] && [ "$b" != "main" ]; then
        # -d (not -D): git refuses if the branch is NOT merged. Belt and
        # braces on top of the merged-list check above.
        git -C "$REPO" branch -d "$b" >/dev/null 2>&1 && echo "  deleted branch $b"
      fi
    done
    git -C "$REPO" worktree prune
    ;;

  ""|-h|--help|help) usage 0 ;;
  *) echo "error: unknown command '${1}'" >&2; usage 1 ;;
esac

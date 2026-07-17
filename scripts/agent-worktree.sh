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
#   scripts/agent-worktree.sh rm  <name>                  # remove a worktree (must be clean)
#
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

usage() { sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

require_name() { [ -n "${1:-}" ] || { echo "error: <name> required" >&2; usage 1; }; }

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
      # Exclude the node_modules/.env symlinks `new` creates — they always show
      # as untracked but aren't real work.
      uncommitted=$(git -C "$dir" status --porcelain 2>/dev/null | { grep -Ev '^\?\? (node_modules|\.env)/?$' || true; } | wc -l | tr -d ' ')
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
    dir="$WT_ROOT/$name"
    # Drop the symlinks we created so they don't count as "untracked" and block
    # removal. git still refuses if REAL uncommitted work remains — the safety net.
    [ -L "$dir/node_modules" ] && rm -f "$dir/node_modules"
    [ -L "$dir/.env" ] && rm -f "$dir/.env"
    git -C "$REPO" worktree remove "$dir"
    git -C "$REPO" worktree prune
    echo "removed worktree $dir (branch agent/$name kept — delete with: git -C $REPO branch -D agent/$name)"
    ;;

  ""|-h|--help|help) usage 0 ;;
  *) echo "error: unknown command '${1}'" >&2; usage 1 ;;
esac

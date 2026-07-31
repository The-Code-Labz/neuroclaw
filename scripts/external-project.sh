#!/usr/bin/env bash
# external-project.sh — provision a workspace for a project that is NOT
# NeuroClaw.
#
# WHY: the deploy tree at /home/neuroclaw-v1 runs the live dashboard. Cloning
# another project into it has taken the service down twice (2026-07-28,
# 2026-07-30) because a routine `git pull` or `reset --hard origin/main` then
# overwrites the running app with a different codebase.
set -euo pipefail

EXTERNAL_ROOT="${NC_EXTERNAL_ROOT:-/home/nclaw-external}"
DEPLOY_TREE="${NC_GIT_REPO_ROOT:-/home/neuroclaw-v1}"

usage() {
  cat >&2 <<EOF
usage: scripts/external-project.sh <name> [git-url]

  Creates $EXTERNAL_ROOT/<name> and, when a git-url is given, clones into it.
  Prints the resulting path.
EOF
  exit 2
}

[ "$#" -ge 1 ] || usage
NAME="$1"
URL="${2:-}"

case "$NAME" in
  ""|*/*|.*)
    echo "refused: <name> must be a plain directory name (got '$NAME')" >&2
    exit 1
    ;;
esac

DEST="$EXTERNAL_ROOT/$NAME"

# Belt and braces: never provision inside the deploy tree, however we got here.
case "$(readlink -f "$DEST" 2>/dev/null || echo "$DEST")" in
  "$DEPLOY_TREE"|"$DEPLOY_TREE"/*)
    echo "refused: $DEST resolves inside the deploy tree $DEPLOY_TREE" >&2
    exit 1
    ;;
esac

if [ -e "$DEST" ]; then
  echo "$DEST already exists" >&2
  echo "$DEST"
  exit 0
fi

mkdir -p "$DEST"

if [ -n "$URL" ]; then
  REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git || true)"
  [ -n "$REAL_GIT" ] || REAL_GIT=/usr/bin/git
  "$REAL_GIT" clone "$URL" "$DEST"
fi

echo "$DEST"

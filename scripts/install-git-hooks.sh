#!/usr/bin/env bash
# install-git-hooks.sh — install the repo's tracked hooks into the local
# .git/hooks directory. Idempotent; safe to re-run.
#
# .git/hooks is never version-controlled, so the canonical hook source lives
# in scripts/hooks/ (tracked) and gets copied into place here. Because
# `git worktree` checkouts share the main repo's common git dir, installing
# once from the main checkout covers every worktree too — no need to re-run
# per worktree.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMON_GITDIR="$(git -C "$REPO_ROOT" rev-parse --git-common-dir)"
# rev-parse --git-common-dir can return a relative path; resolve against REPO_ROOT.
case "$COMMON_GITDIR" in
  /*) HOOKS_DIR="$COMMON_GITDIR/hooks" ;;
  *)  HOOKS_DIR="$REPO_ROOT/$COMMON_GITDIR/hooks" ;;
esac

mkdir -p "$HOOKS_DIR"

installed=0
for src in "$REPO_ROOT"/scripts/hooks/*; do
  name=$(basename "$src")
  dest="$HOOKS_DIR/$name"
  cp "$src" "$dest"
  chmod +x "$dest"
  installed=$((installed + 1))
  echo "installed: $dest"
done

echo
echo "✅ $installed hook(s) installed into $HOOKS_DIR (shared by all worktrees)."

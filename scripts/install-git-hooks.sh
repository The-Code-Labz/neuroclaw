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

# Ensure the PATH shim that routes main-checkout git writes through nc-git.sh is
# executable after deploy / fresh clone.
SHIM_SRC="$REPO_ROOT/scripts/git-shim/git"
if [ -f "$SHIM_SRC" ]; then
  chmod +x "$SHIM_SRC"
  echo "ensured executable: $SHIM_SRC"
fi

# Belt-and-suspenders: the wrapper itself must be executable too, otherwise the
# shim's `exec` fails with "Permission denied" even though the shim is +x.
NCGIT_SRC="$REPO_ROOT/scripts/nc-git.sh"
if [ -f "$NCGIT_SRC" ]; then
  chmod +x "$NCGIT_SRC"
  echo "ensured executable: $NCGIT_SRC"
fi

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

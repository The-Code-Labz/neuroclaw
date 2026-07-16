# CRITICAL: MULTI-AGENT WORKTREE DISCIPLINE - READ THIS FIRST

Multiple agents work this repo concurrently. The shared checkout at
`/home/neuroclaw-v1` is the **stable `main` / deploy tree — do NOT do feature
work, branch switches, or commits directly in it.** Editing it directly causes
agents to clobber each other's branches and sweep each other's WIP into commits.

**Before writing or committing code, work in your OWN git worktree:**

```bash
scripts/agent-worktree.sh new <your-task-name>   # creates /home/nclaw-worktrees/<name> on branch agent/<name> off main
cd /home/nclaw-worktrees/<your-task-name>         # node_modules + .env are symlinked; `npx tsc --noEmit` works
# ... implement, commit on your agent/<name> branch ...
scripts/agent-worktree.sh rm <your-task-name>     # after your branch is merged
```

Rules:
- One worktree per agent/task. Never two agents in the same working directory.
- `git add <specific files>` only — never `git add -A`/`git add .` (it sweeps other agents' WIP).
- Leave `/home/neuroclaw-v1`'s branch on `main`. Don't `git checkout`/`switch` it.
- `scripts/agent-worktree.sh list` shows who's where. There is no remote backup —
  `origin` is hundreds of commits behind and push auth is broken — so local commits
  + branches are the only copy. Don't force-update or delete branches you didn't create.

**Commit-per-session norm:** commit your work before your session ends — don't
leave it sitting uncommitted in a worktree for the next session to rediscover
(or lose). Uncommitted WIP piling up across sessions is how this repo's
worktree sprawl happened before; a small, honestly-described commit at the end
of a work session is cheap insurance. Rough guide:
- Finished a coherent chunk (even mid-feature)? Commit it — small commits on
  your `agent/<name>` branch are free; you can always keep iterating on top.
- About to hand off, go idle, or hit a natural stopping point? Commit first.
- Branch merged into main? Retire the worktree: `scripts/agent-worktree.sh rm <name>`.
- Not sure if a worktree is still relevant? `scripts/agent-worktree.sh status`
  shows commits-ahead-of-main, uncommitted-file count, and age for every
  worktree — run it at the start of a session (or whenever the tree feels
  cluttered) and clear out anything it flags as fully-merged or stale.

A `pre-commit` hook (installed via `scripts/install-git-hooks.sh`, tracked in
`scripts/hooks/`) prints a warning — never a hard block — if you commit
directly to `main` in the shared checkout. It's a nudge against the accident,
not a gate; genuine main-only maintenance can proceed with
`ALLOW_MAIN_COMMIT=1 git commit ...`.

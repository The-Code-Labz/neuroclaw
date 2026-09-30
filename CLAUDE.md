# CLAUDE.md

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

Retiring worktrees is now a bulk operation, not N manual commands:

```bash
scripts/agent-worktree.sh prune                   # DRY-RUN: lists what is safe to retire and why each keep is kept
scripts/agent-worktree.sh prune --yes --branches  # actually retire them + delete the merged branch refs
```

`prune` only touches a worktree when all four hold: **0 commits ahead of main,
0 uncommitted changes, branch merged into main, and no activity in the last
hour.** Anything else is listed as KEEP with the reason. `rm` resolves a
worktree by name across *every* root — it used to assume `/home/nclaw-worktrees`
only, which is why worktrees created elsewhere could never be retired by the
tool and simply accumulated.

Rules:
- One worktree per agent/task. Never two agents in the same working directory.
- `git add <specific files>` only — never `git add -A`/`git add .` (it sweeps other agents' WIP).
- Leave `/home/neuroclaw-v1`'s branch on `main`. Don't `git checkout`/`switch` it.
- **Scratch files go in `/.scratch/`, never the repo root.** Probe scripts, page
  dumps, test images, one-off JSON — drop them in `.scratch/` (gitignored
  wholesale) so they cannot clutter `git status` or be swept into a commit. An
  unreadable `git status` is not cosmetic: it is how agents lose track of their
  own changes. Root-level media, archives and `_*`-prefixed files are ignored by
  class now, but `.scratch/` is the habit that actually keeps the tree clean.
- `scripts/agent-worktree.sh list` shows who's where. `origin` is
  `The-Code-Labz/neuroclaw-private-backup` and is pushed automatically every 6 hours
  (`startGitBackupScheduler`), so local commits are no longer the only copy.
  Don't force-update or delete branches you didn't create.

**Working on a project that is NOT NeuroClaw?** It does not go in this tree.
`/home/neuroclaw-v1` runs the live dashboard, and cloning another project into
it has taken the service down twice — a routine `git pull` or
`reset --hard origin/main` then overwrites the running app. Use:

```bash
scripts/external-project.sh <name> [git-url]    # → /home/nclaw-external/<name>
```

A `refs/heads/main` write that would point at a commit outside this
repository's history is refused outright by the `reference-transaction` hook —
no environment variable overrides it. If that refusal fires, the hook restores
the working tree only when the refused command had already overwritten it
(`reset --hard`, `merge`, `pull`); a refused `update-ref`/`branch -f`/`push`
leaves your uncommitted work exactly as it was.

Nested clones found at the *top level* of the deploy tree are relocated to
`/home/nclaw-external/` automatically within 5 minutes. A directory this repo
tracks (`pydantic-agents/`, `integrations/`, `docs/`, …) is never relocated
even if a `.git` appears inside it — that is logged at `error` and left alone;
remove the nested `.git` yourself. Set `NESTED_REPO_SWEEP_ENABLED=false` to
turn the sweep off entirely; the boot log states which way it is set.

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

**Main-checkout coordination lock.** The shared `/home/neuroclaw-v1` tree is now
a serialized, audited resource. Any write that moves `refs/heads/main`
(commits, merges, resets, `update-ref`) must go through the wrapper:

```bash
scripts/nc-git.sh <git-command>
```

The system ships **shadow-first** (`NC_GIT_ENFORCE=0` by default): raw direct
git operations are logged but not blocked until the audit log shows zero
false-positives. Two hooks enforce this when enabled:

- `reference-transaction` — blocks writes to `refs/heads/main` unless the
  caller holds the wrapper's lock token.
- `post-checkout` — detects branch drift in the main checkout and auto-restores
  `main` in enforce mode.

Worktrees are **unaffected**: they update `refs/heads/agent/*`, never
`refs/heads/main`, so the gate never fires there. Emergency bypass (audited):

```bash
NC_GIT_UNSAFE=1 git <command>   # back-compat alias: ALLOW_MAIN_COMMIT=1
```

Kill switch if anything misbehaves:

```bash
NC_GIT_LOCK_DISABLED=1 git <command>
```

Install/update hooks with `scripts/install-git-hooks.sh`.

# TASK MANAGEMENT — USE THE NATIVE BOARD (Mission Control)

This project has its OWN built-in task system (the dashboard SQLite `tasks`
table, surfaced as **Mission Control**). There is NO external task tracker —
do not look for Archon or any MCP task server; use the native tools below.
Do not use TodoWrite for project task tracking — use the native board so work
is visible in Mission Control and the Hive Mind.

## Core Workflow: Task-Driven Development

1. **Get Task** → `find_tasks(filter_by="status", filter_value="todo")`, or
   `claim_next_task()` to atomically pull + assign yourself the next todo.
2. **Start Work** → `manage_task("update", task_id="...", status="doing")`
3. **Research** → use the knowledge base (see RAG workflow below)
4. **Implement** → write code based on research
5. **Review** → `manage_task("update", task_id="...", status="review")` — a
   holdout reviewer verifies the work and advances it to `done`. Set `review`,
   not `done`, yourself.
6. **Can't finish?** → set `status="blocked"` (needs input/dependency) or
   `status="cancelled"` (should not / cannot be done) to cleanly release the
   task off the active board — explain why in the description.

## RAG Workflow (Research Before Implementation)

The native knowledge base is backed by Supabase pgvector. Use the native tools:

```bash
# List indexed sources
list_knowledge_sources()

# Search the knowledge base (2-5 keywords only!)
search_knowledge_base(query="authentication JWT", match_count=5)

# Find code examples
search_code_examples(query="React hooks", match_count=3)
```

## Project Workflows

```bash
# Create a project, then tasks under it
manage_project("create", title="My Feature", description="...")
manage_task("create", project_id="proj-123", title="Setup environment", task_order=10)

# Find a project / its tasks
find_projects(query="auth")            # or find_projects() to list all
find_tasks(filter_by="project", filter_value="proj-123")
```

## Tool Reference

**Tasks:** `find_tasks`, `claim_next_task`, `manage_task("create"/"update"/"delete", ...)`
**Projects:** `find_projects`, `manage_project("create"/"update"/"delete", ...)`
**Knowledge Base:** `list_knowledge_sources`, `search_knowledge_base`, `search_code_examples`, `crawl_and_index`, `index_content`

## Important Notes

- Task status flow: `todo` → `doing` → `review` → `done` (plus terminal `failed`,
  and `blocked`/`cancelled` which an agent may set to release a task it can't do).
- Keep RAG queries SHORT (2-5 keywords) for better search results
- Higher `task_order` = higher priority (0-100)
- Tasks should be 30 min - 4 hours of work

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository. For the full, topic-indexed convention library (including the optional standards not injected above), see the `standards/` directory and `standards/index.yml`.

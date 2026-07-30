# Deploy-tree isolation

**Date:** 2026-07-30
**Status:** Approved, not yet implemented
**Author:** Shorekeeper

## Problem

`/home/neuroclaw-v1` is the live deploy tree for `neuroclaw-dashboard.service`. Three
times now it has been overwritten with a *different project*, taking the dashboard
down:

| Date | Reset to | Result |
|---|---|---|
| 2026-07-28 | `7b5b495e` (manga-sanctuary) | deploy tree clobbered |
| 2026-07-30 | `e3a02cb5` (novel-sanctuary) | dashboard crash-looped, service dead |

On 2026-07-30 the entrypoints `src/dashboard/server.ts` and
`scripts/update-precheck.cjs` ceased to exist, `tsx` failed with
`ERR_MODULE_NOT_FOUND`, systemd retried 12 times in ~40s and gave up with
`Start request repeated too quickly`.

### Root cause

Two independent facts combine into a loaded gun.

**1. `nc-git` guards *who* may move the ref, not *what* the ref points at.**
`logs/git-audit.log` for the 2026-07-30 event:

```json
{"op": "reset", "args": "reset --hard origin/main",
 "old_head": "db1a7526…", "new_head": "e3a02cb5…",
 "lock_held": "1", "token_ok": "1", "mode": "normal", "result": "0"}
```

The clobber went *through* `scripts/nc-git.sh`, holding a valid lock, and was
**approved**. The coordination lock serializes concurrent writers; it has no concept
of repository identity. A well-behaved agent resetting to a foreign repo passes every
existing check.

**2. `origin` pointed at a foreign repository.** In the deploy tree, `origin` was
`The-Code-Labz/novel-sanctuary`. Therefore `git pull` and
`git reset --hard origin/main` — ordinary, correct-looking commands — destroyed the
running system.

### Why a workspace alone does not fix this

`/home/nclaw-external/` already exists and already holds 16 external checkouts,
including two novel-sanctuary clones. Agents bypassed it anyway:
`novel-sanctuary-check/` and `novel-sanctuary-redesign/` were full nested clones
created *inside* the deploy tree. Documentation and a helper script are the same class
of control that already failed. The design therefore leads with a structural guard and
treats routing as secondary.

### Empirically established constraints

Both discovered by direct experiment during the 2026-07-30 recovery, and both
load-bearing:

- **NeuroClaw has exactly one root commit, `c928eb6e` (2026-04-29).** Every legitimate
  commit descends from it. Both clobber commits are historically *disjoint* —
  `git merge-base db1a7526 e3a02cb5` reports no common ancestor. This yields a single
  cheap invariant.
- **A blocked ref update still leaves the working tree overwritten.** `git reset --hard`
  writes the worktree *before* finalising the ref. When the hook aborted the ref
  update, the result was `HEAD` on NeuroClaw with files from novel-sanctuary and ~1600
  phantom staged changes — service still broken. A ref guard alone protects the
  pointer, not the files.

## Goals

- A foreign-lineage commit can never become `refs/heads/main` in the deploy tree.
- A refused ref move is a true no-op: nothing moves, nothing breaks, service stays up.
- External project work lands in `/home/nclaw-external/` by default, and misplaced
  work is detected within minutes rather than at the moment of destruction.

## Non-goals

- Guarding branches other than `main`. The deploy tree never leaves `main`, and
  broadening the check across 15 live worktrees is risk without benefit.
- A systemd pre-start self-heal. §3 fixes the failure at its source; a second repair
  layer that rewrites the working tree at boot is more hazard than cover.
- Preventing foreign *clones* outright. They are harmless until they move `main`;
  detecting and relocating them is sufficient.

## Design

### 1. Remote hygiene

`origin` in the deploy tree becomes `The-Code-Labz/neuroclaw-private-backup`, and the
redundant `backup` remote is retired.

Changing the URL alone is insufficient: the stale `refs/remotes/origin/main` would
still resolve to the foreign commit, so `reset --hard origin/main` would remain lethal.
The remote must be removed (dropping its tracking refs) and re-added, or renamed from
`backup`, so that `origin/main` resolves to a NeuroClaw commit.

The 19 unpushed local commits are then pushed so `origin/main == HEAD`. This converts
`git pull` / `reset --hard origin/main` from catastrophic into a no-op, and provides
the offsite copy that does not currently exist — the commit recovered on 2026-07-30
survived only in the reflog.

**Status: §1 is complete** (2026-07-30). `origin` is repointed, the redundant `backup`
remote is retired, and `origin/main == HEAD == 9ae71d0d` — verified by an independent
`ls-remote`, with 0 ahead / 0 behind. The 23 commits that had no offsite copy are
pushed. A 6-hourly `startGitBackupScheduler()` now keeps it that way.

Two things had to be fixed to get there, both worth knowing before touching this area:

- **git HTTPS needs `Authorization: Basic`, not `Bearer`.** `self-update.ts` sent
  `Bearer <ghp_…>`. GitHub's REST API accepts that (`/user` → 200) but the git
  transport rejects it with `remote: invalid credentials` — confirmed side by side on
  one token. Use `base64("x-access-token:" + token)`. Consequence: authenticated fetch
  of a private repo had been silently degrading to anonymous.
- **The backup remote had diverged** by two commits (gemini_web_agent slim-down,
  PR #5), reconciled by merge at `9ae71d0d`.

**Security (open):** the previous `origin` URL embedded a plaintext PAT (`ghp_5bQ…`) in
`.git/config`. It has been removed from config, but the *same* token is now stored as
the broker's `SHARED_GITHUB_PAT` and is **still live** — `/user` → 200 as
`The-Code-Labz`, carrying `admin:enterprise`, `admin:org`, `delete_repo`,
`admin:ssh_signing_key`, and more, readable by every agent under the `SHARED_` scope.
`pushBackup()` needs only `contents:write` on one repository. Rotation to a
fine-grained token is deliberately deferred by the owner, not overlooked.

**Security:** the previous `origin` URL embedded a plaintext GitHub PAT (`ghp_5bQ…`) in
`.git/config`, exposed to anything able to run `git remote -v`. It has been removed
from config and **must be rotated**. The replacement credential belongs in a git
credential helper, not in a remote URL.

### 2. Lineage anchor — the structural guard

A new untracked file `.git/nc-git-anchor` holds the NeuroClaw root commit
`c928eb6ef07cb002b75a8a2e9bab615b945f70a9`. It lives in `.git/` deliberately: that
directory survives any `reset --hard`, exactly as `.git/nc-git-enforce` already does.

In `scripts/hooks/reference-transaction`, `prepared` phase, for any write to
`refs/heads/main`:

```sh
git merge-base --is-ancestor "$(cat "$REPO_ROOT/.git/nc-git-anchor")" "$new_head" \
  || refuse
```

Three ordering rules matter:

- **The anchor check runs before the lock/token/`NC_GIT_UNSAFE` logic.** This is the
  entire point of the design. The 2026-07-30 clobber arrived with a valid lock in
  `mode:normal`; a check placed after the lock logic would have approved it again.
- **No environment variable may bypass it.** Not `NC_GIT_UNSAFE`, not
  `NC_GIT_LOCK_DISABLED`, not `ALLOW_MAIN_COMMIT`. A blocked agent's most likely next
  move is to set whatever flag the error message mentions, so the error message must
  not mention one. Changing the rule requires editing `.git/nc-git-anchor` on disk —
  a deliberate act that leaves an artifact.
- **The refusal is unconditional and is never consulted against `NC_GIT_ENFORCE`.**
  This must be stated explicitly because every other branch in this hook follows the
  shape `if [ "$NC_GIT_ENFORCE" = "1" ]`, and copying that dominant pattern would make
  a foreign-lineage write *log-and-allow* whenever the hook is in shadow mode
  (`NC_GIT_ENFORCE=0`, the default when `.git/nc-git-enforce` is absent) — reopening
  the precise hole this design exists to close. The anchor branch is structurally
  first, exits non-zero on its own, and runs before any enforce-dependent logic is
  even evaluated.

Deletion of `refs/heads/main` (all-zero `new_head`) is refused on the same path.

Refusals log `"mode": "foreign-lineage-refused"` to `logs/git-audit.log`, and the
message directs the operator to `/home/nclaw-external/` and
`scripts/external-project.sh`.

### 3. Worktree auto-restore on refusal

The `prepared` phase writes a refusal marker. The `aborted` phase checks for that
marker; if present, it re-syncs the working tree to the unchanged `HEAD` and clears
the marker.

Keying on the marker is essential — the `aborted` phase fires for *any* aborted
reference transaction, including a Ctrl-C'd rebase, and blindly resetting the tree
there would destroy unrelated work. Untracked files are never touched, so `.env`,
`neuroclaw.db`, `forge/`, and `hyperframes/` are unaffected.

Two implementation details are load-bearing. Both were measured, not reasoned about,
because the natural implementation of the prose above compiles, reviews cleanly, and
then silently does nothing.

**The marker must be keyed on `$PPID`, not `$$`.** Git runs the hook as a *separate
child process per phase*, so the hook's own PID differs between `prepared` and
`aborted`; only the invoking git process is common to both:

| phase | `$$` | `$PPID` | parent |
|---|---|---|---|
| `prepared` | 2043074 | **2043073** | `git` |
| `aborted` | 2043077 | **2043073** | `git` |

A marker written under `$$` — the obvious choice, and the pattern this hook already
uses for audit logging (`pid "$$"`) — is looked up under a different PID in the
`aborted` phase and never found. The restore would never fire.

Because PIDs are recycled, a marker orphaned by a git process killed between the two
phases could later be matched by an unrelated transaction and trigger a spurious
restore. Markers therefore carry a timestamp and are ignored (and swept) beyond a
short TTL.

**The restore must use direct plumbing, never `nc-git.sh`.** Use:

```sh
# NC_GIT_REAL_GIT is NOT exported by nc-git.sh, so the hook cannot inherit it.
# Resolve the real binary the same way nc-git.sh:40 does — via the system PATH
# from `getconf` — so a shim earlier on PATH cannot intercept the restore.
REAL_GIT="$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git)"
"$REAL_GIT" -C "$REPO_ROOT" read-tree --reset -u HEAD
```

Resolving git explicitly is not defensive padding: this repository has already been
bitten by a `git` shim on `PATH` misdirecting calls, and a restore that silently ran
through a shim would defeat the guarantee this section makes.

Two reasons to avoid the wrapper, in order of importance. First, `nc-git.sh` holds an `flock` on
`.git/nc-checkout.lock` for the whole wrapped git invocation — including the hook
subprocesses git spawns *inside* it. Re-entering the wrapper from the `aborted` hook
would depend on lock-token inheritance and the nested-mode bypass working through the
hook's inherited environment: an unstated dependency on wrapper internals that the
hook author has no reason to be reading. Second, `read-tree --reset -u` writes no ref,
so it starts no reference transaction and cannot recurse into this hook.

Measured on a scratch repository with a hook that refuses at `prepared`: `HEAD` stayed
on the original commit while the working tree had already been overwritten with the
target commit's content and the index was dirty — reproducing the 2026-07-30 failure
in miniature. `read-tree --reset -u HEAD` restored tracked files exactly, exited 0,
did **not** re-enter the hook, and left an untracked file in place — confirming the
untracked-safety promise above by observation rather than assertion.

The restore always targets `$REPO_ROOT` (`/home/neuroclaw-v1`), never the invoking
process's cwd, matching how `REPO_ROOT` is already hardwired in the sibling
`post-checkout` and `reference-transaction` hooks.

### 4. Routing

**`scripts/external-project.sh <name> [git-url]`** provisions
`/home/nclaw-external/<name>`, clones when given a URL, prints the resulting path, and
refuses to target anything under `/home/neuroclaw-v1`.

**Nested-repo tripwire.** Any top-level directory in `/home/neuroclaw-v1` containing
its own `.git` is by definition another project living in the deploy tree; NeuroClaw
legitimately has zero. On the existing 5-minute cleanup tick — `startCleanupScheduler()`
in `src/system/cleanup.ts`, which already runs `sweepWorkspaces()` in that slot, making
a `sweepNestedRepos()` sibling the natural hook point — detect these, relocate them to
`/home/nclaw-external/<name>`, and log loudly. This catches the mistake minutes after
the clone rather than at the moment of destruction. The two known instances
(`novel-sanctuary-check/`, `novel-sanctuary-redesign/`, 5.6M) are relocated as part of
implementation. Both trees are on the same filesystem, so relocation is an atomic
rename rather than a copy.

**Relocation must also clear any gitlink from NeuroClaw's index.** Moving the directory
on disk is not sufficient: if the nested project was ever `git add`-ed, NeuroClaw's own
index holds a `160000`-mode gitlink for that path, and a bare `rename()` leaves that
entry pointing at nothing — resurfacing as a phantom submodule or index corruption for
the next unrelated agent to run `git status`. This is not hypothetical; it is exactly
the `huashu-design` gitlink that had to be cleaned up during the 2026-07-28 recovery.
The sweep therefore checks `git ls-files -s <path>` first and, on a `160000` entry,
performs `git rm --cached <path>` as part of the same relocation.

**Documentation.** CLAUDE.md gains a section on working in a non-NeuroClaw project. Its
existing claim that *"there is no remote backup — `origin` is hundreds of commits
behind and push auth is broken"* is corrected once §1's push succeeds; until then the
push-auth half remains accurate and should say so.

## Testing

| Case | Expectation |
|---|---|
| `git reset --hard <foreign-sha>` on main | refused; `HEAD` unmoved; working tree intact; service stays up |
| Ordinary commit on `main` via `nc-git.sh` | succeeds |
| Fast-forward merge of an `agent/*` branch | succeeds |
| `NC_GIT_UNSAFE=1` + foreign SHA | still refused |
| Foreign SHA with `NC_GIT_ENFORCE=0` (shadow mode) | still refused — anchor is unconditional |
| Attempt to delete `refs/heads/main` | refused |
| Commit inside a worktree (`refs/heads/agent/*`) | unaffected — guard never fires |
| Marker written in `prepared` is found in `aborted` | same `$PPID` matches; restore fires |
| Auto-restore after refusal | tracked files match `HEAD`; untracked files untouched |
| Restore does not re-enter the hook | no reference transaction logged during restore |
| Restore while `nc-git.sh` holds the flock | completes; no deadlock |
| Stale marker past TTL | ignored and swept; no spurious restore |
| Unrelated aborted transaction (Ctrl-C'd rebase) | no tree restore performed |
| `external-project.sh` targeting a path under the deploy tree | refused |
| Tripwire against a nested clone | detected, relocated, logged |
| Tripwire against a nested clone with a `160000` index entry | relocated **and** `git rm --cached` applied |

Verification is behavioural, against the real repository, using a throwaway foreign
commit — not a mocked hook.

## Risks

- **Anchor check rejects a legitimate history rewrite.** If `main` is ever rebuilt such
  that `c928eb6e` is no longer an ancestor, all writes are refused until the anchor is
  updated. Accepted: that event is rare, loud, and correctly requires a human.
- **Cost of checking every write to `main`, not just resets.** Negligible: the
  repository has a current commit-graph (`.git/objects/info/commit-graph`), so
  `merge-base --is-ancestor` is served from it rather than walking history.
- **Auto-restore surprises someone mid-operation.** Mitigated by PID-keyed marker
  scoping and by never touching untracked files.
- **The tripwire relocates a directory someone wanted in place.** Accepted: it logs
  loudly and moves rather than deletes, so the action is reversible.

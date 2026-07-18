# Spec: Transparent nc-git auto-routing on the exec path (coordination-lock enforce enabler)

Status: DRAFT → A.S.A.G.I gate pending
Author: Oracle
Depends on: 2026-07-16-main-checkout-coordination-lock (MERGED, shadow-live)

## 0. BINDING MANDATE (A.S.A.G.I gate: BLOCK→buildable once M1+M2 land — this §0 OVERRIDES the body)

**M1 — FIX THE FORK-BOMB FIRST (host-crash, gating, non-negotiable).**
The PATH shim makes `nc-git.sh`'s own internal bare `git` calls re-resolve to the
shim → infinite re-exec (empirically reproduced to depth 16, no base case). It
would crash the host on the FIRST `git status` in the main checkout after ship,
at `NC_GIT_ENFORCE=0`, silently. Before the shim exists at all: pin a real git
binary in `nc-git.sh` and replace ALL FOUR bare-`git` call sites
(`nc-git.sh:83` head_sha, `:95` kill-switch, `:125` reentrancy, `:206` locked
exec) with `"$NC_GIT_REAL_GIT"`. Resolve it shim-immune, e.g.
`NC_GIT_REAL_GIT="$(command -p type -P git)"` (command -p uses a default PATH),
OR have exec-tools.ts export `NC_GIT_REAL_GIT=/usr/bin/git` into the child env.
This is the load-bearing correctness property; nothing ships until it's in.

**M2 — READ/WRITE SPLIT (match the merged self-update precedent).**
`nc-git.sh` currently flocks EVERY op class (`:151`, `LOCK_WAIT_S` 60s, timeout =
hard exit 1 `:188`). A `git status` issued while a merge is in flight would
hard-fail after 60s — a functional regression. Mirror `self-update.ts:62-72`'s
already-reviewed `NC_GIT_MUTATIONS = {fetch,checkout,merge,reset,tag,stash}`
(add rebase/cherry-pick/push/commit/update-ref): classify `argv[0]`, ONLY
mutating ops take the flock; reads bypass flock+state entirely (may cheap-audit).

**M3 — NEVER MUTATE GLOBAL process.env.PATH (MUST-NOT, tested).**
Shim injection is a per-call child-env object ONLY (mirror
`exec-tools.ts:28-40` buildChildEnv shallow-copy). Assigning
`process.env.PATH = shim + ...` would leak the shim into self-update, every other
`child_process.spawn`, and the tmux CLI sessions simultaneously — spreading the
fork-bomb server-wide. Add an explicit test asserting `process.env.PATH` is
unchanged after a wrapped bashRun.

**M4 — WORKTREE EXEMPTION: exact-match fast-path, then show-toplevel.**
`path.resolve(cwd) === config.ncGit.repoRoot` short-circuits to "wrap" without
forking git (perf, §3.5). Only for subdirectories fall back to
`git rev-parse --show-toplevel` EQUALITY (`===`) vs repoRoot — never substring.
Worktrees live at `/home/nclaw-worktrees/*` (sibling), must stay 100% unwrapped.

**M5 — Q1 reads: bypass flock (resolved: YES, per M2).**
**M6 — Q4 self-update: does NOT double-wrap (it calls nc-git directly via
execFileAsync, never bashRun) — PROVIDED M3 holds. Add a regression test.**

**M7 — SCOPE + Q3 GAP (documented, not silently left open).**
This spec ships **Phase 1 = bashRun only**. The interactive CLI providers
(`claude-interactive.ts:199`, `antigravity-session.ts:145,166` via
`claude-tmux.ts`, cwd=`process.cwd()`==main checkout, separate env-construction
from buildChildEnv) BYPASS bashRun and are NOT covered here. Critically: the 11
blank-attribution (`agent:""`) would-block hits are consistent with an
interactive tmux session that never threads NC_AGENT — so the providers may be
the DOMINANT writer, meaning Phase 1 alone may NOT zero the audit log. Phase 2
(provider env shim) is a REQUIRED follow-up spec, filed before the enforce flip.
M1 (recursion fix) MUST land before Phase 2, or the shim doubles the fork-bomb
blast radius into every live CLI session.

**Tests (M8) — mandatory in `scripts/tests/nc-git-test.sh`:**
depth-capped no-recursion canary; worktree-exempt-under-shim; read-ops-bypass-
lock; PATH-shadow-drift canary (a vendor dir prepended by `.bashrc` shipping a
`git` binary silently shadows the shim → assert `command -v git` resolves in the
shim dir under the exact `bash -lc` path); process.env.PATH-unchanged assertion.

**Enforce stays 0 throughout. This change only makes main-writes CARRY a token.**

## 1. Problem / trace result
The coordination lock (`nc-git` wrapper + `reference-transaction` + `post-checkout`
hooks) is live in **shadow** (`NC_GIT_ENFORCE=0`). The shadow audit log
(`logs/git-audit.log`) shows **8 would-block entries, ALL `refs/heads/main`,
ALL `lock_held:0 token_ok:0 agent:""`** — i.e. every main-write this thread went
**direct, lockless, unattributed**. Nothing holds a token yet, so we cannot flip
`NC_GIT_ENFORCE=1` without bricking legitimate main-writes.

Trace of *who writes main* (grep of `git (merge|checkout|reset|push|fetch|tag|
commit|stash|update-ref|rebase|cherry-pick)` across `src/`):
- **No app-code auto-merger exists.** The only `alfred.ts`/`sub-agent-triage.ts`
  hits are prompt/documentation strings, not git invocations.
- `src/system/self-update.ts` — the ONLY writer already routed through `nc-git`
  (M3, `NC_GIT_SELF_UPDATE=1`). ✅
- **All other main-writes originate from `src/system/exec-tools.ts` `bashRun`** —
  an agent (or operator) running a raw `git …` command whose `cwd` is the main
  checkout (`/home/neuroclaw-v1`). This is the "Mio actor" concurrent-merge
  pattern and my own raw-shell merges.

Conclusion: to reach zero would-block hits (the enforce-flip gate), **git writes
that flow through `bashRun` while cwd == the main checkout must transparently
acquire the lock/token via `nc-git`.** Worktree traffic (`refs/heads/agent/*`)
must remain completely untouched.

## 2. Proposed mechanism — PATH shim (preferred), not string-rewrite
Do **not** regex-rewrite `git ` tokens in the command string — fragile against
compound commands (`git fetch && git merge X`), string literals, `foo-git`, and
scripts the shell invokes.

Instead: when `bashRun` resolves `cwd` **inside the main-checkout repo root**
(`config.ncGit.repoRoot`), prepend a **shim directory** to `PATH` in the child
env. The shim dir contains a single executable `git` that `exec`s
`scripts/nc-git.sh "$@"`. Because the child shell finds the shim first, **every**
git invocation in that shell — including inside `&&` chains, subshells, and
scripts — routes through the wrapper with no string parsing.

- The wrapper already handles reentrancy via `NC_GIT_LOCK_TOKEN` (M4), so a
  compound `git fetch && git merge` shares ONE lock across both calls.
- The wrapper only *matters* for `refs/heads/main` writes (the hook gate);
  read ops (`status/log/diff/rev-parse`) pass through the wrapper harmlessly and
  still get audited — acceptable, but see Open Q1 on lock contention for reads.

## 3. Hard constraints (fail-open, never brick)
1. **Worktree exemption is absolute.** If `cwd` is NOT under the main-checkout
   repo root (i.e. it's a worktree, /tmp, a workspace), PATH is untouched —
   plain `git` runs. Verify against `git rev-parse --show-toplevel` equality with
   `config.ncGit.repoRoot`, NOT a substring match (worktrees live elsewhere).
2. **Kill switch honored.** If `config.ncGit.lockDisabled`, do not inject the shim.
3. **Shadow-first preserved.** This change does NOT flip enforce. `NC_GIT_ENFORCE`
   stays 0. The shim just makes main-writes *carry a token* so the shadow log
   trends to `token_ok:1` — proving the flip is safe BEFORE we flip it.
4. **git's own recursion must not break.** git porcelain shells out to `git`
   internally; the shim must be a transparent pass-through (reentrancy token
   already covers the lock). Verify a real `git merge`/`git rebase` still works
   through the shim.
5. **No new hot-path latency for non-git commands.** Injecting a PATH entry is
   O(1); acceptable. The shim only forks when `git` is actually invoked.

## 4. Files (expected)
- `src/system/exec-tools.ts` — in `bashRun`, compute `isMainCheckout(cwd)` and,
  when true + not lockDisabled, prepend the shim dir to child `PATH`.
- `scripts/git-shim/git` (tracked, mode 755) — `exec .../scripts/nc-git.sh "$@"`.
- Shim install: `scripts/install-git-hooks.sh` (or a sibling) ensures the shim
  is executable on deploy (mirrors hook install).
- Test: extend `scripts/tests/nc-git-test.sh` — assert that a `bash -lc "git …"`
  with cwd=main-checkout routes through nc-git (token present), and cwd=worktree
  does NOT.

## 5. Rollout
1. Ship shim + exec wiring, enforce STILL 0.
2. Bake: watch `logs/git-audit.log` — main-writes from agent bashRun should now
   show `token_ok:1` + real `agent`/`session`. Would-block trends to zero.
3. When the log shows zero lockless main-writes over real traffic, flip
   `NC_GIT_ENFORCE=1` (separate one-line change, its own go).

## 6. Open questions for A.S.A.G.I
- **Q1 (reads under lock):** should the shim pass read-only git ops straight to
  real git (skip the flock) to avoid serializing `git status`/`log` in the main
  checkout, or is auditing-everything worth the contention? nc-git currently
  locks on every op class.
- **Q2 (shim discovery robustness):** PATH-prepend vs `GIT_EXEC_PATH` vs an alias
  — which is least likely to be bypassed by a login shell re-sourcing PATH
  (`bash -lc` sources profile)? Does the shim survive `-l`?
- **Q3 (interactive/CLI providers):** claude-cli/codex spawn their own shells for
  git — do they inherit bashRun's env, or do they need the same shim wiring?
- **Q4 (self-update interaction):** self-update already sets `NC_GIT_SELF_UPDATE`
  and calls nc-git directly. With the shim on PATH, does its inner `git` double-
  wrap? (reentrancy token should make it a no-op — verify.)

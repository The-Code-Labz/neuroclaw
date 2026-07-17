# Spec — Main-Checkout Coordination Lock

**Date:** 2026-07-16
**Author:** Oracle
**Status:** DRAFT → awaiting A.S.A.G.I gate
**Lead (build):** TBD (Jarvis after gate)

---

## §0 — BINDING BUILD MANDATE

**Status: APPROVE-WITH-CHANGES (A.S.A.G.I, empirically verified against a scratch repo
mirroring the real topology — git 2.43, worktrees sharing the common gitdir).** The 6
corrections below are BINDING and **override any conflicting text in §3/§4/§7** of the
body. Build to §0.

**M1 — Mechanism B gate is REF-NAME-ONLY.** The enforcement gate fires when the
`reference-transaction` stdin line's updated ref is **exactly** `refs/heads/main`
(exact string match — NOT substring, or it snags `refs/heads/main-backup`). Do **NOT**
AND it with `toplevel`/`HEAD`/cwd. Verified: a worktree on `agent/*` doing
`git update-ref refs/heads/main <sha>` reports the *worktree's* context
(toplevel=worktree, branch=agent/*), so a toplevel-gated hook lets it through — reopening
the exact hole this exists to close. Ref-name-only is necessary AND sufficient: normal
worktree commits only move `refs/heads/agent/<name>`, never `refs/heads/main` → **zero
false positives**. (Native git 2.43 already refuses `branch -f main` / `fetch .:main`
from a worktree while main is checked out; `update-ref` is the one path with no native
guard — that's precisely what this hook covers.) toplevel-scoping stays correct for
`pre-commit` and `post-checkout` — just NOT for gating writes to `refs/heads/main`.

**M2 — Mechanism C (drift guard) uses `post-checkout`, NOT `reference-transaction`.**
Verified: a plain `git checkout <existing-branch>` is a symref repoint with no OID
change → `reference-transaction` fires **zero** times. Building C on it = a silent no-op
that logs nothing in shadow (a FALSE "clean bake") and does nothing in enforce. Use the
`post-checkout` hook, which fires correctly for branch AND detached-HEAD checkouts with
correct per-worktree `PWD`/toplevel (so toplevel-scoping to `/home/neuroclaw-v1` works
there). post-checkout is post-hoc (can't abort) → the guard DETECTS drift and (shadow)
logs / (enforce) auto-restores HEAD to `main` + loudly alerts, rather than blocking.

**M3 — Correct the update.sh facts + exempt its detached-HEAD state.** update.sh does
`git fetch` → `git checkout <TARGET_REF>` where TARGET_REF is `origin/main` (edge) or a
release **tag** `v*` (stable); `--rollback` checks out a raw SHA. **All three leave the
main checkout in DETACHED HEAD, not branch `main`** — and `git symbolic-ref --short HEAD`
*errors* in that state. So (a) fix §3.4/§7.5's "git pull" wording, (b) the drift guard
MUST treat "detached HEAD reached via the sanctioned update path" as NON-drift — do not
crash on the symbolic-ref error, do not classify it as drift. Route update.sh's
fetch/checkout through `nc-git` tagged `NC_GIT_SELF_UPDATE=1`; the drift guard exempts
that marker (answers Q3: yes, serialized like everything else, but with an explicit
detached-at-tag/origin-main allowance — not a silent privileged bypass).

**M4 — nc-git.sh reentrancy.** Verified: a nested `nc-git` call (outer holds the lock,
inner tries to `flock` the same file) blocks until `LOCK_WAIT_S` then fails with a
self-pointing "another session holds the lock." Fix: if `NC_GIT_LOCK_TOKEN` is already
set AND valid for the current process tree (inherited via env from the outer wrapper),
**skip the flock acquisition** and run git directly.

**M5 — Lock/TTL/override semantics stated explicitly (no ambiguity):**
- **TTL is advisory/alerting ONLY. NEVER auto-kill the holder.** Killing a `git
  merge`/`checkout` mid-flight corrupts the index / leaves partial state.
- **Stale-PID reclaim is COSMETIC only** — used solely for a friendlier error message.
  The lock file is **NEVER unlinked/recreated** by nc-git.sh (that would introduce the
  TOCTOU/double-lock bug flock exists to prevent). Always `flock` the stable path;
  rely on flock's kernel-level auto-release-on-fd-close for dead holders.
- **`NC_GIT_UNSAFE=1` semantics must be documented**: it still takes the flock
  (serialized emergency op, skips only the token check) — state this so it isn't
  assumed collision-safe.

**M6 — Single override env.** Reconcile the existing `pre-commit` `ALLOW_MAIN_COMMIT=1`
with the new override — use **ONE** override env across all hooks (`NC_GIT_UNSAFE=1`),
with `ALLOW_MAIN_COMMIT` kept only as a back-compat alias. Two envs for one concept get
bypassed.

**Rollout (binding):** SHADOW-FIRST is mandatory. Flip criterion raised: there are **14
active worktrees right now** — bake shadow mode against *real live-worktree traffic*
(not just the §7 synthetic tests) and require the shadow log show **zero would-block
hits** against that population before flipping `NC_GIT_ENFORCE=1`. The block itself is
verified clean (aborted txn, no corruption, clear `fatal:`), so enforce is safe to flip
*once proven* — just not safe to ship first.

**Deferred (fast-follow, NOT a build blocker):** Q5 authorization — a `git notes` /
branch-marker "has this branch passed gate review?" check before merge-to-main. Wire
after D (audit log) exists. Audit-attribution-only is the accepted v1 scope.

---

## 1. Problem

`/home/neuroclaw-v1` is a **single shared git checkout** that:
- the live server boots from (`neuroclaw-dashboard.service` runs `tsx` from this tree), and
- every agent session can mutate via `bash_run` git commands, with **zero mutual exclusion**.

This is a classic unguarded-shared-mutable-resource race, and it has caused **four
distinct incidents in one session**:

| # | Incident | Root git op |
|---|----------|-------------|
| 1 | Sanitized-publish mis-fire — an unattributed session fired a real publish + a forbidden backup→main merge dragging publish machinery onto main | `git merge` (unauthorized, concurrent) |
| 2 | Checkout drift — deploy tree left sitting on `feat/*` branches repeatedly; a restart would boot the wrong code | `git checkout` / `git switch` |
| 3 | Wrong-state `#2` merge — a parallel "Mio Naruse" session merged the **pre-delta BLOCKED** build of indexed-standards into main mid-gate | `git merge` (concurrent, unordered) |
| 4 | Recurring stray WIP — parallel sessions writing uncommitted files into the shared checkout, requiring repeated hand-cleanup | `git commit` / dirty index |

### Why the existing controls don't stop it
- **`pre-commit` hook is advisory-only** (prints a warning, `exit 0`) and covers **`commit` only** — it does nothing for `merge`, `checkout`, `reset`, which caused incidents 1–3.
- **`agent-worktree.sh` is opt-in** — nothing forces an agent to use a worktree instead of the shared tree.
- **No serialization** — two sessions can merge simultaneously (incident 3).
- **No attribution** — when incident 3 happened, git blamed "Mio Naruse" but that session denied it; we had **no forensic record** of which PID/session actually did it.

## 2. Goal

Make mutation of the **shared main checkout** a **serialized, attributed, authorized**
operation — without touching worktrees (the escape valve where agents must stay free),
and without any risk of **wedging the whole team** on a stuck lock.

Non-goals: touching worktree workflows, changing how agents build/test, remote push policy.

## 3. Constraints & landmines (from code investigation)

1. **Worktrees share the common gitdir.** `install-git-hooks.sh` installs into
   `$(git rev-parse --git-common-dir)/hooks`, which is **shared by every worktree**.
   Therefore any hook fires for worktree ops too, and **MUST scope strictly to the
   main checkout** (`git rev-parse --show-toplevel == /home/neuroclaw-v1`) — exactly
   like the current `pre-commit` does. A hook that blocks worktree commits makes the
   problem *worse*, not better. This is the #1 correctness risk.
2. **The control lives in the git-write path** — a bug here can **brick every agent's
   ability to commit/merge**, halting the whole team. Fail-safe design is mandatory:
   stale-lock reclaim, auto-release on holder death, a kill switch, and an audited
   emergency override.
3. **Oracle/Shorekeeper merge to main via `bash_run` constantly** — the sanctioned flow
   must route through the new wrapper, and the wrapper must be ergonomic or it will be
   bypassed.
4. **The self-update / restart path** (`update.sh`, `self-update.ts`) does `git pull` on
   the main checkout — it must remain functional (lock-aware, not blocked).
5. git is **2.43** → `reference-transaction` hook (2.28+) is available. `flock` present.

## 4. Design — layered, defense-in-depth

### Mechanism A — `nc-git` serialized wrapper (the mutex)
`scripts/nc-git.sh <git-args…>`:
- Acquires `flock -w <LOCK_WAIT_S>` on `/home/neuroclaw-v1/.git/nc-checkout.lock`.
- Writes lock state `{pid, token, agent, session, op, ts}` and exports
  `NC_GIT_LOCK_TOKEN=<random>` into the git child's env.
- Runs the git op, then releases (flock auto-releases on fd close / process death).
- On lock-wait timeout → clear error (`another session holds the checkout lock: <holder>`),
  never a silent hang.
- **Stale-lock reclaim**: if the recorded PID is dead, break and reclaim (logged).

All sanctioned main-checkout mutations (merge, commit, reset, checkout) go through this.
This serializes writers → kills incidents 1, 3, 4's index race.

### Mechanism B — enforcement hooks (fail-closed, but shadow-first: see §5)
Install a **`reference-transaction`** hook (the one hook that fires on *every* ref update —
commit, merge, reset, HEAD-moving checkout, branch create/delete) plus keep `pre-commit`.
When a hook fires **for a main-checkout mutation**, it checks whether a valid
`NC_GIT_LOCK_TOKEN` (matching live lock state) is present:
- **Present** → op was launched via `nc-git` → allow.
- **Absent/mismatch** → a raw `git merge`/`checkout` was run directly → **abort** (in
  `reference-transaction`'s `prepared` phase, non-zero exit aborts the txn).
- Overrides: `NC_GIT_UNSAFE=1` (audited emergency bypass) and `NC_GIT_LOCK_DISABLED=1`
  (global kill switch). Env inheritance is what distinguishes wrapper-launched git
  (has token) from a directly-shelled `git` (no token).

This converts advisory → **enforced**: you physically cannot mutate main's HEAD/tree
without going through the serialized, audited wrapper.

### Mechanism C — drift guard
Reject any op that would leave the **main checkout on a non-`main` branch**
(`checkout <feature>` / `switch`). Directly kills incident 2 (drift) and its dangerous
consequence (restart boots wrong branch). Merges *into* main keep HEAD on main → fine.
Agents wanting a feature branch use a **worktree**, which is unaffected.

### Mechanism D — audit log (attribution)
Every main-checkout git-write appends to `logs/git-audit.log` (append-only):
`{ts, pid, NC_AGENT, NC_SESSION, op, args, old_head→new_head, lock_held, token_ok}`.
This is the forensic record we lacked in incident 3 — "who merged that?" becomes answerable.

## 5. Rollout discipline — SHADOW FIRST (strong recommendation)

Mirroring the self-heal Phase 2 discipline: **a control that can brick the team's git
tree must not go straight to hard-block.** Ship in two phases:

- **Phase 1 — shadow/audit mode** (`NC_GIT_ENFORCE=0` default): the wrapper + audit log +
  hooks all run, but on a would-block condition the hook **logs and allows**. Prove against
  real traffic that (a) it never fires on legitimate worktree ops, (b) it correctly flags
  the direct-to-main-without-wrapper case, (c) the lock never wedges. Bake for a short window.
- **Phase 2 — enforce** (`NC_GIT_ENFORCE=1`): flip to hard-block once shadow shows zero
  false-positives. Config-watched env, reversible in seconds.

## 6. Safety rails (non-negotiable)
- `flock` auto-release on process exit (holder crash ≠ permanent wedge).
- Stale-lock PID-liveness reclaim + max lock-hold TTL.
- `NC_GIT_LOCK_DISABLED=1` global kill switch (instant disable if it misbehaves).
- `NC_GIT_UNSAFE=1` audited emergency override (does the op, loudly logged).
- Hooks **scoped strictly** to `toplevel == /home/neuroclaw-v1` — worktrees never affected.
- Lock-wait has a timeout with a clear message — never an indefinite hang.
- `nc-git` covers `update.sh`'s `git pull` so self-update/restart stays functional.

## 7. Deliverables
1. `scripts/nc-git.sh` — the serialized wrapper.
2. `scripts/hooks/reference-transaction` — the enforcement hook (+ updated `pre-commit`),
   tracked, installed via existing `install-git-hooks.sh`.
3. Audit log writer + `logs/git-audit.log` (gitignored).
4. `NC_GIT_ENFORCE` / `NC_GIT_LOCK_DISABLED` / `NC_GIT_UNSAFE` / `LOCK_WAIT_S` in `.env`
   + config, config-watched.
5. `update.sh` / self-update path routed through `nc-git` for its `git pull`.
6. Docs: CLAUDE.md note + a one-liner in the worktree script's header pointing at the
   sanctioned merge flow.
7. Tests: (a) worktree commit UNaffected, (b) direct `git merge` on main blocked in
   enforce mode / logged in shadow, (c) `nc-git merge` succeeds, (d) two concurrent
   `nc-git` merges serialize, (e) stale-lock (dead PID) reclaimed, (f) kill switch disables.

## 8. Open questions for A.S.A.G.I
1. **reference-transaction discrimination.** Given the shared common gitdir, is
   discriminating "main-checkout op" by (ref == `refs/heads/main`) + (per-worktree `HEAD`
   of the main checkout) sufficient, or do we need `GIT_DIR`/cwd detection to avoid
   false-firing on a worktree that also updates `refs/heads/main` via merge? This is the
   subtle correctness crux.
2. **Shadow-first vs straight-enforce.** I strongly recommend shadow-first (§5). Concur, or
   is the incident frequency high enough to justify straight-to-enforce with just the kill
   switch as the safety net?
3. **self-update exemption.** Should the `update.sh`/`self-update.ts` `git pull` route
   through `nc-git` (serialized with agent merges) or be a privileged exempt system flow?
4. **Lock granularity.** One global checkout lock (simple, serializes all main-checkout
   writes) — confirm this is the right call over finer-grained locking for a *safety* control.
5. **Authorization dimension.** Serialization + audit makes bad merges *ordered and
   attributable* but doesn't *prevent an authorized-looking session from a bad merge*. Is
   audit-attribution enough for now, or should the wrapper additionally gate on an
   allowlist of sanctioned merge actors / require a gate-approval marker on the branch?

## 9. Recommendation
Build A+B+C+D, **ship shadow-first**, flip to enforce after a clean bake. This directly
retires all four incident classes: serialization kills the concurrent/wrong-state merges,
the drift guard kills the branch-drift, the audit log gives us the attribution we lacked,
and the fail-safe rails ensure the cure is never worse than the disease.

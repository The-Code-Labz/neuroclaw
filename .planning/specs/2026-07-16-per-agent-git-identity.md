# Spec: Per-Agent Git Commit Identity

**Status:** DRAFT → ASAGI review
**Author:** Oracle
**Date:** 2026-07-16

## Problem

Every agent commit on this box is authored **"Mio Naruse <mio@neurolearninglabs.com>"** —
regardless of which agent actually did the work. Verified live:

```
git config --global user.name  = Mio Naruse
git config --global user.email = mio@neurolearninglabs.com
```

There is **one shared global git identity and no per-agent override anywhere** — no repo-local
config, no `GIT_AUTHOR_*` env, no identity-setter in any script. All agents inherit the global.
Last 12 commits on main (game-studio, loop-engineering, workspace-introspection, standards-hook,
openmontage, etc. — clearly different agents) are **all** stamped "Mio Naruse."

**Impact:** `git log` author is worthless for attribution. Ownership of any branch/commit is
unknowable, blame is misleading, and it wrongly credits/blames one real persona (Mio) for the
entire team's output. This directly bit us: last turn's branch-ownership analysis was wrong
*because* it trusted the author name.

## Root cause & fix seam (grounded)

The tool executor **already knows the real agent** at commit time:
- `src/tools/registry.ts:541` — `getAgentById(ctx.agentId)?.name` (same pattern at :827/:867).
- Agents run shell (and thus `git commit`) through the `bash_run` tool → `exec-tools.ts` `bashRun(opts)`
  (which carries `opts.agentId`) → assembles child env `sub.env` → `spawnCollect({ env: sub.env })`
  (`src/system/spawn-collect.ts:34`).

Git honors `GIT_AUTHOR_NAME/EMAIL` + `GIT_COMMITTER_NAME/EMAIL` **over** config, in **any** working
directory. So injecting those four vars into `sub.env` in `bashRun`, derived from `opts.agentId`,
fixes attribution universally — shared serving tree **and** every worktree — with no per-worktree
config and no history rewrite.

## Design

1. **New helper** `gitIdentityEnv(agentId): Record<string,string>` (colocated with exec-tools or a
   small `git-identity.ts`):
   - Resolve `agent = getAgentById(agentId)`.
   - `GIT_AUTHOR_NAME = GIT_COMMITTER_NAME = agent.name`.
   - `GIT_AUTHOR_EMAIL = GIT_COMMITTER_EMAIL = <slug>@<AGENT_EMAIL_DOMAIN>` where `slug` =
     `agent.name` lowercased, non-alnum → `-`, collapsed. Domain from config
     (`AGENT_EMAIL_DOMAIN`, default `neuroclaw.agents` — a non-resolving reserved-style domain so
     we never leak/impersonate a real mailbox).
   - If `agentId` is null/unknown → **return `{}`** (fall through to global config; never break
     system/user/CLI commits).
2. **Inject in `bashRun`** — merge `gitIdentityEnv(opts.agentId)` into `sub.env` **before**
   `spawnCollect`. Both author *and* committer set (or merges still show the global as committer).
3. **Neutralize the global default** — change the box's global `user.name/email` from a real
   persona to a neutral system identity (e.g. `NeuroClaw System <system@neuroclaw.agents>`) so any
   commit that *doesn't* go through `bashRun` (SDK built-in Bash, manual ops, hooks) no longer
   falsely credits Mio. Low-risk, one command.

## Load-bearing open questions (for ASAGI / build)

- **Q1 (blocking): does every agent `git commit` actually go through `bashRun`?** The Claude SDK
  exposes its **own built-in Bash tool** separate from our registry `bash_run`. If agents commit via
  the SDK Bash, env injection in `bashRun` won't reach them. Must verify which path agents use to
  run git; if SDK Bash is in play, either disable it (force registry `bash_run`) or inject there too.
  Step #3 (neutral global default) is the safety net if some commits slip the injected path — they
  become "NeuroClaw System", which is honest, not a false Mio credit.
- **Q2: email domain** — `neuroclaw.agents` (non-resolving) vs a real owned domain vs `.local`.
  Real domain we don't control = impersonation risk; `.local`/reserved = clean. Lean reserved.
- **Q3: name collisions / renames** — two agents with identical `name`? Slug is name-derived, so
  identical names collapse to one email. Acceptable (they're distinct rows but same display id);
  flag only.
- **Q4: retroactive history** — existing commits stay "Mio Naruse". Rewriting author on a shared,
  backed-up repo is destructive and out of scope. Fix is **forward-only**; accept the historical
  smear.
- **Q5: does `sub.env` already carry anything git-related** that we'd stomp? (Grounding says no —
  it's scrubbed base env + broker secrets — but confirm no existing `GIT_*`.)

## Verification

- Unit: `gitIdentityEnv('<Oracle id>')` → correct 4 vars; `gitIdentityEnv(null)` → `{}`.
- Live: two different agents each `git commit` a trivial change via `bash_run` → confirm
  `git log --format='%an <%ae>'` shows **each agent's own name/email**, not Mio.
- Regression: a system/no-agent `bash_run git commit` → still attributes to the (now neutral) global.
- tsc clean.

## Non-goals
- Rewriting historical author names.
- Per-worktree local config (env injection supersedes it and covers the shared tree too).
- Signing/GPG.

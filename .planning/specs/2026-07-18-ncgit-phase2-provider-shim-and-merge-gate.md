# Spec — nc-git Phase 2 (CLI-provider shim) + Q5 (merge-gate)

**Date:** 2026-07-18
**Author:** Oracle
**Status:** DRAFT — awaiting A.S.A.G.I gate
**Depends on:** coordination-lock Phase 1 (merged, `b6d4d70a`, shadow-live, `NC_GIT_ENFORCE=0`)

---

## §0 — BINDING MANDATE (A.S.A.G.I gate 2026-07-18 — overrides body on conflict)

**Verdict: WS-A APPROVE-WITH-CHANGES (build now) · WS-B BLOCK (hold — prerequisites first).**
Per §4 independence, WS-A proceeds without WS-B.

### WS-A — build now, with these mandatory corrections:
- **M-A1 (must-fix, empirically verified):** `claude-interactive.ts:199` passes `env: sub.env`
  to the tmux **client execFile** — this is a **silent no-op** for every session after the
  first, because a persistent tmux server (live since Jul 13) makes new panes inherit the
  **server's** captured global env, not the client's. Do **NOT** just extend
  `buildChildEnv`/`maybeInjectGitShim` here. Deliver PATH + `NC_AGENT` + `NC_SESSION` via
  **`tmux -e KEY=VALUE`** (mirror `antigravity-session.ts:146-167`), and update
  `claude-tmux.ts`'s `ensureSession` tmux calls to accept/emit `-e` pairs.
- **M-A2:** `antigravity-session.ts:166` already uses `-e` correctly — just add
  `NC_AGENT`/`NC_SESSION`/shim-`PATH`/`NC_GIT_REAL_GIT` to its `envArgs`.
- **M-A3:** `codex-cli.ts:217` + `opencode-cli.ts:168` are real one-shot `spawn()`s whose
  only callers never set `opts.cwd` → they inherit Node cwd = main checkout. Trivial fix:
  mirror bashRun exactly (`isMainCheckout` + `maybeInjectGitShim` + `buildChildEnv`).
- **M-A4:** `codex-app-server.ts` is a **singleton persistent process** (env fixed at cold
  start, `proc.start()` idempotent). Per-call attribution is **structurally impossible**
  (first-agent-wins **misattribution** — worse than blank). **Explicitly scope it OUT** of
  WS-A's per-call-attribution guarantee in §2. Either (a) route its git through the already-
  attributed `bash_run` MCP tool, or (b) document it as "shim-active, PATH-safe, attribution
  best-effort/stale" pending a future spec. Do NOT silently claim WS-A covers it.
- **M-A5:** Extract the shared helpers into **`src/system/nc-git-env.ts`**
  (`isMainCheckout`, `maybeInjectGitShim`, the `NC_AGENT`/`NC_SESSION` stamping — currently
  unexported private fns in `exec-tools.ts:47-77`). Have `exec-tools.ts` import from it too.
  No second copy, no exporting internals ad-hoc.
- **M-A6:** Fork-bomb guard (Phase 1 M1) is orthogonal/already-safe (content-based, not
  injection-mechanism-based) — but keep a no-recursion test for the tmux env path anyway.
- Default posture SHADOW via the single `NC_GIT_ENFORCE` flag (M6). Kill switch
  `NC_GIT_LOCK_DISABLED=1` must disable provider injection identically to bashRun.

### WS-B — BLOCKED. Do NOT build the note-writer until BOTH land:
- **M-B1 (forgery hole):** `git notes` is NOT in `nc-git.sh`'s `is_mutation()` list and the
  hook only fires on `refs/heads/main` — so `git notes add refs/notes/nc-review` is currently
  **unlocked, unaudited, ungated**. Any agent sharing the repo/OS identity can fabricate an
  APPROVE note. An **unsigned note is not a control.** Required: **HMAC-sign the note payload
  with a server-only secret** (reuse the `nc-git.sh` random-hex/`DASHBOARD_TOKEN` pattern);
  merge-check does `git notes show` + local `openssl` HMAC verify (still zero network/DB,
  fail-open on tooling error).
- **M-B2 (missing linkage prerequisite):** there is **no branch↔review linkage** in the
  codebase today. `task-manager.ts`/`AppTask` has no branch column; the real gate is
  `holdout-reviewer.ts` (not `review-service.ts`), and it reviews narrative task text with
  no diff/branch/SHA (holdout-reviewer.ts:144-148). Nothing knows which `agent/<name>` tip a
  verdict applies to. Add a **`tasks.branch_ref`** column populated by the dispatcher/agent at
  task/worktree creation **before** any note-writer is implemented. This is a prerequisite,
  not an implementation detail.

### §6 rulings (binding):
1. Marker keying: git-notes are SHA-content-addressed → tip-pinning handles **staleness**
   for free (force-push → "no note"), but **NOT authenticity** → HMAC (M-B1) required regardless.
2. Provider audit: see WS-A table. codex-app-server scoped out (M-A4).
3. Shared helper: `src/system/nc-git-env.ts` (M-A5).
4. Fork-bomb: no regression risk from `-e` vs execFile vs spawn env (M-A6).
5. Same `NC_GIT_ENFORCE` flag for WS-B's no-review check — no second flag (M6).

---

## §1 — Context: the two remaining gaps before `NC_GIT_ENFORCE=1`

Phase 1 shipped the mutex (`nc-git.sh`), the ref-name-only `reference-transaction`
enforcement hook, the `post-checkout` drift guard, and the audit log — all live in
**shadow** (`NC_GIT_ENFORCE=0`). The bashRun exec path (`src/system/exec-tools.ts`)
already injects the PATH shim + `NC_AGENT`/`NC_SESSION` attribution when cwd is the
main checkout (`maybeInjectGitShim` + `buildChildEnv`, verified at exec-tools.ts:205/220).

The shadow audit log (`logs/git-audit.log`) proves two things:
1. The gate fires **only** on `refs/heads/main` — zero worktree-branch noise. Safe.
2. **Every** unwrapped main-write is `agent:"", token_ok:0, would-block`. Nothing but
   the operator/bashRun path carries a token yet. Flipping enforce today would block
   legitimate work.

Two writer channels remain unwrapped. Both must be closed before enforce can flip.

### Gap A — the interactive CLI providers write to main outside bashRun
`src/providers/claude-interactive.ts`, `antigravity-session.ts`, and the codex
providers spawn **tmux** sessions with:
- `cwd: process.cwd()` = **the main checkout** (claude-interactive.ts:199,
  antigravity-session.ts:166 `new-session -c process.cwd()`), and
- `env` built from raw `{ ...process.env }` (claude-interactive.ts:122) — it does
  **not** route through `buildChildEnv`, so **no shim and no `NC_AGENT`/`NC_SESSION`**.

Any `git merge/checkout/reset` an agent runs inside its tmux pane therefore hits the
main checkout unwrapped and unattributed. This is almost certainly the dominant source
of the blank-attribution would-block hits — and the exact "Mio Naruse" ghost-actor
pattern that has bypassed the review gate three times this thread.

### Gap B — no semantic anti-bypass gate (Q5)
The `reference-transaction` hook enforces only **"does the caller hold a lock token"**
(`token_ok()`). It does **not** verify **"did this branch pass review before merging
to main."** A holder of the lock can still merge unreviewed work. Three times this
thread a branch merged to main mid-review (including the coordination-lock's own Phase
1). Enforcing the lock alone does not stop this; it only serializes it.

---

## §2 — WS-A: Phase 2 — route CLI-provider git through nc-git

**Goal:** make the interactive CLI providers behave like the bashRun path — git ops in
the main checkout carry a lock token and real attribution.

**Approach (mirror the proven Phase 1 pattern, do NOT re-derive):**
1. Factor the exec-tools helpers (`NC_GIT_SHIM_DIR`, `isMainCheckout`, `maybeInjectGitShim`,
   the `NC_AGENT`/`NC_SESSION` stamping from `buildChildEnv`) into a **shared module**
   (e.g. `src/system/nc-git-env.ts`) so bashRun and the providers use one implementation.
   No second divergent copy.
2. In each CLI provider's session spawn, before building the tmux env:
   - stamp `NC_AGENT = agentId`, `NC_SESSION = sessionId`, and
   - prepend the git-shim dir to the session `PATH` + set `NC_GIT_REAL_GIT=/usr/bin/git`
     (via the shared helper), **only** when `!config.ncGit.lockDisabled`.
   Targets: `claude-interactive.ts`, `antigravity-session.ts`, `codex-app-server.ts` /
   `codex-cli.ts` / `opencode-cli.ts` (audit which actually spawn a shell that can run git).
3. The shim + `nc-git.sh` + hook already **self-scope to the main checkout** (`nc-git.sh`
   guards `NC_GIT_REPO_ROOT`; the hook fires only on `refs/heads/main`). So a broadly-injected
   shim is safe: worktree git ops pass straight through, only main-checkout writes take the lock.

**Invariants (fail-open, must hold):**
- **No fork-bomb** — the shim's own `git` calls resolve via `NC_GIT_REAL_GIT` (Phase 1 M1);
  Phase 2 must not reintroduce a PATH path that lets a provider's git re-enter the shim
  without the real-git pin. Include a no-recursion test for the tmux env path.
- **process.env is never mutated** — inject into the child/tmux env only (Phase 1 M3).
- **tmux per-arg limits** — providers use `send-keys`/`-e KEY=VALUE`; PATH is a short string,
  but verify the injected env does not blow the tmux per-argument cap that these files
  already work around.
- **Read/write split preserved** — `git status`/`log` inside a pane must not take the lock
  (Phase 1 M2 already handles this in nc-git.sh; Phase 2 changes only which env has the shim).
- **Kill switch** — `NC_GIT_LOCK_DISABLED=1` must fully disable injection in the provider
  path too, identically to bashRun.

**Success signal:** after WS-A ships + restart, git ops driven by CLI-provider agents in the
main checkout appear in the audit log with `agent:"<name>", token_ok:1` instead of blank
would-block. The residual blank/would-block entries trend to zero.

---

## §3 — WS-B: Q5 — merge-gate (review-marker enforcement)

**Goal:** a merge into `refs/heads/main` must prove the incoming branch passed review.
This is the actual anti-bypass control; the lock only serializes, it does not verify.

**Proposed mechanism (git-notes marker — gate may override):**
- On an **APPROVE** verdict, `review-service.ts` (the holdout/gate path) writes a
  **git note** in a dedicated namespace `refs/notes/nc-review` on the **approved branch
  tip SHA**, containing `{reviewer, verdict, task_id, ts}`. Git-native, travels with the
  commit, readable by the shell hook offline (no DB coupling at hook time).
- `nc-git.sh`, when the op is a **merge that advances `refs/heads/main`**, resolves the
  incoming tip SHA and checks for a valid `nc-review` note. Missing/invalid →
  `mode:"would-block-no-review"` in shadow; hard-block in enforce.
- **Operator override:** `NC_GIT_UNSAFE=1` bypasses (audited), exactly as today — for
  emergency/hotfix merges (e.g. the exec-bit hotfix this thread).

**Why git-notes over a DB check:** the `reference-transaction` hook is a POSIX shell script
that must run inside git's own transaction with `set -euo pipefail`. A DB round-trip there
is fragile and a fail-closed hazard (cf. Phase 1's audit-write BLOCK). A note lookup is a
local `git notes show` — no network, no DB, fail-open-safe.

**Marker source of truth:** the verdict already lives in the DB
(`tasks.terminal_outcome`, `tasks.reviewer_feedback`, `tasks.verification_mode`). WS-B adds
a **projection** of APPROVE verdicts → git-notes at verdict-write time. The DB stays
authoritative; the note is the hook-readable cache.

**Scope boundary (v1):**
- v1 gates only **merges that advance main**. Fast-forward of an already-noted tip is fine
  (the note rides the tip). Direct commits to main by the operator via nc-git are allowed
  (attribution + lock already cover those); a follow-up can extend the marker requirement.
- The gate must **not** block `update.sh`'s sanctioned detached-HEAD checkout
  (`NC_GIT_SELF_UPDATE=1`) or worktree-branch writes.

**Open design question for the gate:** should Q5 key the note on the **branch tip** or on a
**merge-intent record**? Branch-tip is simplest but a force-push after approval could swap
the tip out from under the note — the gate should rule on whether tip-pinning is sufficient
or whether we need a content hash / signed marker.

---

## §4 — Rollout discipline (shadow-first, mandatory)

Same discipline as Phase 1 and self-heal Phase 2:
1. **WS-A ships first** (it's the enforce-prerequisite). Bake in shadow; watch the audit log
   trend blank/would-block → attributed/token_ok. Only when the log shows **zero unwrapped
   main-writes across real provider traffic** is enforce viable.
2. **WS-B ships in shadow** — log `would-block-no-review` without blocking; confirm every
   legitimate reviewed merge carries a note and only genuine bypasses light up.
3. **Flip `NC_GIT_ENFORCE=1` only after both shadow logs are clean.** One env line.
4. **Kill switch** `NC_GIT_LOCK_DISABLED=1` disables the whole mechanism instantly if it
   misbehaves. `NC_GIT_UNSAFE=1` is the per-op audited override.

Each WS is **independently buildable + gateable**. WS-A can merge and bake while WS-B is
still being built.

---

## §5 — Test plan
- **WS-A:** unit/integration — provider-spawn env includes shim dir + `NC_AGENT`/`NC_SESSION`
  when `!lockDisabled`; excludes both when `lockDisabled=1`. No-recursion test for the tmux
  env path (fork-bomb guard). tmux per-arg cap not exceeded.
- **WS-B:** APPROVE verdict writes a valid `refs/notes/nc-review` note on the branch tip;
  nc-git merge of a noted branch → `result:0`; merge of an un-noted branch →
  `would-block-no-review` (shadow) / block (enforce); `NC_GIT_UNSAFE=1` override works;
  `update.sh` detached-HEAD path unaffected.
- **Regression:** Phase 1's `nc-git-test.sh` (incl. the new tracked-exec-bit guard) still 100%.

---

## §6 — Open questions for the gate
1. **Q5 marker keying** — branch-tip note vs. content-hash/signed marker (force-push resilience)?
2. **Provider audit** — which of codex-app-server / codex-cli / opencode-cli actually spawn a
   git-capable shell in the main checkout? (claude-interactive + antigravity-session confirmed.)
3. **Shared helper boundary** — is `src/system/nc-git-env.ts` the right factoring, or should the
   providers import directly from exec-tools to avoid a new module surface?
4. **WS-A vs WS-B independence** — confirm WS-A can merge + bake without WS-B, and that shipping
   WS-B's note-writer before enforce is harmless (notes are inert until the merge-check reads them).
5. **Default posture** — both WS default to shadow via `NC_GIT_ENFORCE` (single flag). Confirm
   Q5's no-review check is gated by the **same** `NC_GIT_ENFORCE` flag, not a second one (Phase 1 M6).

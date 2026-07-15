# Spec: GitHub Self-Update Feature

**Status:** REVISED v2 — ASAGI-reviewed, corrections below are BINDING (override §2-§6 where they conflict)
**Author:** Oracle · 2026-07-15
**Goal:** A safe, one-action "update the server from GitHub" flow so end-users (and us) can pull the latest release, rebuild, and restart — without the manual `fetch → merge → npm → build → restart` dance, and with automatic rollback if the update breaks.

---

## 1. Problem / current state

Updating the running server today is a manual, error-prone sequence:
1. `git fetch <remote>` — but on-disk remote URLs carry **empty tokens** (`https://<empty>@github.com/...`), so fetch fails auth unless `SHARED_GITHUB_PAT` is injected.
2. `git merge --ff-only` / `pull`
3. `npm install` if `package-lock.json` changed
4. `npm run build:dashboard` if any `.jsx` changed
5. DB migrations — already idempotent + WHERE-guarded, run automatically at boot (`runMigrations` @ `db.ts:16`)
6. `POST /api/system/restart` → `process.exit(0)` → systemd `Restart=always` brings it back

No end-user could do this. There is **no update endpoint, script, or mechanism** in the codebase today (verified — the only "update" hits are unrelated task-row self-updates).

**Deploy facts (grounded):**
- systemd unit `neuroclaw-dashboard.service`, `WorkingDirectory=/home/neuroclaw-v1`, `ExecStart=tsx src/dashboard/server.ts`, `Restart=always`.
- Runs from **source via tsx** (no compiled `dist` in the hot path) — so a backend update is live purely by pulling `.ts` + restarting; no `npm run build` needed for backend.
- Frontend is a **built Vite bundle** (`build:dashboard` → v2, `build:dashboard:v4` → v4) served from gitignored `dist` — so a frontend update **does** need a rebuild.
- Migrations run at boot, idempotent.

---

## 2. Design overview

A new module `src/system/self-update.ts` + two routes, driven by a state machine that is **safe-by-default** (refuses on dirty tree, tags a rollback point, gates on typecheck, and can auto-revert a broken update).

```
GET  /api/system/update/check   → { current, remote, behind, ahead, dirty, commits[] }
POST /api/system/update         → runs the flow, streams progress, ends by restarting
GET  /api/system/update/status  → last/in-flight run status (survives the restart via a marker file)
```

### Update flow (`runSelfUpdate`)
```
0. PREFLIGHT
   - UPDATE_ENABLED must be true (kill switch, default false until we choose to expose it)
   - working tree clean? If dirty → REFUSE unless {stash:true} (then `git stash push -u` w/ labeled ref)
   - resolve UPDATE_REMOTE (default origin) + UPDATE_BRANCH (default main)
1. FETCH  — inject SHARED_GITHUB_PAT into an ephemeral authenticated fetch URL (never written to disk/config; scrubbed from output)
2. ASSESS — behind==0 → "already up to date", done. Capture the commit list for the changelog.
3. TAG    — `git tag rollback/pre-update-<ISO>` at current HEAD (the revert anchor)
4. APPLY  — `git merge --ff-only <remote>/<branch>`  (ff-only: refuses divergence rather than creating a merge/clobber)
5. DEPS   — if package-lock.json changed in the range → `npm install` (bounded timeout)
6. BUILD  — if any src/dashboard/**/*.{jsx,tsx,css} changed → `npm run build:dashboard` (+ :v4 if v4 changed)
7. VERIFY — `npx tsc --noEmit` gate. Fail ⇒ ROLLBACK (`git reset --hard <tag>`, revert deps/build), report, ABORT (no restart)
8. MARK   — write update-marker.json { phase:'restarting', fromSha, toSha, tag, ts } to a known path
9. RESTART— respond to the client, then process.exit(0). systemd brings up the NEW code.
```

### Boot-canary (crash-loop protection) — the load-bearing safety piece
The real danger: new code that **typechecks but crashes on boot**. systemd `Restart=always` would then loop forever on broken code, and the server is down with no human able to intervene.

- On boot, `server.ts` checks for `update-marker.json` with `phase:'restarting'`.
  - If present, it flips it to `phase:'verifying'` with an attempt counter + timestamp, and arms a **"boot healthy" callback**: once the HTTP server is listening AND core subsystems init OK, it clears the marker (`phase:'ok'`).
  - If the process **dies before clearing** the marker (crash on boot), the *next* boot sees `phase:'verifying'` with `attempts>=N`. It then **auto-reverts**: `git reset --hard <tag>` back to `fromSha`, clears the marker, and lets systemd restart into the known-good code. One clean auto-heal, then it stays on the good version and surfaces the failure.

### Rollback anchor retention
Keep the last K `rollback/pre-update-*` tags (prune older), so a human can manually `git reset --hard` to any recent pre-update point even after a successful update.

---

## 3. Security (Oracle: this is an RCE-adjacent surface)

An update endpoint **executes arbitrary upstream code** and restarts the server. Non-negotiables:
1. **Auth-gated** — lives under `/api` (dashboard auth). Additionally require the same admin gate as `/api/system/restart` / broker-admin routes.
2. **Kill switch** — `UPDATE_ENABLED` (default **false**). The feature ships dormant; we flip it on deliberately.
3. **Remote is trust-pinned** — only `UPDATE_REMOTE`/`UPDATE_BRANCH` from env are honored; the request body cannot point the update at an arbitrary repo/branch. No request-supplied remote URLs, ever.
4. **PAT never persists** — inject `SHARED_GITHUB_PAT` into the fetch URL in-memory only; never write it to `.git/config` or logs; scrub it from all streamed output (reuse the broker scrubber).
5. **ff-only** — never `reset --hard` to remote blindly on apply (that would discard local commits silently). ff-only refuses divergence and surfaces it.
6. **Audit** — every update logged with actor, fromSha→toSha, outcome.

---

## 4. UI

A "System Update" card (v4 settings / security-hub, mirrored in v2 settings):
- **Check for updates** → calls `/check`, shows behind-count + changelog (commit subjects in the range).
- **Update & restart** → confirm dialog (names the version jump) → `POST /update` → live progress (phases from §2) → auto-reconnect after restart → success/rollback banner.
- Disabled with an explanatory note when `UPDATE_ENABLED=false`.

---

## 5. Env config
```
UPDATE_ENABLED=false          # kill switch — ship dormant
UPDATE_REMOTE=origin          # trust-pinned remote
UPDATE_BRANCH=main            # trust-pinned branch
UPDATE_CANARY_MAX_ATTEMPTS=2  # boot failures before auto-revert
UPDATE_ROLLBACK_KEEP=5        # rollback tags retained
```

---

## 6. Build order
1. `src/system/self-update.ts` — the state machine (`checkForUpdate`, `runSelfUpdate`, rollback, git helpers w/ PAT injection + scrub)
2. Boot-canary hook in `server.ts` (marker read/verify/clear + auto-revert path)
3. Routes: `/api/system/update/check`, `/update`, `/update/status`
4. `config.update` getter + the 5 env vars
5. UI card (v4 + v2) — behind check → build:dashboard
6. Docs: `docs/ops/self-update.md`

## 7. Verification
- `checkForUpdate` against a real remote (behind-count + changelog correct)
- Dirty-tree refusal; stash path
- Rollback path: force a `tsc` failure mid-update → confirm auto reset to tag, no restart
- Canary: simulate a boot-crash marker → confirm next boot auto-reverts
- PAT scrub: confirm no token leaks into status/log output

## 8. Open questions (for ASAGI)
1. **origin is stale** (session-long "not pushed to origin"). The feature is remote-agnostic, but for real end-user use, the canonical remote must be kept current. Confirm: target `origin`, or a dedicated `release` remote/branch?
2. Auto-revert on boot-crash — one attempt then pin-to-good (proposed), or notify-and-halt instead of auto-revert?
3. Backend is tsx-from-source (no `npm run build` for backend). Confirm we only ever need `build:dashboard` for frontend, never a full `tsc` build step to run.
4. Should `/update` also run `npm run build:dashboard:v4` conditionally, or is v2 the only served bundle in prod?

---

## 9. ASAGI corrections — BINDING (v2)

**C1 — PAT via header, never in a URL (fixes disk-leak + stream-leak at the root).**
`.git/FETCH_HEAD` persists the fetch URL to disk verbatim → a PAT-in-URL leaks to disk (violates §3.4), and streamed git output bypasses the post-hoc scrubber. Root fix: use
`git -c http.extraHeader="Authorization: Bearer ${PAT}" fetch <remote-NAME> <refspec>`
against the plain, already-configured remote name. PAT never enters a URL → nothing for FETCH_HEAD, error messages, or verbose output to leak. Every git invocation runs inside
`agentStore.run({agentName:'system',sessionId:'self-update'}, () => broker.withSecrets(['SHARED_GITHUB_PAT'], async(env)=>...))`
(HTTP route has no ambient agent context → `broker.withSecrets` throws `no_agent_context` without the wrap).

**C2 — fetch WITH an explicit tracking-ref refspec.** `git fetch <url> <branch>` only moves `FETCH_HEAD`, not `refs/remotes/<remote>/<branch>`. ASSESS/APPLY against a named tracking ref would then compare against a STALE ref. Fetch as
`git ... fetch <remote> "+refs/heads/<branch>:refs/remotes/<remote>/<branch>"`
and compute behind/ahead + merge against the freshly-updated `<remote>/<branch>`. (Simpler alt: compute everything against `FETCH_HEAD` — either is fine, pick one and be consistent.)

**C3 — dirty-check is TRACKED-ONLY.** `_shared/` and other untracked dirs are permanent-by-design (sandbox exemption) → a naive `git status --porcelain` makes the repo *always* dirty. Preflight uses `git diff --quiet && git diff --cached --quiet` (tracked changes only). Let git's native "untracked working-tree files would be overwritten" be the collision safety net.

**C4 — stash MUST be restored.** If `stash:true` is used, `git stash pop` is a mandatory step after RESTART *and* after ROLLBACK, or the stash ref is surfaced in the final report. Never leave WIP stranded in the stash list.

**C5 — boot-canary is TWO layers (in-process cannot catch import-time crashes).**
- **Layer A (systemd, the real backstop for import/syntax crashes):** add `StartLimitIntervalSec` + `StartLimitBurst` to the unit so a crash-looping new binary is caught by systemd itself (before `tsx` even transpiles our code, no in-process hook can observe it). Pair with an `ExecStartPre=` tiny **CJS** pre-check (outside the tsx module graph) that, if the marker is `phase:'verifying'` with `attempts>=MAX`, runs `git reset --hard <fromSha>` and clears the marker *before* tsx starts.
- **Layer B (in-process, for "imports fine but a startup fn throws"):** the existing `uncaughtException` handler (`server.ts:138`) keeps the process alive — so while marker phase is `'verifying'`, that handler must **`process.exit(1)`** instead of swallowing, so a broken boot actually crashes and lets Layer A count it.
- **Clear-marker hook:** fire inside the `serve()` listen callback, right AFTER `runMigrations`/`getDb()` succeeds (the `logAnalytics('server_started')` at ~`server.ts:627`) and BEFORE the flaky subsystem block (~657+). Everything after is best-effort/non-gating (Discord/MCP already `.catch`-and-continue).
- **Auto-revert read** must run before `killExistingDashboard()` (`server.ts:113`) — pulled into the `ExecStartPre` CJS pre-check per Layer A.

**C6 — migrations: backward-compat is an operating ASSUMPTION, not a guarantee.** `runMigrations` is forward-idempotent (gated table-rebuilds won't repeat), BUT code-rollback never reverts schema — so an auto-reverted old binary runs against a forward-migrated DB. Today all migrations add nullable/defaulted columns (safe). Document the hard rule: **every migration must stay backward-compatible with the immediately-prior release.** Canary reverts CODE only.

**C7 — second factor on `/update`.** `/api/system/restart` has NO admin tier — single global `DASHBOARD_TOKEN` bearer (`routes.ts:865`). `/update` is strictly more dangerous (arbitrary upstream RCE). Require the POST body to echo a short-lived nonce issued by `/check` (bind check→apply, block blind POSTs).

**C8 — notes:** `/chat-mode` (`chat-mode.html`, served directly `server.ts:404`) is NOT a Vite build — don't add it to the rebuild glob. The stdio MCP bridge (`dist/mcp/stdio-server.js`, Claude-Desktop) needs a manual `npm run build` — self-update does NOT touch it (doc it). Config getter mirrors `claudeInteractive` (`config.ts:1115`), live env reads. UI: `v4/src/page-security-hub.jsx` + `v2/src/page-settings.jsx` both exist.

**Top-3 before flipping `UPDATE_ENABLED`:** C1 (PAT-via-header) · C2 (tracking-ref) · C3+C4 (tracked-dirty + stash-restore).

---
title: Dependency self-heal & deploy-tree deps guard
order: 20
---

# Dependency self-heal & deploy-tree deps guard

## The failure this exists for

`neuroclaw-dashboard.service` runs the app through the tsx loader:

```ini
ExecStart=/home/neuroclaw-v1/node_modules/.bin/tsx src/dashboard/server.ts
```

The entrypoint *is* a file inside `node_modules`. If that directory is emptied,
systemd cannot exec anything at all — each start dies with `status=203/EXEC` in
about 2ms, which is fast enough that the ten restarts allowed by
`StartLimitBurst` are consumed in roughly 30 seconds. systemd then gives up with
`Start request repeated too quickly` and the service stays dead until a human
notices and reinstalls by hand.

Blast radius is larger than the dashboard: every worktree created by
`scripts/agent-worktree.sh` symlinks `node_modules` at this same directory, so a
single wipe also breaks `npx tsc --noEmit` in every agent worktree at once.

This happened on **2026-08-28**: `node_modules` was emptied at 06:31, the running
process was restarted at 06:42, and the service was down until 07:10. Disk,
inodes, git state and the self-update canary were all healthy — the only fault
was the missing directory.

## Layer 1 — self-heal at boot (`scripts/ensure-deps.cjs`)

Wired as an `ExecStartPre`, before tsx is exec'd:

```ini
ExecStartPre=-/usr/bin/node /home/neuroclaw-v1/scripts/ensure-deps.cjs
TimeoutStartSec=900
```

Reference copy of the drop-in:
`infra/systemd/neuroclaw-dashboard.service.d/ensure-deps.conf`.
Deployed to `/etc/systemd/system/neuroclaw-dashboard.service.d/ensure-deps.conf`
(`systemctl daemon-reload` after any change).

Behaviour:

| Condition | What happens |
|---|---|
| `node_modules/.bin/tsx` resolves | No-op, exits in ~60ms. The normal boot. |
| Entrypoint missing | `npm ci --no-audit --no-fund`, falling back to `npm install` only if the lockfile is unusable |
| Install attempted < 5 min ago and still missing | Backs off instead of reinstalling |
| Anything throws | Fail-open, exit 0 — `ExecStart` then reports the real error |

Like `update-precheck.cjs` this is pure CJS with no project imports: it has to
run *before* the dependency that transpiles TypeScript exists, so it cannot
import anything tsx would need to load.

`TimeoutStartSec=900` is not cosmetic. The inherited default is 90s and a cold
`npm ci` in this repo takes about 2 minutes, so at the default the install is
SIGKILLed partway through — leaving a half-populated `node_modules`, which is
strictly worse than the empty one it was repairing.

**Kill switches:** `ENSURE_DEPS_ENABLED=false` disables the script; deleting the
drop-in disables the wiring. Tunables: `ENSURE_DEPS_COOLDOWN_MS` (default
300000), `ENSURE_DEPS_TIMEOUT_MS` (default 600000).

## Layer 2 — refuse the wipe (`src/system/deps-guard.ts`)

`bashRun` refuses any `rm` whose operand resolves onto the deploy tree's
`node_modules` — directly, via an absolute path, via a worktree symlink, or by
removing an ancestor of it. The refusal is audited as `exec_denied` and names
the resolved directory plus the fix (`npm ci`, which does not need the directory
removed first).

Deliberately narrow — it resolves paths rather than string-matching, so:

- deleting an **agent workspace's own** `node_modules` stays allowed;
- `ls`/`grep`/`npm` commands that merely mention `node_modules` are unaffected;
- it is a complete no-op for anything outside `/home/neuroclaw-v1`.

Tests: `npx tsx --test src/system/deps-guard.test.ts`.

Note this guards the `bash_run` **agent** tool. It is not a kernel-level
protection: a human shell, or a script run outside the exec tools, can still
remove the directory — which is why Layer 1 exists.

## If the dashboard is down with 203/EXEC anyway

```bash
ls /home/neuroclaw-v1/node_modules | wc -l   # 0 confirms the wipe
npm ci              # ~2min; leaves package-lock.json untouched
systemctl reset-failed neuroclaw-dashboard.service   # required — the start limit latches
systemctl start neuroclaw-dashboard.service
```

`reset-failed` is the step people miss: once `StartLimitBurst` has tripped, a
plain `systemctl start` is refused until the failure counter is cleared.

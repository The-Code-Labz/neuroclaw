# serverclean — safe server disk-cleanup CLI

**Status:** design approved 2026-07-19
**Author:** NeuroClaw agent (branch `agent/serverclean-cli`)

## Problem

Servers accumulate regenerable junk — Docker build cache, package-manager
caches, archived systemd journals — that silently fills the root disk. Clearing
it today is a manual, remember-the-commands chore done per box. We want a single
portable tool that clears **only** the universally-safe, always-regenerable
categories, so it can be dropped onto any Linux server (or cron'd) without risk
of deleting real data.

Origin: a manual cleanup of this box on 2026-07-17 reclaimed ~65 GB, almost all
of it from Docker build cache (54 GB) and the npm cache (11 GB). This tool
codifies that safe pass. See `[[project_storage_cleanup_levers]]`.

## Goals

- One self-contained bash script that runs on any Linux server with no
  dependencies beyond coreutils.
- Clean only categories that are **always free to delete** (regenerate on next
  use, never hold data).
- Report space reclaimed (per-cleaner and total, plus `df` before/after).
- Safe to run unattended (cron): non-interactive, never aborts the whole run on
  one cleaner's failure, exit 0 on partial success.
- Trivial to extend with a new cleaner (one function + one list entry).

## Non-goals / hard exclusions (never, by design)

These are excluded permanently and documented in a comment block at the top of
the script:

- **Docker volumes** — hold real data (`docker volume prune` is never run).
- **`docker image prune -a`** — removes unused *tagged* images, not just
  dangling ones; can nuke images you still want. Only `docker image prune -f`
  (dangling only) runs. Note this `-a` ban applies to **`image prune` only** —
  it is unrelated to `builder prune -af` (see Scope, cleaner 1).
- **`/tmp` / temp-file sweeps** — can delete live inter-process state.
- **Old kernels and rotated app logs** — out of scope.
- **Arbitrary caches/data under `$HOME`** — browser profiles,
  `.cache/ms-playwright`, `.cache/puppeteer`, dotfiles, and anything that is not
  one of the exact package-manager commands listed in Scope. The tool is an
  **allowlist of specific vendor cache-clean commands, not a directory sweep**:
  it never runs `find`/`rm -rf` against a cache path. Only the exact commands in
  Scope run; nothing else under `$HOME` is touched, swept, or globbed. This is
  *why* the npm/pip/go/pnpm caches (which do live under `$HOME`) are in scope
  while `ms-playwright`/`puppeteer` (also under `$HOME`) are never at risk —
  nothing targets them.
- No prompting to delete anything data-bearing; if it isn't always-safe, it
  isn't in the tool.

## Scope — cleaner categories (approved set)

Each cleaner is guarded by `command -v <tool>` (and for docker, a daemon-reachable
check). If the tool isn't present, the cleaner is a silent no-op — the script is
safe to run identically across heterogeneous servers.

1. **Docker build cache + dangling images**
   - `docker builder prune -af` — clears **all** unused build cache. The `-a`
     here is **intentional and always safe**: build cache has no notion of
     "tagged, keep it" — every entry is regenerable. This is the exact command
     that reclaimed 54G in the origin incident; **do not weaken it to `-f`**,
     which would only drop dangling cache and gut the reclaim.
   - `docker image prune -f` — dangling images only. **Never** `-a` here (that
     would remove unused *tagged* images). **Never** `docker volume prune`.
2. **Package-manager caches** (run only the ones present):
   - npm: `npm cache clean --force`
   - pnpm: `pnpm store prune`
   - yarn: `yarn cache clean` — this is a **Yarn Classic (v1)** command; Yarn
     Berry (v2+) has a different cache model and may no-op or exit non-zero. That
     is acceptable: the `run_step` wrapper catches it and reports `warn` without
     aborting. Do not assume identical behavior across yarn versions.
   - pip: `pip cache purge`
   - go: `go clean -cache`
   - apt: `apt-get clean` (root only)
3. **Systemd journal vacuum**
   - `journalctl --vacuum-size=<SIZE>` (default `200M`, root only)

**Scope of "user" caches:** the package-manager cleaners operate on the
**invoking user's** cache only (e.g. run as root via cron → root's `~/.npm`,
not other system users'). This is fine for a single-operator box; a future
multi-user deployment must not assume system-wide coverage.

Explicitly **not** included (considered, rejected as not "always safe"):
docker stopped-containers/networks prune.

## CLI

```
serverclean [options]

  -n, --dry-run           Report what would run and current reclaimable sizes;
                          change nothing.
      --journal-size SIZE  Cap for journal vacuum (default: 200M). Passed to
                          journalctl --vacuum-size.
  -q, --quiet             Print only the final summary line (cron-friendly).
  -h, --help              Show usage.
```

Default (no flags): execute all applicable cleaners, print a per-cleaner table
and totals.

## Behavior & output

- **Execute mode (default):** for each cleaner, sample the relevant size before,
  run it, sample after, record freed bytes + status (`ok` / `skipped` /
  `warn`). Print an aligned table `CLEANER · FREED · STATUS`, then total
  reclaimed and root `df` before → after.
- **Dry-run mode:** print each cleaner, whether it would run on this host, and
  its current reclaimable size where cheaply measurable. Size primitives:
  - Docker: `docker system df --format '{{json .}}'` — machine-readable
    (`Reclaimable` field), the preferred structured source.
  - npm/pip/go/pnpm caches: `du -sh` of the cache dir (resolve via the tool,
    e.g. `npm config get cache`, not a hardcoded path).
  - Journal: `journalctl --disk-usage` output is **prose**
    (`"Archived and active journals take up 299.8M in the file system."`), not
    structured — there is no `--json` flag. Extract the size with a regex
    (`grep -oE '[0-9.]+[KMGT]'` on the line), do not reach for a structured flag.
  Never mutates.
- **Quiet mode:** suppress the table; emit one summary line
  (`serverclean: reclaimed 12.3G across 5 cleaners`).

## Safety model

- `set -euo pipefail`, but each cleaner runs inside a wrapper that catches
  failure, prints a `warn`, and continues — one broken cleaner (e.g. docker
  daemon down) never aborts the run.
- **Root handling:** cleaners needing root (apt, journal) check `EUID`. If not
  root, they are marked `skipped (needs root)` — not failed. Non-root cleaners
  still run. Overall exit code stays 0.
- **Exit codes:** `0` = ran (even with skips/warns); `2` = usage error (bad
  flag); `1` reserved for a genuine internal failure.
- Measurement is best-effort and never affects safety — a failed size probe
  reports `?` freed, not an error.

## Structure

Single file `serverclean.sh`. Layout:

- Header comment: purpose + the hard-exclusion list.
- Flag parsing → sets `DRY_RUN`, `QUIET`, `JOURNAL_SIZE`.
- Small helpers: `have <cmd>`, `is_root`, `human <bytes>`, `run_step <name> <fn>`
  (wraps measure→execute→record→report).
- One function per cleaner: `clean_docker`, `clean_npm`, `clean_pnpm`,
  `clean_yarn`, `clean_pip`, `clean_go`, `clean_apt`, `clean_journal`.
- An ordered `CLEANERS=(...)` list of `name:function` the main loop walks.
  Adding a cleaner = write the function + append one list entry.
- Main: parse flags → print header/df-before → loop `run_step` over `CLEANERS`
  → print totals/df-after.

## Placement & distribution

- Lives at `scripts/serverclean.sh` in this repo (matches existing
  `#!/usr/bin/env bash` scripts like `agent-worktree.sh`).
- **Primary distribution: copy the single file** onto the target box (`scp`,
  paste, config-management, etc.) and run it. It is dependency-free, so copy is
  all that's needed.
- **Curl-pipe is NOT a working default here:** this repo (`origin` =
  `github.com/The-Code-Labz/neuroclaw`) is **private**, so a bare
  `curl -fsSL https://raw.githubusercontent.com/.../serverclean.sh | bash`
  returns 401/404. Curl-pipe only works once the script is published to a public
  location, or with an authenticated request
  (`curl -H "Authorization: token $PAT" -fsSL .../raw/...`). Do not document the
  bare curl-pipe as the happy path.

## Testing

- **Dry-run smoke:** `serverclean --dry-run` on this box lists applicable
  cleaners and sizes, mutates nothing (verify `df` unchanged).
- **Non-root run:** confirm apt/journal report `skipped (needs root)` and the
  script still exits 0 and runs docker/npm.
- **Absent-tool no-op:** temporarily shadow `PATH` so `docker` is absent;
  confirm the docker cleaner reports `skipped (not installed)` cleanly.
- **Real execute:** run once for real; confirm the reclaimed total matches the
  `df` before→after delta within rounding, and no data path was touched.
- **Bad flag:** `serverclean --bogus` exits 2 with usage.

## Future extensions (out of scope now)

- Config file / allowlist of cleaners.
- `--json` output for monitoring.
- Optional opt-in aggressive cleaners (stopped containers) behind an explicit
  `--aggressive` flag.
- Cron/systemd-timer install helper.

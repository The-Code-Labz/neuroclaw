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
  dangling ones; can nuke images you still want. Only `-f` (dangling) runs.
- **`/tmp` / temp-file sweeps** — can delete live inter-process state.
- **Old kernels, rotated app logs, user caches under `$HOME`** — out of scope.
- No prompting to delete anything data-bearing; if it isn't always-safe, it
  isn't in the tool.

## Scope — cleaner categories (approved set)

Each cleaner is guarded by `command -v <tool>` (and for docker, a daemon-reachable
check). If the tool isn't present, the cleaner is a silent no-op — the script is
safe to run identically across heterogeneous servers.

1. **Docker build cache + dangling images**
   - `docker builder prune -af`
   - `docker image prune -f`
   - Never volumes, never `-a`.
2. **Package-manager caches** (run only the ones present):
   - npm: `npm cache clean --force`
   - pnpm: `pnpm store prune`
   - yarn: `yarn cache clean`
   - pip: `pip cache purge`
   - go: `go clean -cache`
   - apt: `apt-get clean` (root only)
3. **Systemd journal vacuum**
   - `journalctl --vacuum-size=<SIZE>` (default `200M`, root only)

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
  its current reclaimable size where cheaply measurable (e.g. `docker system df`
  build-cache reclaimable, `du -sh` of npm cache dir, `journalctl --disk-usage`).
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
- Portable by copy or `curl -fsSL <raw-url> | bash`. No install step required.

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

# serverclean CLI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `scripts/serverclean.sh` — a single, dependency-free bash tool that reclaims disk on any Linux server by clearing only always-regenerable caches (Docker build cache + dangling images, package-manager caches, systemd journal), reporting bytes freed, and never touching data.

**Architecture:** One self-contained script. Pure helpers (`human`, `to_bytes`, `parse_args`) are unit-tested. A generic `run_step` orchestrates every cleaner uniformly: guard-by-`command -v` → root-check → measure (probe) → execute (action) → measure → report. Each cleaner is a `(label|needs_root|tool|probe_fn|action_fn)` row in a `CLEANERS` registry the `main` loop walks. The script is **sourceable** (its `main` call is guarded) so the test runner can source it and exercise individual functions, including overriding `is_root`/`have` to test skip paths.

**Tech Stack:** bash 5.x, coreutils, `awk`, `du`, `df`, `sed`, `grep`. Runtime dependencies: none beyond coreutils (NO jq at runtime — Docker sizes come from `docker system df --format` Go-templates). Tests: a hand-rolled bash runner (no bats).

## Global Constraints

- Shebang `#!/usr/bin/env bash`; `set -euo pipefail` (house style — matches every script in `scripts/`).
- **Allowlist of exact vendor cache-clean commands only — NEVER a directory sweep.** No `find`, no `rm -rf` against any cache/data path anywhere in the tool.
- **Docker:** `docker builder prune -af` (the `-a` is intentional & safe — build cache is definitionally regenerable; this is the command that reclaimed 54G in the origin incident, do NOT weaken to `-f`) and `docker image prune -f` (dangling only). NEVER `docker image prune -a`. NEVER `docker volume prune`.
- **Root-only cleaners** (apt, journal) must `skip (needs root)` when `EUID != 0` — never fail. Non-root cleaners still run. Overall exit stays `0`.
- **Exit codes:** `0` = ran (even with skips/warns); `2` = usage error; `1` = genuine internal failure only.
- One broken cleaner (e.g. docker daemon down, Yarn Berry rejecting `yarn cache clean`) must `warn` and continue, never abort the run.
- Package-manager cleaners cover the **invoking user's** cache only (root under cron → root's caches).
- Journal default cap `200M`, overridable via `--journal-size`.
- Measurement is best-effort — a failed probe reports `?`/`0`, never an error.
- Runtime is dependency-free; `jq` may be used in *tests* but never in `serverclean.sh`.
- Commits stage **explicit paths only** (`git add scripts/serverclean.sh tests/...`) — never `git add -A`/`.` (shared multi-agent tree).

**Files:**
- Create: `scripts/serverclean.sh` — the tool (built up across tasks)
- Create: `tests/serverclean/run-tests.sh` — dependency-free bash test runner
- Create: `tests/serverclean/README.md` — how to run the tests

---

### Task 1: Scaffold, test harness, and `human()`

**Files:**
- Create: `scripts/serverclean.sh`
- Create: `tests/serverclean/run-tests.sh`

**Interfaces:**
- Produces: `human <bytes> -> string` (e.g. `human 1536` → `1.5K`, `human 512` → `512B`, `human 1073741824` → `1.0G`, `human 0` → `0B`). Global vars `DRY_RUN=0 QUIET=0 JOURNAL_SIZE="200M"`. A guarded `main` (empty body for now). Sourcing the script defines functions WITHOUT running `main`.
- Test harness: `assert_eq <actual> <expected> <msg>`, counters `PASS`/`FAIL`, non-zero exit if any fail.

- [ ] **Step 1: Write the failing test** — create `tests/serverclean/run-tests.sh`

```bash
#!/usr/bin/env bash
# Dependency-free test runner for serverclean.sh.
# Sources the script (main is guarded, so nothing executes) and exercises functions.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SCRIPT="$HERE/../../scripts/serverclean.sh"

# shellcheck source=/dev/null
source "$SCRIPT"
set +eu   # the sourced 'set -euo pipefail' must not govern the test runner's own flow

PASS=0; FAIL=0
assert_eq() { # <actual> <expected> <msg>
  if [[ "$1" == "$2" ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1)); echo "FAIL: $3 — got [$1] want [$2]"
  fi
}

# --- human() ---
assert_eq "$(human 0)"          "0B"    "human 0"
assert_eq "$(human 512)"        "512B"  "human 512"
assert_eq "$(human 1536)"       "1.5K"  "human 1536"
assert_eq "$(human 1073741824)" "1.0G"  "human 1GiB"

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
[[ $FAIL -eq 0 ]]
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/serverclean/run-tests.sh`
Expected: FAIL — `source: scripts/serverclean.sh: No such file or directory` (script not created yet).

- [ ] **Step 3: Write minimal implementation** — create `scripts/serverclean.sh`

```bash
#!/usr/bin/env bash
# serverclean — safe, dependency-free server disk cleanup.
#
# Clears ONLY always-regenerable caches. It NEVER touches data:
#   - no `docker volume prune`, no `docker image prune -a` (dangling `-f` only)
#   - `docker builder prune -af` IS used and IS safe (build cache is always
#     regenerable) — do not weaken it to `-f`
#   - no /tmp sweeps; no $HOME directory sweeps. This tool is an allowlist of
#     exact vendor cache-clean commands, never a find/rm directory sweep.
# Root-only cleaners (apt, journal) skip cleanly when not run as root.
set -euo pipefail

DRY_RUN=0
QUIET=0
JOURNAL_SIZE="200M"

# human <bytes> -> human-readable (e.g. 1.5K, 512B, 1.0G)
human() {
  awk -v b="${1:-0}" 'BEGIN{
    split("B K M G T P", u, " ");
    i = 1;
    while (b >= 1024 && i < 6) { b /= 1024; i++ }
    if (i == 1) printf "%d%s", b, u[i];
    else        printf "%.1f%s", b, u[i];
  }'
}

main() {
  : # filled in Task 4 / Task 8
}

# Only run main when executed, not when sourced (test seam).
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `PASS=4 FAIL=0`, exit 0.

- [ ] **Step 5: Make the script executable**

Run: `chmod +x scripts/serverclean.sh`

- [ ] **Step 6: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh
git commit -m "feat(serverclean): scaffold, test harness, human() byte formatter"
```

---

### Task 2: `to_bytes()` size parser

Parses human sizes from tool output (Docker `116.2MB`, journalctl `299.8M`, `1.5G`, `kB`) back to bytes for freed-space math.

**Files:**
- Modify: `scripts/serverclean.sh` (add `to_bytes` after `human`)
- Modify: `tests/serverclean/run-tests.sh` (add assertions)

**Interfaces:**
- Produces: `to_bytes <str> -> integer bytes`. Handles a leading decimal number + optional unit; strips a trailing `B`/`b` so both `MB` and `M` map to mega; bare number → bytes; unparseable → `0`. Units: K/M/G/T (binary 1024). `116.2MB`→121889587, `299.8M`→314366361, `1.5G`→1610612736, `512`→512, `kB`→1024, `""`→0.

- [ ] **Step 1: Write the failing test** — add to `tests/serverclean/run-tests.sh` before the `echo "----"` line

```bash
# --- to_bytes() ---
assert_eq "$(to_bytes 512)"      "512"         "to_bytes 512"
assert_eq "$(to_bytes 1.5G)"     "1610612736"  "to_bytes 1.5G"
assert_eq "$(to_bytes 299.8M)"   "314366361"   "to_bytes 299.8M (journalctl prose unit)"
assert_eq "$(to_bytes 116.2MB)"  "121889587"   "to_bytes 116.2MB (docker unit)"
assert_eq "$(to_bytes kB)"       "0"           "to_bytes no-number -> 0"
assert_eq "$(to_bytes '')"       "0"           "to_bytes empty -> 0"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/serverclean/run-tests.sh`
Expected: FAIL — `to_bytes: command not found` (several failing rows).

- [ ] **Step 3: Write minimal implementation** — add to `scripts/serverclean.sh` after `human()`

```bash
# to_bytes <str> -> integer bytes. Understands 1.5G, 116.2MB, 299.8M, 512, kB.
to_bytes() {
  awk -v s="${1:-}" 'BEGIN{
    if (!match(s, /[0-9]+(\.[0-9]+)?/)) { print 0; exit }
    num  = substr(s, RSTART, RLENGTH);
    unit = substr(s, RSTART + RLENGTH);
    gsub(/[^A-Za-z]/, "", unit);   # keep letters only
    sub(/[Bb]$/, "", unit);        # MB -> M, kB -> k, GB -> G
    unit = toupper(unit);
    m = 1;
    if      (unit == "K") m = 1024;
    else if (unit == "M") m = 1024^2;
    else if (unit == "G") m = 1024^3;
    else if (unit == "T") m = 1024^4;
    printf "%d", num * m;
  }'
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `PASS=10 FAIL=0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh
git commit -m "feat(serverclean): to_bytes size parser (docker/journalctl units)"
```

---

### Task 3: `usage()` and `parse_args()`

**Files:**
- Modify: `scripts/serverclean.sh` (add `usage`, `parse_args`)
- Modify: `tests/serverclean/run-tests.sh`

**Interfaces:**
- Produces: `usage` prints help to stdout. `parse_args "$@"` sets `DRY_RUN`, `QUIET`, `JOURNAL_SIZE`; `-h/--help` → `usage` then `exit 0`; unknown flag → stderr message + `exit 2`. Flags: `-n/--dry-run`, `-q/--quiet`, `--journal-size SIZE` (and `--journal-size=SIZE`), `-h/--help`.

- [ ] **Step 1: Write the failing test** — add to `tests/serverclean/run-tests.sh` before `echo "----"`

```bash
# --- parse_args() ---
DRY_RUN=0; QUIET=0; JOURNAL_SIZE="200M"
parse_args --dry-run
assert_eq "$DRY_RUN" "1" "parse_args --dry-run sets DRY_RUN"

DRY_RUN=0; QUIET=0; JOURNAL_SIZE="200M"
parse_args -q --journal-size 500M
assert_eq "$QUIET" "1"        "parse_args -q sets QUIET"
assert_eq "$JOURNAL_SIZE" "500M" "parse_args --journal-size SIZE"

DRY_RUN=0; QUIET=0; JOURNAL_SIZE="200M"
parse_args --journal-size=1G
assert_eq "$JOURNAL_SIZE" "1G" "parse_args --journal-size=SIZE"

( parse_args --bogus ) >/dev/null 2>&1
assert_eq "$?" "2" "parse_args unknown flag exits 2"

( parse_args --help ) >/dev/null 2>&1
assert_eq "$?" "0" "parse_args --help exits 0"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/serverclean/run-tests.sh`
Expected: FAIL — `parse_args: command not found`.

- [ ] **Step 3: Write minimal implementation** — add to `scripts/serverclean.sh` after `to_bytes()`

```bash
usage() {
  cat <<'EOF'
serverclean — reclaim disk by clearing always-regenerable caches.

Usage: serverclean [options]

  -n, --dry-run          Show what would run and current reclaimable sizes;
                         change nothing.
      --journal-size SZ  Cap for systemd journal vacuum (default: 200M).
  -q, --quiet            Print only the final summary line (cron-friendly).
  -h, --help             Show this help.

Cleans (only if present): docker build cache + dangling images, npm/pnpm/yarn/
pip/go/apt caches, systemd journal. Never touches volumes, tagged images,
/tmp, or any data.
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -n|--dry-run)       DRY_RUN=1 ;;
      -q|--quiet)         QUIET=1 ;;
      --journal-size)     shift; JOURNAL_SIZE="${1:?--journal-size needs a value}" ;;
      --journal-size=*)   JOURNAL_SIZE="${1#*=}" ;;
      -h|--help)          usage; exit 0 ;;
      *) echo "serverclean: unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
  done
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `PASS=17 FAIL=0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh
git commit -m "feat(serverclean): usage + argument parsing with exit codes"
```

---

### Task 4: Framework — `have`, `is_root`, `report`, `run_step`, and `main` loop

The heart of the tool. `run_step` handles guard/root/measure/execute/report uniformly. `main` walks an (initially empty) `CLEANERS` registry and prints the report frame. Skip-path logic is unit-tested via the sourcing seam by overriding `have`/`is_root`.

**Files:**
- Modify: `scripts/serverclean.sh`
- Modify: `tests/serverclean/run-tests.sh`

**Interfaces:**
- Produces:
  - `have <cmd>` → 0 if on PATH.
  - `is_root` → 0 if `EUID == 0`.
  - `report <label> <freed-str> <status>` → prints one aligned row unless `QUIET`.
  - `run_step <label> <needs_root:0|1> <tool> <probe_fn> <action_fn>` → orchestrates one cleaner; increments global `TOTAL_FREED` by bytes freed on a real run; returns 0 always (warns, never aborts).
  - Global `TOTAL_FREED` (integer). `CLEANERS=()` registry (rows `label|needs_root|tool|probe_fn|action_fn`), empty until later tasks.
  - `main` parses args, prints header + `df /` before, loops `run_step` over `CLEANERS`, prints total reclaimed + `df /` after; in `--quiet` prints one summary line.
- Consumes: `human` (Task 1), `parse_args` (Task 3).

- [ ] **Step 1: Write the failing test** — add to `tests/serverclean/run-tests.sh` before `echo "----"`

```bash
# --- run_step() skip paths (via source seam overrides) ---
# not installed -> skipped, TOTAL_FREED untouched
TOTAL_FREED=0; QUIET=1
run_step "ghost" 0 "definitely_missing_binary_xyz" true true
assert_eq "$TOTAL_FREED" "0" "run_step skips missing tool, no freed change"

# needs root but not root -> skipped, returns 0
is_root() { return 1; }            # override the real is_root
have()    { return 0; }            # pretend the tool exists
TOTAL_FREED=0; QUIET=1
run_step "aptish" 1 "whatever" true true
rc=$?
assert_eq "$rc" "0" "run_step needs-root non-root returns 0"
assert_eq "$TOTAL_FREED" "0" "run_step needs-root non-root frees nothing"

# real run: probe reports 3000 then 1000 -> freed 2000
is_root() { return 0; }
have()    { return 0; }
_probe_seq_state=0
fake_probe() { if [[ $_probe_seq_state -eq 0 ]]; then _probe_seq_state=1; echo 3000; else echo 1000; fi; }
noop_action() { return 0; }
TOTAL_FREED=0; QUIET=1; DRY_RUN=0
run_step "fake" 0 "whatever" fake_probe noop_action
assert_eq "$TOTAL_FREED" "2000" "run_step accumulates freed = before-after"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/serverclean/run-tests.sh`
Expected: FAIL — `run_step: command not found`.

- [ ] **Step 3: Write minimal implementation** — add to `scripts/serverclean.sh` after `parse_args()` (and BEFORE `main`)

```bash
TOTAL_FREED=0
CLEANERS=()   # rows: "label|needs_root|tool|probe_fn|action_fn" (filled by later tasks)

have()    { command -v "$1" >/dev/null 2>&1; }
is_root() { [[ ${EUID:-$(id -u)} -eq 0 ]]; }

# report <label> <freed-str> <status>
report() {
  [[ $QUIET -eq 1 ]] && return 0
  printf '  %-22s %10s  %s\n' "$1" "$2" "$3"
}

# run_step <label> <needs_root> <tool> <probe_fn> <action_fn>
run_step() {
  local label=$1 needs_root=$2 tool=$3 probe=$4 action=$5
  local before after freed status

  if ! have "$tool"; then
    report "$label" "-" "skipped (not installed)"; return 0
  fi
  if [[ $needs_root -eq 1 ]] && ! is_root; then
    report "$label" "-" "skipped (needs root)"; return 0
  fi

  before=$("$probe" 2>/dev/null || echo 0)
  [[ "$before" =~ ^[0-9]+$ ]] || before=0

  if [[ $DRY_RUN -eq 1 ]]; then
    report "$label" "$(human "$before")" "would run"; return 0
  fi

  if "$action" >/dev/null 2>&1; then status="ok"; else status="warn"; fi
  after=$("$probe" 2>/dev/null || echo "$before")
  [[ "$after" =~ ^[0-9]+$ ]] || after=$before
  if (( before > after )); then freed=$(( before - after )); else freed=0; fi
  TOTAL_FREED=$(( TOTAL_FREED + freed ))
  report "$label" "$(human "$freed")" "$status"
}
```

Then replace the placeholder `main` body:

```bash
main() {
  parse_args "$@"
  TOTAL_FREED=0
  local mode; if [[ $DRY_RUN -eq 1 ]]; then mode="DRY RUN (nothing will change)"; else mode="cleaning"; fi

  if [[ $QUIET -eq 0 ]]; then
    echo "serverclean — $mode"
    df -h / | sed 's/^/  /'
    echo "  ----"
    printf '  %-22s %10s  %s\n' "CLEANER" "FREED" "STATUS"
  fi

  local row label needs_root tool probe action
  for row in "${CLEANERS[@]:-}"; do
    [[ -z "$row" ]] && continue
    IFS='|' read -r label needs_root tool probe action <<<"$row"
    run_step "$label" "$needs_root" "$tool" "$probe" "$action"
  done

  if [[ $QUIET -eq 1 ]]; then
    if [[ $DRY_RUN -eq 1 ]]; then
      echo "serverclean: dry run (${#CLEANERS[@]} cleaners)"
    else
      echo "serverclean: reclaimed $(human "$TOTAL_FREED") across ${#CLEANERS[@]} cleaners"
    fi
  else
    echo "  ----"
    if [[ $DRY_RUN -eq 0 ]]; then
      echo "  total reclaimed: $(human "$TOTAL_FREED")"
      df -h / | sed 's/^/  /'
    fi
  fi
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `PASS=22 FAIL=0`.

- [ ] **Step 5: Integration check — empty registry still runs cleanly**

Run: `bash scripts/serverclean.sh --dry-run`
Expected: prints `serverclean — DRY RUN...`, a `df` block, the `CLEANER/FREED/STATUS` header, no cleaner rows (registry empty), exit 0.

- [ ] **Step 6: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh
git commit -m "feat(serverclean): run_step framework + main report loop"
```

---

### Task 5: Docker cleaner

**Files:**
- Modify: `scripts/serverclean.sh` (add `docker_reclaimable_bytes`, `probe_docker`, `clean_docker_action`, registry row)
- Modify: `tests/serverclean/run-tests.sh`

**Interfaces:**
- Produces:
  - `docker_reclaimable_bytes` → sum of reclaimable bytes for `Images` + `Build Cache` via `docker system df --format '{{.Type}}\t{{.Reclaimable}}'` (NO jq). Uses `to_bytes`.
  - `probe_docker` → alias calling `docker_reclaimable_bytes`.
  - `clean_docker_action` → `docker builder prune -af && docker image prune -f`.
  - Registry row `"docker build+image|0|docker|probe_docker|clean_docker_action"`.
- Consumes: `to_bytes` (Task 2), `run_step`/`CLEANERS` (Task 4).

- [ ] **Step 1: Write the failing test** — add to `tests/serverclean/run-tests.sh` before `echo "----"`

```bash
# --- docker reclaimable parsing (no jq; docker itself is stubbed) ---
docker() {                          # stub `docker system df --format ...`
  printf 'Images\t2.9GB (9%%)\nContainers\t25MB (1%%)\nLocal Volumes\t81MB (9%%)\nBuild Cache\t51GB (95%%)\n'
}
# expected = to_bytes(2.9GB) + to_bytes(51GB)
_want=$(( $(to_bytes 2.9GB) + $(to_bytes 51GB) ))
assert_eq "$(docker_reclaimable_bytes)" "$_want" "docker_reclaimable = Images + Build Cache only"
unset -f docker

# registry contains the docker row
_has_docker=0; for r in "${CLEANERS[@]}"; do [[ "$r" == docker* ]] && _has_docker=1; done
assert_eq "$_has_docker" "1" "CLEANERS registry has docker row"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/serverclean/run-tests.sh`
Expected: FAIL — `docker_reclaimable_bytes: command not found`.

- [ ] **Step 3: Write minimal implementation** — add to `scripts/serverclean.sh` after `run_step()`

```bash
# Sum reclaimable bytes for Images + Build Cache (the two we prune). No jq.
docker_reclaimable_bytes() {
  docker system df --format '{{.Type}}	{{.Reclaimable}}' 2>/dev/null \
    | awk -F'\t' '$1=="Images" || $1=="Build Cache" { n=$2; sub(/ .*/,"",n); print n }' \
    | while IFS= read -r sz; do to_bytes "$sz"; done \
    | awk '{ s += $1 } END { print s + 0 }'
}
probe_docker() { docker_reclaimable_bytes; }
clean_docker_action() { docker builder prune -af && docker image prune -f; }
```

Then append the registry row (place this line right after `CLEANERS=()` is declared — change the declaration to build up, so add below the framework section):

```bash
CLEANERS+=("docker build+image|0|docker|probe_docker|clean_docker_action")
```

> Note: the literal tab in the `--format '{{.Type}}<TAB>{{.Reclaimable}}'` string must be a real tab character; the `awk -F'\t'` splits on it.

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `PASS=24 FAIL=0`.

- [ ] **Step 5: Integration — dry-run shows docker row**

Run: `bash scripts/serverclean.sh --dry-run`
Expected: a `docker build+image` row with `would run` status and a size (or `0B`); `df /` identical before/after; exit 0. If Docker is not installed on the box, the row reads `skipped (not installed)` — also acceptable.

- [ ] **Step 6: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh
git commit -m "feat(serverclean): docker build cache + dangling image cleaner"
```

---

### Task 6: Package-manager cleaners (npm, pnpm, yarn, pip, go, apt)

**Files:**
- Modify: `scripts/serverclean.sh` (probes + actions + registry rows)
- Modify: `tests/serverclean/run-tests.sh`

**Interfaces:**
- Produces `probe_*`/`clean_*_action` pairs and registry rows:
  - `probe_npm` (`du -sb "$(npm config get cache)"`), `clean_npm_action` (`npm cache clean --force`)
  - `probe_pnpm` (`du -sb "$(pnpm store path)"`), `clean_pnpm_action` (`pnpm store prune`)
  - `probe_yarn` (`du -sb "$(yarn cache dir)"`), `clean_yarn_action` (`yarn cache clean`)
  - `probe_pip` (`du -sb "$(pip cache dir)"`), `clean_pip_action` (`pip cache purge`)
  - `probe_go` (`du -sb "$(go env GOCACHE)"`), `clean_go_action` (`go clean -cache`)
  - `probe_apt` (`du -sb /var/cache/apt/archives`), `clean_apt_action` (`apt-get clean`) — root-only row
  - Shared helper `dir_bytes <path>` → `du -sb` bytes or `0`.
- Consumes: `run_step`/`CLEANERS` (Task 4).

- [ ] **Step 1: Write the failing test** — add to `tests/serverclean/run-tests.sh` before `echo "----"`

```bash
# --- dir_bytes() ---
_tmp=$(mktemp -d); head -c 4096 /dev/zero > "$_tmp/f"
_db=$(dir_bytes "$_tmp"); [[ "$_db" -ge 4096 ]] && _dbok=1 || _dbok=0
assert_eq "$_dbok" "1" "dir_bytes returns >= file size"
assert_eq "$(dir_bytes /nonexistent/path/xyz)" "0" "dir_bytes missing path -> 0"
rm -rf "$_tmp"

# --- registry has all package rows, apt is root-gated ---
for want in npm pnpm yarn pip go apt; do
  _hit=0; for r in "${CLEANERS[@]}"; do IFS='|' read -r l nr t p a <<<"$r"; [[ "$t" == "$want" || "$t" == "apt-get" && "$want" == apt ]] && _hit=1; done
  assert_eq "$_hit" "1" "CLEANERS has $want row"
done
# apt row must be needs_root=1
for r in "${CLEANERS[@]}"; do IFS='|' read -r l nr t p a <<<"$r"; [[ "$t" == "apt-get" ]] && assert_eq "$nr" "1" "apt row is root-only"; done
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/serverclean/run-tests.sh`
Expected: FAIL — `dir_bytes: command not found`.

- [ ] **Step 3: Write minimal implementation** — add to `scripts/serverclean.sh` after the docker functions

```bash
# dir_bytes <path> -> apparent size in bytes, or 0 if absent/unreadable.
dir_bytes() {
  local p=${1:-}
  [[ -n "$p" && -e "$p" ]] || { echo 0; return 0; }
  du -sb "$p" 2>/dev/null | awk '{ print $1 + 0 }'
}

probe_npm()  { dir_bytes "$(npm config get cache 2>/dev/null)"; }
probe_pnpm() { dir_bytes "$(pnpm store path 2>/dev/null)"; }
probe_yarn() { dir_bytes "$(yarn cache dir 2>/dev/null)"; }
probe_pip()  { dir_bytes "$(pip cache dir 2>/dev/null)"; }
probe_go()   { dir_bytes "$(go env GOCACHE 2>/dev/null)"; }
probe_apt()  { dir_bytes /var/cache/apt/archives; }

clean_npm_action()  { npm cache clean --force; }
clean_pnpm_action() { pnpm store prune; }
clean_yarn_action() { yarn cache clean; }   # Yarn Classic (v1); Berry may warn — run_step catches it
clean_pip_action()  { pip cache purge; }
clean_go_action()   { go clean -cache; }
clean_apt_action()  { apt-get clean; }
```

Then append the registry rows (after the docker `CLEANERS+=` line):

```bash
CLEANERS+=("npm cache|0|npm|probe_npm|clean_npm_action")
CLEANERS+=("pnpm store|0|pnpm|probe_pnpm|clean_pnpm_action")
CLEANERS+=("yarn cache|0|yarn|probe_yarn|clean_yarn_action")
CLEANERS+=("pip cache|0|pip|probe_pip|clean_pip_action")
CLEANERS+=("go build cache|0|go|probe_go|clean_go_action")
CLEANERS+=("apt cache|1|apt-get|probe_apt|clean_apt_action")
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `PASS` increased by 9, `FAIL=0`.

- [ ] **Step 5: Integration — dry-run lists package cleaners**

Run: `bash scripts/serverclean.sh --dry-run`
Expected: rows for each of npm/pnpm/yarn/pip/go/apt — each either `would run` (present) or `skipped (not installed)`; `apt cache` shows `skipped (needs root)` if not root. `df /` unchanged; exit 0.

- [ ] **Step 6: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh
git commit -m "feat(serverclean): npm/pnpm/yarn/pip/go/apt cache cleaners"
```

---

### Task 7: Journal cleaner (prose-size parsing)

**Files:**
- Modify: `scripts/serverclean.sh` (`journal_bytes`, `probe_journal`, `clean_journal_action`, registry row)
- Modify: `tests/serverclean/run-tests.sh`

**Interfaces:**
- Produces:
  - `journal_size_str <line>` → extracts the size token (e.g. `299.8M`) from `journalctl --disk-usage` prose via `sed`/`grep` (NO `--json`; that flag does not exist on `--disk-usage`).
  - `journal_bytes` → `to_bytes` of the extracted token from live `journalctl --disk-usage`.
  - `probe_journal` → `journal_bytes`.
  - `clean_journal_action` → `journalctl --vacuum-size="$JOURNAL_SIZE"`.
  - Registry row `"journal|1|journalctl|probe_journal|clean_journal_action"` (root-only).
- Consumes: `to_bytes` (Task 2).

- [ ] **Step 1: Write the failing test** — add to `tests/serverclean/run-tests.sh` before `echo "----"`

```bash
# --- journal prose size extraction ---
_line="Archived and active journals take up 299.8M in the file system."
assert_eq "$(journal_size_str "$_line")" "299.8M" "journal_size_str extracts token"
assert_eq "$(to_bytes "$(journal_size_str "$_line")")" "314366361" "journal size -> bytes"

# registry has root-only journal row using journalctl
for r in "${CLEANERS[@]}"; do IFS='|' read -r l nr t p a <<<"$r"; [[ "$t" == "journalctl" ]] && { assert_eq "$nr" "1" "journal row root-only"; assert_eq "$a" "clean_journal_action" "journal action wired"; }; done
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bash tests/serverclean/run-tests.sh`
Expected: FAIL — `journal_size_str: command not found`.

- [ ] **Step 3: Write minimal implementation** — add to `scripts/serverclean.sh` after the package-manager functions

```bash
# journalctl --disk-usage prints prose, not JSON. Extract the size token.
journal_size_str() {
  printf '%s\n' "${1:-}" | grep -oE '[0-9]+(\.[0-9]+)?[KMGTP]?B?' | tail -1
}
journal_bytes() {
  to_bytes "$(journal_size_str "$(journalctl --disk-usage 2>/dev/null)")"
}
probe_journal() { journal_bytes; }
clean_journal_action() { journalctl --vacuum-size="$JOURNAL_SIZE"; }
```

Then append the registry row:

```bash
CLEANERS+=("journal|1|journalctl|probe_journal|clean_journal_action")
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `FAIL=0` (PASS up by 4).

- [ ] **Step 5: Integration — journal row present**

Run: `bash scripts/serverclean.sh --dry-run`
Expected: a `journal` row — `would run` with a size if root + journalctl present, else `skipped (needs root)` / `skipped (not installed)`. `df /` unchanged; exit 0.

- [ ] **Step 6: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh
git commit -m "feat(serverclean): systemd journal vacuum cleaner (prose-size parse)"
```

---

### Task 8: Final integration, smoke matrix, and test docs

**Files:**
- Create: `tests/serverclean/README.md`
- Modify: `tests/serverclean/run-tests.sh` (add end-to-end smoke assertions)

**Interfaces:**
- Consumes: entire script.

- [ ] **Step 1: Write the failing test** — add to `tests/serverclean/run-tests.sh` before `echo "----"`

```bash
# --- end-to-end smoke (invoke the script as a subprocess) ---
SC="$HERE/../../scripts/serverclean.sh"

# --help exits 0 and mentions usage
"$SC" --help >/tmp/sc_help.txt 2>&1; assert_eq "$?" "0" "e2e --help exit 0"
grep -q "Usage: serverclean" /tmp/sc_help.txt && _u=1 || _u=0
assert_eq "$_u" "1" "e2e --help prints usage"

# unknown flag exits 2
"$SC" --nope >/dev/null 2>&1; assert_eq "$?" "2" "e2e bad flag exit 2"

# dry-run changes nothing on disk: df used-blocks equal before/after
_before=$(df --output=used / | tail -1 | tr -d ' ')
"$SC" --dry-run >/dev/null 2>&1; assert_eq "$?" "0" "e2e --dry-run exit 0"
_after=$(df --output=used / | tail -1 | tr -d ' ')
assert_eq "$_before" "$_after" "e2e --dry-run mutates nothing"

# quiet dry-run emits exactly one summary line
_lines=$("$SC" --dry-run --quiet 2>/dev/null | wc -l | tr -d ' ')
assert_eq "$_lines" "1" "e2e --dry-run --quiet is one line"
```

- [ ] **Step 2: Run test to verify it fails (or passes if wiring is already correct)**

Run: `bash tests/serverclean/run-tests.sh`
Expected: the new e2e rows run. If any fail, fix the corresponding path in `scripts/serverclean.sh` before proceeding. Expected once correct: `FAIL=0`.

- [ ] **Step 3: Write the test docs** — create `tests/serverclean/README.md`

```markdown
# serverclean tests

Dependency-free bash tests for `scripts/serverclean.sh`. No bats required.

## Run

```bash
bash tests/serverclean/run-tests.sh
```

Exit 0 and `FAIL=0` means green.

## What's covered

- `human` / `to_bytes` unit conversions (incl. docker `MB` and journalctl `M` units)
- `parse_args` flag handling and exit codes (`0` ok, `2` usage error)
- `run_step` skip paths — not-installed, needs-root — via the source seam
  (the script guards its `main` call, so tests `source` it and override
  `have`/`is_root`)
- `docker_reclaimable_bytes` parsing with `docker` stubbed (no daemon, no jq)
- registry wiring for every cleaner; apt/journal are root-gated
- end-to-end smoke: `--help` (0), bad flag (2), `--dry-run` mutates nothing,
  `--dry-run --quiet` is one line

## Manual acceptance (real execution)

`--dry-run` is always safe. A real run reclaims cache:

```bash
bash scripts/serverclean.sh            # execute
bash scripts/serverclean.sh -q         # cron-style one-line summary
```

Root is required for the apt + journal cleaners; without it they report
`skipped (needs root)` and the rest still run (exit 0).
```

- [ ] **Step 4: Run the full suite**

Run: `bash tests/serverclean/run-tests.sh`
Expected: `FAIL=0`, exit 0.

- [ ] **Step 5: Real-execution acceptance (this box, gated)**

Run: `bash scripts/serverclean.sh` then re-run `bash scripts/serverclean.sh --dry-run`.
Expected: first run prints a `total reclaimed` line and `df` before→after; the immediate dry-run afterward shows near-zero reclaimable (caches already cleared). Confirms freed-accounting matches reality and no data path was touched.

- [ ] **Step 6: Commit**

```bash
git add scripts/serverclean.sh tests/serverclean/run-tests.sh tests/serverclean/README.md
git commit -m "test(serverclean): end-to-end smoke matrix + test docs"
```

---

## Self-Review

**Spec coverage:**
- Single self-contained bash script, no runtime deps → Task 1 (scaffold), enforced by NO-jq-at-runtime constraint (docker via `--format` in Task 5). ✓
- Docker build cache `-af` + dangling `image prune -f`, never `-a`/volumes → Task 5 + Global Constraints. ✓
- Package caches npm/pnpm/yarn/pip/go/apt, each `command -v`-guarded → Task 6. ✓
- Journal vacuum 200M default, `--journal-size` override, prose-size parse → Task 3 (flag) + Task 7 (parse). ✓
- Execute-by-default with `--dry-run`, `--quiet`, `--help` → Task 3 + Task 4 (main). ✓
- Non-root safe (root-only cleaners skip, exit 0), one-failure-doesn't-abort → Task 4 (`run_step`). ✓
- Per-cleaner + total reclaimed + df before/after → Task 4 (`report`/`main`). ✓
- Allowlist-not-sweep (no find/rm) → Global Constraints + only vendor cache-clean commands used (Tasks 5-7). ✓
- Extensible via one function + one registry row → Task 4 (`CLEANERS`), demonstrated Tasks 5-7. ✓
- Invoking-user cache scope, Yarn Classic caveat, private-repo distribution → documented in spec; code-relevant caveats noted inline (Task 6 yarn comment). ✓
- Placement at `scripts/serverclean.sh`, executable → Task 1 (chmod). ✓

**Placeholder scan:** No TBD/TODO; every code step shows complete code; every test step shows real assertions. ✓

**Type/name consistency:** `human`, `to_bytes`, `have`, `is_root`, `report`, `run_step`, `docker_reclaimable_bytes`, `probe_*`, `clean_*_action`, `dir_bytes`, `journal_size_str`, `journal_bytes`, `CLEANERS`, `TOTAL_FREED`, `DRY_RUN`, `QUIET`, `JOURNAL_SIZE` — names used identically in the tasks that define and consume them. Registry row format `label|needs_root|tool|probe_fn|action_fn` consistent across Tasks 4-7 and the `main` reader. ✓

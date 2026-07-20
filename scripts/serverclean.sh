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
      --journal-size)     shift; [[ $# -gt 0 ]] || { echo "serverclean: --journal-size needs a value" >&2; exit 2; }; JOURNAL_SIZE="$1" ;;
      --journal-size=*)   JOURNAL_SIZE="${1#*=}" ;;
      -h|--help)          usage; exit 0 ;;
      *) echo "serverclean: unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
  done
}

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

# Sum reclaimable bytes for Images + Build Cache (the two we prune). No jq.
docker_reclaimable_bytes() {
  docker system df --format '{{.Type}}	{{.Reclaimable}}' 2>/dev/null \
    | awk -F'\t' '$1=="Images" || $1=="Build Cache" { n=$2; sub(/ .*/,"",n); print n }' \
    | while IFS= read -r sz; do to_bytes "$sz"; echo; done \
    | awk '{ s += $1 } END { print s + 0 }'
}
probe_docker() { docker_reclaimable_bytes; }
clean_docker_action() { docker builder prune -af && docker image prune -f; }

CLEANERS+=("docker build+image|0|docker|probe_docker|clean_docker_action")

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

CLEANERS+=("npm cache|0|npm|probe_npm|clean_npm_action")
CLEANERS+=("pnpm store|0|pnpm|probe_pnpm|clean_pnpm_action")
CLEANERS+=("yarn cache|0|yarn|probe_yarn|clean_yarn_action")
CLEANERS+=("pip cache|0|pip|probe_pip|clean_pip_action")
CLEANERS+=("go build cache|0|go|probe_go|clean_go_action")
CLEANERS+=("apt cache|1|apt-get|probe_apt|clean_apt_action")

# journalctl --disk-usage prints prose, not JSON. Extract the size token.
journal_size_str() {
  printf '%s\n' "${1:-}" | grep -oE '[0-9]+(\.[0-9]+)?[KMGTP]?B?' | tail -1
}
journal_bytes() {
  to_bytes "$(journal_size_str "$(journalctl --disk-usage 2>/dev/null)")"
}
probe_journal() { journal_bytes; }
clean_journal_action() { journalctl --vacuum-size="$JOURNAL_SIZE"; }

CLEANERS+=("journal|1|journalctl|probe_journal|clean_journal_action")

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

# Only run main when executed, not when sourced (test seam).
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi

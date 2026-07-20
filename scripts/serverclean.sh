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
      --journal-size)     shift; JOURNAL_SIZE="${1:?--journal-size needs a value}" ;;
      --journal-size=*)   JOURNAL_SIZE="${1#*=}" ;;
      -h|--help)          usage; exit 0 ;;
      *) echo "serverclean: unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
  done
}

main() {
  : # filled in Task 4 / Task 8
}

# Only run main when executed, not when sourced (test seam).
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi

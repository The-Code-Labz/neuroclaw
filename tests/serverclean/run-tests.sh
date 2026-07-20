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

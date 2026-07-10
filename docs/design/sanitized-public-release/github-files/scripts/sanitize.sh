#!/usr/bin/env bash
# sanitize.sh — Produce a sanitized WORKING-TREE-ONLY snapshot from the private repo.
# Never touches .git history. Operates on a checked-out worktree, outputs a clean
# directory with no VCS metadata, ready to be gate-scanned and re-committed fresh.
#
# Usage: sanitize.sh <private_checkout_dir> <output_dir>
#
# Config files (same directory as this script):
#   denylist.txt          — paths/globs that must never reach the public tree
#   reconcile-markers.txt — public security fixes that must never be regressed
#
# Env:
#   PUBLIC_REF_DIR — optional path to a checkout of the public repo's current
#                    main, used for the reconciliation guard. If unset, the
#                    reconciliation check is skipped (with a warning) — CI
#                    should always set this.
set -euo pipefail

SRC="${1:?private checkout dir required}"
OUT="${2:?output dir required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DENYLIST_FILE="${SCRIPT_DIR}/denylist.txt"
MARKERS_FILE="${SCRIPT_DIR}/reconcile-markers.txt"

echo "== sanitize.sh: ${SRC} -> ${OUT} =="

rm -rf "${OUT}"
mkdir -p "${OUT}"

# 1. Copy tracked files only (never .git, never untracked cruft, never gitignored
#    files — this alone drops most accidental local .env/secret files).
( cd "${SRC}" && git ls-files -z ) | rsync -a0 --files-from=- "${SRC}/" "${OUT}/"

# 2. Strip denylisted paths, read from external config (see denylist.txt).
if [[ ! -f "${DENYLIST_FILE}" ]]; then
  echo "!! ERROR: denylist file not found at ${DENYLIST_FILE}. Refusing to publish" \
       "without an explicit denylist — this is not something to default silently." >&2
  exit 2
fi

while IFS= read -r pattern; do
  [[ -z "${pattern}" || "${pattern}" == \#* ]] && continue
  target="${OUT}/${pattern}"
  find "${OUT}" -path "${target}" -prune -exec rm -rf {} + 2>/dev/null || true
  rm -rf "${target%/}" 2>/dev/null || true
done < "${DENYLIST_FILE}"

echo "-- denylist applied. Remaining tree: --"
find "${OUT}" -type f | sort

# 3. Reconciliation guard: never regress a public-only security fix, read from
#    external config (see reconcile-markers.txt).
RECONCILE_FAILED=0
if [[ -n "${PUBLIC_REF_DIR:-}" && -d "${PUBLIC_REF_DIR}" ]]; then
  echo "-- reconciliation check against public baseline: ${PUBLIC_REF_DIR} --"
  if [[ -f "${MARKERS_FILE}" ]]; then
    while IFS='|' read -r file marker; do
      [[ -z "${file}" || "${file}" == \#* ]] && continue
      out_file="${OUT}/${file}"
      if [[ -f "${out_file}" ]]; then
        if ! grep -q -F "${marker}" "${out_file}"; then
          echo "!! RECONCILE FAIL: ${file} exists in sanitized output but is missing" \
               "required security marker: '${marker}'. Public fix would be regressed."
          RECONCILE_FAILED=1
        else
          echo "   ok: ${file} carries required marker"
        fi
      fi
    done < "${MARKERS_FILE}"
  fi
else
  echo "!! WARNING: PUBLIC_REF_DIR not set/found — reconciliation check SKIPPED." \
       "CI should always provide this; treat a skipped check as a review flag." >&2
fi

if [[ "${RECONCILE_FAILED}" -eq 1 ]]; then
  echo "== ABORT: reconciliation check failed. Publish would regress public security fixes. =="
  exit 3
fi

echo "== sanitize.sh: complete. Output ready for secret-scan gate. =="

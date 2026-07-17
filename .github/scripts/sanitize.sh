#!/usr/bin/env bash
# sanitize.sh — Produce a sanitized WORKING-TREE-ONLY snapshot from the private repo.
# Never touches .git history. Operates on a checked-out worktree, outputs a clean
# directory with no VCS metadata, ready to be gate-scanned and re-committed fresh.
#
# Usage: sanitize.sh <private_checkout_dir> <output_dir>
#
# DEFENSE MODEL (revised after the 2026-07-15 real-tree audit; NEVER-ALLOW gate
# added 2026-07-16 as a hardening follow-up — see never-allow.txt header):
#   1. PRIMARY   = ALLOWLIST gate (fail-closed): only explicitly-reviewed top-level
#                  entries survive. Anything else is stripped (default) or hard-fails
#                  the run (STRICT_ALLOWLIST=1). This is what stops the class of bug
#                  the real-tree dry-run caught 4x: a new/unknown private dir
#                  (pydantic-agents/, packages/pi-pack/, .gemini/) leaking because a
#                  denylist never anticipated it.
#   1b. NEVER-ALLOW = unconditional, always-on hard-fail (exit 5) if any of a small,
#                  independently-maintained set of known-sensitive top-level names
#                  (never-allow.txt) survives the allowlist gate. Runs regardless of
#                  STRICT_ALLOWLIST. This is NOT configurable per-run — it exists so
#                  a single bad edit to allowlist.txt (fat-finger, bad merge) can
#                  never alone leak one of these paths; a human would have to edit
#                  BOTH files.
#   2. SECONDARY = denylist.txt strip INSIDE allowlisted dirs (stray .pem in src/, etc.)
#   3. RECONCILE = never regress a public-only security fix (reconcile-markers.txt)
#
# Config files (in the PARENT dir of this script, i.e. .github/ — sits beside
# gitleaks.toml, one level up from .github/scripts/):
#   allowlist.txt         — top-level paths permitted into public (one per line)
#   never-allow.txt       — top-level names that must NEVER survive, no matter what
#                            allowlist.txt says (one per line)
#   denylist.txt          — secondary strip patterns, applied inside allowlisted dirs
#   reconcile-markers.txt — public security fixes that must never be regressed
#
# Env:
#   STRICT_ALLOWLIST — if "1", hard-fail (exit 4) on any non-allowlisted top-level
#                      entry instead of silently stripping it. Recommended for CI.
#   PUBLIC_REF_DIR   — checkout of public main for the reconciliation guard.
set -euo pipefail

SRC="${1:?private checkout dir required}"
OUT="${2:?output dir required}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALLOWLIST_FILE="$(dirname "${SCRIPT_DIR}")/allowlist.txt"
NEVER_ALLOW_FILE="$(dirname "${SCRIPT_DIR}")/never-allow.txt"
DENYLIST_FILE="$(dirname "${SCRIPT_DIR}")/denylist.txt"
MARKERS_FILE="$(dirname "${SCRIPT_DIR}")/reconcile-markers.txt"

echo "== sanitize.sh: ${SRC} -> ${OUT} =="

rm -rf "${OUT}"
mkdir -p "${OUT}"

# 1. Copy tracked files only (never .git, never untracked cruft, never gitignored
#    files — this alone drops most accidental local .env/secret files).
( cd "${SRC}" && git ls-files -z ) | rsync -a0 --files-from=- "${SRC}/" "${OUT}/"

# 2. PRIMARY DEFENSE — allowlist gate (fail-closed on unreviewed top-level paths).
if [[ ! -f "${ALLOWLIST_FILE}" ]]; then
  echo "!! ERROR: allowlist file not found at ${ALLOWLIST_FILE}. Refusing to publish" \
       "without an explicit allowlist — fail closed." >&2
  exit 2
fi

# Load allowlist into an associative set (skip comments/blanks).
declare -A ALLOWED=()
while IFS= read -r entry; do
  [[ -z "${entry}" || "${entry}" == \#* ]] && continue
  ALLOWED["${entry}"]=1
done < "${ALLOWLIST_FILE}"

STRIPPED=()
# Iterate top-level entries (including dotfiles), strip anything not allowlisted.
shopt -s dotglob nullglob
for path in "${OUT}"/*; do
  name="$(basename "${path}")"
  [[ "${name}" == ".git" ]] && continue
  if [[ -z "${ALLOWED[${name}]:-}" ]]; then
    STRIPPED+=("${name}")
    if [[ "${STRICT_ALLOWLIST:-0}" == "1" ]]; then
      echo "!! STRICT ALLOWLIST FAIL: top-level '${name}' is not reviewed/allowlisted." \
           "Refusing to publish. Add it to allowlist.txt (public) or leave it stripped." >&2
      exit 4
    fi
    rm -rf "${path}"
  fi
done
shopt -u dotglob nullglob

if [[ "${#STRIPPED[@]}" -gt 0 ]]; then
  echo "-- ALLOWLIST: stripped ${#STRIPPED[@]} non-allowlisted top-level entries (review these):"
  printf '     - %s\n' "${STRIPPED[@]}"
fi

# 1b. NEVER-ALLOW gate — unconditional, independent of allowlist.txt/STRICT_ALLOWLIST.
if [[ ! -f "${NEVER_ALLOW_FILE}" ]]; then
  echo "!! ERROR: never-allow file not found at ${NEVER_ALLOW_FILE}. Refusing to publish" \
       "without it — fail closed." >&2
  exit 2
fi

NEVER_ALLOW_HITS=()
while IFS= read -r entry; do
  [[ -z "${entry}" || "${entry}" == \#* ]] && continue
  if [[ -e "${OUT}/${entry}" ]]; then
    NEVER_ALLOW_HITS+=("${entry}")
  fi
done < "${NEVER_ALLOW_FILE}"

if [[ "${#NEVER_ALLOW_HITS[@]}" -gt 0 ]]; then
  echo "!! NEVER-ALLOW FAIL: the following top-level entries survived the allowlist gate" \
       "but are on the unconditional never-allow list — this should be impossible unless" \
       "allowlist.txt was edited to include one of them. Refusing to publish:" >&2
  printf '     - %s\n' "${NEVER_ALLOW_HITS[@]}" >&2
  exit 5
fi
echo "-- NEVER-ALLOW: confirmed none of the $(grep -vcE '^(#|$)' "${NEVER_ALLOW_FILE}") never-allow entries survived."

# 3. SECONDARY — denylist strip INSIDE the surviving allowlisted tree.
if [[ ! -f "${DENYLIST_FILE}" ]]; then
  echo "!! ERROR: denylist file not found at ${DENYLIST_FILE}." >&2
  exit 2
fi

while IFS= read -r pattern; do
  [[ -z "${pattern}" || "${pattern}" == \#* || "${pattern}" == \!* ]] && continue
  case "${pattern}" in
    # bare filename/glob (no slash) -> recursive -name match (fixes the ** bug:
    # find -path never matched **, so key/cert rules were dead)
    */) # explicit dir path
        rm -rf "${OUT}/${pattern%/}" 2>/dev/null || true ;;
    */*) # nested path
        rm -rf "${OUT}/${pattern}" 2>/dev/null || true ;;
    .env|.env.*|.env)
        # env files, but PRESERVE the .example/.sample templates public needs
        find "${OUT}" -type f \( -name '.env' -o -name '.env.*' \) \
          ! -name '.env.example' ! -name '.env.sample' -print -delete 2>/dev/null || true ;;
    *) # bare glob like *.pem, *.key, *_ed25519 -> recursive by NAME
        find "${OUT}" -type f -name "${pattern}" -print -delete 2>/dev/null || true ;;
  esac
done < "${DENYLIST_FILE}"

echo "-- allowlist + denylist applied. Surviving tree: --"
find "${OUT}" -type f | sort

# 4. Reconciliation guard: never regress a public-only security fix.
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

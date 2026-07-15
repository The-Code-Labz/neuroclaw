#!/usr/bin/env bash
# env-diff.sh — report .env keys that are present in .env.example but missing
# from the consumer's .env. Read-only: this NEVER writes or modifies .env.
#
# Usage:  ./scripts/env-diff.sh [path-to-.env] [path-to-.env.example]
# Exit:   0 = no missing keys, 1 = one or more required keys are missing,
#         2 = a file was not found.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${1:-$ROOT/.env}"
EXAMPLE_FILE="${2:-$ROOT/.env.example}"

if [ ! -f "$EXAMPLE_FILE" ]; then
  echo "env-diff: no .env.example found at $EXAMPLE_FILE — skipping." >&2
  exit 2
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "env-diff: no .env found at $ENV_FILE (first run?)." >&2
  echo "  → copy .env.example to .env and fill in your values before starting." >&2
  exit 2
fi

# Extract KEY names (left of first '='), ignoring comments and blank lines.
extract_keys() {
  grep -E '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=' "$1" \
    | sed -E 's/^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=.*/\1/' \
    | sort -u
}

EXAMPLE_KEYS="$(extract_keys "$EXAMPLE_FILE")"
ENV_KEYS="$(extract_keys "$ENV_FILE")"

# Keys in example but not in the consumer's .env.
MISSING="$(comm -23 <(printf '%s\n' "$EXAMPLE_KEYS") <(printf '%s\n' "$ENV_KEYS") || true)"

if [ -z "$MISSING" ]; then
  echo "env-diff: ✓ .env has every key present in .env.example."
  exit 0
fi

echo ""
echo "⚠️  New configuration keys were added in this release."
echo "    The following variables exist in .env.example but are missing from your .env:"
echo ""
while IFS= read -r key; do
  [ -z "$key" ] && continue
  # Show the example line (with its default/placeholder) as guidance.
  sample="$(grep -E "^[[:space:]]*${key}=" "$EXAMPLE_FILE" | head -1)"
  echo "    • ${sample}"
done <<< "$MISSING"
echo ""
echo "    Add the ones your deployment needs to $ENV_FILE, then restart."
echo "    (Not all keys are required — optional integrations can be left unset.)"
echo ""
exit 1

#!/usr/bin/env bash
# nc-git.sh — serialized, audited git wrapper for the shared main checkout.
#
# WHY: /home/neuroclaw-v1 is the stable deploy tree. Direct `git merge`/`checkout`
# from any session races and has caused concurrent/wrong-state merges and branch
# drift. This wrapper serializes writers, carries a lock token, and writes a
# forensic audit log. Worktrees are NOT affected — this only governs the main
# checkout.
#
# USAGE:
#   scripts/nc-git.sh <git-args...>
#   NC_GIT_SELF_UPDATE=1 scripts/nc-git.sh fetch origin main
#   NC_GIT_UNSAFE=1 scripts/nc-git.sh merge --ff-only some-branch
#
# ENV:
#   NC_GIT_REPO_ROOT       repo to guard (default: /home/neuroclaw-v1)
#   LOCK_WAIT_S            max seconds to wait for the flock (default: 60)
#   NC_GIT_ENFORCE         1=reference-transaction hook hard-blocks raw writes
#   NC_GIT_LOCK_DISABLED   1=kill switch — skip lock entirely
#   NC_GIT_UNSAFE          1=audited emergency override (still takes the lock)
#   NC_GIT_SELF_UPDATE     1=update.sh sanctioned path (detached HEAD allowed)
#   NC_GIT_LOCK_TOKEN      inherited token for nested calls
set -euo pipefail

REPO_ROOT="${NC_GIT_REPO_ROOT:-/home/neuroclaw-v1}"
LOCK_FILE="$REPO_ROOT/.git/nc-checkout.lock"
STATE_FILE="$REPO_ROOT/.git/nc-checkout.lock.state"
LOG_FILE="$REPO_ROOT/logs/git-audit.log"
LOCK_WAIT_S="${LOCK_WAIT_S:-60}"
NC_GIT_ENFORCE="${NC_GIT_ENFORCE:-0}"
NC_GIT_LOCK_DISABLED="${NC_GIT_LOCK_DISABLED:-0}"
NC_GIT_UNSAFE="${NC_GIT_UNSAFE:-0}"

# M1: pin a shim-immune real git binary. Internal bare `git` calls in this
# script must never re-resolve through a PATH shim, or an exec-path shim
# would recursively re-exec this wrapper and fork-bomb the host.
# Note: `command -p type -P git` is NOT safe because `type` is a shell builtin
# and its `-P` flag searches the inherited PATH. We reset PATH to the system
# default via `getconf PATH` (with a portable fallback) before resolving `git`.
NC_GIT_REAL_GIT="${NC_GIT_REAL_GIT:-$(PATH=$(command -p getconf PATH 2>/dev/null || echo /bin:/usr/bin) command -v git)}"
if [ -z "$NC_GIT_REAL_GIT" ] || [ ! -x "$NC_GIT_REAL_GIT" ]; then
  echo "nc-git: cannot locate a real git binary" >&2
  exit 1
fi
# Ensure git's own internal subprocesses find the real git first, even if a
# PATH shim is active in the caller. This prevents noisy (but reentrancy-token
# safe) recursive wrapper forks during porcelain operations.
REAL_GIT_DIR="$(dirname "$NC_GIT_REAL_GIT")"
export PATH="$REAL_GIT_DIR${PATH:+:$PATH}"

# ── Caller-cwd gate ───────────────────────────────────────────────────────────
# Every dispatch below runs `git -C "$REPO_ROOT" "$@"`, which DISCARDS the
# caller's working directory. Without this gate, any git command routed through
# the shim operates on the deploy tree no matter where it was issued from.
#
# That is not theoretical: on 2026-07-31 an agent cloned a bench to
# /tmp/friday-workshop-bench and ran `remote set-url`, `fetch` and `checkout -b`
# there; all three landed on /home/neuroclaw-v1, moved it onto a disjoint
# branch, and took the dashboard down. The same defect had already been caught
# a day earlier aiming a `git push` from /tmp/jellystream at this repo's own
# history.
#
# This wrapper exists to serialize writes to ONE checkout. If the caller is
# somewhere else — another repo, a worktree, or no repo at all — it has no
# business rewriting their command: hand it straight to real git, unchanged,
# in their own cwd.
CALLER_TOPLEVEL="$("$NC_GIT_REAL_GIT" rev-parse --show-toplevel 2>/dev/null || true)"
if [ "$CALLER_TOPLEVEL" != "$REPO_ROOT" ]; then
  exec "$NC_GIT_REAL_GIT" "$@"
fi

# Inherit or default agent/session attribution.
NC_AGENT="${NC_AGENT:-${AGENT:-}}"
NC_SESSION="${NC_SESSION:-${SESSION:-}}"

# Make sure the audit log directory exists (best-effort: an unwritable log must
# never abort a valid git operation). The umask is scoped to a subshell on
# purpose: a global `umask 077` would also apply to every file git writes into
# the working tree during a merge/checkout.
( umask 077; mkdir -p "$(dirname "$LOG_FILE")" ) 2>/dev/null || true

# --- helpers ---------------------------------------------------------------

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# SEC: the audit log contains full git argv, which can carry credentials. It
# must never be world-readable, and it must be 0600 from birth — creating it
# via a plain `>>` redirect would inherit the caller's umask (022 => 0644).
ensure_log_mode() {
  [ -e "$LOG_FILE" ] && return 0
  ( umask 077; : >> "$LOG_FILE" ) 2>/dev/null || true
  return 0
}

# Lightweight JSON audit line. Pass key/value pairs.
write_audit() {
  python3 - "$@" <<'PY'
import json, sys
pairs = sys.argv[1:]
obj = {}
for i in range(0, len(pairs), 2):
    obj[pairs[i]] = pairs[i+1] if i+1 < len(pairs) else ""
print(json.dumps(obj, ensure_ascii=False))
PY
}

append_audit() {
  local line
  line="$(write_audit "$@")" || line='{"error":"audit_json_failed"}'
  ensure_log_mode
  printf '%s\n' "$line" >> "$LOG_FILE" 2>/dev/null || true
}

# SEC: strip credentials out of a git argv string before it is written to the
# audit log. Git carries secrets in argv in several shapes:
#   git push https://x-access-token:TOKEN@github.com/o/r
#   git -c http.extraHeader="Authorization: Bearer TOKEN" clone ...
#
# HARD RULES for this function:
#   1. It MUST NOT be able to fail the script. nc-git.sh runs under
#      `set -euo pipefail`, and the sibling hook runs in the ref-transaction
#      "prepared" phase where a non-zero exit ABORTS the git transaction.
#      Every failure path here is swallowed and it always `return 0`.
#   2. It MUST fail closed. If redaction cannot be applied for any reason the
#      caller gets the literal placeholder <redaction_failed> — never the raw
#      argv. Losing audit fidelity is acceptable; leaking a credential is not.
#   3. It MUST NOT depend on python3 (write_audit already does, and redaction
#      has to keep working even when that path is broken) or on the network.
NC_GIT_SED="${NC_GIT_SED:-sed}"
redact() {
  local raw out
  raw="$*"
  [ -n "$raw" ] || { printf '%s' ''; return 0; }

  # http.extraHeader is redacted to end-of-line rather than to the next space:
  # `$*` has already destroyed the original quoting, so the header value cannot
  # be delimited reliably. Over-redacting the tail is the fail-closed choice.
  out="$(printf '%s' "$raw" | "$NC_GIT_SED" -E \
    -e 's#://[^/@[:space:]]*@#://***REDACTED***@#g' \
    -e 's#(ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|glpat-)[A-Za-z0-9_-]+#\1***REDACTED***#g' \
    -e 's#([Aa]uthorization:[[:space:]]*([Bb]earer|[Tt]oken)[[:space:]]+)[^[:space:]]+#\1***REDACTED***#g' \
    -e 's#(http\.extraHeader=).*#\1***REDACTED***#g' \
    2>/dev/null)" || out=''

  # Empty output from non-empty input means sed was missing/failed => fail closed.
  if [ -z "$out" ]; then
    printf '%s' '<redaction_failed>'
    return 0
  fi
  printf '%s' "$out"
  return 0
}

# Read the lock state file if it exists and looks like ours.
read_state() {
  [ -f "$STATE_FILE" ] || return 1
  # Expected format: PID TOKEN AGENT SESSION OP TS
  cat "$STATE_FILE"
}

# Check whether a pid is alive.
pid_alive() {
  kill -0 "$1" 2>/dev/null
}

# Generate a random token.
make_token() {
  openssl rand -hex 16 2>/dev/null || cat /dev/urandom | tr -dc 'a-f0-9' | head -c 32
}

# Determine HEAD commit before/after.
head_sha() {
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo "unknown"
}

# --- main ------------------------------------------------------------------

# M7: resolve the git SUBCOMMAND, not argv[0]. Git global options legally
# precede the verb (`git -c user.name=X commit`), and the previous positional
# `OP="${1:-unknown}"` read classified those mutations as READS: no flock, no
# lock token, audited mode:"read". The reference-transaction hook then aborted
# the write to refs/heads/main — correctly, reacting to a misclassification
# upstream of itself. 121 of 725 audited ops had a flag in this field; 7 were
# real mutations (push/commit/fetch) dispatched unlocked.
#
# Verified empirically on git 2.43.0 — these consume the FOLLOWING token when
# given in space form, so the resolver must skip two:
#   -c  -C  --git-dir  --work-tree  --namespace  --config-env  --attr-source
# (--super-prefix is absent from this git; listed for forward-compat.)
# `--exec-path` bare PRINTS the path and exits, so it never reaches a verb.
# `--key=value` forms are self-contained. Attached short forms (`-cfoo=bar`,
# `-C/path`) are rejected by git itself with exit 129, so they need no case.
#
# Unknown `-`-prefixed tokens are treated as boolean ON PURPOSE. If a future
# git adds an unrecognised value-consuming flag we would latch onto its VALUE,
# fail the mutation match, and fall to the read path — i.e. degrade to exactly
# the pre-M7 behaviour, with the hook still gating refs/heads/main. The
# opposite bias (unknown => assume mutation) would take the flock on ordinary
# reads and re-introduce the 60s `git status` stall that the M2 read/write
# split exists to prevent. Accuracy matters in BOTH directions here.
#
# Scans the positional array directly. It must NEVER re-split a flattened
# string: `$*` destroys word boundaries, and self-update.ts really does pass
# `-c http.extraHeader=Authorization: Basic …` with spaces inside one argv.
resolve_subcommand() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -c|-C|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source)
        # `|| return 0` also guards `set -e`: a trailing value-flag with no
        # value (`git -c`) makes `shift 2` fail, which means no verb exists.
        shift 2 || return 0
        ;;
      -*) shift ;;
      *) printf '%s' "$1"; return 0 ;;
    esac
  done
  return 0
}

# M8: caller-supplied git GLOBAL OPTIONS can retarget a mutation away from the
# repo this wrapper serializes and audits. Two shapes, both verified live:
#
#   V1a  -C <path> / --git-dir=<path>   → the write lands in ANOTHER repository.
#        Every dispatch here is `git -C "$REPO_ROOT" "$@"`, and git applies -C
#        cumulatively with the LATER absolute path winning, so the caller's flag
#        overrides the pin. head_sha() independently hardcodes -C "$REPO_ROOT",
#        so the audit faithfully reports THIS repo's (unmoved) HEAD: a reviewer
#        sees a clean, locked, successful no-op. Audit blindness, not just a
#        bypass. The reference-transaction hook cannot fire either — it lives in
#        $REPO_ROOT/.git/hooks, and the write is elsewhere.
#   V1b  --work-tree <path>             → CONTENT INJECTION. Refs land in the
#        correct git dir (hook fires, lock real, head movement honest) but the
#        committed tree is sourced from an arbitrary external directory. The
#        git dir is UNCHANGED, so only the toplevel key catches this.
#   V2   -c core.hooksPath=<path>       → the write lands HERE with the
#        reference-transaction gate silenced. Lock and audit correct; the last
#        line of defence simply switched off.
#
# Detection delegates to git itself (see probe_target): re-implementing git's
# cumulative -C/--git-dir/--work-tree precedence in shell is ~40 lines of path
# arithmetic with its own bug surface, inside a guard file.
#
# NOTE this is NOT a security boundary. /usr/bin/git bypasses the wrapper
# entirely. What it buys is audit fidelity and accident prevention — every real
# incident in this family was an agent aiming an operation at the wrong tree.
#
# GOTCHA: the scan MUST stop at the verb. `-C` is ALSO a `git commit` flag
# (--reuse-message), so `git commit -C HEAD` would otherwise be read as a
# redirect to a path named "HEAD", fail the probe, and — fail-closed — refuse a
# completely legitimate commit. Git global options may only PRECEDE the
# subcommand, so returning at the first non-flag token is both correct and the
# fix for that collision.
REDIRECT_FLAGS=()
redirect_flags_of() {
  REDIRECT_FLAGS=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -C|--git-dir|--work-tree)
        # Space form: keep flag AND value. A trailing flag with no value is
        # malformed git; stop rather than let `shift 2` trip `set -e`.
        [ "$#" -ge 2 ] || return 0
        REDIRECT_FLAGS+=("$1" "$2")
        shift 2
        ;;
      --git-dir=*|--work-tree=*)
        REDIRECT_FLAGS+=("$1")
        shift
        ;;
      # Value-consuming NON-redirect globals: skip the pair so their VALUE is
      # never mistaken for a redirect target.
      -c|--namespace|--config-env|--super-prefix|--attr-source)
        shift 2 || return 0
        ;;
      -*) shift ;;
      *) return 0 ;;   # the verb — globals cannot follow it
    esac
  done
  return 0
}

# V2 detector. Git config section/key parts are case-insensitive, so compare
# lowercased. Verified live: control was blocked and HEAD frozen; with the flag
# the commit landed.
has_hooks_disable() {
  local key
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -c|--config-env)
        [ "$#" -ge 2 ] || return 1
        key="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
        case "$key" in core.hookspath|core.hookspath=*) return 0 ;; esac
        shift 2
        ;;
      --config-env=*)
        key="$(printf '%s' "${1#--config-env=}" | tr '[:upper:]' '[:lower:]')"
        case "$key" in core.hookspath|core.hookspath=*) return 0 ;; esac
        shift
        ;;
      -*) shift ;;
      *) return 1 ;;   # the verb — globals cannot follow it
    esac
  done
  return 1
}

# Ask git where an argv actually points. Receives ONLY extracted redirect flags
# — never arbitrary caller argv — so rev-parse can't be handed hostile options.
# Both keys come from ONE invocation: the git dir catches V1a, the toplevel
# catches V1b, and neither is redundant.
probe_target() {
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@" \
    rev-parse --absolute-git-dir --show-toplevel 2>/dev/null
}

# Empty resolution coerces to "unknown": OP is written as space-delimited
# column 5 of STATE_FILE and read back via `awk '{print $5}'`, so a blank
# field would misalign that parse.
OP="$(resolve_subcommand "$@")"
OP="${OP:-unknown}"
# SEC: never assign raw "$*" here — this value is written to logs/git-audit.log
# and has twice leaked live GitHub tokens embedded in git argv.
ARGS="$(redact "$*")" || ARGS='<redaction_failed>'

# M2: read/write split. Mutating ops take the flock; read-only ops bypass
# lock+state entirely so a long merge cannot hard-fail `git status` after 60s.
# Matches self-update.ts NC_GIT_MUTATIONS plus rebase/cherry-pick/push/commit/
# update-ref.
# M9/C2: the second group below also writes the working tree, and was being
# dispatched down the READ path — no flock, no lock token, audited mode:"read".
# `git clean -fd` is the acute one: it wipes untracked files, and the 2026-08-02
# loss was an untracked-but-imported module (b86c1f15). `restore`/`switch` are
# the modern spellings of `checkout --`/`checkout <branch>`, which were already
# gated, so omitting them was an inconsistency rather than a decision. `pull` is
# fetch+merge, both already mutations. Every READ verb (status/log/diff/
# rev-parse/show) stays on the read path, preserving the M2 split that keeps a
# long merge from hard-failing `git status` after 60s.
is_mutation() {
  case "$1" in
    fetch|checkout|merge|reset|tag|stash|rebase|cherry-pick|push|commit|update-ref) return 0 ;;
    clean|restore|switch|pull|am|apply|revert|mv|rm) return 0 ;;
    *) return 1 ;;
  esac
}

# M9/C3: the subset of mutations that rewrite the working tree wholesale, and
# can therefore capture or destroy an unrelated agent's uncommitted work.
# Deliberately EXCLUDES fetch/tag/push/update-ref (refs only, tree untouched),
# commit (additive), and mv/rm (targeted at files the caller named explicitly,
# and git already refuses `rm` on a locally-modified file).
is_tree_destructive() {
  case "$1" in
    checkout|merge|reset|stash|rebase|cherry-pick|pull|clean|restore|switch|am|apply|revert) return 0 ;;
    *) return 1 ;;
  esac
}

# Capture the FULL working tree (tracked modifications AND untracked files) as a
# real commit object before a destructive op runs, so cross-agent capture is
# recoverable instead of a `git fsck --unreachable` archaeology exercise.
#
# `git stash create` is NOT usable here: it has no --include-untracked, and the
# 2026-08-02 loss WAS an untracked file. The temp-index technique is the only
# primitive that captures both while touching neither the real index nor the
# working tree (verified: `git status` and HEAD unchanged across a run).
#
# Cost ~1.3-1.5s on 1481 tracked files. Gated on destructive-verb AND dirty-tree,
# so ordinary reads and clean-tree mutations pay nothing.
#
# Failure is ALWAYS warn-and-proceed. A snapshot that cannot be written must
# never block a legitimate merge — today's behaviour is the floor, not a
# regression.
SNAPSHOT_SHA=""
safety_snapshot() {
  local op="$1" base="$2" tmpidx tree sha ref cutoff stamp r
  is_tree_destructive "$op" || return 0
  [ -n "$base" ] || return 0
  # Nothing at risk => no cost.
  [ -n "$("$NC_GIT_REAL_GIT" --no-optional-locks -C "$REPO_ROOT" status --porcelain 2>/dev/null | head -c 1)" ] || return 0

  tmpidx="$(mktemp "${TMPDIR:-/tmp}/nc-git-snap.XXXXXX" 2>/dev/null)" || return 0
  # shellcheck disable=SC2064
  trap "rm -f '$tmpidx'" RETURN

  GIT_INDEX_FILE="$tmpidx" "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" read-tree "$base" 2>/dev/null || return 0
  GIT_INDEX_FILE="$tmpidx" "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" add -A 2>/dev/null || return 0
  tree="$(GIT_INDEX_FILE="$tmpidx" "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" write-tree 2>/dev/null)" || return 0
  [ -n "$tree" ] || return 0

  # Pinned identity: these are system-generated and must be recognisable in
  # `git log --all`, and must not depend on the calling agent having git identity
  # configured at all.
  sha="$(GIT_AUTHOR_NAME='nc-git-safety' GIT_AUTHOR_EMAIL='nc-git-safety@localhost' \
         GIT_COMMITTER_NAME='nc-git-safety' GIT_COMMITTER_EMAIL='nc-git-safety@localhost' \
         "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" commit-tree "$tree" -p "$base" \
         -m "nc-git safety snapshot before $op" 2>/dev/null)" || return 0
  [ -n "$sha" ] || return 0

  # refs/nc-git/safety/* is not refs/heads/main, so this update-ref does not trip
  # the gate. The ref exists to keep the objects alive against gc.
  ref="refs/nc-git/safety/$(date -u +%Y%m%dT%H%M%SZ)-$$-$op"
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" update-ref "$ref" "$sha" 2>/dev/null || return 0
  SNAPSHOT_SHA="$sha"

  # Retention: prune snapshots older than 14 days. Runs only when a snapshot was
  # just taken, so it never costs anything on the common path.
  cutoff="$(date -u -d '14 days ago' +%Y%m%dT%H%M%SZ 2>/dev/null || echo '')"
  [ -n "$cutoff" ] || return 0
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" for-each-ref --format='%(refname)' refs/nc-git/safety/ 2>/dev/null \
  | while IFS= read -r r; do
      stamp="${r##*/}"; stamp="${stamp%%-*}"
      if [ -n "$stamp" ] && [ "$stamp" \< "$cutoff" ]; then
        "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" update-ref -d "$r" 2>/dev/null || true
      fi
    done
  return 0
}

# M8: resolve the redirect target ONCE. Used by the read-path audit (target
# field) and the mutation-path refusal below. The probe subprocess only runs
# when a redirect flag is actually present (~8% of audited ops), so the common
# path — including every ordinary read — pays nothing.
redirect_flags_of "$@"
REDIRECT_PAIR=""
REDIRECT_GITDIR=""
if [ "${#REDIRECT_FLAGS[@]}" -gt 0 ]; then
  REDIRECT_PAIR="$(probe_target "${REDIRECT_FLAGS[@]}" | tr '\n' ' ')" || REDIRECT_PAIR=""
  REDIRECT_GITDIR="${REDIRECT_PAIR%% *}"
fi

if ! is_mutation "$OP"; then
  OLD_HEAD="$(head_sha)"
  set +e
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
  RC=$?
  set -e
  NEW_HEAD="$(head_sha)"
  # M8: a read carrying a redirect flag inspected some OTHER repo, but
  # old_head/new_head report $REPO_ROOT's. Record where it actually pointed so
  # those fields are no longer misleading without context. 60 of 730 audited
  # ops are exactly this shape (legitimate cross-repo reads) — they keep
  # working, they just stop lying about their target.
  READ_EXTRA=()
  if [ -n "$REDIRECT_GITDIR" ]; then
    READ_EXTRA=(target "$REDIRECT_GITDIR")
  fi
  append_audit \
    ts "$(ts)" \
    pid "$$" \
    agent "$NC_AGENT" \
    session "$NC_SESSION" \
    op "$OP" \
    args "$ARGS" \
    old_head "$OLD_HEAD" \
    new_head "$NEW_HEAD" \
    lock_held "0" \
    token_ok "0" \
    mode "read" \
    ${READ_EXTRA[@]+"${READ_EXTRA[@]}"} \
    result "$RC"
  exit "$RC"
fi

# ── M8: refuse retargeted / hook-disabled MUTATIONS ───────────────────────────
# Mutation path only, before ANY lock acquisition or dispatch. Reads keep the
# fast path untouched: the M2 read/write split exists so a long merge cannot
# hard-fail `git status` after 60s.
refuse_mutation() {
  local violation="$1" detail="$2" head
  head="$(head_sha)"
  append_audit \
    ts "$(ts)" \
    pid "$$" \
    agent "$NC_AGENT" \
    session "$NC_SESSION" \
    op "$OP" \
    args "$ARGS" \
    old_head "$head" \
    new_head "$head" \
    lock_held "0" \
    token_ok "0" \
    mode "refused" \
    violation "$violation" \
    target "$detail" \
    result "1"
  exit 1
}

if has_hooks_disable "$@"; then
  {
    echo "nc-git: refusing \`$OP\` — this argv disables the reference-transaction"
    echo "        hook (core.hooksPath). That hook is the last line of defence on"
    echo "        refs/heads/main; nc-git will not run a mutation with it silenced."
  } >&2
  refuse_mutation hooks_disabled "core.hooksPath"
fi

if [ "${#REDIRECT_FLAGS[@]}" -gt 0 ]; then
  BASE_PAIR="$(probe_target | tr '\n' ' ')" || BASE_PAIR=""
  # Fail closed: an unresolvable target is not a target we can vouch for, and
  # the real command would fail anyway.
  if [ -z "$REDIRECT_PAIR" ] || [ -z "$BASE_PAIR" ] || [ "$REDIRECT_PAIR" != "$BASE_PAIR" ]; then
    {
      echo "nc-git: refusing \`$OP\` — this argv redirects the write away from the"
      echo "        checkout nc-git serializes and audits."
      echo "        effective : ${REDIRECT_PAIR:-<unresolvable>}"
      echo "        guarded   : ${BASE_PAIR:-<unresolvable>}"
      echo "        To work on another repo, cd into it and run git normally —"
      echo "        the caller-cwd gate hands off to real git unchanged."
    } >&2
    refuse_mutation redirect "${REDIRECT_GITDIR:-unresolvable}"
  fi
fi

# Kill switch: still log, but skip all locking.
if [ "$NC_GIT_LOCK_DISABLED" = "1" ]; then
  OLD_HEAD="$(head_sha)"
  set +e
  "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
  RC=$?
  set -e
  NEW_HEAD="$(head_sha)"
  append_audit \
    ts "$(ts)" \
    pid "$$" \
    agent "$NC_AGENT" \
    session "$NC_SESSION" \
    op "$OP" \
    args "$ARGS" \
    old_head "$OLD_HEAD" \
    new_head "$NEW_HEAD" \
    lock_held "0" \
    token_ok "0" \
    mode "disabled" \
    result "$RC"
  exit "$RC"
fi

# Reentrancy (M4): if we already hold the token from an outer nc-git invocation,
# skip re-acquiring the flock to avoid self-deadlock.
if [ -n "${NC_GIT_LOCK_TOKEN:-}" ]; then
  STATE="$(read_state)" || STATE=""
  if [ -n "$STATE" ]; then
    OLD_PID="$(printf '%s' "$STATE" | awk '{print $1}')"
    OLD_TOKEN="$(printf '%s' "$STATE" | awk '{print $2}')"
    if [ "$OLD_TOKEN" = "$NC_GIT_LOCK_TOKEN" ] && pid_alive "$OLD_PID"; then
      OLD_HEAD="$(head_sha)"
      set +e
      "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
      RC=$?
      set -e
      NEW_HEAD="$(head_sha)"
      append_audit \
        ts "$(ts)" \
        pid "$$" \
        agent "$NC_AGENT" \
        session "$NC_SESSION" \
        op "$OP" \
        args "$ARGS" \
        old_head "$OLD_HEAD" \
        new_head "$NEW_HEAD" \
        lock_held "1" \
        token_ok "1" \
        mode "nested" \
        result "$RC"
      exit "$RC"
    fi
  fi
fi

TOKEN="$(make_token)"

# Acquire the flock with a timeout. We keep the fd in a dedicated variable so
# the kernel releases it automatically when this process exits.
exec {LOCK_FD}>>"$LOCK_FILE"

if ! flock -w "$LOCK_WAIT_S" "$LOCK_FD"; then
  HOLDER=""
  STATE="$(read_state)" || STATE=""
  if [ -n "$STATE" ]; then
    HOLDER_PID="$(printf '%s' "$STATE" | awk '{print $1}')"
    HOLDER_OP="$(printf '%s' "$STATE" | awk '{print $5}')"
    HOLDER_TS="$(printf '%s' "$STATE" | awk '{print $6}')"
    if pid_alive "$HOLDER_PID"; then
      HOLDER=" pid=$HOLDER_PID op=$HOLDER_OP since=$HOLDER_TS"
    else
      HOLDER=" (recorded holder pid=$HOLDER_PID is dead; kernel will auto-release)"
    fi
  fi
  # SEC: echo the REDACTED args, not "$*" — stderr is routinely captured into
  # agent transcripts and job logs, so this is a credential sink too.
  cat >&2 <<EOF

✗ checkout lock is held by another session.$HOLDER
  Wait up to ${LOCK_WAIT_S}s or investigate the holder. To bypass (audited):
    NC_GIT_UNSAFE=1 scripts/nc-git.sh $ARGS
  To disable the lock entirely:
    NC_GIT_LOCK_DISABLED=1 git $ARGS

EOF
  append_audit \
    ts "$(ts)" \
    pid "$$" \
    agent "$NC_AGENT" \
    session "$NC_SESSION" \
    op "$OP" \
    args "$ARGS" \
    old_head "$(head_sha)" \
    new_head "$(head_sha)" \
    lock_held "0" \
    token_ok "0" \
    mode "timeout" \
    result "1"
  exit 1
fi

# We now hold the lock. Reclaim stale state cosmetically (M5): never unlink
# the lockfile — just overwrite the state.
STATE="$(read_state)" || STATE=""
if [ -n "$STATE" ]; then
  OLD_PID="$(printf '%s' "$STATE" | awk '{print $1}')"
  if [ -n "${OLD_PID:-}" ] && ! pid_alive "$OLD_PID"; then
    echo "nc-git: reclaiming stale lock state from dead pid $OLD_PID (lockfile kept)" >&2
  fi
fi

printf '%s\n' "$$ $TOKEN $NC_AGENT $NC_SESSION $OP $(ts)" > "$STATE_FILE"

OLD_HEAD="$(head_sha)"

# M9/C3: snapshot the tree before a destructive op can overwrite it. Under the
# lock, so it is atomic with respect to other agents. Never fails the command.
set +e
safety_snapshot "$OP" "$OLD_HEAD"
set -e

set +e
NC_GIT_LOCK_TOKEN="$TOKEN" "$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"
RC=$?
set -e

NEW_HEAD="$(head_sha)"

append_audit \
  ts "$(ts)" \
  pid "$$" \
  agent "$NC_AGENT" \
  session "$NC_SESSION" \
  op "$OP" \
  args "$ARGS" \
  old_head "$OLD_HEAD" \
  new_head "$NEW_HEAD" \
  lock_held "1" \
  token_ok "1" \
  mode "normal" \
  snapshot "$SNAPSHOT_SHA" \
  result "$RC"

exit "$RC"

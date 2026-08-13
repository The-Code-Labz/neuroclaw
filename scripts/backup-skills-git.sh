#!/usr/bin/env bash
# backup-skills-git.sh — versioned off-box backup of .claude/ (agent skills).
#
# WHY THIS EXISTS
#   .claude/ is gitignored (correctly — see .github/never-allow.txt). That means
#   the 3,000+ agent skills that now carry real operational behaviour have ZERO
#   version control and ZERO backup: they exist in exactly one place on one disk.
#   A bad edit or a lost disk loses all of them silently.
#
#   They cannot simply be un-ignored: 29 skill files name broker secrets, 17
#   reference internal FQDNs, and several embed mesh IPs. Tracking them in the
#   main repo would put that content one allowlist mis-edit away from the public
#   snapshot. So they get their own backup, to a PRIVATE repo, on their own branch.
#
# SAFETY MODEL (this box has clobbered its own deploy tree 3x — see memory)
#   1. Operates in its own directory with its own .git. It NEVER runs a git
#      command inside /home/neuroclaw-v1 and can therefore never move `main`,
#      reset the deploy tree, or race the app's checkout.
#   2. FAIL-CLOSED PRIVACY GATE: refuses to push unless the GitHub API confirms
#      the target repo is private. If the API is unreachable or the answer is
#      anything but `true`, it aborts. Skills contain infra topology; publishing
#      them by accident is the one unrecoverable failure here.
#   3. Repo-slug pin: the destination is hardcoded below and verified. `origin`
#      in the deploy tree has been silently repointed 3x; this script does not
#      read it and cannot inherit that drift.
#   4. The PAT is fetched live from the broker, used only in the push URL for a
#      single command, and never written to .git/config (which is how stale
#      tokens have accumulated on this box).
#
# Run by neuroclaw-skills-backup.timer. Idempotent — a no-change run pushes nothing.
set -euo pipefail

REPO_DIR="/home/neuroclaw-v1"
SRC="${REPO_DIR}/.claude"
BACKUP_DIR="/home/nclaw-external/skills-backup"
DEST_OWNER="The-Code-Labz"
DEST_REPO="neuroclaw-private-backup"
DEST_BRANCH="skills-backup"

log() { echo "[skills-backup] $(date -u +%FT%TZ) $*"; }

[[ -d "${SRC}" ]] || { echo "!! ${SRC} not found — nothing to back up" >&2; exit 1; }

# --- 1. credentials (live from broker; never persisted) -----------------------
eval "$(cd "${REPO_DIR}" && npx tsx scripts/fetch-broker-secret.ts SHARED_GITHUB_PAT GITHUB_PAT)"
: "${GITHUB_PAT:?fetch-broker-secret.ts did not set GITHUB_PAT}"

# --- 2. FAIL-CLOSED PRIVACY GATE ---------------------------------------------
# Skills embed internal FQDNs, mesh IPs and broker secret names. Only ever push
# them somewhere the API positively confirms is private.
VISIBILITY="$(curl -sS -m 20 -H "Authorization: Bearer ${GITHUB_PAT}" \
  -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/${DEST_OWNER}/${DEST_REPO}" 2>/dev/null \
  | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
    print("private" if d.get("private") is True else ("PUBLIC" if d.get("private") is False else "unknown"))
except Exception:
    print("unknown")' )"

if [[ "${VISIBILITY}" != "private" ]]; then
  echo "!! REFUSING TO PUSH: ${DEST_OWNER}/${DEST_REPO} reported visibility='${VISIBILITY}'," \
       "expected 'private'. Skills contain internal FQDNs, mesh IPs and broker secret" \
       "names — they are never published. Fix the destination, not this check." >&2
  exit 3
fi
log "privacy gate OK — ${DEST_OWNER}/${DEST_REPO} confirmed private"

# --- 3. init the isolated backup repo (its own .git; deploy tree untouched) ---
mkdir -p "${BACKUP_DIR}"
if [[ ! -d "${BACKUP_DIR}/.git" ]]; then
  log "initialising isolated backup repo at ${BACKUP_DIR}"
  git -C "${BACKUP_DIR}" init -q
  git -C "${BACKUP_DIR}" checkout -q -B "${DEST_BRANCH}"
fi
git -C "${BACKUP_DIR}" config user.email "skills-backup@neuroclaw.local"
git -C "${BACKUP_DIR}" config user.name  "NeuroClaw Skills Backup"

# --- 4. snapshot -------------------------------------------------------------
# --delete so removed skills are reflected; exclude transient/vcs noise.
rsync -a --delete \
  --exclude '.git' \
  --exclude 'worktrees/' \
  --exclude '*.log' \
  --exclude '__pycache__/' \
  --exclude '.venv/' \
  "${SRC}/" "${BACKUP_DIR}/claude/"

cat > "${BACKUP_DIR}/README.md" <<EOF
# NeuroClaw agent skills — private backup

Automated snapshot of \`/home/neuroclaw-v1/.claude/\` (agent skills + settings).

**PRIVATE — never publish.** These files reference internal FQDNs, NetBird mesh
IPs, and broker secret names. \`.claude\` is on \`.github/never-allow.txt\` in the
main repo precisely so it can never reach the public snapshot.

- Source host: \`$(hostname)\`
- Written by: \`scripts/backup-skills-git.sh\` (neuroclaw-skills-backup.timer)
- Branch: \`${DEST_BRANCH}\` — independent history, never merged to \`main\`.

Restore: \`rsync -a claude/ /home/neuroclaw-v1/.claude/\`
EOF

# --- 5. commit + push (token only on the wire, never in .git/config) ---------
git -C "${BACKUP_DIR}" add -A
if git -C "${BACKUP_DIR}" diff --cached --quiet; then
  log "no changes — nothing to push"
  exit 0
fi

FILES=$(git -C "${BACKUP_DIR}" diff --cached --numstat | wc -l)
SKILLS=$(find "${BACKUP_DIR}/claude/skills" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l)
git -C "${BACKUP_DIR}" commit -q -m "skills snapshot $(date -u +%FT%TZ) — ${FILES} file(s) changed, ${SKILLS} skills"

PUSH_URL="https://x-access-token:${GITHUB_PAT}@github.com/${DEST_OWNER}/${DEST_REPO}.git"
if ! git -C "${BACKUP_DIR}" push -q "${PUSH_URL}" "HEAD:${DEST_BRANCH}" 2>&1 | sed -e "s|${GITHUB_PAT}|***|g"; then
  echo "!! push failed (token scrubbed from output above)" >&2
  exit 4
fi

log "pushed — ${FILES} file(s) changed, ${SKILLS} skills, branch ${DEST_BRANCH}"

# -----------------------------------------------------------------------------
# RECOVERY: systemd units live in /etc (not versioned, matching this repo's
# existing backup-script convention). Recreate them with:
#
#   /etc/systemd/system/neuroclaw-skills-backup.service
#     [Unit]
#     Description=NeuroClaw agent-skills backup (.claude -> private repo, skills-backup branch)
#     After=network-online.target
#     Wants=network-online.target
#     [Service]
#     Type=oneshot
#     User=root
#     WorkingDirectory=/home/neuroclaw-v1
#     ExecStart=/home/neuroclaw-v1/scripts/backup-skills-git.sh
#     TimeoutStartSec=1800
#     StandardOutput=journal
#     StandardError=journal
#     SyslogIdentifier=neuroclaw-skills-backup
#
#   /etc/systemd/system/neuroclaw-skills-backup.timer
#     [Unit]
#     Description=Run NeuroClaw agent-skills backup every 6 hours
#     [Timer]
#     OnCalendar=*-*-* 00,06,12,18:20:00
#     Persistent=true
#     RandomizedDelaySec=300
#     Unit=neuroclaw-skills-backup.service
#     [Install]
#     WantedBy=timers.target
#
#   systemctl daemon-reload && systemctl enable --now neuroclaw-skills-backup.timer
# -----------------------------------------------------------------------------

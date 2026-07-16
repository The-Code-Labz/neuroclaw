#!/usr/bin/env bash
# install-standards-hook.sh — install the tracked standards hook into
# /root/.claude/settings.json. Idempotent; safe to re-run.
#
# settings.json is machine-local and never version-controlled, so the canonical
# hook source and this installer live in the repo (scripts/standards-hook.js and
# scripts/install-standards-hook.sh). Run once after clone/deploy, or rely on the
# server boot-time patcher (src/standards/hook-registration.ts) which calls the
# same logic automatically.
set -euo pipefail

SETTINGS_PATH="/root/.claude/settings.json"
HOOK_SCRIPT_PATH="/home/neuroclaw-v1/scripts/standards-hook.js"
NODE_BIN="/usr/bin/node"

node - "$SETTINGS_PATH" "$HOOK_SCRIPT_PATH" "$NODE_BIN" <<'JS'
const fs = require('fs');
const path = require('path');

const [settingsPath, hookScriptPath, nodeBin] = process.argv.slice(2);
const EVENTS = ['SessionStart', 'UserPromptSubmit'];

function isStandardsHookEntry(group) {
  return Array.isArray(group?.hooks) && group.hooks.some(
    (h) => typeof h?.command === 'string' && h.command.includes('standards-hook.js')
  );
}

function buildEntry() {
  return {
    hooks: [
      { type: 'command', command: `"${nodeBin}" "${hookScriptPath}"`, timeout: 10 },
    ],
  };
}

let settings = {};
try {
  settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}

settings.hooks = settings.hooks || {};
const before = JSON.stringify(settings, null, 2) + '\n';

for (const event of EVENTS) {
  const list = settings.hooks[event] || [];
  const cleaned = list.filter((group) => !isStandardsHookEntry(group));
  cleaned.push(buildEntry());
  settings.hooks[event] = cleaned;
}

const after = JSON.stringify(settings, null, 2) + '\n';
if (after === before) {
  console.log('standards-hook: already registered correctly');
} else {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, after, 'utf8');
  console.log('✅ standards-hook registered in', settingsPath);
}
JS

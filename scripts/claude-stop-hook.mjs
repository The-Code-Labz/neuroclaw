#!/usr/bin/env node
// Claude Code hook → POST to NeuroClaw /api/claude-hook.
// Usage (from generated --settings):
//   node claude-stop-hook.mjs --event stop|tool|notification --session <id> --secret <s> --url <url>
import { readFileSync } from 'fs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : '';
}
const event   = arg('event');
const session = arg('session');
const secret  = arg('secret');
const url     = arg('url');

let stdin = '';
try { stdin = readFileSync(0, 'utf-8'); } catch { /* no stdin */ }
let hook = {};
try { hook = JSON.parse(stdin || '{}'); } catch { /* ignore */ }

let text = '';
let tool = '';
if (event === 'stop') {
  const tp = hook.transcript_path;
  if (tp) {
    try {
      for (const line of readFileSync(tp, 'utf-8').split('\n')) {
        if (!line.trim()) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'assistant') {
          for (const b of (ev.message?.content || [])) {
            if (b && b.type === 'text') text = b.text;
          }
        }
      }
    } catch { /* transcript unreadable */ }
  }
} else if (event === 'tool') {
  tool = hook.tool_name || '';
} else if (event === 'notification') {
  text = hook.message || '';
}

const body = JSON.stringify({ sessionId: session, secret, event, text, tool });
try {
  await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
} catch { /* dashboard down — hook is best-effort */ }

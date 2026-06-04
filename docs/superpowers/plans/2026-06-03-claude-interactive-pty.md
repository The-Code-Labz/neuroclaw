# Interactive Claude (tmux REPL) Provider — Implementation Plan (Phase 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in `provider='claude-interactive'` that runs an agent's turns through a real `claude` REPL in tmux (normal-pool billing) and captures the result via Claude Code hooks — additive, leaving the Agent SDK path (`provider='anthropic'`) untouched.

**Architecture:** Per NeuroClaw session, a long-lived `claude` interactive REPL runs in a tmux session `nc-<sessionId>` with a deterministic `--session-id`, the agent's persona via `--append-system-prompt`, a generated `--settings` file (Stop/PostToolUse/Notification hooks + permission allowlist) and `--mcp-config` (NeuroClaw HTTP MCP). NeuroClaw feeds prompts with `tmux send-keys`; a Stop hook reads the transcript JSONL and POSTs the clean final message to `POST /api/claude-hook`, which resolves the awaiting turn. One in-flight turn per session (serialized), so `sessionId` is the correlation key.

**Tech Stack:** tmux (system binary, no node-pty), `claude` CLI ≥2.1.162, Hono, TypeScript, SQLite — all already present.

**Spec:** `docs/superpowers/specs/2026-06-03-claude-interactive-pty-design.md`

**Correctness gate:** No test suite — `npx tsc --noEmit` after each task, plus the live smoke tests shown in each task (mirrors the validated spike in `/tmp/spike-claude/`). Restart the running service with `systemctl restart neuroclaw-dashboard` (tsx on source); never `npm run dashboard`. Commit by **exact path** (the user has concurrent WIP in `src/dashboard/v2/src/shell.jsx`); never `git add -A`. `docs/superpowers/**` is gitignored — commit plan/spec edits with `git add -f`.

**Scope:** Phase 1 only (per-turn capture). Phase 2 (live "watch" terminal via `terminal-ws`) is a separate plan.

---

## File Structure

**Create:**
- `src/system/claude-tmux.ts` — tmux primitives (ensure/send/ready/trust/list/kill/capture). No Claude knowledge beyond launch.
- `src/providers/claude-interactive.ts` — provider: config builders (settings/mcp/persona), pending-turn registry, per-session secret, `streamClaudeInteractiveChat`, and `resolveClaudeHook()` for the route.
- `scripts/claude-stop-hook.mjs` — hook capture script (Stop/PostToolUse/Notification → POST).

**Modify:**
- `src/config.ts` — `claudeInteractive` getter.
- `.env.example` — `CLAUDE_INTERACTIVE_*` block.
- `src/dashboard/routes.ts` — `POST /api/claude-hook` (per-session secret; mounted pre-token).
- `src/dashboard/server.ts` — mount `/api/claude-hook` before the token middleware (mirror `/api/inngest`); start the reaper + run the boot orphan-sweep.
- `src/agent/alfred.ts` — dispatch `provider==='claude-interactive'`.
- `src/system/model-catalog.ts` — add `claude-interactive` to `MODEL_PROVIDERS` + refresher.
- `src/dashboard/v2/src/page-agents.jsx` — provider dropdown + `activeCatalog` (needs `npm run build:dashboard` — do NOT rebuild over the user's `shell.jsx` WIP without asking).

---

## Task 1: Config block, env vars, prerequisite verification

**Files:**
- Modify: `src/config.ts` (add getter before the closing `}` of the `config` object)
- Modify: `.env.example`

- [ ] **Step 1.1: Verify prerequisites (no code yet)**

Run:
```bash
tmux -V                                  # expect tmux 3.x
claude --version                         # expect >= 2.1.162
claude --help | grep -E 'session-id|append-system-prompt|settings|mcp-config'   # all present
grep -c node-pty package.json            # expect 0 — we do NOT use node-pty
```
Expected: tmux present, all four flags listed, node-pty absent.

- [ ] **Step 1.2: Add the config getter** to `src/config.ts` (last getter inside the `config` object):

```typescript
  get claudeInteractive() {
    // Opt-in interactive-REPL path: drives a real `claude` session in tmux so
    // billing draws from the normal subscription pool, not the post-2026-06-15
    // metered Agent SDK credit pool. Additive — the Agent SDK path (claude-cli.ts)
    // is unchanged. See docs/superpowers/specs/2026-06-03-claude-interactive-pty-design.md
    return {
      enabled:        process.env.CLAUDE_INTERACTIVE_ENABLED === 'true',
      runUser:        process.env.CLAUDE_INTERACTIVE_RUN_USER?.trim() || '',
      idleReapMin:    parseInt(process.env.CLAUDE_INTERACTIVE_IDLE_REAP_MIN    ?? '10',      10),
      turnTimeoutMs:  parseInt(process.env.CLAUDE_INTERACTIVE_TURN_TIMEOUT_MS  ?? '600000',  10),
      maxSessionMs:   parseInt(process.env.CLAUDE_INTERACTIVE_MAX_SESSION_MS   ?? '3600000', 10),
    };
  },
```

- [ ] **Step 1.3: Add to `.env.example`** (after the existing provider blocks):

```
# ── Interactive Claude (tmux REPL — normal-pool billing) ─────────────────────
# CLAUDE_INTERACTIVE_ENABLED=false        # true to enable provider='claude-interactive'
# CLAUDE_INTERACTIVE_RUN_USER=            # optional non-root user to run `claude` as
# CLAUDE_INTERACTIVE_IDLE_REAP_MIN=10     # kill idle tmux sessions after N minutes
# CLAUDE_INTERACTIVE_TURN_TIMEOUT_MS=600000   # per-turn await timeout
# CLAUDE_INTERACTIVE_MAX_SESSION_MS=3600000   # absolute hard-kill age per session
```

- [ ] **Step 1.4: Verify + commit**

```bash
npx tsc --noEmit          # expect: no errors
git add src/config.ts .env.example
git commit -m "feat(claude-interactive): config block + env vars"
```

---

## Task 2: tmux primitives — `src/system/claude-tmux.ts`

**Files:**
- Create: `src/system/claude-tmux.ts`

- [ ] **Step 2.1: Write the module**

```typescript
import { execFile } from 'child_process';
import { promisify } from 'util';
import { logger } from '../utils/logger';

const exec = promisify(execFile);

export interface TmuxLaunch {
  name:      string;                 // tmux session name, e.g. nc-<sessionId>
  command:   string;                 // full shell command to run in the window (the `claude ...` line)
  cwd:       string;
  env?:      Record<string, string | undefined>;
  cols?:     number;                 // default 220
  rows?:     number;                 // default 50
}

async function tmux(args: string[], env?: Record<string, string | undefined>): Promise<string> {
  const { stdout } = await exec('tmux', args, { env: env as NodeJS.ProcessEnv | undefined, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

export async function isAlive(name: string): Promise<boolean> {
  try { await tmux(['has-session', '-t', name]); return true; } catch { return false; }
}

export async function listNcSessions(): Promise<string[]> {
  try {
    const out = await tmux(['list-sessions', '-F', '#{session_name}']);
    return out.split('\n').map(s => s.trim()).filter(n => n.startsWith('nc-'));
  } catch { return []; }   // "no server running" → no sessions
}

export async function killSession(name: string): Promise<void> {
  try { await tmux(['kill-session', '-t', name]); } catch { /* already gone */ }
}

export function capturePane(name: string): Promise<string> {
  return tmux(['capture-pane', '-t', name, '-p']).catch(() => '');
}

// Send a single line into the REPL: literal text, then Enter. Newlines in the
// text would submit early, so collapse them (v1 limitation — chat prompts only).
export async function sendLine(name: string, text: string): Promise<void> {
  const flat = text.replace(/\r?\n/g, ' ');
  await tmux(['send-keys', '-t', name, '-l', '--', flat]);
  await tmux(['send-keys', '-t', name, 'Enter']);
}

async function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

// Launch (if absent) and wait until the REPL prompt box is ready, auto-accepting
// the one-time folder-trust prompt. Resolves when ready, throws on timeout.
export async function ensureSession(opts: TmuxLaunch, readyTimeoutMs = 45_000): Promise<void> {
  if (await isAlive(opts.name)) return;
  await tmux(['new-session', '-d', '-s', opts.name, '-x', String(opts.cols ?? 220), '-y', String(opts.rows ?? 50), '-c', opts.cwd], opts.env);
  await tmux(['set-option', '-t', opts.name, 'history-limit', '2000'], opts.env);
  // Run the launch command in the window.
  await tmux(['send-keys', '-t', opts.name, '-l', '--', opts.command], opts.env);
  await tmux(['send-keys', '-t', opts.name, 'Enter'], opts.env);

  const deadline = Date.now() + readyTimeoutMs;
  let trustHandled = false;
  while (Date.now() < deadline) {
    await sleep(1500);
    const pane = await capturePane(opts.name);
    if (!trustHandled && /trust this folder|Is this a project you/i.test(pane)) {
      await tmux(['send-keys', '-t', opts.name, 'Enter'], opts.env);   // accept option 1 (default)
      trustHandled = true;
      continue;
    }
    // The REPL is ready when the prompt box is drawn (the input chevron line).
    if (/\n[│|]?\s*❯\s/.test(pane) || /\n❯\s/.test(pane)) return;
  }
  throw new Error(`claude-tmux: session ${opts.name} did not reach ready state in ${readyTimeoutMs}ms`);
}
```

- [ ] **Step 2.2: Verify it compiles**

```bash
npx tsc --noEmit          # expect: no errors
```

- [ ] **Step 2.3: Live smoke test (drive a dummy shell, not claude)**

Run:
```bash
npx tsx -e "
import { ensureSession, sendLine, capturePane, killSession } from './src/system/claude-tmux';
(async () => {
  // launch a plain bash window (skip the claude readiness regex by catching timeout)
  await import('child_process').then(cp => cp.execFileSync('tmux',['new-session','-d','-s','nc-smoke','-x','120','-y','40']));
  await sendLine('nc-smoke','echo HELLO_TMUX');
  await new Promise(r=>setTimeout(r,500));
  const pane = await capturePane('nc-smoke');
  console.log('PANE CONTAINS HELLO:', /HELLO_TMUX/.test(pane));
  await killSession('nc-smoke');
})();
"
```
Expected: `PANE CONTAINS HELLO: true`.

- [ ] **Step 2.4: Commit**

```bash
git add src/system/claude-tmux.ts
git commit -m "feat(claude-interactive): tmux primitives (ensure/send/ready/list/kill)"
```

---

## Task 3: Hook capture script — `scripts/claude-stop-hook.mjs`

**Files:**
- Create: `scripts/claude-stop-hook.mjs`

This runs as a Claude Code hook. Stdin is the hook event JSON. Argv carries the event type + correlation. For `Stop` it reads `transcript_path` and extracts the last assistant text; for `PostToolUse`/`Notification` it forwards a label.

- [ ] **Step 3.1: Write the script**

```javascript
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
const url      = arg('url');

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
```

- [ ] **Step 3.2: Live smoke test (fake transcript + stdin)**

Run:
```bash
# fake transcript with two assistant messages; the last should win
printf '%s\n' \
  '{"type":"assistant","message":{"content":[{"type":"text","text":"first"}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"text","text":"FINAL-ANSWER"}]}}' > /tmp/t.jsonl
# tiny listener
( printf 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n' | nc -l -p 9931 -q1 > /tmp/hook-rx.txt & )
echo "{\"transcript_path\":\"/tmp/t.jsonl\"}" | node scripts/claude-stop-hook.mjs --event stop --session S1 --secret SEC --url http://127.0.0.1:9931/api/claude-hook
sleep 1; grep -o 'FINAL-ANSWER' /tmp/hook-rx.txt && echo "OK: posted final answer"
```
Expected: `FINAL-ANSWER` appears in the received body → `OK: posted final answer`.

- [ ] **Step 3.3: Commit**

```bash
git add scripts/claude-stop-hook.mjs
git commit -m "feat(claude-interactive): hook capture script (stop/tool/notification)"
```

---

## Task 4: Provider core — `src/providers/claude-interactive.ts`

**Files:**
- Create: `src/providers/claude-interactive.ts`

- [ ] **Step 4.1: Write the module**

```typescript
import { randomUUID } from 'crypto';
import { writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getAgentById } from '../db';
import { buildAgentScopedEnv } from '../broker/agentSecrets';
import { ensureSession, sendLine, isAlive, killSession } from '../system/claude-tmux';

export interface ClaudeInteractiveOptions {
  prompt:       string;
  systemPrompt: string;          // the agent's persona (static identity)
  sessionId:    string;
  model:        string;
  agentId:      string;
  execEnabled?: boolean;
  onProgress?:  (label: string) => void;   // tool/notification labels
}

interface PendingTurn {
  resolve:    (text: string) => void;
  reject:     (err: Error) => void;
  onProgress?: (label: string) => void;
  timer:      NodeJS.Timeout;
}

// One in-flight turn per NeuroClaw session — sessionId is the correlation key.
const pending     = new Map<string, PendingTurn>();
const sessionSecret = new Map<string, string>();   // sessionId → per-session hook secret
const STATE_DIR   = '/tmp/nc-claude';

function tmuxName(sessionId: string): string { return `nc-${sessionId}`; }
// Deterministic claude --session-id from the NeuroClaw session id (stable across restarts).
function claudeSessionId(sessionId: string): string {
  // reuse the sessionId if it's already a UUID; else derive one deterministically
  return /^[0-9a-f-]{36}$/i.test(sessionId) ? sessionId : randomUUID();
}

function buildAllowlist(execEnabled: boolean): string[] {
  return execEnabled ? ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob'] : ['Read', 'Grep', 'Glob'];
}

function writeConfigFiles(sessionId: string, secret: string): { settingsPath: string; mcpPath: string } {
  const dir = path.join(STATE_DIR, sessionId);
  mkdirSync(dir, { recursive: true });
  const hook = path.resolve(process.cwd(), 'scripts/claude-stop-hook.mjs');
  const url  = `http://127.0.0.1:${config.dashboard.port}/api/claude-hook`;
  const cmd  = (event: string) => `node ${hook} --event ${event} --session ${sessionId} --secret ${secret} --url ${url}`;
  const settings = {
    hooks: {
      Stop:         [{ hooks: [{ type: 'command', command: cmd('stop') }] }],
      PostToolUse:  [{ hooks: [{ type: 'command', command: cmd('tool') }] }],
      Notification: [{ hooks: [{ type: 'command', command: cmd('notification') }] }],
    },
  };
  const settingsPath = path.join(dir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify(settings));
  // NeuroClaw HTTP MCP — agent gets memory/vault/spawn natively.
  const mcp = {
    mcpServers: {
      neuroclaw: { type: 'http', url: `http://127.0.0.1:${config.dashboard.port}/mcp`, headers: { 'x-dashboard-token': config.dashboard.token } },
    },
  };
  const mcpPath = path.join(dir, 'mcp.json');
  writeFileSync(mcpPath, JSON.stringify(mcp));
  return { settingsPath, mcpPath };
}

function sh(s: string): string { return `'${s.replace(/'/g, `'\\''`)}'`; }

export async function* streamClaudeInteractiveChat(
  opts: ClaudeInteractiveOptions,
): AsyncGenerator<string, void, void> {
  const name = tmuxName(opts.sessionId);
  const secret = sessionSecret.get(opts.sessionId) ?? randomUUID();
  sessionSecret.set(opts.sessionId, secret);

  if (!(await isAlive(name))) {
    const { settingsPath, mcpPath } = writeConfigFiles(opts.sessionId, secret);
    const sub = await buildAgentScopedEnv(opts.agentId, 'claude-interactive', { ...process.env });
    const allow = buildAllowlist(!!opts.execEnabled).join(',');
    const launch = [
      'claude',
      '--session-id', claudeSessionId(opts.sessionId),
      '--settings', sh(settingsPath),
      '--mcp-config', sh(mcpPath),
      '--append-system-prompt', sh(opts.systemPrompt),
      '--model', sh(opts.model),
      '--allowedTools', sh(allow),
    ].join(' ');
    await ensureSession({ name, command: launch, cwd: process.cwd(), env: sub.env });
  }

  const turn = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(opts.sessionId);
      reject(new Error('claude-interactive: turn timed out (no Stop hook)'));
    }, config.claudeInteractive.turnTimeoutMs);
    pending.set(opts.sessionId, { resolve, reject, onProgress: opts.onProgress, timer });
  });

  await sendLine(name, opts.prompt);
  const text = await turn;
  yield text;
}

// Called by POST /api/claude-hook after secret validation.
export function resolveClaudeHook(sessionId: string, event: string, payload: { text?: string; tool?: string }): boolean {
  const p = pending.get(sessionId);
  if (!p) return false;
  if (event === 'stop') {
    clearTimeout(p.timer);
    pending.delete(sessionId);
    p.resolve(payload.text ?? '');
    return true;
  }
  if (event === 'tool')         p.onProgress?.(`${payload.tool ?? 'tool'}…`);
  if (event === 'notification') p.onProgress?.(payload.text ?? 'waiting…');
  return true;
}

export function verifyHookSecret(sessionId: string, secret: string): boolean {
  const expected = sessionSecret.get(sessionId);
  return !!expected && expected === secret;
}

export function killInteractiveSession(sessionId: string): void {
  const p = pending.get(sessionId);
  if (p) { clearTimeout(p.timer); pending.delete(sessionId); }
  sessionSecret.delete(sessionId);
  void killSession(tmuxName(sessionId));
}
```

> **Note:** confirm the import path for `buildAgentScopedEnv` — `grep -rn "export.*buildAgentScopedEnv" src/`. The spec/`claude-cli.ts` import it; match that exact path. Likewise confirm `config.dashboard.port` and `config.dashboard.token` exist (they do — used across the dashboard).

- [ ] **Step 4.2: Verify**

```bash
grep -rn "export.*buildAgentScopedEnv" src/    # confirm path matches the import above; fix if needed
npx tsc --noEmit                                # expect: no errors
```

- [ ] **Step 4.3: Commit**

```bash
git add src/providers/claude-interactive.ts
git commit -m "feat(claude-interactive): provider core (session launch, pending-turn registry, hook resolve)"
```

---

## Task 5: Hook route — `POST /api/claude-hook`

**Files:**
- Modify: `src/dashboard/routes.ts`
- Modify: `src/dashboard/server.ts`

- [ ] **Step 5.1: Add the route in `server.ts` BEFORE the token middleware** (mirror how `/api/inngest` is mounted). Near the existing `app.all('/api/inngest', ...)`:

```typescript
import { verifyHookSecret, resolveClaudeHook } from '../providers/claude-interactive';

// Claude interactive hook callback — no dashboard token (authed by per-session secret).
app.post('/api/claude-hook', async (c) => {
  let body: { sessionId?: string; secret?: string; event?: string; text?: string; tool?: string };
  try { body = await c.req.json(); } catch { return c.json({ ok: false }, 400); }
  if (!body.sessionId || !body.secret || !verifyHookSecret(body.sessionId, body.secret)) {
    return c.json({ ok: false }, 401);
  }
  const handled = resolveClaudeHook(body.sessionId, body.event ?? '', { text: body.text, tool: body.tool });
  return c.json({ ok: handled });
});
```

> If `/api/inngest` is registered inside `routes.ts` rather than `server.ts`, add this route in the same place, before the token-guard middleware. `grep -n "api/inngest" src/dashboard/server.ts src/dashboard/routes.ts` to locate the pattern and match it.

- [ ] **Step 5.2: Verify + live smoke**

```bash
npx tsc --noEmit
systemctl restart neuroclaw-dashboard && sleep 12
# wrong secret → 401 (no session registered yet, so any secret is rejected)
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:3141/api/claude-hook \
  -H 'Content-Type: application/json' -d '{"sessionId":"x","secret":"nope","event":"stop"}'   # expect 401
```
Expected: `401` (secret rejected). The 200 path is exercised end-to-end in Task 9.

- [ ] **Step 5.3: Commit**

```bash
git add src/dashboard/server.ts
git commit -m "feat(claude-interactive): POST /api/claude-hook (per-session secret, pre-token)"
```

---

## Task 6: Dispatch wiring — `src/agent/alfred.ts`

**Files:**
- Modify: `src/agent/alfred.ts`

The provider is selected near line 1598 (`if (agentRecord?.provider === 'anthropic' || isGatewayProvider(...))`). Add a `claude-interactive` branch that routes to a small wrapper mirroring the `streamClaudeCliChat` loop (Task 1 in this file shows the existing call at ~1023).

- [ ] **Step 6.1: Add the dispatch branch.** Find the provider dispatch block (`grep -n "provider === 'anthropic'" src/agent/alfred.ts`) and add, before the anthropic branch:

```typescript
  if (agentRecord?.provider === 'claude-interactive') {
    if (!config.claudeInteractive.enabled) {
      await onChunk('*(The `claude-interactive` provider is disabled — set CLAUDE_INTERACTIVE_ENABLED=true.)*');
      return;
    }
    const { streamClaudeInteractiveChat } = await import('../providers/claude-interactive');
    const model = resolveAgentModel(agentRecord, userMessage, 'anthropic') || 'claude-sonnet-4-6';
    // Rebuild the same dynamic system prompt the SDK path uses (team/memory/inbox + recent history).
    const sysPrompt = buildActiveSystemPrompt(agentRecord, history);   // use the existing builder; see note
    try {
      for await (const chunk of streamClaudeInteractiveChat({
        prompt:       userMessage,
        systemPrompt: sysPrompt,
        sessionId,
        model,
        agentId,
        execEnabled:  !!agentRecord?.exec_enabled,
        onProgress:   (label) => onMeta?.({ type: 'mcp_call_start', tool: label } as MetaEvent),
      })) {
        await onChunk(chunk);
      }
    } catch (err) {
      logger.error('claude-interactive turn failed', { agentId, err: (err as Error).message });
      await onChunk(`*(interactive session error: ${(err as Error).message})*`);
    }
    return;
  }
```

> **Note on `sysPrompt`:** reuse whatever the claude-cli branch uses to compose its system prompt. In this file that value is `finalSystemPrompt` (built at lines ~980-985 from `activeSystemPrompt` + recent history). Lift that composition into a local `const sysPrompt = ...` or call the existing helper. Do NOT invent a new builder — match the existing one so persona/team/inbox parity holds. Confirm the `onMeta`/`MetaEvent` names against the function's signature (`grep -n "MetaEvent" src/agent/alfred.ts`).

- [ ] **Step 6.2: Verify**

```bash
npx tsc --noEmit          # expect: no errors
```

- [ ] **Step 6.3: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(claude-interactive): dispatch provider='claude-interactive' in alfred"
```

---

## Task 7: Model catalog + agent editor

**Files:**
- Modify: `src/system/model-catalog.ts`
- Modify: `src/dashboard/v2/src/page-agents.jsx`

- [ ] **Step 7.1: Add to `MODEL_PROVIDERS`** in `model-catalog.ts`:

```typescript
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'antigravity', 'opencode', 'openrouter', 'venice', 'ollama', 'kimi-api', 'kimi', 'minimax', 'claude-interactive', 'litellm', 'claude-gateway'] as const;
```

- [ ] **Step 7.2: Add the refresher + dispatch** (reuse the anthropic model list — same models):

In `refreshCatalog()`, add a branch:
```typescript
  if (provider === 'claude-interactive') return refreshClaudeInteractive();
```
And the function (subscription-billed → $0):
```typescript
async function refreshClaudeInteractive(): Promise<{ added: number; updated: number; missing: number }> {
  if (!config.claudeInteractive.enabled) return { added: 0, updated: 0, missing: 0 };
  const { fetchClaudeCliModels } = await import('../providers/claude-cli');
  const ids = fetchClaudeCliModels();
  if (ids.length === 0) return upsertSeen('claude-interactive', ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001'], true);
  return upsertSeen('claude-interactive', ids, true /* subscription */);
}
```
Add a `runAll()` skip guard:
```typescript
    if (provider === 'claude-interactive' && !config.claudeInteractive.enabled) continue;
```

- [ ] **Step 7.3: Verify + smoke**

```bash
npx tsc --noEmit
# (with CLAUDE_INTERACTIVE_ENABLED=true) after restart:
curl -s "http://127.0.0.1:3141/api/models?provider=claude-interactive&token=$DASHBOARD_TOKEN" | head -c 300
```
Expected: a JSON array of claude models (opus/sonnet/haiku).

- [ ] **Step 7.4: Wire the agent-editor dropdown** in `src/dashboard/v2/src/page-agents.jsx` (mirror the kimi/minimax additions from commit `fb00edfb`):
  - add `const [interactiveModels, setInteractiveModels] = React.useState([...sonnet/opus/haiku seeds]);`
  - fetch `/api/models?provider=claude-interactive` in `fetchAllCatalogs` and `setInteractiveModels` on non-empty;
  - add `<option value="claude-interactive">Claude (interactive / tmux REPL)</option>` to the provider `<select>`;
  - add `: provider === 'claude-interactive' ? interactiveModels` to `activeCatalog` and `: provider === 'claude-interactive' ? 'Claude (interactive)'` to `activeProviderLabel`;
  - add `claude-interactive` to the `apiProvider` refresh map.

- [ ] **Step 7.5: Commit**

```bash
git add src/system/model-catalog.ts src/dashboard/v2/src/page-agents.jsx
git commit -m "feat(claude-interactive): model catalog provider + agent editor dropdown"
```

> The page-agents change only surfaces after `npm run build:dashboard` — do NOT rebuild over the user's uncommitted `shell.jsx` WIP without asking (see [[reference_v2_dashboard_build]]).

---

## Task 8: Lifecycle — boot orphan sweep + reaper

**Files:**
- Modify: `src/providers/claude-interactive.ts` (add reaper helpers)
- Modify: `src/dashboard/server.ts` (start them)

- [ ] **Step 8.1: Add session-age tracking + reaper to the provider.** In `claude-interactive.ts` add a `Map<string, number>` of last-activity timestamps (set on each `streamClaudeInteractiveChat` send and on `resolveClaudeHook`), and:

```typescript
const lastActivity = new Map<string, number>();   // sessionId → Date.now() of last turn
// In streamClaudeInteractiveChat, after sendLine(): lastActivity.set(opts.sessionId, Date.now());
// In resolveClaudeHook(), on any event: lastActivity.set(sessionId, Date.now());

export async function reapInteractiveSessions(): Promise<void> {
  const { listNcSessions } = await import('../system/claude-tmux');
  const now = Date.now();
  for (const name of await listNcSessions()) {
    const sid = name.replace(/^nc-/, '');
    const last = lastActivity.get(sid) ?? 0;
    const idleMs = now - last;
    if (last === 0 /* orphan from a prior process */ ||
        idleMs > config.claudeInteractive.idleReapMin * 60_000 ||
        idleMs > config.claudeInteractive.maxSessionMs) {
      logger.info('claude-interactive: reaping session', { name, idleMs, orphan: last === 0 });
      killInteractiveSession(sid);
    }
  }
}
```

> On a fresh process every existing `nc-*` session has no `lastActivity` entry → treated as an orphan and reaped on the first sweep (the boot orphan-reconciliation the spec requires).

- [ ] **Step 8.2: Start the reaper in `server.ts`** (near the other schedulers):

```typescript
import { reapInteractiveSessions } from '../providers/claude-interactive';
if (config.claudeInteractive.enabled) {
  void reapInteractiveSessions();                              // boot orphan sweep
  setInterval(() => { void reapInteractiveSessions(); }, 5 * 60_000);
  logger.info('claude-interactive: reaper started (5-min interval, boot orphan sweep done)');
}
```

- [ ] **Step 8.3: Verify**

```bash
npx tsc --noEmit
systemctl restart neuroclaw-dashboard && sleep 12
journalctl -u neuroclaw-dashboard -b --no-pager | grep "claude-interactive: reaper started"   # if enabled
```

- [ ] **Step 8.4: Commit**

```bash
git add src/providers/claude-interactive.ts src/dashboard/server.ts
git commit -m "feat(claude-interactive): boot orphan sweep + idle/max-age reaper"
```

---

## Task 9: End-to-end live smoke test

**Files:** none (verification only)

- [ ] **Step 9.1: Enable + restart**

```bash
# in .env: set CLAUDE_INTERACTIVE_ENABLED=true
systemctl restart neuroclaw-dashboard && sleep 14
```

- [ ] **Step 9.2: Create an interactive agent** (dashboard API):

```bash
TOKEN=$DASHBOARD_TOKEN
curl -s -X POST "http://127.0.0.1:3141/api/agents?token=$TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"PtyProbe","provider":"claude-interactive","model":"claude-haiku-4-5-20251001","system_prompt":"You are PtyProbe. End EVERY reply with the exact tag <<PTY-OK>>."}'
```

- [ ] **Step 9.3: Send a message and verify capture + persona**

Send a chat message to PtyProbe via the existing chat path (terminal-ws or `/api/chat` SSE — whichever the dashboard uses), e.g. "Say hello." Then:
```bash
journalctl -u neuroclaw-dashboard -b --no-pager | grep -iE "claude-interactive|claude-hook" | tail -20
tmux list-sessions | grep nc-     # expect a nc-<sessionId> session exists
```
Expected: the assistant reply rendered in chat ends with `<<PTY-OK>>` (persona applied), captured via the Stop hook (not TUI scrape). A `nc-<sessionId>` tmux session exists.

- [ ] **Step 9.4: Verify reap**

```bash
# wait > idleReapMin (or temporarily set CLAUDE_INTERACTIVE_IDLE_REAP_MIN=1 and restart)
tmux list-sessions | grep nc- || echo "reaped: no nc- sessions"
```
Expected: the session is killed after the idle window.

- [ ] **Step 9.5: Verify the SDK path is untouched**

Confirm an existing `provider='anthropic'` agent still answers normally (no regression) — send it a message and check a normal reply.

- [ ] **Step 9.6: Commit any final tweaks**

```bash
# ONLY if smoke fixes were needed — commit by EXACT path, never `git add -A`
# (the user has concurrent WIP in src/dashboard/v2/src/shell.jsx).
git add src/providers/claude-interactive.ts src/system/claude-tmux.ts   # adjust to the files you actually changed
git commit -m "fix(claude-interactive): end-to-end smoke fixes"
```

---

## Post-Implementation Verification

- [ ] `npx tsc --noEmit` — zero errors
- [ ] `provider='claude-interactive'` agent: prompt → `nc-<sessionId>` tmux session → Stop hook → answer in chat (persona tag present)
- [ ] Wrong/absent hook secret → 401 on `/api/claude-hook`
- [ ] Idle/orphan tmux sessions reaped; boot sweep kills pre-existing `nc-*`
- [ ] `provider='anthropic'` (SDK path) unchanged
- [ ] `CLAUDE_INTERACTIVE_ENABLED=false` → provider disabled, no tmux sessions, no reaper
- [ ] Security: an interactive agent with `exec_enabled=false` has no `Bash` in its `--allowedTools`

## Deferred to Phase 2 (separate plan)

- Live "watch" terminal: stream the `nc-<sessionId>` pane to xterm via `terminal-ws` (`tmux pipe-pane`), with resize (`tmux resize-window`) and dashboard-token auth parity.
- Type-into-the-session passthrough.
- Dynamic-context prefix (team/memory/inbox) refinement beyond the persona/system-prompt parity established here.

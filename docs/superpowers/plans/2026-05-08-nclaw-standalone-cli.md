# nclaw Standalone CLI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an npm-installable `nclaw` CLI package that lets any developer connect to a hosted NeuroClaw server, write files to their local working directory via a tool-call relay protocol, and run bash commands with a confirmation gate.

**Architecture:** The standalone `nclaw-cli/` package (remote-only, no local DB/Alfred) connects to the NeuroClaw server via SSE. When the request carries `x-tool-relay: true`, the server emits `tool_call` SSE events for `fs_read`, `fs_write`, `fs_list`, and `bash_run` instead of executing them locally; the CLI executes the tool on the client machine and POSTs the result back via `/api/chat/tool-result`. The server-side change is isolated to `chatStreamOpenAI` (new optional `toolRelay` param) and the `/api/chat` route handler (relay header detection + new endpoint).

**Tech Stack:** TypeScript 5.5, Node.js ≥20, no external dependencies (uses Node built-ins: `fs`, `path`, `http/https`, `child_process`, `readline`, `os`). Root package has no workspaces configured — `nclaw-cli/` is a standalone package with its own `npm install` / `npm run build`.

---

## File Map

### New files (nclaw-cli/)
| Path | Responsibility |
|------|---------------|
| `nclaw-cli/package.json` | Package config, `bin` entry, build scripts |
| `nclaw-cli/tsconfig.json` | TypeScript compiler config |
| `nclaw-cli/src/config.ts` | Read/write `~/.nclaw/config.json`; env-var override |
| `nclaw-cli/src/tree.ts` | CWD directory tree scanner (port of `src/system/tree-scanner.ts`) |
| `nclaw-cli/src/confirm.ts` | Readline yes/no confirmation gate |
| `nclaw-cli/src/executor.ts` | Local tool execution: `fs_read`, `fs_write`, `fs_list`, `bash_run` |
| `nclaw-cli/src/remote.ts` | SSE client, tool-call relay, agent listing, connection check |
| `nclaw-cli/src/index.ts` | Entry point: setup wizard + REPL loop |

### Modified files (server)
| Path | Change |
|------|--------|
| `src/agent/alfred.ts` | Add optional `toolRelay` param to `chatStreamOpenAI()` and `chatStream()` |
| `src/dashboard/routes.ts` | Detect relay header; create `toolRelay` callback; add `POST /api/chat/tool-result` |

---

## Task 1: Scaffold nclaw-cli package

**Files:**
- Create: `nclaw-cli/package.json`
- Create: `nclaw-cli/tsconfig.json`

- [ ] **Step 1: Create nclaw-cli/package.json**

```json
{
  "name": "nclaw",
  "version": "0.1.0",
  "description": "NeuroClaw coding agent CLI — connect any machine to your hosted NeuroClaw server",
  "bin": {
    "nclaw": "dist/index.js"
  },
  "main": "dist/index.js",
  "files": ["dist"],
  "scripts": {
    "build": "tsc",
    "dev": "tsx src/index.ts",
    "typecheck": "tsc --noEmit"
  },
  "engines": {
    "node": ">=20"
  },
  "devDependencies": {
    "typescript": "^5.5.0",
    "tsx": "^4.0.0",
    "@types/node": "^20.0.0"
  }
}
```

- [ ] **Step 2: Create nclaw-cli/tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "CommonJS",
    "moduleResolution": "node",
    "outDir": "./dist",
    "rootDir": "./src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "declaration": true
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist"]
}
```

- [ ] **Step 3: Install dev dependencies**

```bash
cd nclaw-cli && npm install
```

Expected: `node_modules` created, no errors.

- [ ] **Step 4: Commit**

```bash
git add nclaw-cli/package.json nclaw-cli/tsconfig.json
git commit -m "feat(nclaw-cli): scaffold standalone npm package"
```

---

## Task 2: Config module

**Files:**
- Create: `nclaw-cli/src/config.ts`

- [ ] **Step 1: Write nclaw-cli/src/config.ts**

```typescript
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface NclawConfig {
  url:          string;
  token:        string;
  defaultAgent: string | null;
}

const CONFIG_DIR  = path.join(os.homedir(), '.nclaw');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

export function configExists(): boolean {
  return fs.existsSync(CONFIG_PATH);
}

export function readConfig(): NclawConfig {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  return JSON.parse(raw) as NclawConfig;
}

export function writeConfig(cfg: NclawConfig): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/** Returns config, preferring env vars over the file. Throws 'NO_CONFIG' if neither exists. */
export function resolveConfig(): NclawConfig {
  const urlEnv   = process.env.NEUROCLAW_URL?.trim();
  const tokenEnv = process.env.NEUROCLAW_TOKEN?.trim();

  if (urlEnv && tokenEnv) {
    return { url: urlEnv, token: tokenEnv, defaultAgent: null };
  }

  if (!configExists()) throw new Error('NO_CONFIG');

  const cfg = readConfig();
  return {
    url:          urlEnv   ?? cfg.url,
    token:        tokenEnv ?? cfg.token,
    defaultAgent: cfg.defaultAgent,
  };
}
```

- [ ] **Step 2: Type-check**

```bash
cd nclaw-cli && npm run typecheck
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add nclaw-cli/src/config.ts
git commit -m "feat(nclaw-cli): add config module with ~/.nclaw/config.json persistence"
```

---

## Task 3: Tree scanner

**Files:**
- Create: `nclaw-cli/src/tree.ts`

This is a direct port of `src/system/tree-scanner.ts` with no changes.

- [ ] **Step 1: Write nclaw-cli/src/tree.ts**

```typescript
import fs from 'fs';
import path from 'path';

const IGNORE_NAMES = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.cache', 'coverage', '.nyc_output',
]);
const IGNORE_EXTS = new Set([
  '.db', '.sqlite', '.sqlite3', '.db-shm', '.db-wal', '.log',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.mp3', '.mp4', '.wav', '.ogg',
  '.zip', '.tar', '.gz', '.bz2',
  '.bin', '.exe', '.dll', '.so',
]);

export function scanTree(dir: string, maxDepth = 4): string {
  const lines: string[] = [`Working directory: ${dir}`];

  function walk(current: string, prefix: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    const visible = entries.filter((e) => {
      if (IGNORE_NAMES.has(e.name)) return false;
      if (e.name.startsWith('.') && e.name !== '.env.example') return false;
      if (e.isFile() && IGNORE_EXTS.has(path.extname(e.name).toLowerCase())) return false;
      return true;
    });
    visible.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });
    visible.forEach((entry, idx) => {
      const isLast      = idx === visible.length - 1;
      const connector   = isLast ? '└── ' : '├── ';
      const childPrefix = prefix + (isLast ? '    ' : '│   ');
      lines.push(`${prefix}${connector}${entry.name}${entry.isDirectory() ? '/' : ''}`);
      if (entry.isDirectory()) walk(path.join(current, entry.name), childPrefix, depth + 1);
    });
  }

  walk(dir, '', 1);
  return lines.join('\n');
}
```

- [ ] **Step 2: Type-check**

```bash
cd nclaw-cli && npm run typecheck
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add nclaw-cli/src/tree.ts
git commit -m "feat(nclaw-cli): add CWD tree scanner"
```

---

## Task 4: Confirm gate and local executor

**Files:**
- Create: `nclaw-cli/src/confirm.ts`
- Create: `nclaw-cli/src/executor.ts`

- [ ] **Step 1: Write nclaw-cli/src/confirm.ts**

```typescript
import readline from 'readline';

export function askConfirm(question: string, rl: readline.Interface): Promise<boolean> {
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}
```

- [ ] **Step 2: Write nclaw-cli/src/executor.ts**

```typescript
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import readline from 'readline';
import { askConfirm } from './confirm';

const CWD = process.cwd();

function safePath(p: string): string {
  const resolved = path.resolve(CWD, p);
  if (!resolved.startsWith(CWD + path.sep) && resolved !== CWD) {
    throw new Error(`Path escape blocked: ${p}`);
  }
  return resolved;
}

export async function executeToolCall(
  tool:  string,
  args:  Record<string, unknown>,
  rl:    readline.Interface,
): Promise<string> {
  switch (tool) {
    case 'fs_read': {
      const p = safePath(args['path'] as string);
      return fs.readFileSync(p, 'utf8');
    }

    case 'fs_write': {
      const p = safePath(args['path'] as string);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, args['content'] as string, 'utf8');
      return 'ok';
    }

    case 'fs_list': {
      const p = safePath((args['path'] as string | undefined) ?? '.');
      const entries = fs.readdirSync(p, { withFileTypes: true });
      return entries.map(e => e.isDirectory() ? `${e.name}/` : e.name).join('\n');
    }

    case 'bash_run': {
      const cmd = args['command'] as string;
      const ok  = await askConfirm(`\n  [bash] ${cmd}\n  Run? [y/N] `, rl);
      if (!ok) return JSON.stringify({ error: 'user denied' });
      return new Promise((resolve) => {
        execFile('bash', ['-c', cmd], { cwd: CWD, timeout: 30_000 }, (err, stdout, stderr) => {
          resolve(JSON.stringify({ stdout, stderr, exit_code: err?.code ?? 0 }));
        });
      });
    }

    default:
      return JSON.stringify({ error: `unknown relay tool: ${tool}` });
  }
}
```

- [ ] **Step 3: Type-check**

```bash
cd nclaw-cli && npm run typecheck
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add nclaw-cli/src/confirm.ts nclaw-cli/src/executor.ts
git commit -m "feat(nclaw-cli): add confirm gate and local tool executor"
```

---

## Task 5: SSE remote client with tool-call relay

**Files:**
- Create: `nclaw-cli/src/remote.ts`

- [ ] **Step 1: Write nclaw-cli/src/remote.ts**

```typescript
import https from 'https';
import http from 'http';
import { URL } from 'url';
import readline from 'readline';
import { executeToolCall } from './executor';

export interface RemoteAgent {
  id:     string;
  name:   string;
  role:   string;
  status: string;
}

export interface ChatOptions {
  url:        string;
  token:      string;
  message:    string;
  sessionId?: string;
  agentId?:   string;
  context?:   string;
  rl:         readline.Interface;
  onChunk:    (chunk: string) => void;
  onSession:  (sessionId: string) => void;
}

type SSEEvent = {
  type:        string;
  content?:    string;
  sessionId?:  string;
  message?:    string;
  toolCallId?: string;
  tool?:       string;
  args?:       Record<string, unknown>;
};

function httpLib(parsed: URL): typeof http | typeof https {
  return parsed.protocol === 'https:' ? https : http;
}

function makeOpts(
  parsed:  URL,
  method:  string,
  headers: Record<string, string | number> = {},
): http.RequestOptions {
  return {
    method,
    hostname: parsed.hostname,
    port:     parsed.port || (parsed.protocol === 'https:' ? '443' : '80'),
    path:     parsed.pathname + parsed.search,
    headers,
  };
}

function postToolResult(
  url:        string,
  token:      string,
  sessionId:  string,
  toolCallId: string,
  result:     string,
): Promise<void> {
  const parsed = new URL(`${url.replace(/\/$/, '')}/api/chat/tool-result`);
  const body   = JSON.stringify({ toolCallId, result, sessionId });
  const opts   = makeOpts(parsed, 'POST', {
    'Content-Type':      'application/json',
    'Content-Length':    Buffer.byteLength(body),
    'x-dashboard-token': token,
  });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(opts, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export function chat(opts: ChatOptions): Promise<void> {
  const parsed = new URL(`${opts.url.replace(/\/$/, '')}/api/chat`);
  const body   = JSON.stringify({
    message:   opts.message,
    sessionId: opts.sessionId,
    agentId:   opts.agentId,
    context:   opts.context,
  });

  const reqOpts = makeOpts(parsed, 'POST', {
    'Content-Type':      'application/json',
    'Content-Length':    Buffer.byteLength(body),
    'x-dashboard-token': opts.token,
    'x-tool-relay':      'true',
  });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(reqOpts, (res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        reject(new Error('INVALID_TOKEN')); res.resume(); return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP_${res.statusCode}`)); res.resume(); return;
      }

      let buf             = '';
      let currentSession  = opts.sessionId ?? '';
      const eventQueue:     SSEEvent[] = [];
      let processing      = false;

      // Process events sequentially so tool calls (which need await) don't race.
      async function drain(): Promise<void> {
        if (processing) return;
        processing = true;
        while (eventQueue.length > 0) {
          const ev = eventQueue.shift()!;
          if (ev.type === 'session' && ev.sessionId) {
            currentSession = ev.sessionId;
            opts.onSession(ev.sessionId);
          } else if (ev.type === 'chunk' && ev.content) {
            opts.onChunk(ev.content);
          } else if (ev.type === 'done') {
            resolve(); processing = false; return;
          } else if (ev.type === 'error') {
            reject(new Error(ev.message ?? 'agent error')); processing = false; return;
          } else if (ev.type === 'tool_call' && ev.toolCallId && ev.tool) {
            try {
              const result = await executeToolCall(ev.tool, ev.args ?? {}, opts.rl);
              await postToolResult(opts.url, opts.token, currentSession, ev.toolCallId, result);
            } catch (e) {
              const errMsg = e instanceof Error ? e.message : String(e);
              await postToolResult(opts.url, opts.token, currentSession, ev.toolCallId, JSON.stringify({ error: errMsg }));
            }
          }
        }
        processing = false;
      }

      res.setEncoding('utf8');
      res.on('data', (raw: string) => {
        buf += raw;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          const data = trimmed.slice(6);
          if (data === '[DONE]') { resolve(); return; }
          try { eventQueue.push(JSON.parse(data) as SSEEvent); drain(); }
          catch { /* skip malformed */ }
        }
      });

      res.on('end',   () => resolve());
      res.on('error', (e) => reject(new Error(`(connection lost) ${e.message}`)));
    });

    req.on('error', (e) => reject(new Error(`(connection failed) ${e.message}`)));
    req.write(body);
    req.end();
  });
}

export function listAgents(url: string, token: string): Promise<RemoteAgent[]> {
  const parsed  = new URL(`${url.replace(/\/$/, '')}/api/agents`);
  const reqOpts = makeOpts(parsed, 'GET', { 'x-dashboard-token': token });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(reqOpts, (res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        reject(new Error('INVALID_TOKEN')); res.resume(); return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { data += c; });
      res.on('end', () => {
        try   { resolve(JSON.parse(data) as RemoteAgent[]); }
        catch { reject(new Error('Failed to parse agents response')); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export function checkConnection(url: string, token: string): Promise<void> {
  const parsed  = new URL(`${url.replace(/\/$/, '')}/api/status`);
  const reqOpts = makeOpts(parsed, 'GET', { 'x-dashboard-token': token });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(reqOpts, (res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        reject(new Error('Invalid token — check your dashboard token.')); res.resume(); return;
      }
      if (res.statusCode && res.statusCode >= 400) {
        reject(new Error(`Server returned HTTP ${res.statusCode}`)); res.resume(); return;
      }
      res.resume(); resolve();
    });
    req.on('error', (e) => reject(new Error(`Cannot reach ${url} — ${e.message}`)));
    req.end();
  });
}
```

- [ ] **Step 2: Type-check**

```bash
cd nclaw-cli && npm run typecheck
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add nclaw-cli/src/remote.ts
git commit -m "feat(nclaw-cli): add SSE client with tool-call relay protocol"
```

---

## Task 6: Entry point — setup wizard + REPL

**Files:**
- Create: `nclaw-cli/src/index.ts`

- [ ] **Step 1: Write nclaw-cli/src/index.ts**

```typescript
#!/usr/bin/env node

import readline from 'readline';
import { resolveConfig, writeConfig, NclawConfig } from './config';
import { chat, listAgents, checkConnection, RemoteAgent } from './remote';
import { scanTree } from './tree';

const CWD   = process.cwd();
const DIM   = '\x1b[2m';
const BOLD  = '\x1b[1m';
const CYAN  = '\x1b[36m';
const GREEN = '\x1b[32m';
const RST   = '\x1b[0m';

async function runSetupWizard(rl: readline.Interface): Promise<NclawConfig> {
  console.log(`\n  ${BOLD}nclaw${RST} — first run setup\n`);

  const url = await new Promise<string>((resolve) => {
    rl.question('  NeuroClaw server URL: ', (a) => resolve(a.trim()));
  });
  const token = await new Promise<string>((resolve) => {
    rl.question('  Dashboard token: ', (a) => resolve(a.trim()));
  });

  process.stdout.write('  Connecting...');
  await checkConnection(url, token);
  process.stdout.write(' ok\n');

  const cfg: NclawConfig = { url, token, defaultAgent: null };
  writeConfig(cfg);
  console.log('  Config saved to ~/.nclaw/config.json\n');
  return cfg;
}

function printBanner(agentName: string, url: string): void {
  console.log('');
  console.log(`  ${BOLD}${CYAN}nclaw${RST}  ${DIM}·  code agent${RST}`);
  console.log('');
  console.log(`  ${DIM}Working in:${RST}  ${CWD}`);
  console.log(`  ${DIM}Remote:${RST}      ${url}`);
  console.log(`  ${DIM}Agent:${RST}       ${GREEN}${agentName}${RST}`);
  console.log('');
  console.log(`  ${DIM}Type a task · /agent to switch · /config to reconfigure · Ctrl+C to exit${RST}`);
  console.log('');
}

function buildContext(): string {
  return [
    '```',
    scanTree(CWD),
    '```',
    '',
    'You are operating as a coding agent. The user is working in the directory shown above.',
    'Use fs_read, fs_write, fs_list, and bash_run to complete their coding tasks.',
    'All file operations are sandboxed to this directory.',
    'When writing files, prefer targeted edits over full rewrites.',
  ].join('\n');
}

async function switchAgent(
  rl:           readline.Interface,
  cfg:          NclawConfig,
  currentAgent: RemoteAgent,
): Promise<RemoteAgent> {
  process.stdout.write('  Loading agents...\n');
  let agents: RemoteAgent[];
  try {
    const all = await listAgents(cfg.url, cfg.token);
    agents = all.filter(a => a.status === 'active');
  } catch (e) {
    console.error(`  Failed to fetch agents: ${(e as Error).message}\n`);
    return currentAgent;
  }

  if (agents.length === 0) { console.log('  No active agents found.\n'); return currentAgent; }

  console.log('');
  agents.forEach((a, i) => {
    const marker = a.id === currentAgent.id ? `${GREEN}▶${RST}` : ' ';
    console.log(`  ${marker} ${i + 1}. ${a.name}  ${DIM}(${a.role})${RST}`);
  });
  console.log('');

  return new Promise((resolve) => {
    rl.question(`  Select [1-${agents.length}]: `, (ans) => {
      const idx = parseInt(ans.trim(), 10) - 1;
      if (idx >= 0 && idx < agents.length) {
        console.log(`\n  Switched to: ${GREEN}${agents[idx].name}${RST}\n`);
        resolve(agents[idx]);
      } else {
        console.log('  Cancelled.\n');
        resolve(currentAgent);
      }
    });
  });
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  let cfg: NclawConfig;
  try {
    cfg = resolveConfig();
  } catch (e) {
    if ((e as Error).message === 'NO_CONFIG') {
      try {
        cfg = await runSetupWizard(rl);
      } catch (setupErr) {
        console.error(`\n  Setup failed: ${(setupErr as Error).message}\n`);
        rl.close(); process.exit(1);
      }
    } else {
      throw e;
    }
  }

  process.stdout.write('  Connecting to server...');
  try {
    await checkConnection(cfg.url, cfg.token);
    process.stdout.write(' ok\n');
  } catch (e) {
    process.stdout.write('\n');
    console.error(`  ${(e as Error).message}`);
    rl.close(); process.exit(1);
  }

  let agents: RemoteAgent[] = [];
  try {
    const all = await listAgents(cfg.url, cfg.token);
    agents = all.filter(a => a.status === 'active');
  } catch { /* non-fatal — agent switching just won't work */ }

  let currentAgent: RemoteAgent =
    agents.find(a => a.name === (cfg.defaultAgent ?? 'Alfred')) ??
    agents[0] ??
    { id: '', name: 'Alfred', role: 'orchestrator', status: 'active' };

  let sessionId: string | undefined;

  printBanner(currentAgent.name, cfg.url);

  const prompt = (): void => {
    rl.question(`${DIM}›${RST} `, async (input) => {
      const message = input.trim();
      if (!message) { prompt(); return; }

      if (message === '/agent') {
        currentAgent = await switchAgent(rl, cfg, currentAgent);
        prompt(); return;
      }

      if (message === '/config') {
        try {
          cfg = await runSetupWizard(rl);
          sessionId = undefined;
        } catch (e) {
          console.error(`  Setup failed: ${(e as Error).message}\n`);
        }
        prompt(); return;
      }

      process.stdout.write(`\n${GREEN}${currentAgent.name}${RST} › `);
      try {
        await chat({
          url:       cfg.url,
          token:     cfg.token,
          message,
          sessionId,
          agentId:   currentAgent.id || undefined,
          context:   buildContext(),
          rl,
          onChunk:   (chunk) => process.stdout.write(chunk),
          onSession: (sid)   => { sessionId = sid; },
        });
        process.stdout.write('\n\n');
      } catch (e) {
        const msg = (e as Error).message;
        process.stdout.write('\n\n');
        if (msg === 'INVALID_TOKEN') {
          console.error('  Invalid token — run /config to update.\n');
        } else {
          console.error(`  Error: ${msg}\n`);
        }
      }

      prompt();
    });
  };

  rl.on('close', () => {
    console.log('\n  Goodbye.');
    process.exit(0);
  });

  prompt();
}

main().catch((err) => {
  console.error('Fatal:', (err as Error).message);
  process.exit(1);
});
```

- [ ] **Step 2: Type-check**

```bash
cd nclaw-cli && npm run typecheck
```

Expected: no errors.

- [ ] **Step 3: Build**

```bash
cd nclaw-cli && npm run build
```

Expected: `dist/` directory created with `index.js`.

- [ ] **Step 4: Smoke test the setup wizard (no server needed)**

```bash
cd /tmp && NEUROCLAW_URL="" NEUROCLAW_TOKEN="" node /path/to/nclaw-cli/dist/index.js
```

Expected: first-run wizard prompts for URL and token. Ctrl+C to exit.

- [ ] **Step 5: Commit**

```bash
git add nclaw-cli/src/index.ts
git commit -m "feat(nclaw-cli): add REPL entry point with first-run setup wizard"
```

---

## Task 7: Server — add toolRelay to chatStreamOpenAI

**Files:**
- Modify: `src/agent/alfred.ts`

The change is in two places:
1. `chatStreamOpenAI()` — add optional `toolRelay` param, intercept relay tools in the execution loop
2. `chatStream()` — add optional `toolRelay` param, pass it through to `chatStreamOpenAI`

Only `chatStreamOpenAI` gets relay support in v1; other providers (Anthropic, Codex, Gemini, OpenRouter) pass `toolRelay` as ignored for now.

- [ ] **Step 1: Define the ToolRelayFn type and add it to chatStreamOpenAI signature**

Find the `chatStreamOpenAI` function signature (around line 326). Add `toolRelay` as the last optional parameter:

```typescript
// Add this type near the top of the file, after the imports
export type ToolRelayFn = (toolCallId: string, tool: string, args: Record<string, unknown>) => Promise<string>;
```

Change the `chatStreamOpenAI` signature from:
```typescript
async function chatStreamOpenAI(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  attachments?: ChatImageAttachment[],
  extraSystemContext?: string,
  runId?: string,
  signal?: AbortSignal,
): Promise<void> {
```

To:
```typescript
async function chatStreamOpenAI(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  attachments?: ChatImageAttachment[],
  extraSystemContext?: string,
  runId?: string,
  signal?: AbortSignal,
  toolRelay?: ToolRelayFn,
): Promise<void> {
```

- [ ] **Step 2: Intercept relay tools in the execution loop**

Find the tool execution loop inside `chatStreamOpenAI` (around line 516-541). The current code:

```typescript
        let result: string;
        try {
          result = (await isComposioTool(tc.function.name, toolCtx))
            ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
            : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx);
        } catch (toolErr) {
```

Replace with:

```typescript
        const RELAY_TOOLS = new Set(['fs_read', 'fs_write', 'fs_list', 'bash_run']);
        let result: string;
        try {
          if (toolRelay && RELAY_TOOLS.has(tc.function.name)) {
            const args = (() => { try { return JSON.parse(tc.function.arguments) as Record<string, unknown>; } catch { return {}; } })();
            result = await toolRelay(tc.id, tc.function.name, args);
          } else {
            result = (await isComposioTool(tc.function.name, toolCtx))
              ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
              : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx);
          }
        } catch (toolErr) {
```

Note: Move the `RELAY_TOOLS` constant to module scope (outside the function) to avoid re-creating it on every tool call:

```typescript
const RELAY_TOOLS = new Set(['fs_read', 'fs_write', 'fs_list', 'bash_run']);
```

Place it just above the `chatStreamOpenAI` function definition.

- [ ] **Step 3: Add toolRelay to the public chatStream() signature**

Find the public `chatStream()` function (around line 1707). Add `toolRelay` as an optional last parameter:

```typescript
export async function chatStream(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  attachments?: ChatImageAttachment[],
  extraSystemContext?: string,
  runId?: string,
  signal?: AbortSignal,
  toolRelay?: ToolRelayFn,
): Promise<void> {
```

Then pass `toolRelay` through to `chatStreamOpenAI` at the end of the function body (the last `return` statement around line 1757):

```typescript
  return chatStreamOpenAI(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, signal, toolRelay);
```

Other provider paths (Anthropic, Codex, Gemini, OpenRouter, MCP) remain unchanged — `toolRelay` is silently ignored for those providers.

- [ ] **Step 4: Type-check the server**

```bash
npx tsc --noEmit
```

Expected: no errors. Existing callers of `chatStream()` and `chatStreamOpenAI()` are unaffected because `toolRelay` is optional.

- [ ] **Step 5: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(alfred): add optional toolRelay callback to chatStreamOpenAI for client-side tool execution"
```

---

## Task 8: Server — relay header detection + tool-result endpoint

**Files:**
- Modify: `src/dashboard/routes.ts`

Two additions:
1. A module-level pending resolver map (above the chat route)
2. Relay header detection in `POST /api/chat` + `toolRelay` callback creation
3. New `POST /api/chat/tool-result` endpoint (added right after the stop endpoint)

- [ ] **Step 1: Add the pending resolver map**

Find the `/api/chat` route handler (around line 3299). Just above it, add:

```typescript
// Holds pending tool-relay resolvers: key = `${sessionId}:${toolCallId}`
const pendingToolRelays = new Map<string, (result: string) => void>();
```

- [ ] **Step 2: Wire relay header detection into POST /api/chat**

Inside `POST /api/chat`, the current route reads request body including `message`, `sessionId`, `agentId`. After those variables are set, detect the relay header. Find where `sessionId` is established and `streamSSE` begins (around line 3420). Before the `return streamSSE(...)` call, add:

```typescript
    const toolRelayEnabled = c.req.header('x-tool-relay') === 'true';
```

Then inside the `streamSSE` callback, after `currentSession` and `sessionId` are finalized, create the relay callback. Find where `chatStream` is called for non-Alfred agents (around line 3511):

```typescript
              await chatStream(message, sessionId, async (chunk) => {
                finalText += chunk;
                await writeChunk(chunk);
              }, systemPrompt, agent.id, onMeta, nativeAttachments, extraSystemContext, dashboardRunId, signal);
```

Replace with:

```typescript
              const relayFn = toolRelayEnabled
                ? async (toolCallId: string, tool: string, args: Record<string, unknown>): Promise<string> => {
                    const relayKey = `${sessionId}:${toolCallId}`;
                    const relayPromise = new Promise<string>((resolve, reject) => {
                      pendingToolRelays.set(relayKey, resolve);
                      setTimeout(() => {
                        pendingToolRelays.delete(relayKey);
                        reject(new Error(`tool relay timeout: ${tool}`));
                      }, 30_000);
                    });
                    try {
                      await stream.writeSSE({
                        data: JSON.stringify({ type: 'tool_call', toolCallId, tool, args }),
                      });
                    } catch { /* client disconnected — timeout will fire */ }
                    return relayPromise;
                  }
                : undefined;

              await chatStream(message, sessionId, async (chunk) => {
                finalText += chunk;
                await writeChunk(chunk);
              }, systemPrompt, agent.id, onMeta, nativeAttachments, extraSystemContext, dashboardRunId, signal, relayFn);
```

Also add the import for `ToolRelayFn` at the top of routes.ts where alfred is imported:

```typescript
import { chatStream, orchestrateMultiAgent, resolveAgent, type MetaEvent, type ToolRelayFn } from '../agent/alfred';
```

- [ ] **Step 3: Add POST /api/chat/tool-result endpoint**

Find `app.post('/api/chat/stop', ...)` (around line 3536). Add the new endpoint right before it:

```typescript
  app.post('/api/chat/tool-result', async (c) => {
    const body = await c.req.json<{ toolCallId?: string; result?: string; sessionId?: string }>();
    const { toolCallId, result, sessionId } = body;
    if (!toolCallId || result === undefined || !sessionId) {
      return c.json({ ok: false, error: 'toolCallId, result, and sessionId are required' }, 400);
    }
    const relayKey = `${sessionId}:${toolCallId}`;
    const resolve  = pendingToolRelays.get(relayKey);
    if (!resolve) {
      return c.json({ ok: false, error: 'no pending relay for this toolCallId (may have timed out)' }, 404);
    }
    pendingToolRelays.delete(relayKey);
    resolve(result);
    return c.json({ ok: true });
  });
```

- [ ] **Step 4: Type-check the server**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat(routes): add x-tool-relay support and /api/chat/tool-result endpoint"
```

---

## Task 9: Integration smoke test

No automated test suite exists — use manual end-to-end verification.

- [ ] **Step 1: Start the NeuroClaw server**

```bash
npm run dashboard
```

Expected: server listening on port 3141.

- [ ] **Step 2: Build the standalone CLI**

```bash
cd nclaw-cli && npm run build
```

Expected: `dist/index.js` created.

- [ ] **Step 3: Verify first-run wizard**

```bash
cd /tmp/test-project && mkdir -p src && node /home/neuroclaw-v1/nclaw-cli/dist/index.js
```

Enter `http://localhost:3141` and the dashboard token when prompted. Expected: "Connecting... ok" and "Config saved to ~/.nclaw/config.json".

- [ ] **Step 4: Verify file write relay**

In the REPL, type:
```
Write a file called hello.txt with the content "Hello from nclaw"
```

Expected:
- Agent streams a response
- `fs_write` SSE event is received by CLI
- `hello.txt` is created in `/tmp/test-project/`
- `cat /tmp/test-project/hello.txt` → `Hello from nclaw`

- [ ] **Step 5: Verify bash confirm gate**

In the REPL, type:
```
Run "echo test" in the terminal
```

Expected: CLI shows `[bash] echo test` and prompts `Run? [y/N]`. Type `y` → agent sees `test` in stdout. Type `n` → agent sees `{"error": "user denied"}`.

- [ ] **Step 6: Verify /agent switching**

Type `/agent` in the REPL. Expected: numbered list of active agents from the server. Select one. Expected: "Switched to: [AgentName]" and next message routes to that agent.

- [ ] **Step 7: Verify /config re-runs wizard**

Type `/config` in the REPL. Expected: setup wizard prompts for URL and token again.

- [ ] **Step 8: Final commit**

```bash
git add -A
git commit -m "feat: nclaw standalone CLI complete — npm package with tool-call relay"
```

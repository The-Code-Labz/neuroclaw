# Provider Cleanup + Antigravity Integration — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove dead CLI providers (Gemini CLI, Kilo, Kimi CLI), add a new OAuth-REST Antigravity provider via Google's Unified Gateway, complete OpenCode CLI wiring so `provider='opencode'` agents work, and migrate stale agents in the DB.

**Architecture:** Phase 1 strips seven deprecated files and all consumer references in one clean pass. Phase 2 creates `src/providers/antigravity.ts` (OAuth token lifecycle + Gemini-style REST streaming) and wires it into alfred/heartbeat/catalog/dashboard. Phase 3 fills four OpenCode gaps. Phase 4 renames the skills exporter and adds the DB migration.

**Tech Stack:** TypeScript, Node.js native `fetch` (Node 18+), `toGeminiFunctionDeclarations` from `src/integrations/gemini-tools.ts`, `createStreamScrubber` from `src/broker/scrubber.ts`, `upsertSeen` pattern from `src/system/model-catalog.ts`.

**No test suite** — `npx tsc --noEmit` is the correctness gate after every task.

---

## PRE-REQ

### Task 1: Confirm Antigravity credentials file path and JSON structure

**Files:** external research only

> ⚠️ Hard pre-req. Do NOT write `getAntigravityToken()` until this task is done. The entire auth flow silently fails at startup if the path is wrong.

- [ ] **Step 1: Fetch opencode-antigravity-auth source to find credentials path**

```bash
curl -sL https://raw.githubusercontent.com/NoeFabris/opencode-antigravity-auth/main/docs/ANTIGRAVITY_API_SPEC.md | grep -i "credential\|token\|path\|\.config\|\.antigravity" | head -20
curl -sL https://raw.githubusercontent.com/shekohex/opencode-google-antigravity-auth/main/src/index.ts 2>/dev/null | grep -i "credential\|config\|path" | head -20
```

- [ ] **Step 2: Note the exact values**

Record:
1. Credentials file path (expected: `~/.config/antigravity/credentials.json`)
2. JSON field names (expected: `access_token`, `refresh_token`, `expiry`, `client_id`, `client_secret`, `token_type`)

If path or field names differ from expected, update `config.antigravity.credentialsPath` default (Task 7) and `AntigravityCredentials` interface (Task 8) before proceeding.

---

## PHASE 1 — REMOVE DEAD PROVIDERS

### Task 2: Strip dead-provider references from heartbeat, model-catalog, and broker

**Files:**
- Modify: `src/system/heartbeat.ts`
- Modify: `src/system/model-catalog.ts`
- Modify: `src/broker/bootstrap.ts`

- [ ] **Step 1: Update heartbeat.ts — skip block**

In `src/system/heartbeat.ts`, around line 373, find and remove:
```typescript
// DELETE:
if (agent.provider === 'gemini') {
  return record(agent, 'skipped', Date.now() - t0, undefined, 'gemini-cli backend (subscription quota)');
}
if (agent.provider === 'kilo' || agent.provider === 'kimi' || agent.provider === 'opencode') {
  return record(agent, 'skipped', Date.now() - t0, undefined, `${agent.provider}-cli backend (subscription quota)`);
}
```

Replace with (opencode stays skipped, kilo/kimi removed):
```typescript
if (agent.provider === 'opencode') {
  return record(agent, 'skipped', Date.now() - t0, undefined, 'opencode-cli backend (subscription quota)');
}
```

- [ ] **Step 2: Update heartbeat.ts — provider routing block**

Around line 390, remove the `gemini-api` ping case:
```typescript
// DELETE:
} else if (agent.provider === 'gemini-api') {
  result = await pingViaGemini(model);
```

Also remove the static import of `pingViaGemini` (and `probeGeminiCli`, `getGeminiCliQueueLength` if imported) from the top of heartbeat.ts.

- [ ] **Step 3: Update model-catalog.ts — MODEL_PROVIDERS and refresh dispatcher**

Line 15 — update array:
```typescript
// BEFORE:
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'gemini', 'gemini-api', 'openrouter', 'venice', 'ollama', 'kimi-api'] as const;

// AFTER:
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'openrouter', 'venice', 'ollama', 'kimi-api'] as const;
```

In `refreshCatalog()`, remove:
```typescript
// DELETE both lines:
if (provider === 'gemini')      return refreshGemini();
if (provider === 'gemini-api')  return refreshGeminiApi();
```

Remove static imports of `refreshGemini`, `refreshGeminiApi` (if any) from top of file. The `refreshGemini` and `refreshGeminiApi` function bodies can stay temporarily — they'll be deleted with their files.

- [ ] **Step 4: Update broker/bootstrap.ts — remove orphaned entries**

In `SECRET_REGISTRY`, delete the `GEMINI_API_KEY` entry:
```typescript
// DELETE:
{ brokerNames: ['SHARED_GEMINI_API_KEY', 'NEUROCLAW_GEMINI_API_KEY'], envVar: 'GEMINI_API_KEY' },
```

Also delete any `KILO_` and `KIMI_CLI_` entries (not `KIMI_API_KEY` — that stays).

Do NOT commit yet.

---

### Task 3: Remove dead-provider cases from dashboard/routes.ts

**Files:**
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Remove static imports for deleted providers**

At the top of `src/dashboard/routes.ts`, remove any imports of:
- `probeGeminiCli`, `getGeminiCliQueueLength`
- `probeKiloCli`, `getKiloCliQueueLength`
- `probeKimiCli`, `getKimiCliQueueLength`

- [ ] **Step 2: Remove geminiProbe call**

Around line 366, delete:
```typescript
// DELETE:
const geminiProbe = await probeGeminiCli().catch(err => ({ ok: false, version: null, error: (err as Error).message }));
```

- [ ] **Step 3: Remove gemini and gemini-api cases from buildProviderSummaries()**

Delete the two blocks (around lines 403–411):
```typescript
// DELETE the entire gemini block:
} else if (provider === 'gemini') {
  configured = !!geminiProbe.ok;
  queue = getGeminiCliQueueLength();
  model = geminiProbe.version ?? config.gemini.model ?? model;
  status = configured ? 'online' : rows.length > 0 ? 'warn' : 'offline';
  detail = geminiProbe.error ?? config.gemini.cliCommand;
// DELETE the entire gemini-api block:
} else if (provider === 'gemini-api') {
  configured = !!(config.geminiApi.apiKey.trim());
  model = config.geminiApi.model || model;
  status = configured ? 'online' : rows.length > 0 ? 'warn' : 'offline';
  detail = config.geminiApi.apiKey.trim() ? `api · ${config.geminiApi.model}` : 'GEMINI_API_KEY not set';
```

- [ ] **Step 4: Remove from providerName() and providerBackend()**

Delete:
```typescript
if (provider === 'gemini') return 'Gemini CLI';
if (provider === 'gemini-api') return 'Gemini API';
if (provider === 'gemini') return 'gemini-cli';
if (provider === 'gemini-api') return 'gemini-api';
```

Do NOT commit yet.

---

### Task 4: Remove deprecated config getters from config.ts

**Files:**
- Modify: `src/config.ts`

- [ ] **Step 1: Delete `get gemini()` block (lines 245–252)**

```typescript
// DELETE:
get gemini() {
  return {
    cliCommand:       process.env.GEMINI_CLI_COMMAND?.trim() || 'gemini',
    model:            process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-pro',
    timeoutMs:        parseInt(process.env.GEMINI_TIMEOUT_MS ?? '900000', 10),
    concurrencyLimit: parseInt(process.env.GEMINI_CONCURRENCY_LIMIT ?? '1', 10),
  };
},
```

- [ ] **Step 2: Delete `get geminiApi()` block (lines 253–259)**

```typescript
// DELETE:
get geminiApi() {
  return {
    apiKey:  process.env.GEMINI_API_KEY?.trim() ?? '',
    baseURL: process.env.GEMINI_BASE_URL?.trim() || 'https://generativelanguage.googleapis.com/v1beta/openai',
    model:   process.env.GEMINI_API_MODEL?.trim() || process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-pro',
  };
},
```

- [ ] **Step 3: Delete `get kilo()` block (lines 498–504)**

```typescript
// DELETE:
get kilo() {
  return {
    cliCommand:       process.env.KILO_CLI_COMMAND?.trim() || 'kilo',
    timeoutMs:        parseInt(process.env.KILO_TIMEOUT_MS ?? '900000', 10),
    concurrencyLimit: parseInt(process.env.KILO_CONCURRENCY_LIMIT ?? '1', 10),
  };
},
```

- [ ] **Step 4: Delete `get kimi()` CLI block (lines 505–511) — keep `get kimiApi()`**

```typescript
// DELETE:
get kimi() {
  return {
    cliCommand:       process.env.KIMI_CLI_COMMAND?.trim() || 'kimi',
    timeoutMs:        parseInt(process.env.KIMI_TIMEOUT_MS ?? '900000', 10),
    concurrencyLimit: parseInt(process.env.KIMI_CONCURRENCY_LIMIT ?? '1', 10),
  };
},
```

Do NOT commit yet.

---

### Task 5: Delete deprecated provider files + verify clean tsc

**Files:**
- Delete: 7 files

- [ ] **Step 1: Delete the files**

```bash
cd /home/neuroclaw-v1
git rm src/providers/gemini-cli.ts
git rm src/system/gemini-config-writer.ts
git rm src/agent/gemini-client.ts
git rm src/providers/kilo-cli.ts
git rm src/system/kilo-config-writer.ts
git rm src/providers/kimi-cli.ts
git rm src/system/kimi-config-writer.ts
```

- [ ] **Step 2: Hunt for any remaining imports of deleted files**

```bash
grep -r "gemini-cli\|kilo-cli\|kimi-cli\|gemini-client\|gemini-config-writer\|kilo-config-writer\|kimi-config-writer" \
  /home/neuroclaw-v1/src --include="*.ts" -l
```

Remove any found import lines.

- [ ] **Step 3: Run tsc — must be zero errors**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: zero errors. Fix any remaining issues before committing.

- [ ] **Step 4: Commit the full removal**

```bash
git add src/system/heartbeat.ts src/system/model-catalog.ts src/broker/bootstrap.ts \
        src/dashboard/routes.ts src/config.ts
git commit -m "feat: remove dead CLI providers — gemini-cli, kilo, kimi-cli

- Delete 7 files: gemini-cli, gemini-client, gemini-config-writer,
  kilo-cli, kilo-config-writer, kimi-cli, kimi-config-writer
- Remove all consumer references (heartbeat, model-catalog, routes, broker, config)
- MODEL_PROVIDERS: removed gemini + gemini-api entries
- heartbeat: removed gemini/kilo/kimi from skip block"
```

---

### Task 6: Remove deprecated env vars from .env.example

**Files:**
- Modify: `.env.example`

- [ ] **Step 1: Delete deprecated variable blocks**

Find and delete each of these lines/blocks in `.env.example`:

```
# Delete GEMINI CLI block:
GEMINI_CLI_COMMAND=
GEMINI_MODEL=
GEMINI_TIMEOUT_MS=
GEMINI_CONCURRENCY_LIMIT=

# Delete GEMINI API lines (NOT GEMINI_LIVE_* — those stay):
GEMINI_API_KEY=
GEMINI_BASE_URL=
GEMINI_API_MODEL=

# Delete KILO block:
KILO_CLI_COMMAND=
KILO_TIMEOUT_MS=
KILO_CONCURRENCY_LIMIT=

# Delete KIMI CLI block (NOT KIMI_API_* — those stay):
KIMI_CLI_COMMAND=
KIMI_TIMEOUT_MS=
KIMI_CONCURRENCY_LIMIT=
```

Keep: `GEMINI_LIVE_*`, `KIMI_API_KEY`, `KIMI_API_BASE_URL`, `KIMI_API_MODEL`.

- [ ] **Step 2: Commit**

```bash
git add .env.example
git commit -m "chore: remove deprecated env vars (gemini-cli, kilo, kimi-cli)"
```

---

## PHASE 2 — ANTIGRAVITY PROVIDER

### Task 7: Add config.antigravity getter and env vars

**Files:**
- Modify: `src/config.ts`
- Modify: `.env.example`

- [ ] **Step 1: Add getter to config.ts**

After the `get opencode()` block (after line 526), add:

```typescript
get antigravity() {
  return {
    credentialsPath:  process.env.ANTIGRAVITY_CREDENTIALS_PATH?.trim() || '',
    apiEndpoint:      process.env.ANTIGRAVITY_API_ENDPOINT?.trim() || 'https://cloudcode-pa.googleapis.com',
    model:            process.env.ANTIGRAVITY_MODEL?.trim() || 'gemini-3-pro-low',
    timeoutMs:        parseInt(process.env.ANTIGRAVITY_TIMEOUT_MS ?? '900000', 10),
    concurrencyLimit: parseInt(process.env.ANTIGRAVITY_CONCURRENCY_LIMIT ?? '3', 10),
  };
},
```

- [ ] **Step 2: Add to .env.example**

Add after the OpenCode section:

```
# ANTIGRAVITY (Google Unified Gateway — multi-model via OAuth subscription)
# Run "antigravity auth login" once; NeuroClaw self-refreshes from then on.
ANTIGRAVITY_CREDENTIALS_PATH=    # default: ~/.config/antigravity/credentials.json
ANTIGRAVITY_API_ENDPOINT=https://cloudcode-pa.googleapis.com
ANTIGRAVITY_MODEL=gemini-3-pro-low
ANTIGRAVITY_TIMEOUT_MS=900000
ANTIGRAVITY_CONCURRENCY_LIMIT=3
```

- [ ] **Step 3: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 4: Commit**

```bash
git add src/config.ts .env.example
git commit -m "feat(antigravity): add config.antigravity getter and env vars"
```

---

### Task 8: Create src/providers/antigravity.ts

**Files:**
- Create: `src/providers/antigravity.ts`

> Update `AntigravityCredentials` field names if Task 1 revealed a different JSON structure.

- [ ] **Step 1: Create the file**

Create `/home/neuroclaw-v1/src/providers/antigravity.ts`:

```typescript
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import type { ChatCompletionTool } from 'openai/resources';
import { config } from '../config';
import { toGeminiFunctionDeclarations } from '../integrations/gemini-tools';
import { createStreamScrubber } from '../broker/scrubber';
import { getResolvedSecrets } from '../broker/bootstrap';

// ── Error types ──────────────────────────────────────────────────────────────

export class AntigravityAuthError extends Error {
  constructor(m = 'run "antigravity auth login" to authenticate') {
    super(m); this.name = 'AntigravityAuthError';
  }
}

export class AntigravityRateLimitError extends Error {
  constructor(m = 'Antigravity rate limit exceeded') {
    super(m); this.name = 'AntigravityRateLimitError';
  }
}

// ── Credentials — update field names if Task 1 shows different structure ─────

interface AntigravityCredentials {
  access_token:  string;
  refresh_token: string;
  expiry:        string;   // ISO 8601
  client_id:     string;
  client_secret: string;
  token_type:    string;
}

interface TokenCache { accessToken: string; expiresAt: number }
let _tokenCache: TokenCache | null = null;

function resolveCredentialsPath(): string {
  const envPath = config.antigravity.credentialsPath;
  if (envPath) return envPath;
  return join(homedir(), '.config', 'antigravity', 'credentials.json');
}

async function readCredentials(): Promise<AntigravityCredentials> {
  try {
    const raw = await readFile(resolveCredentialsPath(), 'utf-8');
    return JSON.parse(raw) as AntigravityCredentials;
  } catch {
    throw new AntigravityAuthError();
  }
}

async function doRefresh(creds: AntigravityCredentials): Promise<string> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'refresh_token',
      refresh_token: creds.refresh_token,
      client_id:     creds.client_id,
      client_secret: creds.client_secret,
    }),
  });
  if (res.status === 400 || res.status === 401) {
    throw new AntigravityAuthError('Refresh token revoked — run "antigravity auth login"');
  }
  if (!res.ok) throw new Error(`Token refresh failed: HTTP ${res.status}`);
  const data = (await res.json()) as { access_token: string; expires_in: number };
  _tokenCache = { accessToken: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
  return data.access_token;
}

export async function getAntigravityToken(): Promise<string> {
  if (_tokenCache && Date.now() < _tokenCache.expiresAt) return _tokenCache.accessToken;
  const creds = await readCredentials();
  const diskExpiry = new Date(creds.expiry).getTime() - 60_000;
  if (diskExpiry > Date.now()) {
    _tokenCache = { accessToken: creds.access_token, expiresAt: diskExpiry };
    return creds.access_token;
  }
  return doRefresh(creds);
}

// ── Concurrency queue ────────────────────────────────────────────────────────

const _queue: Array<() => void> = [];
let _active = 0;
function acquire(): Promise<void> {
  return new Promise(resolve => {
    if (_active < config.antigravity.concurrencyLimit) { _active++; resolve(); return; }
    _queue.push(() => { _active++; resolve(); });
  });
}
function release(): void {
  _active--;
  const next = _queue.shift();
  if (next) next();
}
export function getAntigravityQueueLength(): number { return _queue.length; }

// ── Types ────────────────────────────────────────────────────────────────────

export interface AntigravityUsage {
  input_tokens?:  number;
  output_tokens?: number;
}

export interface AntigravityOptions {
  prompt:        string;
  systemPrompt?: string;
  model?:        string;
  tools?:        ChatCompletionTool[];
  agentId?:      string | null;
  sessionId?:    string | null;
  runId?:        string | null;
  onUsage?:      (u: AntigravityUsage) => void;
}

interface GeminiStreamChunk {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { code: number; message: string };
}

// ── Stream ───────────────────────────────────────────────────────────────────

export async function* streamAntigravityChat(opts: AntigravityOptions): AsyncGenerator<string, void, void> {
  await acquire();
  const secrets = getResolvedSecrets(opts.agentId ?? null);
  const scrubber = createStreamScrubber(secrets);
  try {
    const token    = await getAntigravityToken();
    const model    = opts.model ?? config.antigravity.model;
    const endpoint = `${config.antigravity.apiEndpoint}/v1internal:streamGenerateContent?alt=sse`;

    const body: Record<string, unknown> = {
      model,
      contents: [{ role: 'user', parts: [{ text: opts.prompt }] }],
    };
    if (opts.systemPrompt) {
      body.systemInstruction = { parts: [{ text: opts.systemPrompt }] };
    }
    if (opts.tools?.length) {
      // ⚠️ Verify in testing that the gateway translates FunctionDeclaration format
      // for Claude and GPT-OSS models. If not, add model-conditional serialization here.
      body.tools = [{ functionDeclarations: toGeminiFunctionDeclarations(opts.tools as Parameters<typeof toGeminiFunctionDeclarations>[0]) }];
    }

    const res = await fetch(endpoint, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(config.antigravity.timeoutMs),
    });

    if (res.status === 401) throw new AntigravityAuthError();
    if (res.status === 429) throw new AntigravityRateLimitError();
    if (!res.ok) { const t = await res.text().catch(() => ''); throw new Error(`Antigravity ${res.status}: ${t}`); }

    const reader  = res.body!.getReader();
    const decoder = new TextDecoder();
    let   buf     = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const json = line.slice(6).trim();
        if (!json || json === '[DONE]') continue;
        let chunk: GeminiStreamChunk;
        try { chunk = JSON.parse(json); } catch { continue; }
        if (chunk.error) {
          if (chunk.error.code === 401) throw new AntigravityAuthError();
          if (chunk.error.code === 429) throw new AntigravityRateLimitError();
          throw new Error(`Antigravity stream error: ${chunk.error.message}`);
        }
        const text = chunk.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) yield scrubber.push(text);
        if (chunk.usageMetadata) {
          opts.onUsage?.({ input_tokens: chunk.usageMetadata.promptTokenCount, output_tokens: chunk.usageMetadata.candidatesTokenCount });
        }
      }
    }
  } finally {
    release();
  }
}

// ── Probe ────────────────────────────────────────────────────────────────────

export interface AntigravityProbeResult { ok: boolean; model: string | null; error?: string }

export async function probeAntigravity(): Promise<AntigravityProbeResult> {
  const model = config.antigravity.model;
  try {
    const token = await getAntigravityToken();
    const res = await fetch(`${config.antigravity.apiEndpoint}/v1internal:generateContent`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify({ model, contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
      signal:  AbortSignal.timeout(10_000),
    });
    if (res.status === 401) return { ok: false, model, error: 'auth error — run "antigravity auth login"' };
    if (!res.ok)            return { ok: false, model, error: `HTTP ${res.status}` };
    return { ok: true, model };
  } catch (err) {
    if (err instanceof AntigravityAuthError) return { ok: false, model, error: err.message };
    return { ok: false, model: null, error: (err as Error).message };
  }
}

// ── Model list (hardcoded — gateway has no public /models endpoint) ───────────

export const ANTIGRAVITY_MODELS = [
  'gemini-3-pro-high',
  'gemini-3-pro-low',
  'claude-sonnet-4-6',
  'claude-opus-4-6-thinking',
  'gpt-oss-120b-medium',
] as const;
```

- [ ] **Step 2: Check getResolvedSecrets import**

```bash
grep "getResolvedSecrets\|export.*resolvedSecrets\|resolveSecrets" /home/neuroclaw-v1/src/broker/bootstrap.ts | head -5
```

If `getResolvedSecrets` doesn't exist, look at how `opencode-cli.ts` gets its `sub.resolved` secrets object and use the same call. Replace `getResolvedSecrets(opts.agentId ?? null)` with the correct pattern.

- [ ] **Step 3: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Fix type errors. Most common: `ChatCompletionTool` vs `OpenAITool` mismatch — if `toGeminiFunctionDeclarations` requires `OpenAITool[]`, cast: `opts.tools as any`.

- [ ] **Step 4: Commit**

```bash
git add src/providers/antigravity.ts
git commit -m "feat(antigravity): OAuth token lifecycle + Gemini-style REST streaming provider"
```

---

### Task 9: Create src/system/antigravity-config-writer.ts

**Files:**
- Create: `src/system/antigravity-config-writer.ts`

- [ ] **Step 1: Check opencode-config-writer.ts for the export pattern**

```bash
grep "^export" /home/neuroclaw-v1/src/system/opencode-config-writer.ts
```

- [ ] **Step 2: Create the file** (JSON format, mirrors opencode pattern)

Create `/home/neuroclaw-v1/src/system/antigravity-config-writer.ts`:

```typescript
import { readFile, writeFile, mkdir } from 'fs/promises';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { config } from '../config';
import { getConfig } from '../db';

function resolveConfigDir(): string {
  const p = config.antigravity.credentialsPath;
  return p ? dirname(p) : join(homedir(), '.config', 'antigravity');
}

function mcpConfigPath(): string { return join(resolveConfigDir(), 'mcp.json'); }

interface McpEntry { command: string; args?: string[]; env?: Record<string, string> }
interface McpConfig { mcpServers: Record<string, McpEntry> }

async function readMcpConfig(): Promise<McpConfig> {
  try { return JSON.parse(await readFile(mcpConfigPath(), 'utf-8')) as McpConfig; }
  catch { return { mcpServers: {} }; }
}

async function writeMcpConfig(cfg: McpConfig): Promise<void> {
  const p = mcpConfigPath();
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(cfg, null, 2) + '\n', 'utf-8');
}

export async function ensureAntigravityMcpRegistered(): Promise<void> {
  try {
    const token = getConfig('DASHBOARD_TOKEN') ?? process.env.DASHBOARD_TOKEN ?? '';
    const port  = process.env.DASHBOARD_PORT ?? '3141';
    const cfg   = await readMcpConfig();
    cfg.mcpServers['neuroclaw'] = {
      command: 'node',
      args:    [`http://127.0.0.1:${port}/mcp`],
      env:     { 'x-dashboard-token': token },
    };
    await writeMcpConfig(cfg);
  } catch { /* non-fatal */ }
}

export async function isAntigravityConfigAvailable(): Promise<boolean> {
  try { await readFile(join(resolveConfigDir(), 'credentials.json'), 'utf-8'); return true; }
  catch { return false; }
}
```

> **Note:** The MCP server registration format for Antigravity CLI is unconfirmed. Verify from CLI docs and adjust `cfg.mcpServers['neuroclaw']` shape accordingly. This is non-fatal (`catch {}`) so wrong format won't break startup.

- [ ] **Step 3: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 4: Commit**

```bash
git add src/system/antigravity-config-writer.ts
git commit -m "feat(antigravity): add MCP config writer"
```

---

### Task 10: Wire Antigravity into alfred.ts

**Files:**
- Modify: `src/agent/alfred.ts`

- [ ] **Step 1: Add import**

At the top of `src/agent/alfred.ts`, add with the other CLI provider imports:

```typescript
import {
  streamAntigravityChat,
  AntigravityAuthError,
  AntigravityRateLimitError,
} from '../providers/antigravity';
```

Also add to config import (if not already present): `config` from `'../config'`.

- [ ] **Step 2: Add chatStreamAntigravity function**

Add the following function before `chatStream()` (copy the structure of `chatStreamCodexCli` exactly — same history, compaction, and prompt-building calls):

```typescript
async function chatStreamAntigravity(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  _onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
): Promise<void> {
  const ownsRun     = !runId;
  const activeRunId = runId ?? startRun({ origin: 'chat', sessionId, initiatingAgentId: agentId, userMessage });
  const history     = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  if (agentRecord) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);

  const skillsBlock = renderSkillsForAgent({ agentSkills: agentRecord?.skills, agentId, sessionId, tier: agentRecord?.model_tier });
  if (skillsBlock) activeSystemPrompt += skillsBlock;
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

  const model      = agentRecord?.model || config.antigravity.model;
  const trace      = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);
  const generation = trace?.generation({ name: 'antigravity-completion', model, input: { systemPrompt: finalSystemPrompt, prompt: userMessage }, startTime: new Date() });

  let textAccum = '', realInputTokens: number | null = null, realOutputTokens: number | null = null;

  try {
    for await (const chunk of streamAntigravityChat({
      prompt: userMessage, systemPrompt: finalSystemPrompt, model, agentId, sessionId,
      onUsage: (u) => {
        if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
        if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
      },
    })) { await onChunk(chunk); textAccum += chunk; }
  } catch (err) {
    generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
    if (err instanceof AntigravityAuthError)    logger.error('Antigravity auth failed — run "antigravity auth login"');
    else if (err instanceof AntigravityRateLimitError) logger.warn('Antigravity rate-limited');
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
    throw err;
  }

  history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { inputTokens: realInputTokens, outputTokens: realOutputTokens ?? estimateTokens(textAccum) } });
  if (ownsRun) endRun(activeRunId, { status: 'done' });
  logSpend({ agentId: agentId ?? null, model, inputTokens: realInputTokens ?? 0, outputTokens: realOutputTokens ?? estimateTokens(textAccum) });
}
```

- [ ] **Step 3: Add routing case and rejection guard to chatStream()**

In `chatStream()`, update the provider dispatcher (around line 1519). Add the rejection guard and antigravity case:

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
  suppressUserMessage?: boolean,
): Promise<void> {
  const agentRecord = agentId ? getAgentById(agentId) : undefined;

  // Reject stale agents on removed providers — don't silently fall through to OpenAI
  const DEPRECATED_PROVIDERS = ['gemini', 'gemini-api', 'kilo', 'kimi'] as const;
  if (agentRecord?.provider && (DEPRECATED_PROVIDERS as readonly string[]).includes(agentRecord.provider)) {
    throw new Error(`Provider '${agentRecord.provider}' has been removed. Re-assign this agent to a supported provider (e.g. 'antigravity').`);
  }

  if (agentRecord?.provider === 'anthropic') {
    return chatStreamAnthropic(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }
  if (agentRecord?.provider === 'codex') {
    return chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }
  if (agentRecord?.provider === 'antigravity') {
    return chatStreamAntigravity(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
  }
  if (agentRecord?.provider === 'mcp') {
    return chatStreamMcp(userMessage, sessionId, onChunk, agentRecord, onMeta, runId, signal);
  }
  return chatStreamOpenAI(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, attachments, extraSystemContext, runId, suppressUserMessage);
}
```

- [ ] **Step 4: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 5: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(antigravity): wire into agent dispatcher with rejection guard for deprecated providers"
```

---

### Task 11: Wire Antigravity into heartbeat.ts and model-catalog.ts

**Files:**
- Modify: `src/system/heartbeat.ts`
- Modify: `src/system/model-catalog.ts`

- [ ] **Step 1: Add Antigravity heartbeat handler to heartbeat.ts**

Add import at top of `src/system/heartbeat.ts`:
```typescript
import { probeAntigravity } from '../providers/antigravity';
```

In the provider routing block (after the `kimi-api` case, around line 391), add:
```typescript
} else if (agent.provider === 'antigravity') {
  const probe = await probeAntigravity();
  result = probe.ok ? { ok: true } : { ok: false, reason: probe.error ?? 'probe failed' };
```

- [ ] **Step 2: Add Antigravity to model-catalog.ts**

Update `MODEL_PROVIDERS` (add `antigravity`):
```typescript
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'antigravity', 'openrouter', 'venice', 'ollama', 'kimi-api'] as const;
```

Add `refreshAntigravity()` before `refreshCatalog()`:
```typescript
async function refreshAntigravity(): Promise<{ added: number; updated: number; missing: number }> {
  const probe = await probeAntigravity();
  if (!probe.ok) return { added: 0, updated: 0, missing: ANTIGRAVITY_MODELS.length };
  return upsertSeen('antigravity', [...ANTIGRAVITY_MODELS], false);
}
```

Add import at top of model-catalog.ts:
```typescript
import { probeAntigravity, ANTIGRAVITY_MODELS } from '../providers/antigravity';
```

Add to `refreshCatalog()`:
```typescript
if (provider === 'antigravity') return refreshAntigravity();
```

- [ ] **Step 3: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 4: Commit**

```bash
git add src/system/heartbeat.ts src/system/model-catalog.ts
git commit -m "feat(antigravity): wire into heartbeat and model catalog"
```

---

### Task 12: Wire Antigravity into dashboard/routes.ts

**Files:**
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Add imports**

```typescript
import { probeAntigravity, getAntigravityQueueLength } from '../providers/antigravity';
```

- [ ] **Step 2: Add probe call in buildProviderSummaries()**

After the existing probe calls (around line 366):
```typescript
const antigravityProbe = await probeAntigravity().catch(err => ({ ok: false, model: null, error: (err as Error).message }));
```

- [ ] **Step 3: Add provider case**

After the `codex` case:
```typescript
} else if (provider === 'antigravity') {
  configured = !!antigravityProbe.ok;
  queue      = getAntigravityQueueLength();
  model      = antigravityProbe.model ?? config.antigravity.model;
  status     = configured ? 'online' : rows.length > 0 ? 'warn' : 'offline';
  detail     = antigravityProbe.ok
    ? `${config.antigravity.apiEndpoint} · ${model}`
    : (antigravityProbe.error ?? 'run "antigravity auth login"');
```

- [ ] **Step 4: Add to providerName() and providerBackend()**

```typescript
// In providerName():
if (provider === 'antigravity') return 'Antigravity';

// In providerBackend():
if (provider === 'antigravity') return 'Google Unified Gateway';
```

- [ ] **Step 5: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat(antigravity): add to dashboard provider summaries"
```

---

## PHASE 3 — COMPLETE OPENCODE WIRING

### Task 13: Add chatStreamOpencodeCli to alfred.ts

**Files:**
- Modify: `src/agent/alfred.ts`

- [ ] **Step 1: Add import**

```typescript
import {
  streamOpencodeCliChat,
  OpencodeCliAuthError,
  OpencodeCliRateLimitError,
} from '../providers/opencode-cli';
```

- [ ] **Step 2: Add chatStreamOpencodeCli function**

Add before `chatStream()` — this is a direct copy of `chatStreamCodexCli` with Codex→Opencode substitutions:

```typescript
async function chatStreamOpencodeCli(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  _onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
): Promise<void> {
  const ownsRun     = !runId;
  const activeRunId = runId ?? startRun({ origin: 'chat', sessionId, initiatingAgentId: agentId, userMessage });
  const history     = getOrCreateAnthropicHistory(sessionId, agentId);
  const agentRecord = agentId ? getAgentById(agentId) : undefined;
  await compactAnthropic(history, userMessage, agentId, agentRecord?.name, sessionId);
  if (!suppressUserMessage) {
    saveMessage(sessionId, 'user', userMessage);
    logAnalytics('message_sent', { role: 'user', length: userMessage.length }, sessionId);
  }

  const allAgents = getAllAgents();
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
  if (agentRecord) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);
  const skillsBlock = renderSkillsForAgent({ agentSkills: agentRecord?.skills, agentId, sessionId, tier: agentRecord?.model_tier });
  if (skillsBlock) activeSystemPrompt += skillsBlock;
  const memoryBlock = await buildMemoryContextBlock({ query: userMessage, agentId });
  if (memoryBlock) activeSystemPrompt += memoryBlock;
  const secretsBlock = await buildSecretsBlock(agentId ?? null);
  if (secretsBlock) activeSystemPrompt += secretsBlock;
  if (extraSystemContext) activeSystemPrompt += extraSystemContext;

  const priorHistoryText = flattenAnthropicHistoryAsText(history);
  const finalSystemPrompt = priorHistoryText
    ? `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`
    : activeSystemPrompt;

  const model      = agentRecord?.model || 'opencode-latest';
  const trace      = createChatTrace(sessionId, agentId, agentRecord?.name, userMessage);
  const generation = trace?.generation({ name: 'opencode-cli-completion', model, input: { systemPrompt: finalSystemPrompt, prompt: userMessage }, startTime: new Date() });

  let textAccum = '', realInputTokens: number | null = null, realOutputTokens: number | null = null;

  try {
    for await (const chunk of streamOpencodeCliChat({
      prompt: userMessage, systemPrompt: finalSystemPrompt, model, agentId, sessionId,
      onUsage: (u) => {
        if (typeof u.input_tokens  === 'number') realInputTokens  = u.input_tokens;
        if (typeof u.output_tokens === 'number') realOutputTokens = u.output_tokens;
      },
    })) { await onChunk(chunk); textAccum += chunk; }
  } catch (err) {
    generation?.end({ output: '[error]', metadata: { error: (err as Error).message } });
    if (err instanceof OpencodeCliAuthError)    logger.error('OpenCode CLI auth failed — run `opencode login`');
    else if (err instanceof OpencodeCliRateLimitError) logger.warn('OpenCode CLI rate-limited');
    if (ownsRun) endRun(activeRunId, { status: 'error', error_text: (err as Error).message });
    throw err;
  }

  history.push({ role: 'user', content: userMessage });
  history.push({ role: 'assistant', content: textAccum });
  saveMessage(sessionId, 'assistant', textAccum, agentId);
  logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId }, sessionId);
  generation?.end({ output: textAccum, metadata: { inputTokens: realInputTokens, outputTokens: realOutputTokens ?? estimateTokens(textAccum) } });
  if (ownsRun) endRun(activeRunId, { status: 'done' });
  logSpend({ agentId: agentId ?? null, model, inputTokens: realInputTokens ?? 0, outputTokens: realOutputTokens ?? estimateTokens(textAccum) });
}
```

- [ ] **Step 3: Add opencode routing case to chatStream()**

After the `antigravity` case and before `mcp`:
```typescript
if (agentRecord?.provider === 'opencode') {
  return chatStreamOpencodeCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);
}
```

- [ ] **Step 4: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 5: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(opencode): add chatStreamOpencodeCli routing to agent dispatcher"
```

---

### Task 14: Wire OpenCode into model-catalog, broker, and dashboard

**Files:**
- Modify: `src/system/model-catalog.ts`
- Modify: `src/broker/bootstrap.ts`
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Add OpenCode to model-catalog.ts**

Update `MODEL_PROVIDERS`:
```typescript
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'antigravity', 'opencode', 'openrouter', 'venice', 'ollama', 'kimi-api'] as const;
```

Add `refreshOpencode()` (uses dynamic import to avoid circular deps):
```typescript
const OPENCODE_MODELS = ['claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gemini-3-pro', 'o3-mini'] as const;

async function refreshOpencode(): Promise<{ added: number; updated: number; missing: number }> {
  const { probeOpencodeCli } = await import('../providers/opencode-cli');
  const probe = await probeOpencodeCli();
  if (!probe.ok) return { added: 0, updated: 0, missing: OPENCODE_MODELS.length };
  return upsertSeen('opencode', [...OPENCODE_MODELS], true /* subscription */);
}
```

Add to `refreshCatalog()`:
```typescript
if (provider === 'opencode') return refreshOpencode();
```

- [ ] **Step 2: Add OpenCode to broker/bootstrap.ts**

In `SECRET_REGISTRY`:
```typescript
{ brokerNames: ['SHARED_OPENCODE_CLI_KEY', 'NEUROCLAW_OPENCODE_CLI_KEY'], envVar: 'OPENCODE_CLI_KEY' },
```

- [ ] **Step 3: Add OpenCode to dashboard/routes.ts**

Add imports:
```typescript
import { probeOpencodeCli, getOpencodeCliQueueLength } from '../providers/opencode-cli';
```

Add probe call after antigravityProbe:
```typescript
const opencodeProbe = await probeOpencodeCli().catch(err => ({ ok: false, binaryPath: null, version: null, error: (err as Error).message }));
```

Add provider case after antigravity:
```typescript
} else if (provider === 'opencode') {
  configured = !!opencodeProbe.ok;
  queue      = getOpencodeCliQueueLength();
  model      = opencodeProbe.version ?? model;
  status     = configured ? 'online' : rows.length > 0 ? 'warn' : 'offline';
  detail     = opencodeProbe.ok ? (opencodeProbe.binaryPath ?? 'opencode') : (opencodeProbe.error ?? 'opencode binary not found');
```

Add to `providerName()`: `if (provider === 'opencode') return 'OpenCode CLI';`
Add to `providerBackend()`: `if (provider === 'opencode') return 'opencode-cli';`

- [ ] **Step 4: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 5: Commit**

```bash
git add src/system/model-catalog.ts src/broker/bootstrap.ts src/dashboard/routes.ts
git commit -m "feat(opencode): complete wiring — model catalog, broker registry, dashboard"
```

---

## PHASE 4 — FINAL CLEANUP

### Task 15: Rename skills exporter gemini.ts → antigravity.ts

**Files:**
- Delete: `src/skills/exporters/gemini.ts`
- Create: `src/skills/exporters/antigravity.ts`

- [ ] **Step 1: Find all importers**

```bash
grep -r "exporters/gemini\|from.*gemini" /home/neuroclaw-v1/src/skills --include="*.ts" -l
```

- [ ] **Step 2: Copy and update the file**

```bash
cp /home/neuroclaw-v1/src/skills/exporters/gemini.ts \
   /home/neuroclaw-v1/src/skills/exporters/antigravity.ts
```

Edit `src/skills/exporters/antigravity.ts` — make these replacements throughout:
- `.gemini/skills/` → `.config/antigravity/skills/`
- `GEMINI.md` → `ANTIGRAVITY.md`
- `GEMINI.local.md` → `ANTIGRAVITY.local.md`
- binary check `'gemini'` → `'antigravity'`
- `exportGeminiSkills` → `exportAntigravitySkills`
- `isGeminiSkillExportAvailable` → `isAntigravitySkillExportAvailable`

- [ ] **Step 3: Update importers**

For each file found in Step 1, update the import path and function names:
```typescript
// BEFORE:
import { exportGeminiSkills, isGeminiSkillExportAvailable } from './gemini';
// AFTER:
import { exportAntigravitySkills, isAntigravitySkillExportAvailable } from './antigravity';
```

- [ ] **Step 4: Delete old file and run tsc**

```bash
git rm src/skills/exporters/gemini.ts
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 5: Commit**

```bash
git add src/skills/exporters/antigravity.ts
git commit -m "feat(antigravity): rename skills exporter gemini → antigravity"
```

---

### Task 16: Add migrateDeprecatedProviders() to db.ts

**Files:**
- Modify: `src/db.ts`

> **Rollout order:** Code deploys first (Task 10's rejection guard is live). Then server restarts. `initDb()` runs `migrateDeprecatedProviders()` automatically. Window where agents return errors = server restart time only.

- [ ] **Step 1: Add the migration function**

In `src/db.ts`, add after `runMigrations()`:

```typescript
function migrateDeprecatedProviders(database: Database.Database): void {
  const stale = (database.prepare(
    "SELECT COUNT(*) as n FROM agents WHERE provider IN ('gemini', 'gemini-api', 'kilo', 'kimi')"
  ).get() as { n: number }).n;
  if (stale === 0) return;

  database.prepare(
    "UPDATE agents SET provider = 'antigravity' WHERE provider IN ('gemini', 'gemini-api')"
  ).run();

  database.prepare(
    "UPDATE agents SET status = 'inactive' WHERE provider IN ('kilo', 'kimi') AND status = 'active'"
  ).run();

  console.log(`[db] migrateDeprecatedProviders: migrated ${stale} agent(s)`);
}
```

- [ ] **Step 2: Call it from initDb()**

Find the `initDb()` function. After the `runMigrations(db)` call, add:
```typescript
migrateDeprecatedProviders(db);
```

- [ ] **Step 3: Run tsc**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

- [ ] **Step 4: Commit**

```bash
git add src/db.ts
git commit -m "feat(db): add migrateDeprecatedProviders — reassign gemini/gemini-api → antigravity at startup"
```

---

### Task 17: Final verification

**Files:** verification only

- [ ] **Step 1: Full tsc — zero errors**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: zero errors.

- [ ] **Step 2: No dead provider strings remain**

```bash
grep -r "provider.*['\"]gemini['\"\s]\|provider.*['\"]kilo['\"\s]\|provider.*['\"]kimi['\"\s]\|config\.gemini\b\|config\.kilo\b\|config\.kimi\b" \
  /home/neuroclaw-v1/src --include="*.ts" \
  | grep -v "kimi-api\|kimi_api\|gemini-tools\|discord-voice-gemini\|gemini_live\|GEMINI_LIVE\|DEPRECATED_PROVIDERS"
```

Expected: zero matches.

- [ ] **Step 3: New providers in MODEL_PROVIDERS**

```bash
grep "MODEL_PROVIDERS" /home/neuroclaw-v1/src/system/model-catalog.ts
```

Expected: `['voidai', 'anthropic', 'codex', 'antigravity', 'opencode', 'openrouter', 'venice', 'ollama', 'kimi-api']`

- [ ] **Step 4: Routing guard present**

```bash
grep "DEPRECATED_PROVIDERS" /home/neuroclaw-v1/src/agent/alfred.ts
```

Expected: finds the array declaration and the `.includes()` check.

- [ ] **Step 5: Commit cleanup if needed**

```bash
git add -A && git commit -m "chore: final cleanup — remove residual dead-provider references" \
  || echo "Nothing to commit — all clean"
```

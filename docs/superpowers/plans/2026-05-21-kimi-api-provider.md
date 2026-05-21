# Kimi Code API Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `kimi-api` as a new agent provider that routes to the Kimi Code API (`https://api.kimi.com/coding/v1`) using an API key, alongside the existing `kimi` CLI provider.

**Architecture:** Create a thin OpenAI-compatible client pointing at the Kimi Code API endpoint (same pattern as `gemini-api` / `gemini-client.ts`), wire it into alfred's `resolveProviderClient()`, and surface it in the model catalog, heartbeat, dashboard routes, and all three dashboard JSX files. The Kimi Code API exposes one model — `kimi-for-coding` — which is seeded into the catalog statically.

**Tech Stack:** TypeScript, OpenAI SDK (`openai` npm package), React (dashboard JSX), Hono (routes), SQLite (model catalog)

---

## File Map

| Action | File | Purpose |
|--------|------|---------|
| Create | `src/agent/kimi-api-client.ts` | OpenAI-compatible client for Kimi Code API |
| Modify | `src/config.ts` | Add `kimiApi` getter (key, baseURL, model, enabled) |
| Modify | `src/agent/alfred.ts` | Add `case 'kimi-api'` to `resolveProviderClient()` |
| Modify | `src/system/model-catalog.ts` | Add `'kimi-api'` provider + `refreshKimiApi()` |
| Modify | `src/system/heartbeat.ts` | Add `pingViaKimiApi()` + wire into agent ping switch |
| Modify | `src/dashboard/routes.ts` | Add kimi-api to providerName/providerBackend/status block/model default |
| Modify | `src/db.ts` | Add `kimi-api` to `defaultModel` chain in `createAgent()` |
| Modify | `src/dashboard/v2/src/page-agents.jsx` | Dropdown option, state, fetch, activeCatalog, label |
| Modify | `src/dashboard/v2/src/live-data.jsx` | Color + label for kimi-api |
| Modify | `src/dashboard/v2/src/page-usage.jsx` | Color + label for kimi-api |
| Modify | `.env.example` | Document KIMI_API_KEY / KIMI_API_BASE_URL / KIMI_API_MODEL |

---

## Task 1: Config getter

**Files:**
- Modify: `src/config.ts` (after the `get kimi()` getter at line ~483)

- [ ] **Step 1: Add `kimiApi` getter after `get kimi()`**

Open `src/config.ts`. After the closing brace of `get kimi()` (around line 490), insert:

```typescript
  get kimiApi() {
    return {
      apiKey:  process.env.KIMI_API_KEY?.trim()      ?? '',
      baseURL: process.env.KIMI_API_BASE_URL?.trim() || 'https://api.kimi.com/coding/v1',
      model:   process.env.KIMI_API_MODEL?.trim()    || 'kimi-for-coding',
      enabled: !!(process.env.KIMI_API_KEY?.trim()),
    };
  },
```

- [ ] **Step 2: Run type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/config.ts
git commit -m "feat(kimi-api): add kimiApi config getter"
```

---

## Task 2: API client file

**Files:**
- Create: `src/agent/kimi-api-client.ts`

- [ ] **Step 1: Create the client file**

Create `/home/neuroclaw-v1/src/agent/kimi-api-client.ts` with this content:

```typescript
import OpenAI from 'openai';
import { config } from '../config';
import { logger } from '../utils/logger';

let client: OpenAI | null = null;
let cachedKey = '';
let cachedUrl = '';

/**
 * Kimi Code API client (OpenAI-compatible endpoint).
 *
 * Moonshot's Kimi Code exposes an OpenAI-compatible chat completions endpoint
 * at https://api.kimi.com/coding/v1 with a single stable model: kimi-for-coding.
 *
 * Agent provider === 'kimi-api' routes through this client; provider === 'kimi'
 * stays on the CLI subprocess path.
 */
export function getKimiApiClient(): OpenAI {
  const key = config.kimiApi.apiKey;
  const url = config.kimiApi.baseURL;

  if (!client || cachedKey !== key || cachedUrl !== url) {
    if (!key) {
      logger.warn('Kimi API client created without API key — set KIMI_API_KEY in .env');
    }

    client = new OpenAI({
      apiKey: key || 'no-key',
      baseURL: url,
    });

    cachedKey = key;
    cachedUrl = url;
  }

  return client;
}

export function resetKimiApiClient(): void {
  client = null;
  cachedKey = '';
  cachedUrl = '';
}
```

- [ ] **Step 2: Run type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/agent/kimi-api-client.ts
git commit -m "feat(kimi-api): add OpenAI-compatible Kimi Code API client"
```

---

## Task 3: Wire into alfred's provider router

**Files:**
- Modify: `src/agent/alfred.ts` (lines ~9-12 imports, ~228-240 switch)

- [ ] **Step 1: Add import at top of alfred.ts**

Find the existing gemini/venice client imports at the top of `src/agent/alfred.ts`. Add the kimi-api import alongside them:

```typescript
import { getKimiApiClient } from './kimi-api-client';
```

Add it after the existing `getGeminiClient` or `getHermesProxyClient` import line (search for `gemini-client` or `hermes` in the import block).

- [ ] **Step 2: Add case to `resolveProviderClient()`**

In `src/agent/alfred.ts`, find the `resolveProviderClient` function (around line 228). The current switch looks like:

```typescript
switch (provider) {
  case 'venice':
    return { client: getVeniceClient(),     key: 'venice',     label: 'Venice',     defaultModel: config.venice.model };
  case 'openrouter':
    return { client: getOpenRouterClient(), key: 'openrouter', label: 'OpenRouter', defaultModel: config.openrouter.model };
  case 'ollama':
    return { client: getOllamaClient(),     key: 'ollama',     label: 'Ollama',     defaultModel: config.ollama.model };
  case 'hermes':
    return { client: getHermesProxyClient(), key: 'hermes', label: 'Hermes/Grok', defaultModel: config.hermes.model };
  default:
    return { client: getClient(),           key: 'voidai',     label: 'VoidAI',     defaultModel: config.voidai.model };
}
```

Add the `kimi-api` case before `default`:

```typescript
  case 'kimi-api':
    return { client: getKimiApiClient(),    key: 'kimi-api',   label: 'Kimi Code',  defaultModel: config.kimiApi.model };
```

- [ ] **Step 3: Run type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(kimi-api): wire kimi-api into resolveProviderClient"
```

---

## Task 4: Model catalog

**Files:**
- Modify: `src/system/model-catalog.ts` (line 14 MODEL_PROVIDERS, line ~145 refreshCatalog, add new function)

- [ ] **Step 1: Add `'kimi-api'` to MODEL_PROVIDERS**

In `src/system/model-catalog.ts` line 14:

Old:
```typescript
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'gemini', 'gemini-api', 'openrouter', 'venice', 'ollama'] as const;
```

New:
```typescript
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'gemini', 'gemini-api', 'openrouter', 'venice', 'ollama', 'kimi-api'] as const;
```

- [ ] **Step 2: Add dispatch in `refreshCatalog()`**

In `src/system/model-catalog.ts`, find the `refreshCatalog` function (line ~140). After the existing `gemini-api` line, add:

```typescript
  if (provider === 'kimi-api')    return refreshKimiApi();
```

So it reads:
```typescript
  if (provider === 'gemini-api')  return refreshGeminiApi();
  if (provider === 'kimi-api')    return refreshKimiApi();
  if (provider === 'openrouter')  return refreshOpenRouter();
```

- [ ] **Step 3: Add `refreshKimiApi()` function**

After the `refreshGeminiApi()` function (around line 232), add:

```typescript
async function refreshKimiApi(): Promise<{ added: number; updated: number; missing: number }> {
  // Kimi Code API uses a single stable model ID. The /v1/models endpoint may
  // not be available; seed from the known list so the catalog stays populated.
  return upsertSeen('kimi-api', ['kimi-for-coding']);
}
```

- [ ] **Step 4: Run type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/system/model-catalog.ts
git commit -m "feat(kimi-api): add kimi-api to model catalog with kimi-for-coding seed"
```

---

## Task 5: Heartbeat support

**Files:**
- Modify: `src/system/heartbeat.ts` (import, ping function, provider switch ~line 325)

- [ ] **Step 1: Add import**

At the top of `src/system/heartbeat.ts`, find where `getGeminiClient` is imported (search for `gemini-client`). Add the kimi-api client import alongside it:

```typescript
import { getKimiApiClient } from '../agent/kimi-api-client';
```

- [ ] **Step 2: Add `pingViaKimiApi()` function**

Find `pingViaGemini()` in `src/system/heartbeat.ts` (around line 140). Add an equivalent function immediately after it:

```typescript
async function pingViaKimiApi(model: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await withTimeout(
      getKimiApiClient().chat.completions.create({
        model,
        max_tokens: 1,
        temperature: 0,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      HEARTBEAT_TIMEOUT_MS,
      `kimi-api ping (${model})`,
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}
```

- [ ] **Step 3: Wire into the agent ping switch**

Find the provider routing switch in `src/system/heartbeat.ts` (around line 318). It currently looks like:

```typescript
  } else if (agent.provider === 'gemini-api') {
    result = await pingViaGemini(model);
  } else if (agent.provider === 'ollama') {
```

Add `kimi-api` between `gemini-api` and `ollama`:

```typescript
  } else if (agent.provider === 'gemini-api') {
    result = await pingViaGemini(model);
  } else if (agent.provider === 'kimi-api') {
    result = await pingViaKimiApi(model);
  } else if (agent.provider === 'ollama') {
```

- [ ] **Step 4: Run type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/system/heartbeat.ts
git commit -m "feat(kimi-api): add heartbeat ping for kimi-api provider"
```

---

## Task 6: Dashboard routes

**Files:**
- Modify: `src/dashboard/routes.ts` (providerName ~296, providerBackend ~309, status block ~411, model default ~1010)

- [ ] **Step 1: Add to `providerName()`**

In `src/dashboard/routes.ts`, find `providerName()` (line ~296). Add before the `return` line:

```typescript
  if (provider === 'kimi-api') return 'Kimi Code API';
```

It should sit after the `gemini-api` line:
```typescript
  if (provider === 'gemini-api') return 'Gemini API';
  if (provider === 'kimi-api') return 'Kimi Code API';
```

- [ ] **Step 2: Add to `providerBackend()`**

In `src/dashboard/routes.ts`, find `providerBackend()` (line ~309). Add after the `gemini-api` line:

```typescript
  if (provider === 'kimi-api') return 'kimi-api';
```

- [ ] **Step 3: Add status block**

In `src/dashboard/routes.ts`, find the `} else if (provider === 'gemini-api') {` block (line ~411). After its closing brace, add:

```typescript
    } else if (provider === 'kimi-api') {
      configured = !!(config.kimiApi.apiKey.trim());
      model = config.kimiApi.model || model;
      status = configured ? 'online' : rows.length > 0 ? 'warn' : 'offline';
      detail = config.kimiApi.apiKey.trim()
        ? `api · ${config.kimiApi.model}`
        : 'KIMI_API_KEY not set';
```

- [ ] **Step 4: Add to model default chain**

In `src/dashboard/routes.ts`, find the model default chain (around line 1010):

```typescript
        : provider === 'openrouter'
          ? config.openrouter.model
          : provider === 'venice'
            ? config.venice.model
```

Add `kimi-api` before `openrouter` (or at an appropriate place in the chain):

```typescript
        : provider === 'kimi-api'
          ? config.kimiApi.model
          : provider === 'openrouter'
          ? config.openrouter.model
          : provider === 'venice'
            ? config.venice.model
```

- [ ] **Step 5: Run type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat(kimi-api): add kimi-api to dashboard routes (name, backend, status, model default)"
```

---

## Task 7: db.ts createAgent default model

**Files:**
- Modify: `src/db.ts` (line ~1764, `defaultModel` chain)

- [ ] **Step 1: Add `kimi-api` to `defaultModel` chain**

In `src/db.ts`, find the `defaultModel` assignment inside `createAgent()` (around line 1764):

```typescript
  const defaultModel = provider === 'anthropic'
    ? 'claude-sonnet-4-6'
    : provider === 'gemini'
      ? config.gemini.model
      : provider === 'gemini-api'
        ? config.geminiApi.model
        : provider === 'openrouter'
          ? config.openrouter.model
          : config.voidai.model;
```

Add `kimi-api` after `gemini-api`:

```typescript
  const defaultModel = provider === 'anthropic'
    ? 'claude-sonnet-4-6'
    : provider === 'gemini'
      ? config.gemini.model
      : provider === 'gemini-api'
        ? config.geminiApi.model
        : provider === 'kimi-api'
          ? config.kimiApi.model
          : provider === 'openrouter'
            ? config.openrouter.model
            : config.voidai.model;
```

- [ ] **Step 2: Run type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/db.ts
git commit -m "feat(kimi-api): use kimiApi.model as default when creating kimi-api agents"
```

---

## Task 8: page-agents.jsx — dropdown, state, fetch, catalog, label

**Files:**
- Modify: `src/dashboard/v2/src/page-agents.jsx`

This file has no TypeScript types — changes are JSX-only. Run a lint/parse check by verifying the dashboard still loads.

- [ ] **Step 1: Add `kimiApiModels` state after `kimiModels` (line ~105)**

After:
```jsx
  const [kimiModels,      setKimiModels]      = React.useState([
    { model_id: 'kimi-k2',           tier: 'high', provider: 'kimi', is_available: true },
    { model_id: 'kimi-k1.5',         tier: 'mid',  provider: 'kimi', is_available: true },
    { model_id: 'moonshot-v1-128k',  tier: 'mid',  provider: 'kimi', is_available: true },
    { model_id: 'moonshot-v1-32k',   tier: 'low',  provider: 'kimi', is_available: true },
    { model_id: 'moonshot-v1-8k',    tier: 'low',  provider: 'kimi', is_available: true },
  ]);
```

Add:
```jsx
  const [kimiApiModels,   setKimiApiModels]   = React.useState([
    { model_id: 'kimi-for-coding', tier: 'high', provider: 'kimi-api', is_available: true },
  ]);
```

Also add `kimi-for-coding` to the `kimiModels` default list so it's reachable via kimi-cli too:
```jsx
  const [kimiModels,      setKimiModels]      = React.useState([
    { model_id: 'kimi-for-coding',   tier: 'high', provider: 'kimi', is_available: true },
    { model_id: 'kimi-k2',           tier: 'high', provider: 'kimi', is_available: true },
    { model_id: 'kimi-k1.5',         tier: 'mid',  provider: 'kimi', is_available: true },
    { model_id: 'moonshot-v1-128k',  tier: 'mid',  provider: 'kimi', is_available: true },
    { model_id: 'moonshot-v1-32k',   tier: 'low',  provider: 'kimi', is_available: true },
    { model_id: 'moonshot-v1-8k',    tier: 'low',  provider: 'kimi', is_available: true },
  ]);
```

- [ ] **Step 2: Add `kimi-api` to `fetchAllCatalogs` destructure + fetch (line ~140)**

Old destructure line:
```jsx
      const [v, a, c, g, ga, ve, oCatalog, oLive, olLive, km, kl, oc] = await Promise.all([
```

New:
```jsx
      const [v, a, c, g, ga, ve, oCatalog, oLive, olLive, km, kl, oc, kma] = await Promise.all([
```

Add the fetch at the end of the `Promise.all` array (after the `opencode` line):
```jsx
        window.NC_API.get('/api/models?provider=kimi-api').catch(() => []),
```

After the existing `setKimiModels`/`setKiloModels`/`setOpencodeModels` lines, add:
```jsx
      if (Array.isArray(kma) && kma.length > 0) setKimiApiModels(kma);
```

- [ ] **Step 3: Add `kimi-api` to the refresh `apiProvider` ternary chain (line ~269)**

Find the `apiProvider` assignment. After `provider === 'kimi'        ? 'kimi'`, add:

```jsx
                      : provider === 'kimi-api'    ? 'kimi-api'
```

So the chain reads:
```jsx
    const apiProvider = provider === 'anthropic'   ? 'anthropic'
                      : provider === 'codex'       ? 'codex'
                      : provider === 'gemini'      ? 'gemini'
                      : provider === 'gemini-api'    ? 'gemini-api'
                      : provider === 'openrouter'  ? 'openrouter'
                      : provider === 'venice'      ? 'venice'
                      : provider === 'kimi'        ? 'kimi'
                      : provider === 'kimi-api'    ? 'kimi-api'
                      : provider === 'kilo'        ? 'kilo'
                      : provider === 'opencode'    ? 'opencode'
                      :                              'voidai';
```

- [ ] **Step 4: Add `kimi-api` to `activeCatalog` ternary (line ~287)**

After `provider === 'kimi'        ? kimiModels`, add:
```jsx
                            : provider === 'kimi-api'    ? kimiApiModels
```

Full chain excerpt:
```jsx
                            : provider === 'kimi'        ? kimiModels
                            : provider === 'kimi-api'    ? kimiApiModels
                            : provider === 'kilo'        ? kiloModels
```

- [ ] **Step 5: Add `kimi-api` to `activeProviderLabel` ternary (line ~299)**

After `provider === 'kimi'        ? 'Kimi CLI'`, add:
```jsx
                            : provider === 'kimi-api'    ? 'Kimi Code API'
```

Full chain excerpt:
```jsx
                            : provider === 'kimi'        ? 'Kimi CLI'
                            : provider === 'kimi-api'    ? 'Kimi Code API'
                            : provider === 'kilo'        ? 'Kilo CLI'
```

- [ ] **Step 6: Add `kimi-api` option to provider `<select>` (line ~424)**

Find the single-line `<select>` with all provider `<option>` elements. After the `<option value="kimi">Kimi CLI (Moonshot)</option>` element, add:

```jsx
<option value="kimi-api">Kimi Code API</option>
```

- [ ] **Step 7: Commit**

```bash
git add src/dashboard/v2/src/page-agents.jsx
git commit -m "feat(kimi-api): add kimi-api provider to agent editor (dropdown, catalog, labels)"
```

---

## Task 9: live-data.jsx and page-usage.jsx — colors and labels

**Files:**
- Modify: `src/dashboard/v2/src/live-data.jsx`
- Modify: `src/dashboard/v2/src/page-usage.jsx`

- [ ] **Step 1: Add `kimi-api` to `live-data.jsx` provider label ternary (line ~119)**

Find the provider label ternary starting at line ~113. After:
```jsx
        : a.provider === 'gemini-api'
          ? 'Gemini API'
```

Add:
```jsx
          : a.provider === 'kimi-api'
            ? 'Kimi Code API'
```

- [ ] **Step 2: Add `kimi-api` to `providerColors` in `live-data.jsx` (line ~611)**

Find `providerColors` object (line ~611). Add after `'gemini-api'`:

```jsx
      'kimi-api':  '#f97316',
```

(Orange — distinct from Gemini green and VoidAI neon.)

- [ ] **Step 3: Add `kimi-api` to `providerNames` in `live-data.jsx` (line ~621)**

Find `providerNames` object. Add after `'gemini-api'`:

```jsx
      'kimi-api':  'Kimi Code API',
```

- [ ] **Step 4: Add `kimi-api` to `page-usage.jsx` `providerName()` (line ~15)**

In `src/dashboard/v2/src/page-usage.jsx`, find the `providerName` function's `names` object. Add after `'gemini-api'`:

```jsx
    'kimi-api':  'Kimi Code API',
```

- [ ] **Step 5: Add `kimi-api` to `providerColor()` in `page-usage.jsx` (line ~27)**

Find the `providerColor` function's `colors` object. Add after `'gemini-api'`:

```jsx
    'kimi-api':  '#f97316',
```

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/v2/src/live-data.jsx src/dashboard/v2/src/page-usage.jsx
git commit -m "feat(kimi-api): add kimi-api color and label to live-data and usage pages"
```

---

## Task 10: .env.example documentation

**Files:**
- Modify: `.env.example`

- [ ] **Step 1: Add Kimi API section after the Kimi CLI block**

In `.env.example`, find the existing Kimi CLI block (around line 75):

```
# ── Kimi CLI (local binary auth via `kimi` CLI) ────────────────────────────
# Set provider=kimi on the agent to route via the local `kimi` binary.
KIMI_CLI_COMMAND=kimi
KIMI_MODEL=kimi-latest
KIMI_TIMEOUT_MS=900000
KIMI_CONCURRENCY_LIMIT=1
```

After this block, insert:

```
# ── Kimi Code API (key-based, OpenAI-compatible) ────────────────────────────
# Set provider=kimi-api on the agent to route through the Kimi Code API.
# Get an API key from https://www.kimi.com/code — up to 5 keys per account.
# KIMI_API_KEY=km-...
# KIMI_API_BASE_URL=https://api.kimi.com/coding/v1
# KIMI_API_MODEL=kimi-for-coding
```

- [ ] **Step 2: Commit**

```bash
git add .env.example
git commit -m "feat(kimi-api): document KIMI_API_KEY / KIMI_API_BASE_URL / KIMI_API_MODEL in .env.example"
```

---

## Task 11: Final type check and smoke test

- [ ] **Step 1: Full type check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1
```

Expected: zero errors.

- [ ] **Step 2: Verify model catalog seeding runs**

```bash
cd /home/neuroclaw-v1 && node -e "
const { refreshCatalog } = require('./dist/system/model-catalog.js');
refreshCatalog('kimi-api').then(r => console.log('kimi-api catalog refresh:', r)).catch(e => console.error(e));
" 2>&1 | head -20
```

If the build isn't available, compile first: `npm run build && node -e ...`

Expected output includes: `{ added: 1, updated: 0, missing: 0 }` (or `added: 0, updated: 1, missing: 0` if kimi-for-coding already existed in the catalog).

- [ ] **Step 3: Verify the provider appears in the status API**

Start the dashboard and hit the providers endpoint:

```bash
cd /home/neuroclaw-v1 && npm run dashboard &
sleep 3
curl -s "http://localhost:3141/api/status?token=change-me" | node -e "
const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));
const p=(d.providers||[]).find(p=>p.id==='kimi-api');
console.log('kimi-api provider:', p ? JSON.stringify(p,null,2) : 'NOT FOUND');
"
```

Expected: a `kimi-api` entry with `status: 'offline'` (no key set) or `'online'` (if KIMI_API_KEY is in .env).

Kill the background server after: `kill %1`

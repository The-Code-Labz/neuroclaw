# Provider Cleanup + Antigravity Integration — Design Spec
**Date:** 2026-05-24  
**Status:** Approved  

---

## Overview

NeuroClaw is removing three dead or redundant CLI providers (Gemini CLI, Kilo Code CLI, Kimi CLI), replacing the dual Gemini paths with a unified Antigravity provider backed by Google's OAuth-authenticated Unified Gateway API, and completing the wiring of the existing OpenCode CLI provider.

### Goals
- Remove all subprocess-based subscription CLI providers except OpenCode
- Replace `provider='gemini'` (CLI) and `provider='gemini-api'` (OpenAI shim) with a single `provider='antigravity'` using OAuth + REST
- Expose Claude Sonnet 4.6, Claude Opus 4.6 Thinking, Gemini 3 Pro, and GPT-OSS 120B Medium via the Antigravity gateway
- Wire OpenCode's four missing integration gaps so agents with `provider='opencode'` actually work
- Zero impact on Gemini Live voice (Discord)

---

## 1. Removals

### Files Deleted

| File | Why |
|---|---|
| `src/providers/gemini-cli.ts` | Subprocess-based Gemini CLI; dead June 18 2026 |
| `src/system/gemini-config-writer.ts` | Only served the CLI provider |
| `src/agent/gemini-client.ts` | OpenAI-compat shim; superseded by Antigravity |
| `src/providers/kilo-cli.ts` | Kilo Code removed entirely |
| `src/system/kilo-config-writer.ts` | Only served Kilo |
| `src/providers/kimi-cli.ts` | Kimi CLI removed; Kimi API stays |
| `src/system/kimi-config-writer.ts` | Only served Kimi CLI |

### Config Blocks Removed (`src/config.ts`)
- `config.gemini` (CLI block: `cliCommand`, `model`, `timeoutMs`, `concurrencyLimit`)
- `config.geminiApi` (OpenAI shim block: `apiKey`, `baseURL`, `model`)
- `config.kilo` (all fields)
- `config.kimi` (CLI fields only — `config.kimiApi` stays)

### Env Vars Removed (`.env.example`)
- `GEMINI_CLI_COMMAND`, `GEMINI_MODEL` (CLI), `GEMINI_TIMEOUT_MS`, `GEMINI_CONCURRENCY_LIMIT`
- `GEMINI_API_KEY`, `GEMINI_BASE_URL` (replaced by `ANTIGRAVITY_*`)
- `KILO_CLI_COMMAND`, `KILO_MODEL`, `KILO_TIMEOUT_MS`, `KILO_CONCURRENCY_LIMIT`
- `KIMI_CLI_COMMAND`, `KIMI_MODEL`, `KIMI_TIMEOUT_MS`, `KIMI_CONCURRENCY_LIMIT`

### What Is NOT Removed
- `src/integrations/discord-voice-gemini.ts` — Gemini Live voice is a separate feature, unchanged
- `src/integrations/gemini-tools.ts` — Used by Gemini Live voice
- `src/agent/kimi-api-client.ts` — Kimi API stays
- `src/providers/opencode-cli.ts` — Kept and completed
- `src/system/opencode-config-writer.ts` — Kept

---

## 2. Antigravity Provider

### What Antigravity Is

Google's Unified Gateway API. Single endpoint, OAuth Bearer auth, Gemini-style request format. Provides access to multiple model families behind one Google subscription:

| Model | Family |
|---|---|
| `gemini-3-pro-high` | Google |
| `gemini-3-pro-low` | Google |
| `claude-sonnet-4-6` | Anthropic |
| `claude-opus-4-6-thinking` | Anthropic |
| `gpt-oss-120b-medium` | OSS |

**Endpoints:**
- Production: `https://cloudcode-pa.googleapis.com`
- Sandbox: `https://daily-cloudcode-pa.sandbox.googleapis.com`
- Generate: `POST /v1internal:generateContent`
- Stream: `POST /v1internal:streamGenerateContent`

> **⚠️ Stability caveat:** `/v1internal` is not a public GA API surface — no SLA, no guaranteed stability. Breaking changes can land without notice. The Antigravity provider should be treated as **experimental** until Google exposes a stable public endpoint. This is equivalent stability to the CLI providers it replaces (which also used internal APIs). `ANTIGRAVITY_API_ENDPOINT` being configurable lets us redirect to a stable endpoint if/when one is published.

### Auth Flow

NeuroClaw reads cached OAuth tokens written by the Antigravity CLI after `antigravity auth login`. The CLI stores credentials at `~/.config/antigravity/credentials.json` (path to be confirmed — see Pre-Req below).

> **⚠️ Hard Pre-Req before writing `loadAntigravityCredentials()`:** Confirm the exact credentials file path from the Antigravity CLI binary or its source. Check the `opencode-antigravity-auth` repo (`github.com/NoeFabris/opencode-antigravity-auth`) — it has already solved this and its implementation is the fastest path to a confirmed path. Do not write the auth loader against a guessed path. The entire provider silently fails at startup if this is wrong.

**Token lifecycle:**
1. **Startup check** — `src/providers/antigravity.ts` reads the credentials file. If absent or malformed, agent heartbeat returns `misconfigured` with message: `"Run 'antigravity auth login' to authenticate"`.
2. **Self-refresh** — NeuroClaw stores the `refresh_token` in the `config_items` table. Before each request, checks access token expiry. If expired (or within 60s of expiry), calls `POST https://oauth2.googleapis.com/token` with `grant_type=refresh_token` to get a new access token. Stores the new token in memory + updates `config_items`.
3. **Refresh failure** — If refresh fails (revoked, expired), surfaces the same `"Run 'antigravity auth login'"` error. Does not crash; marks provider as `offline` in heartbeat.
4. **No CLI dependency at runtime** — Once the initial token is cached, the CLI binary is not needed. NeuroClaw self-refreshes indefinitely until the refresh token itself expires (typically 6 months+).

### New File: `src/providers/antigravity.ts`

Responsibilities:
- `loadAntigravityCredentials()` — reads + caches token from disk, triggers refresh if needed
- `streamAntigravityChat(messages, tools, model, agentId)` — async generator, streams response chunks
- `probeAntigravity()` — lightweight model list fetch to test connectivity; used by heartbeat + dashboard
- `getAntigravityModels()` — returns hardcoded + refreshed model list for catalog
- `AntigravityAuthError` / `AntigravityRateLimitError` — typed errors for upstream handling

**Request format:** Gemini-style `contents[]` array with `role`/`parts`. Tools serialized via the existing `src/integrations/gemini-tools.ts` converter (`FunctionDeclaration` format).

> **⚠️ Tool format verification required:** The gateway presents a "Gemini-style interface" across all models, which implies it translates `FunctionDeclaration` format internally for Claude/GPT models. Verify this empirically during implementation by sending a tool-use request to a Claude model endpoint. If translation is not transparent, `streamAntigravityChat()` will need model-conditional tool serialization.

**Streaming:** SSE response from `/v1internal:streamGenerateContent`, parsed as JSONL chunks. Same scrubbing pattern as other providers via `createStreamScrubber()`.

### New Config Block (`src/config.ts`)

```
config.antigravity:
  credentialsPath   ANTIGRAVITY_CREDENTIALS_PATH   default: ~/.config/antigravity/credentials.json
  apiEndpoint       ANTIGRAVITY_API_ENDPOINT        default: https://cloudcode-pa.googleapis.com
  model             ANTIGRAVITY_MODEL               default: gemini-3-pro-low
  timeoutMs         ANTIGRAVITY_TIMEOUT_MS          default: 900000
  concurrencyLimit  ANTIGRAVITY_CONCURRENCY_LIMIT   default: 3
```

Concurrency limit raised to 3 (vs 1 for old CLI providers) since REST API handles parallel requests better than a single spawned process.

### Heartbeat

`provider='antigravity'` gets a real heartbeat (not skipped). Calls `probeAntigravity()` — a lightweight `generateContent` request with `contents: [{role:'user', parts:[{text:'ping'}]}]`. Tracks latency and success/failure in the existing heartbeat table. If token is expired and refresh fails, records `misconfigured`.

### Model Catalog

`refreshAntigravity()` in `src/system/model-catalog.ts`:
- Calls `probeAntigravity()` to confirm connectivity
- Returns hardcoded model list (API doesn't expose a public `/models` listing endpoint)
- Listed under `MODEL_PROVIDERS` as `'antigravity'`

### Dashboard

`buildProviderSummaries()` in `src/dashboard/routes.ts`:
- Calls `probeAntigravity()` once at summary build time
- Displays: endpoint, current model, concurrency, queue length, auth status
- `providerName('antigravity')` → `'Antigravity'`
- `providerBackend('antigravity')` → `'Google Unified Gateway'`

### MCP Config Writer

New `src/system/antigravity-config-writer.ts`:
- Writes NeuroClaw MCP server entry to `~/.config/antigravity/mcp.json`
- Replaces old `src/system/gemini-config-writer.ts` (`~/.gemini/settings.json`)

### Gemini Live Voice

`src/integrations/discord-voice-gemini.ts` is **not changed**. The voice integration uses `@google/genai` with a Google AI Studio API key (`GEMINI_API_KEY`) — a separate auth path from the Antigravity OAuth credentials. These are different systems and should remain independent.

---

## 3. OpenCode — Completing the Wiring

OpenCode's provider file is complete. Four integration gaps need filling:

### Gap 1 — Agent Chat Router (`src/agent/alfred.ts`)
Add routing case in the `chatStream()` provider dispatcher (after the Codex case):
```typescript
if (agentRecord?.provider === 'opencode') {
  return chatStreamOpencodeCli(agentRecord, messages, sessionId, streamCallback, tools);
}
```
`chatStreamOpencodeCli()` is a **new function** to be created in `alfred.ts`, following the exact same pattern as `chatStreamCodexCli()` — import `streamOpencodeCliChat` + typed auth/rate-limit errors from `../providers/opencode-cli`.

### Gap 2 — Dashboard Probe (`src/dashboard/routes.ts`)
- Import `probeOpencodeCli`, `getOpencodeCliQueueLength` from `../providers/opencode-cli`
- Call `probeOpencodeCli()` once in `buildProviderSummaries()`
- Add switch case for `provider === 'opencode'`
- Add `providerName('opencode')` → `'OpenCode CLI'`

### Gap 3 — Model Catalog (`src/system/model-catalog.ts`)
- Add `'opencode'` to `MODEL_PROVIDERS` array
- Add `refreshOpencode()` returning hardcoded model list (subscription-based, no public API)
- Wire into refresh dispatcher

### Gap 4 — Secret Registry (`src/broker/bootstrap.ts`)
Add entry:
```typescript
{ brokerNames: ['SHARED_OPENCODE_CLI_KEY', 'NEUROCLAW_OPENCODE_CLI_KEY'], envVar: 'OPENCODE_CLI_KEY' }
```

---

## 4. Routing + Cross-Cutting Updates

### `src/agent/alfred.ts`
The live dispatcher has explicit branches only for `anthropic`, `codex`, and `mcp` — all other providers fall through to `chatStreamOpenAI()`. There are no named cases for `'gemini'`, `'kilo'`, or `'kimi'` to delete.

- **Add** routing for: `'antigravity'` → `streamAntigravityChat()`, `'opencode'` → `streamOpencodeCliChat()` (before the fallthrough)
- **Add** explicit rejection guard** for deprecated provider strings — if `provider` is `'gemini'`, `'gemini-api'`, `'kilo'`, or `'kimi'` (CLI), throw a typed `DeprecatedProviderError` with message: `"Provider '<name>' has been removed. Re-assign this agent to a supported provider."` This prevents stale DB records from silently routing to OpenAI.

### `src/system/heartbeat.ts`
- **Remove** `'gemini'`, `'kilo'`, `'kimi'` from the subscription-skip block (dead code after provider deletion; leaving them is harmless but misleading)
- `'opencode'` stays in the skip block (subscription, no pingable endpoint)
- `'antigravity'` gets a real heartbeat handler (OAuth token + REST ping)

### `src/system/model-catalog.ts`
Live `MODEL_PROVIDERS` = `['voidai', 'anthropic', 'codex', 'gemini', 'gemini-api', 'openrouter', 'venice', 'ollama', 'kimi-api']`. Neither `'kilo'` nor `'kimi'` (CLI) are present — no removal needed for those.

- **Remove** from `MODEL_PROVIDERS`: `'gemini'` and `'gemini-api'` only
- **Add** to `MODEL_PROVIDERS`: `'antigravity'`, `'opencode'`
- **Remove** refresh functions for: `refreshGeminiCli()`, `refreshGeminiApi()` (both gone)
- **Add** refresh functions: `refreshAntigravity()` (hardcoded list; gateway has no public `/models` endpoint), `refreshOpencode()` (hardcoded list; subscription-based)

### `src/system/sentinel.ts`
Remove any references to `gemini-cli`, `kilo`, `kimi-cli` provider strings.

### `src/broker/bootstrap.ts`
- **Remove** entries for: `GEMINI_API_KEY` (broker entry becomes orphaned when `gemini-client.ts` is deleted — nothing will consume it), Kilo key, Kimi CLI key
- **Add** entry for: `ANTIGRAVITY_CREDENTIALS_PATH` (config pointer, not a secret key)
- Note: `KIMI_API_KEY` broker entry stays — Kimi API is not being removed

### `src/skills/exporters/gemini.ts` → `src/skills/exporters/antigravity.ts`
Rename the file. Update target write path from `.gemini/skills/` to `.config/antigravity/skills/`. Update binary availability check from `gemini` → `antigravity`. Update all internal references and imports.

---

## 5. Migration Notes

### Rollout Order (sequencing matters)

1. **Deploy code first** — new provider code + rejection guard lands before any DB changes. Stale `'gemini'`/`'kilo'` agents immediately get a `DeprecatedProviderError` instead of silently routing to OpenAI. This is safe and explicit.
2. **Run DB migration after deploy** — the migration script in `db.ts` (or a standalone script) runs post-deploy:
   ```sql
   -- Reassign to antigravity
   UPDATE agents SET provider = 'antigravity' WHERE provider IN ('gemini', 'gemini-api');
   -- Deactivate removed providers
   UPDATE agents SET status = 'inactive' WHERE provider IN ('kilo', 'kimi') AND temporary = 0;
   ```
3. **Verify** — confirm no active agents remain with deprecated provider strings.

This order means the window where agents return errors is the gap between step 1 and step 2 — keep that gap as short as possible (run migration immediately after deploy).

### DB Migration Owner
The migration runs in `db.ts:runMigrations()` alongside existing additive migrations. Since it's a one-time data fixup (not a schema change), it belongs in a separate idempotent function called once from `runMigrations()`: `migrateDeprecatedProviders()`. It checks `SELECT COUNT(*) WHERE provider IN (...)` first and no-ops if the count is already zero.

- **No user action required for voice** — Gemini Live voice continues working unchanged

---

## 6. Files Touched Summary

| File | Action |
|---|---|
| `src/providers/antigravity.ts` | **Create** |
| `src/system/antigravity-config-writer.ts` | **Create** |
| `src/providers/gemini-cli.ts` | **Delete** |
| `src/system/gemini-config-writer.ts` | **Delete** |
| `src/agent/gemini-client.ts` | **Delete** |
| `src/providers/kilo-cli.ts` | **Delete** |
| `src/system/kilo-config-writer.ts` | **Delete** |
| `src/providers/kimi-cli.ts` | **Delete** |
| `src/system/kimi-config-writer.ts` | **Delete** |
| `src/agent/alfred.ts` | Update routing |
| `src/system/heartbeat.ts` | Update provider list |
| `src/system/model-catalog.ts` | Update providers + refresh fns |
| `src/system/sentinel.ts` | Remove dead provider refs (may be no-op — verify) |
| `src/broker/bootstrap.ts` | Update secret registry |
| `src/dashboard/routes.ts` | Add Antigravity + OpenCode probes |
| `src/config.ts` | Remove old configs, add `config.antigravity` |
| `.env.example` | Replace removed vars with `ANTIGRAVITY_*` |
| `src/integrations/discord-voice-gemini.ts` | **No change** — separate auth path |
| `src/skills/exporters/gemini.ts` | **Rename** → `antigravity.ts`, update path + binary check |
| `db.ts` | Add `migrateDeprecatedProviders()` — runs post-deploy, idempotent |

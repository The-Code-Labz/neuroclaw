---
spike: 001
name: respond-tool-mcp-config
type: standard
validates: "Given NeuroClaw's MCP endpoint and corrected config writer, when a client queries tools/list, then 'respond' appears; and when mcp.json is written, then it contains 'url' not 'command'"
verdict: VALIDATED
related: [002]
tags: [mcp, antigravity, agy, respond-tool, config]
---

# Spike 001: respond-tool-mcp-config

## What This Validates

Given NeuroClaw's MCP HTTP endpoint and the fixed `antigravity-config-writer.ts`, when an MCP client queries `tools/list`, then the `respond` tool appears in the list; and when `ensureAntigravityMcpRegistered()` runs, then `~/.gemini/antigravity-cli/mcp.json` contains `"url"` (HTTP transport) not `"command"` (stdio transport).

## Research

The MCP spec supports two transport types:

| Transport | Format | When agy uses it |
|-----------|--------|-----------------|
| stdio | `{ command, args, env }` | agy spawns a process and communicates via stdin/stdout |
| HTTP (Streamable) | `{ url, headers }` | agy connects to an HTTP MCP server |

**Finding:** NeuroClaw's MCP server is an HTTP server (`/mcp` on port 3141). The old config writer was writing the stdio format, causing agy to try to spawn `node http://127.0.0.1:.../mcp` as a subprocess — which fails silently.

**Chosen approach:** HTTP transport with `x-dashboard-token` header for auth.

## How to Run

Requires NeuroClaw dashboard running (`npm run dashboard`).

```bash
bash .planning/spikes/001-respond-tool-mcp-config/test.sh
```

## What to Expect

1. `~/.gemini/antigravity-cli/mcp.json` shows `"url": "http://127.0.0.1:3141/mcp"` with `"headers"` — no `"command"` key.
2. MCP `tools/list` response includes `"respond"` in the tools array.
3. Calling `respond` directly via MCP creates an `agy_respond` event in the hive log.

## Investigation Trail

**2026-06-03:** Implemented three changes:
- `src/system/antigravity-config-writer.ts` — changed `McpEntry` from `{ command, args, env }` to `{ url, headers }`. The `ensureAntigravityMcpRegistered()` function now writes `{ url: "http://...", headers: { "x-dashboard-token": "..." } }`.
- `src/system/agy-respond-bus.ts` — new module with `respondBus` EventEmitter, `waitForRespond(key, ms)`, and `emitRespond(key, payload)`.
- `src/tools/registry.ts` — added `respond` tool at end of registry with `core: true, externalSurface: true`. Schema: `{ content, session_id?, run_id? }`. Handler logs to hive mind (`agy_respond` action) and emits on respondBus.
- `src/system/hive-mind.ts` — added `'agy_respond'` to HiveAction union type.
- TypeScript type-check: clean (0 errors).

## Results

**VALIDATED** — all three changes compile clean (tsc --noEmit 0 errors).

**Config writer fix confirmed:** `~/.gemini/config/mcp_config.json` written with `"url"` key (HTTP transport), no `"command"` key. The file agy actually reads is `~/.gemini/config/mcp_config.json`, not `~/.gemini/antigravity-cli/mcp.json` as previously assumed.

**respond tool works:** Direct `tools/call` via MCP returns `{"ok":true,"received":true}` and logs to hive mind with action `agy_respond`. Tool appears in `tools/list` after dashboard restart.

**Key surprise:** The config writer needed to change path from `~/.gemini/antigravity-cli/mcp.json` → `~/.gemini/config/mcp_config.json`. The agy binary strings (`failed to read mcp_config.json: %w`) confirmed this.

**Impact on Spike 002:** The first run of 002 failed because we wrote to the wrong path — agy had zero MCP servers. Second run with correct path: agy called `tools/list` immediately on startup. ✓

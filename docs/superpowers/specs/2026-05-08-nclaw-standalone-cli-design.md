# nclaw Standalone CLI Design

**Date:** 2026-05-08
**Status:** Approved — ready for implementation planning

## Overview

A standalone npm package (`nclaw`) that any developer can install on any machine and use as a coding agent CLI connected to a hosted NeuroClaw server. Remote-only — no local Alfred, no local SQLite dependency. The agent runs on the server; file operations execute on the client machine via a tool-call relay protocol.

---

## Package Structure

New `nclaw-cli/` workspace package inside the main repo. Self-contained — no imports from the server codebase.

```
nclaw-cli/
  package.json       # name: "nclaw", bin: { nclaw: "dist/index.js" }
  tsconfig.json
  src/
    index.ts         # entry point: setup wizard OR main REPL loop
    config.ts        # read/write ~/.nclaw/config.json
    remote.ts        # SSE client + tool-relay protocol
    executor.ts      # local tool execution: fs_read, fs_write, fs_list, bash_run
    confirm.ts       # bash confirm gate (readline yes/no prompt)
    tree.ts          # CWD directory tree scanner
```

Install:
```bash
npm install -g nclaw
# or
npx nclaw
```

---

## First-Run Setup & Config

On first run, `~/.nclaw/config.json` doesn't exist. The CLI detects this and runs an interactive setup wizard:

```
  nclaw — first run setup

  NeuroClaw server URL: https://your-vps.com
  Dashboard token: ****

  Connecting... ok

  Config saved to ~/.nclaw/config.json
```

Config file format:
```json
{
  "url": "https://your-vps.com",
  "token": "your-token-here",
  "defaultAgent": null
}
```

**Env var override:** `NEUROCLAW_URL` and `NEUROCLAW_TOKEN` override the config file. CI/CD and Docker usage works without `~/.nclaw`.

**`nclaw config` subcommand:** Re-runs the setup wizard to update URL/token without deleting the config file. Also accessible in-REPL as `/config`.

---

## Tool-Call Relay Protocol

The core architectural feature. When the standalone CLI connects, the server intercepts file/bash tool calls and relays them to the client for local execution instead of running them server-side.

### Server Side

**Trigger:** `/api/chat` receives `x-tool-relay: true` request header.

**Intercepted tools:** `fs_read`, `fs_write`, `fs_list`, `bash_run`

**Flow:**
1. Agent decides to call `fs_write(path, content)`
2. Instead of executing locally, server emits SSE event:
   ```
   data: {"type":"tool_call","toolCallId":"tc_123","tool":"fs_write","args":{"path":"src/index.ts","content":"..."}}
   ```
3. Server pauses — holds a pending `Promise<string>` keyed by `sessionId + toolCallId`
4. Client executes the tool locally and POSTs the result:
   ```
   POST /api/chat/tool-result
   { "toolCallId": "tc_123", "result": "ok", "sessionId": "sess_abc" }
   ```
5. Server resolves the promise, feeds the result back into the agent, streaming resumes

**Timeout:** 30 seconds per tool call. If the client disconnects or doesn't respond, the promise rejects with a timeout error and the agent receives an error result.

**Parallel tool calls:** OpenAI may request multiple tool calls in one turn. The server relays and awaits them sequentially (one at a time) in v1. This keeps the client logic simple and avoids race conditions in the resolver map.

**Non-relay tools** (web search, hive mind, spawn, etc.) execute server-side as normal.

**Pending resolver store:** `Map<string, resolve>` in `routes.ts`, keyed by `${sessionId}:${toolCallId}`. Cleaned up on resolve or timeout.

### Client Side

When `remote.ts` receives a `tool_call` SSE event:
1. Pauses stdout output
2. Dispatches to `executor.ts` based on `tool` name
3. For `bash_run`: shows the command and prompts `Run? [y/N]` via `confirm.ts`
   - If denied: POSTs `{"error": "user denied"}` as the result
4. POSTs the result to `/api/chat/tool-result`
5. Resumes listening to the SSE stream

The relay is transparent to the user — agent output streams as normal, with bash confirm prompts appearing inline when needed.

### New Server Endpoints

| Method | Path | Notes |
|--------|------|-------|
| `POST` | `/api/chat/tool-result` | Accepts `{ toolCallId, result, sessionId }`. Resolves the pending relay promise. Token-protected. |

### Server Code Changes

**`src/dashboard/routes.ts`**
- Detect `x-tool-relay: true` header on `/api/chat`
- Pass `toolRelay` callback into `chatStream()`
- Add `POST /api/chat/tool-result` endpoint

**`src/agent/alfred.ts`**
- `chatStream()` gains optional `toolRelay: (toolCallId: string, tool: string, args: Record<string, unknown>) => Promise<string>` parameter
- When set and a relayable tool is about to execute, call `toolRelay()` instead of executing locally
- All other tools execute normally

---

## REPL UX

**Startup banner:**
```
  nclaw  ·  code agent

  Working in:  /home/dave/my-project
  Remote:      https://your-vps.com
  Agent:       Alfred

  Type a task · /agent to switch · /config to reconfigure · Ctrl+C to exit
```

**In-REPL commands:**
- `/agent` — numbered list of active remote agents, select to switch
- `/config` — re-run setup wizard inline (update URL/token without restarting)
- Any other `/` command — forwarded to the server as a chat message (handled by server's slash registry)

**CWD context:** Directory tree is scanned at startup and sent as context with every message. The tree is re-scanned after any tool call that writes files so the agent always sees current state.

---

## Local Tool Executor (`executor.ts`)

| Tool | Local behavior |
|------|---------------|
| `fs_read` | `fs.readFile(path, 'utf8')` — sandboxed to CWD |
| `fs_write` | `fs.writeFile(path, content)` — creates parent dirs, sandboxed to CWD |
| `fs_list` | `fs.readdir(path)` — sandboxed to CWD |
| `bash_run` | `child_process.exec(cmd, { cwd })` — requires confirm prompt |

**CWD sandboxing:** All paths resolved relative to `process.cwd()`. Paths that escape CWD via `../` are rejected with an error result sent back to the agent.

---

## Server Changes Summary

| File | Change |
|------|--------|
| `src/dashboard/routes.ts` | Detect relay header; add `/api/chat/tool-result` endpoint; manage pending resolver map |
| `src/agent/alfred.ts` | Add optional `toolRelay` callback param to `chatStream()`; intercept relayable tools when set |

No database changes. No new tables. No breaking changes to existing CLI or dashboard behavior.

---

## What's Out of Scope

- Publishing to npm registry (manual step after implementation)
- Authentication beyond URL + token (no OAuth, no SSO)
- Windows support for `bash_run` (client must be Unix-like)
- Offline/local mode (this package is remote-only by design)

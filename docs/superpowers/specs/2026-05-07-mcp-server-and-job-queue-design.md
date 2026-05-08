# Design: MCP Server Exposure + SQLite Job Queue

**Date:** 2026-05-07
**Status:** Approved

---

## 1. MCP Server Exposure

### Goal

Make NeuroClaw consumable as an MCP server by external clients — Cursor (HTTP) and Claude Desktop (stdio) — with a curated tool surface that gives external AI a clean "talk to the team" interface without flooding it with 50+ internal tools.

### Architecture

The existing `/mcp` HTTP route and full tool registry remain unchanged for internal clients (Codex CLI, Gemini CLI). External clients get a filtered view.

```
Cursor ──────── HTTP ──────────────► /mcp?client=external ──► curated surface
Claude Desktop ─ stdio (child proc) ► src/mcp/stdio-server.ts ► curated surface
Codex CLI ────── HTTP ──────────────► /mcp (existing) ─────────► full registry
Gemini CLI ────── HTTP ──────────────► /mcp (existing) ─────────► full registry
```

### Components

#### 1.1 `ask_alfred` tool (registry)

Added to `src/tools/registry.ts`.

- **Input:** `message: string`, `agent_name?: string` (defaults to Alfred), `session_id?: string`
- **Handler:** calls `chatStream()`, accumulates streamed tokens, returns full response text
- **Tagged:** `externalSurface: true`

This is the primary interface external clients use to talk to the agent team.

#### 1.2 External surface filter (http-mcp.ts + registry)

Tool definitions gain an optional `externalSurface?: boolean` flag.

`createNeuroclawHttpMcpServer()` gains a `clientType: 'external' | 'internal'` option (default `'internal'`).

When `clientType === 'external'`, `buildToolsList()` filters to tools where `externalSurface === true`.

**Curated external tool set:**
- `ask_alfred` — talk to the agent team
- `list_agents` — see available agents
- `search_memory` — query the memory vault
- `find_tasks` — look up tasks
- `get_hive_events` — inspect recent activity

#### 1.3 External HTTP surface

`mcp-route.ts` detects `x-neuroclaw-client: external` header or `?client=external` query param and sets `clientType: 'external'` on the server factory. Existing callers (Codex, Gemini) continue using the full surface with no changes.

#### 1.4 Stdio wrapper — `src/mcp/stdio-server.ts`

Standalone entry point for Claude Desktop.

- Imports `createNeuroclawHttpMcpServer` with `clientType: 'external'`
- Wires it to `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js`
- No auth (local process owned by the user)
- Calls `initSchema()` + `runMigrations()` from `db.ts` to initialize SQLite (no full dashboard server, no Hono, no cron scheduler)
- Exposed via `npm run mcp:stdio` in `package.json`

#### 1.5 Documentation

`docs/wiki/deployment/mcp-clients.md` — copy-paste configs:

**Cursor (`~/.cursor/mcp.json`):**
```json
{
  "mcpServers": {
    "neuroclaw": {
      "url": "http://localhost:3141/mcp",
      "headers": { "x-dashboard-token": "your-token", "x-neuroclaw-client": "external" }
    }
  }
}
```

**Claude Desktop (`claude_desktop_config.json`):**
```json
{
  "mcpServers": {
    "neuroclaw": {
      "command": "node",
      "args": ["/path/to/neuroclaw-v1/dist/mcp/stdio-server.js"]
    }
  }
}
```

### What does not change

- `/mcp` HTTP route and its handler
- Full tool registry for internal clients
- Codex/Gemini auto-registration at startup
- Auth on the dashboard HTTP server

---

## 2. SQLite Job Queue

### Goal

Make background agent tasks and cron job executions survive server restarts. Currently both are in-memory only — a crash drops all in-flight work with no retry.

### Schema

New `job_queue` table, added via the existing `runMigrations()` try/catch pattern in `db.ts`:

```sql
CREATE TABLE IF NOT EXISTS job_queue (
  id            TEXT PRIMARY KEY,
  type          TEXT NOT NULL CHECK(type IN ('background_agent', 'cron_run')),
  payload       TEXT NOT NULL,        -- JSON, type-specific fields
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK(status IN ('pending', 'claimed', 'done', 'failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 3,
  priority      INTEGER NOT NULL DEFAULT 5,  -- higher picked first
  created_at    TEXT NOT NULL,
  claimed_at    TEXT,
  completed_at  TEXT,
  result        TEXT,
  error         TEXT
)
```

`priority` index added for efficient polling.

### Worker — `src/system/job-worker.ts`

Polls every 200ms. Single-file module; started by `startServer()` in `dashboard/server.ts`.

**Claim loop:**
```
UPDATE job_queue
SET status = 'claimed', claimed_at = now(), attempts = attempts + 1
WHERE id = (
  SELECT id FROM job_queue
  WHERE status = 'pending'
  ORDER BY priority DESC, created_at ASC
  LIMIT 1
)
```
Returns changed rows count. If 0, nothing to do. If 1, dispatch.

**Dispatch by type:**
- `background_agent` — runs `chatStream()` for the spawned agent (same as current `background-tasks.ts` logic)
- `cron_run` — calls the cron executor (same logic as current `cron-scheduler.ts _execute()`)

**On completion:** marks `done` with result, or `failed` with error. If `attempts < max_attempts` and status is `failed`, resets to `pending` for retry.

**Startup recovery:** on worker start, any `claimed` job with `claimed_at` older than 60s is reset to `pending`. This handles the crash/restart case.

**Hive Mind:** every status transition logged via `logHive()`.

### Migration of existing code

| File | Change |
|---|---|
| `src/system/background-tasks.ts` | `createBackgroundTask()` writes a `background_agent` job row instead of (only) the in-memory Map. Map kept for SSE event delivery. On completion, job-worker updates the row and emits `taskEvents`. |
| `src/system/cron-scheduler.ts` | `_execute()` enqueues a `cron_run` job instead of running inline. The job-worker picks it up and runs the existing executor logic. |
| `src/queue.ts` `AsyncQueue` | Unchanged. CLI messageQueue is in-memory; CLI sessions end on restart so durability adds no value here. |

### Payload shapes

**`background_agent`:**
```json
{
  "agentId": "uuid",
  "agentName": "Researcher",
  "sessionId": "uuid",
  "message": "the task prompt",
  "systemPrompt": "...",
  "deactivateAfter": true
}
```

**`cron_run`:**
```json
{
  "jobId": "uuid",
  "triggeredBy": "schedule"
}
```

### What does not change

- `job_queue` is separate from the `tasks` table (agent tasks) — no schema conflicts
- `taskEvents` EventEmitter and SSE delivery in `/api/tasks/watch`
- Cron job definitions in `cron_jobs` table
- `messageQueue` in `queue.ts`

---

## Shared implementation order

1. Schema migration (`job_queue` table) in `db.ts`
2. Job worker module (`src/system/job-worker.ts`)
3. Wire `background-tasks.ts` to persist to job queue
4. Wire `cron-scheduler.ts` to enqueue instead of run inline
5. `ask_alfred` tool in registry
6. `externalSurface` filter in `http-mcp.ts` and `mcp-route.ts`
7. `src/mcp/stdio-server.ts` + `npm run mcp:stdio`
8. Wiki doc for Cursor + Claude Desktop config

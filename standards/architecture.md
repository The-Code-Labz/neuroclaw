## Architecture

Two entry points share the same SQLite database and agent registry:

**CLI** (`src/index.ts`): Reads stdin → enqueues via `messageQueue` (FIFO, prevents race conditions) → `chat()` in `alfred.ts` → streams tokens to stdout → persists in SQLite.

**Dashboard server** (`src/dashboard/server.ts`): Hono app on `localhost:3141`. Token-protected `/dashboard` serves inline HTML. All data APIs live under `/api/*` (also token-protected). `/api/chat` uses SSE streaming. `/api/config/watch` is a long-lived SSE stream that fires when `.env` changes.

**Agent registry**: The `agents` table is the source of truth. Alfred (orchestrator), Researcher, Coder, and Planner are seeded on every cold start (idempotent). System prompts are always updated at seed time so spawn guidance stays current.

**Routing priority chain** (`src/agent/alfred.ts → resolveAgent()`):
1. `@AgentName` prefix in the message — routes directly, strips mention
2. LLM auto-classifier (`AUTO_DELEGATION_ENABLED=true`) via `src/system/router.ts`
3. Explicit `agentId` from the dashboard dropdown
4. Alfred as final fallback

**Dynamic team awareness**: Every call to `chatStream()` refreshes the system message (history[0]) from the live DB. Alfred gets a fully rebuilt orchestrator prompt listing all active non-temp agents. Sub-agents get their stored prompt plus a "Active team members" section appended. This means user-created agents are immediately visible to all agents without a restart.

**Task decomposition + multi-agent orchestration** (`src/system/decomposer.ts`, `src/agent/alfred.ts → orchestrateMultiAgent()`): When Alfred handles a message, `decomposeTask()` makes an LLM call to decide if it needs multiple specialists. If complex, `orchestrateMultiAgent()` runs steps sequentially (with prior-step context chaining), collects results, and calls `mergeResults()` to produce a unified final response. All steps are streamed via `step_chunk` SSE events; the merged output comes via regular `chunk` events.

**Spawn intelligence** (`src/system/decomposer.ts → evaluateSpawn()`): Before any `spawn_agent` tool call executes, `evaluateSpawn()` makes an LLM call to decide if spawning is genuinely justified (benefit > threshold, no existing agent can handle it). If not justified, spawn is blocked and the LLM is told to use an existing agent. The decision is logged to Hive Mind as `spawn_evaluated`.

**Temporary agent spawning** (`src/system/spawner.ts`): When `SPAWN_AGENTS_ENABLED=true`, agents with `spawn_depth < 3` get the `spawn_agent` LLM tool. Spawned agents run their task **in the background** (non-blocking) so the main chat remains responsive. When the background task completes, the temp agent is **auto-deactivated**.

**Background task runner** (`src/system/background-tasks.ts`): Manages async sub-agent execution. Emits `task_complete` and `task_failed` events for SSE delivery. Auto-deactivates temp agents on completion.

**Pydantic AI bridge** (`src/agent/mcp-backed-agent.ts`, `src/tools/adapters/mcp-backed-agent-adapter.ts`): Agents with `provider='mcp'` are not local LLM agents — they proxy directly to a registered MCP server's tool. `chatStreamMcp()` calls the tool with the user's message in the configured input field (default `query`) and returns the tool's text output as the assistant message. The same agent is auto-synthesized as an `agent__<sanitized_name>` tool in every local agent's tool list, so any local agent can delegate to it mid-turn. Example Python agents live in `pydantic-agents/` and are run with `npm run pydantic:run`.

**Hive Mind** (`src/system/hive-mind.ts`): `logHive()` records every routing decision, spawn, task change, and lifecycle event to the `hive_mind` table. It is wrapped in try/catch so it never crashes the main flow.

**Cleanup scheduler** (`src/system/cleanup.ts`): `startCleanupScheduler()` runs `expireTemporaryAgents()` on startup and every 5 minutes. Expired agents are set to `inactive` and logged to both `audit_logs` and `hive_mind`.

**Config hot-reload** (`src/system/config-watcher.ts`): Polls `.env` every 2s for mtime changes. On change: re-runs `dotenv.config()`, calls `resetClient()` to force a new OpenAI client, and emits on `configEvents`.

**`config.ts`** uses getter properties (not cached values) so live `process.env` changes propagate everywhere.

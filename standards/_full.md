# CLAUDE.md

# CRITICAL: MULTI-AGENT WORKTREE DISCIPLINE - READ THIS FIRST

Multiple agents work this repo concurrently. The shared checkout at
`/home/neuroclaw-v1` is the **stable `main` / deploy tree — do NOT do feature
work, branch switches, or commits directly in it.** Editing it directly causes
agents to clobber each other's branches and sweep each other's WIP into commits.

**Before writing or committing code, work in your OWN git worktree:**

```bash
scripts/agent-worktree.sh new <your-task-name>   # creates /home/nclaw-worktrees/<name> on branch agent/<name> off main
cd /home/nclaw-worktrees/<your-task-name>         # node_modules + .env are symlinked; `npx tsc --noEmit` works
# ... implement, commit on your agent/<name> branch ...
scripts/agent-worktree.sh rm <your-task-name>     # after your branch is merged
```

Rules:
- One worktree per agent/task. Never two agents in the same working directory.
- `git add <specific files>` only — never `git add -A`/`git add .` (it sweeps other agents' WIP).
- Leave `/home/neuroclaw-v1`'s branch on `main`. Don't `git checkout`/`switch` it.
- `scripts/agent-worktree.sh list` shows who's where. There is no remote backup —
  `origin` is hundreds of commits behind and push auth is broken — so local commits
  + branches are the only copy. Don't force-update or delete branches you didn't create.

**Commit-per-session norm:** commit your work before your session ends — don't
leave it sitting uncommitted in a worktree for the next session to rediscover
(or lose). Uncommitted WIP piling up across sessions is how this repo's
worktree sprawl happened before; a small, honestly-described commit at the end
of a work session is cheap insurance. Rough guide:
- Finished a coherent chunk (even mid-feature)? Commit it — small commits on
  your `agent/<name>` branch are free; you can always keep iterating on top.
- About to hand off, go idle, or hit a natural stopping point? Commit first.
- Branch merged into main? Retire the worktree: `scripts/agent-worktree.sh rm <name>`.
- Not sure if a worktree is still relevant? `scripts/agent-worktree.sh status`
  shows commits-ahead-of-main, uncommitted-file count, and age for every
  worktree — run it at the start of a session (or whenever the tree feels
  cluttered) and clear out anything it flags as fully-merged or stale.

A `pre-commit` hook (installed via `scripts/install-git-hooks.sh`, tracked in
`scripts/hooks/`) prints a warning — never a hard block — if you commit
directly to `main` in the shared checkout. It's a nudge against the accident,
not a gate; genuine main-only maintenance can proceed with
`ALLOW_MAIN_COMMIT=1 git commit ...`.

# TASK MANAGEMENT — USE THE NATIVE BOARD (Mission Control)

This project has its OWN built-in task system (the dashboard SQLite `tasks`
table, surfaced as **Mission Control**). There is NO external task tracker —
do not look for Archon or any MCP task server; use the native tools below.
Do not use TodoWrite for project task tracking — use the native board so work
is visible in Mission Control and the Hive Mind.

## Core Workflow: Task-Driven Development

1. **Get Task** → `find_tasks(filter_by="status", filter_value="todo")`, or
   `claim_next_task()` to atomically pull + assign yourself the next todo.
2. **Start Work** → `manage_task("update", task_id="...", status="doing")`
3. **Research** → use the knowledge base (see RAG workflow below)
4. **Implement** → write code based on research
5. **Review** → `manage_task("update", task_id="...", status="review")` — a
   holdout reviewer verifies the work and advances it to `done`. Set `review`,
   not `done`, yourself.
6. **Can't finish?** → set `status="blocked"` (needs input/dependency) or
   `status="cancelled"` (should not / cannot be done) to cleanly release the
   task off the active board — explain why in the description.

## RAG Workflow (Research Before Implementation)

The native knowledge base is backed by Supabase pgvector. Use the native tools:

```bash
# List indexed sources
list_knowledge_sources()

# Search the knowledge base (2-5 keywords only!)
search_knowledge_base(query="authentication JWT", match_count=5)

# Find code examples
search_code_examples(query="React hooks", match_count=3)
```

## Project Workflows

```bash
# Create a project, then tasks under it
manage_project("create", title="My Feature", description="...")
manage_task("create", project_id="proj-123", title="Setup environment", task_order=10)

# Find a project / its tasks
find_projects(query="auth")            # or find_projects() to list all
find_tasks(filter_by="project", filter_value="proj-123")
```

## Tool Reference

**Tasks:** `find_tasks`, `claim_next_task`, `manage_task("create"/"update"/"delete", ...)`
**Projects:** `find_projects`, `manage_project("create"/"update"/"delete", ...)`
**Knowledge Base:** `list_knowledge_sources`, `search_knowledge_base`, `search_code_examples`, `crawl_and_index`, `index_content`

## Important Notes

- Task status flow: `todo` → `doing` → `review` → `done` (plus terminal `failed`,
  and `blocked`/`cancelled` which an agent may set to release a task it can't do).
- Keep RAG queries SHORT (2-5 keywords) for better search results
- Higher `task_order` = higher priority (0-100)
- Tasks should be 30 min - 4 hours of work

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev        # Run CLI chat loop (tsx src/index.ts)
npm run dashboard  # Run dashboard server (tsx src/dashboard/server.ts)
npm run build      # Compile TypeScript to dist/
npm start          # Run compiled dist/index.js
```

There is no test suite. TypeScript type checking is the primary correctness gate: `npx tsc --noEmit`.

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

## Key Constraints

- **Lazy OpenAI client**: `openai-client.ts` must not construct the client at module scope — `dotenv` hasn't run yet at import time. Always use `getClient()`.
- **VoidAI returns HTTP 500 for invalid keys** (not 401).
- **Dashboard binds to `127.0.0.1` only**. Token from `DASHBOARD_TOKEN` required on all `/dashboard` and `/api/*` routes.
- **Alfred is protected**: `deactivateAgent()` returns `{ok: false}` for Alfred; `PATCH /api/agents/:id` prevents renaming Alfred.
- **Schema migration via try/catch**: `runMigrations()` uses try/catch around `ALTER TABLE` statements. SQLite doesn't support `ADD COLUMN IF NOT EXISTS`.
- **History keys**: Per-agent conversation histories are keyed as `"sessionId::agentId"` in `sessionHistories` Map. Each agent has isolated context within a session.
- **Classifier fallback**: If JSON parse fails or confidence < `AUTO_DELEGATION_MIN_CONFIDENCE`, routing falls back silently to Alfred. All decisions logged to hive mind.
- **Spawn depth limit**: Max 3 levels deep. `buildTools()` suppresses `spawn_agent` at depth ≥ 3.
- **Dynamic system prompts**: `history[0]` is overwritten on every `chatStream` turn. Do not rely on the session's cached system message — it is always rebuilt from DB.

## Environment Variables

Copy `.env.example` → `.env`:

| Variable | Default | Notes |
|---|---|---|
| `VOIDAI_API_KEY` | — | Required |
| `VOIDAI_BASE_URL` | `https://api.voidai.app/v1` | OpenAI-compatible endpoint |
| `VOIDAI_MODEL` | `gpt-5.1` | Default model for all agents |
| `VENICE_API_KEY` | — | Enables the Venice provider; OpenAI-compatible |
| `VENICE_BASE_URL` | `https://api.venice.ai/api/v1` | Venice API base URL |
| `VENICE_MODEL` | `zai-org-glm-5` | Default model for Venice agents |
| `ABACUS_API_KEY` | — | Enables the Abacus AI (RouteLLM) provider; OpenAI-compatible. Used for its media models |
| `ABACUS_BASE_URL` | `https://routellm.abacus.ai/v1` | Abacus AI API base URL |
| `ABACUS_MODEL` | `gpt-5` | Default chat model for Abacus agents |
| `DASHBOARD_PORT` | `3141` | |
| `DASHBOARD_TOKEN` | `change-me` | Protects all dashboard routes |
| `DB_PATH` | `./neuroclaw.db` | SQLite file path |
| `AUTO_DELEGATION_ENABLED` | `false` | LLM classifier auto-routes messages |
| `AUTO_DELEGATION_MIN_CONFIDENCE` | `0.65` | Minimum confidence to act on classifier decision |
| `ROUTER_MODEL` | *(same as VOIDAI_MODEL)* | Override model for the classifier |
| `SPAWN_AGENTS_ENABLED` | `false` | Allow agents to spawn temp sub-agents |
| `TEMP_AGENTS_AUTO_APPROVE` | `true` | Auto-approve all spawn requests |
| `TEMP_AGENT_TTL_HOURS` | `6` | Hours before temp agent expires |
| `TEMP_AGENT_IDLE_TIMEOUT_MINUTES` | `30` | Reserved for future enforcement |
| `TEMP_AGENT_SOFT_LIMIT` | `10` | Log warning above this many active temp agents |
| `TEMP_AGENT_HARD_LIMIT` | `25` | Block spawns above this many active temp agents |
| `LANGFUSE_SECRET_KEY` | — | Langfuse secret key (enables tracing when set with public key) |
| `LANGFUSE_PUBLIC_KEY` | — | Langfuse public key |
| `LANGFUSE_HOST` | `https://cloud.langfuse.com` | Custom Langfuse host URL |
| `CURATOR_ENABLED` | `true` | Enable the nightly Curator memory-archiving sweep |
| `CURATOR_RUN_TIME` | `02:00` | Curator nightly run time (24h, before the Dream Cycle) |
| `CURATOR_CONCURRENCY` | `3` | Sessions archived in parallel per sweep |
| `CURATOR_MAX_SESSIONS_PER_RUN` | `100` | Hard cap on sessions per nightly sweep; overflow carried to next night |
| `CLEANUP_COMMS_MIN_HOURS` | `24` | Minimum idle hours before a bloat session is deletable |
| `CLEANUP_HARD_CAP_HOURS` | `54` | Force-delete age for bloat sessions, even if not ended |
| `CLEANUP_MAX_EXTRACT_PER_RUN` | `25` | Cap on fresh memory extractions per hourly cleanup pass |
| `AGENT_INBOX_ENABLED` | `true` | Drain pending agent_messages into an agent's next turn (Herald intros + async messages) |
| `TASK_LIVENESS_WINDOW_MIN` | `3` | Minutes; how recent a heartbeat counts as a task being "live" (used by every monitor) |
| `SENTINEL_USE_LIVENESS_READ` | `true` | Kill-switch; `false` reverts Sentinel to the legacy LLM check-in path |
| `SENTINEL_ESCALATION_COOLDOWN_MS` | `900000` | Min gap (ms) between escalations/alerts per task |
| `SENTINEL_SEND_NUDGE` | `true` | Send an optional `SENTINEL_MODEL` courtesy nudge before reassign |

## SQLite Schema

Tables: `agents`, `sessions`, `messages`, `tasks`, `memories`, `audit_logs`, `analytics_events`, `config_items`, `hive_mind`. All IDs are `randomUUID()`. Schema created idempotently in `db.ts:initSchema()`. Additive migrations in `runMigrations()`.

**Agent columns**: `id`, `name`, `description`, `system_prompt`, `model`, `role` (`orchestrator`/`specialist`/`assistant`/`agent`), `capabilities` (JSON array), `status` (`active`/`inactive`), `temporary` (0/1), `spawn_depth`, `parent_agent_id`, `created_by_agent_id`, `expires_at`, timestamps.

**Hive Mind columns**: `id`, `agent_id`, `action` (see Hive Mind actions below), `summary`, `metadata` (JSON), `created_at`.

Task status flow: `todo` → `doing` → `review` → `done`.

## Key Files

| File | Purpose |
|---|---|
| `src/agent/alfred.ts` | `chatStream()`, `orchestrateMultiAgent()`, `resolveAgent()`, dynamic prompt builders |
| `src/system/decomposer.ts` | `decomposeTask()`, `mergeResults()`, `evaluateSpawn()` |
| `src/system/router.ts` | `classifyRoute()` — LLM classifier for auto-delegation |
| `src/system/background-tasks.ts` | Async sub-agent task runner, auto-deactivates temp agents |
| `src/system/spawner.ts` | `spawnAgent()` — validates and creates temp agents |
| `src/system/hive-mind.ts` | `logHive()`, `getHiveEvents()` |
| `src/system/cleanup.ts` | TTL cleanup scheduler |
| `src/system/task-manager.ts` | `createTask()` (async, auto-assigns), `updateTask()` |
| `src/dashboard/routes.ts` | All `/api/*` endpoints |
| `src/dashboard/html.ts` | Single-file dashboard SPA (inline HTML/CSS/JS) |
| `src/db.ts` | Schema, migrations, seed, all CRUD helpers |
| `src/config.ts` | Getter-based config (reads live `process.env`) |

## API Endpoints

All `/api/*` require `?token=` or `x-dashboard-token` header.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/status` | Active agents, temp agents, session/message counts |
| GET | `/api/agents` | All agents (including temp) |
| POST | `/api/agents` | Create agent (`name` required) |
| PATCH | `/api/agents/:id` | Update agent fields |
| DELETE | `/api/agents/:id` | Soft-deactivate (Alfred protected) |
| POST | `/api/agents/:id/activate` | Re-activate an inactive agent |
| POST | `/api/agents/spawn` | Manually spawn a temp agent |
| GET | `/api/tasks` | List tasks (`?status=` optional filter) |
| POST | `/api/tasks` | Create task; auto-assigns if `AUTO_DELEGATION_ENABLED` |
| PATCH | `/api/tasks/:id` | Update status, agent, or fields |
| GET | `/api/hive` | Hive Mind events (`?limit=` default 100) |
| POST | `/api/chat` | SSE stream; emits `session`, `agent`, `route`, `spawn`, `spawn_started`, `chunk`, `done`, `error` |
| GET | `/api/tasks/watch` | SSE stream for background task completions (`task_complete`, `task_failed`) |
| GET | `/api/config/watch` | SSE stream for `.env` change notifications |

## Hive Mind Actions

`auto_route`, `route_fallback`, `manual_delegation`, `spawn_request`, `spawn_success`, `spawn_denied`, `agent_spawned`, `agent_expired`, `task_created`, `task_updated`, `agent_activated`, `agent_deactivated`, `mcp_agent_call_ok`, `mcp_agent_call_failed`

## Dashboard HTML

`src/dashboard/html.ts` returns the entire dashboard as a single inline HTML string. All onclick handlers use `data-*` attributes + `this.dataset.*` — never inline string parameters — to avoid JS string escaping issues inside TypeScript template literals (where `\'` is NOT a valid escape and becomes a bare `'`).

**Agent tab filters**: `filterAgents(filter)` applies client-side filtering (all/active/temp/inactive) to the rendered agent cards.

**Chat spawn streaming**: When a sub-agent is spawned during chat, `spawn_chunk` and `spawn_done` SSE events stream the sub-agent's response into its own separate message bubble in the UI.

## Pydantic AI agents

External Python agents live in `pydantic-agents/`. Each is a standalone Python process exposing a `fastmcp` HTTP MCP server. Register them in the dashboard (MCP Servers tab), then create a NeuroClaw agent with `provider='mcp'` pointing at the server + tool name. The agent appears as `@AgentName` in Discord/CLI and as `agent__<name>(query)` in every local agent's tool list. See `pydantic-agents/README.md` for the full setup.

## Wiki

User-facing docs live in `docs/wiki/<section>/<slug>.md`. The dashboard's **Docs** page (in the OBSERVE nav group) renders them with a sidebar tree on the left and the article body on the right.

To add a page: drop a markdown file with frontmatter into the appropriate section directory. Example:

```markdown
---
title: My new article
order: 50
---

# My new article

Body here.
```

The wiki picks up file changes within ~2s without a restart (`getWikiTree()` mtime cache).

To add a new section: `mkdir docs/wiki/<new-section>/` and add a `_section.yml` with `title` and `order`. To link to external docs instead of inline content, add `external_url: https://...` to the article frontmatter — the sidebar entry will open in a new tab.

Loader: `src/dashboard/wiki-loader.ts`. Routes: `GET /api/docs/tree`, `GET /api/docs/article/:section/:slug`. Page: `src/dashboard/v2/src/page-docs.jsx`.

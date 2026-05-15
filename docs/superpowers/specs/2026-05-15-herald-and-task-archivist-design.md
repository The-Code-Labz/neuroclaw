# Herald & Task Archivist — Design Spec
_2026-05-15_

## Overview

Two background services that keep the agent ecosystem self-aware and the task board clean.

---

## 1. Herald — New Agent Introducer

### Purpose

When any new agent is created, Herald broadcasts an introduction to every currently active agent via the existing `agent_messages` comms system. This keeps all agents aware of their growing team without requiring Alfred to rebuild prompts mid-session.

### Architecture

**Module:** `src/system/herald.ts`

Exports one function:

```ts
broadcastIntroduction(newAgent: AgentRecord): void
```

**What it does:**
1. Calls `getAllAgents()` and filters to `status === 'active'`, excluding the newly created agent and any agent named `'Alfred'` (Alfred already gets team awareness via dynamic prompt rebuilding).
2. For each remaining active agent, calls `createAgentMessage` with:
   - `fromAgentId`: `null` (system sender)
   - `fromName`: `'Herald'`
   - `toAgentId` / `toName`: the target agent
   - `content`: a standard intro message (see below)
3. Logs the broadcast to Hive Mind with action `agent_introduced`.

**Intro message format:**
```
New team member: {name}
Role: {role}
Description: {description ?? 'No description provided.'}
They are now available for delegation and collaboration.
```

### Hook Point

`src/dashboard/routes.ts` — in the `POST /api/agents` handler, immediately after `createAgentRecord()` returns successfully, before `c.json(agent, 201)`:

```ts
import { broadcastIntroduction } from '../system/herald';
// ...
const agent = createAgentRecord(name, { ... });
broadcastIntroduction(agent);          // fire-and-forget, synchronous fan-out
return c.json(agent, 201);
```

Herald is synchronous (no async LLM calls) — just DB writes — so it won't delay the HTTP response meaningfully.

### Error Handling

Each `createAgentMessage` call is wrapped in try/catch. A failure to message one agent never blocks the others or the agent creation response. Errors are logged via `logger.warn`.

### What It Does Not Do

- Does not message Alfred (he rebuilds team awareness dynamically).
- Does not send introductions on agent re-activation (`POST /api/agents/:id/activate`) — only on initial creation. This can be revisited if needed.
- Does not block or retry.

---

## 2. Task Archivist — Completed Task Sweeper

### Purpose

Automatically archives `done` tasks older than 24 hours so the task board stays focused on active work. Uses the existing `archiveTask()` soft-delete — tasks remain in the DB and are recoverable.

### Architecture

**Module:** `src/system/task-archivist.ts`

Exports one function:

```ts
startTaskArchivist(): void
```

**What it does:**
1. On startup: runs an immediate sweep.
2. Every 30 minutes: runs another sweep via `setInterval`.
3. Each sweep: queries `getTasks('done')`, filters to tasks where `updated_at` is older than 24 hours, and calls `archiveTask(task.id, 'task-archivist')` for each.
4. Logs a summary to Hive Mind: `tasks_archived` with count and task IDs.

**Age threshold:** 24 hours, hardcoded (not env-configurable per the agreed decision).

**Sweep interval:** 30 minutes — frequent enough to stay ahead of accumulation without hammering the DB.

### Wiring

`src/dashboard/server.ts` — alongside the other schedulers:

```ts
import { startTaskArchivist } from '../system/task-archivist';
// ...
startTaskArchivist();
```

### Error Handling

The sweep is wrapped in try/catch. Individual `archiveTask` failures are logged and skipped; the sweep continues for remaining tasks. A failed sweep is logged as a `logger.warn` and does not crash the server.

### What It Does Not Do

- Does not archive `failed` tasks (those need human review).
- Does not archive tasks from any specific project differently — applies globally to all `done` tasks.
- Does not send user notifications; it's a silent background sweep.

---

## Data Flow Summary

```
POST /api/agents
    └─▶ createAgentRecord()
    └─▶ broadcastIntroduction(newAgent)
            └─▶ getAllAgents() → filter active, non-Alfred, non-self
            └─▶ createAgentMessage('Herald' → each agent)
            └─▶ logHive('agent_introduced', ...)

startTaskArchivist()   [on server start + every 30 min]
    └─▶ getTasks('done')
    └─▶ filter age > 24h
    └─▶ archiveTask(id, 'task-archivist') × N
    └─▶ logHive('tasks_archived', { count, ids })
```

---

## Files Changed

| Action | File |
|--------|------|
| Create | `src/system/herald.ts` |
| Create | `src/system/task-archivist.ts` |
| Edit   | `src/dashboard/routes.ts` — add `broadcastIntroduction` call after agent creation |
| Edit   | `src/dashboard/server.ts` — wire `startTaskArchivist()` on startup |

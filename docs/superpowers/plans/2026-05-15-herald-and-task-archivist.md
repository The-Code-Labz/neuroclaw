# Herald & Task Archivist Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add two background services — Herald (broadcasts an intro message to all active agents when a new agent is created) and Task Archivist (automatically archives `done` tasks older than 24 hours every 30 minutes).

**Architecture:** Herald is a synchronous fan-out that fires inside the `POST /api/agents` route immediately after `createAgentRecord()`, writing one `agent_messages` row per active agent. Task Archivist is a standalone scheduler that runs at startup and every 30 minutes, querying for stale `done` tasks and soft-deleting them with `archiveTask()`. Both log to Hive Mind using new action types added in a prerequisite step.

**Tech Stack:** TypeScript, SQLite (via better-sqlite3), node-cron pattern (`setInterval`), existing `src/db.ts` helpers (`createAgentMessage`, `getAllAgents`, `getTasks`, `archiveTask`), `logHive` from `src/system/hive-mind.ts`.

---

## File Map

| Action | Path | Responsibility |
|--------|------|----------------|
| Already done | `src/system/hive-mind.ts` | `agent_introduced` and `tasks_archived` added to `HiveAction` |
| Create | `src/system/herald.ts` | `broadcastIntroduction(newAgent)` — fan-out to all active non-Alfred agents |
| Create | `src/system/task-archivist.ts` | `startTaskArchivist()` — sweep `done` tasks >24h old every 30 min |
| Edit | `src/dashboard/routes.ts` | Call `broadcastIntroduction(agent)` after `createAgentRecord()` in `POST /api/agents` |
| Edit | `src/dashboard/server.ts` | Call `startTaskArchivist()` in startup block |

---

## Task 1: Create Herald

**Files:**
- Create: `src/system/herald.ts`

- [ ] **Step 1: Create the file**

```typescript
import { getAllAgents, createAgentMessage, type AgentRecord } from '../db';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

export function broadcastIntroduction(newAgent: AgentRecord): void {
  const targets = getAllAgents().filter(
    a => a.status === 'active' && a.id !== newAgent.id && a.name !== 'Alfred',
  );

  if (targets.length === 0) return;

  const content =
    `New team member: ${newAgent.name}\n` +
    `Role: ${newAgent.role}\n` +
    `Description: ${newAgent.description ?? 'No description provided.'}\n` +
    `They are now available for delegation and collaboration.`;

  const ids: string[] = [];
  for (const target of targets) {
    try {
      const msg = createAgentMessage(null, 'Herald', target.id, target.name, content);
      ids.push(msg.id);
    } catch (err) {
      logger.warn('herald: failed to message agent', {
        toAgent: target.name,
        err: (err as Error).message,
      });
    }
  }

  logHive(
    'agent_introduced',
    `herald: Introduced "${newAgent.name}" to ${ids.length} agent(s)`,
    newAgent.id,
    { newAgentId: newAgent.id, recipientCount: ids.length },
  );

  logger.info('herald: broadcast complete', { newAgent: newAgent.name, recipients: ids.length });
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit 2>&1 | grep "herald"
```

Expected: no output (no errors).

- [ ] **Step 3: Commit**

```bash
git add src/system/herald.ts
git commit -m "feat(herald): broadcast new-agent introductions via agent_messages"
```

---

## Task 2: Create Task Archivist

**Files:**
- Create: `src/system/task-archivist.ts`

- [ ] **Step 1: Create the file**

```typescript
import { getTasks, archiveTask } from './task-manager';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

const ARCHIVE_AGE_MS    = 24 * 60 * 60 * 1000; // 24 hours
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;       // 30 minutes

let isRunning = false;

async function sweep(): Promise<void> {
  if (isRunning) return;
  isRunning = true;
  try {
    const cutoff = new Date(Date.now() - ARCHIVE_AGE_MS).toISOString();
    const done   = getTasks('done');
    const stale  = done.filter(t => t.updated_at < cutoff);

    if (stale.length === 0) return;

    const archived: string[] = [];
    for (const task of stale) {
      try {
        archiveTask(task.id, 'task-archivist');
        archived.push(task.id);
      } catch (err) {
        logger.warn('task-archivist: failed to archive task', {
          taskId: task.id,
          err: (err as Error).message,
        });
      }
    }

    // archiveTask() emits a per-task logHive('task_updated') internally.
    // This rollup log is intentionally separate — it records the batch
    // summary (count + IDs) for observability, which the per-task logs don't provide.
    logHive(
      'tasks_archived',
      `task-archivist: Archived ${archived.length} done task(s) older than 24h`,
      undefined,
      { count: archived.length, taskIds: archived },
    );

    logger.info('task-archivist: sweep complete', { archived: archived.length });
  } catch (err) {
    logger.warn('task-archivist: sweep failed', { err: (err as Error).message });
  } finally {
    isRunning = false;
  }
}

export function startTaskArchivist(): void {
  void sweep(); // immediate run on startup
  setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  logger.info('task-archivist: started (24h threshold, 30-min interval)');
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit 2>&1 | grep "task-archivist"
```

Expected: no output.

- [ ] **Step 3: Commit**

```bash
git add src/system/task-archivist.ts
git commit -m "feat(task-archivist): auto-archive done tasks older than 24h"
```

---

## Task 3: Wire Herald into POST /api/agents

**Files:**
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Add the import**

At the top of `src/dashboard/routes.ts`, after the existing system imports (around line 41), add:

```typescript
import { broadcastIntroduction } from '../system/herald';
```

- [ ] **Step 2: Call broadcastIntroduction after agent creation**

Find this block (around line 1017):

```typescript
    const agent = createAgentRecord(name, {
      description:  body.description?.trim(),
      systemPrompt: body.system_prompt?.trim(),
      model:        body.model?.trim() || defaultModel,
      role:         body.role ?? 'agent',
      capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
      provider,
      exec_enabled: !!body.exec_enabled,
      model_tier:   body.model_tier,
      skills:       Array.isArray(body.skills) ? body.skills : undefined,
      mcp_server_id:   body.mcp_server_id ?? null,
      mcp_tool_name:   body.mcp_tool_name ?? null,
      mcp_input_field: body.mcp_input_field ?? null,
    });
    return c.json(agent, 201);
```

Replace with:

```typescript
    const agent = createAgentRecord(name, {
      description:  body.description?.trim(),
      systemPrompt: body.system_prompt?.trim(),
      model:        body.model?.trim() || defaultModel,
      role:         body.role ?? 'agent',
      capabilities: Array.isArray(body.capabilities) ? body.capabilities : [],
      provider,
      exec_enabled: !!body.exec_enabled,
      model_tier:   body.model_tier,
      skills:       Array.isArray(body.skills) ? body.skills : undefined,
      mcp_server_id:   body.mcp_server_id ?? null,
      mcp_tool_name:   body.mcp_tool_name ?? null,
      mcp_input_field: body.mcp_input_field ?? null,
    });
    broadcastIntroduction(agent);
    return c.json(agent, 201);
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | grep "routes"
```

Expected: no output.

- [ ] **Step 4: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat(routes): trigger Herald broadcast on agent creation"
```

---

## Task 4: Wire Task Archivist into server startup

**Files:**
- Modify: `src/dashboard/server.ts`

- [ ] **Step 1: Add the import**

In `src/dashboard/server.ts`, find the block of scheduler imports near the top. Add:

```typescript
import { startTaskArchivist } from '../system/task-archivist';
```

- [ ] **Step 2: Call startTaskArchivist in the startup block**

Find this line in the startup block (around line 371):

```typescript
  startCronScheduler();
```

Add `startTaskArchivist()` immediately after it:

```typescript
  startCronScheduler();
  startTaskArchivist();
```

- [ ] **Step 3: Type-check the full build**

```bash
npx tsc --noEmit
```

Expected: no output (zero errors).

- [ ] **Step 4: Commit**

```bash
git add src/dashboard/server.ts
git commit -m "feat(server): start Task Archivist on dashboard startup"
```

---

## Task 5: Smoke test

- [ ] **Step 1: Start the dashboard**

```bash
npm run dashboard
```

Expected: logs include `task-archivist: started (24h threshold, 30-min interval)`.

- [ ] **Step 2: Create a new agent via the dashboard UI or curl**

```bash
curl -s -X POST "http://localhost:3141/api/agents?token=change-me" \
  -H "Content-Type: application/json" \
  -d '{"name":"TestHerald","description":"Test agent for Herald","role":"agent"}' | jq .
```

Expected: `201` response with the new agent object.

- [ ] **Step 3: Verify agent_messages rows were created**

```bash
sqlite3 ./neuroclaw.db \
  "SELECT from_name, to_name, content FROM agent_messages WHERE from_name='Herald' ORDER BY created_at DESC LIMIT 5;"
```

Expected: one row per active non-Alfred agent, each with content starting `New team member: TestHerald`.

- [ ] **Step 4: Verify Hive Mind logged the introduction**

```bash
sqlite3 ./neuroclaw.db \
  "SELECT action, summary FROM hive_mind WHERE action='agent_introduced' ORDER BY created_at DESC LIMIT 3;"
```

Expected: `agent_introduced | herald: Introduced "TestHerald" to N agent(s)`.

- [ ] **Step 5: Seed a stale done task and trigger the archivist manually**

In sqlite3 shell, insert a done task with `updated_at` set to 25 hours ago:

```bash
sqlite3 ./neuroclaw.db \
  "INSERT INTO tasks (id, title, status, updated_at, created_at, priority, priority_level, assignee, task_order, sources, code_examples, archived)
   VALUES (
     'test-stale-task-001',
     'Stale done task',
     'done',
     datetime('now', '-25 hours'),
     datetime('now', '-25 hours'),
     50, 'medium', 'User', 0, '[]', '[]', 0
   );"
```

Then restart the dashboard (the archivist runs an immediate sweep on startup):

```bash
npm run dashboard
```

- [ ] **Step 6: Verify the stale task was archived**

```bash
sqlite3 ./neuroclaw.db \
  "SELECT id, title, archived, archived_by FROM tasks WHERE id='test-stale-task-001';"
```

Expected: `archived=1`, `archived_by=task-archivist`.

```bash
sqlite3 ./neuroclaw.db \
  "SELECT action, summary FROM hive_mind WHERE action='tasks_archived' ORDER BY created_at DESC LIMIT 3;"
```

Expected: `tasks_archived | task-archivist: Archived 1 done task(s) older than 24h`.

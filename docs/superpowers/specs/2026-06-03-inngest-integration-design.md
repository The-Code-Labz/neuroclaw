# Inngest Integration — Design Spec

**Date:** 2026-06-03
**Status:** Approved
**Scope:** Approach B — Durable workflow layer

---

## Problem

NeuroClaw's background execution layer is built on compensating mechanisms:

- `queue.ts` is an in-memory FIFO with an explicit `// TODO: Replace with BullMQ/Redis` comment. Any queued message is lost on process restart.
- `background-tasks.ts` documents its own gap: `// In-process SSE state — fast, but not durable across restarts.`
- Four polling loops (200ms / 60s / 10min / 60s) scan for stuck/stale/orphaned work that a durable queue would never lose.
- Agent tasks retry the whole run on any failure — no step-level checkpointing.
- The workflow approval gate requires a manual HTTP call to resume; there is no timeout or fallback path.
- Sub-agents fire as detached promises. If the process dies mid-execution, they are gone and recovered by the watchdog 2 hours later.

---

## Goal

Replace the home-rolled job queue, polling loops, and fragile background execution with Inngest's durable execution layer. Every job type that currently writes to `job_queue` becomes an Inngest function. The LLM streaming layer (alfred.ts), agent registry, SQLite data schema, and dashboard SSE are untouched.

---

## Architecture

```
User / Discord / Cron
        │
        ▼
   alfred.ts  (unchanged)
        │
        │ inngest.send('agent/task.assigned', payload)
        ▼
┌──────────────────┐          ┌────────────────────────────────┐
│  Inngest Server  │◄────────►│  NeuroClaw /api/inngest (Hono) │
│  (Docker :8288)  │  HTTP    │                                │
│                  │  push    │  - function handlers           │
│  - durable queue │          │  - step.run() checkpoints      │
│  - retry+backoff │          │  - step.waitForEvent()         │
│  - run history   │          │  - step.invoke() fan-out       │
└──────────────────┘          └────────────────────────────────┘
                                         │
                                         ▼
                              SQLite (unchanged)
                    agents, sessions, messages, memories,
                    tasks, hive_mind, runs, workflow_runs
```

### Self-hosted Inngest server

Inngest runs as a Docker container. NeuroClaw registers its functions with the Inngest server on startup via SDK. The Inngest server calls back into NeuroClaw's `/api/inngest` HTTP endpoint to execute functions.

**docker-compose addition:**
```yaml
inngest:
  image: inngest/inngest:latest
  restart: unless-stopped
  ports:
    - "8288:8288"
  environment:
    INNGEST_EVENT_KEY: "${INNGEST_EVENT_KEY}"
    INNGEST_SIGNING_KEY: "${INNGEST_SIGNING_KEY}"
```

### New env vars (`.env.example`)

| Variable | Default | Notes |
|---|---|---|
| `INNGEST_EVENT_KEY` | — | Required. Key NeuroClaw uses to send events |
| `INNGEST_SIGNING_KEY` | — | Required. Used to verify Inngest callbacks |
| `INNGEST_BASE_URL` | `http://inngest:8288` | URL of the self-hosted Inngest server |
| `INNGEST_ENABLED` | `false` | Feature flag. `false` = legacy job_queue path. Set to `true` to start Phase 1 dual-write. Set to `dual` (optional) to dual-write during verification, then `true` to go Inngest-only. |

### New source files

| File | Purpose |
|---|---|
| `src/system/inngest-client.ts` | Singleton `Inngest` instance |
| `src/system/inngest-functions.ts` | All function definitions |
| `src/system/inngest-serve.ts` | Hono adapter — mounts `/api/inngest` |

### Deleted files (after migration completes)

| File | Reason |
|---|---|
| `src/queue.ts` | In-memory FIFO replaced by Inngest queue |
| `src/system/job-worker.ts` | Poll loop replaced by Inngest push delivery |
| `src/system/task-watchdog.ts` | Polling replaced by Inngest retry + lease expiry |

### Modified files

| File | Change |
|---|---|
| `src/db.ts` | `enqueueJob()` — dual-write during Phase 1, Inngest-only in Phase 2 |
| `src/dashboard/server.ts` | Mount `/api/inngest` Hono endpoint |
| `src/system/background-tasks.ts` | Remove in-memory `tasks` Map; keep SSE emit helpers only |
| `src/system/stale-run-sweeper.ts` | Remove `job_queue` sweep; keep `runs` table sweep |
| `src/workflows/executor.ts` | Approval node: replace `ApprovalPausedError` with `step.waitForEvent()` |
| `src/system/sub-agent-runner.ts` | Replace detached promises with `step.invoke()` |
| `src/system/run-continuation.ts` | Become an Inngest function triggered by `run/terminal.done` |
| `src/system/run-delivery.ts` | TTS Discord delivery step gets Inngest retry |
| `src/config.ts` | Add `inngest` config block |

---

## Job type mapping

Every `job_queue` job type maps to an Inngest function. Existing callers of `enqueueJob()` are updated to call `inngest.send()` instead.

| Current job type | Inngest function ID | Trigger event | Retries |
|---|---|---|---|
| `background_agent` | `neuroclaw/background-agent` | `agent/background.run` | 3 |
| `agent_task` | `neuroclaw/agent-task` | `agent/task.assigned` | 3 |
| `tts_synthesize` | `neuroclaw/tts-synthesize` | `tts/synthesize.requested` | 5 |
| `memory_extract` | `neuroclaw/memory-extract` | `memory/extract.requested` | 3 |
| `embedding_generate` | `neuroclaw/embedding-generate` | `embedding/generate.requested` | 3 |
| `workflow_run` | `neuroclaw/workflow-run` | `workflow/run.requested` | 3 |
| `dream_cycle` | `neuroclaw/dream-cycle` | `memory/dream-cycle.triggered` | 2 |
| `maintenance` | `neuroclaw/maintenance` | `system/maintenance.scheduled` | 2 |
| `cron_run` | `neuroclaw/cron-run` | `cron/job.triggered` | 2 |

**New (previously fire-and-forget):**

| Purpose | Inngest function ID | Trigger event | Retries |
|---|---|---|---|
| Run continuation | `neuroclaw/run-continuation` | `run/terminal.done` | 3 |

**Quota 429 handling:** Replace the current `requeueJobWithoutAttemptIncrement()` workaround with Inngest's built-in `RetryAfterError`. Throwing `new RetryAfterError('quota', '60s')` retries after 60 seconds without burning the retry counter.

---

## Step-level execution

Today `_runAgentTask` and `_runBackgroundAgent` are monolithic jobs. If the LLM call fails on attempt 2, the whole job restarts from scratch — session re-created, LLM re-called.

With Inngest, each logical step is a durable checkpoint. Only the failing step retries.

### `neuroclaw/agent-task`

```typescript
inngest.createFunction(
  {
    id: 'neuroclaw/agent-task',
    retries: 3,
    onFailure: markTaskFailed,
  },
  { event: 'agent/task.assigned' },
  async ({ event, step }) => {
    const { taskId, agentId, taskTitle, taskDescription } = event.data;

    // Idempotent: if process dies here and retries, createSession is re-run safely
    const { sessionId } = await step.run('setup-session', async () => {
      const session = createSession(agentId, `Task: ${taskTitle}`, 'agent_task');
      updateTask(taskId, { status: 'doing' });
      return { sessionId: session };
    });

    // Only THIS step retries on LLM failure — setup-session is not re-run
    const response = await step.run('run-llm', async () => {
      const agent = getAgentById(agentId);
      if (!agent) throw new NonRetriableError(`Agent ${agentId} not found`);
      const userMessage = taskDescription
        ? `${taskTitle}\n\n${taskDescription}`
        : taskTitle;
      let text = '';
      await chatStream(userMessage, sessionId, chunk => { text += chunk; },
        agent.system_prompt ?? '', agentId);
      return text;
    });

    // Idempotent: sets task to 'review', triggers holdout reviewer
    await step.run('route-to-review', async () => {
      updateTask(taskId, { status: 'review', output: response });
    });

    return { taskId, output: response };
  }
);
```

**Abort/timeout errors** (currently detected via `isTimeoutAbort(err)`) throw `NonRetriableError` so Inngest does not retry them — same behavior as today, less code.

### `neuroclaw/background-agent`

```typescript
// step.run('setup-task')   → createBackgroundTask(), persist to SQLite
// step.run('run-agent')    → chatStream(), only this step retries
// step.run('complete-task')→ completeBackgroundTask(), SSE emit
```

The in-memory `tasks` Map in `background-tasks.ts` is removed. SSE emit functions (`completeBackgroundTask`, `failBackgroundTask`) are kept but only emit the event — they no longer manage the Map. Task state is durably held by Inngest + SQLite.

---

## Workflow approval gate

**Current flow:**
1. `runApprovalNode()` throws `ApprovalPausedError`
2. Executor catches it, writes `status: 'paused'` + `paused_at_node` to SQLite
3. User manually calls `POST /api/workflows/:id/resume`
4. Executor re-runs from the saved node
5. No timeout, no expiry, no fallback path

**Prerequisite:** `executeWorkflow()` must run inside the `neuroclaw/workflow-run` Inngest function so it has access to the `step` object. The `step` parameter is threaded down from the function handler into `ExecuteOptions` and then into each node runner. This is a one-time refactor of the executor's signature — the workflow YAML schema is unchanged.

**New flow with Inngest:**

```typescript
// In workflows/executor.ts — approval node handler
// step comes from ExecuteOptions, populated by neuroclaw/workflow-run handler
async function runApprovalNode(
  node: ApprovalNode,
  ctx: ExecCtx,
  step: InngestStep,
): Promise<NodeOutput> {
  const timeout = node.timeout ?? '24h';

  const approval = await step.waitForEvent(`await-approval-${node.id}`, {
    event: 'workflow.approved',
    match: 'data.runId',
    timeout,
  });

  if (!approval) {
    // Timed out
    if (node.on_timeout === 'continue') {
      return { output: 'approval_timeout', skipped: true };
    }
    throw new NonRetriableError(`Workflow approval timed out after ${timeout}`);
  }

  return { output: 'approved', approvedBy: approval.data.userId };
}
```

**Dashboard "Approve" button** sends:
```typescript
await inngest.send({ name: 'workflow.approved', data: { runId, userId } });
```

The existing `POST /api/workflows/:id/resume` endpoint is kept as a backward-compatible wrapper that fires the same event. The `ApprovalPausedError` class and manual resume logic in `executor.ts` are removed.

**New workflow schema field** (optional, `src/workflows/schema.ts`):
```typescript
type ApprovalNode = {
  type: 'approval';
  id: string;
  message: string;
  timeout?: string;       // e.g. '24h', '7d' — defaults to '24h'
  on_timeout?: 'fail' | 'continue';  // defaults to 'fail'
};
```

---

## Sub-agent fan-out

**Current:** `runSubAgentAsync()` fires a detached `Promise` and returns a handle. Results go to SQLite + `taskEvents` EventEmitter. Process restart = tasks orphaned until watchdog recovers them (~2h).

**New:** Sub-agent invocations become `step.invoke()` calls. The parent task is paused while sub-agents run. Results are collected when all complete. If a sub-agent fails, only that invocation retries — not the parent.

```typescript
// Parallel fan-out of N sub-agents
const results = await Promise.all(
  subtasks.map((task, i) =>
    step.invoke(`sub-agent-${i}`, {
      function: inngest.createFunction(/* neuroclaw/agent-task */),
      data: {
        taskId: task.id,
        agentId: task.agentId,
        taskTitle: task.title,
        taskDescription: task.description,
      },
    })
  )
);
```

`runSubAgentAsync()` is updated to send an Inngest event and return the Inngest run ID as the handle instead of a detached Promise. Callers that only fire-and-forget still work unchanged — they just don't track results.

---

## Run continuation

**Current:** `run-continuation.ts` subscribes to `runEvents.on('run:terminal')`. When a run finishes, `continuationTurn()` fires as a detached Promise. If it throws, it logs a warning and is not retried.

**New:** An Inngest function triggered by the `run/terminal.done` event:

```typescript
inngest.createFunction(
  { id: 'neuroclaw/run-continuation', retries: 3 },
  { event: 'run/terminal.done' },
  async ({ event, step }) => {
    const { runId } = event.data;
    await step.run('continuation-turn', () => continuationTurn(runId));
  }
);
```

`db.endRun()` sends `inngest.send('run/terminal.done', { data: { runId, status } })` in addition to emitting on `runEvents` (kept for SSE consumers).

---

## TTS delivery retry

**Current:** `_runTtsJob` synthesizes audio then posts to Discord in one job. If the Discord post fails, it logs `warn` and the audio is never delivered.

**New:** Two steps — synthesis is not re-run on delivery failure:

```typescript
inngest.createFunction(
  { id: 'neuroclaw/tts-synthesize', retries: 5 },
  { event: 'tts/synthesize.requested' },
  async ({ event, step }) => {
    const audio = await step.run('synthesize', async () => {
      // Synthesis + cache write
      return synthesizeAndCache(event.data);
    });

    if (event.data.discordContext?.channelId) {
      // This step retries independently if Discord is temporarily down
      await step.run('deliver-discord', async () => {
        await postAudioToChannel(/* ... */);
      });
    }

    return audio;
  }
);
```

---

## Migration strategy

The migration is phased with a feature flag (`INNGEST_ENABLED`) so it can be rolled back at any point.

### Phase 1: Infrastructure, no behavior change
- Add `inngest` container to `docker-compose.yml`
- Install `inngest` npm package
- Create `inngest-client.ts`, `inngest-functions.ts`, `inngest-serve.ts`
- Mount `/api/inngest` in `server.ts`
- `enqueueJob()` **dual-writes**: SQLite row + Inngest event
- All job types registered as Inngest functions
- `job-worker.ts` still runs and processes `job_queue` rows
- Result: Inngest is live and processing jobs in parallel. Verify in Inngest dashboard.

### Phase 2: Flip the queue
- Remove SQLite write from `enqueueJob()` — Inngest event only
- Let `job-worker.ts` drain any remaining `job_queue` rows, then stop it
- Delete `job-worker.ts`, `task-watchdog.ts`, `queue.ts`
- Simplify `stale-run-sweeper.ts` — remove `job_queue` recovery code
- `job_queue` table kept (not dropped) for one release in case of rollback

### Phase 3: Step-level execution
- Wrap `neuroclaw/agent-task` and `neuroclaw/background-agent` in `step.run()` checkpoints
- Remove in-memory `tasks` Map from `background-tasks.ts`
- Update `background-tasks.ts` SSE helpers to read from SQLite/Inngest instead of Map

### Phase 4: Workflow approval gate
- Replace `ApprovalPausedError` + manual resume with `step.waitForEvent()`
- Update `POST /api/workflows/:id/resume` to send Inngest event
- Remove `ApprovalPausedError` class and executor catch block
- Add `timeout` and `on_timeout` fields to workflow schema

### Phase 5: Sub-agent fan-out
- Replace `runSubAgentAsync()` detached promises with `step.invoke()`
- Update `run-continuation.ts` to be triggered by Inngest event

---

## What stays unchanged

| Component | Reason |
|---|---|
| `src/agent/alfred.ts` | LLM streaming is real-time, not queued |
| `src/system/event-bus.ts` (agentBus) | In-process SSE — needs to stay in-process for latency |
| SQLite schema | agents, sessions, messages, memories, hive_mind, tasks |
| `src/dashboard/` SSE routes | Real-time streaming, unaffected |
| Discord integration | Just a consumer — fires events, receives callbacks |
| n8n / Kestra | Out of scope, external systems |
| `src/system/cron-scheduler.ts` | Cron triggers still fire `enqueueJob()` → becomes `inngest.send()` in Phase 2 |

---

## Error handling

| Error type | Behavior |
|---|---|
| LLM provider 429 (quota) | `RetryAfterError('quota', '60s')` — retries after 60s, counter not burned |
| Timeout / abort | `NonRetriableError` — Inngest does not retry, task marked failed immediately |
| Agent not found | `NonRetriableError` — task marked failed, no retry |
| Transient network error | Standard retry with Inngest exponential backoff |
| All retries exhausted | `onFailure` handler sets task status to `'failed'`, logs to hive_mind |

---

## Open questions (deferred)

- **Concurrency limits per function:** Should `neuroclaw/agent-task` cap concurrent runs? Recommended: set `concurrency: { limit: 10 }` to prevent LLM quota saturation. Tune based on observed throughput.
- **`job_queue` table removal:** Phase 2 deprecates the table. Actual `DROP TABLE` deferred to a separate cleanup migration once all in-flight jobs have drained.
- **Inngest dashboard auth:** The self-hosted Inngest server has no auth by default on `localhost`. If NeuroClaw is exposed externally, the Inngest port should be firewalled or put behind the same reverse proxy as the dashboard.

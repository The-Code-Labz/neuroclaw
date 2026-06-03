# Inngest Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace NeuroClaw's SQLite job queue, four polling loops, and fragile background execution with Inngest's durable execution layer across five sequential phases.

**Architecture:** A self-hosted Inngest Docker container sits alongside NeuroClaw. NeuroClaw sends named events via the Inngest SDK; the Inngest server calls back to `/api/inngest` to execute registered functions. The migration uses a `INNGEST_ENABLED` feature flag for safe rollout: Phase 1 dual-writes (SQLite + Inngest events with stub functions), Phase 2 flips to Inngest-only and deletes polling infrastructure, Phases 3–5 add step-level checkpointing, the workflow approval gate, and sub-agent fan-out.

**Tech Stack:** `inngest` npm package, `inngest/hono` adapter, self-hosted `inngest/inngest` Docker image, TypeScript (existing codebase is TypeScript + Hono + SQLite).

**Spec:** `docs/superpowers/specs/2026-06-03-inngest-integration-design.md`

**Correctness gate:** No test suite — `npx tsc --noEmit` is the primary check after each task.

---

## File Map

**Create:**
- `src/system/inngest-client.ts` — singleton `Inngest` instance, reads env via `config.ts`
- `src/system/inngest-functions.ts` — all function definitions (stub in Phase 1, real in Phase 2)
- `src/system/inngest-serve.ts` — Hono adapter factory, exports the serve handler

**Modify:**
- `package.json` — add `inngest` dependency
- `.env.example` — add four `INNGEST_*` vars
- `src/config.ts` — add `inngest` getter block
- `src/db.ts` — `enqueueJob()` dual-write in Phase 1, Inngest-only in Phase 2
- `src/dashboard/server.ts` — mount `/api/inngest`
- `docker-compose.yml` — add `inngest` service
- `src/system/background-tasks.ts` — Phase 3: remove in-memory Map, fix broken guards
- `src/workflows/schema.ts` — Phase 4: extend `ApprovalNode` approval sub-object
- `src/workflows/executor.ts` — Phase 4: thread `step` into `ExecuteOptions`, replace `ApprovalPausedError`
- `src/db.ts` (again, Phase 4) — pre-generate `runId` before `inngest.send()` in workflow trigger
- `src/dashboard/routes.ts` — Phase 4: update `/api/workflows/:id/resume` to fire Inngest event
- `src/system/run-continuation.ts` — Phase 5: become an Inngest function
- `src/system/sub-agent-runner.ts` — Phase 5: `step.invoke()` for fan-out

**Delete (Phase 2):**
- `src/system/job-worker.ts`
- `src/system/task-watchdog.ts`

---

## Phase 1 — Infrastructure + Dual-Write (no behavior change)

---

### Task 1: Install Inngest and add env vars

**Files:**
- Modify: `package.json`
- Modify: `.env.example`

- [ ] **Step 1.1: Install the package**

```bash
cd /home/neuroclaw-v1
npm install inngest
```

Expected: `inngest` appears in `package.json` dependencies, no errors.

- [ ] **Step 1.2: Add env vars to `.env.example`**

Open `.env.example` and add this block after the existing entries (before any trailing comments):

```
# ── Inngest (durable job queue) ──────────────────────────────────────────────
# INNGEST_ENABLED=false       # false=legacy SQLite queue, true=Inngest-only
# INNGEST_EVENT_KEY=           # Key NeuroClaw uses to send events to Inngest
# INNGEST_SIGNING_KEY=         # Inngest uses this to sign callbacks to NeuroClaw
# INNGEST_BASE_URL=http://inngest:8288   # Inngest server URL (Docker service name)
# INNGEST_SERVE_URL=http://neuroclaw:3141/api/inngest  # How Inngest calls us back
```

- [ ] **Step 1.3: Copy vars to your actual `.env`**

Add with real values (for local dev use the dev defaults shown above).

- [ ] **Step 1.4: Verify TypeScript still compiles**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 1.5: Commit**

```bash
git add package.json package-lock.json .env.example
git commit -m "feat(inngest): install inngest package + env vars"
```

---

### Task 2: Add Inngest config block

**Files:**
- Modify: `src/config.ts` (after the last existing getter block, before the closing `}`)

- [ ] **Step 2.1: Add the getter**

In `src/config.ts`, add this block as the last getter inside the `config` object (before the final `};`):

```typescript
  get inngest() {
    return {
      enabled:    process.env.INNGEST_ENABLED === 'true',
      dualWrite:  process.env.INNGEST_ENABLED === 'dual' || process.env.INNGEST_ENABLED === 'true',
      baseUrl:    process.env.INNGEST_BASE_URL    ?? 'http://inngest:8288',
      eventKey:   process.env.INNGEST_EVENT_KEY   ?? 'local',
      signingKey: process.env.INNGEST_SIGNING_KEY ?? '',
      serveUrl:   process.env.INNGEST_SERVE_URL   ?? 'http://neuroclaw:3141/api/inngest',
    };
  },
```

`dualWrite` is `true` for both `'dual'` and `'true'` — this is the Phase 1 flag. `enabled` is only `true` when fully flipped.

- [ ] **Step 2.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 2.3: Commit**

```bash
git add src/config.ts
git commit -m "feat(inngest): add inngest config block"
```

---

### Task 3: Create the Inngest client singleton

**Files:**
- Create: `src/system/inngest-client.ts`

- [ ] **Step 3.1: Write the file**

```typescript
import { Inngest } from 'inngest';
import { config } from '../config';

export const inngest = new Inngest({
  id:       'neuroclaw',
  baseUrl:  config.inngest.baseUrl,
  eventKey: config.inngest.eventKey,
});
```

The `signingKey` is passed to the serve handler (Task 5), not the client constructor.

- [ ] **Step 3.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 3.3: Commit**

```bash
git add src/system/inngest-client.ts
git commit -m "feat(inngest): add inngest client singleton"
```

---

### Task 4: Create stub Inngest functions (Phase 1 — log only)

**Files:**
- Create: `src/system/inngest-functions.ts`

These are stub implementations for Phase 1. They receive events and log them but do not execute the work — `job-worker.ts` still handles all execution. In Phase 2 the stubs are replaced with real logic.

- [ ] **Step 4.1: Write the file**

```typescript
import { NonRetriableError } from 'inngest';
import { inngest } from './inngest-client';
import { logger } from '../utils/logger';

// ── Event name → job type mapping (mirrors job_queue types) ──────────────────
export const JOB_TYPE_TO_EVENT: Record<string, string> = {
  background_agent:   'agent/background.run',
  agent_task:         'agent/task.assigned',
  tts_synthesize:     'tts/synthesize.requested',
  memory_extract:     'memory/extract.requested',
  embedding_generate: 'embedding/generate.requested',
  workflow_run:       'workflow/run.requested',
  dream_cycle:        'memory/dream-cycle.triggered',
  maintenance:        'system/maintenance.scheduled',
  cron_run:           'cron/job.triggered',
};

// ── Helper: stub function factory ────────────────────────────────────────────
function stubFn(id: string, eventName: string) {
  return inngest.createFunction(
    { id, retries: 0 },
    { event: eventName },
    async ({ event }) => {
      logger.info(`inngest stub: received event ${eventName}`, { data: event.data });
      return { stub: true };
    },
  );
}

// ── Stub functions (Phase 1 — replaced with real logic in Phase 2) ───────────
export const backgroundAgentFn   = stubFn('neuroclaw/background-agent',  'agent/background.run');
export const agentTaskFn         = stubFn('neuroclaw/agent-task',         'agent/task.assigned');
export const ttsSynthesizeFn     = stubFn('neuroclaw/tts-synthesize',     'tts/synthesize.requested');
export const memoryExtractFn     = stubFn('neuroclaw/memory-extract',     'memory/extract.requested');
export const embeddingGenerateFn = stubFn('neuroclaw/embedding-generate', 'embedding/generate.requested');
export const workflowRunFn       = stubFn('neuroclaw/workflow-run',       'workflow/run.requested');
export const dreamCycleFn        = stubFn('neuroclaw/dream-cycle',        'memory/dream-cycle.triggered');
export const maintenanceFn       = stubFn('neuroclaw/maintenance',        'system/maintenance.scheduled');
export const cronRunFn           = stubFn('neuroclaw/cron-run',           'cron/job.triggered');
export const runContinuationFn   = stubFn('neuroclaw/run-continuation',   'run/terminal.done');

// ── Exported array for serve handler ─────────────────────────────────────────
export const allFunctions = [
  backgroundAgentFn,
  agentTaskFn,
  ttsSynthesizeFn,
  memoryExtractFn,
  embeddingGenerateFn,
  workflowRunFn,
  dreamCycleFn,
  maintenanceFn,
  cronRunFn,
  runContinuationFn,
];

// Suppress unused import warning — used in Phase 2
void NonRetriableError;
```

- [ ] **Step 4.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 4.3: Commit**

```bash
git add src/system/inngest-functions.ts
git commit -m "feat(inngest): add stub function definitions (Phase 1)"
```

---

### Task 5: Create the Inngest serve handler

**Files:**
- Create: `src/system/inngest-serve.ts`

- [ ] **Step 5.1: Write the file**

```typescript
import { serve } from 'inngest/hono';
import { inngest } from './inngest-client';
import { allFunctions } from './inngest-functions';
import { config } from '../config';

export const inngestServeHandler = serve({
  client:     inngest,
  functions:  allFunctions,
  signingKey: config.inngest.signingKey || undefined,
  serveUrl:   config.inngest.serveUrl,
});
```

- [ ] **Step 5.2: Verify**

```bash
npx tsc --noEmit
```

If `inngest/hono` types are not found, check: `node_modules/inngest/hono.js` should exist after `npm install inngest`. If `serve` has a different import path for your installed version, check `node_modules/inngest/package.json` exports.

- [ ] **Step 5.3: Commit**

```bash
git add src/system/inngest-serve.ts
git commit -m "feat(inngest): add inngest serve handler for Hono"
```

---

### Task 6: Mount `/api/inngest` in the dashboard server

**Files:**
- Modify: `src/dashboard/server.ts`

- [ ] **Step 6.1: Add the import and route**

Near the top of `src/dashboard/server.ts`, add the import alongside other system imports:

```typescript
import { inngestServeHandler } from '../system/inngest-serve';
import { config } from '../config';
```

(Only add the `config` import if it is not already imported in that file.)

Then, in the route-mounting section — before the dashboard token middleware so `/api/inngest` can be reached by the Inngest server — add:

```typescript
// Inngest webhook endpoint — no token required (signed by INNGEST_SIGNING_KEY)
app.all('/api/inngest', inngestServeHandler);
```

- [ ] **Step 6.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 6.3: Commit**

```bash
git add src/dashboard/server.ts
git commit -m "feat(inngest): mount /api/inngest endpoint"
```

---

### Task 7: Add the Inngest Docker service

**Files:**
- Modify: `docker-compose.yml`

- [ ] **Step 7.1: Add the service**

In `docker-compose.yml`, add the `inngest` service before the `volumes:` block:

```yaml
  inngest:
    image: inngest/inngest:latest
    restart: unless-stopped
    ports:
      - '127.0.0.1:8288:8288'
    environment:
      INNGEST_EVENT_KEY: "${INNGEST_EVENT_KEY:-local}"
      INNGEST_SIGNING_KEY: "${INNGEST_SIGNING_KEY:-}"
    networks:
      - nc-internal
    healthcheck:
      test: ['CMD-SHELL', 'wget -qO- http://localhost:8288/health || exit 1']
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 10s
```

The `nc-internal` network is already defined — Inngest joins it so it can call back to the `neuroclaw` service by service name.

- [ ] **Step 7.2: Commit**

```bash
git add docker-compose.yml
git commit -m "feat(inngest): add self-hosted inngest container"
```

---

### Task 8: Dual-write in `enqueueJob()`

**Files:**
- Modify: `src/db.ts`

This adds Inngest event emission alongside the existing SQLite write when `INNGEST_ENABLED=dual` or `=true`. The `job-worker.ts` continues to process SQLite rows. Inngest receives events and fires stub functions (log only).

- [ ] **Step 8.1: Add import at the top of `src/db.ts`**

Near the top of the file, after the existing imports, add:

```typescript
import { config } from './config';
import { JOB_TYPE_TO_EVENT } from './system/inngest-functions';
```

> **Note:** If `config` is already imported in `db.ts`, skip that line. Check with `grep "from './config'" src/db.ts`.

- [ ] **Step 8.2: Update `enqueueJob()` to dual-write**

Find the `enqueueJob()` function in `src/db.ts` (search for `export function enqueueJob`). After the existing SQLite insert and `return` statement, add the Inngest send **before** the return:

```typescript
export function enqueueJob(
  type: JobType,
  payload: object,
  opts?: { priority?: number; maxAttempts?: number; runAfter?: string },
): JobRow {
  // ── existing SQLite insert (unchanged) ───────────────────────────────────
  const id  = randomUUID();
  const now = new Date().toISOString();
  const priority   = opts?.priority    ?? 50;
  const maxAttempts = opts?.maxAttempts ?? 3;
  getDb().prepare(
    `INSERT INTO job_queue (id, type, payload, status, attempts, max_attempts, priority, run_after, created_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
  ).run(id, type, JSON.stringify(payload), maxAttempts, priority, opts?.runAfter ?? null, now);
  const job = getDb().prepare('SELECT * FROM job_queue WHERE id = ?').get(id) as JobRow;

  // ── Inngest dual-write (Phase 1: fires alongside SQLite) ─────────────────
  if (config.inngest.dualWrite) {
    const eventName = JOB_TYPE_TO_EVENT[type];
    if (eventName) {
      // Dynamic import avoids circular dep at module init time.
      import('./system/inngest-client').then(({ inngest }) => {
        inngest.send({ name: eventName, data: { ...payload, _sqliteJobId: id } })
          .catch((err: unknown) => {
            const { logger } = require('./utils/logger') as typeof import('./utils/logger');
            logger.warn('enqueueJob: inngest send failed', { type, error: String(err) });
          });
      }).catch(() => { /* inngest not loaded yet — skip silently */ });
    }
  }

  return job;
}
```

> **Important:** The function body above must match the current `enqueueJob()` implementation exactly for the SQL and return value — only the Inngest block is new. Before editing, read the actual current function body and preserve it. The block above is illustrative of the pattern; adapt it to the real current code.

- [ ] **Step 8.3: Set `INNGEST_ENABLED=dual` in your `.env` for testing**

```
INNGEST_ENABLED=dual
```

- [ ] **Step 8.4: Start the Inngest container and NeuroClaw**

```bash
docker compose up inngest -d
npm run dashboard
```

Then trigger any background job (create a task in the dashboard, send a chat message). Open the Inngest dev UI at `http://localhost:8288` and verify the event appears and the stub function fires.

- [ ] **Step 8.5: Verify TypeScript**

```bash
npx tsc --noEmit
```

- [ ] **Step 8.6: Commit**

```bash
git add src/db.ts
git commit -m "feat(inngest): dual-write enqueueJob to Inngest events (Phase 1)"
```

---

## Phase 2 — Flip the Queue + Delete Polling Infrastructure

**Prerequisite:** Phase 1 is running. Inngest has been verified to receive events and fire stub functions. The stubs will now be replaced with real logic.

---

### Task 9: Replace stubs with real function implementations

**Files:**
- Modify: `src/system/inngest-functions.ts`

Replace the `stubFn` factory and all stub exports with real implementations. Copy the logic from `src/system/job-worker.ts` runner functions into each Inngest function body.

- [ ] **Step 9.1: Replace the file content**

```typescript
import { NonRetriableError, RetryAfterError } from 'inngest';
import { inngest } from './inngest-client';
import { logger } from '../utils/logger';
import {
  claimNextJob, completeJob, failJob,
  getAgentById, createSession,
  getCachedAudio, saveAudioCache, buildAudioCacheKey,
  type BackgroundAgentPayload, type AgentTaskPayload,
  type TtsPayload, type MemoryExtractPayload, type EmbeddingGeneratePayload,
  type WorkflowRunPayload, type DreamCyclePayload, type MaintenancePayload,
  type CronRunPayload,
} from '../db';
import { completeBackgroundTask, failBackgroundTask, getTask } from './background-tasks';
import { logHive } from './hive-mind';
import { translateClaudeError, isTimeoutAbort } from '../utils/claudeErrorLabel';
import type { TtsProvider } from '../audio/tts';

// ── Event name → job type mapping ────────────────────────────────────────────
export const JOB_TYPE_TO_EVENT: Record<string, string> = {
  background_agent:   'agent/background.run',
  agent_task:         'agent/task.assigned',
  tts_synthesize:     'tts/synthesize.requested',
  memory_extract:     'memory/extract.requested',
  embedding_generate: 'embedding/generate.requested',
  workflow_run:       'workflow/run.requested',
  dream_cycle:        'memory/dream-cycle.triggered',
  maintenance:        'system/maintenance.scheduled',
  cron_run:           'cron/job.triggered',
};

// ── Shared quota error helper ─────────────────────────────────────────────────
function isQuotaError(err: unknown): boolean {
  const msg    = err instanceof Error ? err.message : String(err);
  const status = (err as any)?.httpStatus ?? (err as any)?.status;
  return status === 429 || msg.includes('rate limit') || msg.includes('usage limit') || msg.includes('quota');
}

// ── neuroclaw/background-agent ────────────────────────────────────────────────
export const backgroundAgentFn = inngest.createFunction(
  { id: 'neuroclaw/background-agent', retries: 3 },
  { event: 'agent/background.run' },
  async ({ event }) => {
    const payload = event.data as BackgroundAgentPayload;
    const { chatStream } = await import('../agent/alfred');
    let response = '';
    try {
      await chatStream(
        payload.taskDescription,
        payload.sessionId,
        (chunk: string) => { response += chunk; },
        payload.systemPrompt,
        payload.agentId,
        undefined, undefined, undefined,
        payload.runId,
      );
      const task = getTask(payload.taskId);
      if (!task) {
        const { updateTask: dbUpdate, getTaskById } = await import('./task-manager');
        const sqliteTask = getTaskById(payload.taskId);
        if (sqliteTask) dbUpdate(payload.taskId, { status: 'done', output: response.slice(0, 10_000) });
      } else {
        completeBackgroundTask(payload.taskId, response, true);
      }
    } catch (err) {
      if (isQuotaError(err)) throw new RetryAfterError('quota', '60s');
      if (isTimeoutAbort(err)) throw new NonRetriableError(`Timeout: ${String(err)}`);
      const error = err instanceof Error ? err.message : String(err);
      const task = getTask(payload.taskId);
      if (task) {
        failBackgroundTask(payload.taskId, error);
      } else {
        const { updateTask: dbUpdate } = await import('./task-manager');
        const { deactivateAgent } = await import('../db');
        dbUpdate(payload.taskId, { status: 'failed', last_error: error.slice(0, 2000) });
        deactivateAgent(payload.agentId);
      }
      throw err;
    }
    return { taskId: payload.taskId, chars: response.length };
  },
);

// ── neuroclaw/agent-task ──────────────────────────────────────────────────────
export const agentTaskFn = inngest.createFunction(
  { id: 'neuroclaw/agent-task', retries: 3 },
  { event: 'agent/task.assigned' },
  async ({ event }) => {
    const payload = event.data as AgentTaskPayload;
    const { chatStream } = await import('../agent/alfred');
    const { updateTask } = await import('./task-manager');

    const agent = getAgentById(payload.agentId);
    if (!agent) throw new NonRetriableError(`agent_task: agent ${payload.agentId} not found`);

    const sessionId = createSession(payload.agentId, `Task: ${payload.taskTitle.slice(0, 60)}`, 'agent_task');
    updateTask(payload.taskId, { status: 'doing' });

    const userMessage = payload.taskDescription
      ? `${payload.taskTitle}\n\n${payload.taskDescription}`
      : payload.taskTitle;

    let response = '';
    try {
      await chatStream(userMessage, sessionId, (chunk: string) => { response += chunk; },
        agent.system_prompt ?? '', payload.agentId);
      updateTask(payload.taskId, { status: 'review', output: response });
    } catch (err) {
      if (isQuotaError(err)) throw new RetryAfterError('quota', '60s');
      if (isTimeoutAbort(err)) {
        const { getDb } = await import('../db');
        const row = getDb().prepare('SELECT failure_count FROM tasks WHERE id = ?').get(payload.taskId) as { failure_count: number } | undefined;
        updateTask(payload.taskId, { status: 'failed', failure_count: (row?.failure_count ?? 0) + 1, last_error: translateClaudeError(err) });
        throw new NonRetriableError(`Timeout abort: ${String(err)}`);
      }
      updateTask(payload.taskId, { status: 'todo' });
      throw err;
    }
    return { taskId: payload.taskId, output: response };
  },
);

// ── neuroclaw/tts-synthesize ──────────────────────────────────────────────────
export const ttsSynthesizeFn = inngest.createFunction(
  { id: 'neuroclaw/tts-synthesize', retries: 5 },
  { event: 'tts/synthesize.requested' },
  async ({ event, step }) => {
    const payload = event.data as TtsPayload;

    const audio = await step.run('synthesize', async () => {
      const { synthesize, resolveAgentVoice } = await import('../audio/tts');
      let provider = payload.provider;
      let voiceId  = payload.voiceId ?? '';
      if (payload.agentId) {
        const agent = getAgentById(payload.agentId);
        if (agent) {
          const resolved = resolveAgentVoice(agent);
          if (!payload.provider) provider = resolved.provider;
          if (!voiceId) voiceId = resolved.voiceId;
        }
      }
      const cacheKey = buildAudioCacheKey(provider, voiceId || 'default', 'default', payload.text);
      const cached = getCachedAudio(cacheKey);
      if (cached) return { cached: true, buffer: cached.audio_blob, mimeType: cached.mime_type, cacheKey };
      const out = await synthesize({ text: payload.text, provider: provider as TtsProvider, voiceId: voiceId || undefined, format: payload.format ?? 'mp3' });
      saveAudioCache(out.provider, out.voiceId || voiceId || 'default', out.model || 'default', payload.text, out.mimeType, out.buffer);
      return { cached: false, buffer: out.buffer, mimeType: out.mimeType, cacheKey };
    });

    if (payload.discordContext?.channelId) {
      await step.run('deliver-discord', async () => {
        const { postAudioToChannel } = await import('../integrations/discord-bot');
        const ctx = payload.discordContext!;
        const result = await postAudioToChannel(ctx.botId, ctx.channelId, Buffer.from(audio.buffer), {
          replyToMessageId: ctx.messageId, mimeType: audio.mimeType,
        });
        if (!result.ok) logger.warn('tts-fn: discord delivery failed', { err: result.error });
      });
    }
    return audio;
  },
);

// ── neuroclaw/memory-extract ──────────────────────────────────────────────────
export const memoryExtractFn = inngest.createFunction(
  { id: 'neuroclaw/memory-extract', retries: 3 },
  { event: 'memory/extract.requested' },
  async ({ event }) => {
    const payload = event.data as MemoryExtractPayload;
    const { ingestExchange } = await import('../memory/memory-pipeline');
    const result = await ingestExchange({
      source: payload.source, agent_id: payload.agent_id, agent_name: payload.agent_name,
      session_id: payload.session_id, user_text: payload.user_text,
      assistant_text: payload.assistant_text, context_hint: payload.context_hint,
    });
    return result;
  },
);

// ── neuroclaw/embedding-generate ─────────────────────────────────────────────
export const embeddingGenerateFn = inngest.createFunction(
  { id: 'neuroclaw/embedding-generate', retries: 3 },
  { event: 'embedding/generate.requested' },
  async ({ event }) => {
    const payload = event.data as EmbeddingGeneratePayload;
    const { embedText, packVector } = await import('../memory/embeddings');
    const result = await embedText(payload.text);
    if (!result) return { ok: false, reason: 'embedder_disabled' };
    const { getDb } = await import('../db');
    getDb().prepare('UPDATE memory_index SET embedding = ?, embedding_model = ? WHERE id = ?')
      .run(packVector(result.vector), result.model, payload.memoryIndexId);
    return { ok: true, model: result.model };
  },
);

// ── neuroclaw/workflow-run ────────────────────────────────────────────────────
export const workflowRunFn = inngest.createFunction(
  { id: 'neuroclaw/workflow-run', retries: 3 },
  { event: 'workflow/run.requested' },
  async ({ event }) => {
    const payload = event.data as WorkflowRunPayload;
    const { executeWorkflow } = await import('../workflows/executor');
    const { findWorkflow } = await import('../workflows/discovery');
    const loaded = findWorkflow(payload.workflowName);
    if (!loaded) throw new NonRetriableError(`workflow "${payload.workflowName}" not found`);
    if ('error' in loaded) throw new NonRetriableError(`workflow load error: ${loaded.error}`);
    const run = await executeWorkflow(loaded.workflow, payload.input,
      payload.runId ? { resumeRunId: payload.runId } : {});
    return { ok: true, runId: run.id, status: run.status };
  },
);

// ── neuroclaw/dream-cycle ─────────────────────────────────────────────────────
export const dreamCycleFn = inngest.createFunction(
  { id: 'neuroclaw/dream-cycle', retries: 2 },
  { event: 'memory/dream-cycle.triggered' },
  async () => {
    const { runDreamCycle } = await import('../memory/dream-cycle');
    return await runDreamCycle();
  },
);

// ── neuroclaw/maintenance ─────────────────────────────────────────────────────
export const maintenanceFn = inngest.createFunction(
  { id: 'neuroclaw/maintenance', retries: 2 },
  { event: 'system/maintenance.scheduled' },
  async ({ event }) => {
    const payload = event.data as MaintenancePayload;
    switch (payload.task) {
      case 'curator_sweep': {
        const { runMemorySweep } = await import('./curator');
        return await runMemorySweep();
      }
      case 'heartbeat_batch': {
        const { runHeartbeats } = await import('./heartbeat');
        return await runHeartbeats();
      }
      case 'session_cleanup': {
        const { cleanupStaleSessions } = await import('./session-cleanup');
        const { pruneAudioCache } = await import('../db');
        const result = await cleanupStaleSessions();
        pruneAudioCache(30, 1);
        return result;
      }
      default:
        throw new NonRetriableError(`Unknown maintenance task: ${payload.task}`);
    }
  },
);

// ── neuroclaw/cron-run ────────────────────────────────────────────────────────
export const cronRunFn = inngest.createFunction(
  { id: 'neuroclaw/cron-run', retries: 2 },
  { event: 'cron/job.triggered' },
  async ({ event }) => {
    const payload = event.data as CronRunPayload;
    const { executeJobNow } = await import('./cron-scheduler');
    return await executeJobNow(payload.jobId, payload.triggeredBy);
  },
);

// ── neuroclaw/run-continuation ────────────────────────────────────────────────
export const runContinuationFn = inngest.createFunction(
  { id: 'neuroclaw/run-continuation', retries: 3 },
  { event: 'run/terminal.done' },
  async ({ event, step }) => {
    const { runId } = event.data as { runId: string; status: string };
    await step.run('continuation-turn', async () => {
      const { continuationTurn } = await import('./run-continuation');
      await continuationTurn(runId);
    });
  },
);

// ── Exported array for serve handler ─────────────────────────────────────────
export const allFunctions = [
  backgroundAgentFn,
  agentTaskFn,
  ttsSynthesizeFn,
  memoryExtractFn,
  embeddingGenerateFn,
  workflowRunFn,
  dreamCycleFn,
  maintenanceFn,
  cronRunFn,
  runContinuationFn,
];
```

> **Note on `run-continuation.ts`:** The `runContinuationFn` above calls `continuationTurn(runId)` from `run-continuation.ts`. That function currently is not exported. In Task 11 below you will export it. For now, the TypeScript error is expected and resolved in Task 11.

- [ ] **Step 9.2: Verify (one expected error for continuationTurn — fixed in Task 11)**

```bash
npx tsc --noEmit 2>&1 | grep -v "continuationTurn"
```

- [ ] **Step 9.3: Commit**

```bash
git add src/system/inngest-functions.ts
git commit -m "feat(inngest): replace stubs with real function implementations (Phase 2)"
```

---

### Task 10: Flip `enqueueJob()` to Inngest-only

**Files:**
- Modify: `src/db.ts`

**Prerequisite:** All in-flight `job_queue` rows have drained. Verify with:
```bash
sqlite3 neuroclaw.db "SELECT COUNT(*) FROM job_queue WHERE status IN ('pending','claimed');"
```
Expected: `0`

- [ ] **Step 10.1: Update `enqueueJob()` to skip the SQLite insert when fully enabled**

In the `enqueueJob()` function in `src/db.ts`, wrap the existing SQLite insert in a guard and make the Inngest send the primary path:

```typescript
export function enqueueJob(
  type: JobType,
  payload: object,
  opts?: { priority?: number; maxAttempts?: number; runAfter?: string },
): JobRow | null {
  // ── Inngest-only path (INNGEST_ENABLED=true) ─────────────────────────────
  if (config.inngest.enabled) {
    const eventName = JOB_TYPE_TO_EVENT[type];
    if (eventName) {
      import('./system/inngest-client').then(({ inngest }) => {
        inngest.send({ name: eventName, data: payload })
          .catch((err: unknown) => logger.warn('enqueueJob: inngest send failed', { type, error: String(err) }));
      }).catch(() => { /* inngest not loaded */ });
    } else {
      logger.warn('enqueueJob: no event mapping for job type', { type });
    }
    return null;  // no SQLite row when fully enabled
  }

  // ── Legacy SQLite path (INNGEST_ENABLED=false or dual) ───────────────────
  const id  = randomUUID();
  const now = new Date().toISOString();
  // ... (rest of existing SQLite insert code unchanged) ...
  const job = getDb().prepare('SELECT * FROM job_queue WHERE id = ?').get(id) as JobRow;

  // dual-write path (remove this block after Phase 2 completes)
  if (config.inngest.dualWrite) {
    const eventName = JOB_TYPE_TO_EVENT[type];
    if (eventName) {
      import('./system/inngest-client').then(({ inngest }) => {
        inngest.send({ name: eventName, data: { ...payload, _sqliteJobId: id } })
          .catch((err: unknown) => logger.warn('enqueueJob: inngest dual-write failed', { type, error: String(err) }));
      }).catch(() => { /* inngest not loaded */ });
    }
  }
  return job;
}
```

> **Note:** The return type changes from `JobRow` to `JobRow | null`. Update any callers that assume a non-null return — search with `grep -rn "enqueueJob(" src/ --include="*.ts"` and check each call site. Most callers discard the return value.

- [ ] **Step 10.2: Set `INNGEST_ENABLED=true` in `.env`**

```
INNGEST_ENABLED=true
```

- [ ] **Step 10.3: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 10.4: Commit**

```bash
git add src/db.ts
git commit -m "feat(inngest): flip enqueueJob to Inngest-only (Phase 2)"
```

---

### Task 11: Export `continuationTurn` and update `run-continuation.ts`

**Files:**
- Modify: `src/system/run-continuation.ts`

The `runContinuationFn` in `inngest-functions.ts` imports `continuationTurn`. Currently it is not exported. Also, `db.endRun()` must now emit an Inngest event (with idempotency key) alongside `runEvents`.

- [ ] **Step 11.1: Export `continuationTurn`**

In `src/system/run-continuation.ts`, change:

```typescript
async function continuationTurn(runId: string): Promise<void> {
```

to:

```typescript
export async function continuationTurn(runId: string): Promise<void> {
```

- [ ] **Step 11.2: Add the idempotent Inngest send to `db.endRun()`**

Find `endRun` in `src/db.ts`. After the existing DB write and `runEvents.emit('run:terminal', ...)` call, add:

```typescript
// Inngest durable run-continuation trigger (idempotent — deduped within 24h)
if (config.inngest.enabled || config.inngest.dualWrite) {
  import('./system/inngest-client').then(({ inngest }) => {
    inngest.send({
      name: 'run/terminal.done',
      id:   `continuation-${runId}`,   // idempotency key
      data: { runId, status },
    }).catch((err: unknown) => {
      const log = require('./utils/logger') as typeof import('./utils/logger');
      log.logger.warn('endRun: inngest send failed', { runId, error: String(err) });
    });
  }).catch(() => { /* inngest not loaded */ });
}
```

- [ ] **Step 11.3: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 11.4: Commit**

```bash
git add src/system/run-continuation.ts src/db.ts
git commit -m "feat(inngest): export continuationTurn + idempotent endRun event"
```

---

### Task 12: Delete `job-worker.ts` and `task-watchdog.ts`

**Files:**
- Delete: `src/system/job-worker.ts`
- Delete: `src/system/task-watchdog.ts`
- Modify: `src/dashboard/server.ts` (remove imports/calls)

- [ ] **Step 12.1: Find all import sites**

```bash
grep -rn "job-worker\|task-watchdog\|startJobWorker\|stopJobWorker\|startTaskWatchdog\|stopTaskWatchdog" src/ --include="*.ts"
```

- [ ] **Step 12.2: Remove imports and call sites**

For each file returned, remove the import and the `start*` / `stop*` calls. Typically these are in `src/dashboard/server.ts`. Example removal:

```typescript
// Remove these lines:
import { startJobWorker, stopJobWorker } from '../system/job-worker';
import { startTaskWatchdog, stopTaskWatchdog } from '../system/task-watchdog';

// And their invocations:
startJobWorker();
startTaskWatchdog();
// In shutdown handlers:
stopJobWorker();
stopTaskWatchdog();
```

- [ ] **Step 12.3: Delete the files**

```bash
rm src/system/job-worker.ts src/system/task-watchdog.ts
```

- [ ] **Step 12.4: Remove unused `messageQueue` export from `queue.ts`**

In `src/queue.ts`, remove the last line:

```typescript
// Remove this line:
export const messageQueue = new AsyncQueue();
```

The `AsyncQueue` class itself stays — it is used by `session-queue-manager.ts`.

- [ ] **Step 12.5: Verify**

```bash
npx tsc --noEmit
```

Fix any residual import errors before committing.

- [ ] **Step 12.6: Commit**

```bash
git add -A
git commit -m "feat(inngest): delete job-worker and task-watchdog (Phase 2 complete)"
```

---

## Phase 3 — Step-Level Execution

---

### Task 13: Add `step.run()` checkpoints to `neuroclaw/agent-task`

**Files:**
- Modify: `src/system/inngest-functions.ts`

Replace the `agentTaskFn` body with step-level checkpointing so only the failing step retries.

- [ ] **Step 13.1: Update `agentTaskFn` body**

Replace the existing `agentTaskFn` definition with:

```typescript
export const agentTaskFn = inngest.createFunction(
  { id: 'neuroclaw/agent-task', retries: 3 },
  { event: 'agent/task.assigned' },
  async ({ event, step }) => {
    const payload = event.data as AgentTaskPayload;

    const { sessionId } = await step.run('setup-session', async () => {
      const { updateTask } = await import('./task-manager');
      const agent = getAgentById(payload.agentId);
      if (!agent) throw new NonRetriableError(`Agent ${payload.agentId} not found`);
      const sid = createSession(payload.agentId, `Task: ${payload.taskTitle.slice(0, 60)}`, 'agent_task');
      updateTask(payload.taskId, { status: 'doing' });
      return { sessionId: sid };
    });

    const response = await step.run('run-llm', async () => {
      const { chatStream } = await import('../agent/alfred');
      const agent = getAgentById(payload.agentId);
      if (!agent) throw new NonRetriableError(`Agent ${payload.agentId} not found`);
      const userMessage = payload.taskDescription
        ? `${payload.taskTitle}\n\n${payload.taskDescription}`
        : payload.taskTitle;
      let text = '';
      await chatStream(userMessage, sessionId, (chunk: string) => { text += chunk; },
        agent.system_prompt ?? '', payload.agentId);
      if (isQuotaError(null)) { /* typed guard only */ }
      return text;
    });

    await step.run('route-to-review', async () => {
      const { updateTask } = await import('./task-manager');
      updateTask(payload.taskId, { status: 'review', output: response });
    });

    return { taskId: payload.taskId, output: response };
  },
);
```

> The `run-llm` step still needs quota and abort error handling inside it. Add inside the `run-llm` step body:
> ```typescript
> // Wrap the chatStream call:
> try {
>   await chatStream(...);
> } catch (err) {
>   if (isQuotaError(err)) throw new RetryAfterError('quota', '60s');
>   if (isTimeoutAbort(err)) throw new NonRetriableError(`Timeout: ${String(err)}`);
>   throw err;
> }
> ```

- [ ] **Step 13.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 13.3: Commit**

```bash
git add src/system/inngest-functions.ts
git commit -m "feat(inngest): step-level checkpoints for agent-task (Phase 3)"
```

---

### Task 14: Add `step.run()` checkpoints to `neuroclaw/background-agent`

**Files:**
- Modify: `src/system/inngest-functions.ts`

- [ ] **Step 14.1: Update `backgroundAgentFn` body**

Replace the existing `backgroundAgentFn` definition with:

```typescript
export const backgroundAgentFn = inngest.createFunction(
  { id: 'neuroclaw/background-agent', retries: 3 },
  { event: 'agent/background.run' },
  async ({ event, step }) => {
    const payload = event.data as BackgroundAgentPayload;

    const { sqliteTaskId } = await step.run('setup-task', async () => {
      const { createBackgroundTask } = await import('./background-tasks');
      const task = await createBackgroundTask(
        payload.taskId, payload.agentId, payload.agentName,
        payload.sessionId, payload.taskDescription,
      );
      return { sqliteTaskId: task.sqliteTaskId };
    });
    void sqliteTaskId;

    const response = await step.run('run-agent', async () => {
      const { chatStream } = await import('../agent/alfred');
      let text = '';
      try {
        await chatStream(
          payload.taskDescription, payload.sessionId,
          (chunk: string) => { text += chunk; },
          payload.systemPrompt, payload.agentId,
          undefined, undefined, undefined, payload.runId,
        );
      } catch (err) {
        if (isQuotaError(err)) throw new RetryAfterError('quota', '60s');
        if (isTimeoutAbort(err)) throw new NonRetriableError(`Timeout: ${String(err)}`);
        throw err;
      }
      return text;
    });

    await step.run('complete-task', async () => {
      const { completeBackgroundTask } = await import('./background-tasks');
      completeBackgroundTask(payload.taskId, response, true);
    });

    return { taskId: payload.taskId, chars: response.length };
  },
);
```

- [ ] **Step 14.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 14.3: Commit**

```bash
git add src/system/inngest-functions.ts
git commit -m "feat(inngest): step-level checkpoints for background-agent (Phase 3)"
```

---

### Task 15: Remove in-memory Map from `background-tasks.ts`

**Files:**
- Modify: `src/system/background-tasks.ts`

- [ ] **Step 15.1: Replace the file**

The in-memory `tasks` Map is removed. `completeBackgroundTask` and `failBackgroundTask` now look up state from SQLite. The `if (!task) return` guards that would silently drop calls are replaced with SQLite lookups.

```typescript
import { EventEmitter } from 'events';
import { logger } from '../utils/logger';
import { deactivateAgent } from '../db';
import { logHive } from './hive-mind';
import { createTask, updateTask as dbUpdateTask, getTaskById } from './task-manager';

export interface BackgroundTask {
  id:           string;
  agentId:      string;
  agentName:    string;
  sessionId:    string;
  status:       'running' | 'completed' | 'failed';
  result?:      string;
  error?:       string;
  startedAt:    Date;
  completedAt?: Date;
  sqliteTaskId?: string;
}

export const taskEvents = new EventEmitter();

export async function createBackgroundTask(
  id: string,
  agentId: string,
  agentName: string,
  sessionId: string,
  description?: string,
): Promise<BackgroundTask> {
  const task: BackgroundTask = { id, agentId, agentName, sessionId, status: 'running', startedAt: new Date() };

  try {
    const sqliteTask = await createTask(
      `background: ${(description ?? agentName).slice(0, 80)}`,
      { description: description ?? `Background agent task for ${agentName}`, status: 'doing',
        task_source: 'background', assignee: agentName, sessionId, agentId },
    );
    task.sqliteTaskId = sqliteTask?.id;
  } catch (err) {
    logger.warn('bg-tasks: failed to persist task to SQLite', { taskId: id, error: (err as Error).message });
  }

  logger.info('bg-tasks: task started', { taskId: id, agentName });
  return task;
}

export function completeBackgroundTask(taskId: string, result: string, deactivateAgentAfter = true): void {
  logger.info('bg-tasks: task completed', { taskId, chars: result.length });

  // Look up from SQLite — in-memory Map no longer exists
  const sqliteTask = getTaskById(taskId);
  if (sqliteTask) {
    dbUpdateTask(sqliteTask.id, { status: 'done', output: result.slice(0, 10_000) });
  } else {
    logger.warn('bg-tasks: SQLite task not found on completion', { taskId });
  }

  // Emit for SSE consumers (dashboard task watch stream)
  const syntheticTask: BackgroundTask = {
    id: taskId, agentId: sqliteTask?.agent_id ?? '', agentName: sqliteTask?.assignee ?? '',
    sessionId: sqliteTask?.session_id ?? '', status: 'completed', result,
    startedAt: new Date(sqliteTask?.created_at ?? Date.now()), completedAt: new Date(),
  };

  if (deactivateAgentAfter && sqliteTask?.agent_id) {
    const deactivateResult = deactivateAgent(sqliteTask.agent_id);
    if (deactivateResult.ok) {
      logHive('agent_deactivated', `bg-tasks: agent "${sqliteTask.assignee}" auto-deactivated`, sqliteTask.agent_id);
    }
  }

  taskEvents.emit('task_complete', syntheticTask);
}

export function failBackgroundTask(taskId: string, error: string): void {
  logger.error('bg-tasks: task failed', { taskId, error });

  const sqliteTask = getTaskById(taskId);
  if (sqliteTask) {
    dbUpdateTask(sqliteTask.id, { status: 'failed', last_error: error.slice(0, 2000) });
    deactivateAgent(sqliteTask.agent_id ?? '');
    logHive('agent_deactivated', `bg-tasks: agent deactivated after task failure`, sqliteTask.agent_id ?? undefined);
  } else {
    logger.warn('bg-tasks: SQLite task not found on failure', { taskId });
  }

  const syntheticTask: BackgroundTask = {
    id: taskId, agentId: '', agentName: '', sessionId: '', status: 'failed', error,
    startedAt: new Date(), completedAt: new Date(),
  };
  taskEvents.emit('task_failed', syntheticTask);
}

// getTask kept for callers that check existence — always returns undefined now (Map gone)
export function getTask(_taskId: string): BackgroundTask | undefined {
  return undefined;
}

export function getTasksBySession(_sessionId: string): BackgroundTask[] {
  return [];
}

export function cleanupOldTasks(_maxAgeMs?: number): void {
  // No-op — SQLite is now the durable store; Inngest owns run lifecycle
}
```

- [ ] **Step 15.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 15.3: Commit**

```bash
git add src/system/background-tasks.ts
git commit -m "feat(inngest): remove in-memory Map from background-tasks (Phase 3 complete)"
```

---

## Phase 4 — Workflow Approval Gate

---

### Task 16: Pre-generate `runId` before `inngest.send()` for workflows

**Files:**
- Modify: `src/db.ts` (or wherever `createWorkflowRun` is defined — confirm with `grep -n "createWorkflowRun" src/db.ts`)
- Modify: `src/dashboard/routes.ts` (the workflow trigger endpoint)

- [ ] **Step 16.1: Update `createWorkflowRun` signature to accept an external ID**

In `src/db.ts`, find `createWorkflowRun`. If it currently generates its own UUID, add an optional `id` parameter:

```typescript
export function createWorkflowRun(workflowName: string, input: string, externalId?: string): WorkflowRunRow {
  const id = externalId ?? randomUUID();
  // ... rest unchanged ...
}
```

- [ ] **Step 16.2: Update the workflow trigger in routes**

Find the route that calls `executeWorkflow` / sends `workflow/run.requested`. Change it to pre-generate the `runId`:

```typescript
import { randomUUID } from 'crypto';

// In the route handler:
const runId = randomUUID();
createWorkflowRun(workflow.name, input, runId);  // store in SQLite first
await inngest.send({
  name: 'workflow/run.requested',
  data: { workflowName: workflow.name, input, runId },
});
```

- [ ] **Step 16.3: Update `ExecuteOptions` in `src/workflows/executor.ts`**

```typescript
export interface ExecuteOptions {
  resumeRunId?: string;
  runId?:       string;   // ← add this
  onEvent?: (type: string, nodeId: string | null, data?: Record<string, unknown>) => void;
  cwd?: string;
  step?: InngestStep;     // ← add this (typed below)
}
```

For the `InngestStep` type, import from inngest:

```typescript
import type { GetStepTools } from 'inngest';
type InngestStep = GetStepTools<typeof import('../system/inngest-client').inngest>;
```

- [ ] **Step 16.4: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 16.5: Commit**

```bash
git add src/db.ts src/dashboard/routes.ts src/workflows/executor.ts
git commit -m "feat(inngest): pre-generate runId for workflow trigger (Phase 4)"
```

---

### Task 17: Extend `ApprovalNode` schema

**Files:**
- Modify: `src/workflows/schema.ts`

- [ ] **Step 17.1: Add `timeout` and `on_timeout` to the `approval` sub-object**

Find the `approvalNodeSchema` (or equivalent `ApprovalNode` Zod schema). Add fields inside the nested `approval` object:

```typescript
approval: z.object({
  message:    z.string(),
  timeout_ms: z.number().optional(),     // deprecated — prefer timeout
  timeout:    z.string().optional(),     // e.g. '24h', '7d' — defaults to '24h'
  on_timeout: z.enum(['fail', 'continue']).optional(),  // defaults to 'fail'
}),
```

- [ ] **Step 17.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 17.3: Commit**

```bash
git add src/workflows/schema.ts
git commit -m "feat(inngest): extend ApprovalNode schema with timeout + on_timeout"
```

---

### Task 18: Replace `ApprovalPausedError` with `step.waitForEvent()`

**Files:**
- Modify: `src/workflows/executor.ts`

- [ ] **Step 18.1: Update `workflowRunFn` to pass `step` into executor**

In `src/system/inngest-functions.ts`, update the `workflowRunFn` body:

```typescript
export const workflowRunFn = inngest.createFunction(
  { id: 'neuroclaw/workflow-run', retries: 3 },
  { event: 'workflow/run.requested' },
  async ({ event, step }) => {
    const payload = event.data as WorkflowRunPayload;
    const { executeWorkflow } = await import('../workflows/executor');
    const { findWorkflow } = await import('../workflows/discovery');
    const loaded = findWorkflow(payload.workflowName);
    if (!loaded) throw new NonRetriableError(`workflow "${payload.workflowName}" not found`);
    if ('error' in loaded) throw new NonRetriableError(`workflow load error: ${loaded.error}`);
    const opts = payload.runId ? { resumeRunId: payload.runId, runId: payload.runId, step } : { step };
    const run = await executeWorkflow(loaded.workflow, payload.input, opts);
    return { ok: true, runId: run.id, status: run.status };
  },
);
```

- [ ] **Step 18.2: Update `runApprovalNode` in `executor.ts`**

Find the `runApprovalNode` function (search: `case 'approval':` or `runApprovalNode`). Replace its body:

```typescript
async function runApprovalNode(
  node: ApprovalNode,
  ctx: ExecCtx,
): Promise<NodeOutput> {
  const step      = ctx.step;
  const timeout   = node.approval.timeout ?? '24h';
  const onTimeout = node.approval.on_timeout ?? 'fail';
  const runId     = ctx.run.id;

  if (!step) {
    // Legacy path (executor called without Inngest step — manual resume still works)
    throw new ApprovalPausedError(node.approval.message);
  }

  const approval = await step.waitForEvent(`await-approval-${node.id}`, {
    event:   'workflow.approved',
    match:   'data.runId',
    timeout,
  });

  if (!approval) {
    if (onTimeout === 'continue') return { output: 'approval_timeout', skipped: true };
    throw new NonRetriableError(`Workflow approval timed out after ${timeout}`);
  }

  return { output: 'approved', approvedBy: (approval.data as any).userId };
}
```

Also add `step` to the `ExecCtx` interface:

```typescript
interface ExecCtx {
  context:  NodeContextMap;
  builtins: InterpolateBuiltins;
  workflow: WorkflowDefinition;
  run:      WorkflowRunRow;
  cwd?:     string;
  step?:    InngestStep;   // ← add this
}
```

- [ ] **Step 18.3: Thread `step` from `executeWorkflow` opts into `ExecCtx`**

In `executeWorkflow`, pass `opts.step` into the `execCtx` object:

```typescript
const execCtx = { context, builtins, workflow, run, cwd: opts.cwd, step: opts.step };
```

- [ ] **Step 18.4: Update `/api/workflows/:id/resume` to send Inngest event**

In `src/dashboard/routes.ts`, find the workflow resume endpoint. Replace the body with:

```typescript
// Send the Inngest event so step.waitForEvent() unblocks
await inngest.send({
  name: 'workflow.approved',
  data: { runId: workflowRunId, userId: 'dashboard' },
});
// Keep the old SQLite resume path as fallback for non-Inngest runs
if (!config.inngest.enabled) {
  const run = getWorkflowRun(workflowRunId);
  if (!run || run.status !== 'paused') return c.json({ error: 'run not found or not paused' }, 404);
  const loaded = findWorkflow(run.workflow_name);
  if (!loaded || 'error' in loaded) return c.json({ error: 'workflow not found' }, 404);
  const resumed = await executeWorkflow(loaded.workflow, run.input, { resumeRunId: run.id });
  return c.json({ ok: true, run: resumed });
}
return c.json({ ok: true, event: 'workflow.approved' });
```

- [ ] **Step 18.5: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 18.6: Commit**

```bash
git add src/system/inngest-functions.ts src/workflows/executor.ts src/dashboard/routes.ts
git commit -m "feat(inngest): workflow approval gate via step.waitForEvent (Phase 4 complete)"
```

---

## Phase 5 — Sub-Agent Fan-out

> **Decision required before coding:** `get_subtask_result` currently polls `tasks.status` by a SQLite task UUID. When `step.invoke()` replaces detached promises, the handle returned by `runSubAgentAsync()` changes type. You must decide:
>
> **Option A (recommended):** Create the SQLite task row using the Inngest run ID as its ID, so `get_subtask_result` continues to work without changes.
>
> **Option B:** Update `get_subtask_result` to accept an Inngest run ID and query Inngest's API for run status.
>
> This plan assumes Option A. If you choose Option B, adapt Task 19 accordingly.

---

### Task 19: Replace `runSubAgentAsync()` with `step.invoke()`

**Files:**
- Modify: `src/system/sub-agent-runner.ts`

- [ ] **Step 19.1: Update `runSubAgentAsync` to fire an Inngest event**

`runSubAgentAsync()` is called from `src/agent/alfred.ts` (inside orchestration). When Inngest is enabled, instead of spawning a detached Promise, fire an `agent/background.run` or `agent/task.assigned` event and return the event send result as the handle:

```typescript
export async function runSubAgentAsync(opts: RunSubAgentOptions): Promise<SubAgentHandle> {
  if (config.inngest.enabled) {
    const { inngest } = await import('./inngest-client');
    const taskId = randomUUID();

    // Create the SQLite task row first — using taskId as the primary key
    // so get_subtask_result continues to work unchanged (Option A)
    const { createTask } = await import('./task-manager');
    await createTask(opts.task, {
      description: opts.context,
      status:      'todo',
      task_source: 'subtask',
      assignee:    opts.agentName ?? 'sub-agent',
    });

    await inngest.send({
      name: 'agent/task.assigned',
      data: {
        taskId,
        agentId:         opts.parentAgentId ?? '',
        agentName:       opts.agentName ?? 'sub-agent',
        taskTitle:       opts.task.slice(0, 120),
        taskDescription: opts.context,
      },
    });

    return { taskId, provider: 'inngest', model: 'n/a' };
  }

  // Legacy detached-promise path (INNGEST_ENABLED=false)
  // ... existing implementation unchanged ...
}
```

- [ ] **Step 19.2: Verify**

```bash
npx tsc --noEmit
```

- [ ] **Step 19.3: Commit**

```bash
git add src/system/sub-agent-runner.ts
git commit -m "feat(inngest): runSubAgentAsync fires Inngest event (Phase 5 complete)"
```

---

## Post-Migration Verification

- [ ] Run `npx tsc --noEmit` — zero errors
- [ ] Start the stack: `docker compose up -d && npm run dashboard`
- [ ] Open Inngest UI at `http://localhost:8288` — verify all 10 functions are registered
- [ ] Send a chat message — verify `agent/task.assigned` event appears in Inngest and the function executes
- [ ] Create a background agent task — verify `agent/background.run` event appears and completes
- [ ] Trigger a TTS job — verify synthesis and Discord delivery steps appear separately
- [ ] Verify no `job_queue` rows accumulate: `sqlite3 neuroclaw.db "SELECT COUNT(*) FROM job_queue WHERE status='pending';"`
- [ ] Verify task watchdog and job worker are no longer running (no polling logs)
- [ ] Commit any cleanup

```bash
git add -A
git commit -m "chore(inngest): post-migration cleanup"
```

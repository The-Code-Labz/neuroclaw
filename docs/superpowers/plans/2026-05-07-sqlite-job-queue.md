# SQLite Job Queue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the fire-and-forget in-memory execution of background sub-agent tasks and cron job runs with a durable SQLite-backed job queue that survives server restarts and retries on failure.

**Architecture:** A `job_queue` table holds pending/claimed/done/failed jobs. A polling worker (`job-worker.ts`) claims jobs atomically every 200ms and dispatches them by type. On startup the worker resets any `claimed` jobs older than 60s back to `pending` (crash recovery). The existing `background-tasks.ts` Map and `taskEvents` emitter stay in place for SSE delivery — the queue just becomes the source of truth for persistence.

**Tech Stack:** better-sqlite3 (already installed), Node.js setInterval, existing alfred chatStream and cron-scheduler executeJobNow

---

## File Map

| Action | File | What changes |
|--------|------|--------------|
| Modify | `src/db.ts` | Add `job_queue` table to `initSchema()`, export `JobRow`, `BackgroundAgentPayload`, `CronRunPayload`, `enqueueJob`, `claimNextJob`, `completeJob`, `failJob`, `recoverStaleClaims` |
| Create | `src/system/job-worker.ts` | Polling worker: startup recovery, claim loop, dispatch by type, call chatStream / executeJobNow |
| Modify | `src/tools/registry.ts` | Replace IIFE in `spawn_agent` handler with `enqueueJob('background_agent', ...)` |
| Modify | `src/system/cron-scheduler.ts` | Replace inline `_execute()` call in `_register()` with `enqueueJob('cron_run', ...)` |
| Modify | `src/dashboard/server.ts` | Call `startJobWorker()` at startup |

---

## Task 1: Add job_queue table and DB helpers to db.ts

**Files:**
- Modify: `src/db.ts`

- [ ] **Step 1: Add the table to `initSchema()`**

In `src/db.ts`, find the `initSchema` function. Locate the closing of the `database.exec(` template literal (the line with `);` right before `logger.info('Database schema initialized')`). Insert the `job_queue` table and its index immediately before the closing backtick:

```typescript
    CREATE TABLE IF NOT EXISTS job_queue (
      id            TEXT PRIMARY KEY,
      type          TEXT NOT NULL CHECK(type IN ('background_agent', 'cron_run')),
      payload       TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending'
                    CHECK(status IN ('pending', 'claimed', 'done', 'failed')),
      attempts      INTEGER NOT NULL DEFAULT 0,
      max_attempts  INTEGER NOT NULL DEFAULT 3,
      priority      INTEGER NOT NULL DEFAULT 5,
      created_at    TEXT NOT NULL,
      claimed_at    TEXT,
      completed_at  TEXT,
      result        TEXT,
      error         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_job_queue_poll
      ON job_queue(status, priority DESC, created_at ASC);
```

- [ ] **Step 2: Add exported types and helper functions to db.ts**

At the end of `src/db.ts`, add:

```typescript
// ── Job Queue ──────────────────────────────────────────────────────────────

export interface JobRow {
  id:           string;
  type:         'background_agent' | 'cron_run';
  payload:      string;
  status:       'pending' | 'claimed' | 'done' | 'failed';
  attempts:     number;
  max_attempts: number;
  priority:     number;
  created_at:   string;
  claimed_at:   string | null;
  completed_at: string | null;
  result:       string | null;
  error:        string | null;
}

export interface BackgroundAgentPayload {
  taskId:          string;
  agentId:         string;
  agentName:       string;
  sessionId:       string;
  taskDescription: string;
  systemPrompt:    string;
  runId?:          string;
}

export interface CronRunPayload {
  jobId:       string;
  triggeredBy: string;
}

export function enqueueJob(
  type: JobRow['type'],
  payload: BackgroundAgentPayload | CronRunPayload,
  priority    = 5,
  maxAttempts = 3,
): JobRow {
  const id  = randomUUID();
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO job_queue (id, type, payload, status, attempts, max_attempts, priority, created_at)
    VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)
  `).run(id, type, JSON.stringify(payload), maxAttempts, priority, now);
  return getDb().prepare('SELECT * FROM job_queue WHERE id = ?').get(id) as JobRow;
}

export function claimNextJob(): JobRow | null {
  const db = getDb();
  let claimed: JobRow | null = null;
  db.transaction(() => {
    const next = db.prepare(`
      SELECT * FROM job_queue
      WHERE status = 'pending' AND attempts < max_attempts
      ORDER BY priority DESC, created_at ASC
      LIMIT 1
    `).get() as JobRow | undefined;
    if (!next) return;
    db.prepare(`
      UPDATE job_queue
      SET status = 'claimed', claimed_at = ?, attempts = attempts + 1
      WHERE id = ?
    `).run(new Date().toISOString(), next.id);
    claimed = db.prepare('SELECT * FROM job_queue WHERE id = ?').get(next.id) as JobRow;
  })();
  return claimed;
}

export function completeJob(id: string, result: string): void {
  getDb().prepare(`
    UPDATE job_queue SET status = 'done', completed_at = ?, result = ?
    WHERE id = ?
  `).run(new Date().toISOString(), result, id);
}

export function failJob(id: string, error: string): void {
  const db  = getDb();
  const job = db.prepare('SELECT * FROM job_queue WHERE id = ?').get(id) as JobRow | undefined;
  if (!job) return;
  const exhausted = job.attempts >= job.max_attempts;
  db.prepare(`
    UPDATE job_queue SET status = ?, error = ?, completed_at = ?
    WHERE id = ?
  `).run(
    exhausted ? 'failed' : 'pending',
    error,
    exhausted ? new Date().toISOString() : null,
    id,
  );
}

export function recoverStaleClaims(staleAfterMs = 60_000): number {
  const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
  const result = getDb().prepare(`
    UPDATE job_queue SET status = 'pending', claimed_at = NULL
    WHERE status = 'claimed' AND claimed_at < ?
  `).run(cutoff);
  return result.changes;
}
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors related to `job_queue` or new functions.

- [ ] **Step 4: Commit**

```bash
git add src/db.ts
git commit -m "feat: add job_queue table and DB helpers to db.ts"
```

---

## Task 2: Create the job worker

**Files:**
- Create: `src/system/job-worker.ts`

- [ ] **Step 1: Create the file**

Create `src/system/job-worker.ts` with this content:

```typescript
import {
  claimNextJob, completeJob, failJob, recoverStaleClaims,
  type BackgroundAgentPayload, type CronRunPayload,
} from '../db';
import { completeBackgroundTask, failBackgroundTask } from './background-tasks';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

let workerTimer: NodeJS.Timeout | null = null;

export function startJobWorker(): void {
  const stale = recoverStaleClaims();
  if (stale > 0) logger.info(`Job worker: recovered ${stale} stale claimed job(s)`);
  workerTimer = setInterval(() => { void _pollOnce(); }, 200);
  logger.info('Job worker started');
}

export function stopJobWorker(): void {
  if (workerTimer) { clearInterval(workerTimer); workerTimer = null; }
}

async function _pollOnce(): Promise<void> {
  const job = claimNextJob();
  if (!job) return;

  logHive(
    'job_claimed',
    `Job worker claimed ${job.type} job (attempt ${job.attempts})`,
    undefined,
    { jobId: job.id },
  );

  try {
    let result: string;
    if (job.type === 'background_agent') {
      result = await _runBackgroundAgent(JSON.parse(job.payload) as BackgroundAgentPayload);
    } else {
      result = await _runCronJob(JSON.parse(job.payload) as CronRunPayload);
    }
    completeJob(job.id, result);
    logHive('job_done', `Job ${job.type} completed`, undefined, { jobId: job.id });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    failJob(job.id, error);
    logHive('job_failed', `Job ${job.type} failed: ${error.slice(0, 120)}`, undefined, {
      jobId: job.id, attempt: job.attempts,
    });
    logger.error('Job worker: job failed', { jobId: job.id, type: job.type, error });
  }
}

async function _runBackgroundAgent(payload: BackgroundAgentPayload): Promise<string> {
  // Dynamic import breaks the registry → alfred → registry circular dep.
  const { chatStream } = await import('../agent/alfred');
  let response = '';
  try {
    await chatStream(
      payload.taskDescription,
      payload.sessionId,
      (chunk) => { response += chunk; },
      payload.systemPrompt,
      payload.agentId,
      undefined,
      undefined,
      undefined,
      payload.runId,
    );
    completeBackgroundTask(payload.taskId, response, true);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    failBackgroundTask(payload.taskId, error);
    throw err;
  }
  return response;
}

async function _runCronJob(payload: CronRunPayload): Promise<string> {
  const { executeJobNow } = await import('./cron-scheduler');
  const runId = await executeJobNow(payload.jobId, payload.triggeredBy);
  return runId;
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors in `src/system/job-worker.ts`.

- [ ] **Step 3: Commit**

```bash
git add src/system/job-worker.ts
git commit -m "feat: add SQLite-backed job worker with crash recovery and retry"
```

---

## Task 3: Wire spawn_agent to use the job queue

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Replace the IIFE with enqueueJob**

In `src/tools/registry.ts`, find the `spawn_agent` handler block that starts with:

```typescript
      if (args.taskDescription) {
        const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const spawnSessionId = createSession(spawned.id, `Spawn: ${spawned.name}`);
        createBackgroundTask(taskId, spawned.id, spawned.name, spawnSessionId);
        await ctx.onMeta?.({ type: 'spawn_started', agentName: spawned.name, taskId });

        (async () => {
          let subResponse = '';
          try {
            const { chatStream } = await import('../agent/alfred');
            await chatStream(
              args.taskDescription!,
              spawnSessionId,
              (c) => { subResponse += c; },
              spawned.system_prompt ?? '',
              spawned.id,
              undefined,
              undefined,
              undefined,
              ctx.runId ?? undefined,
            );
            completeBackgroundTask(taskId, subResponse, true);
            logger.info('Background sub-agent completed', { taskId, agentName: spawned.name, chars: subResponse.length });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            failBackgroundTask(taskId, errMsg);
            logger.error('Background sub-agent failed', { taskId, agentName: spawned.name, error: errMsg });
          }
        })();
```

Replace it with:

```typescript
      if (args.taskDescription) {
        const taskId = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const spawnSessionId = createSession(spawned.id, `Spawn: ${spawned.name}`);
        createBackgroundTask(taskId, spawned.id, spawned.name, spawnSessionId);
        await ctx.onMeta?.({ type: 'spawn_started', agentName: spawned.name, taskId });

        const { enqueueJob } = await import('../db');
        enqueueJob('background_agent', {
          taskId,
          agentId:         spawned.id,
          agentName:       spawned.name,
          sessionId:       spawnSessionId,
          taskDescription: args.taskDescription!,
          systemPrompt:    spawned.system_prompt ?? '',
          runId:           ctx.runId ?? undefined,
        });
        logger.info('Background sub-agent enqueued', { taskId, agentName: spawned.name });
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/tools/registry.ts
git commit -m "feat: enqueue background sub-agent tasks via job queue"
```

---

## Task 4: Wire cron-scheduler to enqueue instead of run inline

**Files:**
- Modify: `src/system/cron-scheduler.ts`

- [ ] **Step 1: Replace the inline _execute call in _register()**

In `src/system/cron-scheduler.ts`, find `_register`:

```typescript
function _register(job: CronJob): void {
  const task = cron.schedule(job.schedule!, () => { void _execute(job.id, 'schedule'); });
  scheduled.set(job.id, task);
}
```

Replace with:

```typescript
function _register(job: CronJob): void {
  const task = cron.schedule(job.schedule!, () => {
    const { enqueueJob } = require('../db') as typeof import('../db');
    enqueueJob('cron_run', { jobId: job.id, triggeredBy: 'schedule' });
  });
  scheduled.set(job.id, task);
}
```

Note: `require` is used (not `import`) because this runs inside a sync cron callback. The `enqueueJob` function is synchronous (better-sqlite3 is sync), so there is no async concern here.

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors. The manual trigger path (`executeJobNow`, called from the dashboard API) still runs inline — retry only applies to scheduled fires.

- [ ] **Step 3: Commit**

```bash
git add src/system/cron-scheduler.ts
git commit -m "feat: enqueue cron runs via job queue for retry on failure"
```

---

## Task 5: Start the job worker in server.ts

**Files:**
- Modify: `src/dashboard/server.ts`

- [ ] **Step 1: Import and start the worker**

In `src/dashboard/server.ts`, find the block of imports at the top. Add:

```typescript
import { startJobWorker } from '../system/job-worker';
```

Then find where other system services are started (near `startCleanupScheduler`, `startCronScheduler`, `startHeartbeat`, etc.) and add:

```typescript
startJobWorker();
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Smoke test**

```bash
npm run dashboard:once
```

Expected output includes: `Job worker started` and `Cron scheduler started`. No errors on startup. Spawn a temp agent via the dashboard and confirm the task runs to completion.

- [ ] **Step 4: Commit**

```bash
git add src/dashboard/server.ts
git commit -m "feat: start job worker on server startup"
```

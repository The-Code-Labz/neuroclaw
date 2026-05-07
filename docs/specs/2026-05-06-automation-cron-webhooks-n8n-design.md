# Automation: Cron Jobs, Webhooks & n8n Integration

**Date:** 2026-05-06
**Status:** Approved — ready for implementation planning

---

## Overview

Add a full automation layer to NeuroClaw: a cron scheduler that runs agent messages, outbound webhooks, shell commands, and n8n workflows on a schedule or on-demand trigger. Agents can create and manage jobs via tool calls. A new Automation dashboard tab provides split-pane job management with per-job live log streaming.

---

## 1. Data Model

Two new tables added via `runMigrations()` in `src/db.ts`.

### `cron_jobs`

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PK | `randomUUID()` |
| `name` | TEXT | Human-readable job name |
| `description` | TEXT | Optional |
| `schedule` | TEXT | Cron expression (`0 9 * * *`). Null if inbound-only |
| `enabled` | INTEGER | 0/1. Default 1 |
| `job_type` | TEXT | `agent_message` \| `outbound_webhook` \| `shell_command` \| `n8n_workflow` |
| `config` | TEXT | JSON — type-specific fields (see below) |
| `inbound_slug` | TEXT | UUID slug for `POST /webhooks/:slug`. Null if not enabled |
| `on_complete_webhook_url` | TEXT | Optional outbound URL fired after each run completes |
| `created_by` | TEXT | `'user'` or `agent_id` |
| `last_run_at` | TEXT | ISO timestamp |
| `next_run_at` | TEXT | Computed by node-cron, stored for display |
| `created_at` | TEXT | |
| `updated_at` | TEXT | |

**Config JSON shapes per type:**

```jsonc
// agent_message
{ "agentId": "uuid", "message": "Summarize overnight activity", "sessionId": "optional-uuid" }

// outbound_webhook
{ "url": "https://...", "method": "POST", "headers": {}, "body": {} }

// shell_command
{ "command": "node scripts/cleanup.js", "timeout": 30000 }

// n8n_workflow
{ "baseUrl": "https://n8n.example.com", "apiKey": "...", "workflowId": "wf-1234", "payload": {} }
```

### `cron_runs`

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PK | `randomUUID()` |
| `job_id` | TEXT FK | References `cron_jobs(id)` |
| `status` | TEXT | `running` \| `success` \| `error` |
| `triggered_by` | TEXT | `schedule` \| `manual` \| `inbound_webhook` \| agent_id |
| `output` | TEXT | Agent reply, HTTP response body, command stdout |
| `error_text` | TEXT | |
| `duration_ms` | INTEGER | |
| `outbound_webhook_status` | INTEGER | HTTP status of `on_complete_webhook_url` call, if set |
| `started_at` | TEXT | |
| `ended_at` | TEXT | |

---

## 2. Backend — Scheduler Engine

**New file: `src/system/cron-scheduler.ts`**

Mirrors the pattern of `src/system/cleanup.ts` and `src/system/background-tasks.ts`.

### Exports

- `startCronScheduler()` — called at server startup. Loads all enabled jobs from DB, registers each with `node-cron`. Must be called after `getDb()` initializes.
- `syncJob(id: string)` — add/update/remove a single job from the live scheduler without a full restart. Called whenever a job is created, patched, or deleted via API or agent tool.
- `cronEvents: EventEmitter` — emits run lifecycle events for SSE delivery:
  - `run_started` `{ jobId, runId }`
  - `run_chunk` `{ jobId, runId, text }` — for agent_message streaming
  - `run_done` `{ jobId, runId, status, durationMs }`
  - `run_error` `{ jobId, runId, error }`

### Job Executors

Four pure async functions, each returning `{ output: string }` or throwing:

**`runAgentMessage(job)`**
- Calls `chatStream()` with configured `agentId` and `message`
- Creates a session if `sessionId` not configured
- Collects full streaming reply, emits `run_chunk` events in real time
- Returns complete assistant reply as `output`

**`runOutboundWebhook(job)`**
- `fetch(url, { method, headers, body })`
- Returns response body as `output`

**`runShellCommand(job)`**
- Wraps `bashRun()` from `src/system/exec-tools.ts`
- Respects `timeout` from config (default 30s)
- Returns stdout + stderr as `output`

**`runN8nWorkflow(job)`**
1. `POST /api/v1/workflows/:workflowId/execute` → get `execution_id`
2. Poll `GET /api/v1/executions/:id` every 2s until `success` or `error` (max 10 min)
3. Returns final execution data as `output`

### Run Lifecycle

Every job execution follows this flow regardless of type:

1. Insert `cron_runs` row with `status='running'`
2. Emit `run_started`
3. Call executor
4. Update `cron_runs` row with result + duration
5. Log to Hive Mind (`cron_job_run_complete` or `cron_job_run_error`)
6. If `on_complete_webhook_url` set: POST result as JSON body, record HTTP status
7. Emit `run_done` or `run_error`

---

## 3. API Routes

All under `/api/crons`, token-protected (standard dashboard token). Added to `src/dashboard/routes.ts`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/crons` | List all jobs. Query: `?type=`, `?enabled=` |
| POST | `/api/crons` | Create job. Body: all `cron_jobs` fields except id/timestamps |
| PATCH | `/api/crons/:id` | Update any fields; calls `syncJob()` after DB write |
| DELETE | `/api/crons/:id` | Delete job; calls `syncJob()` to unregister from scheduler |
| GET | `/api/crons/:id/runs` | Run history. Query: `?limit=` (default 50) |
| POST | `/api/crons/:id/trigger` | Manually trigger a job immediately (one-off run) |
| GET | `/api/crons/stream` | SSE — live run events for all jobs |

**Inbound webhook route** (no dashboard token — public-facing):

| Method | Path | Notes |
|---|---|---|
| POST | `/webhooks/:slug` | Validates slug, fires job immediately. Returns `{ runId }`. Request body forwarded as context |

The inbound route lives outside the token-protected middleware group.

---

## 4. Agent Tools

Five new tools in `src/tools/registry.ts`. All adapters (OpenAI, Claude SDK, MCP HTTP) pick them up automatically. All operations are logged to Hive Mind.

| Tool | Args | Returns |
|---|---|---|
| `schedule_job` | `name`, `schedule`, `job_type`, `config`, `on_complete_webhook_url?`, `description?` | `{ jobId }` |
| `list_jobs` | `type?`, `enabled?` | Array of job summaries with next run time and last run status |
| `update_job` | `job_id`, any patchable fields | Updated job record |
| `delete_job` | `job_id` | `{ ok: true }` |
| `get_job_runs` | `job_id`, `limit?` | Array of run records with output, status, duration |

No gate restrictions — available to all agents at any spawn depth. `schedule_job` logs `cron_job_created` to Hive Mind; `delete_job` logs `cron_job_deleted`.

---

## 5. Dashboard Tab — Automation Page

**New file: `src/dashboard/v2/src/page-automation.jsx`**

**Nav entry** added to SYSTEM group in `src/dashboard/v2/src/data.jsx`:
```js
{ id: 'automation', label: 'Automation', icon: 'cron' }
```

**Page registered** in `src/dashboard/v2/src/app.jsx`:
```js
automation: { label: 'Automation', cmp: () => <Automation/> }
```

### Layout: Split Pane

```
┌─────────────────────┬──────────────────────────┐
│  Job List (left)    │  Log Panel (right)        │
│                     │                           │
│  [filter tabs]      │  Job name · type badge    │
│                     │  run #41 ● | run #40 ✓   │
│  ● Daily Brief      │                           │
│  ● Sync n8n CRM ←  │  22:14:09 · triggered     │
│  ○ Weekly Archive   │  → POST workflows/execute │
│  ● Slack Digest     │  ← 200 · exec_id: ex-99  │
│                     │  polling… running ▌       │
│  [+ New Job]        │                           │
│                     │  [▶ Run Now]              │
└─────────────────────┴──────────────────────────┘
```

**Left pane:**
- Filter tabs: `All / Agent Msg / Webhook / Shell / N8N`
- Job cards: status dot, name, cron expression, type badge, next run / last status
- Inline enable/disable toggle per card
- Click card → loads logs in right pane + highlights selected

**Right pane:**
- Job name header + type badge + total run count
- Run selector: pill tabs for last 10 runs (`run #N RUNNING/✓/✗`)
- Scrolling monospace log body — SSE-streamed live for active runs
- Metadata strip: duration, triggered by, outbound webhook HTTP status
- `▶ Run Now` button — calls `POST /api/crons/:id/trigger`
- Copy inbound webhook URL button (shown only if `inbound_slug` set)

**Create/Edit Modal:**
- Name, description
- Cron expression input + human-readable preview (`"every day at 9:00 AM"`)
- Type selector (radio) — reveals type-specific config fields:
  - `agent_message`: agent dropdown + message textarea
  - `outbound_webhook`: URL, method, headers (JSON textarea), body (JSON textarea)
  - `shell_command`: command input, timeout (ms)
  - `n8n_workflow`: base URL, API key, workflow picker (live fetch from n8n), payload (JSON textarea)
- Toggle: Generate inbound webhook URL
- On-completion webhook URL (optional, any type)
- Enable/Disable toggle

---

## 6. n8n Connector Details

- Connection config (base URL + API key) stored **per-job** in `config` — no global n8n setting, enabling multiple n8n instances.
- Workflow picker in the modal calls `GET /api/v1/workflows` via the dashboard server (proxied to avoid CORS/key exposure) and shows workflow names for selection.
- Execution polling: 2s interval, 10-minute hard timeout, treated as `error` on timeout.
- n8n API key is stored in the `config` JSON in `cron_jobs`. Treated as sensitive — masked in API responses (return `"***"` instead of the actual key after creation).

---

## 7. Inbound Webhook Details

- Each job optionally has an `inbound_slug` (UUID, generated server-side on first enable).
- Public route: `POST /webhooks/:slug` — outside token middleware, no auth.
- Request body forwarded as:
  - `agent_message` jobs: appended to message as `\n\nWebhook payload: ${JSON.stringify(body)}`
  - `n8n_workflow` jobs: merged into `payload`
  - `outbound_webhook` / `shell_command` jobs: stored in run metadata only
- Response: `{ runId }` immediately (async execution — does not wait for job to complete).

---

## 8. Hive Mind Actions

New actions logged by this feature:

| Action | When |
|---|---|
| `cron_job_created` | Job created (via UI or agent tool) |
| `cron_job_updated` | Job patched |
| `cron_job_deleted` | Job deleted |
| `cron_run_started` | Executor begins |
| `cron_run_complete` | Executor succeeds |
| `cron_run_error` | Executor fails |
| `cron_inbound_trigger` | Inbound webhook fires a job |

---

## 9. Dependencies

One new npm dependency: `node-cron` (MIT, zero transitive deps, well-maintained).

```bash
npm install node-cron
npm install --save-dev @types/node-cron
```

---

## Implementation Scope

**Files created:**
- `src/system/cron-scheduler.ts`
- `src/dashboard/v2/src/page-automation.jsx`

**Files modified:**
- `src/db.ts` — new tables + migrations
- `src/tools/registry.ts` — 5 new tools
- `src/dashboard/routes.ts` — new API routes + inbound webhook route
- `src/dashboard/server.ts` — call `startCronScheduler()` at startup
- `src/dashboard/v2/src/app.jsx` — register Automation page
- `src/dashboard/v2/src/data.jsx` — add Automation nav entry

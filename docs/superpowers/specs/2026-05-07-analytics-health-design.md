# Analytics & Health Monitoring — Design Spec
_Date: 2026-05-07_

## Overview

Two parallel workstreams:

1. **Log Analyzer Daemon + LogAnalyst Agent** — background TypeScript service that continuously scans logs to detect errors/downtimes, plus an LLM-backed NeuroClaw specialist agent users can query.
2. **Health page + Analytics fixes** — new dedicated Health dashboard page and real-data wiring for the existing Analytics page.

---

## 1. Schema — `downtime_events` table

Additive migration in `db.ts:runMigrations()` (try/catch pattern, existing convention):

```sql
CREATE TABLE IF NOT EXISTS downtime_events (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  duration_minutes REAL,
  severity     TEXT DEFAULT 'warning',
  summary      TEXT,
  metadata     TEXT,
  created_at   TEXT DEFAULT (datetime('now'))
)
```

`type` values: `heartbeat_gap` | `error_spike` | `discord_offline` | `provider_failure`
`severity` values: `warning` | `critical`

Errors stay in the existing `analytics_events` table as `log_error` events (already written by `logger.ts`).

---

## 2. Log Analyzer Daemon — `src/system/log-analyzer.ts`

### Responsibilities
- Runs on startup + every 5 minutes
- Reads `logs/neuroclaw.log` incrementally (cursor stored in `config_items` as `log_analyzer_cursor`)
- Detects four downtime categories and writes `downtime_events` rows

### Detection logic

| Category | Detection method |
|---|---|
| `heartbeat_gap` | Query `analytics_events WHERE event_type = 'heartbeat_batch'`, find gaps > 3 min |
| `error_spike` | Scan new log lines for ERROR level, detect ≥ 5 errors within any 2-minute window |
| `discord_offline` | Query `analytics_events WHERE event_type = 'discord_error'`, cluster events within 5 min |
| `provider_failure` | Scan new log lines for `5xx`, `503`, `timeout`, `provider error` patterns, cluster into windows |

### Severity thresholds
- `heartbeat_gap` duration > 10 min → `critical`, otherwise `warning`
- `error_spike` ≥ 10 errors in window → `critical`, otherwise `warning`
- `discord_offline` / `provider_failure` → always `warning`

### Interface
```typescript
export function startLogAnalyzer(): void
// Called once from server.ts and index.ts on startup.
// Runs immediately, then setInterval every 5 minutes.
// Wrapped in try/catch — never crashes the main process.
```

---

## 3. LogAnalyst Agent

### Registration
Seeded in `db.ts:seedAgents()` alongside Alfred, Researcher, Coder, Planner.

```
name: LogAnalyst
role: specialist
description: Analyzes NeuroClaw logs, errors, and downtime events. Ask it about patterns, incidents, root causes.
```

### Tools (added to `src/tools/schemas.ts` + `src/tools/registry.ts`)

| Tool | Description |
|---|---|
| `get_recent_errors` | Query `analytics_events` for `log_error` events. Param: `hours` (default 24) |
| `get_downtime_windows` | Query `downtime_events`. Param: `hours` (default 168 / 7 days) |
| `search_log_lines` | Call `readFilteredLogLines()` from `logger.ts`. Params: `query` string, `limit` (default 50) |
| `get_error_timeline` | Hourly error counts from `analytics_events` for the past N hours |

### Access points
- `@LogAnalyst` mention in main chat and Discord
- Embedded mini-chat panel at the bottom of the Health page (calls `POST /api/chat` with LogAnalyst's agent ID)

---

## 4. New Health Page — `src/dashboard/v2/src/page-health.jsx`

### Sections (top to bottom)

**Stat row (5 cards)**
- Uptime % (7 days) — green
- Downtime events count — red
- Errors 24h — amber
- Warnings 24h — amber
- Time since last incident — neutral

**Uptime timeline bar**
- 7-day horizontal bar, each segment proportional to time
- Green = online, red = `heartbeat_gap` (critical), amber = `error_spike` / `discord_offline` / `provider_failure`
- Hover tooltip shows event type + duration

**Two-column row**
- Left: Errors by source (horizontal bar chart, data from `analytics_events` grouped by `json_extract(data, '$.source')`)
- Right: Downtime events list (type, timestamp, duration, severity badge)

**Recent errors table**
- Columns: Time, Level, Source, Message
- Last 50 errors from `analytics_events WHERE event_type IN ('log_error', 'server_error', 'discord_error')`
- ERROR rows in red, WARN rows in amber

**LogAnalyst mini-chat**
- Persistent at page bottom
- Sends to `POST /api/chat` with `agentId` of LogAnalyst
- Keeps last 10 messages in local React state (no persistence needed)

### New API endpoints (added to `src/dashboard/server.ts`)

| Method | Path | Returns |
|---|---|---|
| GET | `/api/health/summary` | uptime_pct, downtime_count, errors_24h, warnings_24h, last_incident_at |
| GET | `/api/health/downtime` | downtime_events list (last 30 days) |
| GET | `/api/health/errors` | recent errors from analytics_events (last 24h, limit 50) |
| GET | `/api/health/timeline` | 7-day data: array of `{ hour, status, event_type? }` for the timeline bar |

---

## 5. Analytics Page — `src/dashboard/v2/src/page-analytics.jsx`

### Changes

**Stat row**: Add 6th card — "ERRORS 24H" (red, pulls from `healthSummary.errors_24h`, clicking navigates to Health page).

**Heatmap**: Replace `Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => Math.random()))` with `NC_DATA.ANALYTICS.activityHeatmap` (from `getActivityHeatmap()` — already implemented in `analytics.ts`).

**Tokens / Spend**: Pull from `NC_DATA.ANALYTICS.total_tokens` (already in `getAnalyticsSummary()`). Estimate spend as `tokens * 0.0000003` (configurable constant).

**429s**: Pull from `analytics_events WHERE event_type = 'error_429'`. (Requires emitting `error_429` events from the OpenAI client error handler — one-line addition in `src/agent/alfred.ts` or `openai-client.ts` on 429 response codes.)

### `live-data.jsx` additions
```javascript
activityHeatmap: data.analytics?.activityHeatmap ?? [],
healthSummary:   data.health ?? { errors_24h: 0, downtime_count: 0 },
```

---

## 6. Entry Points

Both `src/dashboard/server.ts` and `src/index.ts` call `startLogAnalyzer()` on startup, alongside existing `startCleanupScheduler()`, `startHeartbeat()`, etc.

---

## Data flow summary

```
logs/neuroclaw.log
      │
      ▼
log-analyzer.ts (every 5 min)
      │
      ├─► downtime_events (new windows)
      │
analytics_events (log_error — already written by logger.ts)
      │
      ├─► /api/health/* endpoints
      │         │
      │         ▼
      │   page-health.jsx
      │
      └─► LogAnalyst agent tools
                │
                ▼
          @LogAnalyst chat + Health page mini-chat
```

---

## Out of scope

- Alerting / notifications (e.g., Discord DM on downtime) — future work
- Historical downtime SLAs or export — future work
- Persisting Health page chat history — local state only for now

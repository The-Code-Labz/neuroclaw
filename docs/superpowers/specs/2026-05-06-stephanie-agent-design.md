# Stephanie — Workforce Analyst Agent + Alert System

**Date:** 2026-05-06
**Status:** Approved

---

## Overview

Stephanie is a read-only background agent that monitors NeuroClaw's internal agent team. She runs on a cron schedule, analyzes load distribution and routing patterns from the existing database, and fires structured alerts when the team needs restructuring — specifically when a new specialist agent should be created. Her alerts surface in three places: a topbar notification bell, an Overview feed panel, and a dedicated card in the Sentinel page.

She observes. She does not act.

---

## Backend: Stephanie Cron Job

### Schedule
Every 30 minutes via the existing cron automation system. Job key: `stephanie_analysis`.

### Data Sources (read-only)
| Table | What she reads |
|---|---|
| `messages` | Count per `agent_id`, last 24h and 7d |
| `tasks` | Assignments per agent, status distribution |
| `agents` | Roles, capabilities, status |
| `hive_mind` | Routing decisions (action = `auto_route`, `manual_delegation`) |

### Alert Triggers
| Type | Condition | Severity |
|---|---|---|
| `overload` | One agent handles >40% of messages in 24h window | `warn` or `critical` (>60%) |
| `idle` | Agent has 0 tasks and 0 messages for >3 days | `info` |
| `role_drift` | Agent routed tasks outside declared capabilities >5 times in 7d | `warn` |
| `recommend_spawn` | Recurring message category with no specialist capable of handling it | `warn` |

Thresholds are configurable — stored in `config_items` table under key `stephanie_config` as JSON. Default values are the numbers above.

### New DB Table: `analyst_alerts`
```sql
CREATE TABLE analyst_alerts (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,         -- overload | idle | role_drift | recommend_spawn
  agent_id TEXT,              -- nullable; which agent triggered this
  severity TEXT NOT NULL,     -- info | warn | critical
  message TEXT NOT NULL,      -- human-readable summary
  metadata TEXT,              -- JSON: raw numbers that drove this alert
  created_at TEXT NOT NULL,
  dismissed_at TEXT           -- null = unread
);
```

### Implementation File
`src/system/stephanie.ts` — exports `runStephanieAnalysis()`. Called by the cron system and by the "Run now" API endpoint. Wrapped in try/catch; errors log to `hive_mind` with action `analyst_error` and never crash the main process.

---

## Backend: API Endpoints

All under `/api/analyst/`, token-protected same as all other `/api/*` routes.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/analyst/alerts` | List alerts. Supports `?unread=true`, `?limit=50` |
| POST | `/api/analyst/alerts/:id/dismiss` | Soft-dismiss: sets `dismissed_at = now()` |
| POST | `/api/analyst/run` | Manually trigger one analysis cycle |
| GET | `/api/analyst/status` | Last run time, next scheduled run, alert counts by severity |

### SSE Delivery
New event type `analyst_alert` emitted on the existing `/api/tasks/watch` SSE stream whenever a new alert is written. Payload: `{ id, type, severity, message, agentId }`.

---

## Frontend: Three Surfaces

### 1. Notification Bell (shell.jsx — topbar)
- Bell icon added to the right side of the topbar
- Badge shows unread alert count
- Badge color: `danger` if any `critical`, `amber` if any `warn`, `cyan` if `info` only
- Clicking opens a dropdown (positioned below bell, same layering as command palette)
- Dropdown shows 5 most recent unread alerts: severity dot + type tag + message + agent name + time + dismiss button
- "View all" link at bottom navigates to `#sentinel`
- Badge clears when all visible alerts are dismissed
- Bell polls `/api/analyst/alerts?unread=true` on the existing `nc-data-tick` refresh cycle

### 2. Overview "TEAM INTEL" Panel (page-overview.jsx)
- New panel added to the bottom row of the Overview page
- Header: `TEAM INTEL · STEPHANIE` with a live dot (green = ok, amber = alerts present)
- Shows 3 most recent alerts: severity dot, type tag, message, time
- If no alerts: "all clear · last check X ago"
- "View all" link navigates to `#sentinel`
- Data from `window.NC_DATA.ANALYST_ALERTS` (injected by the live data layer)

### 3. Sentinel Page — Stephanie Card (page-sentinel.jsx)
- New entry in the background agents roster
- Avatar: analytical/eye SVG (matches the style of existing sentinel avatars)
- Name: Stephanie | Role: Workforce Analyst | Status dot
- Card body:
  - Last run time + next scheduled run
  - Alert summary: `3 warn · 1 info · 0 critical`
  - "Run now" button → `POST /api/analyst/run`
  - Scrollable full alert log with dismiss controls
  - Expandable config section: editable threshold sliders/inputs for overload %, idle days, role drift count — saved via `PATCH /api/bg-agents/stephanie/config`

---

## Stephanie Does NOT
- Write to `agents`, `tasks`, `messages`, `sessions`, or `memories`
- Spawn, activate, or deactivate any agent
- Send messages to agents or modify routing
- Have write access to anything except `analyst_alerts` and her own config in `config_items`

---

## Data Flow
```
cron tick (30m)
  └─ runStephanieAnalysis()
       ├─ read messages, tasks, agents, hive_mind
       ├─ compute load distribution
       ├─ compare against thresholds from config_items
       ├─ write new alerts to analyst_alerts
       └─ emit analyst_alert SSE event
            ├─ topbar bell badge updates
            ├─ Overview TEAM INTEL panel refreshes
            └─ Sentinel card alert log refreshes
```

---

## Out of Scope
- Stephanie does not produce daily/weekly digest emails or Discord messages (future)
- She does not analyze your own conversation patterns (future, opt-in)
- She does not auto-create agents based on her recommendations

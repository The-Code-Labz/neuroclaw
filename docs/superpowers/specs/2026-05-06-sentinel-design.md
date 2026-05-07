# Sentinel & Background Agents — Design Spec
**Date:** 2026-05-06  
**Status:** Approved  

---

## Overview

Upgrade the existing Task Monitor into **Sentinel** — a first-class registered agent with real management capabilities, an escalation state machine, and a dedicated dashboard page. Add a NeuroLab (renamed Para map) integration for all background agents, and give the Memory Extractor a named identity ("Archivist") in logs.

---

## 1. Sentinel — Architecture

### 1.1 Agent Record

Sentinel gets a permanent row in the `agents` table, seeded idempotently on server boot alongside Alfred:

| Field | Value |
|---|---|
| `name` | `Sentinel` |
| `role` | `orchestrator` |
| `status` | `active` |
| `temporary` | `0` |
| `system_prompt` | Task management focused — check in with agents, assess blockers, escalate intelligently |

Sentinel is protected from deactivation/rename the same way Alfred is.

### 1.2 State Tracking

New table: `sentinel_task_state`

```sql
CREATE TABLE IF NOT EXISTS sentinel_task_state (
  id                    TEXT PRIMARY KEY,
  task_id               TEXT NOT NULL UNIQUE,
  escalation_level      INTEGER NOT NULL DEFAULT 0,
  reminders_sent        INTEGER NOT NULL DEFAULT 0,
  last_check_in_at      TEXT,
  original_agent_id     TEXT,
  reassigned_to_agent_id TEXT,
  agent_response        TEXT,
  blocked_reason        TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
);
```

Escalation levels:
- `0` — watching (stale detected, not yet acted on)
- `1` — checked in (message sent to agent, response recorded)
- `2` — reassigned (Alfred picked a new agent, task re-assigned)
- `3` — blocked (reassigned agent also stalled; task marked blocked, Discord alert sent)

### 1.3 Sentinel's LLM Tools

Three tools available to Sentinel's agent loop:

**`check_in_with_agent(task_id, agent_id)`**
- Creates an ephemeral session (not visible in main chat)
- Sends a context-rich message: task title, description, time stalled, prior responses
- Captures the agent's response
- Records response in `sentinel_task_state.agent_response`
- Logs to Hive Mind: `sentinel_check_in`

**`request_reassignment(task_id)`**
- Makes an LLM call to Alfred with: task description + list of active non-Sentinel, non-Alfred agents
- Alfred picks the best fit and returns `agent_id`
- Updates `tasks.agent_id` to the new agent
- Sends the new agent a context-rich onboarding message (prior work, current state, what blocked the last agent)
- Logs to Hive Mind: `sentinel_reassign`

**`mark_blocked(task_id, reason)`**
- Sets `tasks.status = 'blocked'`
- Sends Alfred a message: "Task [title] is fully blocked — please alert the user via Discord"
- Alfred fires a Discord DM/channel message to the user
- Logs to Hive Mind: `sentinel_blocked`

### 1.4 Escalation Ladder

```
Task enters 'doing' state
        ↓
  [Stale threshold hit]
        ↓
  Level 0 → 1: Sentinel check_in_with_agent()
  — records response, waits next interval —
        ↓
  [Still stale, no progress]
        ↓
  Level 1 → 2: request_reassignment() via Alfred LLM call
  — new agent gets full context, waits next interval —
        ↓
  [Reassigned agent also stalls]
        ↓
  Level 2 → 3: mark_blocked() → Alfred → Discord DM to user
```

All check-in conversations use ephemeral sessions. Nothing appears in main chat history. All actions logged to Hive Mind only.

### 1.5 New Hive Mind Actions

| Action | Trigger |
|---|---|
| `sentinel_check_in` | Sentinel sends a check-in to an agent |
| `sentinel_reassign` | Task reassigned to a new agent |
| `sentinel_blocked` | Task marked blocked, Discord alert fired |

### 1.6 Environment Variables

| Variable | Default | Notes |
|---|---|---|
| `SENTINEL_ENABLED` | `1` | 1=enabled, 0=disabled |
| `SENTINEL_INTERVAL_SEC` | `60` | Scan interval |
| `SENTINEL_STALE_MINUTES` | `3` | Minutes before a 'doing' task is considered stale |
| `SENTINEL_MODEL` | *(heartbeat model fallback)* | Cheap model for check-ins |

---

## 2. Sentinel Dashboard Page

### 2.1 New Page

File: `src/dashboard/v2/src/page-sentinel.jsx`  
Nav label: **Sentinel**  
Nav icon: shield  
Route: `/dashboard#sentinel`

### 2.2 Top Panel — Sentinel Control

- Enabled/disabled toggle (persisted to `config_items`)
- Last scan time, next scan time, scan interval
- Lifetime stats: check-ins sent, reassignments made, tasks blocked
- "Run scan now" button → `POST /api/sentinel/run`
- **Active escalations table**: task name | escalation level | assigned agent | last response snippet | time stalled

### 2.3 Bottom Panel — Background Agents Roster

Six cards, one per background agent:

| Agent | Default avatar | Key stat |
|---|---|---|
| Sentinel | Shield SVG | Check-ins sent |
| Heartbeat | Pulse/heart SVG | Last latency (ms) |
| Dream Cycle | Moon/stars SVG | Last dream run |
| Config Watcher | Eye/radar SVG | Last reload |
| Cleanup Scheduler | Broom SVG | Agents expired |
| Model Catalog | Grid/book SVG | Models tracked |

Each card includes:
- Profile image (upload file, paste URL, or built-in SVG fallback)
- Name + one-line description
- Status badge (running / last run timestamp)
- Key stat
- Enable/disable toggle (where applicable)
- "Run now" button (for on-demand scanners)

### 2.4 Profile Image Storage

Stored in `config_items` as `bg_agent_avatar_<key>` (e.g. `bg_agent_avatar_sentinel`).  
Value: data URL (base64 uploaded file) or remote URL string.  
Built-in SVG is rendered inline as fallback when no value is set.

### 2.5 New API Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/sentinel/status` | Enabled flag, last run, lifetime stats |
| `GET` | `/api/sentinel/active` | Tasks currently in escalation (with level + agent) |
| `POST` | `/api/sentinel/run` | Manual scan trigger |
| `PATCH` | `/api/bg-agents/:key/avatar` | Save profile image URL or base64 |
| `GET` | `/api/bg-agents` | Returns status + stats for all 6 background agents |

---

## 3. NeuroLab + Archivist

### 3.1 NeuroLab Rename

- `page-para.jsx` → label and heading updated to **NeuroLab**
- Nav entry renamed from "Para" to **NeuroLab**
- `page-para-v1.jsx` and `page-para-v2.jsx` deleted (dead variants)
- Internal route updated to `#neurolab`

### 3.2 Background Agents as NeuroLab Nodes

- Six background agents appear as a dedicated cluster on the NeuroLab map
- Visually distinct from regular agents: different border style (dashed) or node shape
- Avatar = their profile image (or built-in SVG fallback)
- Always-present, non-removable nodes
- Sentinel has an edge to every other background agent node (he manages them)
- Clicking a background agent node opens its card in a side panel (sourced from the Sentinel page data)

### 3.3 Archivist Identity

The Memory Extractor (`src/memory/memory-extractor.ts`) is renamed **Archivist** in all user-facing surfaces:

- `logHive('archivist_extracted', ...)` call added after each successful extraction — includes: memory type, importance score, agent name, session ID
- Logs page gets an `ARCHIVIST` filter chip alongside the existing `TRACE` chip
- No functional changes to extraction logic — identity only

---

## 4. Files Changed / Created

| File | Change |
|---|---|
| `src/db.ts` | Add `sentinel_task_state` table migration; seed Sentinel agent record |
| `src/system/task-monitor.ts` | Renamed to `sentinel.ts`; full rewrite as registered agent with tools |
| `src/dashboard/server.ts` | Import `startSentinel` instead of `startTaskMonitor` |
| `src/dashboard/routes.ts` | Add `/api/sentinel/*` and `/api/bg-agents/*` endpoints |
| `src/memory/memory-extractor.ts` | Add `logHive('archivist_extracted', ...)` on successful extract |
| `src/dashboard/v2/src/page-sentinel.jsx` | New file — Sentinel control + background agents roster |
| `src/dashboard/v2/src/page-para.jsx` | Label → NeuroLab; add background agent nodes |
| `src/dashboard/v2/src/page-para-v1.jsx` | Deleted |
| `src/dashboard/v2/src/page-para-v2.jsx` | Deleted |
| `src/dashboard/v2/src/shell.jsx` | Nav: rename Para → NeuroLab, add Sentinel entry |
| `src/dashboard/v2/src/page-logs.jsx` | Add ARCHIVIST filter chip |

---

## 5. Out of Scope

- Memory Consolidator (P3 stub — not touched)
- Discord bot improvements
- Review Council
- Any changes to Alfred's core chat loop

# NeuroClaw Revival + SystemOptimizer Design

**Date:** 2026-05-27  
**Status:** Approved  
**Approach:** A — Revival first, then SystemOptimizer  

---

## Overview

Two sequential phases:

1. **Phase 1 — Revival**: Close 4 pending features (80–90% done) plus one bonus Claude Code skill hygiene script.
2. **Phase 2 — SystemOptimizer**: Add one new autonomous sweep that mines NeuroClaw's own behavioral logs to generate ranked improvement insights, stored in a new `system_insights` table and surfaced on the dashboard.

No changes to existing sweeps (Curator, Dream Cycle), no changes to agent routing, tool registry, or provider stack. Purely additive.

---

## Phase 1 — Revival

### 1. Canvas Tab

**State:** 7 commits local on `main`, not pushed.  
**Finish line:** Browser-test the srcdoc preview, expand overlay, `/view` route, and activity strip. Push to remote once passing.  
**Owner:** Claude Code  

### 2. Perplexity MCP (Sonar Agent)

**State:** Container deployed at `/home/pydantic-compose/perplexity-mcp/`. Awaiting smoke test.  
**Finish line:**
1. Verify container is running (`docker ps` or equivalent)
2. Hit the smoke test endpoint
3. Register `@Sonar` agent in the dashboard
4. Confirm `@Sonar` routing works from the CLI

**Owner:** Claude Code  

### 3. Subagent Tier Fix

**State:** Two confirmed bugs — codex missing mid-tier entry; non-chat models polluting VoidAI tier selection.  
**Fix:**
- Add `chat_capable` boolean column to the agent catalog / tier registry
- Add codex mid-tier row
- Filter non-chat models out of tier selection at query time
- Migration via `runMigrations()` try/catch (matches existing pattern in `db.ts`)

**Owner:** Claude Code  

### 4. Venice Image MCP

**State:** Code-complete at `/home/pydantic-compose/venice-mcp/`. Blocked on session token.  
**Finish line:**
1. User retrieves session token from venice.ai DevTools (manual step)
2. Inject token into sidecar env
3. Start container
4. Register in dashboard
5. Smoke test image generation

**Owner:** User (token retrieval) → Claude Code (wiring + test)  

### 5. Claude Code Skill Hygiene (Bonus)

A lightweight audit script (not automated deletion) that scans `skills-lock.json` and cross-references session messages in the SQLite `messages` table from the last 30 days. Flags entries with zero recent invocations as stale candidates. Output is a report only — human decides what to remove.

---

## Phase 2 — SystemOptimizer

NeuroClaw produces rich behavioral signal — hive_mind events, analytics_events, routing decisions, task outcomes — but nothing reads that signal back to drive improvement. The SystemOptimizer closes that loop.

### New Table: `system_insights`

```sql
CREATE TABLE system_insights (
  id          TEXT PRIMARY KEY,
  category    TEXT NOT NULL,    -- 'routing' | 'agent' | 'provider' | 'prompt' | 'tool'
  severity    TEXT NOT NULL,    -- 'critical' | 'warning' | 'info'
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  evidence    TEXT,             -- JSON: supporting data points
  action      TEXT,             -- suggested fix (human-readable)
  sweep_id    TEXT NOT NULL,    -- groups insights from one run
  dismissed_at TEXT,            -- set when user dismisses
  created_at  TEXT DEFAULT (datetime('now'))
);
```

Migration: additive, via `runMigrations()` try/catch block (existing pattern).

### New File: `src/system/optimizer.ts`

Runs nightly at 03:00 — after Curator (02:00), before Dream Cycle (04:00). Controlled by `OPTIMIZER_ENABLED` and `OPTIMIZER_RUN_TIME` env vars.

**Five analyzers:**

| Analyzer | Signal Source | Insight Type |
|---|---|---|
| `routingAnalyzer` | `hive_mind WHERE action='route_fallback'` | Agents with chronic fallback-routing → classifier confidence gap |
| `agentAnalyzer` | `hive_mind` + `sessions` | Agents with 0 calls in 14 days → prune candidates |
| `providerAnalyzer` | `analytics_events` (error events — verify exact `type` value at implementation) | Providers with error rate >10% over 7 days → degraded |
| `promptAnalyzer` | `messages WHERE role='assistant'` | Recurring "I don't know" / "I can't" patterns per agent → prompt gaps |
| `toolAnalyzer` | `analytics_events` (tool call events — verify exact `type` value at implementation) | Never-called tools → dead weight; high-frequency tools → promote to core capability |

**Sweep execution:**
1. Generate `sweep_id` (UUID)
2. Run all 5 analyzers (independent, can be parallelized with `Promise.all`)
3. Deduplicate: skip insights matching an existing open (non-dismissed) insight with same `category` + `title`
4. Assign severity from analyzer output
5. Bulk-insert into `system_insights`
6. Log to `hive_mind` with action `optimizer_sweep_complete` and `metadata: { sweep_id, insight_count }`

**Error handling:** Each analyzer is wrapped in try/catch. A failing analyzer logs to hive_mind (`optimizer_analyzer_failed`) and is skipped — the sweep continues with remaining analyzers.

### Dashboard: System Health Panel

Added to the existing **Status** tab (no new tab). Positioned below the agent/session counts.

- **Header:** "System Health" + last sweep timestamp + total open insight count
- **Grouped by severity:** 🔴 Critical → 🟠 Warning → 🔵 Info
- **Each card:** title, body text, suggested action, "Dismiss" button
- **Dismiss behavior:** sets `dismissed_at` on the insight; card disappears from UI immediately
- **Auto-cleanup:** dismissed insights older than 7 days are deleted by Curator on its next run (one additional query added to `src/system/curator.ts`)

### New API Endpoints

| Method | Path | Notes |
|---|---|---|
| GET | `/api/insights` | List open (non-dismissed) insights; optional `?category=` and `?severity=` filters |
| POST | `/api/insights/:id/dismiss` | Set `dismissed_at = now()` on an insight |

Both endpoints follow existing auth pattern (`?token=` or `x-dashboard-token` header).

### New Config Variables

| Variable | Default | Notes |
|---|---|---|
| `OPTIMIZER_ENABLED` | `true` | Disable to turn off the sweep entirely |
| `OPTIMIZER_RUN_TIME` | `03:00` | 24h clock; runs between Curator and Dream Cycle |
| `OPTIMIZER_LOOKBACK_DAYS` | `7` | Window for pattern analysis |
| `OPTIMIZER_MIN_CALLS_THRESHOLD` | `1` | Agent call count below this = "never called" |

### Startup Integration

`startOptimizer()` exported from `src/system/optimizer.ts`, called in the same startup block as `startCuratorScheduler()` and `startCleanupScheduler()`. Checks `OPTIMIZER_ENABLED` before scheduling.

---

## What Does Not Change

- Dream Cycle logic (memory consolidation)
- Curator logic (session archiving) — except one cleanup query for dismissed insights
- Agent routing, classifier, decomposer
- Tool registry and provider stack
- All existing dashboard tabs and API endpoints

---

## Implementation Order

```
Phase 1:
  1. Canvas tab browser test + push
  2. Perplexity MCP smoke test + register
  3. Subagent tier fix (chat_capable column + migration)
  4. Venice Image MCP (pending user token)
  5. Skill hygiene report script

Phase 2:
  6. system_insights schema + migration
  7. optimizer.ts (5 analyzers + sweep runner)
  8. Startup integration
  9. /api/insights endpoints
  10. Dashboard System Health panel
  11. Curator cleanup query for dismissed insights
  12. .env.example additions + CLAUDE.md env table update
```

# Agent Activity Traces — Design Spec
**Date:** 2026-05-06  
**Scope:** Enrich hive mind event capture and add a Traces view to the Hive Mind dashboard page

---

## Problem

The Hive Mind currently logs routing decisions, spawn events, and tool call names — but an observer cannot follow what an agent actually *did* during a conversation turn. There is no capture of:
- The reasoning text an agent produces before calling a tool
- Tool call arguments beyond a 200-char truncation
- Tool results (never persisted)
- A sequential, per-turn chain of thought → tool → result → response

The Logs page has no awareness of agent activity events at all.

---

## Goals

- Every conversation turn that involves tool use produces a complete, ordered trace in the Hive Mind: `agent_thought → tool_call → tool_result → (repeat) → agent_response`
- The Hive Mind dashboard gains a **Traces** tab that renders these chains as collapsible, live-updating cards
- The Logs page gains a **TRACE** filter that surfaces agent thought and tool result lines alongside standard log lines
- No new pages or tables — build on existing `hive_mind` table and `run_id` grouping

---

## Architecture

### 1. Backend — `alfred.ts` + `hive-mind.ts`

#### New hive action types (added to `HiveAction` union)
- `agent_thought` — emitted when agent produces text before a tool call
- `tool_result` — emitted after each tool execution completes
- `agent_response` — emitted when the final assistant message is saved (only when the run contained at least one tool call, so pure Q&A turns don't generate noise)

#### Changes to existing `tool_call` logging
- Remove the 200-char arg truncation from `metadata.args` — store full args string
- Keep summary line truncated to ~120 chars for display

#### Where events are emitted (both VoidAI and Anthropic loops)

```
iteration loop:
  ├─ LLM streams text…
  │   └─ if textAccum non-empty AND finish_reason is tool_calls/tool_use:
  │       → logHive('agent_thought', textAccum.slice(0,120)+'…', agentId,
  │                 { text: textAccum, iteration }, activeRunId)
  │       → logger.debug(`agent-thought: ${textAccum.slice(0,200)}`)
  │
  ├─ for each tool call:
  │   → logHive('tool_call', `Tool call: ${name}`, agentId,
  │             { tool: name, args: fullArgsString }, activeRunId)   ← no truncation
  │
  ├─ tool executes…
  │   → logHive('tool_result', `Result: ${name} (${ms}ms)`, agentId,
  │             { tool: name, result: result.slice(0,2000), duration_ms: ms, ok: true/false },
  │             activeRunId)
  │   → logger.debug(`tool-result: ${name}: ${result.slice(0,200)}`)
  │
  └─ if final textAccum and run had tool calls:
      → logHive('agent_response', textAccum.slice(0,120)+'…', agentId,
                { text: textAccum }, activeRunId)
```

#### `hive-mind.ts` additions
- Add `agent_thought`, `tool_result`, `agent_response` to `HiveAction` type
- No schema change required — `run_id` column already exists

---

### 2. API — `src/dashboard/routes.ts`

**New endpoint:** `GET /api/hive/traces?limit=30`

Algorithm:
1. Query distinct `run_id` values from `hive_mind` ordered by most recent, limit N, exclude NULLs
2. For each run_id, fetch all events ordered by `created_at ASC`
3. Return:

```ts
interface Trace {
  run_id:      string;
  agent_name:  string | null;   // from first event with a non-null agent
  started_at:  string;          // min(created_at) in run
  ended_at:    string;          // max(created_at) in run
  duration_ms: number;
  event_count: number;
  events:      HiveEvent[];
}
```

**No changes to:**
- `GET /api/hive` (global stream, unchanged)
- `GET /api/hive/stream` (SSE, unchanged — Traces tab uses it for live updates)

---

### 3. Frontend — `src/dashboard/v2/src/page-hivemind.jsx`

#### Tab bar
```
[TIMELINE]  [TRACES]
```
State: `const [tab, setTab] = useState('timeline')`

#### Timeline tab
Existing view — no changes.

#### Traces tab

**Trace card (collapsed):**
```
● @Alfred  ·  18:42:05  ·  3.2s  ·  7 events          [▶ expand]
```

**Trace card (expanded) — sequential event rows:**

| Event type | Glyph | Color | Display |
|---|---|---|---|
| `auto_route` / `manual_delegation` | `→` | cyan | "Routed to @Agent" |
| `agent_thought` | `~` | violet | First 120 chars; "show more" toggle reveals full text |
| `tool_call` | `⚙` | amber | `tool_name` + args preview; expand toggle shows full JSON args |
| `tool_result` | `✓` / `✗` | green / red | Result snippet (200 chars); expand shows up to 2000 chars |
| `tool_error` | `✗` | red | Full error message |
| `agent_response` | `◀` | neon | Response snippet; expand shows full text |

**Live update:**
- On mount, fetch `/api/hive/traces?limit=30`
- Subscribe to existing `/api/hive/stream` SSE
- On each new event: if its `run_id` matches the top trace, append to it; otherwise prepend a new trace card

---

### 4. Frontend — `src/dashboard/v2/src/page-logs.jsx`

**TRACE filter pill** added to the filter row alongside `ALL / INFO / WARN / ERROR / DEBUG`.

When `TRACE` is active:
- Show lines where `lvl === 'DEBUG'` AND `src` starts with `agent-thought` or `tool-result`
- These are written by `logger.debug()` calls added in the backend step above

No new API or SSE stream needed — the existing log stream carries these lines.

---

## Data Flow Diagram

```
alfred.ts (LLM loop)
  │
  ├─ agent produces thought text
  │   ├─ logHive('agent_thought', ..., run_id)  →  hive_mind table  →  SSE stream
  │   └─ logger.debug('agent-thought: ...')     →  log file         →  /api/logs/stream
  │
  ├─ tool_call logged (full args now)
  │   └─ logHive('tool_call', ..., run_id)      →  hive_mind table  →  SSE stream
  │
  ├─ tool executes
  │   ├─ logHive('tool_result', ..., run_id)    →  hive_mind table  →  SSE stream
  │   └─ logger.debug('tool-result: ...')       →  log file         →  /api/logs/stream
  │
  └─ final response
      └─ logHive('agent_response', ..., run_id) →  hive_mind table  →  SSE stream

Dashboard
  ├─ Hive Mind → Timeline tab: unchanged global stream
  ├─ Hive Mind → Traces tab: /api/hive/traces + SSE live append
  └─ Logs → TRACE filter: DEBUG lines from log file stream
```

---

## What's Out of Scope

- Storing full tool results beyond 2000 chars (DB size concern)
- Replay / re-run of a trace
- Cross-run search or full-text search of thought content
- Changes to the Agents page (per-agent mini-feed deferred)

---

## Files Changed

| File | Change |
|---|---|
| `src/system/hive-mind.ts` | Add 3 new action types to `HiveAction` union |
| `src/agent/alfred.ts` | Emit `agent_thought`, `tool_result`, `agent_response`; remove arg truncation |
| `src/dashboard/routes.ts` | Add `GET /api/hive/traces` endpoint |
| `src/dashboard/v2/src/page-hivemind.jsx` | Add Traces tab with collapsible chain view + live SSE update |
| `src/dashboard/v2/src/page-logs.jsx` | Add TRACE filter pill |

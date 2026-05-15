# Sub-Agent Full Embrace — Design Spec
**Date:** 2026-05-15
**Status:** Approved

## Goal

Make every agent in NeuroClaw naturally and aggressively use `run_subtask` — closing three gaps that exist today: agents ignore the tool entirely, parallel steps run sequentially, and there's no way for a parent to retrieve a completed sub-task's result. Infrastructure already exists (`sub-agent-runner.ts`, `sub-agent-triage.ts`, `run_subtask` in registry). This spec adds the behavior layer on top.

---

## What Changes (Overview)

Four targeted additions, nothing torn down:

1. **Prompt layer** — All agent system prompts get explicit `run_subtask` trigger patterns
2. **Tool layer** — New `get_subtask_result(taskId)` tool for sync result retrieval
3. **Execution layer** — `orchestrateMultiAgent()` groups parallel steps and fires them with `Promise.all()`
4. **Persona layer** — 5 built-in sub-agent specialists seeded into the agents table

**Unchanged:** `sub-agent-runner.ts`, `sub-agent-triage.ts`, `spawner.ts`, `background-tasks.ts`, DB schema, SSE streams, Hive Mind action types.

---

## Section 1: Prompt Layer

### New constant: `RUN_SUBTASK_GUIDANCE`

Added to `src/agent/alfred.ts` alongside `AGENT_COMMS_GUIDANCE` and `SPAWN_GUIDANCE_TEXT`.

```
## run_subtask — USE THIS AGGRESSIVELY

Call run_subtask when:
- The user's request has 2+ independent components (research + code,
  compare A vs B, fetch X and summarize Y)
- Any single step would take more than ~300 tokens of your own output
- You need to read/analyze multiple sources in parallel
- Context is getting long — offload new work instead of growing it further

CALL IT MULTIPLE TIMES IN ONE TURN for parallel work:
  run_subtask("research X", context)    ← fires simultaneously
  run_subtask("research Y", context)    ← fires simultaneously
  run_subtask("draft outline", context) ← fires simultaneously

DO NOT do the work yourself. DO NOT summarize what you are delegating.
Just call the tool and tell the user what is in flight.

Use agent_name to route to a specialist:
  "Researcher" → web research, knowledge retrieval
  "Coder"      → implementation, debugging, refactoring
  "Analyst"    → data analysis, comparisons, evaluations
  "Writer"     → drafts, summaries, documentation
  "Planner"    → task breakdown, architecture decisions

Use get_subtask_result(taskId) on your next turn to pull a completed
result back into context. Only call it after the user prompts again
(do not poll in a loop).
```

### Where it's injected

- `buildOrchestratorPrompt()` — appended after `SPAWN_GUIDANCE_TEXT`
- `buildTeamSection()` — appended for all specialist agents

Every active agent gets this block on every turn via the dynamic system prompt rebuild.

---

## Section 2: Tool Layer — `get_subtask_result`

### New tool in `src/tools/registry.ts`

```typescript
get_subtask_result({
  task_id: string  // taskId returned by a prior run_subtask call
})
```

**Returns (done):**
```json
{
  "ok": true,
  "status": "done",
  "result": "...sub-agent output...",
  "provider": "claude-cli",
  "model": "claude-haiku-4-5"
}
```

**Returns (running):**
```json
{ "ok": true, "status": "running", "message": "Sub-agent still working" }
```

**Returns (failed):**
```json
{ "ok": false, "status": "failed", "error": "..." }
```

### Gate

Suppressed at `spawnDepth >= 1` (same gate as `run_subtask`). Sub-agents cannot retrieve other sub-agents' results.

### Implementation

Reads from the `tasks` table by `task_id`. The `output` and `status` columns are already populated by `sub-agent-runner.ts` on completion — no schema change needed. Registered alongside `run_subtask` in `src/tools/manifest.ts`.

---

## Section 3: Execution Layer — True Parallel Steps

### Problem

`orchestrateMultiAgent()` in `alfred.ts` runs all decomposed steps sequentially in a `for` loop, even when the decomposer marks them `parallel: true`.

### Fix: Parallel group execution

**Grouping algorithm:**

1. Walk the steps array
2. Collect consecutive steps where `parallel === true` into a batch
3. When a `parallel === false` step is encountered (or end of array), flush the batch
4. Batches of size 1 run normally; batches of 2+ run via `Promise.all()`
5. Each batch's combined output is passed as `priorContext` to the next batch

**Cap:** 6 parallel steps per batch maximum (decomposer's existing 4-step limit already prevents larger fan-outs in practice).

**Before:**
```
step[0] → wait → step[1] → wait → step[2] → wait → merge
```

**After:**
```
┌─ step[0] parallel ─┐
├─ step[1] parallel ─┤  → Promise.all() → step[2] sequential → merge
└─ step[2] parallel ─┘       (one wait for the group)
```

**Change scope:** ~40 lines inside `orchestrateMultiAgent()` in `alfred.ts`. Decomposer, step structure, and merge logic are untouched.

---

## Section 4: Persona Layer — Built-in Sub-Agent Specialists

### Five permanent specialists

Seeded into the `agents` table at startup via `db.ts:seedAgents()` (idempotent). All are `temporary: false`, `status: active`, `role: specialist`. They appear in the Agents tab and users can edit their system prompts from the dashboard.

| Name | Description | Output style |
|---|---|---|
| `Researcher` | Web research, knowledge retrieval, fact-finding | Concise sourced summaries, no speculation |
| `Coder` | Implementation, debugging, refactoring | Working code only, no prose explanation |
| `Analyst` | Data analysis, comparisons, evaluations | Structured JSON/table output, quantified conclusions |
| `Writer` | Drafts, summaries, documentation | Clean prose, correct tone, user-facing quality |
| `Planner` | Task breakdown, architecture decisions | Ordered steps, dependencies called out explicitly |

If Researcher, Coder, or Planner already exist in the DB (seeded in a prior release), their records are updated in-place — no duplicates.

### Routing

When `run_subtask` receives `agent_name: "Researcher"`, `sub-agent-runner.ts` looks up that agent by name (case-insensitive exact match) in the `agents` table and uses its `system_prompt` as the sub-agent's persona instead of the generic fallback prompt.

---

## Integration Points

### Modified files

| File | Change |
|---|---|
| `src/agent/alfred.ts` | Add `RUN_SUBTASK_GUIDANCE` constant; inject into `buildOrchestratorPrompt()` and `buildTeamSection()`; refactor parallel-step loop in `orchestrateMultiAgent()` |
| `src/tools/registry.ts` | Add `get_subtask_result` tool handler |
| `src/tools/manifest.ts` | Register `get_subtask_result` name |
| `src/system/sub-agent-runner.ts` | Accept `agentName` lookup → use persona system prompt when found |
| `src/db.ts` | Seed 5 specialist personas in `seedAgents()` |

### No schema changes

All data needed by `get_subtask_result` already exists in the `tasks` table (`output`, `status`, `metadata`).

---

## Error Handling

- `get_subtask_result` with unknown `task_id` → `{ ok: false, error: "task not found" }`
- `agent_name` not found in DB → falls back to generic sub-agent persona silently
- `Promise.all()` failure in parallel group → failed steps are logged to Hive Mind individually; merge proceeds with available results and notes which steps failed
- Parallel group exceeding 6 steps → excess steps are appended as a second sequential batch (not dropped)

---

## Environment Variables

No new variables. Existing `SUB_AGENT_CONTEXT_LIMIT` and `PREFER_KIMI_FRONTIER` apply as before.

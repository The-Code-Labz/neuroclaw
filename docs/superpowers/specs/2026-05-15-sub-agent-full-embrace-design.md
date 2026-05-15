# Sub-Agent Full Embrace — Design Spec
**Date:** 2026-05-15
**Status:** Approved (rev 2 — review fixes applied)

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

### Enforcement model (explicit)

The prompt guidance is **behavioral nudging, not hard enforcement.** The LLM still decides whether to call `run_subtask`. This is the correct tradeoff: hard enforcement (e.g. post-response parsing that rejects turns where `run_subtask` wasn't called) adds latency, produces false positives on genuinely simple requests, and fights against the model's own judgment. The guidance makes the right behavior the path of least resistance. Monitoring via Hive Mind (`subtask_started` events) provides observability to tune over time.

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
(do not poll in a loop). If the result is still running, tell the user
the sub-task is still in progress and wait for their next message.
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
{ "ok": true, "status": "running", "message": "Sub-agent still working — wait for user's next message before retrying" }
```

**Returns (failed):**
```json
{ "ok": false, "status": "failed", "error": "..." }
```

**Returns (unknown task_id):**
```json
{ "ok": false, "error": "task not found" }
```

### Gate and architecture intent

Suppressed at `spawnDepth >= 1` (same gate as `run_subtask`). **This architecture is intentionally flat-only (max depth 1).** Sub-agents cannot retrieve other sub-agents' results, and cannot spawn further sub-agents. Chained `run_subtask → get_subtask_result` patterns inside a sub-agent are a deliberate non-goal in this phase. If deeper chains are needed in a future phase, the gate should move from the registry gate function into runner logic so it can be context-aware, rather than a blanket depth check.

### Implementation — atomic DB read

Reads from the `tasks` table using a single query that only returns `output` when `status = 'done'`:

```sql
SELECT status, output, metadata FROM tasks WHERE id = ? AND status IN ('done', 'failed', 'doing')
```

This is the read barrier. `output` is never read without `status` being confirmed in the same query — avoiding dirty reads from `sub-agent-runner.ts` writing `output` and `status` in separate statements.

`sub-agent-runner.ts` must write `output` and `status` atomically in a single `UPDATE` statement (not two separate calls). If the write path ever expands beyond this single `UPDATE` (e.g. a metrics write or Hive Mind call added inline), all statements must be wrapped in a `BEGIN IMMEDIATE … COMMIT` block — a comment in the code should enforce this intent so the requirement survives future edits.

**DB isolation level:** `BEGIN IMMEDIATE` is required only when the read and write are wrapped in the same transaction (a check-then-update pattern). For the standalone `SELECT` in `get_subtask_result`, a normal read transaction is sufficient — isolation is provided by the write side's `BEGIN IMMEDIATE` in `sub-agent-runner.ts`. Applying `BEGIN IMMEDIATE` to a standalone read-only `SELECT` in SQLite acquires a reserved lock unnecessarily and hurts read concurrency under load.

Registered alongside `run_subtask` in `src/tools/manifest.ts`. No schema change needed — `output` and `status` already exist in the `tasks` table.

---

## Section 3: Execution Layer — True Parallel Steps

### Problem

`orchestrateMultiAgent()` in `alfred.ts` runs all decomposed steps sequentially in a `for` loop, even when the decomposer marks them `parallel: true`.

### Scope

Parallel execution applies only **within a single `orchestrateMultiAgent()` call**, not across turns. Multi-turn orchestrations run each turn's decomposition independently.

### Fix: Parallel group execution

**Grouping algorithm:**

1. Walk the steps array
2. Collect consecutive steps where `parallel === true` into a batch
3. When a `parallel === false` step is encountered (or end of array), flush the batch
4. Batches of size 1 run normally; batches of 2+ run via `Promise.all()`
5. Each batch's combined output is passed as `priorContext` to the next batch

**Cap:** 6 parallel steps per batch maximum (decomposer's existing 4-step limit already prevents larger fan-outs in practice). If a batch somehow exceeds 6, the excess steps are appended as a sequential batch after the capped parallel batch completes — no steps are dropped. Both the parallel batch and any overflow sequential batch are annotated in Hive Mind so the degradation is observable, not silent.

**Context snapshot (race condition fix):**

Each step in a parallel batch receives its own deep-cloned snapshot of `priorContext` at dispatch time. Steps must not share a mutable reference — if they did, concurrent writes would corrupt the context passed to `mergeResults()`. Snapshot before `Promise.all()`, never after.

**Unhandled rejection fix:**

Each step call uses two `.catch()` layers before entering `Promise.all()`. The inner catch handles `runStep()` failures; the outer catch handles the case where `failedStepResult()` itself throws (malformed step object, serialization error, etc.):

```typescript
Promise.all(batch.map(step =>
  runStep(step, contextSnapshot)
    .catch(err => failedStepResult(step, err))
    .catch(err => ({ ok: false, step: step.id, error: 'failedStepResult threw', raw: String(err) }))
))
```

`failedStepResult()` must be a **pure synchronous function** — no async operations, no DB writes, no external calls. Its return type annotation must be `StepFailureResult` (not `Promise<StepFailureResult>`); TypeScript does not prevent a function from being accidentally made async, so a unit test asserting `!(failedStepResult(...) instanceof Promise)` or a `no-async` lint rule on this function should guard the invariant. This makes the outer `.catch()` a true last-resort fallback rather than a routine path. Individual failures are logged to Hive Mind as `subtask_failed`.

**Before:**
```
step[0] → wait → step[1] → wait → step[2] → wait → merge
```

**After:**
```
snapshot(priorContext)
┌─ step[0](snapshot) ─┐
├─ step[1](snapshot) ─┤  → Promise.all(.catch) → step[2] sequential → merge
└─ step[2](snapshot) ─┘       (one wait for the group)
```

**Change scope:** ~50 lines inside `orchestrateMultiAgent()` in `alfred.ts`. Decomposer, step structure, and merge logic are untouched.

### Global concurrency limit

A per-call cap of 6 is not a global limit. Add `SUB_AGENT_MAX_CONCURRENT` env var (default: `20`). Before dispatching a parallel batch, check an in-process counter (same pattern as `background-tasks.ts`). If `activeConcurrentSubAgents >= SUB_AGENT_MAX_CONCURRENT`, the batch falls back to sequential execution and logs a Hive Mind warning event (`subtask_global_limit_hit`). This is an emergency brake, not a queue — requests are not dropped, just serialized.

**Process-locality caveat:** The in-process counter enforces `SUB_AGENT_MAX_CONCURRENT` within a **single process only**. In multi-instance deployments (PM2 cluster mode, horizontal scale, multi-container), each process has its own counter and the cap becomes per-instance rather than global. For current single-process deployments this is sufficient. If multi-instance is ever added, replace the in-process counter with a Redis `INCR`/`DECR` on a TTL-keyed counter (`subtask:active:count`) — the surrounding logic is unchanged, only the counter implementation swaps out.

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
| `src/agent/alfred.ts` | Add `RUN_SUBTASK_GUIDANCE` constant; inject into `buildOrchestratorPrompt()` and `buildTeamSection()`; refactor parallel-step loop in `orchestrateMultiAgent()` with snapshot, `.catch()` wrapping, and global limit check |
| `src/tools/registry.ts` | Add `get_subtask_result` tool handler |
| `src/tools/manifest.ts` | Register `get_subtask_result` name |
| `src/system/sub-agent-runner.ts` | Accept `agentName` lookup → use persona system prompt when found; make output+status write atomic in single UPDATE |
| `src/db.ts` | Seed 5 specialist personas in `seedAgents()` |

### No schema changes

All data needed by `get_subtask_result` already exists in the `tasks` table (`output`, `status`, `metadata`).

---

## Environment Variables

| Variable | Default | Notes |
|---|---|---|
| `SUB_AGENT_MAX_CONCURRENT` | `20` | Global cap on parallel sub-agents across all calls. Breaching it serializes the batch rather than dropping requests. |
| `SUB_AGENT_CONTEXT_LIMIT` | `2000` | Existing. Max tokens injected as context into a sub-agent. |
| `PREFER_KIMI_FRONTIER` | `false` | Existing. Use Kimi K2 at frontier tier. |

---

## Error Handling Summary

| Condition | Behavior |
|---|---|
| Unknown `task_id` in `get_subtask_result` | `{ ok: false, error: "task not found" }` |
| `agent_name` not found in DB | Falls back to generic sub-agent persona silently |
| Single step failure in parallel batch | Caught by `.catch()`, logged to Hive Mind as `subtask_failed`, merge continues with remaining results |
| Parallel batch exceeds 6 steps | Excess steps run sequentially after; annotated in Hive Mind as `subtask_overflow_sequential` |
| Global concurrent limit hit | Batch serialized (not dropped); logged as `subtask_global_limit_hit` |
| `get_subtask_result` while task still running | Returns `{ status: "running" }`; agent instructs user to wait |

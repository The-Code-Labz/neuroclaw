# Mission Control Hive-Mind Upgrade — Wave 2

**Date:** 2026-07-15
**Author:** Oracle
**Status:** REVIEWED (ASAGI, 2026-07-15) — corrections folded in-line as `[ASAGI · SEVERITY]`. Verdict: C1 mechanism is REAL (ship it), but 2 FATAL + 1 MAJOR + 2 MINOR must be resolved before build/enable. **C1 confirmed a genuine HTTP-level abort. D2 needs an `updateTask` transition-gate (not just claim SQL). C3's 20-min budget is arithmetically inverted vs. real constants + blind to subtask/background tasks — both must be fixed before flipping `SENTINEL_RUNAWAY_ENABLED` on.**
**Predecessor:** `.planning/specs/2026-07-14-mission-control-hive-mind-upgrade.md` (Wave 1: Item A goal ancestry + Item B failure classification — SHIPPED, committed `9ee96e0a` on main)
**Reference repos:** Paperclip (control-plane / budgets / routines), Archon (workflow DAG / abort / validation), Pi (self-extension / release discipline)

---

## Scope

Three items, all **wiring / extending existing infra** — not greenfield subsystems. Every claim below is grounded against live code (file:line cited).

- **Item C — Runaway hard-stop (external interrupt).** Give Sentinel a real handle to abort a *live-but-runaway* task turn. Wave 1 deferred this because ASAGI proved a job-row cancel is a no-op. Grounding now shows the abort machinery mostly EXISTS — the gap is one missing external-signal wire + a Sentinel runaway pass. This is the Canvas-470s class of bug.
- **Item D — `blocked_by` dependency DAG.** First-class task dependencies so `claimNextTaskForAgent` skips tasks whose blockers aren't `done`, enabling safe parallel branch execution (worktree isolation already exists).
- **Item E — Routines scheduler → board.** Extend the existing cron subsystem with a `create_task` job_type so scheduled routines land tracked work on the Mission Control board (claim→doing→review→done), instead of firing ephemeral untracked chat messages.

Kill-switches on every item. No item hard-depends on another; they can ship independently.

---

## Ground truth (verified against disk 2026-07-15)

### Abort / timeout machinery that ALREADY exists
- `src/agent/openai-agents-backbone.ts:64` — internal `abort = new AbortController()`.
- Three internal self-aborts already fire on it:
  - **idle watchdog** `armIdle()` (`config.openaiAgents.streamIdleMs`) — model silence (`:78`).
  - **absolute ceiling** `armAbsolute()` (`config.openaiAgents.absoluteMaxMs`) — wall-clock per turn (`:96`, armed `:217`).
  - **give-up** — failed-tool streak (`:119-122`).
- `src/agent/openai-agents-backbone.ts:201` — `run(agent, input, { stream:true, maxTurns, signal: abort.signal })`. The SDK call already honors the internal signal.
- `src/system/job-worker.ts:63` — `WEDGED_JOB_CAP_MS = 25min` final backstop force-fails immortal task-jobs (immutable `first_claimed_at`).
- `src/system/stream-control.ts` — `registerStream(sessionId) → AbortSignal`, `stopStream(sessionId)`, `clearStream(sessionId)`, `isAbortError()`. Already used by the interactive route (`routes.ts:6251` register, `:6332` stop).

### The gaps (what's actually missing)
1. **External signal is dropped at the backbone boundary.** `RunBackboneOpts` (backbone `:30-41`) has NO `signal` field; the call site `alfred.ts:780` passes none. So the `signal?: AbortSignal` that `chatStream` already accepts (`alfred.ts:2181`) and threads to MCP (`:2264`) never reaches the OpenAI-agents backbone. → An external actor (Sentinel) cannot abort a specific in-flight backbone turn.
2. **Agent-task jobs register no stream.** `_runAgentTask` (`job-worker.ts:270`) calls `chatStream(userMessage, sessionId, …, agent.system_prompt, payload.agentId)` — 5 args, no signal, no `registerStream`. So even with #1 fixed there is no per-task abort handle to call.
3. **No stable run-start timestamp.** Tasks have `last_heartbeat_at` (refreshed every 20s — moves, so useless for elapsed-time) and `updated_at`. There is **no `doing_since`**. Wave 1 proposed it but shipped only A+B. A wall-clock runaway budget needs an immutable start stamp.
4. **No dependency edges.** `claimNextTaskForAgent` (`db.ts:5258`) filters `status='todo' AND archived=0 AND task_source='dashboard' AND (agent_id IS NULL OR agent_id=@agentId)`, ORDER BY `task_order, priority, created_at`. No `task_dependencies` table exists anywhere.
5. **No board-creating routine.** `cron_jobs` `job_type` enum (`cron-scheduler.ts:72-78`) = `agent_message | outbound_webhook | shell_command | n8n_workflow | kestra_flow`. `agent_message` fires `chatStream` directly (`:112-134`) — ephemeral, not on the board, no Sentinel/holdout coverage.

### Non-backbone planes (honest caveat surface)
`chatStream` routes to different runners by provider (`alfred.ts:2228-2266`): anthropic/gateway/claude-interactive → `chatStreamAnthropic`; codex → `chatStreamCodexCli`; antigravity → `chatStreamAntigravityCli`; opencode → `chatStreamOpencodeCli`; mcp → `chatStreamMcp` (already gets `signal`); else → `chatStreamOpenAI` (backbone). **Canvas is not any of these** — `src/canvas/engine.ts` calls the LLM directly and was the actual 470s offender; it is out of scope for the backbone signal wire and handled separately in C4.

---

## Item C — Runaway hard-stop

### C1 · Thread external signal into the backbone
- Add `signal?: AbortSignal` to `RunBackboneOpts`.
- At the top of `runOpenAiAgentsBackbone`, chain it to the internal controller:
  ```ts
  if (opts.signal) {
    if (opts.signal.aborted) abort.abort();
    else opts.signal.addEventListener('abort', () => abort.abort(), { once: true });
  }
  ```
  This reuses ALL existing terminal handling (`bailReportBack`) — an external abort simply looks like one more reason the internal `abort` fired. No new teardown path.
- Thread `signal` from `alfred.ts:780` (and the chat-mode call at `:1990`) ← `chatStreamOpenAI` ← the `signal` param `chatStream` already carries.
- **Distinguish external abort in the report-back note.** Add a fourth flag `extAborted` so `bailReportBack` (`backbone:130`) surfaces *"Stopped — this task exceeded its runtime budget and was interrupted by Sentinel"* rather than mislabeling it as idle/absolute. Without this, a Sentinel kill would print the misleading "model went quiet" message.
- **[ASAGI · MEDIUM] `extAborted` MUST also be added to BOTH terminal conditionals** — `backbone:240` and `:294` (`if (gaveUp || idleAborted || absAborted) return bailReportBack();` → `|| extAborted`). ASAGI traced the full abort chain (`run.js:1005/1010` → `openaiChatCompletionsModel.js:352` → stock `openai` client `client.js:490-498` → fetch AbortController) and **confirmed C1 is a genuine HTTP-level abort, not a between-chunks gate** — it kills a wedged single completion even on total silence, for both VoidAI and OpenRouter (both use the stock `openai` client). BUT: if `extAborted` isn't wired into those two conditionals, an external-only abort falls through to the SUCCESS path — `reportProviderSuccess()` fires (`:259`, false provider-health signal) and truncated partial text returns as `ok:true`. (The task ROW is saved from corruption anyway because C3's `agent_id:null` makes `stillOwner()` false at `job-worker.ts:339/356` — but the telemetry pollution and mislabeled note are real.) Wire it.

### C2 · Register a stream for agent-task runs
In `_runAgentTask` (`job-worker.ts:270`), after `sessionId` is resolved:
```ts
const signal = registerStream(sessionId);   // src/system/stream-control
try {
  await chatStream(userMessage, sessionId, onChunk, agent.system_prompt ?? '', payload.agentId,
                   undefined, undefined, undefined, undefined, signal);
} finally {
  clearStream(sessionId);
}
```
Now `stopStream(sessionId)` reaches the live turn. `clearStream` in the existing `finally` prevents controller leaks across retries.

### C3 · Sentinel runaway pass (the new detector)
A NEW pass in `sentinel.ts`, **strictly complementary** to the existing stale pass (which handles `!isTaskLive`). This pass handles `doing` + **live** (heartbeat fresh) tasks that have exceeded a wall-clock budget:
```
SELECT id, agent_id, session_id, doing_since FROM tasks
WHERE status = 'doing'
  AND doing_since IS NOT NULL
  AND (now - doing_since) > RUNAWAY_BUDGET_MS
```
For each hit:
1. `stopStream(session_id)` — interrupt the live turn (C1+C2 make this real).
2. **`updateTask(id, { status:'blocked', agent_id: null, last_error:'runaway: exceeded runtime budget, interrupted' })`.**
   - `agent_id = null` is **load-bearing** (ASAGI's Wave-1 Item-C finding, carried forward): it flips BOTH supersession guards — `stillOwner()` (`job-worker.ts:301`) returns false, so when the interrupted run unwinds it takes the "reassigned mid-run — finalize without retry" branch (`:356`) and does NOT overwrite `blocked` with `review`. Changing only `status` would let the zombie run silently revert the stop (proven in Wave 1).
3. `bumpFailureCount(id)` + `logHive('task_runaway', …)`.
4. Per-task cooldown (reuse the existing stale-pass cooldown map) so one runaway can't spam.

**Budget resolution (per-agent, tier-aware):** the ordering rule is `absoluteMaxMs < RUNAWAY_BUDGET_MS < WEDGED_JOB_CAP_MS` — Sentinel interrupts AFTER the backbone's own graceful ceiling has had its chance, but BEFORE the blunt force-fail backstop.

**[ASAGI · FATAL — the proposed 20 min is arithmetically inverted; the real on-disk constants are already broken independent of Wave 2]:**
- `config.ts:579` `absoluteMaxMs` = **45 min** (2700000 ms) — NOT the "generous but small" value the draft assumed.
- `job-worker.ts:63` `WEDGED_JOB_CAP_MS` = **25 min**.
- **Already inverted today:** `WEDGED_JOB_CAP_MS (25) < absoluteMaxMs (45)` — so the backbone's graceful `bailReportBack()` absolute ceiling is **currently dead code** for any agent_task/background_agent that runs 25–45 min; the blunt job-worker force-fail (`job-worker.ts:96`) always wins first. (Also `job-worker.ts:56` comment claims "~15min plane timeout" — stale, doesn't match the 45 min reality; one-line fix, do it regardless.)
- Layering the draft's `RUNAWAY_BUDGET_MS=20min` gives `20 < 25 < 45` — Sentinel would fire BEFORE the backbone ceiling on every 20–45 min turn, violating this spec's OWN ordering rule and clipping exactly the legitimate long work Risk #2 warns about.

**Resolution required BEFORE flipping the switch — pick one, don't trust the 20 min number:**
(a) **Re-derive the constants first:** lower `absoluteMaxMs` (e.g. → 20 min) and keep `WEDGED_JOB_CAP_MS` above it (e.g. → 30 min), THEN set `RUNAWAY_BUDGET_MS` between (e.g. 25 min). This also fixes the pre-existing dead-ceiling bug. **Recommended.**
(b) Or leave the constants and set `RUNAWAY_BUDGET_MS` > 45 min (e.g. 50 min) and raise `WEDGED_JOB_CAP_MS` > that — but this makes the "hard stop" so late it barely helps.

Per-agent override `AGENT_RUNAWAY_BUDGET_<NAME>` (mirror the Wave-1 token-budget resolver pattern). Kill-switch `SENTINEL_RUNAWAY_ENABLED` (default **OFF** until C1+C2 verified with one real interrupt AND the constant ordering is corrected — see Risks).

### C4 · `doing_since` stamp (prerequisite for C3)
- Migration: `ALTER TABLE tasks ADD COLUMN doing_since INTEGER`.
- Stamp it wherever a task flips to `doing`, and ONLY on the todo→doing edge (never refresh on re-entry, or elapsed resets):
  - raw claim SQL `claimNextTaskForAgent` (`db.ts:5287`) — add `doing_since = ?`.
  - `updateTask` — when `status` transitions to `doing` and `doing_since` is currently null, set it; clear it (`null`) on any exit from `doing` (review/done/failed/blocked/todo) so a retry re-stamps fresh.
- `_runAgentTask` also sets `status:'doing'` at `:296` — route that through the same `updateTask` stamp logic.
- **[ASAGI · MAJOR] Two MORE write sites set `status='doing'` via raw INSERT, bypassing `updateTask` entirely — my grep missed both, and both would be permanently runaway-IMMUNE (`doing_since = NULL` forever):**
  1. **`sub-agent-runner.ts:175`** — raw `INSERT INTO tasks (... status ...) VALUES (..., 'doing', ...)` for every `run_subtask` (task_source='subtask').
  2. **`createTask()` in `task-manager.ts:~121-148`** — raw INSERT that takes `opts.status` at *creation* (not a transition, so the todo→doing edge patch never sees it). Called with `status:'doing'` from **`background-tasks.ts:58`** for every `createBackgroundTask` (task_source='background').
  Since C3's query hard-requires `doing_since IS NOT NULL`, the entire `subtask` and `background` task classes would be invisible to the runaway pass — and those are the async, unattended, LLM-driven categories STRUCTURALLY MOST LIKE the Canvas-470s wedge this item chases. **Fix: stamp `doing_since` in `insertSubAgentTask`'s raw INSERT, and in `createTask()`'s raw INSERT when `opts.status === 'doing'`.** Not an edge case — a whole class of live work.

### C5 · Canvas hard-timeout (separate plane, the actual 470s fix)
Out of the backbone path entirely. In `src/canvas/engine.ts`, wrap the direct LLM completion in an `AbortController` with `CANVAS_LLM_TIMEOUT_MS` (proposed **120s**) so a wedged generation fails fast instead of running 8 min. This complements — does not replace — the Wave-1 stub-guard + the `CANVAS_MODEL` decouple already shipped. Listed here for completeness; can split to its own micro-change.

---

## Item D — `blocked_by` dependency DAG

### D1 · Schema — join table (not a JSON column)
```sql
CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id       TEXT NOT NULL,   -- the dependent (blocked) task
  depends_on_id TEXT NOT NULL,   -- the blocker (must be done first)
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (task_id, depends_on_id)
);
CREATE INDEX IF NOT EXISTS idx_task_deps_task ON task_dependencies(task_id);
CREATE INDEX IF NOT EXISTS idx_task_deps_blocker ON task_dependencies(depends_on_id);
```
Join table > JSON array: indexable both directions (needed for "what does X block" cascade), clean cycle checks, no read-modify-write races on a JSON blob.

### D2 · Gate the claim
Add to the `claimNextTaskForAgent` filter list (`db.ts:5265`):
```sql
AND NOT EXISTS (
  SELECT 1 FROM task_dependencies d
  JOIN tasks bt ON bt.id = d.depends_on_id
  WHERE d.task_id = tasks.id
    AND bt.status NOT IN ('done')
)
```
Only claim a task when EVERY blocker is `done`. A `cancelled` blocker is NOT `done` → it keeps the dependent blocked (deliberate: cancelling a blocker requires an explicit dependency-edge cleanup, so you can't accidentally release downstream work by cancelling upstream). Document this; add a helper `clearTaskDependencies(taskId)` for the intentional case.

**[ASAGI · FATAL] The claim-SQL gate ALONE is NOT airtight — it's bypassable via a core everyday tool, which makes Item D decorative-worse-than-nothing without this fix.** `manage_task(action="update", task_id=<any>, status="doing")` → `registry.ts:~3046-3060` → calls `updateTask(id, {status:'doing'})` **directly on an arbitrary task id** with ZERO dependency check, ZERO ownership check, never touching `claimNextTaskForAgent`. This is *the* tool the system prompt tells every agent to use for task hygiene — so any agent trivially runs a dependency-blocked task with one normal call, no error, no log. This falsifies D4's stated invariant outright. **Required (not optional): the SAME `NOT EXISTS` dependency check must ALSO gate the transition-to-`doing` inside `updateTask()` itself** — when `fields.status === 'doing'` and the task has an unmet blocker, short-circuit to a no-op/error. Gating only the claim SQL ships a join table that looks dependency-safe (⛔ badge, D4 docs) while being silently racy. (Checked `assign_task_to_agent`: always mints a fresh `randomUUID()` task with no `dependsOn` field → cannot target a pre-existing blocked task, so NOT a vector. Only `manage_task` is.)

### D3 · Edge management + cycle guard
- `addTaskDependency(taskId, dependsOnId)` — refuse self-edge; refuse if it would create a cycle (DFS from `dependsOnId` over existing edges; if it reaches `taskId`, reject). Refuse if either task is archived/nonexistent.
- **[ASAGI · MINOR] Document the hard-delete asymmetry:** `manage_task(hard=true)` → raw `DELETE FROM tasks` drops the blocker row, and the D2 `INNER JOIN` then loses the edge → the dependent silently un-blocks. Inconsistent with the deliberate "cancelled blocker still blocks" design, but acceptable since hard-delete is rare + explicit. Note it; optionally cascade-delete edges or warn on hard-delete of a blocker.
- Surface via `manage_task` (a `dependsOn?: string[]` field on create/update) and a small `/api/tasks/:id/dependencies` route for the dashboard.
- The autonomous loop / `claim_next_task` need no change beyond D2 — the gate does the work.

### D4 · Visibility
- Return `blocked_by` (unmet blocker count) on task read so the board can show a "⛔ blocked by N" badge and Sentinel's classification (Item B) can distinguish *dependency-blocked* from *fatally-blocked*. **Dependency-blocked tasks must be EXEMPT from the stale pass** — a task legitimately waiting on a blocker is not stalled.
- **[ASAGI · FATAL correction] The original invariant here ("a todo task with unmet deps never enters doing, so the passes never see it") is FALSE** — see the D2 `manage_task` bypass above. Once the `updateTask` transition-gate is added (D2 fix), the invariant holds again: a blocked task can no longer be flipped to `doing` by any path, so it stays in `todo`, is never claimed, and the stale/runaway passes never see it. The remaining guard: do not let Sentinel's *failure classifier* mark a never-claimed dependency-waiting task as fatal. **This D4 exemption is only sound AFTER the D2 `updateTask` gate lands — they ship together.**

---

## Item E — Routines scheduler → board

### E1 · New `create_task` job_type
Extend the `cron_jobs` `job_type` handling in `cron-scheduler.ts` `_execute` switch (`:72`):
```ts
case 'create_task': output = await _runCreateTask(job, run.id); break;
```
`_runCreateTask` parses `config` = `{ title, description?, agentId?, projectId?, priority?, dependsOn?, coalesceKey? }` and calls `createTask(...)` (task-manager) → lands a tracked task on the board that flows through the full pipeline (claim → doing → review → holdout → done) with Sentinel + ancestry (Item A) + classification (Item B) coverage. Contrast with `agent_message` which fires an ephemeral `chatStream`.

**[ASAGI · MINOR] The agent-facing `schedule_job` MCP tool's zod enum (`tools/schemas.ts:575`) does NOT include `'create_task'`** — it must be added alongside the `cron-scheduler.ts` switch arm, or the primary way a routine gets created (an agent calling `schedule_job`) rejects it. (The REST route `routes.ts:6960` is free-text and would accept it, but the tool is the real entry point.)

### E2 · Coalescing (anti-stampede)
Before creating, skip if an OPEN task from this routine already exists:
```
SELECT 1 FROM tasks
WHERE routine_key = @coalesceKey
  AND status IN ('todo','doing','review','blocked')
LIMIT 1
```
- Migration: `ALTER TABLE tasks ADD COLUMN routine_key TEXT` (nullable; set only for routine-spawned tasks).
- Default `coalesceKey = cron_jobs.id` so a routine that fires while its previous task is still open does NOT pile up duplicates (the Paperclip "catch-up policy" — one outstanding instance, not a backlog stampede). A routine wanting concurrent instances sets a unique `coalesceKey` per fire (e.g. include the date).

### E3 · No scheduler-loop change
`startCronScheduler` / `syncJob` / the `cron_run` enqueue path (`cron-scheduler.ts:42-49`) are untouched — a `create_task` job rides the exact same `enqueueJob('cron_run', …)` → `_runCronJob` → `executeJobNow` path as every other job_type. Only the switch arm + one runner fn + one column are new.

---

## Migrations summary
1. `ALTER TABLE tasks ADD COLUMN doing_since INTEGER` (C4)
2. `CREATE TABLE task_dependencies (...)` + 2 indexes (D1)
3. `ALTER TABLE tasks ADD COLUMN routine_key TEXT` (E2)

All additive, nullable, backward-compatible. No backfill needed (null = pre-existing behavior).

---

## Kill-switches
- `SENTINEL_RUNAWAY_ENABLED` (default OFF until verified)
- `RUNAWAY_BUDGET_MS` + `AGENT_RUNAWAY_BUDGET_<NAME>`
- `CANVAS_LLM_TIMEOUT_MS` (0 = disabled)
- Dependency gate: no switch needed (empty `task_dependencies` = today's behavior exactly).
- `create_task` job_type: inert unless a routine of that type exists.

---

## Risks & mitigations
1. **C1 double-abort / listener leak.** `addEventListener(..., { once:true })` + the run always ends (completed or catch) — controller is GC'd with the closure. Guard the already-aborted case explicitly (`signal.aborted` at entry). LOW.
2. **C3 killing legitimately-long work.** The whole reason the budget is 20 min and per-agent overridable. It sits between `absoluteMaxMs` (graceful backbone ceiling) and `WEDGED_JOB_CAP_MS` (blunt backstop). Ships OFF; enable only after observing real `doing_since` durations in prod for a day. MEDIUM — this is the one lever that can cut real work.
3. **C3 proven-real requirement.** Before flipping `SENTINEL_RUNAWAY_ENABLED` on, verify end-to-end: start a deliberately-looping agent task, confirm `stopStream` actually interrupts the backbone turn (not just marks the row). If C1's signal chain doesn't truly abort the SDK run for a given provider, C3 degrades to the same relabel-only no-op Wave 1 rejected — so this gate is mandatory, not optional.
4. **D2 claim-query cost.** The `NOT EXISTS` subquery runs per claim; indexed on `task_dependencies(task_id)`. Negligible at board sizes we run. LOW.
5. **D3 cycle-check races.** Two concurrent `addTaskDependency` calls could each pass the DFS then jointly form a cycle. Wrap edge insert + cycle check in an IMMEDIATE transaction (same pattern as `claimNextJob`). LOW-MED.
6. **E2 coalesce vs. intentional re-fire.** Default = one outstanding instance. Documented escape hatch (unique `coalesceKey`). LOW.

---

## Build order (recommended)
1. **C4 `doing_since`** (migration + stamp) — prerequisite, harmless alone.
2. **C1 + C2** (signal wire) — makes abort real; verify with a manual `stopStream` on a live task.
3. **C3** (Sentinel runaway pass) — ships OFF; enable after #2 verified + a day of duration data.
4. **D1–D4** (DAG) — independent; can run parallel to C.
5. **E1–E3** (routines) — independent; smallest surface.
6. **C5 Canvas timeout** — independent micro-change.

Items C, D, E are mutually independent — can be three parallel sub-agent builds after C4 lands.

---

## Explicitly OUT of scope (Wave 3 candidates)
- Per-agent cumulative token/cost budget with hard-stop (Paperclip governance) — distinct from `token-guard.ts` (per-turn context window) and from C3 (wall-clock). Needs a new cumulative accumulator; real work.
- Archon-style validation-gate node type (deterministic `bash:` tsc/test gate before review).
- Full goal-tree UI / org-chart visualization.
- Webhook-triggered routines (E covers cron-triggered only; the `cron_jobs` table already has outbound webhook support but inbound triggers are separate).

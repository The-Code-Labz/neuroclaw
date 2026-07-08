---
title: Task pipeline (Mission Control) — full audit
date: 2026-06-25
status: findings (verified)
---

# Mission Control full audit — 2026-06-25

5-dimension parallel deep-dive (state machine, failure_count/retry, liveness/Sentinel,
concurrency/claim, job-worker/API/tools). All findings cite file:line; CONFIRMED = verified in code.

## 🔴 CRITICAL

### 1. `review` is an orphanable dead-end (CONFIRMED)
`updateTask({status:'review'})` schedules the holdout verdict via a **non-durable** `setImmediate`
(`task-manager.ts:203-206`). `job-worker.ts:267` flips agent_task → `review` and relies entirely on it.
If the process dies between the `status='review'` commit and the verdict write, the task is stranded forever:
`recoverStuckDoingTasks` resets only `'doing'` and is **boot-only** (`db.ts:4489-4504`, `server.ts:486`);
Sentinel/watchdog/archivist all ignore `review`. Restarts are frequent → realistic data loss.
**Fix:** add `recoverStuckReviewTasks()` (re-fire `applyHoldoutVerdict` or reset→todo) at boot + periodically.

## 🟠 HIGH

### 2. Immortal-live heartbeat (CONFIRMED)
Task heartbeat is a **bare 20s timer** (`job-worker.ts:80-88`) not tied to token progress; it stamps
`last_heartbeat_at` for the whole life of the `await chatStream` promise. `isTaskLive` L3 stays true →
Sentinel + watchdog skip the task (`sentinel.ts:184`, `task-watchdog.ts:80`). A wedged run stays `doing`
for the full per-plane wall-clock cap (5–15min; only the openai-agents backbone has a true progress-tied
idle abort) and **forever** if any plane has no cap / timeout=0.
**Fix:** stamp `touchTaskHeartbeat` only when `onChunk`/`onMeta` fired since the last tick (keep the L1
`touchJobClaim` timer bare). Collapses immortal-live into stale-detectable within one liveness window.

### 3. `enqueueJob` has zero idempotency → double execution (CONFIRMED)
`enqueueJob` (`db.ts:4265`) always inserts; `assign_task_to_agent` (`registry.ts:1007`) and the
autonomous loop (`autonomous-loop.ts:236`) enqueue **unconditionally**. Same task → two open `agent_task`
jobs → the agent turn runs **twice** (tools fire twice). `stillOwner()` only suppresses the duplicate
**status write**, not the side effects.
**Fix:** dedup one open job per taskId (guarded INSERT … WHERE NOT EXISTS / partial unique index on
`json_extract(payload,'$.taskId')` where status IN pending/claimed).

### 4. `claim_next_task` tasks re-execute on restart (CONFIRMED)
`claimNextTaskForAgent` flips task→`doing` but **never enqueues a job** (`db.ts:4357`); the claiming agent
runs it inline. On restart mid-turn, `recoverStuckDoingTasks`→`recoverOrphanAgentTasks` re-enqueues from
scratch → re-runs started side effects. Also can stall ~2h before the watchdog acts.
**Fix:** recover claimed tasks into the **same** session (resume) or only auto-recover when `session_id IS NULL`.

### 5. `failure_count` integrity + two uncoordinated retry budgets (CONFIRMED, multi-agent)
- Non-atomic read-modify-write across 3+ writers (`job-worker.ts:284`, `task-manager.ts:228`,
  `task-watchdog.ts:89`) → lost-update race. Holdout path writes from a stale snapshot captured before a
  multi-second LLM call.
- Two independent budgets: job `attempts`/`max_attempts` vs task `failure_count`/`max_retries`, advanced on
  disjoint paths → diverge; transient-error path undercounts; holdout-bounce sets `todo` but doesn't re-enqueue.
- Off-by-one: holdout uses `< max_retries` (`task-manager.ts:225`), watchdog uses `>= MAX_RECOVERIES` on the
  pre-increment (`task-watchdog.ts:91`) → a task at fc=2 is retriable by one, failed by the other.
- No reset on success; `execute_now` hardcodes `failure_count:1` (`registry.ts:1003`).
**Fix:** single owner `bumpFailureCount()` atomic SQL increment; reset to 0 on `done`; align operator +
honor task `max_retries`; (deeper) collapse the two budgets — set agent_task `max_attempts=1`, route all
retries through the task state machine.

### 6. PATCH `/api/tasks/:id` no status validation + enum drift (CONFIRMED)
`body.status` is unvalidated (`routes.ts:1433,1450`) → invalid status hits the DB CHECK, no try/catch → **500**.
Canonical status set disagrees across 3 places: DB CHECK (7), `manage_task` enum (6, missing `failed`),
PATCH (0). Dashboard can set `done` directly, bypassing the holdout-review gate.
**Fix:** validate against one canonical set (DB CHECK) → 400 on mismatch; wrap in try/catch; reconcile the enums.

## 🟡 MEDIUM

7. **Closed-status tasks invisible in the dashboard** (CONFIRMED) — board has only todo/doing/review/done
   columns (`page-tasks.jsx:12-17`); `failed`/`blocked`/`cancelled` render nowhere, aren't counted, aren't
   archived → the `blocked`/`cancelled` we just made settable are **invisible**. Also background tasks
   (`task_source='background'`) pollute the human board (no source filter). **Fix:** add a closed bucket +
   filter background off the board.
8. **Subtask→review grades the wrong artifact** (CONFIRMED) — holdout fires for any task; a `task_source='subtask'`
   row's `session_id` is the parent session, so it grades the parent's last messages, not `tasks.output`
   (`task-manager.ts:203` + `holdout-reviewer.ts:31`). **Fix:** skip holdout for subtasks or read `tasks.output`.
9. **`blocked` accumulates unbounded** (CONFIRMED by-design) — no TTL/alert/archival; archivist excludes it.
   **Fix:** age-based alert or archival policy for stale blocked.
10. **Watchdog/job-queue ignore task `max_retries`** — hardcoded `MAX_RECOVERIES=3` / `max_attempts=3`
    (`task-watchdog.ts:8`). **Fix:** honor the task's own `max_retries`.
11. **Temp-agent slot starvation** (CONFIRMED) — agent_task success→`review` never deactivates the temp agent;
    it holds a `TEMP_AGENT_HARD_LIMIT` slot until the 6h TTL reaps it (`job-worker.ts:294` only fires on failure).
    **Fix:** deactivate-if-no-open-work on the review→done transition.
12. **`stillOwner` guards status, not side effects** (CONFIRMED) — reassigning a slow-but-alive task lets the
    old run finish its tool calls; only the status write is suppressed → duplicate work. **Fix:** cooperative
    cancel — thread an ownership-keyed abort signal into `chatStream`.

## 🟢 LOW
- Board vs claim ordering tiebreak diverges (`created_at DESC` vs `ASC`) — cosmetic.
- Discipline panel: lifetime hive counts vs current rows; can show bare UUIDs for departed agents; churn inflates "self-driving".
- Chat-mode `chatStreamPlainOpenAI` has no idle watchdog (low realistic impact — tool-less).
- Watchdog can mis-recover a stale subtask as an agent_task (no task_source filter).

## What's healthy (verified, no action)
Atomic claim transactions (`claimNextJob`, `claimNextTaskForAgent`) are race-free IMMEDIATE txns; task-endpoint
auth is solid; no archived leakage onto the live board; temp-agent TTL backstop works; `escalatedTasks` map is
bounded; `markBlocked` tasks can't be re-picked; claim-heartbeat anti-reclaim guard is correct.

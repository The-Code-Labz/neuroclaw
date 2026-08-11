# Mission Control — Deconstruction & Rewrite

**Author:** Oracle · **Date:** 2026-08-11 · **Status:** DRAFT — awaiting review

---

## 1. Problem

Mission Control is semi-functional. The user's framing — *"an amalgamation/abomination … too many bugs we can never fix"* — is architecturally accurate, and the reason incremental fixes keep failing is structural, not incidental:

**There is no single owner of task lifecycle.** Nine independent background loops mutate the same `tasks` table on their own schedules, with their own definitions of "stale", "orphan", and "dead". Every bug fixed in one loop is reachable again through the other eight.

### 1.1 Measured surface (live, 2026-08-11)

| Metric | Value |
|---|---|
| Modules in the task subsystem | 19 files, **4,786 LOC** |
| Background loops touching tasks | **9** |
| Modules that **write** `tasks` | **7** |
| Modules that independently `enqueueJob('agent_task')` | **5** |
| `sentinel.ts` alone | **981 LOC**, ≥7 responsibilities |

**The 9 loops:** `sentinel`, `task-watchdog`, `task-archivist`, `task-health`, `handoff-recovery`, `handoff-archivist`, `stale-run-sweeper`, `self-heal/heal-loop`, `autonomous-loop`.

**The 5 dispatchers:** `autonomous-loop:264`, `sentinel:398`, `sentinel:520`, `sentinel:617`, `task-manager:417`, `task-watchdog:122`.

---

## 2. Evidence — four concrete defects

All four are consequences of the same root cause (no single authority). All are measured, not inferred.

### D1 — The auto-fire link does not exist (P0, user-visible, blocks a live cron)

The user's mental model — *trigger → task in Mission Control → auto-fires the agent* — is correct as an intent and **absent as an implementation**.

- `cron-scheduler.ts:_runCreateTask` creates the task with `task_source:'dashboard'` and returns. It **does not dispatch**.
- The only component that claims `todo` tasks off the board is `autonomous-loop`.
- `startAutonomousLoop` is **not wired into `server.ts` boot** (grep: zero hits alongside the other 20 `start*()` calls).
- Live check: `GET /api/autonomous/status` → `{"running": false}`.

**Consequence:** cron job `7613d990` (Weekly gacha banner refresh → Yoimiya, `0 9 * * 0`) will fire Sunday, create a task, and that task will sit in `todo` indefinitely. The cron will report success. Nothing will run.

This is not a Yoimiya-specific bug — **every `create_task` cron is a silent no-op today.**

### D2 — Live tasks are silently archived (P0, data loss)

`task-archivist` correctly restricts itself to `TERMINAL_STATUSES = ['done','failed','cancelled']`. Yet the live DB holds **14 archived non-terminal tasks**:

| status | archived_by | n |
|---|---|---|
| todo | **null** | 13 |
| todo | `autonomous-cleanup` | 9 |
| todo | `dashboard` | 6 |
| blocked | `dashboard` | 3 |
| doing | `autonomous-cleanup` | 1 |
| review | **null** | 1 |

An archived `todo` is unreachable: every claim path filters `archived = 0`. These are **28 tasks that were accepted, acknowledged, and silently discarded** — the oldest 51–53 days.

`archived_by = null` on 14 of them means the write path is **unattributed** — we cannot even name the offender from the data.

### D3 — 45% of failures record no reason (P1, undebuggable)

```
failed total: 117   |   last_error NULL/empty: 53   (45%)
```

Of the 64 that *do* record a reason: 22 agent-resolution, 14 rate/quota, 4 holdout-reject, 2 timeout, 22 other. The remaining 53 are unfalsifiable. This is the direct cause of "bugs we can never fix" — half the failure population carries no evidence.

### D4 — Dead code inside the state machine (P2)

`sentinel.ts:497` documents its own dead branch:

> *"(Marker reuses reassigned_to_agent_id, NOT escalation_level: MAX_ESCALATIONS is …"*

`MAX_ESCALATIONS` is unreachable because `markBlocked` deletes the state row before the check at line 699 can fire. A previously-shipped fix had to route *around* it rather than through it. The escalation ladder is not the ladder it appears to be.

---

## 3. Root cause

> **`tasks` is a shared mutable global with seven writers, five dispatchers, nine schedulers, and no owner.**

Every observed defect is a variant of this:
- D1 — no one owns "ready → dispatched", so the edge simply doesn't exist.
- D2 — multiple owners of "archive", so a non-terminal path exists and nobody notices.
- D3 — multiple owners of "fail", so the one that forgets `last_error` is never caught.
- D4 — escalation state split across two modules, so a guard becomes unreachable.

This is why incremental fixes don't hold. **The fix must change ownership, not behaviour.**

---

## 4. Design — Supervisor + Detectors

### 4.1 The invariant

> **Exactly one component may transition a task's `status`. Everything else observes and reports.**

`TaskSupervisor` is that component. All other loops become **detectors**: pure functions returning *findings*, never writing.

```
detectors (pure, read-only)         supervisor (sole writer)
─────────────────────────────       ─────────────────────────
stale-detector      ─┐
runaway-detector     │              ┌──────────────────┐
orphan-detector      ├─ findings ─▶ │ TaskSupervisor   │─▶ tasks (single writer)
dependency-detector  │              │  · transition()  │─▶ jobs  (single dispatch)
health-detector     ─┘              │  · dispatch()    │─▶ audit (mandatory)
                                    └──────────────────┘
```

### 4.2 Transition table (explicit, exhaustive, testable)

Today the state machine is *implied* by scattered `updateTask({status})` calls. It becomes data:

| from | to | trigger | guard |
|---|---|---|---|
| `todo` | `doing` | dispatch | agent active, deps satisfied, not archived |
| `doing` | `review` | agent completion | evidence present |
| `doing` | `todo` | recovery | failure_count < max |
| `doing` | `failed` | recovery exhausted | **`last_error` required** |
| `review` | `done` | holdout approve | verdict recorded |
| `review` | `todo` | holdout reject | retries remain |
| `review` | `failed` | holdout reject | retries exhausted; **`last_error` required** |
| any | `blocked` | systemic signature | **`last_error` required** |
| any | `cancelled` | human | — |
| **terminal only** | archived | archivist ≥24h | **status ∈ terminal (hard assert)** |

Two invariants enforced in one place, closing D2 and D3 structurally:
- **`archived = 1` requires terminal status** — makes D2 unrepresentable.
- **`→ failed|blocked` requires non-empty `last_error`** — makes D3 unrepresentable.

### 4.3 The missing edge (closes D1)

The supervisor owns `todo → doing`, which is precisely the edge nobody owns today. On each tick it selects dispatchable tasks (`status='todo' AND archived=0 AND agent active AND deps met`) and enqueues `agent_task`, subject to a **global concurrency cap**.

This makes cron→task→auto-fire work **by construction**, without depending on autonomous mode being manually started. Autonomous mode becomes what it should be — an optional *drain-the-board-aggressively* mode, not the only path to execution.

**Concurrency cap is mandatory, not optional.** Today's accidental safety property is that nothing auto-dispatches. Removing that without a cap converts a stalled board into a stampede. Default conservative (`MC_MAX_CONCURRENT_TASKS=3`), env-tunable, enforced in the same place as the transition.

### 4.4 What to keep / merge / delete

**KEEP (essential, works):**
- The 7-status state machine — the vocabulary is right.
- `job-worker` + `agent_task` — durable execution is sound.
- `holdout-reviewer` — independent verification is genuinely valuable.
- `failure-classifier`, `completion-evidence`, `task-classification` — pure, no lifecycle writes.
- `cron-scheduler` — correct, and its `create_task` type is the right primitive.

**MERGE into supervisor+detectors (9 loops → 1 loop + N pure detectors):**

| current | becomes | why |
|---|---|---|
| `sentinel` (981) | stale/runaway/budget **detectors** + supervisor transitions | 7 responsibilities in one module |
| `task-watchdog` (170) | orphan **detector** | overlaps sentinel stale-detection |
| `task-health` (103) | health **detector** | read-only already |
| `stale-run-sweeper` | run-liveness **detector** | overlaps watchdog |
| `handoff-recovery` (380) | handoff **detector** | writes tasks today |
| `task-archivist` (74) | supervisor archive step | needs terminal-only assert |
| `autonomous-loop` (379) | thin driver over supervisor | stops being the only dispatch path |

**DELETE:**
- `MAX_ESCALATIONS` dead branch (D4) — replace with the explicit table.
- Duplicate stale-detection across sentinel/watchdog/stale-run-sweeper.
- The four redundant `enqueueJob('agent_task')` call sites.

**ADD:**
- `TaskSupervisor` — single writer, explicit transitions.
- Mandatory transition audit: `(task, from, to, actor, reason)` — no unattributed writes (kills the `archived_by=null` class).
- **Concurrency cap** on auto-dispatch.
- Transition-table unit tests — currently the state machine has no direct coverage.

---

## 5. Migration — strangler, not big-bang

A big-bang rewrite of the orchestration layer while agents are actively running on it is unacceptable risk. Five phases, each independently shippable and independently revertible:

**P0 — Instrument (no behaviour change).**
Add the transition-audit table. Route every existing `updateTask({status})` through a thin `recordTransition()` shim that writes audit and delegates. Ship. Observe 48h.
*Deliverable:* the real transition graph, measured — including whoever is producing `archived_by=null`.
*Why first:* D2's offender is currently unnameable. Rewriting blind risks preserving the bug.

**P1 — Close D1 + D3 (highest user value, smallest diff).**
Add supervisor dispatch for `todo → doing` with the concurrency cap. Make `last_error` non-optional on `→failed|blocked`. Add the terminal-only assert on archive.
*Deliverable:* crons actually run. Silent failures stop. **The Yoimiya job works.**

**P2 — Extract detectors.**
Convert sentinel/watchdog/health/sweeper to pure detectors returning findings. Supervisor applies them. Loops stop writing.
*Deliverable:* 9 loops → 1 loop + N pure functions; races structurally impossible.

**P3 — Formalise the table.**
Replace scattered `updateTask({status})` with `supervisor.transition()`. Delete D4's dead branch.
*Deliverable:* state machine is data + tested.

**P4 — Delete.**
Remove superseded code. Target ≈4,786 → ≈2,000 LOC.

**Rollback:** P0/P1 are additive and env-gated (`MC_SUPERVISOR_ENABLED`). P2+ are behaviour-preserving refactors verified by the P0 audit trail (transition graph before == after, minus the fixed defects).

---

## 6. Verification

- **Transition-table unit tests** — every legal edge, every illegal edge rejected.
- **Invariant tests:** archive non-terminal → throws; `→failed` without `last_error` → throws.
- **D1 E2E:** create a `create_task` cron with a 1-minute schedule → assert the task reaches `doing` **without** autonomous mode running.
- **Concurrency test:** N ready tasks with cap=3 → exactly 3 dispatched.
- **P0 regression gate:** the observed transition graph after each phase must match the pre-rewrite baseline, minus intended fixes.
- **No behaviour claimed without a live run.** Same discipline as the nc-git guard work: assert on audit rows, never on exit codes alone.

---

## 7. Risks

| risk | mitigation |
|---|---|
| Enabling auto-dispatch stampedes the board | Concurrency cap in the same commit; conservative default; the 28 archived-todo backlog stays archived (not resurrected) |
| Rewrite regresses recovery of genuinely stuck agents | P0 audit gives a before/after transition graph; detectors preserve existing predicates verbatim in P2 |
| Live agents mid-flight during migration | Phases are additive + env-gated; no phase requires draining the board |
| Shared-tree churn destroying WIP | Commit per phase as soon as it compiles (session precedent: uncommitted work has been lost to another agent's merge) |

---

## 8. Open questions for review

1. **P1 scope** — is closing D1+D3 first correct, or should P0 instrumentation run longer to catch the `archived_by=null` writer before any behaviour change?
2. **The 28 archived todos** — resurrect, or leave archived? (Recommendation: leave. They are 51+ days stale; resurrecting them into a newly-working dispatcher is exactly the stampede risk.)
3. **Concurrency default** — is 3 right, or should it derive from active-agent count / provider health?
4. **Sentinel's LLM check-in** (`sentinelLlm`, level-0 nudge) — prior analysis found it sends to an ephemeral session the agent never sees, with escalation decided by liveness regardless of reply. Keep as a detector signal, or delete as theatre?
5. **`autonomous-loop` after P1** — once the supervisor dispatches continuously, does autonomous mode retain a distinct purpose (aggressive drain w/ budget) or is it superseded?

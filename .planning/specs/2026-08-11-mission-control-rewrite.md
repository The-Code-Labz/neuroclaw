# Mission Control — Deconstruction & Rewrite

**Author:** Oracle · **Date:** 2026-08-11 · **Status:** v4 — **P1 + P2 + P3 SHIPPED** (P4 open)

> **P3 implementation record — 2026-08-13 · commit `dfb49cd0`**
>
> **The duplicate, measured verbatim.** `task-watchdog.recoverOrphanedTasks()`
> (600s) and `sentinel.processStaleTask()` @ L758 (60s) shared a predicate
> (`doing` + agent inactive/deleted), a write (`status='todo', agent_id=null,
> assignee='User'`) **and the same hive action** `orphaned_doing_task_requeued`.
> Separately, a dead `doing` task past 2h matched BOTH sentinel's stale (>15m)
> and watchdog's stuck (>2h) predicates — one loop escalating it up the ladder
> while the other reset it and charged a retry.
>
> **Why it never burned us — and why that expires.** The P1 audit trail is
> empty because nothing auto-dispatched before P2, so the board sat idle and the
> loops had nothing to race over. P2 turned dispatch on. Rising throughput is
> exactly what activates a dormant race, so arbitration had to land now.
>
> | | before P3 | after |
> |---|---|---|
> | boot-wired loops touching tasks | 7 | **6** |
> | loops WRITING task status | 4 | **3 — all via `transition()`** |
> | `updateTask` calls in sentinel / handoff | 6 / 2 | **0 / 0** |
> | arbitration between detectors | none | **≤1 finding per task per tick** |
>
> `task-detectors.ts` is pure and read-only; `supervisor.recoveryTick()` applies.
> Two loops can no longer act on one task because **acting is not something a
> detector can do**. Predicates lifted verbatim per §7.
>
> **Verified:** 15/15 new + 12/12 P2 (no regression), tsc 0 errors, throwaway DB.
> Load-bearing case is `arbitration`. Also locked in: an orphan returns to the
> board **UNASSIGNED and is deliberately NOT auto-dispatched** (`resolveAgent`
> skips assignee `User`) — easy to mistake for a bug and "fix" into dispatching
> orphans to an arbitrary agent.
>
> **Cadence gotcha (would have been a live regression).**
> `recoverStuckReviewTasks` re-fires the holdout verdict via `setImmediate` and
> records **no in-progress marker**, so every call on a task still in `review`
> fires another verdict. task-watchdog masked that at 10-minute intervals;
> inheriting the supervisor's 30s tick would have been a **~20x amplification**
> of holdout runs on one stranded task. Cadence is now preserved *explicitly*
> rather than by accident.
>
> **Two writer classes §1.1 did not count** (it scoped to raw SQL; these use the
> `updateTask` gatekeeper, so they are not invariant-breakers — but they are
> **unattributed**, i.e. absent from the transition trail):
> - `job-worker.ts` ×5 — the legitimate execution-path initiator (§4.1).
> - `tools/registry.ts` ×4 — **agent tools** (`manage_task`,
>   `assign_task_to_agent(execute_now)`) writing task status directly.
>
>   → **P4.** Routing these completes the trail; neither can break I1/I2.
>
> **Deferred to P4 as promised (P3 stays behaviour-preserving, §5).** Sentinel's
> two orphan/agentless branches are now provably redundant *subsets* of
> `detector:orphaned` (broader — no stale/`task_source` pre-filter — and 2x
> faster). Routed for attribution and marked in-place; P4 deletes them.

> **Implementation record — 2026-08-11**
>
> | phase | commit | what |
> |---|---|---|
> | P1 | `f276b9b9` | `task-supervisor.ts` — single write path, I1/I2/I3 |
> | P1 | `6b70d207` | routed all 4 raw-SQL bypass sites; §6 grep check clean |
> | P2 | `98da917c` | `startTaskSupervisor()` at boot + 12 state-machine tests |
>
> **Verified:** 12/12 (`npx tsx --test src/system/task-supervisor.test.ts`), tsc 0 errors,
> production DB untouched (tests run against a throwaway DB — the live job worker
> polls every 200 ms and would otherwise claim dispatched jobs mid-test).
>
> **Safe activation:** the board holds 0 ready `todo`, so the first dispatch tick
> after restart is a no-op. Nothing to stampede.
>
> **Open questions resolved:**
> - **Q3 (28 archived todos)** — LEAVE ARCHIVED. 51+ days stale; resurrecting them
>   into a newly-working dispatcher is precisely the stampede vector.
> - **Q4 (concurrency default)** — static `3` via `MC_MAX_CONCURRENT_TASKS`.
>   Deriving it from agent count/provider health is a tuning problem, and guessing
>   at it before there is any dispatch telemetry would be premature.
> - **Q5 (sentinel LLM check-in)** — UNCHANGED, deferred to P3. It is a detector
>   concern; deleting it inside a plumbing change would conflate two decisions.
>
> **New finding (deliberately NOT fixed here).** `detached-task-runtime` wrote
> `status='done'` via raw SQL, which **bypasses `updateTask`'s false-`done`
> chokepoint** — the guard that exists because 146 `done` rows carry a NULL
> output. That path is still live (23 in Jul, 1 in Aug). P1 preserves the
> behaviour via `verifiedBy` and makes it **visible in the audit trail** instead.
> Routing sub-agent completion to `review` is a real semantic change to how every
> detached task closes; the trail is now the data needed to decide it. → P3.
>
> **Correction to §1.1.** `db.ts` and `handoff-recovery.ts` were listed as
> status-writing bypasses; on inspection both write `last_heartbeat_at` only. The
> real status/archive bypass set was **4 files** (sub-agent-runner,
> detached-task-runtime, routes.ts, sentinel), all now routed.

---

## 1. Problem

Mission Control is semi-functional. The user's framing — *"an amalgamation/abomination … too many bugs we can never fix"* — is architecturally accurate, and incremental fixes keep failing for a structural reason:

**A partial gatekeeper exists and is routinely bypassed.** `task-manager.updateTask()` is the intended chokepoint (it logs to Hive Mind, stamps `updated_at`). But **9 files write `tasks` with raw SQL**, and **4 of them write `status` directly** — routing around the gatekeeper, its logging, and any guard added to it.

So there is no single owner of task lifecycle. Nine background loops and a raw-SQL bypass class mutate the same table on their own schedules, each with its own definition of "stale", "orphan", and "dead".

### 1.1 Measured surface (live, 2026-08-11)

| Metric | Value |
|---|---|
| Modules in the task subsystem | 19 files, **4,786 LOC** |
| Background loops touching tasks | **9** |
| Modules writing via `updateTask()` helper | **7** |
| Files writing `tasks` via **raw SQL** | **9** |
| Raw-SQL writers that set **`status`/`archived`** | **4** ← the invariant breakers |
| Modules independently `enqueueJob('agent_task')` | **5** |
| `sentinel.ts` alone | **981 LOC**, ≥7 responsibilities |

**The 9 loops:** `sentinel`, `task-watchdog`, `task-archivist`, `task-health`, `handoff-recovery`, `handoff-archivist`, `stale-run-sweeper`, `self-heal/heal-loop`, `autonomous-loop`.

**The raw-SQL status/archive bypass class** (⚠️ *added in v2 — A.S.A.G.I finding, Oracle-verified*):

| file | raw writes | writes status/archived? |
|---|---|---|
| `src/db.ts` | 10 UPDATE + 2 INSERT | **yes** — 2 raw `SET status =` (rest are one-time migrations) |
| `src/system/sub-agent-runner.ts` | 4 UPDATE | **yes** — 3 raw `SET status=` |
| `src/system/detached-task-runtime.ts` | 3 UPDATE | **yes** — 3 raw `SET status=` |
| `src/dashboard/routes.ts` | 1 UPDATE + 1 DELETE | **yes** — raw `SET archived = 1` (bulk endpoint) |
| `src/system/sentinel.ts` | 2 UPDATE | — |
| `src/system/handoff-recovery.ts` | 1 UPDATE | — |
| `src/system/session-cleanup.ts` | 1 UPDATE | no (`session_id` only) |
| `src/tools/registry.ts` | 1 DELETE | — |
| `src/system/task-manager.ts` | 2 UPDATE + 1 INSERT | (the gatekeeper itself) |

---

## 2. Evidence — one live defect, three proofs-of-mechanism

**v2 correction (Oracle, self-caught):** v1 presented D2 and D3 as live fires. They are not — both are **legacy data**. I verified age distribution before proposing guards, and every *current* code path that fails a task does record `last_error`. Building a guard for an already-fixed bug would have been wasted work. They remain in the spec as **evidence of what this architecture does when the board is busy**, which is the load-bearing argument for why D1 cannot be fixed in isolation.

### D1 — The auto-fire link does not exist (P0, LIVE, blocks a scheduled job)

The user's model — *trigger → task in Mission Control → auto-fires the agent* — is correct as intent, **absent as implementation**.

- `cron-scheduler.ts:_runCreateTask` creates the task (`task_source:'dashboard'`) and returns. **It does not dispatch.**
- The only component that claims `todo` off the board is `autonomous-loop`.
- `startAutonomousLoop` is **not wired into `server.ts` boot** — zero hits alongside the other 20 `start*()` calls.
- Live: `GET /api/autonomous/status` → `{"running": false}`.

**Consequence:** cron `7613d990` (Weekly gacha banner refresh → Yoimiya, `0 9 * * 0`) fires Sunday, creates a task, and that task sits in `todo` indefinitely. The cron reports success. Nothing runs.

**Not Yoimiya-specific: every `create_task` cron is a silent no-op today.**

### D2 — Live tasks were silently archived (P1, legacy + one live path)

`task-archivist` correctly restricts to `TERMINAL_STATUSES`. Yet **14 non-terminal tasks are archived**:

| status | archived_by | n | newest |
|---|---|---|---|
| todo | **null** | 13 | 2026-05-06 |
| todo | `autonomous-cleanup` | 9 | 2026-06-18 |
| todo | `dashboard` | 6 | 2026-06-20 |
| blocked | `dashboard` | 3 | **2026-07-18** |
| doing | `autonomous-cleanup` | 1 | 2026-06-18 |
| review | **null** | 1 | 2026-05-03 |

An archived `todo` is unclaimable — every claim path filters `archived = 0`. These were accepted, acknowledged, and silently discarded.

**The live path is `routes.ts:3929`** — a bulk-archive endpoint issuing raw `UPDATE tasks SET archived = 1` with **no terminal-status guard**, bypassing `task-manager` entirely. Human-triggered, so lower severity — but it is the one mechanism still capable of producing this state today.

`archived_by = null` on 14 rows means those writes were **unattributed** — the offender is unnameable from data alone.

### D3 — 45% of historical failures record no reason (P2, legacy)

```
failed total: 117   |   last_error NULL/empty: 53 (45%)   |   ALL >30 days old
```

Newest silent failure: **2026-07-10**. I audited every current `status:'failed'|'blocked'` write site — **all record `last_error`**. The remaining greps were a different table (`updateIngestJob`) and JSON responses, not task writes.

So D3 is a **historical** artifact of the same ownership problem, already fixed by attrition. Retained as evidence; **no guard needed for a live bug** — but the invariant is cheap and prevents recurrence.

### D4 — Dead code inside the state machine (P2, LIVE)

`sentinel.ts:497` documents its own dead branch: `MAX_ESCALATIONS` is unreachable because `markBlocked` deletes the state row before the check at line 699 fires. A previously-shipped fix routed *around* it rather than through it. The escalation ladder is not the ladder it appears to be.

### 2.1 The synthesis — why D1 cannot be fixed alone

Board activity by month:

| month | tasks touched | failed |
|---|---|---|
| 2026-05 | 582 | 52 |
| 2026-06 | 211 | 27 |
| 2026-07 | 467 | 38 |
| **2026-08** | **22** | **0** |

D2 and D3 cluster precisely in the busy months. The board is quiet now **because nothing auto-dispatches** — D1 is the reason.

> **D1 is currently suppressing D2 and D3.** Fixing D1 without fixing ownership re-activates exactly the conditions that produced 28 stranded tasks and 53 unexplained failures — at higher throughput, because dispatch would finally be continuous.

That is the argument for a rewrite rather than a patch, and it is why the user's instinct is right.

---

## 3. Root cause

> **`tasks` is a shared mutable global with a partial gatekeeper that 4 files bypass with raw SQL, 9 loops mutating on independent schedules, 5 independent dispatchers, and no owner.**

Every defect is a variant:
- **D1** — nobody owns "ready → dispatched", so the edge does not exist.
- **D2** — multiple owners of "archive", one bypassing the gatekeeper with no status guard.
- **D3** — multiple owners of "fail", so the one that forgot `last_error` went uncaught for months.
- **D4** — escalation state split across modules, so a guard became unreachable.

**The bypass class is why gatekeeper-level fixes don't hold.** A guard added to `updateTask()` is invisible to the 4 files writing raw SQL.

---

## 4. Design — Supervisor + Detectors

### 4.1 The invariant (v2 — corrected)

v1 claimed *"exactly one component may transition status."* **That is not achievable and was wrong.** `job-worker` legitimately writes `doing`/`review`/`failed`/`todo` — it is the only component that *knows* a run's outcome. Making a supervisor poll for that would be racy and laggy.

**Corrected invariant — one owner per edge, one path for all:**

> **1. Every status/archive write goes through `TaskSupervisor.transition()` — no raw SQL, no direct `updateTask({status})`.**
> **2. Each transition edge has exactly one legitimate initiator.**

`job-worker` is not a competitor — it is the **execution arm**, and it *initiates* execution-outcome edges *through* the supervisor so guards and audit still apply. The 9 loops become **detectors**: pure functions returning findings, never writing.

```
detectors (pure, read-only)          supervisor (sole write path)
─────────────────────────────        ─────────────────────────────
stale · runaway · orphan   ─┐        ┌────────────────────────┐
dependency · health         ├─find─▶ │ TaskSupervisor         │─▶ tasks  (single path)
                            │        │  transition(from,to,   │─▶ jobs   (single dispatch)
job-worker (exec outcomes) ─┘        │    actor, reason)      │─▶ audit  (mandatory)
                                     └────────────────────────┘
```

### 4.2 Transition table (explicit, exhaustive, testable)

Today the state machine is *implied* by scattered writes. It becomes data:

| from | to | initiator | guard |
|---|---|---|---|
| `todo` | `doing` | **supervisor** (new edge — closes D1) | agent active, deps met, not archived, under concurrency cap |
| `doing` | `review` | job-worker | evidence present |
| `doing` | `todo` | job-worker / orphan-detector | failure_count < max |
| `doing` | `failed` | job-worker | **`last_error` required** |
| `review` | `done` | holdout | verdict recorded |
| `review` | `todo` | holdout | retries remain |
| `review` | `failed` | holdout | retries exhausted; **`last_error` required** |
| any | `blocked` | supervisor (systemic signature) | **`last_error` required** |
| any | `cancelled` | human | — |
| **terminal only** | archived | archivist / dashboard bulk | **status ∈ terminal (hard assert)** |

Two guards, enforced in one place, making the historical defects **unrepresentable**:
- **`archived = 1` requires terminal status** → D2 impossible (incl. the live `routes.ts` bulk path once routed).
- **`→ failed|blocked` requires non-empty `last_error`** → D3 impossible.

### 4.3 The missing edge (closes D1)

The supervisor owns `todo → doing` — the edge nobody owns today. Each tick it selects dispatchable tasks and enqueues `agent_task`, subject to a **global concurrency cap**.

This makes cron→task→auto-fire work **by construction**, independent of autonomous mode. Autonomous mode reverts to what it should be: an optional *aggressive drain* with a budget, not the only path to execution.

**The cap is mandatory, not optional.** Today's accidental safety property is that nothing auto-dispatches (see §2.1). Removing it without a cap converts a stalled board into a stampede. Default conservative (`MC_MAX_CONCURRENT_TASKS=3`), env-tunable, enforced in the same commit.

### 4.4 Keep / merge / delete

**KEEP (essential, works):** the 7-status vocabulary · `job-worker` + `agent_task` durable execution · `holdout-reviewer` · `failure-classifier`, `completion-evidence`, `task-classification` (pure, no lifecycle writes) · `cron-scheduler` (correct; `create_task` is the right primitive).

**MERGE — 9 loops → 1 supervisor + N pure detectors:**

| current | becomes | why |
|---|---|---|
| `sentinel` (981) | stale/runaway/budget **detectors** + supervisor transitions | 7 responsibilities in one module |
| `task-watchdog` (170) | orphan **detector** | overlaps sentinel stale-detection |
| `task-health` (103) | health **detector** | already read-only |
| `stale-run-sweeper` | run-liveness **detector** | overlaps watchdog |
| `handoff-recovery` (380) | handoff **detector** | writes tasks today |
| `task-archivist` (74) | supervisor archive step | needs terminal-only assert |
| `autonomous-loop` (379) | thin driver over supervisor | stops being the only dispatch path |

**DELETE:** `MAX_ESCALATIONS` dead branch (D4) · duplicate stale-detection across sentinel/watchdog/stale-run-sweeper · the 4 redundant `enqueueJob('agent_task')` sites · **the raw-SQL status/archive bypass class**.

**ADD:** `TaskSupervisor` (single write path, explicit transitions) · mandatory transition audit `(task, from, to, actor, reason)` — kills the `archived_by=null` class · concurrency cap · transition-table unit tests (the state machine has **no direct coverage** today).

---

## 5. Migration — strangler, not big-bang

A big-bang rewrite while agents run on it is unacceptable risk. Each phase is independently shippable and revertible.

**v2 change (A.S.A.G.I):** v1's P0 was a 48h audit-only observation phase to identify D2's unattributed writer. **Dropped.** A.S.A.G.I demonstrated the offenders are findable by static read — and I verified that (§1.1 table). Worse, v1's P0 would have instrumented `updateTask()` only, **missing all 4 raw-SQL writers** — producing an incomplete graph and false confidence. Closing the bypass class is promoted from P3 cleanup to **P1**, because it is the prerequisite for enforcing anything.

**P1 — Close the bypass class (foundation).**
Route all 4 raw-SQL status/archive writers through a single `transition()` API. Add the transition-audit table. No behaviour change beyond attribution.
*Deliverable:* every status write is attributable and interceptable. **Nothing downstream is enforceable until this lands.**

**P2 — Close D1 + install guards (highest user value).**
Supervisor dispatch for `todo → doing` with concurrency cap. Terminal-only assert on archive; `last_error` required on `→failed|blocked`.
*Deliverable:* **crons actually run — the Yoimiya job works** — and the D2/D3 mechanisms are unrepresentable *before* throughput rises (the §2.1 ordering constraint).

**P3 — Extract detectors.** Sentinel/watchdog/health/sweeper/handoff → pure detectors returning findings; supervisor applies. Loops stop writing.
*Deliverable:* 9 loops → 1 loop + N pure functions; races structurally impossible.

**P4 — Formalise + delete.** Replace remaining scattered writes with `transition()`; delete D4's dead branch and superseded code. Target ≈4,786 → ≈2,000 LOC.

**Ordering constraint (from §2.1):** P2's guards must land **with or before** auto-dispatch, never after. Turning on dispatch first re-opens D2/D3 at higher throughput.

**Rollback:** P1/P2 additive and env-gated (`MC_SUPERVISOR_ENABLED`). P3+ are behaviour-preserving refactors verified against the P1 audit trail.

---

## 6. Verification

- **Transition-table unit tests** — every legal edge; every illegal edge rejected.
- **Invariant tests:** archive non-terminal → throws; `→failed` without `last_error` → throws.
- **Bypass regression test:** grep-based assertion that no file outside `task-supervisor.ts` writes raw `UPDATE tasks SET status`/`archived` — this defect class must not silently return.
- **D1 E2E:** a `create_task` cron on a 1-minute schedule reaches `doing` **without** autonomous mode running.
- **Concurrency test:** N ready tasks, cap=3 → exactly 3 dispatched.
- **No behaviour claimed without a live run.** Assert on audit rows, never exit codes alone (session precedent: nc-git guard work).

---

## 7. Risks

| risk | mitigation |
|---|---|
| Auto-dispatch stampedes the board | Concurrency cap in the same commit as dispatch; conservative default; guards land first (§5 ordering) |
| The 28 archived todos flood a newly-working dispatcher | Leave archived — 51+ days stale, resurrecting them is the stampede vector |
| Rewrite regresses recovery of genuinely stuck agents | P1 audit gives before/after transition graphs; P3 preserves detector predicates verbatim |
| Live agents mid-flight during migration | Phases additive + env-gated; no phase requires draining the board |
| Shared-tree churn destroying WIP | Commit per phase as soon as it compiles (session precedent: uncommitted work lost to another agent's merge) |

---

## 8. Open questions

1. ~~P0 audit-first or behaviour-first?~~ **RESOLVED (A.S.A.G.I):** offenders are statically findable; audit-only P0 would have missed the raw-SQL class. Bypass-closure promoted to P1.
2. ~~Is the single-writer invariant achievable given `job-worker`?~~ **RESOLVED (Oracle self-check):** no — corrected to *one path, one initiator per edge* (§4.1).
3. **The 28 archived todos** — resurrect or leave? *Recommendation: leave archived.*
4. **Concurrency default** — static 3, or derived from active-agent count / provider health?
5. **Sentinel's LLM check-in** (`sentinelLlm` level-0 nudge) — prior analysis found it messages an ephemeral session the agent never sees, with escalation decided by liveness regardless of reply. Keep as detector signal, or delete as theatre?
6. **`autonomous-loop` after P2** — once dispatch is continuous, does it retain a distinct purpose (aggressive drain w/ budget) or is it superseded?

---

## 9. Review record

- **A.S.A.G.I** (2026-08-11): D1 and D4 confirmed verbatim against source. Two blocking corrections — (a) v1's audit-only P0 would have missed the raw-SQL bypass class; closing that class is the real P1; (b) the bypass class is broader than v1's "7 writers" figure. Both folded in.
- **Oracle self-correction** (2026-08-11): D2/D3 are legacy data, not live fires — verified by age distribution and by auditing every current write site. v1 over-claimed. Reframed as proof-of-mechanism, which strengthens §2.1 (D1 currently suppresses D2/D3).

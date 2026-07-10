# Spec: Board Integrity — Kill the Immortal-Live Bug + Task↔Run Linkage

**Date:** 2026-07-09
**Author:** Oracle
**Reviewer gate:** A.S.A.G.I (required, APPROVE before build)
**Builder:** Jarvis (after gate clears)
**Status:** APPROVED-WITH-CHANGES (A.S.A.G.I, 2026-07-09) — cleared for build

---

## 0. REVIEW OUTCOME — A.S.A.G.I gate (BINDING build mandate)

**Verdict: APPROVE-WITH-CHANGES.** Core diagnosis (immortal-live, L2 agent-scoped) confirmed.
The 6 changes below are the build contract — Jarvis MUST honor each; they SHRINK the build:

1. **Mission Control / autonomous path may need ZERO schema change.** `_runAgentTask`
   already spins up a **dedicated per-task session** → task-scoped correlation exists for
   free there. Match on that existing session linkage for that class of task instead of
   adding `runs.task_id` for it. `runs.task_id` becomes **optional-if-needed**, not a
   required migration — add it only for paths that lack per-task session correlation.
2. **`execute_now` path is structurally uncorrelated and OUT OF SCOPE.** It never writes
   its work-session back to `task.session_id`, so it cannot be liveness-correlated here.
   **Cede it explicitly to the durable-handoff spec (`a3d5f39f`).** Do not half-cover it.
3. **§6 `runs`-collision coordination is MOOT — delete the concern.** The handoff spec
   chooses between `job_queue` and a NEW table; it **never touches `runs`.** No shared
   migration needed. Drop §6's collision framing.
4. **The one-time `doing` zombie sweep (§4.3) is likely REDUNDANT for `c2835712`.** Once
   L2 is task-scoped, the existing **10-min watchdog cycle** recovers it on its own. Do
   not write new sweep code for the `doing` zombie — fix L2 and let existing machinery run.
   Keep only a snapshot-logged verification that it clears.
5. **The 2-month `review` zombie (`2cdb6878`) is an undeployed-fix / legacy-cruft case,
   not a design gap.** `recoverStuckReviewTasks` already exists. Treat as "let the existing
   sweeper clear it on restart / one-off cancel with reason" — not new code.
6. **Focus the entire build on the real bug: L2 scoping.** Task-scope L2 (primary =
   per-task session correlation where it exists; fallback = narrowed session_id+agent
   match). That is the surgical fix; everything else is verification, not new subsystems.

**Net:** build is smaller/safer than draft. Required deliverable = task-scoped `isTaskLive`
L2; `runs.task_id` only where per-task session correlation is absent; no new sweep
subsystem; zombies clear via existing watchdog once L2 is correct.

---

## 1. Problem statement

The task board creates rows correctly (every hand-off tool except `message_agent`
writes a board task), but a class of `doing` rows becomes **immortal** — they can
never be recovered by the watchdog and sit stuck for weeks.

**Confirmed live evidence:**
- `c2835712` — a Jarvis unit-test task, stuck in `doing` since **June 18** (3 weeks).
- `2cdb6878` — "Demo", stuck in `review` since **May 3** (2 months, legacy pre-sweeper).

### Root cause (code-located)

`isTaskLive()` — `src/.../task-liveness.ts:44-53`, signal **L2** — asks:

> "Does the *assigned agent* have ANY fresh run heartbeat?"

It does **not** ask "is there a fresh run for **this task**?" — and it structurally
**cannot**, because the `runs` table (`db.ts:145`) has **no `task_id` column**. A run
records only `initiating_agent_id` and `session_id`; there is no link back to a task.

**Consequence chain:**
1. A `doing` task strands (sub-agent process dies mid-run / restart / crash — no
   completion callback fires).
2. `task-watchdog.ts:80` would normally recover a stuck `doing` after 2h — **but it
   explicitly skips any task `isTaskLive()` reports as live.**
3. Because L2 is **agent-scoped**, a perpetually-busy agent (Jarvis, Alfred) reports
   "live" continuously → every one of *its* stranded `doing` rows is immortalized.

This is deterministic, not a fluke. It has been flagged "immortal-live (MED/OPEN)" in
memory for weeks; this spec pins it to exact lines and fixes it.

### Secondary problem (visibility)

`message_agent` writes to `agent_messages` only — **no board row**. Direct
agent-to-agent traffic is invisible to the board, so the board under-represents real
activity. This is out of scope for the fix but noted so we don't confuse "quiet board"
with "idle system." **DO NOT** auto-create tasks from every message — that would flood
the board. Tracked as a separate future decision.

---

## 2. Goals

1. Stop busy agents from immortalizing dead `doing` rows.
2. Give the watchdog the ability to ask the **correct** question: is *this task* live?
3. Sweep the existing zombie rows once, safely.

## 3. Non-goals

- Do NOT make `message_agent` create board tasks (separate decision).
- Do NOT change the review/holdout pipeline (already works).
- Do NOT touch the `audio_cache` bloat (separate cleanup task).
- Do NOT alter the durable-handoff work already queued to Jarvis (`a3d5f39f`) — this
  is a sibling, keep them independently reviewable but coordinate the `runs` schema
  change so they don't collide (see §6).

---

## 4. Design

### 4.1 Add `task_id` linkage to `runs` (enabler)

- Add nullable column `task_id TEXT` to the `runs` table (`db.ts` schema + migration).
- Populate it at run-creation time wherever a run is spawned **in the context of a
  task** — i.e. the `agent_task` / `subtask` / `background` / autonomous execution
  paths that already know their `taskId`. Interactive/ad-hoc runs leave it NULL.
- Index `runs(task_id)` for the liveness lookup.
- **Migration must be additive and backfill-safe:** existing rows get NULL; no data
  rewrite. Fail-open on migration error (log, continue) — a missing column must never
  crash boot.

### 4.2 Task-scope `isTaskLive()` L2

Change L2 from agent-scoped to task-scoped:

- **Primary:** if `runs` has a row with `task_id = <thisTask>` and a heartbeat fresh
  within the liveness window → live.
- **Fallback (for rows created before the column existed, task_id NULL):** match on
  `runs.session_id = task.session_id` AND fresh heartbeat AND
  `initiating_agent_id = task.assignee`. Narrower than today's agent-only check, so it
  no longer immortalizes unrelated tasks, but still protects legacy in-flight rows.
- Keep the other liveness signals (L1 recent task heartbeat, L3 etc.) unchanged.

**Correctness bar:** a task is "live" iff there is evidence *that specific task* is
being worked — never merely because its assignee is busy on something else.

### 4.3 One-time zombie sweep

- A guarded migration/maintenance pass that finds `doing` rows older than a threshold
  (e.g. 48h) with **no** matching fresh run under the new task-scoped rule, and routes
  them through the existing watchdog recovery path (re-queue or fail, per current
  policy) rather than deleting them.
- The legacy `review` zombie (`2cdb6878`) → route through
  `recoverStuckReviewTasks`. If it predates required fields, mark it `cancelled` with a
  reason, don't force it to `done`.
- **All sweeps snapshot-first** (dump affected rows to a log/table) so the action is
  reversible.

---

## 5. Risks & mitigations

| Risk | Mitigation |
|---|---|
| New L2 marks a genuinely-live task as dead → watchdog kills active work | Conservative freshness window; keep the session_id fallback; dry-run the sweep and log what *would* be recovered before enabling enforcement |
| Migration crashes boot | Additive column, fail-open on error, NULL backfill |
| Schema change collides with durable-handoff work (`a3d5f39f`) | Coordinate: both touch `runs`. This spec OWNS the `task_id` column; the handoff work consumes it. Sequence or share the migration (see §6) |
| Sweep force-fails a task that was about to complete | 48h threshold + no-fresh-run guard makes this near-impossible; snapshot for reversal |

---

## 6. Coordination with durable-handoff (`a3d5f39f`)

Both changes touch `runs`. To avoid a migration collision:
- This spec introduces `runs.task_id`.
- The handoff spec's `handoff_recovery` table is independent.
- **Decision needed from reviewer:** land the `runs.task_id` migration as a shared
  prerequisite, or fold both into one migration file. Recommend: single migration file,
  this spec's change first, so the handoff work builds on top.

---

## 7. Acceptance criteria

1. `runs` has `task_id` (indexed); task-context runs populate it; ad-hoc runs NULL.
2. `isTaskLive()` L2 returns live **only** when evidence exists for *that task*.
3. A busy agent with a stranded `doing` row → that row is recovered by the watchdog
   within its normal window (verified by test: spawn a task, kill its run, keep the
   agent busy elsewhere, assert recovery).
4. The two known zombies (`c2835712`, `2cdb6878`) are cleared (recovered/cancelled),
   with a snapshot logged.
5. Migration is additive, fail-open, and does not crash boot on a fresh or existing DB.
6. No regression in the review/holdout pipeline.

---

## 8. Open questions for reviewer

1. Freshness window for task-scoped liveness — reuse the existing constant or tighten?
2. Single shared migration with the handoff work, or separate?
3. Sweep threshold — 48h reasonable, or align to the watchdog's existing 2h stuck-doing
   window?

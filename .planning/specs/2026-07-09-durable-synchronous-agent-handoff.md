# Spec: Durable Synchronous Agent Hand-off (restart-survivable message_agent / execute_now)

**Date:** 2026-07-09
**Author:** Oracle
**Reviewer gate:** A.S.A.G.I (APPROVE-WITH-CHANGES discipline) → then Jarvis builds
**Status:** DRAFT — pending gate review

---

## Problem

NeuroClaw has a genuine restart-recovery layer in `job-worker.ts`
(`recoverStaleClaims()` at boot + every 60s; wedged-job sweep; explicit
post-restart reconstruction of `agent_task` output from the work session).
That layer makes **queued** work restart-invisible.

But agent-to-agent hand-off has **two** dispatch paths, and only one is
persisted:

| Path | Persisted job row? | Survives restart? |
|---|---|---|
| `assign_task_to_agent` (no `execute_now`) → `enqueueJob('agent_task')` | ✅ | ✅ recovered |
| Board task set `todo` (Mission Control) | ✅ | ✅ recovered |
| `message_agent` (always synchronous) | ❌ | 🔴 evaporates |
| `assign_task_to_agent` **with `execute_now:true`** (in-process) | ❌ | 🔴 evaporates |
| `run_subtask` handle registry (`list_my_subtasks`) | ❌ in-memory | 🔴 handle lost |

The synchronous paths `await` the peer turn **inside the calling process's
memory** — no queue row, so `recoverStaleClaims` has nothing to find. On a
restart the work vanishes with no job, no resume, no trace. This is the exact
failure that repeatedly guillotined hand-offs in the Studio/Codex/publish-Action
thread.

## Goal

Make "a restart is invisible to in-flight agent work" true for **every**
hand-off path, not just the queued one — without changing the *synchronous
calling ergonomics* (caller still gets the reply inline when nothing crashes).

## Design — write-ahead recovery record

Before a synchronous hand-off begins awaiting the peer turn, write a
lightweight **recovery record** so the job-worker can resume it from SQLite the
same way it already resumes `agent_task`.

### Core mechanism
1. **On dispatch (before await):** `message_agent` / `execute_now` insert a row
   into the existing persistence (a `job_queue` row of a new/normal type, or a
   `handoff_recovery` table — reviewer picks) capturing:
   `{ id, caller_agent, target_agent, message/prompt, session_id,
   child_session_key, created_at, status='running', heartbeat_at }`.
2. **During await:** touch `heartbeat_at` on the existing 20s cadence (reuse the
   heartbeat we already added for the timeout fix).
3. **On normal completion:** mark the record `done`, store the peer output,
   return inline to the caller as today. **No behavioural change on the happy
   path.**
4. **On restart / crash:** `recoverStaleClaims` (or a sibling recovery pass)
   finds the `running` record with a stale heartbeat, and — mirroring the
   existing `agent_task` post-restart branch — reconstructs the peer's output
   from its work session (`recovered … output from session`) and completes the
   record. Result is delivered via the normal async/notify channel (agentBus →
   SSE / Discord), since the original synchronous caller is gone.

### Key constraints
- **Reuse, do not fork.** The `agent_task` recovery machinery already knows how
  to rebuild output-from-session. Extend it to cover the synchronous entrypoints
  rather than writing a parallel recovery path.
- **Idempotency.** Recovery must not double-run a peer turn that already
  completed. Gate on a persisted terminal state + the existing job-claim
  heartbeat (same pattern as `tts_deliveries` ledger).
- **Delivery fallback.** When the synchronous caller has evaporated, the
  recovered result routes to the caller's session channel (notify/agentBus), not
  a dead in-memory promise. Never silently drop it.
- **No new blocking.** Writing the record is a single cheap insert before the
  await; it must not add latency to the happy path beyond that.

## Out of scope
- Changing the timeout ceilings (already fixed at `.env`: total 30m / idle 20m).
- `run_subtask` handle durability — note as a follow-up; the same recovery-record
  idea applies but is a separate surface.

## Risks / open questions for the gate
1. **Duplicate execution on recovery** — biggest risk. Must prove the
   idempotency gate prevents re-running a peer turn whose output already landed.
2. **Record store choice** — reuse `job_queue` (a real `agent_task`/`handoff`
   job) vs. a dedicated `handoff_recovery` table. Reusing `job_queue` gets the
   recovery sweep for free but may muddy job semantics. Reviewer decides.
3. **Delivery channel when caller is gone** — confirm agentBus/SSE + Discord
   relay can deliver an orphaned-then-recovered result to the right session.
4. **`execute_now` semantics** — it currently returns inline; recovery makes it
   *eventually* deliver. Confirm callers tolerate the async-on-restart fallback.

## Acceptance
- Kill the backend mid `message_agent` hand-off; on reboot the peer turn's result
  is recovered and delivered to the caller's session — no lost work, no double-run.
- Happy-path `message_agent` / `execute_now` behave exactly as today (inline
  reply), verified by a no-restart smoke test.
- Idempotency test: force a recovery on an already-completed record → no second
  peer turn fires.

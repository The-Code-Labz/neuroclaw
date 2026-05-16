# Chat Cleanup Redesign + Memory Curator — Design

**Date:** 2026-05-15
**Status:** Approved design, pending implementation plan
**Author:** brainstorming session

## Problem

Chat sessions are piling up in the database and the cleanup agent is not removing
them. Investigation of the live DB (`neuroclaw.db`, 257 sessions / 2364 messages)
found the actual cause.

`session-cleanup.ts` **is** running on schedule (last run 33 min before
investigation; 548 lifetime `session_cleaned_up` audit rows). The defect is **how
it classifies sessions**: it pattern-matches the session `title`
(`Comms:%`, `Spawn:%`, `[sentinel]%`, ...) to pick an idle threshold.

Titles are **mutated after creation**, so the heuristic fails:

- The dashboard auto-renames chat sessions to LLM-generated summaries
  ("Casual Greeting Exchange", "Token Bloat Analysis and Solutions").
- Sub-agent task runs are created with `Task: <description>` titles.

Result: **154 of 257 sessions** match no known pattern and fall into the `other`
bucket (7-day idle threshold). Worse, once a session is in `other`, cleanup
cannot distinguish a renamed **dashboard chat** (must keep) from a `Task:`
**agent run** (bloat to remove). The classification is unrecoverable from the
title alone.

A second, related defect: the nightly memory consolidation (`dream-cycle.ts`,
referred to loosely as "the archivist") **truncates each session transcript at
64,000 chars** and only looks back 24h. Long sessions silently lose their tail,
and any session the consolidation misses is never revisited.

## Goals

1. Make session cleanup classify sessions by an **explicit, immutable source**,
   not by a mutable title.
2. Guarantee **memory extraction happens before any session is deleted** — no
   deletion can lose un-captured knowledge.
3. Delete only agent-machinery bloat; never auto-delete user-facing chats.
4. Add a nightly **memory backstop bot ("Curator")** that archives memories from
   the *entire* session history, with no length truncation, catching anything
   the during-chat pipeline or Dream Cycle missed.

## Non-goals

- Redesigning the Dream Cycle. It stays as-is for consolidation / promotion /
  pruning; the Curator runs before it and feeds it.
- Changing the during-chat memory pipeline (`memory-pipeline.ts`).
- New dashboard pages. Only status hooks for the existing background-agents page.
- Embedding / graph-extraction changes.

## Architecture overview

Three coordinated pieces plus one schema change:

```
                   ┌─────────────────────────────┐
  every createSession() ──stamps──▶ sessions.source (immutable)
                   └─────────────────────────────┘
                                 │
        ┌────────────────────────┼─────────────────────────┐
        ▼                        ▼                         ▼
  Curator (nightly)        session-cleanup (hourly)    Dream Cycle (nightly,
  archives ALL sessions    deletes bloat sources        unchanged)
  not yet archived         AFTER extracting memories
        │                        │
        └────────┬───────────────┘
                 ▼
   archiveSessionMemories(sessionId)  ← shared engine, src/memory/session-archiver.ts
```

## 1. Schema changes (`src/db.ts`)

Add to the `sessions` table via additive `runMigrations()` ALTERs (try/catch
guarded, per existing convention):

| Column | Type | Notes |
|---|---|---|
| `source` | `TEXT` | Immutable session origin, stamped at creation. |
| `archived_at` | `TEXT` | ISO timestamp of last full memory archive; `NULL` = never. |
| `archived_message_count` | `INTEGER DEFAULT 0` | `message_count` value at last archive — used to detect growth. |

### `source` taxonomy

| Value | Meaning | Cleanup class |
|---|---|---|
| `comms` | Agent-to-agent communication (`Comms:`) | **deletable** |
| `spawn` | Spawned temp sub-agent session | **deletable** |
| `step` | Multi-agent orchestration step | **deletable** |
| `sentinel` | Sentinel-triggered session | **deletable** |
| `cron` | Cron-scheduler-triggered session | **deletable** |
| `agent_task` | Sub-agent task-execution run (`Task:` titles) | **deletable** |
| `dashboard` | Dashboard chat | protected |
| `cli` | CLI chat session | protected |
| `terminal` | Terminal session | protected |
| `voice` | Voice / Gemini Live session | protected |
| `discord` | Discord session | protected |
| `room` | NeuroRoom session | protected |
| `unknown` | Unclassifiable (legacy / safety default) | protected |

`DELETABLE_SOURCES = {comms, spawn, step, sentinel, cron, agent_task}`.
Everything else — including `unknown` — is **never** auto-deleted.

### Backfill (one-time, in `runMigrations()`, idempotent)

After the `ADD COLUMN`, run `UPDATE sessions SET source = ... WHERE source IS NULL`
mapping existing rows by external_id then title:

- `external_id LIKE 'discord::%'` → `discord`
- `external_id = 'room::neuroroom'` → `room`
- `title LIKE 'Comms:%'` → `comms`
- `title = 'Dashboard Chat'` → `dashboard`
- `title LIKE 'Spawn:%'` → `spawn`
- `title LIKE 'Step %:%'` → `step`
- `title LIKE '[sentinel]%'` → `sentinel`
- `title LIKE 'cron-%'` → `cron`
- `title LIKE 'Voice%'` → `voice`
- `title = 'Terminal'` → `terminal`
- `title LIKE 'CLI Session%'` → `cli`
- `title LIKE 'Task:%'` → `agent_task`
- all remaining (the renamed descriptive-title chats) → `unknown`

`unknown` is protected, so legacy descriptive-title conversations are preserved.
New sessions are stamped correctly at creation, so bloat from this point forward
is always classified.

The backfill is a **one-time best-effort heuristic**, not correctness-critical:
it pattern-matches the same mutable titles, so any already-renamed chat falls to
`unknown` (protected) — the intended, safe outcome. Correctness comes from
creation-time stamping, never from the backfill.

### Stamping at creation

`createSession()` in `db.ts` — currently `(agentId, title?)` — gains a `source`
parameter. **15 call sites across 9 files** were confirmed; all must pass an
explicit `source`:

- `dashboard/terminal-ws.ts` → `terminal`
- `dashboard/routes.ts` (×3) → `dashboard` / `comms` (per route)
- `cli-code.ts`, `index.ts` → `cli`
- `agent/alfred.ts` (×2) → `step` (orchestration) / per caller
- `system/sentinel.ts` (×3) → `sentinel`
- `system/cron-scheduler.ts` → `cron`
- `system/job-worker.ts` → `agent_task`
- `tools/registry.ts` (×3) → `comms` / `spawn` (per tool)

The implementation plan maps each of the 15 sites to its exact `source`. Any
call site that genuinely cannot determine its origin passes `unknown` — the
safe, protected default. `createSession()` itself defaults `source` to
`unknown` when the argument is omitted, so an un-updated call site fails safe.

## 2. Cleanup bot redesign (`src/system/session-cleanup.ts`)

Replace title-pattern categorization with `source`-based selection.

### Candidate selection

`findStaleSessions()` selects only sessions where `source IN DELETABLE_SOURCES`.
Protected sources are never returned. Idle time is `now - updated_at` in **hours**.

### Per-session deletion rule

For each candidate (idle hours = `H`):

1. `H < 24` → **skip**.
2. Compute `ended` = no run with `status='running'`, no task with
   `status IN (todo,doing,review)`, and no `agent_messages` row with
   `status='pending'` for this session.
3. `24 <= H <= 54` and `ended` → eligible.
4. `24 <= H <= 54` and not `ended` → **skip** (still in flight).
5. `H > 54` → eligible **regardless of `ended`** (hard cap), *unless* a run is
   literally `status='running'` (never delete a session with an in-flight run —
   that is the one absolute block).

### Extract-then-delete

For each eligible session, in order:

1. Call `archiveSessionMemories(sessionId)` (shared engine, §4). It is a cheap
   no-op if the session is already archived and unchanged.
2. If archiving **succeeded** → delete the session via the **existing**
   `deleteSessionWithRelated()` (already defined in `session-cleanup.ts`,
   lines ~146–181: deletes `messages` / `comms_notes` / `agent_user_messages` /
   `approvals`; nullifies preserved FKs in `memory_index` / `memories` /
   `runs` / `tasks` / `hive_mind` / `agent_messages` / analytics; deletes the
   session row). This function is **reused unchanged** — only the *selection*
   logic above is rewritten.
3. If archiving **failed** and `H > 54` → delete anyway, emit a loud
   `logger.warn` and a `cleanup_force_deleted_unarchived` hive event.
4. If archiving **failed** and `H <= 54` → skip; retry next hourly pass.

### Cost guard

Cleanup runs hourly and may now trigger LLM extraction. Two guards:

- `archiveSessionMemories()` is a no-op when `archived_at` is set and
  `archived_message_count >= message_count` — in steady state the Curator has
  already archived everything, so cleanup just deletes.
- `CLEANUP_MAX_EXTRACT_PER_RUN` (default 25) caps fresh extractions per cleanup
  pass; sessions beyond the cap wait for the Curator or the next pass.

`maxDeletePerRun` (100) safety limit and dry-run mode are retained.

### What this fixes

The 154 `unknown`/`agent_task` backlog: `agent_task` sessions become deletable
(extracted, then removed at 24h+ended / 54h cap); the renamed descriptive-title
chats become `unknown` and are preserved. No bloat source can ever again hide
behind a mutated title.

## 3. Curator — nightly memory backstop (`src/system/curator.ts`)

A new background bot whose sole job is **completeness**: ensure every session's
memories are archived, regardless of session type or transcript length.

### Behavior

- Scheduled nightly at `CURATOR_RUN_TIME` (default `02:00`) — **before** the
  Dream Cycle (`03:00`) so freshly extracted memories feed consolidation.
- `runMemorySweep()` selects sessions where
  `archived_at IS NULL OR message_count > archived_message_count`
  (never archived, or grown since last archive) — **incremental backstop**.
- Covers **all** session types, Discord and dashboard included. The Curator
  **only archives; it never deletes.**
- For each session, calls `archiveSessionMemories()` with a concurrency limit
  (`CURATOR_CONCURRENCY`, default 3), and processes at most
  `CURATOR_MAX_SESSIONS_PER_RUN` sessions per sweep (default 100). Overflow is
  carried to the next night by the incremental selection above, so the first
  sweep against a large backlog cannot stampede the LLM.
- Emits hive events `memory_sweep_started` / `memory_sweep_completed` (counts:
  sessions processed, memories extracted, failures).
- Registered as a background agent following the existing Herald / Task
  Archivist pattern, so it appears on the dashboard background-agents page.
- Gated by `CURATOR_ENABLED` (default `true`). `startCuratorScheduler()` is
  registered at dashboard startup alongside the other schedulers.
- Exposes `getCuratorStatus()` (enabled, last run, sessions pending, lifetime
  counts) for the dashboard, mirroring `getSessionCleanupStatus()`.

## 4. Shared archiver (`src/memory/session-archiver.ts`)

One reusable engine used by both the Curator and cleanup.

### `archiveSessionMemories(sessionId, opts?) → { ok, skipped, extracted, chunks }`

1. Load the session. If `archived_at` is set and
   `archived_message_count >= message_count` and not `opts.force` →
   return `{ skipped: true }`.
2. Acquire a per-session in-memory lock — a `Map<sessionId, Promise>` in the
   archiver module — preventing the Curator and cleanup (same Node process) from
   double-extracting one session concurrently. The lock is process-local: a
   restart mid-archive simply leaves `archived_at` unstamped, so the session is
   re-archived on the next sweep (no corruption, no partial-state recovery).
3. Build the full transcript from the `messages` table (role, content,
   created_at) ordered by `created_at`. This is uniform across **all** session
   types — verified that comms-session content lives entirely in `messages`
   (96/96 rows); `agent_messages.session_id` is populated for only ~1/32 comms
   sessions and is **not** used as a transcript source.
4. **Chunk** the transcript into `CURATOR_CHUNK_CHARS` (default 40000) windows
   with `CURATOR_CHUNK_OVERLAP` (default 2000) overlap. **No truncation** — this
   is the explicit fix for the Dream Cycle's 64k cutoff.
5. Run the existing memory extractor (`memory-extractor.ts → extract()`) on each
   chunk; collect candidate memories.
6. Dedup (reuse `memory-pipeline.ts` Jaccard-within-7-days logic) and index via
   `memory-service.ts → indexMemory()`. For NeuroVault mirroring, the vault-write
   currently sits behind the private `vaultMirrorAllowed()` cap check inside
   `memory-pipeline.ts`. **Refactor:** extract the vault-mirror write into a
   shared exported helper — `mirrorMemoryToVault(memory, { bypassCaps })`.
   `ingestExchange()` calls it with caps enforced (unchanged behaviour); the
   archiver calls it with `bypassCaps: true`, satisfying the "regardless of
   length" requirement without duplicating mirror logic.
7. Stamp `archived_at = now`, `archived_message_count = message_count` **only if
   every chunk processed without throwing**. A partial failure leaves
   `archived_at` unchanged so the session is retried next run.
8. Release the lock; return the result.

Empty sessions (0 messages) stamp `archived_at` and return `{ ok: true,
extracted: 0 }` so they can be cleaned up cleanly.

## 5. Config (`src/config.ts`, getter-based)

New environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `CURATOR_ENABLED` | `true` | Enable the nightly Curator sweep. |
| `CURATOR_RUN_TIME` | `02:00` | Nightly run time (24h, before Dream Cycle). |
| `CURATOR_CHUNK_CHARS` | `40000` | Transcript chunk size. |
| `CURATOR_CHUNK_OVERLAP` | `2000` | Overlap between chunks. |
| `CURATOR_CONCURRENCY` | `3` | Parallel session archives per sweep. |
| `CURATOR_MAX_SESSIONS_PER_RUN` | `100` | Hard cap on sessions archived per nightly sweep; the remainder are carried to the next night (incremental). Prevents a pathological first run against the whole history. |
| `CLEANUP_COMMS_MIN_HOURS` | `24` | Minimum idle hours before a bloat session is deletable. |
| `CLEANUP_HARD_CAP_HOURS` | `54` | Force-delete age, even if not ended / not archived. |
| `CLEANUP_MAX_EXTRACT_PER_RUN` | `25` | Cap on fresh extractions per cleanup pass. |

Documented in `.env.example` and `CLAUDE.md`'s env table.

## Error handling

- All Curator / archiver / cleanup work is wrapped so a failure never crashes a
  scheduler; failures are logged and surfaced via hive events.
- LLM extraction failure on a chunk → that chunk is skipped, the session is not
  stamped archived, and it retries next sweep (or is force-deleted at 54h with a
  loud warning).
- Concurrent archive of the same session is prevented by the per-session lock.
- A literally-running run is the single absolute block on deletion.

## Verification

No test suite exists; `npx tsc --noEmit` is the correctness gate. Additionally:

- Cleanup `dryRun` mode reports candidates without deleting.
- A manual Curator trigger (function export, optionally an API route) allows an
  on-demand sweep.
- Post-deploy check on the live DB: confirm the 257 sessions receive correct
  `source` values, the `agent_task` backlog becomes deletable, the descriptive-
  title chats are `unknown`/protected, and a Curator run stamps `archived_at`
  across the history.

## Hive Mind actions added

`memory_sweep_started`, `memory_sweep_completed`, `session_archived`,
`cleanup_force_deleted_unarchived`.

## Implementation sequencing

Two safe deploy units:

1. **Foundation (atomic):** schema migration + backfill (`db.ts`), config
   getters (`config.ts`), and `source` stamping at all 15 call sites. Once this
   deploys, every new session is classified correctly and the backfill has run —
   even before the cleanup rewrite lands.
2. **Behaviour:** `session-archiver.ts`, the `mirrorMemoryToVault()` refactor,
   the `session-cleanup.ts` rewrite, `curator.ts`, scheduler registration in
   `server.ts`, and docs.

`npx tsc --noEmit` must pass after each unit.

## Summary of files touched

| File | Change |
|---|---|
| `src/db.ts` | `sessions.source` / `archived_at` / `archived_message_count` columns, backfill, `createSession(source)` |
| `src/system/session-cleanup.ts` | `source`-based selection, extract-then-delete, 24h/54h rule |
| `src/system/curator.ts` | **new** — nightly sweep bot + scheduler + status |
| `src/memory/session-archiver.ts` | **new** — shared `archiveSessionMemories()` engine |
| `src/memory/memory-pipeline.ts` | extract `mirrorMemoryToVault()` shared helper with a `bypassCaps` flag |
| `src/config.ts` | new getters for Curator / cleanup knobs |
| `src/dashboard/server.ts` | register `startCuratorScheduler()` |
| various `createSession()` call sites | pass `source` |
| `.env.example`, `CLAUDE.md` | document new env vars |

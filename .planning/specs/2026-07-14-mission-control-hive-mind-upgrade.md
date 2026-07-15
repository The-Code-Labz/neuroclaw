# Mission Control + Sentinel Upgrade — Wave 1 (Hive-Mind / Discipline)

**Author:** Oracle
**Date:** 2026-07-14
**Status:** REVISED post-ASAGI review (main @ 9cdc69a4) — corrections folded in, marked `[ASAGI]`
**Reference repos studied:** `coleam00/Archon` (YAML workflow-DAG engine), `paperclipai/paperclip` ("org chart for AI agents" control plane), `earendil-works/pi` (self-extensible agent harness + release discipline)

---

## 0. Why / Framing

The user asked to use three reference projects to "upgrade, fix and improve Mission Control in terms of task automation, discipline, and hive-mind," and separately to "improve Sentinel."

We are **not** starting cold. Mission Control already has: SQLite taskboard as source of truth, `claimNextTaskForAgent` (atomic claim), the autonomous-loop (bounded board drainer), `isTaskLive()` liveness gating, the review-holdout column, task-archivist sweeps, and hive telemetry. Sentinel already has a persisted escalation ladder (check-in → same-agent retry → different-agent reassign → block → notify) gated by liveness with an anti-spam cooldown.

The three repos expose **five concrete gaps**. This spec covers **Wave 1** = the three highest-value, lowest-blast-radius items that directly answer "automation, discipline, hive-mind" and are mostly *wiring existing infra*:

1. **Goal ancestry injection** (Paperclip) — surface the *why* to the working agent.
2. **Failure classification** (Archon) — Sentinel routes on cause, not just clock.
3. **Runaway / budget hard-stop** (Paperclip) — Sentinel interrupts alive-but-runaway tasks.

Wave 2 (deferred, sketched in §6): first-class `blocked_by` DAG dependencies, and a routines/cron scheduler that *fills* the board.

Grounding note: every claim below was verified against disk on 2026-07-14, not memory — this thread has twice hit "memory said X, disk said Y."

---

## 1. Item A — Goal Ancestry Injection  `[Paperclip]`

### 1.1 Problem
Paperclip's core discipline idea: *every task traces back to the mission; the agent sees the goal ancestry, not just a title.* Today our agents see only the flat task. In `src/system/job-worker.ts` (~line 306) the dispatched user message is:

```ts
const userMessage = payload.taskDescription
  ? `${payload.taskTitle}\n\n${payload.taskDescription}`
  : payload.taskTitle;
```

No parent, no project, no goal. An agent handed *"Add the safety_tolerance selector"* with no ancestry does the title literally instead of the intent.

### 1.2 What already exists (do NOT rebuild)
- `tasks.parent_task_id TEXT REFERENCES tasks(id)` — **already migrated** (db.ts:915).
- `tasks.project_id`, `tasks.feature` — already migrated (db.ts:914, 918).
- Full CRUD for `parent_task_id` in `src/system/task-manager.ts` (create:137, update:194, list-filter:389). Projects table exists.

So the backbone is present and unused for context. This is a **read + format + inject** job, not a schema change.

### 1.3 Design
Add a pure helper `buildTaskAncestry(taskId): string` in `task-manager.ts`:
- Walk `parent_task_id` upward, **cap at depth 5** (cycle/adversarial guard — hard stop, and a `seen` Set to break any accidental cycle).
- Resolve `project_id → projects.title` (name line) + `projects.description` (goal line). **[ASAGI]** — `projects` has NO `name`/`goal` columns; confirmed schema is `id, title, description, docs, features, data, github_repo, pinned, archived, …` (db.ts:897-909). Use `title`/`description`.
- Emit a compact block:
  ```
  <goal-context>
  Project: <project name> — <project goal, if set>
  Goal chain: <root title> → <parent title> → <this title>
  </goal-context>
  ```
- Return `''` when there is no parent AND no project (flat task → no noise added, byte-identical to today).

Wire it in `job-worker.ts` where `userMessage` is built:
```ts
const ancestry = buildTaskAncestry(payload.taskId); // '' when no context
const userMessage = [ancestry, base].filter(Boolean).join('\n\n');
```

### 1.4 Constraints / risks
- **Token cost:** ancestry is bounded (≤5 lines, titles only — never descriptions of ancestors) so it can't bloat the prompt. Titles are truncated to 120 chars.
- **Cache safety:** the ancestry rides the *volatile* user message, NOT the stable system prefix — so it does not break the prompt-cache stable-prefix split (WS1). Confirm placement keeps `history[0]` byte-identical.
- **Kill-switch:** `TASK_ANCESTRY_ENABLED` (default `true`). Off → helper returns `''`.
- **No schema migration.** Zero board risk.

### 1.5 RESOLVED [ASAGI]
`projects` schema confirmed: use `title` for the name line, `description` for the goal line. `parent_task_id`, `project_id`, `feature`, and CRUD all confirmed live. Item A otherwise approved.

---

## 2. Item B — Failure Classification before Escalation  `[Archon]`

### 2.1 Problem
Archon tags every failure `fatal | transient | unknown` and routes on it. Sentinel's ladder (`src/system/sentinel.ts`) is **uniform** — it gives every stalled task the same check-in → same-agent-retry → reassign treatment regardless of cause. For a **fatal** cause (missing secret, invalid model name, unsupported provider, repeated identical error) the same-agent fresh retry just burns another full cycle to fail identically, then wastes a reassign cycle before finally blocking. That's up to two wasted escalation windows (each ≥ the 15-min cooldown) on a task that was never going to succeed.

### 2.2 What already exists
- `tasks.last_error TEXT` (db.ts:86) — carries the failing error string.
- `tasks.failure_count INTEGER` (db.ts:85) — atomic failure counter.
- `src/utils/claudeErrorLabel.ts` `translateClaudeError()` — already imported by sentinel.ts; a natural home/peer for a classifier.
- Sentinel already reads task rows in `findStaleTasks()` — adding `last_error` + `failure_count` to that SELECT is one line.

### 2.3 Design
New pure function `classifyFailure(lastError: string | null, failureCount: number): 'fatal' | 'transient' | 'unknown'` in a new `src/system/failure-classifier.ts`:

- **fatal** — provider-AGNOSTIC signatures only (same failure for every agent, so retry/reassign can't help): `model name not supported`, `no such model`, `invalid api key`, `401`, `secret .* not found`, `unknown tool`, `permission denied`, `ENOENT`. **[ASAGI corrections:]**
  - **Drop bare `403`/`unauthorized`** — `tasks.last_error` is flattened free text with no structured status code; a bare `/\b403\b/` matches unrelated numerals (ports, counts, a Cloudflare-scrape 403). If 403 is wanted at all, require context: `/\b403\b.*(forbidden|unauthorized|api\s*key)/i`.
  - **Move `quota exceeded`/`insufficient credits` OUT of fatal** → route to `transient`/`unknown`. Billing/quota is `shouldFallback:true` in the existing `classifyProviderError` — the fix is a *different provider/agent*, i.e. exactly what level-1 reassignment does. Fatal-skip would skip the one step most likely to fix it.
  - **Drop the "identical error signature" qualifier** — `tasks.last_error` (db.ts:86) is a single scalar (latest error only); `classifyFailure` cannot see prior signatures without a new history mechanism (which breaks the "no schema change" claim). Use `failure_count >= FATAL_REPEAT_THRESHOLD` (default 3) alone; the higher false-fatal risk is acceptable because `blocked` is recoverable (§2.4a).
- **transient**: `rate limit`, `429`, `timeout`, `ETIMEDOUT`, `ECONNRESET`, `502`/`503`/`504`, `overloaded`, `stream .* aborted`.
- **unknown**: everything else.

Wire into `processStaleTask()` in sentinel.ts, evaluated **once, up front**, before the level dispatch:
- `fatal` → **skip the ladder. Go straight to `markBlocked()`** with `blocked_reason = "fatal: <class> — <error snippet>"` + `sendAlert(critical)`. Do not retry, do not reassign.
- `transient` → current ladder (check-in → same-agent retry is correct here).
- `unknown` → current ladder unchanged.

### 2.4 Constraints / risks
- **False-fatal risk** is the real danger — misclassifying a recoverable error as fatal parks a good task at `blocked`. Mitigations: (a) `blocked` is a *recoverable, human-visible* state (not `failed`/deleted), (b) the classifier is conservative — only well-known fatal signatures + the repeat-3× heuristic trigger it, (c) kill-switch `SENTINEL_FAILURE_CLASSIFY=false` reverts to today's uniform ladder.
- The regex sets are the load-bearing part — ASAGI should review the fatal set specifically for over-breadth (e.g. is `quota exceeded` truly fatal, or should billing be its own `paused` class? — see §3 budget interplay).
- No schema change. Pure additive.

### 2.5 Open question for ASAGI
Does `403`/`unauthorized` belong in fatal? A transient upstream 403 (Cloudflare on a scrape) is recoverable, but an auth 403 is fatal. Proposal: keep `401/invalid api key` fatal, move bare `403` to `unknown`. Requesting ASAGI's call.

---

## 3. Item C — Runaway / Budget Hard-Stop  `[Paperclip]`

### 3.1 Problem — proven in this very thread
When Canvas ran MiniMax-M3 for **470 seconds** and produced a 557-char "..." stub, **Sentinel never fired.** Root cause: the task was not *stale*, it was *actively running*. `isTaskLive()` (task-liveness.ts) correctly reported it live (fresh heartbeat), so `findStaleTasks()` filtered it out. **Sentinel watches for death; it has no eyes on runaway** — a task that is alive but burning wall-clock/tokens far past any reasonable envelope.

Paperclip's model: per-agent/per-task budget with warning thresholds and a **hard stop that pauses and cancels atomically.**

### 3.2 What already exists / what does NOT
- `tasks.last_heartbeat_at INTEGER` (epoch-ms) — stamped by job-worker; gives us wall-clock-since-start indirectly, but we need **elapsed since the task entered `doing`**. `claimNextTaskForAgent` and `_runAgentTask` set `updated_at`/heartbeat on entry — usable as a start anchor.
- `src/utils/token-guard.ts` — guards the **per-turn input context window** (truncation), NOT cumulative spend. **Not** the budget accumulator we need here. Do not conflate.
- 13 per-provider usage trackers (`src/infra/*-usage.ts`) — provider-window scoped, not per-task cumulative.

**Gap:** there is no per-task cumulative spend/time accumulator. So Wave-1 runaway detection uses the **cheap, reliable signal we already have: wall-clock elapsed in `doing`.** Token-based hard-stop is deferred to Wave 2 (needs a new accumulator).

### 3.3 Design (wall-clock runaway guard)
New scan pass in sentinel.ts, `findRunawayTasks()`, run alongside `findStaleTasks()`:
- Select `status = 'doing' AND task_source = 'dashboard'` where **elapsed-in-doing > `SENTINEL_RUNAWAY_MINUTES` (default 12)** AND `isTaskLive() === true` (i.e. the *inverse* of the stale filter — alive but too long).
- Elapsed anchor: prefer a new `doing_since` timestamp (see §3.4) — fall back to `updated_at` at claim time.
- For each runaway:
  1. **Cancel the in-flight job** the same way reassignment does (`UPDATE job_queue SET status='failed', error='cancelled: runaway hard-stop by Sentinel' WHERE ... json_extract(payload,'$.taskId') = ?`).
  2. **Interrupt the run** — this is the hard part and needs ASAGI's design input (§3.5). At minimum, cancel the job so the worker's next heartbeat/checkpoint sees the cancel and aborts (cooperative). Verify whether `_runAgentTask` has an abort/cancel hook or an AbortController we can signal.
  3. Set task **`agent_id=null`** + `status='blocked'` + `last_error='runaway: exceeded Nmin wall-clock in doing'`. **[ASAGI — MANDATORY]** The `agent_id=null` is NOT optional: without it the stop is a no-op that *silently reverts*. When the zombie `chatStream` eventually resolves, `stillOwner()` (job-worker.ts:301) is still true (only `status` changed, not `agent_id`) → the success path fires `updateTask(status:'review', output)` (job-worker.ts:333), clobbering `blocked`, and `applyHoldoutVerdict` can then push it to `done`. Also `completeJob` (db.ts:5297) overwrites the job-row cancel. Setting `agent_id=null` flips BOTH supersession guards (`stillOwner` + `isRunSuperseded` run-ownership.ts:19) with zero changes to them — mirrors the existing orphan-reset pattern already in sentinel.ts:504/516.
  4. `sendAlert(critical)` + `logHive('sentinel_runaway_stop', …)`.
  5. Respect the existing `ESCALATION_COOLDOWN_MS` so one runaway can't re-fire every scan.

This would have caught the Canvas hang at ~12 min instead of never. (With a task-scoped model like Canvas the ceiling could be tighter, but 12 min is a safe universal default that won't kill legitimately-long agent turns.)

### 3.4 Schema (minimal)
Add one column via the standard `alters` array in db.ts (append-only, matching existing pattern at db.ts:914+):
```sql
ALTER TABLE tasks ADD COLUMN doing_since INTEGER  -- epoch-ms when task entered 'doing'
```
Stamp it in `claimNextTaskForAgent` and in `_runAgentTask` where status → `doing`. `NULL` for legacy rows → runaway guard skips them (safe). This is cleaner than reusing `updated_at`, which the reviewer bounce and heartbeats mutate.

### 3.5 RESOLVED [ASAGI] — **the load-bearing risk, answered**
1. **Interrupt mechanism — NO AbortSignal path exists for agent_task jobs.** `_runAgentTask` calls `chatStream(...)` with 5 positional args and never passes the `signal?` param (alfred.ts pos-10); even inside `chatStream` the signal is only forwarded on the `mcp` provider branch — every other plane drops it. Cancelling the `job_queue` row is **inert** on the in-flight promise (nothing re-reads job_queue after claim), AND gets overwritten by `completeJob` when the zombie resolves. The ONLY real interrupt this codebase has is `isRunSuperseded()` (run-ownership.ts:19), checked at each **tool-dispatch boundary** — and it only sees `agent_id` mismatch or `status ∈ {failed,cancelled,done}` (NOT `blocked`). **Net reality, even WITH the §3.3 `agent_id=null` fix:** cooperative-at-tool-boundary only — stop-after-current-turn for tool-looping agents, and **inert until natural completion for a single-generation stall** (which is exactly the Canvas symptom — one long non-tool completion). A true mid-stream kill needs an AbortController threaded through every plane = real work, **Wave 2**, not wiring.
2. **Default threshold.** Is 12 min safe against our *slowest legitimate* agent turn? Deep-research / codex builds can be long. Proposal: 12 min default, per-agent override `SENTINEL_RUNAWAY_MINUTES_<AGENT>`, and exempt `task_source != 'dashboard'` (subtasks/background already excluded by the same allowlist Sentinel uses).
3. **Interplay with Item B billing-fatal.** If runaway is caused by a provider that's slow because it's rate-limited, is that "runaway" or "transient"? Proposal: runaway guard is purely wall-clock and cause-agnostic — it fires regardless, because 12 min of *anything* with no terminal state is unhealthy.

### 3.6 Kill-switch — RESOLVED [ASAGI]
`SENTINEL_RUNAWAY_ENABLED` **ships OFF.** Gate the flip-on on TWO conditions: (1) the §3.3 `agent_id=null` fix has landed, and (2) at least one real runaway case is confirmed to actually get interrupted (not just relabeled-then-reverted). Implementation requirements ASAGI added: the runaway loop needs its own per-task try/catch mirroring `processStaleTask`'s wrapper (sentinel.ts:588); `doing_since` must be stamped in **two** places — raw SQL in `claimNextTaskForAgent` (db.ts:5285) AND `updateTask`/`TaskUpdateFields` (task-manager.ts:160-219), since job-worker.ts:296 goes through `updateTask` not raw SQL.

---

## 4. Unification — how this maps to the daemon

Sentinel becomes the **enforcement arm**:
- Item B (failure class) → Sentinel *routes* on the class.
- Item C (runaway) → Sentinel *executes* the stop.

Both fold into the existing `runSentinelScan()` → `processStaleTask()` structure. No new daemon, no new scheduler. One scan now does three passes: stale (existing), runaway (new), each stale task gets classified (new).

---

## 5. Test / validation plan
- **Item A:** unit-test `buildTaskAncestry` — flat task → `''`; 3-deep chain → correct order + depth cap; cycle → breaks at `seen`; missing project → name-only / omitted line.
- **Item B:** unit-test `classifyFailure` against a table of real error strings (pull samples from `tasks.last_error` history + `claudeErrorLabel`). Assert no transient string classifies fatal.
- **Item C:** integration — seed a `doing` task with `doing_since` 15 min ago + a fresh heartbeat (live), run one scan, assert it lands `blocked` with the runaway reason and the job row is cancelled. Assert a task 5 min in is untouched.
- `tsc` clean + snapshot baseline unaffected (no tool-schema changes in Wave 1).
- Ship all three behind their kill-switches on the **same branch** so it rides one restart.

## 6. Wave 2 (deferred — not in this spec)
- **`blocked_by` DAG dependencies** — first-class edge table; `claimNextTaskForAgent` skips tasks whose blockers aren't `done`; autonomous-loop runs independent branches in parallel using the *existing* `scripts/agent-worktree.sh` isolation. (Paperclip + Archon.)
- **Routines/cron scheduler** — a `routines` table (cron → auto-create task → assign) that *fills* the board, turning autonomous mode from reactive to 24/7. Coalescing + catch-up policy. (Paperclip heartbeats.)
- **Token-based budget accumulator** — per-task cumulative token/cost ledger feeding a real budget hard-stop (the token half of Item C). (Paperclip governance.)
- **Pi release discipline** — pinned deps + review-gated lockfile + release smoke test folded into the `update.sh`/GitHub-Action path shipped earlier.

## 7. Deployment
- One branch, three kill-switches (all defaulting to the conservative setting ASAGI confirms).
- One backend restart to activate (Sentinel + job-worker load at boot; `doing_since` migration runs at DB init).
- No dashboard rebuild (backend-only), except a possible small Mission Control surface for runaway/blocked reasons (optional, Wave 1.5).

---

## Review asks for ASAGI (explicit)
1. §1.5 — does `projects` have a goal/description column?
2. §2.5 — `403`/`unauthorized` fatal vs unknown split.
3. §3.5.1 — **the big one**: does cancelling the job row actually abort a running `_runAgentTask` provider stream, or is there no AbortSignal (making runaway a stop-after-turn)? Trace `_runAgentTask`.
4. §3.5.2 — safe default runaway threshold vs slowest legitimate agent turn.
5. §3.6 — ship runaway guard default on or off for canary.
6. General — any concurrency hazard in adding a second scan pass + per-task classify to `runSentinelScan()` (it already guards with `scanRunning`).

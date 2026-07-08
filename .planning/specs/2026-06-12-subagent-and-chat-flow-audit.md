# Sub-Agent System & Chat Flow — Full Audit

**Date:** 2026-06-12
**Scope:** the run-lifecycle / attach-detach path (chat flow) and the sub-agent
orchestration system (spawn → delegate → decompose → deliver).
**Method:** two deep read-only code sweeps + direct file reads, cross-checked
against a live incident (the Yoimiya "Wuthering Waves roster" repeat-subtask
loop) and the persona/model-tier intent captured in `references/sub-agents/`.

Status legend: ✅ fixed this session · ⚠️ open weakness · 💡 design recommendation.

---

## 0. Shipped this session

| Commit | What |
|---|---|
| `3e0380f9` | Sub-agent repeat-loop guard + UTC-vs-local task-age bugs |
| `34f6ae7d` | Live event bus for detached runs (server) |
| `16bf4a30` | Live SSE reattach + deliberate BG-detach button (client) |
| `32f4ab09` | **P1** MCP-delegation timeout + **P2** per-provider concurrency cap |
| `3c473269` | Discord: stream live tokens into the backgrounded-turn placeholder |

Details inline below where each fix lands.

---

## 1. Chat flow (run lifecycle / attach-detach)

### How it works (verified)

- `POST /api/chat` (`routes.ts:~4016`) opens an SSE stream, calls `startRun()`,
  registers per-session turn state + heartbeat, then runs the agent loop inside
  `sessionQueueManager.enqueue` (FIFO per session).
- **Detach-on-disconnect** (`DASHBOARD_CHAT_DETACH_ON_DISCONNECT`, default on):
  client disconnect fires the request `AbortSignal` → `markGone()` flips the run
  to `detached` but **keeps the loop running**. Every chunk is persisted to
  `runs.partial_output` regardless of client presence, so nothing is lost.
- **Resume** (`GET /api/chat/resume/:sessionId`): replays `partial_output` as a
  snapshot, then either reports terminal status or tails the run.
- **Stale-run sweeper** (`stale-run-sweeper.ts`, 60s tick) marks runs `dropped`
  when the heartbeat goes stale past the grace window.
- **Discord delivery** (`run-delivery.ts`) fires off the `run:terminal` event
  with a 60s retry sweep backstop.

### ✅ Fixed: dead live-event bus → real-time reattach (`34f6ae7d`, `16bf4a30`)

**Root cause.** The `agentBus` was designed to carry live activity to resume
connections, but **only heartbeats were ever emitted on it** (grep confirmed a
single `emitAgent` call site, in `heartbeat.ts`). Consequences:
- A re-attached tab got a one-time `partial_output` snapshot, then **froze**
  until the run ended — no token streaming, no step/spawn/tool activity.
- Terminal state reached the resume client only via its **1.5s DB poll**.
- On the primary stream, the `done` SSE write was skipped when the client had
  disconnected (`routes.ts:~4451`, `if (!clientGone)`), so a still-attached
  secondary tab could show **"thinking" forever**.

**Fix.**
- `writeChunk` now emits `chunk` on the bus with the `partial_output` offset it
  was appended at; `onMeta` builds each client-facing payload once and fans out
  to the bus (`meta` passthrough) **and** SSE — so step/spawn/tool activity
  reaches watchers even while the primary client is gone.
- `endRun` emits `thought_end` (done/paused/stopped) or `error` on the bus from
  **every** call site; `markRunDropped` does the same. Live watchers unstick
  instantly instead of waiting on the poll.
- `/api/chat/resume` subscribes to the bus **before** reading its replay
  snapshot (buffering events until the snapshot is written), and drops chunks
  the snapshot already contained via the offset — closing the lost-chunk race.
  The 1.5s DB poll remains only as the crash/restart backstop.
- Client: `attachViaResume()` streams replay + live tokens into the bubble; new
  mid-stream **BG** button deliberately backgrounds a turn (abort POST → run
  survives via detach-on-disconnect → re-attach via resume), distinct from STOP.

### ⚠️ Open weaknesses

1. **`agentBus` is process-local.** Fine for the single-instance deploy; a
   clustered/multi-process deploy would need Redis pub/sub for both resume and
   the new live emits. Explicitly out of scope but should be a known boundary.
2. **30-min resume ceiling** (`routes.ts` `MAX_WAIT_MS`). A legit >30-min run
   drops the resume SSE; the client falls back to polling (works, but loses the
   live stream). Low priority — only deep-research / large orchestrations hit it.
3. **`run:terminal` dedup is tick-local** (`run-delivery.ts`, in-memory `Set`).
   Two `endRun()` calls in different ticks could both pass the `delivered=0`
   guard before either writes `delivered=1` → double Discord post. Low
   likelihood (chatStream marks done before the catch fires) but real; a
   `BEGIN IMMEDIATE` claim or `UPDATE … WHERE delivered=0` returning `changes`
   would close it.
4. **`detached_at` column is written but never read** — dead, harmless; useful
   only as an audit breadcrumb.
5. **`delivered = -1`** (permanently-failed Discord posts) have no UI surface;
   they sit in the DB invisibly.

---

## 2. Sub-agent system

### How it works (verified)

- **Spawn path:** `spawner.ts` (depth ≤ 3, hard/soft caps, in-flight dedup Set)
  gated by `evaluateSpawn()` LLM benefit-scorer (`decomposer.ts`).
- **Delegation tools** (`tools/registry.ts`): `run_subtask` (fire-and-forget,
  returns taskId), `get_subtask_result` (next-turn poll), `list_my_subtasks`,
  `message_agent` (sync), `assign_task_to_agent`, and synthesized
  `agent__<name>` MCP delegation (`mcp-backed-agent-adapter.ts`).
- **Execution:** `sub-agent-runner.ts` `runSubAgentAsync()` — detached promise,
  writes status to `tasks` + `hive_mind` + `taskEvents`. Triage in
  `sub-agent-triage.ts` is a **Kimi (code) vs MiniMax (prose)** binary with a
  60s process-local quota-exhaustion cache and bidirectional fallback.
- **Multi-agent orchestration:** `orchestrateMultiAgent()` (`alfred.ts`) +
  `decomposeTask`/`mergeResults` — batch-parallel steps (cap 6/batch, global
  semaphore `SUB_AGENT_MAX_CONCURRENT` default 20), context chaining,
  `step_chunk` streaming.

### ✅ Fixed: the repeat-subtask loop (`3e0380f9`)

**The live incident.** Yoimiya spawned the *same* Prydwen character-roster
scrape **3+ times** over ~20 minutes, telling the user "running now" each time
and never surfacing a result. Two independent root causes:

1. **Dedup only covered `status='doing'`.** Chat history is restored from DB as
   user/assistant text only — tool results (and thus the `taskId`) are dropped
   across turns. Once a subtask **finished**, the `doing`-only guard
   (`registry.ts:~2168`) no longer matched, so each user nudge ("did you
   finish?") made the parent re-spawn from scratch. Fix: a **terminal dedup** —
   an identical task that finished in the last 30 min returns its result
   directly (done → result; blocked → blocker; failed → error, 10-min window).
   New `force: true` param bypasses the guard for deliberate re-runs.

2. **The parent never learned the subtask finished.** `taskEvents` drove the
   dashboard but nothing put the result back into the *parent agent's* context.
   Fix: `notifyParentInbox()` enqueues an `agent_messages` note (taskId leading,
   so the 240-char inbox truncation can't eat it) on every terminal state,
   drained into the parent's next turn by `agent-inbox.ts`. Now the parent sees
   "Subtask done [task-id: …] — call get_subtask_result, do NOT re-spawn."

**Bonus root cause found in the same incident — the bogus "stuck for -420m"
alerts.** Sub-agent task writers used `datetime('now')` (space format, no `Z`)
while the schema default is `strftime('%Y-%m-%dT%H:%M:%SZ')` (ISO-T/Z). Both
`task-health.ts` and `task-watchdog.ts` compared those against a **JS ISO
string**:
- Space-format timestamps sort *below* any `…T…Z` threshold on the same date
  (`' ' < 'T'`), so **every** `doing` task matched as "stuck" instantly.
- `new Date('YYYY-MM-DD HH:MM:SS')` parses as **local** time → on the UTC-7 host
  the age came out **negative** ("-420m").

This wasn't cosmetic: `task-watchdog` was yanking healthy in-flight tasks back
to `todo` (bumping `failure_count`, force-failing after 3 cycles). Fix:
writers now emit T/Z, and both monitors compute age **in SQL via
`julianday()`** (format-agnostic, always UTC). The new terminal-dedup query
uses `julianday()` for the same reason.

### ⚠️ Open weaknesses (prioritized)

**✅ P1 — MCP-backed delegation timeout (`32f4ab09`).** `agent__<name>` proxied
through `callTool()` (300s SDK ceiling) with no independent abort — a wedged MCP
server stalled the parent's tool loop for the full 5 min. The handler now races
`callTool` against `config.mcp.agentDelegationTimeoutMs`
(`MCP_AGENT_DELEGATION_TIMEOUT_MS`, default 120s) and on timeout returns a plain
tool-result string ("the {agent} agent was unresponsive — handle it directly or
route around it") instead of throwing/hanging.

**✅ P2 — Per-provider sub-agent concurrency cap (`32f4ab09`).** New
`KeyedSemaphore` (slot-handoff discipline, one counter per key) gates each
sub-agent LLM request by provider family at
`config.subAgent.providerMaxConcurrent`
(`SUB_AGENT_PROVIDER_MAX_CONCURRENT`, default 6). Wraps only the network call,
not between-turn tool dispatch, so slow web/browser tools don't hold a provider
slot hostage. Smooths the 429 storm the quota cache previously only reacted to.

**P3 — Failed/blocked retries can still duplicate.** The new terminal dedup
covers the common case, but the *live* dedup still only matches `doing`. A
subtask that fails and is immediately retried inside the same turn (before the
10-min failed-window logic) can double up. Acceptable for now; revisit if seen.

**P4 — Orphaned `doing` tasks in the DB.** `cleanupOldTasks()`
(`background-tasks.ts:167`) evicts the in-memory entry after 1h but leaves the
SQLite row in `doing` forever if the runner died. `task-watchdog` now (post-fix)
correctly reclaims these after the real 2h threshold — verify this is enough,
or add an explicit "mark failed on eviction" path.

**P5 — Quota-exhaustion cache is process-local.** One instance exhausting Kimi
doesn't warn others. Only matters under clustering (see chat-flow §1.1).

### ⚠️ Visibility gaps

- Multi-agent step output isn't surfaced to the user until merge — only
  `step_chunk` meta events (now also on the bus post-fix, so at least resume
  sees them). No spawn-tree / concurrency view on the dashboard.
- No per-provider quota meter; Kimi/MiniMax exhaustion is invisible until a
  subtask 429s.

---

## 3. Model-tier / persona-cognition layer (from `references/sub-agents/`)

The reference notes encode a deliberate target architecture the current binary
triage doesn't yet express. Two ideas, both 💡 design-level (not bugs):

### 💡 A. Persona → cognition → model mapping (`chat.md`)

The user has worked out an explicit lane assignment for personas:

| Lane | Model family | Example agents |
|---|---|---|
| Governance / orchestration / approvals | GPT-5.5 | Alfred, Oracle, Shorekeeper, Lina |
| Personality / specialist / coherence | Claude Sonnet | Felicity, Asuna, Asia, Joker, Kurumi, Yoimiya, Da Vinci, Batman |
| Execution / coding throughput | Kimi | A.S.A.G.I (hybrid), utility workers |
| Vision / multimodal / wide-context synthesis | Gemini | Tim (research), Miyuki, engineering/3D (Lucius) |

**Relevance to sub-agents.** `sub-agent-triage.ts` currently routes on
**task-content keywords** (code vs prose) only. It ignores the *persona* of the
spawning agent and the *cognition type* of the work. A richer triage would let
a Gemini-lane agent (Tim) spawn Gemini-backed research sub-agents, a
governance agent spawn GPT-backed planning steps, etc. This is the natural next
evolution of the tier system — and it maps onto the existing `model_catalog` /
`chat_capable` plumbing rather than replacing it.

### 💡 B. Architect / builder split (`fable-5+gpt-5.5.md`)

The "Fable 5 plans, GPT-5.5 executes" workflow is the same shape as a
**planner → executor** sub-agent pipeline: a strong-reasoner step produces the
plan/spec, a cheaper high-throughput model does the implementation. The current
`run_subtask` `priority: simple|complex|frontier` knob is the seed of this but
only nudges *complexity*, not the **architect-vs-builder role**. A `role:
'plan' | 'build'` hint (plan → frontier reasoner, build → Kimi/cheap executor)
would let Alfred decompose "build X" into a plan step + parallel build steps
that each route to the right tier — exactly the workflow the reference advocates,
internalized into the orchestrator.

**Recommendation:** treat A and B as a single follow-up workstream —
"persona-aware sub-agent triage" — scoped after the P1/P2 hardening above.
Neither is a bug; both are upgrades that make the orchestration match the
intended architecture.

---

## 4. Suggested next order of work

1. ~~**P1** MCP-delegation timeout~~ ✅ `32f4ab09`.
2. ~~**P2** per-provider sub-agent concurrency cap~~ ✅ `32f4ab09`.
3. Verify **P4** orphan reclaim end-to-end now that the age math is fixed.
4. **§3 workstream** persona-aware triage (A + B together) — design first.
5. Chat-flow **§1.3** terminal-delivery dedup hardening (only if double-posts
   are observed).

All commits are local on `main`, not pushed. No test suite — `tsc --noEmit`
is clean and the v2 dashboard builds.

---

## 5. Live test (2026-06-13, post-restart)

Deployed via the approval-gated restart; new build booted 11:47 PM
(`subtask-continuation: subscribed … debounceMs:4000, maxPerWindow:4`).

**Proactive continuation — confirmed working in the after-turn path.** Session
`7dc42a65` (origin=chat): a sub-agent finished *after* its main turn ended →
`subtask_continuation` fired on its own → continuation run synthesized a full
9.3KB answer, `delivered=1`. The agent came back without the user poking it.

**Bug found + fixed (`dd67d7d3`) — the during-turn path.** Session `c608f271`:
the sub-agent finished at 06:48:24 *while* the main turn was still running (ended
06:49:23). The continuation was correctly skipped ("active run") — but because
the trigger is the completion *event*, it never retried after the turn ended, so
that session got no proactive follow-up. This is the common case (quick subtask
finishes before the agent's own turn does). Fix: park skipped sessions in
`pendingSessions` and re-arm on the next `run:terminal`. Needs the follow-up
restart to deploy.

**Still unverified (at first test):** the Discord `postToChannel` delivery path.

### 5.1 Second test — Discord path CONFIRMED + spin-guard added

After deploying the re-arm fix, a real Discord-origin test (@Yoimiya, WuWa
roster) confirmed the full path: source run `origin='discord'` with a channel
target, continuation fired, `delivered=1`, **no post failures** — the proactive
follow-up posted to the channel on its own. ✅

But it exposed a behavioural problem: the agent fired **3 continuations** for one
session, each re-spawning more research, because the **web-search/fetch
sub-agents were broken** (search returned "Wuthering Heights the novel",
timeouts, "no browser fetch tool available"). The agent only delivered once it
abandoned the tools and answered from training data. The continuation mechanism
worked; the old prompt ("continue and deliver, work around blockers") *invited*
the re-spawning, and flaky tools turned it into a multi-message loop.

**Fix (`c4df2fb6`):** normal prompt now biases toward delivering with
results-on-hand + own knowledge (spawn more only if essential & obtainable);
**spin guard** flips the prompt to "WRAP UP NOW — do not call run_subtask again,
deliver your best answer" after `SUBTASK_CONTINUATION_SPIN_GUARD_AFTER` (default
2) continuations in the window; `MAX_PER_WINDOW` (4) is the hard stop.
attemptNo + spinGuard logged to hive. Needs a restart to deploy; re-test pending.

### 5.2 Parked — web_search / browser_fetch sub-agent tooling

Root irritant behind the loop, separate from the continuation feature. The
research sub-agents (MiniMax web_search + browser fetch) were returning
timeouts / wrong results / "no fetch tool available" during the test. Needs its
own investigation — owns the difference between "agent loops on bad data" and
"agent answers in one pass."
</content>

# Spec — Traces Tab + `run_steps` (Langfuse replacement)

**Date:** 2026-09-28
**Author:** Oracle
**Status:** revised v2 — ASAGI review incorporated 2026-09-28
**Reviewer:** A.S.A.G.I — 6 findings, 3 spec-blocking. All incorporated.
Two findings spun out as separate work: Composio wrapper gap (§1.3 Phase B) and
the dormant FK-enforcement-off bug (§3.1.1).
**Motivation:** Langfuse retired 2026-09-26. Replace its one genuinely-missing
capability (per-tool-call span waterfall) with a local, first-party tab.

---

## 1. Grounding — what actually exists today

Verified against live code, not assumed.

| Fact | Location |
|---|---|
| `invokeTool` is the tool-dispatch chokepoint for **4 adapter call sites** (claude-sdk, openai, http-mcp, meta-tools/call_tool) — but **not** for Composio or native CLI tools (§1.2) | `src/tools/tool-middleware.ts:399–416` ("Step 0 — single choke point") |
| Per-tool-call tracing **already exists**: `logToolCall` fires from `invokeTool` | `src/system/hive-mind.ts:285`, called at `tool-middleware.ts:428` |
| It writes `hive_mind` with `action='tool_call'`, `run_id`, `session_id`, `agent_id`, `metadata={tool, args}` (redacted, 240-char cap) | `hive-mind.ts:285–302` |
| Secret redaction helper already written | `redactTracePreview`, `hive-mind.ts` ~line 270 |
| `runs` carries `parent_run_id`, tokens, duration, status, step_count | `src/db.ts:160`, migrated shape at `db.ts:2064` |
| `hive_mind(run_id)` is indexed | `db.ts:1050` `idx_hive_run` |
| Run detail API already returns events | `routes.ts:7043` → `{ run, events: getRunHiveEvents(id) }` |
| Observability tab registry (6 tabs, `SubTabs pageId="observability"`) | `src/dashboard/v2/src/page-observability.jsx` |
| Live dashboard is **v2** (`/dashboard`); v4 has no observability source | `src/dashboard/server.ts:450,502` |

**Correction to earlier analysis:** the gap is NOT "no per-tool-call record."
The record exists. The gap is that it is **start-only and untyped**.

### 1.1 The five real gaps

1. **No duration.** `logToolCall` fires *before* `run()`. There is no
   completion event, so latency is unknowable.
2. **No outcome.** `invokeTool` already computes `lastOutcome`
   (`success | error | rate_limited | …` via `classifyOutcome`) and tracks
   `attempt` / `sawInternalRetry` — none of it is persisted.
3. **No output.** Nothing records what the tool returned.
4. **Ordering is broken — this is the blocker.** `created_at` defaults to
   `strftime('%Y-%m-%dT%H:%M:%SZ','now')` — **whole seconds**. Most tool calls
   in a turn land in the same second, and `getRunHiveEvents` does
   `ORDER BY created_at ASC`, so their order is *undefined*. A waterfall cannot
   be built on this.
5. **Untyped storage.** Spans in `hive_mind` share a table with ~123k mixed
   audit rows and are reachable only via `json_extract`.

### 1.2 Coverage map — what `invokeTool` does NOT see

Added after review (ASAGI). The original draft's "single call site covers
everything" premise was **false**. Verified by grep, not by comment:

**(a) Composio bypasses `invokeTool` on all three planes.** Every plane calls
`dispatchComposioTool` directly instead of wrapping it:

| Site | Evidence |
|---|---|
| `src/agent/openai-agents-tools.ts:65` | calls `dispatchComposioTool`; file **never imports** `invokeTool` |
| `src/tools/adapters/http-mcp.ts:128` | returns `dispatchComposioTool` result directly, outside the wrapper |
| `src/tools/meta-tools.ts:310` | branch 4 returns `dispatchComposioTool` directly, while branches 1–3 use `invokeTool({ run })` |

This is a **pre-existing bug wider than this spec**: Composio calls today get
no `tool_call` trace, no output compression, and no retry/backoff. Composio is
high-volume (Gmail, Slack, Notion, Sheets, YouTube) — this is not an edge case.

**(b) Native CLI tools never reach the registry.** For exec-enabled agents,
`Bash`/`Read`/`Write`/`Edit`/`Grep`/`Glob` are the Claude Agent SDK's own
built-ins, pre-approved via `allowedTools` and executed **inside the CLI
subprocess** (`src/providers/claude-cli.ts:486`). `tools/adapters/claude-sdk.ts`
only wraps `visibleCoreTools()` — a disjoint set. Codex has its own native
sandboxed shell, explicitly documented as separate
(`src/providers/codex-app-server.ts:499–502`, `codex-cli.ts:200–203`).
So for an exec-enabled agent, most of the actual work is invisible to
`invokeTool`.

### 1.3 Scoping decision

Shipping a waterfall that silently omits Composio and Bash is worse than no
tab — it reads as "the turn did 2 things" when it did 20.

- **Phase A (this spec):** cover registry-dispatched calls only. The Traces UI
  must **label this explicitly** ("registry-dispatched tool calls; Composio and
  native CLI tools not yet traced") — not silently under-report. This is the
  honest, cheap increment.
- **Phase B (separate spec, prerequisite for calling Traces complete):** wrap
  Composio at all three sites. This is worth doing on its own merits — it also
  restores compression, retry, and `tool_call` tracing to Composio. One shared
  helper, three call sites.
- **Out of scope permanently:** native CLI tool spans. They execute in a
  subprocess we do not control; observing them requires parsing the provider
  stream (`claude-cli.ts:350` already sees `tool_use` blocks) and is a
  materially different mechanism. Note it as a known blind spot rather than
  half-implementing it.

---

## 2. Design decision — new table, not an extended `hive_mind`

Chosen: dedicated `run_steps` table. Rationale:

- `src/system/analytics.ts:301` already aggregates
  `WHERE action='tool_call'` with `json_extract(metadata,'$.tool')`.
  Changing `tool_call` semantics silently breaks the Analytics tab.
  **`logToolCall` stays exactly as-is.** `run_steps` is additive.
- Spans need ms precision + a monotonic sequence; `hive_mind` cannot get
  either without rewriting a 123k-row table and every consumer.
- Spans need independent retention (they are high-volume and low-value after
  ~30 days); audit rows must not be swept with them.

Cost: one dual-write at a single call site. Acceptable — it is one site, not five.

---

## 3. Schema

```sql
CREATE TABLE IF NOT EXISTS run_steps (
  id             TEXT PRIMARY KEY,
  run_id         TEXT,                  -- NOT a FK; see §3.1
  session_id     TEXT,
  agent_id       TEXT REFERENCES agents(id),
  seq            INTEGER NOT NULL,      -- per-run monotonic ordering (§3.2)
  tool_name      TEXT NOT NULL,
  category       TEXT,                  -- ToolCategory when known
  status         TEXT NOT NULL DEFAULT 'running'
                 CHECK(status IN ('running','success','error','rate_limited','blocked')),
  attempts       INTEGER NOT NULL DEFAULT 1,
  retried_internally INTEGER NOT NULL DEFAULT 0,
  input_preview  TEXT,                  -- redacted, capped (§4.2)
  output_preview TEXT,                   -- redacted, capped (§4.2)
  error_text     TEXT,
  started_at_ms  INTEGER NOT NULL,      -- Date.now()
  ended_at_ms    INTEGER,
  duration_ms    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_run_steps_run     ON run_steps(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_run_steps_started ON run_steps(started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_run_steps_tool    ON run_steps(tool_name, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_run_steps_open    ON run_steps(status, started_at_ms)
                                                  WHERE status = 'running';
```

### 3.1 `run_id` is deliberately NOT a foreign key

Right call, but the stated reason is corrected after review. SQLite's
`ALTER TABLE … RENAME` *does* rewrite child references, so the
`DROP TABLE runs … RENAME runs_v2 → runs` pattern at `db.ts:2064` is not by
itself the hazard I originally claimed.

The actual reasons:

1. **Many tool calls have no active run** — cron jobs, MCP server calls,
   sub-agent work. A NOT NULL FK would force us to drop those spans or
   fabricate parent rows. Orphan tolerance is correct; `idx_run_steps_run`
   keeps the join fast without the constraint.
2. **FK enforcement is not reliably on in this process anyway** — see §3.1.1.

#### 3.1.1 Separate finding — dormant global FK-enforcement-off bug

Not caused by this spec, and **bigger than this spec**. In three places
(`db.ts:1994/2050`, `2062/2106`, `2122/2183`) a migration does
`pragma('foreign_keys = OFF')`, and the matching `= ON` sits **inside the same
`try` block, after the `exec`**. The `catch` only calls `logger.warn`. So any
migration failure leaves foreign-key enforcement **off for the entire process
lifetime**, silently, with nothing but a warning line.

Action: file separately. Fix is to move each re-enable into a `finally`. Do not
bundle it here — it needs its own review and touches every migration path.

### 3.2 `seq` — ordering without wall-clock reliance

`seq` is assigned **in-process** by an incrementing counter keyed on `run_id`,
not by a `MAX(seq)+1` read (which races). Node is single-threaded, so an
in-memory `Map<runId, number>` is race-free within a process.

Crucially, `seq` is allocated **synchronously at `startRunStep`, before the
`await run()`**. There is no `await` between read and increment, so no
interleaving is possible — this holds even for parallel tool calls in one turn,
which simply take successive `seq` values in dispatch order. (An
`await`-straddling read/increment *would* race; the design must not drift into
that.)

Known limitation, accepted: a process restart mid-run resets the counter.
Mitigation — on counter miss, seed from
`SELECT COALESCE(MAX(seq),0) FROM run_steps WHERE run_id=?` **once**, then
increment in memory. Spans with no `run_id` get `seq=0` and order by
`started_at_ms`.

**Eviction — corrected after review.** The draft hooked eviction to `endRun`.
That is call-site trust, and it is unsafe: there are 45 `endRun` call sites and
the `runs` status enum includes `paused`, `detached`, `dropped`, and `stopped`
— terminal states that do not all reliably route through a single exit. Any
missed path leaks a Map entry permanently.

Instead: **do not trust call sites.** Evict on a bounded periodic sweep —
drop counter entries whose `run_id` has no `run_steps` row newer than 30
minutes, on the same tick as the stale-span sweeper (§6.2). One sweep, two
jobs, no call-site coupling. An `endRun` hook may be added as an *optimisation*
later, but must never be the only mechanism.

---

## 4. Instrumentation

### 4.1 Single call site

All Phase A writes happen in `invokeTool` (`tool-middleware.ts:417`). No other
file gains tracing code **in Phase A**.

The draft claimed this covered everything. It does not — see §1.2. Phase A
covers the 4 registry adapter sites; Composio requires Phase B, and native CLI
tools are permanently out of scope. This section's scope claim is about *where
code changes*, not about *what gets traced*.

- **Before the retry loop:** `startRunStep(...)` → returns step id, inserts
  `status='running'`, `started_at_ms=Date.now()`.
- **After the loop resolves** (success, exhausted retries, or breaker denial):
  `finishRunStep(id, { status, attempts, retriedInternally, output, error })`.
- `logToolCall` call at line 428 is **untouched**.

**Guard requirement:** both helpers wrap their entire body in `try/catch` and
swallow. This is the hottest path in the system — matching the existing
`logToolCall` contract ("never break tool dispatch"). A span write must never
change a tool's verdict.

**`finally` requirement:** `finishRunStep` must run in a `finally`, not on the
success path. Otherwise a throw between insert and finish leaves a permanent
`status='running'` row. See §6.2.

### 4.2 Redaction — mandatory, both directions

**Corrected after review — the draft's approach was a false defense.**

`input_preview` reuses `redactTracePreview` (`hive-mind.ts:275–279`), which is
correct for the args threat model it was written for ("a user pasted a key into
a prompt").

`output_preview` must **NOT** rely on `redactTracePreview`. That function is a
**6-pattern allowlist of recognizable vendor token shapes** — `sk-`, `ghp_`,
`gho_`, `GOCSPX-`, `xox[baprs]-`, `AIza`, plus `Bearer <token>`. Most broker
secrets actually present in this deployment have **zero** coverage:

- `SHARED_SSH_KEY` — multi-line PEM block, no matching pattern at all
- `SHARED_SSH_UNIVERSAL_PASSWORD` — opaque, no prefix
- `SHARED_GITLAB_PAT` — GitLab uses `glpat-`, not covered
- GitHub fine-grained PATs use `github_pat_`, not `ghp_` — not covered
- ~30 others (`SHOKO_API_KEY`, `VOIDAI_BG_KEY`, `N8N_API_KEY`, `MINIO_*`, …) —
  generic opaque strings, no shape to match

The spec's own motivating example — "a `bash_run` result can echo an injected
broker secret" — is precisely the case shape-matching cannot catch.

**Required mechanism:** `output_preview` uses the **literal-value scrubber**
that already exists for exactly this purpose — `scrubOutput(text, scrubSecrets)`
from `src/broker/scrubber.ts`, already used on the subprocess path at
`providers/claude-cli.ts:327`. It substitutes the *actual resolved secret
values* injected into that call, not guessed patterns. Reuse it; do not
reimplement.

**Caps and ordering:** input 240 chars (matches current behaviour), output 2000.
Truncate **after** scrubbing, never before — truncating first can split a token
across the boundary and leak a fragment that no longer matches.

**Bounded scrub window (perf).** Scrubbing runs synchronously on the hottest
path, so do not scan an unbounded payload — a large `fs_read` result would stall
every other agent's turn for the scan duration. Scrub only the **first 20 KB**
of the stringified output (far larger than any real secret value, so the
truncate-after-scrub safety property still holds inside the window), then apply
the 2000-char cap. Do not fix this by batching the writes — that reintroduces
the `seq` ordering risk for marginal I/O gain.

**Hard exclusion:** any tool in the secret-handling surface (`secrets_*`)
records `output_preview = '(withheld)'` unconditionally. Scrubbing is
defense-in-depth, never the primary control.

---

## 5. API

```
GET /api/runs/:id/steps   → { steps: RunStep[] }        # ordered by seq
GET /api/traces           → { runs: TraceSummary[] }    # list view
```

`GET /api/traces` returns, per run: id, origin, agent name, status,
`started_at`, `duration_ms`, step count, error count, slowest tool.
Filters: `?agent=`, `?status=`, `?tool=`, `?since=`, `limit` (default 100,
hard cap 500).

Do **not** extend `/api/runs/:id` to inline steps — that endpoint is already
consumed elsewhere and a large steps array would bloat every existing caller.

Auth: both routes sit behind the same dashboard token guard as `/api/runs`.
No new auth surface.

---

## 6. UI — 7th tab

`src/dashboard/v2/src/page-observability.jsx` gains:

```jsx
import './page-traces.jsx';
...
{ id: 'traces', label: 'Traces', render: () => <Traces/> },
```

Placed after `health`, before `artifacts`.

**Vite constraint (from the file's own header comment):** `page-traces.jsx`
must be statically imported here and must **NOT** also be registered in
`app.jsx`'s `PAGES` lazy map, or Vite emits the chunk twice.

View: run list (left) → waterfall (right). Each step is a bar positioned by
`started_at_ms - run.started_at_ms`, width `duration_ms`, colour by `status`.
Click expands input/output preview. Errors always visible without expanding.

### 6.1 Zero-state

`run_steps` starts empty and is **not backfilled** — the historical data to
reconstruct durations does not exist. The tab must render an explicit
"tracing began <date>, earlier runs have no spans" state rather than an empty
chart that reads as breakage.

### 6.2 Stale `running` rows

A crash mid-tool leaves `status='running'` with no `ended_at_ms`. The UI must
render these as **"incomplete"**, not as zero-duration or in-flight-forever.
A sweeper marks rows `status='error'`, `error_text='process exited mid-call'`
when `status='running'` and `started_at_ms` is older than 30 minutes — reusing
the existing run-heartbeat sweeper's schedule rather than adding a new timer.
`idx_run_steps_open` exists for exactly this query.

---

## 7. Retention

Spans are high-volume. Without a cap this table outgrows every other table.

- Delete `run_steps` older than **30 days** on the existing nightly maintenance
  pass. Do not add a new cron.
- Deletion is by `started_at_ms` (indexed) in bounded batches, not one
  unbounded `DELETE`, to avoid a long write-lock on the shared SQLite file.

---

## 8. Out of scope

- Backfill of historical spans (impossible — see §6.1).
- LLM-generation spans. `model_spend` already covers cost/token attribution and
  is gaining a `caller` column (`db.ts:811`); duplicating it here would create
  two disagreeing sources of truth for spend.
- Removing the `langfuse` npm package. Sequencing is unchanged and unrelated:
  strip call sites → delete `src/system/langfuse.ts` → drop dependency. Five
  files still import that module; dropping the package first breaks the build.
  The dead code is inert and null-guarded, so there is no urgency.

---

## 9. Acceptance criteria

Rewritten after review — several of the draft's criteria would have passed
while the feature was still broken.

1. A chat turn using ≥3 tools produces ≥3 `run_steps` rows with distinct `seq`,
   non-null `duration_ms`, `status='success'`.
   **1b (coverage honesty — the test that fails today):** the same turn must
   include one `COMPOSIO_*` call and, for an exec-enabled agent, one native
   `Bash`/`Read` call. Phase A is allowed to *not* trace these — but the UI must
   visibly declare them untraced (§1.3). Passing 1 with three vanilla registry
   tools proves nothing and is not sufficient.
2. Two tool calls completing in the same wall-clock second render in correct
   order (the §1.1(4) failure).
3. Split into two assertions — the draft conflated two distinct retry
   mechanisms:
   - **3a:** a failing tool records `status='error'` + `error_text`; a
     boundary-retried tool records `attempts>1`.
   - **3b:** a provider-level internally-retried tool records
     `retried_internally=1`. Note `invokeTool` **breaks out of its own loop** on
     `sawInternalRetry` before incrementing `attempt`, so 3a can pass with 3b's
     column permanently wrong. Must be asserted separately.
4. A tool called with no active run still records a span (`run_id IS NULL`) and
   does not throw.
5. Forcing `startRunStep`/`finishRunStep` to throw does not change any tool's
   return value or break the turn.
6. Redaction, tested against the **real** secret shapes:
   - `secrets_*` tool spans show `output_preview='(withheld)'`.
   - A span whose output contains an **opaque, no-prefix** secret value
     (mirroring `SSH_UNIVERSAL_PASSWORD` or a `glpat-` PAT) shows it scrubbed.
     Testing with a synthetic `sk-…` string is **not** acceptable — that passes
     on pattern-matching alone while every real broker secret leaks.
7. Analytics tab's top-tools chart is byte-identical before and after
   (proves `logToolCall` was not disturbed).
8. Killing the process mid-tool leaves a row that renders "incomplete" and is
   swept to `error` within 30 minutes. **Additionally:** assert the span sweeper
   and the run-heartbeat sweeper fire on the same tick, so the UI can never show
   a `done` run with an `incomplete` step hanging off it.
9. The `seq` counter Map does not grow unboundedly across runs that terminate in
   `paused`/`detached`/`dropped`/`stopped` — i.e. eviction works without
   `endRun` cooperation (§3.2).

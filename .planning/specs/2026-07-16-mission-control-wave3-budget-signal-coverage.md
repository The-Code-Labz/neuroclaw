# Mission Control Wave 3 — Per-Agent Budget Hard-Stops + Item-C Signal-Path Coverage

**Status:** REVIEWED (ASAGI 2026-07-16 — 0 FATAL, 3 MAJOR, 3 MINOR, all folded in). Build-ready with corrected scope.
**Author:** Oracle
**Date:** 2026-07-16
**Depends on:** Wave 1 (goal ancestry, failure classification), Wave 2 (dependency DAG, routines, Item C runaway hard-stop — all LIVE since 01:31 boot 2026-07-16)

---

## Context

Waves 1–2 landed the Mission Control / hive-mind upgrade derived from the Paperclip / Archon / Pi reference repos. Two backlog items remain from that analysis, plus a coverage hole discovered *during* the Item-C interrupt proof:

1. **Per-agent cumulative budget hard-stops** (Paperclip: *"token/cost budget per agent, scoped, with warning thresholds and hard stops; overspend pauses the agent"*). We shipped a **wall-clock** runaway hard-stop (Item C). We do **not** have a **spend** hard-stop.
2. **Item-C signal-path coverage.** The interrupt proof (0.099s kill, verified) only covered the **OpenAI-Agents backbone plane**. Two other planes drop the abort signal — proven live: minimax (Lisa) ran to completion after `stop`; Gemini-via-orchestrate streamed +58KB after `stop`.

This spec covers three items: **F** (budget hard-stop), **G** (Claude-SDK-plane signal), **H** (orchestrate signal). G+H *complete* Item C so the runaway hard-stop we already shipped actually covers every plane — right now it silently does not.

---

## Grounding (verified against disk 2026-07-16)

| Fact | Location | Implication |
|---|---|---|
| `model_spend` — one row per LLM call, cols `agent_id, session_id, input_tokens, output_tokens, cost_usd, compute_points, created_at` | `model-spend.ts:25` `logSpend()` | **Per-agent spend accumulator already EXISTS.** No new logging needed. |
| `spendByProviderAndAgent(hours)` — per-agent rollup already written | `model-spend.ts:215` | Aggregation primitive exists; needs a per-agent-total variant. |
| `checkBudget(sessionId)` — checks session tokens vs `budgetSession` (200k) + global-hourly tokens vs `budgetHour` (1M) | `model-triage.ts:214` | Existing budget guard, but **tier-DOWNGRADE only** (`downgradeTier` high→mid→low), **not** a pause, and **NOT per-agent**. |
| `config.triage.budgetSession/budgetHour` | `config.ts:223-224` | Env pattern `BUDGET_SESSION_TOKENS` / `BUDGET_HOUR_TOKENS` established. |
| Sentinel runaway arm — `RUNAWAY_ENABLED`, `resolveRunawayBudget()`, `stopStream()` interrupt, park-at-`blocked`+`agent_id=null` | `sentinel.ts:68-87` | The **enforcement daemon** — F reuses this exact pattern. |
| `claimNextTaskForAgent` dependency gate (Wave 2 D) | `db.ts` (claim choke point) | The **pause-on-breach** hook — F adds a budget gate beside the dependency `NOT EXISTS`. |
| GATEWAY_PROVIDERS = `claude-gateway, kimi, minimax` route through Claude Agent SDK plane | `alfred.ts:929, 938` | These agents run `chatStreamAnthropic`, **not** the OpenAI backbone → **Item C signal never threaded (Gap G).** |
| `orchestrateMultiAgent()` multi-agent fan-out | `alfred.ts:2300` | Per-sub-turn stream not registered → **not interruptible (Gap H).** |
| Backbone external-abort wire (Item C1), `stopStream`, `registerStream` | `openai-agents-backbone.ts`, `stream-control.ts` | Proven working on backbone plane (0.099s kill). Reused by G/H. |

**Key reframe:** The budget item is **NOT** "build a spend tracker." The tracker (`model_spend`) and a session/global guard (`checkBudget`) already exist. Item F is **"add a per-agent dimension + convert downgrade → pause, gated at claim, default OFF."**

---

## Item F — Per-agent cumulative budget hard-stop

**Goal:** each agent has a rolling-window spend ceiling; on breach the agent is *paused* (stops claiming new work), not just downgraded. Mirrors the wall-clock runaway arm, but on the spend axis.

### F1 — Per-agent spend helper **+ mandatory index**
Add to `model-spend.ts`:
```ts
export function spendForAgentWindow(agentId: string, windowMs: number): SpendTotals
// SELECT SUM(input+output) ... FROM model_spend
// WHERE agent_id = ? AND created_at > datetime('now', ?)   -- rolling window, self-resetting
```
Rolling `created_at >` window means **no cron reset needed** — same self-resetting trick as `spendLastHour`. Unit = **tokens**, not USD (USD depends on `model_catalog` cost coverage which is patchy; tokens is the reliable unit and matches existing `checkBudget`).

**[ASAGI · MAJOR — ships IN F1, not deferred]** `model_spend` (`db.ts:428–441`) has indexes on `session_id` and `created_at DESC` **only — no `agent_id`.** The `WHERE agent_id=? AND created_at>?` query would range-scan the `created_at` index and residual-filter `agent_id` across every agent's rows in the window. Since `claim_next_task` runs for every agent, repeatedly, system-wide, this is a real per-claim cost. F1 **must** ship:
```sql
CREATE INDEX IF NOT EXISTS idx_model_spend_agent_window ON model_spend(agent_id, created_at);
```
This is not optional/deferred: the read cost exists the moment `AGENT_BUDGET_ENABLED=true`, regardless of how conservative the budget number is — "default OFF" does not protect against it. The index is free (new column combo, no conflict with existing indexes).

### F2 — Per-agent budget resolver
New config block, mirroring `resolveRunawayBudget()` exactly:
```
AGENT_BUDGET_ENABLED           = false            # master kill-switch, DEFAULT OFF
AGENT_SPEND_WINDOW_MS          = 18000000         # 5h rolling window (matches provider windows)
AGENT_SPEND_BUDGET_DEFAULT     = 0                # 0 = unlimited (disabled) global default
AGENT_SPEND_BUDGET_<NAME>      = <tokens>         # per-agent override (upper, non-alnum→_)
AGENT_SPEND_WARN_PCT           = 80               # warn threshold
```
Resolution order: `AGENT_SPEND_BUDGET_<NAME>` → `AGENT_SPEND_BUDGET_DEFAULT` → 0 (disabled). A resolved budget of 0 = that agent is exempt. Belt: master `AGENT_BUDGET_ENABLED=false` disables the whole feature regardless.

### F3 — Enforcement (two gates, escalating)
1. **Claim gate (primary, low-risk):** in `claimNextTaskForAgent`, if `AGENT_BUDGET_ENABLED` and the claiming agent's `spendForAgentWindow >= budget`, **skip the claim** (agent picks up no new work until the window rolls off). Sits beside the Wave-2 dependency `NOT EXISTS` gate. This is the safe default — it never interrupts running work, just stops *new* work.
2. **Warn threshold:** at `>= WARN_PCT`, emit a structured `[AGENT BUDGET]` warning + a hive-telemetry row for the dashboard. No behavior change — visibility only. **[ASAGI · MINOR]** `logHive()`'s `action` is a **closed TypeScript union** (`HiveAction`, `hive-mind.ts:30–84`), not a free string — add `agent_budget` to that union (one line, but a compile error if forgotten, not a silent runtime gap). Confirmed nothing currently writes per-agent budget state; adjacent kinds `triage_budget_downgrade` (session/hour) and `sentinel_runaway` (wall-clock) are neither per-agent-spend.
3. **In-flight interrupt (aggressive, separate flag `AGENT_BUDGET_INTERRUPT=false`):** Sentinel pass — if a *running* agent's window spend exceeds budget, `stopStream(session_id)` (reuse the Item-C arm) and park at `blocked`. **DEFAULT OFF within the default-OFF feature** — interrupting mid-generation on spend is the highest-blast-radius lever here and must be opt-in even when budgets are on.

### F4 — Reset
Rolling window (F1) is self-resetting — no cron, no `routine`. An agent paused at hour 5 auto-un-pauses as old `model_spend` rows age out of the window. Document that the window is *rolling*, not *calendar* (so "reset at midnight" expectations don't apply).

**Risk:** F is the one item that can **starve a legitimately busy agent** (e.g. a heavy-RAG specialist mid-project). It ships **DEFAULT OFF** and needs the same log-driven tuning the runaway ceiling got (ASAGI parsed 746 turns for the wall-clock number — the spend ceiling needs an equivalent evidence pass before any non-zero default). **No non-zero default budget ships in this spec.**

---

## Item G — Item-C signal coverage: the `chatStream()` dispatch layer (Gap 1, HIGHEST VALUE)

**[ASAGI] The make-or-break question is ANSWERED, and the premise was subtly wrong — in our favor.**

The Claude SDK does **not** swallow abort. Traced `query()` → `sdk.mjs`: the abort handler `SIGTERM`s the subprocess (+ SIGKILL escalation after 5s), and it's **already proven live** — `claude-cli.ts:185/204/374` uses the exact same `abort.abort()` on absolute/soft/idle timeouts in prod today. So the "self-abort controller + absolute ceiling" contingency is **NOT needed** — dropped from scope (it'd be redundant with `config.claude.timeoutMs`).

**The real bug is narrower and purely structural:** the external signal never arrives at all. `chatStream()`'s dispatch (`alfred.ts:2242–2260`) **drops `signal`** before calling `chatStreamAnthropic` / `chatStreamClaudeCli` / `chatStreamCodexCli` / `chatStreamAntigravityCli` / `chatStreamOpencodeCli` — **none of those function signatures even have a `signal` parameter.** `ClaudeCliOptions` (`claude-cli.ts:44`) has no `signal` field; its `AbortController` is 100% local to `runQuery()`, wired to 3 internal timers only.

**Fix — pure plumbing:** thread `signal?: AbortSignal` through `chatStreamAnthropic → chatStreamClaudeCli → ClaudeCliOptions → runQuery`. Inside `runQuery`:
```ts
if (opts.signal?.aborted) abort.abort();                              // guard already-aborted (real pitfall)
else opts.signal?.addEventListener('abort', () => abort.abort());
```
The already-aborted guard is easy to miss and mandatory — if the stop fires before `runQuery` attaches the listener, the abort is lost.

**[ASAGI · MAJOR — in-scope hole to close explicitly]** `provider === 'claude-interactive'` dispatches through the *same* outer branch (`alfred.ts:2235`) but routes internally (`chatStreamClaudeCli:1241`) to `streamClaudeInteractiveChat` — a tmux-PTY REPL with **zero** AbortSignal support (`providers/claude-interactive.ts`). It never reaches `runQuery`, so G's fix silently won't cover it. **Decision required:** either (a) wire a tmux interrupt (SIGINT / pane-kill against the managed session), or (b) document it as an explicit exclusion. Do NOT let it fall through silently — that's the Wave-1 false-invariant trap. **Recommendation: (b) explicit exclusion for this PR** (tmux interrupt is its own small item), noted in the runaway docs so no one assumes claude-interactive agents are covered.

**[ASAGI · MINOR — expectation-setting]** This plane's interrupt is a subprocess SIGTERM, not a raw-fetch abort. It will land in **low-hundreds-of-ms to low-seconds**, NOT the 0.099s backbone number. Fine for a 30-min runaway ceiling — but the spec must not advertise parity with the backbone latency.

---

## Item H — orchestrateMultiAgent (Gap 2) — **[ASAGI] NOT separate work; folds into G**

**[ASAGI · MAJOR — build-order correction]** The "register a stream per sub-turn" fix I drafted is redundant — that plumbing already exists. `orchestrateMultiAgent(..., signal, ...)` receives the ONE signal object from `registerStream(sessionId)` (parent session, `routes.ts:6334`) and threads it by **object reference** through `runStep()` → `chatStream(ctx, stepSess, ..., signal)` (`alfred.ts:2473`) → `runOpenAiAgentsBackbone({..., signal})` (`alfred.ts:781–792`). So **for any orchestration step landing on the OpenAI backbone, interrupt already works today** — no session-id lookup involved.

The "Gemini +58KB after stop" proof is almost certainly a **gateway-routed** model (LiteLLM `claude-gateway` serving Gemini) hitting the *same* `chatStream()`-drops-`signal` bug as G — **not a separate structural hole.**

**Revised plan:** do NOT build H as its own item. Fix the `chatStream()` dispatch layer once (Item G), then **H becomes a regression test**: reproduce the Gemini/gateway case *through orchestration* and confirm the stop propagates. Collapse G+H into one PR.

---

## [ASAGI · MAJOR] Completeness correction — this does NOT cover "every plane"

The original spec claimed G+H "complete Item C, covering every plane." **False as written** — the identical `signal`-drop bug exists at the same `chatStream()` dispatch (`alfred.ts:2244–2260`) for **three more CLI-subprocess planes**: `codex`, `antigravity`, `opencode` (none of their function signatures take `signal`). These were not called out anywhere in Waves 1–3 and are the same class of bug as G.

**Corrected claim:** Wave 3 completes interrupt coverage for the **backbone + Claude-SDK-gateway** planes. **`codex` / `antigravity` / `opencode` remain OPEN** (same dispatch-layer fix, tracked as **Item I — future**). `claude-interactive` also remains open per the G exclusion above. No "every plane" language ships until those are closed. (This is exactly the Wave-1 false-invariant failure mode — corrected before build, not after.)

---

## Recommended build order (revised per ASAGI)

1. **G first (with H folded in)** — one dispatch-layer fix: thread `signal` through `chatStream()` → `chatStreamAnthropic → chatStreamClaudeCli → ClaudeCliOptions → runQuery` (already-aborted guard mandatory). Then **verify twice**: (a) direct-chat gateway repro, (b) orchestrate-plane gateway repro (that's H — a regression test, not new code). Explicitly exclude `claude-interactive` (documented). **Pure plumbing, moderate risk, closes the largest hole.**
2. **F second** — the new Paperclip capability. F1 ships the composite index. Ships DEFAULT OFF with **no non-zero default**, claim-gate-only (interrupt behind a second flag). Needs an evidence pass (like the 746-turn wall-clock analysis) before any budget is armed. **High leverage, high blast radius → slow rollout.**
3. **Item I (future, out of this PR)** — same dispatch-layer fix extended to `codex` / `antigravity` / `opencode`, + a tmux-SIGINT interrupt for `claude-interactive`. Tracked, not built here.

**Rationale:** finish what Wave 2 started (G makes Item C honest for the backbone + gateway planes) before adding a new axis (F). F without G is also incomplete — a spend-interrupt on a minimax agent wouldn't fire anyway until G threads its signal. H is not separate work; codex/antigravity/opencode are explicitly deferred so the coverage claim stays honest.

---

## Kill-switches (all default to safe)
| Flag | Default | Effect |
|---|---|---|
| `AGENT_BUDGET_ENABLED` | `false` | Master switch for Item F. |
| `AGENT_BUDGET_INTERRUPT` | `false` | In-flight spend interrupt (within F). |
| `AGENT_SPEND_BUDGET_DEFAULT` | `0` | Global per-agent ceiling (0 = unlimited). |
| Item G | n/a | Additive signal threading — inert unless a stop/runaway fires (both already exist). |
| Item H | n/a | Same — additive signal threading. |

---

## Explicit non-goals
- **No USD budgets** — tokens only (USD needs full `model_catalog` cost coverage; out of scope).
- **No non-zero default budget** — F ships with every agent effectively unlimited until an evidence pass sets real numbers.
- **No cron/calendar reset** — rolling window only.
- **No AbortController rewrite of provider SDKs** unless ASAGI's G verification proves the Claude SDK swallows abort (then that becomes a scoped sub-item, not a silent assumption).

---

## Open questions — RESOLVED by ASAGI review
1. **[G — make-or-break] ANSWERED.** Claude SDK does NOT swallow abort (subprocess SIGTERM, proven live in `claude-cli.ts`). Real bug = `signal` dropped at `chatStream()` dispatch; none of the 5 CLI/gateway dispatch functions have a `signal` param. Fix = pure plumbing + already-aborted guard. No self-abort-controller contingency needed.
2. **[F] ANSWERED — MAJOR.** No `agent_id` index on `model_spend`; claim-time query would range-scan. Composite index `(agent_id, created_at)` ships **in F1**, mandatory.
3. **[F] ANSWERED — MINOR.** Rolling window worst case = lumpy boundary re-claim, self-heals every tick, gate only skips new claims (never interrupts in-flight). No correctness risk; defer hysteresis to evidence pass.
4. **[F] ANSWERED — MINOR.** `HiveAction` is a closed union; add `agent_budget` (one line). Nothing writes per-agent budget state today.
5. **[H] ANSWERED.** Orchestrate has per-sub-turn session IDs but they're irrelevant — interrupt is object-reference threading, already works for backbone-plane steps. H's residual gap is identical to G's → folds into G.

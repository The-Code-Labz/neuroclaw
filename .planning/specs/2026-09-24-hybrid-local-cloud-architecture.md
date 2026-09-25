# Hybrid local/cloud architecture: dual-model agents, an escalation router, and the context diet

**Status:** REVIEWED (A.S.A.G.I) — review findings applied 2026-09-25. H0 measured; H1 shipped.
**Author:** Oracle · **Reviewer:** A.S.A.G.I
**Date:** 2026-09-24 · **Revised:** 2026-09-25

### Review outcome — all three findings closed

| # | sev | finding | resolution |
|---|---|---|---|
| A | **FATAL** | §3.2 claimed a drifted turn "produced no usable output," so escalation could blind-retry on cloud. False: `runOnce()` executes every tool call and drift is only evaluated after it returns (backbone:97 vs :117). A re-run duplicates any write/send/spend already performed. | **§3.2a added** — side-effect gate on `result.toolCalls`. Fails closed. |
| B | MAJOR | `mcp` was absent from `DUAL_MODEL_UNSUPPORTED_PROVIDERS`. `chatStreamMcp()` gets the agentRecord and no resolved model; behaviour is "fully owned by the remote process." | **Fixed** `4ef97e16` — added, with tests. |
| C | MAJOR | Migrations rewrite `agents.provider` in raw SQL, bypassing the write guard. gemini→antigravity strands a `local_model` on a plane that discards it. | **Fixed** `4ef97e16` — `reconcileOrphanedLocalModels()` at boot, standalone + unconditional, logs victims. |

Verified and *not* changed: the claude-cli plane (anthropic/kimi/minimax, 68 agents) **does**
call `resolveAgentModel()` (alfred:874-875), so it is correctly listed as supported.
`claude-interactive` branches to tmux at alfred:891 *after* resolution and ignores the result,
so it correctly stays unsupported.
**Origin:** User asked for a "dual hybrid architecture for local and cloud AI" — two models
selectable per agent, with a router that escalates local→cloud when local will struggle and
returns when it won't; heavier reliance on (always-cloud) sub-agents to shed context off the
main model; and a broad efficiency pass so the system runs on "any hardware, small models or
big."

> **Framing correction up front.** The user framed the escalation trigger as *context
> overflow*. Grounding says overflow is real but **secondary**. The dominant local failure is
> **tool-call drift** — the model emits tool-call-shaped *text* with HTTP 200 and an empty
> `tool_calls` array, which the harness reads as "the model chose to answer in prose" and
> ships to the user as a finished answer. A router watching token counts is structurally
> blind to it. Drift must be a first-class trigger, not a footnote.

---

## 1. Ground truth (verified against disk/DB this session — every claim carries an anchor)

### 1.1 What already exists (more than expected)

| thing | anchor | state |
|---|---|---|
| `localllm` provider (llama.cpp) | `src/agent/local-llm-client.ts` | **wired**, deliberately separate from `ollama` |
| provider dispatch switch | `alfred.ts:161-193`, `case 'localllm'` at `:170` | live |
| local health probe | `local-llm-client.ts` → `localLlmHealthy()` | live, 3s timeout on `/health` |
| per-agent model + provider | `db.ts:40` (`agents.model`), `db.ts:757` (`agents.provider`) | live |
| per-agent model **tier** | `db.ts:761` (`agents.model_tier`, default `pinned`) | live |
| main-agent model resolution | `alfred.ts:136` `resolveAgentModel()` | live; honors `pinned\|auto\|low\|mid\|high` |
| tool-drift detector | `src/system/tool-drift-sniffer.ts` → `detectToolCallDrift()` | **exists** |
| tool-ladder pilot harness | `scripts/local-llm/tool-ladder.ts` | **written, NEVER RUN** |
| sub-agent lane | kimi (code) / minimax (prose), native gateways | **already all-cloud** ✅ |
| `model_catalog.context_window` column | `model_catalog` schema | **exists** |

**The user's "sub-agents will always be cloud" requirement is already satisfied.** No work.

### 1.2 The two blockers (both cheap to clear, both hard gates)

**B1 — `model_catalog.context_window` is 100% NULL.**
Verified: **0 of 1,206** chat-capable rows carry a value. The router's primary overflow signal
does not exist as data. You cannot compute "will this turn overflow the local window" without
knowing any model's window.

**B2 — the tool-ladder was never run.**
Its own header states the question that decides feasibility: is local tool-call degradation a
**CLIFF** (fine at 5 tools, collapses at 39 → tool retrieval is the entire fix) or a
**GRADIENT** (mediocre at every count → no retrieval or VRAM saves it, and local is
background-work-only)? **Everything downstream of this is guesswork until the number exists.**

### 1.3 The measured number that drives the context diet

Measured live via `visibleCoreTools()` (`registry.ts:6481`) with a full exec-enabled context:

```
CORE_TOOLS      = 32
ALL_TOOLS       = 361
SCHEMA_BYTES    = 33,206
APPROX_TOKENS   = 8,302      ← on the wire BEFORE system prompt or user message
```

Implication per local window size:

| local `n_ctx` | tool schema cost | headroom left for prompt + history + output |
|---|---|---|
| 4,096 | **203%** | impossible — tools alone are 2× the window |
| 8,192 | **101%** | zero |
| 16,384 | 51% | half gone before the system prompt |
| 32,768 | 25% | workable |
| 131,072 | 6% | non-issue |

**This is the single highest-leverage local optimization** — not history compression. Sending
5 relevant tools instead of 32 reclaims ~7k tokens, which is the difference between "8k model
cannot function" and "8k model can take a turn." It also *directly* reduces drift pressure if
B2 resolves as CLIFF.

### 1.4 The unwired lever that is exactly the predicate we need

`src/utils/token-guard.ts` → `enforceTokenBudget()` has **zero call sites** (re-verified this
session; unchanged for weeks). It already implements per-agent budget resolution
(`AGENT_TOKEN_BUDGET_<NAME>` → `MAX_INPUT_TOKENS` → 300k default) and three truncation
strategies (`throw` / `truncate_oldest` / `truncate_tools`). This is the pre-flight overflow
predicate the router requires. **Build nothing new here — wire what exists.**

### 1.5 Adjacent in-flight work this must not collide with

- **Decomposer** (`.planning/specs/2026-09-23-typed-decision-decomposer.md`): C1 SHIPPED
  (`c7b4acef`), C2 SHIPPED (`09aaa62e`), **C3 open**. Critical context: `decomposeTask()` was
  returning `isComplex:false` for *every* input, so multi-agent fan-out could not trigger at
  all. Sub-agent offload — the mechanism that makes local *return* possible (§3.3) — depends
  on decomposition actually firing. C1/C2 restored that; C3 is the restructure.
- `pickModelAsync()` (`model-triage.ts:347`) has **exactly one caller** (`spawner.ts:168`).
  Main-agent dispatch does **not** flow through it. The router hook for main agents is
  `resolveAgentModel()` (`alfred.ts:136`), **not** triage. Getting this wrong builds a router
  that never fires for the agents it targets.

---

## 2. Goal and non-goals

**Goal.** A per-agent pair — `(local_model, cloud_model)` — with a router that runs local by
default, escalates to cloud on a *measured* struggle signal, and returns to local only after a
genuine context-reduction event. Plus a context diet (tool retrieval) that makes small windows
viable at all.

**Non-goals (explicit, to bound scope):**
- Not replacing cloud-only agents. Dual-model is **opt-in per agent**; single-model stays the default.
- Not routing sub-agents to local. They stay cloud (cheap, and they are the offload target).
- Not a 12-factor weighted scoring router. We have ~14 providers, not 290.
- Not mid-*stream* switching. Switches land on turn boundaries only (§5.3).

---

## 3. Architecture

### 3.1 Schema (Item H1)

Two new nullable columns on `agents`, mirroring the existing `model`/`provider` pair:

```sql
ALTER TABLE agents ADD COLUMN local_model    TEXT;   -- NULL = agent is cloud-only (default)
ALTER TABLE agents ADD COLUMN local_provider TEXT;   -- e.g. 'localllm' | 'ollama'
```

Semantics, chosen so the default path is byte-identical to today:
- `local_model IS NULL` → **single-model agent**, today's behavior exactly. No router, no overhead.
- `local_model IS NOT NULL` → **dual-model agent**. `local_*` is the *preferred* lane;
  existing `model`/`provider` become the **escalation target** (they keep their current
  meaning, which avoids a migration of 74 agent rows).

Agents tab: a second model picker, visible only when a local provider is configured and
`localLlmHealthy()` returns true. No local box → no picker → no way to create a broken pair.

### 3.2 Escalation triggers — ranked by observed danger, not by the user's framing

The router evaluates at **turn start** (pre-flight) and at **turn end** (post-flight).

**Pre-flight (before the request is sent):**

| # | trigger | signal | source |
|---|---|---|---|
| P1 | **projected overflow** | `enforceTokenBudget()` reports the assembled payload exceeds the local model's `context_window` (× safety factor) | §1.4 + B1 |
| P2 | **local box down** | `localLlmHealthy()` false | `local-llm-client.ts` |
| P3 | **tool count above the cliff** | core tool count > measured cliff threshold *and* retrieval cannot get under it | H0 output |

**Post-flight (response received, before it reaches the user):**

| # | trigger | signal | why it outranks overflow |
|---|---|---|---|
| **D1** | **tool-call drift** | `detectToolCallDrift()` positive — HTTP 200, `tool_calls` empty, content is tool-call-shaped | **silent by construction.** Ships broken work as a finished answer. Invisible to any token-based check. |
| D2 | **tool-grammar failure** | HTTP 500 from llama-server | documented in `local-llm-client.ts` header as the loud form — "treat as retry/escalate, not crash" |
| D3 | **empty/degenerate output** | zero-length or pure-whitespace content with no tool call | |
| D4 | **latency ceiling** | wall-clock beyond a per-agent budget | must not double-count with the 25-min runaway governor (§6) |

### 3.2a Escalation execution — [ASAGI · FATAL] side-effect gating

> **The original text of this section was WRONG and would have shipped a
> double-execution bug.** It read: *"re-run the same turn on the cloud model. This is
> a retry, not a continuation — the local attempt produced no usable output by
> definition of the triggers above."* The second clause is false.

**Verified against code (2026-09-25):** `runOpenAiAgentsBackbone()` is a wrapper —
`const result = await runOnce(opts)` at backbone:97, and `checkToolCallDrift(...)` at
backbone:117. `runOnce` executes the **entire** agent loop, every tool call included,
and drift is only evaluated **after it returns**. Internal tool-cap retries recurse
inside `runOnce`, so there is no earlier observation point.

Therefore a drifted turn **may already have written files, sent messages, created
tasks, or spent money.** Drift means *one* assistant message was tool-call-shaped
text; it says nothing about the N real tool calls that executed before it in the same
loop. Blind re-run on cloud re-executes all of them.

**Gate: never auto-retry a turn that did real work.**

| condition | action |
|---|---|
| `result.toolCalls === 0` | **safe to re-run.** No side effects to duplicate. This is the pure-drift case — the model emitted tool-call-shaped prose and nothing else happened. |
| `result.toolCalls > 0` | **do NOT re-run.** Escalate the *next* turn to cloud, surface the drift, and let the cloud model continue from the existing conversation state — it can see what already happened. |

`result.toolCalls` is already returned by the backbone and already threaded into the
sniffer, so the gating signal exists today; no new plumbing is needed.

**Refinement (not required for v1):** `toolCalls > 0` is deliberately conservative —
it blocks re-runs after read-only calls (`fs_read`, `web_search`) that would be
perfectly safe to repeat. A side-effect classification on the tool registry would
recover those. Until that exists, **over-blocking is the correct bias**: a missed
retry costs one cloud turn; a duplicated `fs_write` or `send_document` is a
user-visible incident.

**Non-negotiable:** `toolCalls === 0` must be a *positive* assertion from the result,
never an assumption from an absent/undefined field. If the count is unavailable for
any reason, treat it as `> 0` and refuse the retry. Fail closed.

### 3.3 Return policy — the part that is a one-way ratchet if done naively

**This is the highest-risk design point.** If we escalate because context exceeded the local
window, the context is *still* over the window on the next turn. Flipping straight back
re-overflows immediately, escalates again, and every session degenerates into a flapping
cloud session with extra local latency and two cold caches. Net effect: **cost goes up.**

So "return to local" is **not** a flag flip. It requires a *verified context-reduction event*:

- **R1 — compaction ran.** `compactOpenAi` reduced the assembled payload back under the local
  window (re-measure with the same `enforceTokenBudget()` predicate; do not assume).
- **R2 — sub-agent offload.** Work moved to a cloud sub-agent and only its *summary* returned.
  **This is the mechanism the user intuited, and it is load-bearing, not a side feature** — it
  is the primary way a long session sheds enough context to come home.
- **R3 — session boundary.** New session / cleared history starts local by default.

And regardless of R1–R3:
- **Dwell time.** Minimum N turns on cloud before return is even considered (hysteresis).
- **Drift is stickier than overflow.** If escalation was caused by D1/D2 (a *capability*
  failure, not a *size* failure), shrinking the context does not fix it — the model still
  cannot emit the grammar. Capability-triggered escalation should pin cloud for the remainder
  of the session, or until the tool payload shrinks below the measured cliff.

### 3.4 The context diet (Item H4) — tool retrieval

Replace "send all 32 core tools" with "send the k most relevant + a stable floor set."

- Stable floor (always sent): `respond` and the small set without which a turn cannot complete.
- Retrieved: top-k by relevance to the current turn.
- **Dual-model agents on small windows get retrieval; large-window/cloud agents keep the full
  set** — retrieval that hides a needed tool is a correctness regression, so it applies only
  where the payload genuinely cannot fit.
- We already ship `search_tools`/`get_tool_schema`/`call_tool`, so the escape hatch for a
  tool that wasn't retrieved exists.

Reclaims ~7k tokens of the 8,302 measured in §1.3.

---

## 4. Build items

| item | what | gate |
|---|---|---|
| **H0** | **Measurement prerequisite.** (a) Run `scripts/local-llm/tool-ladder.ts` against the local box → CLIFF vs GRADIENT + the cliff threshold. (b) Backfill `model_catalog.context_window` (OpenRouter returns it; llama-server exposes `n_ctx` on `/props`). | **HARD GATE on everything below.** |
| **H1** | Dual-model schema + Agents-tab picker (§3.1) | after H0 |
| **H2** | Router: pre-flight P1–P3 + post-flight D1–D4 (§3.2), behind a flag, default off | after H1 |
| **H3** | Return policy: R1–R3 + dwell/hysteresis + sticky-capability rule (§3.3) | with H2 (they are one mechanism) |
| **H4** | Tool retrieval for small-window agents (§3.4) | independent of H2; can land first |
| **H5** | Wire `enforceTokenBudget()` as the P1 predicate (§1.4) | prerequisite of H2 |
| **H6** | Decomposer C3 + sub-agent offload as the R2 context-shedding path | after decomposer C3 |
| **H7** | `routeExplain` telemetry — per-turn record of lane chosen, trigger fired, tokens projected vs actual | with H2 (non-negotiable: see §6) |

---

## 5. Risks

**5.1 The router sits in the hot path of every agent turn.** A bug here degrades all 74 agents,
not just local ones. Mitigations: `local_model IS NULL` short-circuits before any router code
runs (so cloud-only agents are untouched by construction); global kill switch; default off.

**5.2 Prompt-cache destruction.** Our stable-prefix cache split (`prompt-builder.ts:550` wires
`buildCachedSystemBlocks`) assumes a stable model. Every switch runs both caches cold. A
flapping router **increases** cost — the exact opposite of the goal. This is why §3.3 dwell
time and hysteresis are mandatory, not polish.

**5.3 No mid-stream switching.** Switches occur at turn boundaries. Mid-stream would require
re-threading the abort/interrupt work (Items C/G/I) into the router, and a partially-streamed
local answer followed by a cloud restart is user-visible garbage.

**5.4 Silent-failure inversion.** If D1 drift detection is wrong in the *permissive*
direction, we ship broken local output as finished answers — strictly worse than today, since
today those agents are mostly cloud. Drift detection must fail **safe** (ambiguous → escalate).
The 0.7s-vs-3h-outage lesson from the CrowdSec pacer applies: a false escalation costs cloud
tokens; a false pass costs correctness.

**5.5 Governor interaction.** D4 (latency) must not double-fire with the armed 25-min
wall-clock runaway hard-stop or the 30-min Sentinel interrupt. The local latency budget must
sit **well below** both, or the runaway governor kills the turn before the router can escalate
it — and the user sees a dead task instead of a cloud answer.

**5.6 Tool-retrieval correctness.** Hiding a needed tool is a silent capability regression.
Scope to small-window agents only; keep the `search_tools` escape hatch.

---

## 6. Non-negotiable: telemetry ships with the router (H7)

We have `model_spend` (what it cost) but **no decision record**. This session's lesson: triage
silently kept picking a dead provider, and the outage classifier logged 423 consecutive
failures as six unrelated 2-minute blips. A router with no `routeExplain` is a system whose
worst failure mode — quiet flapping that doubles cost — is undiagnosable. H7 is not optional.

---

## 7. Open questions for the reviewer

1. ~~**Is the escalation-as-retry model right?**~~ **ANSWERED by review finding A** — a blind
   re-run is unsafe whenever the turn executed tool calls. See §3.2a. The residual question is
   narrower: should a *side-effect-free* drifted turn be salvaged rather than re-run, i.e.
   (hand the partial to cloud as context) rather than discarded? Retry is simpler and I lean
   there, but it doubles latency on every escalation.
2. **Is `resolveAgentModel()` (`alfred.ts:136`) the correct and only hook point** for main
   agents, or are there dispatch paths (claude-cli plane, codex, antigravity, orchestrate
   fan-out) that resolve model/provider independently and would bypass the router entirely?
   Prior art says this codebase has *five* CLI dispatch functions that each dropped an
   `AbortSignal` — I expect a similar fan-out here and would rather find it in review.
3. **Does the sticky-capability rule (§3.3) go far enough?** If a local model drifts once,
   should it be pinned cloud for the session, or demoted for that *agent* until the next
   ladder run?
4. **Should H4 (tool retrieval) ship first, independently?** It has standalone value for cloud
   agents too (8,302 tokens × every turn × 74 agents), and it de-risks H2 by shrinking the
   payload before the router exists.
5. **Does `context_window` need a llama-server-specific path?** `/props` reports the *served*
   `n_ctx`, which is a launch-flag property, not a model property — so the same GGUF has
   different effective windows across restarts. Should the local window be read live per turn
   rather than cached in `model_catalog`?

---

## 8. AUTHOR ADDENDUM — §7 Q2 answered by tracing it myself (predicted fan-out is REAL)

I did not wait for review on this one because it was the make-or-break question and it is
decidable from disk. **My §1.5 claim that `resolveAgentModel()` is "the" hook point is
INCOMPLETE and would have shipped a router that silently never fires for some agents.**

### 8.1 The fan-out, measured

`resolveAgentModel()` has exactly **3** call sites (`alfred.ts:415`, `:864`, `:865`). The
central dispatch (`alfred.ts:1935-1963`) passes **no model at all** to the CLI planes — each
resolves its own:

| plane | model resolution | honors `resolveAgentModel()`? |
|---|---|---|
| `chatStreamOpenAI` (backbone) | `resolveAgentModel()` @ `:415` | ✅ yes |
| `chatStreamAnthropic` → `chatStreamClaudeCli` | `resolveAgentModel()` @ `:864`/`:865` | ✅ yes |
| `chatStreamCodexCli` | `agentRecord?.model` direct, then allowlist-validated → `'gpt-5.5'` (`~:1144`) | ❌ **NO** |
| `chatStreamOpencodeCli` | `agentRecord?.model \|\| 'opencode-latest'` (`~:1281`) | ❌ **NO** |
| `chatStreamAntigravityCli` | `agentRecord?.model \|\| config.antigravity.model` (`~:1398`) | ❌ **NO** |

Three of five planes read `agents.model` **directly**, bypassing the resolver. This is the
exact shape of the Item-I defect (five CLI dispatch functions each silently dropping an
`AbortSignal`) — same file, same class, same cause.

### 8.2 Blast radius (75 agents, live DB)

```
anthropic 49  ✅ hooked (claude-cli plane)
hermes     8  ✅ hooked (OpenAI-compatible)
minimax    7  ✅ hooked (gateway → claude-cli plane)
kimi       4  ✅ hooked (gateway → claude-cli plane)
codex      4  ❌ BYPASSES
litellm    2  ✅ hooked (OpenAI-compatible)
opencode   0  ❌ bypasses (latent — path exists, no active agents)
antigravity 0 ❌ bypasses (latent — path exists, no active agents)
```

**4 of 75 today, plus two latent paths.** Severity: **MAJOR, not FATAL** — the failure is
fail-*safe* in the routing sense (those agents keep running their cloud model exactly as today;
nothing breaks). But it is a **silently-ignored-config** bug: set `local_model` on a codex agent
and you get cloud with no log line saying the local half was discarded. That is precisely the
failure class this session has been cleaning up (`TTS_PROVIDER` read nowhere, `workload_profile`
dead code).

### 8.3 New hard constraint (amends §3.1)

Dual-model must be **restricted to planes that honor the hook**. Concretely:

- **Allowed** to carry `local_model`: providers dispatching via `chatStreamOpenAI` or the
  claude-cli plane (anthropic, hermes, minimax, kimi, litellm, voidai, openrouter, …).
- **Refused**: `codex`, `opencode`, `antigravity`, `claude-interactive`. The Agents tab must not
  offer a local picker for these, and a write must be rejected with a reason — **never accepted
  and ignored.**
- This is defensible on its own merits: those planes are CLI/subscription harnesses (codex runs
  on the ChatGPT subscription), where a local GGUF makes little sense anyway.

**Alternative, if we want universal coverage later:** hoist model resolution *above* the
dispatch switch at `:1935` so every plane receives an already-resolved model, instead of three
planes each re-deriving it. That is the structurally correct fix and it would retire this whole
class of bug — but it touches all five planes in the hot path, so I am **not** proposing it for
the first pass. Flagging it as the right eventual shape.

**Reviewer: please still check whether `orchestrateMultiAgent` (`alfred.ts:1993`) resolves
model/provider independently for its fan-out steps** — I traced the five direct planes but not
the orchestration path, and a bypass there would affect far more than 4 agents.

### 8.4 `orchestrateMultiAgent` — traced, CLEAN (no independent resolution)

`orchestrateMultiAgent` (`alfred.ts:1993`) resolves **no model of its own**. Each fan-out step
calls the central `chatStream()` dispatcher (`~:2043`, `~:2086`), so every step inherits the
hook status of the *target agent's* plane. No separate bypass.

**Net: the bypass surface is exactly the three CLI planes in §8.1 — it does not widen through
orchestration.** The §8.3 constraint (refuse `local_model` on codex/opencode/antigravity/
claude-interactive) is therefore sufficient to close it for the first pass.

---

# H0 MEASUREMENT RESULTS — 2026-09-24 (Oracle, empirical)

**Status: H0 is ANSWERED. Three spec assumptions are REFUTED. Do not build against the
pre-measurement draft above without reading this section.**

All numbers below are live measurements against the LiteLLM fleet
(`https://litellm.neurolearninglabs.com`, HTTP 200), not estimates.

## H0-A — cliff vs gradient: NEITHER. It is a model CAPABILITY THRESHOLD.

Ladder: 1 real tool (`get_weather`) + N-1 realistic padding schemas, `tool_choice:'auto'`,
temperature 0, identical prompt. Outcome classified as native `tool_calls` / tool-shaped
TEXT (drift) / prose.

| model | 1 tool | 5 | 15 | 32 |
|---|---|---|---|---|
| `optimus/qwen3:1.7b`      | OK    | DRIFT | DRIFT | OK    |
| `bumblebee/falcon-h1-3b`  | DRIFT | DRIFT | DRIFT | DRIFT |
| `bumblebee/gemma-3-4b`    | prose | prose | prose | prose |
| `bumblebee/gpt-oss-20b`   | OK    | OK    | OK    | OK    |

**Findings:**

1. **Tool-call capability is a property of the MODEL, not the tool count.**
   `gpt-oss-20b` is perfect at 32 tools. `falcon-h1-3b` fails at **1** tool.
   `gemma-3-4b` is tool-*blind* — it replies "Please provide me with the tool you'd like
   me to use!", i.e. it never perceives the tool array at all.

2. **REFUTES the spec's central hypothesis.** The draft above argues tool retrieval
   (send 5 of 32) is "the entire fix" for local agents. It is not. Cutting 32→5 does not
   help falcon-3b or gemma-4b (both fail at 1), and gpt-oss-20b does not need it.
   Tool retrieval remains justified **on context-budget grounds alone** (8,302 tokens of
   schema for 32 core tools, measured) — but it must NOT be sold as what makes a small
   model agentic. Nothing makes a 4B model agentic.

3. **`qwen3:1.7b` is non-monotonic** (OK→DRIFT→DRIFT→OK). Sub-2B behaviour is
   non-deterministic, so a single probe cannot certify it. Treat "sometimes works" as
   NOT tool-capable.

**Architectural consequence — the router's primary gate changes.**
The draft ranks triggers as (1) drift, (2) context overflow. Both are *runtime* triggers.
The measurement shows the dominant discriminator is **static**: is this local model
tool-capable at all? That is decided ONCE per model, not per turn.

Revised model:
- **Preflight capability probe** classifies a local model `tool_capable | tool_blind | erratic`
  and caches it against the catalog row.
- `tool_blind`/`erratic` locals are **never** given an agentic turn. They are restricted to
  non-agentic work (summarise / extract / classify / rewrite) where no tool call is expected.
- Only `tool_capable` locals enter the dual-model escalation path at all.
- Runtime drift/overflow triggers remain, as a second line — capability can regress with a
  chat-template or quant change.

## H0-B — `context_window` prerequisite is CANCELLED (data already exists)

The draft states the router has no overflow signal because
`model_catalog.context_window` is 100% NULL (verified: 2100/2100 NULL, every provider).

That is true of the **column** and irrelevant to the **router**.
`resolveContextWindow()` (`src/memory/context-compactor.ts`) is a live, curated,
longest-prefix-match table with per-entry provenance and explicit overshoot/undershoot
safety reasoning. Measured against the live roster: **73 of 74 active agents resolve.**

It is already the single source of truth for two consumers (the compactor and the
claude-cli gateway lane), and its own docstring exists specifically to prevent
"a second, drifting copy".

**Decision: the router MUST call `resolveContextWindow()`. Do NOT populate or read
`model_catalog.context_window`** — that would create the exact drift the existing design
warns against. Backfilling the column is removed from the prerequisites.

Residual gap is narrow and is the real work item: small/local ids are absent from the map.
Unresolved today: `litellm/bumblebee/gemma-3-4b` (1 active agent, `demo`), and
`gemma4:31b-cloud` (the configured `OLLAMA_MODEL`). Add local entries; keep `fallback=0`
= "unknown, do not assert a window", which is the correct fail-safe for the router.

## H0-C — every local tool-control flag is DEAD (4 switches, 0 consumers)

| flag | defined | consumers |
|---|---|---|
| `LOCAL_LLM_TOOLS_ENABLED`      | config.ts:957  | **0** |
| `OLLAMA_TOOLS_ENABLED`         | config.ts:968  | **0** |
| `LITELLM_TOOLS_ENABLED`        | config.ts:1426 | **0** |
| `LITELLM_TEXT_TOOLS_ENABLED`   | config.ts:1427 | **0** |

`.env` currently sets `LITELLM_TOOLS_ENABLED=false` and `LITELLM_TEXT_TOOLS_ENABLED=true`.
**Neither has any effect.** LiteLLM agents are still sent the full core tool array.
The "text tools" fallback implied by that flag was never built.

This matters beyond hygiene: the draft assumes working local tool controls exist to build
the capability gate on top of. They do not — the gate is net-new, and these four flags are
its natural interface. Wire them or delete them; leaving them is a config trap of the same
class as `TTS_PROVIDER` (set in `.env`, read nowhere).

## H0-D — drift detection is unwired AND has a real false-negative

`detectToolCallDrift()` (`src/system/tool-drift-sniffer.ts`) has **zero call sites**.
Its own docstring: *"It is invisible by construction… the cost of being wrong is silent
corruption. Keep it on even when confident."* It is never called. The guard for the most
dangerous local failure mode is dead code.

Tested against the REAL outputs captured in H0-A:

| source | text | detected |
|---|---|---|
| qwen3:1.7b   | `{ "name": "get_weather", "arguments": {...} }`        | **true** (`bare_json_call`) |
| falcon-h1-3b | `{'arguments': {'city':'Paris'}, 'name':'get_weather'}` | **FALSE — MISSED** |
| gemma-3-4b   | prose, no call attempted                               | false (correct — not drift) |
| clean prose  | normal answer                                          | false (correct) |

`bare_json_call` requires `name|function` to appear **before** `arguments|parameters`.
Falcon emits the keys in the reverse order, so it slips through. Fix is order-independent
matching. Note gemma's tool-blindness is a *distinct* failure that drift detection cannot
see by design (no call was attempted) — it is only catchable by the preflight probe in H0-A.

## H0-E — no local llama.cpp host; use LiteLLM as the measurement fleet

`LOCAL_LLM_BASE_URL` is unset (0 keys in `.env`); the `localllm` provider defaults to
`http://localhost:8080/v1`, which is **unreachable** (connect fails). The configured
`OLLAMA_BASE_URL` returns **404** on both `/api/tags` and `/v1/chat/completions`.

The only live small-model lane is **LiteLLM** (200 OK), hosts `bumblebee` + `optimus`,
serving a usable size ladder: `qwen3:1.7b`, `falcon-h1-3b`, `gemma-3-4b`, `qwen-base`,
`qwen-abliterated`, `gpt-oss-20b`.

Consequence: the dual-model feature cannot be validated end-to-end on the `localllm`
provider today. Build and test against `litellm`; treat `localllm` as untested until a
host exists.

## Revised prerequisite list

- ~~Backfill `model_catalog.context_window`~~ — **cancelled** (H0-B). Replace with: add
  local-model ids to `MODEL_CTX_WINDOWS`.
- ~~Run the tool ladder~~ — **done** (H0-A).
- **NEW (blocking):** preflight capability probe + `tool_capable|tool_blind|erratic`
  classification, cached per model.
- **NEW (blocking, safety):** wire `detectToolCallDrift()` into the response path and fix
  the key-order false negative. Shipping dual-model without this means silent corruption
  on exactly the models the feature targets.
- **NEW:** wire or delete the four dead tool flags (H0-C).

---

## H0b — SAFETY ITEMS BUILT (2026-09-24, commits `8427822d` + `5f89c537`)

Built ahead of the router, per the standing rule that the detector for a silent
failure must exist before the feature that can cause it. tsc clean, 26/26 unit,
3/3 live. Under ASAGI review.

### Shipped
1. **Drift regex key-order fix.** `DRIFT_PATTERNS` required `name` BEFORE
   `arguments`; falcon-h1-3b emits `arguments` first and was slipping through
   **undetected**. Added `*_rev` variants (fenced + bare) and bounded the
   inter-key distance to `{0,400}` so two unrelated JSON blobs in one reply
   cannot be stitched into a false positive.
2. **`checkToolCallDrift()` wired** at `finalizeBackboneTurn()` (alfred.ts) —
   the single turn-finalization choke point both backbone call sites pass
   through. Detection + telemetry ONLY; escalation waits on the router.
3. **`src/system/tool-capability-probe.ts`** — preflight probe returning
   `native | drift | blind | unknown`, TTL-cached, with `isSafeForAgenticTurn()`
   that returns true ONLY for `native`. `unknown` is refused, never assumed.

### Live validation (real LiteLLM fleet)
| model | expected | probe | evidence |
|---|---|---|---|
| bumblebee/gpt-oss-20b | native | **native** | 10.4s |
| bumblebee/falcon-h1-3b | drift | **drift** | pattern `bare_json_call_rev`, 28.9s |
| bumblebee/gemma-3-4b | blind | **blind** | *"Please provide me with the tool you'd like me to use!"*, 23.1s |

3/3 agree, 0 disagree. **The regex fix is load-bearing for the probe's
correctness**: pre-fix, falcon classified as `blind` — the WRONG remediation
(blind ⇒ never send tools; drift ⇒ tools are seen but mis-emitted).

Probe timeout default raised **30s → 90s**: an earlier 30s run timed out BOTH
small models on a warm box, and a timeout yields `unknown`, which the gate
refuses — so a tight ceiling silently makes capable models look unusable.

---

## CORRECTIONS TO THIS SPEC (found while grounding, 2026-09-24)

Four claims above are wrong. Recorded rather than silently edited.

**C1 — "the legacy text-tool loop" does not exist.** Retired in **Phase 4.3**
(alfred.ts ~488). Every OpenAI-compatible provider now runs on the Agents SDK
backbone; the fall-through is an *error path* that logs and returns a message,
not a working harness. `dispatchOpenAiTool` is still imported but has **zero
call sites**. Consequence: there is no text-tool fallback for a local model that
can't emit native calls — the `blind` verdict has nowhere to degrade to, which
makes the preflight gate more important, not less.

**C2 — tool retrieval does NOT reduce the backbone wire payload.** It is built
and wired (`buildRetrievedOpenAiTools`, alfred.ts:350) but its output feeds the
**prompt builder**, while the backbone independently builds the real request
tools via `buildAgentsSdkTools` (openai-agents-backbone.ts:280) with no
retrieval. So the ~8.3k tokens of schema still ship on every backbone turn.
Retrieval is also **dark-launched** (`TOOL_RETRIEVAL_ENABLED` unset). The
context-budget win is therefore *available but not realised* — and closing it
means wiring retrieval into the backbone tool build, not flipping a flag.

**C3 — the local substrate is UNTRACKED WIP, not shipped code.**
`src/agent/local-llm-client.ts`, `src/system/tool-retrieval.ts` and (before this
commit) `src/system/tool-drift-sniffer.ts` are/were untracked new files, plus
uncommitted alfred.ts changes adding the `localllm` provider case. I described
these as "already wired"; they are **in flight and unprotected** — this tree has
destroyed uncommitted work more than once. I committed the sniffer (my change
lives inside it); the rest are another agent's and were left alone.

**C4 — tool retrieval is not a capability fix.** The spec argued narrowing
32 tools → 5 was "the entire fix" for local agents. The measurement refutes it:
falcon and gemma fail at **one** tool, and gpt-oss-20b is fine at 32. Retrieval
remains worth doing on context-budget grounds only.

### Revised gate before the router
1. ~~drift detector wired + key-order fixed~~ — **DONE**
2. ~~preflight capability probe~~ — **DONE** (validated live)
3. ASAGI review of both — **IN FLIGHT**
4. Then: dual-model schema, escalation policy w/ hysteresis, return-to-local
   requiring a real context-reduction event.

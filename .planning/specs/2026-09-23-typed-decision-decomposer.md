# Typed-decision decomposer: repair the reasoning-block outage, then restructure

**Status:** DRAFT — awaiting A.S.A.G.I review
**Author:** Oracle
**Date:** 2026-09-23
**Origin:** User asked whether to adopt Jev (TypeSafe AI) as a decision layer. Verdict was
*lift the pattern, don't vendor the engine* — the typed decision-graph shape is worth having
on the model we already pay for. Grounding that claim uncovered a live outage.

---

## 1. Problem — multi-agent orchestration is silently disabled system-wide

`decomposeTask()` is the single gate between "Alfred answers directly" and "Alfred fans out
to specialists" (`alfred.ts:2028` → guard at `:2041`, `if (!decomp.isComplex || decomp.steps.length < 2)`).

**It currently returns `isComplex: false` for every input.** Reproduced live against the real
function with the real 74-agent roster:

| input | result | latency | path taken |
|---|---|---|---|
| `"hi"` | `isComplex:false` steps=0 | 724 ms | **"Recovered from truncated JSON"** |
| `"Research competitors, write a launch blog post, and design a logo for it."` | `isComplex:false` steps=0 | **8,626 ms** | "Second-chance complexity check" |
| `"Build a REST API, write the docs, create a marketing video, and design the landing page."` | `isComplex:false` steps=0 | **14,228 ms** | "Second-chance complexity check" |

Three properties, all bad:

1. **Always false.** 3/3, including a 4-distinct-specialist request. Multi-agent
   orchestration cannot trigger.
2. **Latency scales with genuine complexity** — 724 ms → 8.6 s → 14.2 s to reach the *wrong*
   answer. The more the request needs decomposing, the longer it takes to refuse.
3. **The fallback chain is the normal path.** Even `"hi"` resolves via
   `Recovered from truncated JSON`. The designed-for-exception path runs 100% of the time,
   costing up to **3 LLM calls** per invocation (main → wide re-decompose at 2× budget →
   second-chance retry), each carrying ~5 k input tokens.

The model is not wrong — the harness discards its correct answer. From the live log, the
raw text the harness threw away:

```
"<think>\nThe user is asking for three distinct tasks:\n1. Research the market for AI dashboards - this"
```

It identified three distinct tasks and the pipeline still returned `isComplex: false`.

---

## 2. Root cause — `<think>` contamination meets a prefix-match predicate

`config.subAgent.minimax.model = MiniMax-M3` is a **hybrid reasoning model**. It emits a
`<think>…</think>` preamble before its answer. Verified live:

```
max_tokens=6   finish=length  content="<think>\nThe user is asking whether\n</think>\n\n"
```

Nothing in `decomposer.ts` strips it (`grep '<think'` → **0 hits**). Two independent
failures follow:

**2a. Main path — JSON.parse always fails.**
`attemptDecompose()` strips markdown fences only:
```ts
const clean = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
try { return { raw: clean, parsed: JSON.parse(clean) } } catch { … }
```
A `<think>`-prefixed body never parses. Control flow therefore *always* enters recovery.
`tryRecoverPartialDecomposition()` regex-matches `"isComplex"\s*:\s*(true|false)` anywhere in
the raw text, which is why simple inputs still resolve — the recovery path is load-bearing,
not exceptional.

**2b. Second-chance retry — structurally incapable of returning `true`.**
```ts
const answer = (response.choices[0]?.message?.content ?? '').trim().toLowerCase();
return answer.startsWith('yes');
```
The content *begins with* `<think>`. `startsWith('yes')` can never be true. Verified at two
budgets — this is **not** a token-budget problem:

```
max_tokens=32   finish=length  startsWithYes=false  content="<think>\nThe user is asking me to classify…"
max_tokens=512  finish=stop    startsWithYes=false  content="<think>\nThe user is asking me to classify…"
```

`retryComplexityCheck()` is a hardcoded `false` wearing an LLM call's clothing. Because it is
the **last** link in the fallback chain, and because 2a guarantees the chain is always
entered, the whole decomposer inherits that constant.

**Secondary cost defect (independent of the bug):** every call ships the full agent roster —
**74 agents, 19,828 chars, ≈4,957 tokens** — including for `"hi"`. The complexity question
does not need the roster at all; only step-assignment does.

---

## 3. Blast radius — systemic, and already a drift pattern

`<think>` contamination affects every consumer that parses MiniMax output. Two files solved
it locally; four did not, and **no central sanitizer exists**.

| consumer | `JSON.parse` sites | strips `<think>` |
|---|---|---|
| `system/doc-notebooks.ts` | 1 | ✅ (`:442`, `:444`) |
| `agent/sub-agent-runner.ts` | — | ✅ (`:469`) |
| **`system/decomposer.ts`** | 3 | ❌ **proven broken** |
| **`system/skill-forge.ts`** | 3 | ❌ unverified |
| **`memory/dream-cycle.ts`** | 2 | ❌ unverified |
| **`system/review-service.ts`** | 1 | ❌ unverified |

This is the same "fixed in N places, missed in M" shape as the historical `logToolCall`
gap at `http-mcp` and the Venice `MODEL_PROVIDERS` omission. Local patches do not generalise.

**Prior art — same bug class, today.** `b456998d` (Felicity, 2026-09-23) fixed hybrid-reasoning
`<think>` preambles for Ollama heartbeats. Her load-bearing finding constrains this design:

> *"Ollama's OpenAI-compat `/v1/chat/completions` shim silently ignores `think:false`
> (verified live)"*

A **request-side** suppression flag is not trustworthy through an OpenAI-compat shim. Her fix
was to bypass the shim — not an option for MiniMax, whose API we do not control. Therefore
**response-side stripping is the only robust mechanism available here.** (See Q1.)

---

## 4. Non-goal — why not Jev

Jev (TypeSafe AI "System One", launched 2026-09-15) returns typed probabilistic decisions
instead of text. Rejected as a dependency:

- Waitlist-only, no weights/paper/independent benchmark, 8 days old.
- Headline "193×/444×" compares against whichever baseline maximises the ratio; against
  Terra — the peer TypeSafe itself names — it is ~25×/~76×.
- "Accuracy" = agreement with two other models, no human ground truth. On invoice extraction
  Jev scores 61.8% vs Sol 79.1%.
- "Calibrated" is asserted, never demonstrated (no calibration curves, no Brier scores);
  their docs say *"test with your own data."*
- It would put a third party in the hot path of **every message** on a box holding broker
  secrets and a private monorepo.

**What we keep is their reproducible finding:** every model in their own eval scored higher,
cheaper *and* faster when a policy was split into small typed questions rather than one large
prompt (Haiku 4.5: 18.1% → 53.6%). That is a prompt-architecture result, valid on the model we
already run.

**Honest limit — no calibrated confidence.** The Jev pitch rests on probabilities. Verified
live: our MiniMax lane **silently ignores `logprobs`/`top_logprobs`** — the parameter is
accepted without error and the response carries `logprobs: absent`. So this spec delivers the
*decomposition* benefit, **not** the *calibration* benefit. No component may emit or depend on
a confidence score. Where the earlier verbal recommendation floated a logprobs-prefill trick,
that is withdrawn — it does not work on this lane.

---

## 5. Design

Three components. **C1 is the outage fix and ships independently of C2/C3.**

### C1 (P0) — central reasoning-block sanitizer

New pure leaf `src/system/reasoning-strip.ts`:

```ts
export function stripReasoningBlocks(text: string): string
```

- Removes balanced `<think>…</think>` and `<thinking>…</thinking>` (case-insensitive, multiline).
- Removes a **dangling open** block with no closing tag — the `finish=length` truncation case,
  which is exactly what the 32-token retry produced. Existing local strippers only handle the
  balanced form.
- Removes orphan `</think>` closers.
- Idempotent; returns input unchanged when no markers present (zero cost for non-reasoning models).

Applied in `decomposer.ts` to **both** the main `attemptDecompose()` cleaner and
`retryComplexityCheck()`. `skill-forge` / `dream-cycle` / `review-service` are **verified
first, then routed** (§6) — they are listed as at-risk, not assumed broken.

### C2 (P1) — typed decision graph

Replace the single 1500-token JSON generation with two staged, narrow questions.

**Stage 1 — complexity gate.** Input: the user message **only**. No agent roster.
Output: one token from a closed set.

- Saves ≈4,957 input tokens on every call, including the common simple case.
- Answer read by **extraction, not prefix** — scan the sanitized body for the first
  `\b(yes|no)\b`. Never `startsWith`. This is the specific defect from 2b and must not recur.
- On ambiguity → fail **open** to `isComplex: false` (preserves today's conservative
  single-agent behaviour; see R2).

**Stage 2 — plan generation.** Runs **only** when Stage 1 says yes. Carries the roster and
produces the step plan, as today. The expensive path is now paid only when it is warranted —
the inverse of the current latency profile.

### C3 (P2) — retire the compensating fallbacks

Once C1 lands, `JSON.parse` succeeds on the main path. The wide re-decompose and the
second-chance retry exist **solely** to compensate for 2a/2b. Deleting them removes up to
2 LLM calls per invocation.

**Sequenced last, and gated on telemetry (§6).** Deleting a safety net on the same change
that repairs the thing it compensated for is how a silent regression ships. `metric` counters
already exist (`decomposer.parse_failure.*`); C3 requires them to read ~0 across a real
sample before removal.

---

## 6. Verification

**Every new test must be run against pristine `HEAD` first and shown to fail.** A test that
passes before the fix is not testing the fix.

**C1**
1. Unit: balanced / dangling-open / orphan-close / nested / absent-markers / idempotence.
2. Unit: extraction predicate returns `true` for `"<think>…</think>\nyes"` — the exact 2b case.
3. Live: `decomposeTask()` on the 3-specialist fixture → `isComplex: true`, **1** LLM call,
   and `decomposer.parse_failure.*` counters at zero.
4. Live: `"hi"` → `isComplex: false` via the **main** path (not "Recovered from truncated JSON").
5. **Audit before routing** — run each of `skill-forge`, `dream-cycle`, `review-service`
   through its real path and record whether output is contaminated. Fix what is, leave what
   is not, and state the result rather than assuming.

**C2**
6. Stage 1 prompt carries **no** agent names (assert roster absent from the payload).
7. Simple input → Stage 2 never invoked (call count = 1).
8. Complex input → Stage 2 invoked, steps ≥ 2, every `agent` resolves to a live agent name.
9. Latency: complex-path total < today's 8.6 s; simple-path < today's 724 ms.

**C3**
10. Removal gated on parse-failure counters ≈ 0 over a real sample.
11. No-regression: a deliberately malformed Stage-2 response still degrades to
    `isComplex:false` rather than throwing into `alfred.ts:2041`.

---

## 7. Risks

- **R1 — the fix re-enables fan-out.** `isComplex:true` has been unreachable; repairing it
  restores Alfred's multi-agent path, which in July manifested as *"spamming other agents"*
  and slow replies (spec `2026-07-15-decomposer-router-durable-fix.md`). That spec's
  over-decomposition guards are in the prompt, but they have **never been exercised** against
  a working `isComplex`. Treat first live multi-agent runs as unproven. This is the single
  largest behavioural risk and argues for landing C1 *observably* rather than quietly.
- **R2 — fail-open direction.** Ambiguous Stage 1 → `false` keeps today's behaviour and
  cannot storm agents. The cost is a missed decomposition, which is recoverable; the
  alternative risks an unintended fan-out.
- **R3 — over-stripping.** If any consumer legitimately wants reasoning text, a central strip
  removes it. Mitigated by applying at the **consumer** boundary, not inside
  `bgChatCompletion` (see Q1).
- **R4 — model swap.** The design must not hardcode MiniMax specifics; `stripReasoningBlocks`
  is a no-op for non-reasoning models, so it stays correct across provider changes.
- **R5 — tree churn.** 67 dirty files from other agents, including `alfred.ts`, `config.ts`,
  `db.ts`. `decomposer.ts` is currently clean. Stage surgically; commit as soon as it compiles.

---

## 8. Open questions for review

- **Q1 — where does the strip belong?** Consumer-side (explicit, no blast radius, but 4+
  call sites and re-drift risk — the exact pattern in §3) **or** centrally in
  `bgChatCompletion` (DRY, cannot drift, but silently rewrites every background response
  including consumers that may want reasoning). Felicity's finding rules out the request-side
  option. My lean is **consumer-side for C1** (minimal blast radius on an outage fix) with a
  shared helper so the logic cannot diverge — but I want this challenged.
- **Q2 — is C2 justified once C1 lands?** C1 alone restores correctness. C2 buys ~5 k input
  tokens/call and a better latency profile. Is that worth touching the fan-out gate a second
  time given R1, or should C2 wait until C1 has soaked?
- **Q3 — should the code's citation of a non-existent spec be resolved?** `decomposer.ts:15`
  and `:54` cite `specs/decomposer-json-truncation-fix.md`, which **does not exist in the
  tree** (`find` → no results). The fallbacks those comments justify are the ones C3 deletes.
- **Q4 — does the 30 s dedup cache mask the bug in production?** Cache key is message + agent
  ids. Repeated identical messages would return a cached `false` without re-running, which may
  explain why an always-false decomposer has not been obviously noticed.
- **Q5 — telemetry threshold for C3.** What sample size / window is sufficient to call the
  parse-failure counters "≈0" and justify deleting the fallbacks?

---

## 9. Out of scope

- Adopting Jev or any third-party decision layer (§4).
- The other four Jev axes (turn-complete, direct-address, vault-has-it, stakes). Turn-complete
  and direct-address are **deterministic** on Discord (mentions, reply-to, channel routes) and
  should never be a model call. **Stakes must not become probabilistic** — destructiveness is
  a static property of a tool, knowable at registry time with certainty; the correct fix is a
  `destructive: true` flag on `ToolDef` plus Jarvis's in-flight approval-bridge work, not a
  classifier. Given this session's incident history, a probabilistic gate on irreversible
  actions is an anti-goal.
- Changing the `isComplex && steps ≥ 2` threshold itself (`alfred.ts:2041`).

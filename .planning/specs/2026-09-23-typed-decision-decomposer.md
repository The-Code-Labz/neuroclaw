# Typed-decision decomposer: repair the reasoning-block outage, then restructure

**Status:** C1 SHIPPED (`c7b4acef`) · C2 SHIPPED (`09aaa62e`) — C3 open. REVISED v2 — A.S.A.G.I-reviewed, build-ready. All claims independently re-verified
by the reviewer; 6 corrections folded in, including one that **overrules the author's
recommendation** and one that **raises severity from a latency bug to a live safety-gate
degradation**.
**Author:** Oracle · **Reviewer:** A.S.A.G.I
**Date:** 2026-09-23
**Origin:** User asked whether to adopt Jev (TypeSafe AI) as a decision layer. Verdict was
*lift the pattern, don't vendor the engine* — the typed decision-graph shape is worth having
on the model we already pay for. Grounding that claim uncovered a live outage.

> **v2 headline change.** This is not one broken function. **Three** consumers are
> structurally disabled by the same root cause, and one of them is the **tier-1 code-review
> safety gate, which is currently failing OPEN** — i.e. rubber-stamping. That reorders the
> priority: C1 is no longer "unstick the decomposer," it is "restore a safety gate."

---

## 1. Problem — one root cause, three structurally disabled consumers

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

## 3. Blast radius — three confirmed victims, one of them a safety gate

`<think>` contamination affects every consumer that parses MiniMax output. Two files solved
it locally; the rest did not, and **no central sanitizer exists**.

| consumer | `JSON.parse` | strips `<think>` | status |
|---|---|---|---|
| `system/doc-notebooks.ts` | 1 | ✅ `stripReasoningTags()` `:437` | protected (gap: dangling-open) |
| `agent/sub-agent-runner.ts` | — | ✅ `:469` | protected (gap: dangling-open) |
| **`system/decomposer.ts` — `decomposeTask`** | 2 | ❌ | 🔴 **`isComplex` always false** (§1) |
| **`system/decomposer.ts` — `evaluateSpawn`** | 1 | ❌ | 🔴 **`shouldSpawn` always false** |
| **`system/review-service.ts` — tier1** | 1 | ❌ | 🔴 **fails OPEN — rubber-stamping** |
| `system/skill-forge.ts` | 3 | ❌ | ⚠️ unverified |
| `memory/dream-cycle.ts` | 2 | ❌ | ⚠️ unverified |

**V2 — `evaluateSpawn` (`decomposer.ts:340`).** Same shape as 2a, worse budget:
`max_tokens: 100` with fence-only cleaning, then a bare `JSON.parse(cleaned)`. A `<think>`
preamble alone exceeds 100 tokens, so the parse always throws into
`catch → { shouldSpawn: false }`. **Sub-agent spawning is structurally disabled too.**

**V3 — `review-service.ts` tier1 — the severe one.** `safeParse()` (`:259`) strips markdown
fences but not `<think>` → returns `{}` → the ungradable-response guard (`:283`) throws
*"no boolean `passed` field — treating as fail-open"* → `failOpen()` (`:90`) returns a **pass**.

Confirmed live, not inferred:
```
REVIEW_ENABLED=true
TIER1_CODE=MiniMax-M3      TIER1_CODE_IS_MINIMAX=true
TIER1_NONCODE=MiniMax-M3   TIER1_NONCODE_IS_MINIMAX=true
```
Both tier-1 models are MiniMax-M3 and both take the `preferMinimax` branch (`:176`).
**Tier-1 code review is passing everything right now.** Unlike the decomposer (which fails
toward *less* action, i.e. safely), this one fails toward *approval*.

Note the irony: review-service already passes `response_format: { type: 'json_object' }` as a
structured-output guard — and that parameter is **silently ignored on this lane** (§4). The
guard that should have prevented this does nothing.

This is the same "fixed in N places, missed in M" shape as the historical `logToolCall`
gap at `http-mcp` and the Venice `MODEL_PROVIDERS` omission — except here it is not a
hypothesis: **two sites independently reinvented the same fix and the rest never got it.**
That is the empirical argument for a choke point over a shared helper (§8 Q1).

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
live: our MiniMax lane **silently ignores `logprobs`/`top_logprobs`** — accepted without error,
and A.S.A.G.I confirmed it harder than I did: `'logprobs' in response.choices[0]` → **`false`**.
The key is not present at all, not even as `null`. So this spec delivers the *decomposition*
benefit, **not** the *calibration* benefit. No component may emit or depend on a confidence
score. The logprobs-prefill trick floated verbally earlier is **withdrawn** — it does not work
on this lane.

**New in v2 — `response_format` is also silently ignored.** A.S.A.G.I fed the lane
`response_format: { type: 'json_object' }` and still got a `<think>` preamble. This matters
beyond Jev: it is exactly the guard `review-service.ts:169` already relies on (§3, V3), which
means **the structured-output safety net on this lane is decorative**. Nothing may be designed
around provider-side output constraints here — sanitize + extract is the only reliable path.

---

## 5. Design

Three components. **C1 is the outage fix and ships independently of C2/C3.**

### C1 (P0) — sanitize at the `bgChatCompletion` choke point

**Revised in v2.** The draft proposed a new module applied consumer-side. A.S.A.G.I overruled
both halves, and the evidence supports it:

**1. Extract, don't rewrite.** `doc-notebooks.ts:437` already exports `stripReasoningTags()`,
which handles strictly more than the proposed function: `<think>`, `<reasoning>`,
`<thinking>`, `<antThinking>`, tags **with attributes**, code-fenced `thinking`/`reasoning`
blocks, and special delimiter tokens (`<|begin_of_thought|>`, `<|start_header_id|>reasoning`),
looping until stable. Writing a weaker replacement beside it would be a third divergent copy.

→ Move it to a neutral leaf (`src/utils/reasoning-strip.ts`), **add the two missing cases** —
**dangling-open** (`<think>` with no closer, the `finish=length` truncation shape) and
**orphan-close** — and have `doc-notebooks.ts` and `sub-agent-runner.ts` import the shared
version. Both currently share the dangling-open gap.

**2. Apply centrally, not per-consumer.** My draft leaned consumer-side to limit blast radius.
A.S.A.G.I's counter is empirical rather than theoretical: *"consumer-side + shared helper has
already failed to prevent drift in this codebase — it is not a hypothetical risk, it is the
present state."* Two of the sites reinvented the fix; the rest never got it. A choke point
structurally cannot drift again, and is less work than patching 4+ call sites.

→ Sanitize the assistant message inside **`bgChatCompletion()`** (`openai-client.ts:137`).
Idempotent and a no-op when no markers are present, so non-reasoning models are unaffected.

**Scope of the choke point — stated honestly.** `bgChatCompletion` covers the background
plane: **14 consumers**. It is *not* universal — two callers construct clients directly and
bypass it:

| bypass | status |
|---|---|
| `agent/sub-agent-runner.ts:89` | already strips locally (`:469`) — covered |
| `skills/canvas/engine.ts:159` | **not covered, unverified** — see §6.5 |

So "cannot drift again" is true *for the background plane*, and the spec must not overclaim
beyond it. Canvas is audited separately rather than assumed.

**`decomposer.ts` still needs its own change** beyond the strip: the
`answer.startsWith('yes')` predicate (2b) must become an **extraction** (§C2), because a
sanitized-but-verbose answer (`"Yes, this needs multiple agents"` → fine; `"Based on the
above, yes"` → still fails `startsWith`) is not repaired by stripping alone.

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
5. **Audit, don't assume** — run `skill-forge`, `dream-cycle`, and the **`canvas/engine.ts`
   bypass** (§5/C1) through their real paths; record contamination and state results rather
   than presuming breakage.
6. **V2 — `evaluateSpawn`:** a spawn-worthy input returns `shouldSpawn:true` (today: always
   `false`). Note its `max_tokens:100` may also need raising — verify the budget is sufficient
   *after* stripping, since 100 tokens was only ever enough for the answer, never the preamble.
7. **V3 — `review-service` tier1 (highest priority):** feed a deliberately **bad** diff and
   assert the verdict is a genuine **FAIL**, not `fail-open`. This is the test that proves the
   safety gate is restored. Must be shown failing on pristine `HEAD` (today it passes the bad
   diff), which is also the clean demonstration that the gate is currently rubber-stamping.
8. **New `review-tier1` fail-open counter** emits, and reads 0 on a healthy review (required
   by Q5).

**C2** (after C1 soaks)
9. Stage 1 prompt carries **no** agent names (assert roster absent from the payload).
10. Simple input → Stage 2 never invoked (call count = 1).
11. Complex input → Stage 2 invoked, steps ≥ 2, every `agent` resolves to a live agent name.
12. Extraction predicate handles `"Based on the above, yes"` — i.e. proves it is extraction,
    not a relocated `startsWith`.
13. Latency: complex-path total < today's 8.6 s; simple-path < today's 724 ms.

**C3**
14. Removal gated on **both** counters per Q5 (decomposer parse-failure **and** review-tier1
    fail-open) at 0 for ≥ 1 week including weekday peak.
15. No-regression: a deliberately malformed Stage-2 response still degrades to
    `isComplex:false` rather than throwing into `alfred.ts:2041`.

---

## 7. Risks

- **R1 — C1 changes THREE dormant behaviours at once. (Undersold in v1.)** Repairing the
  strip simultaneously re-enables:
  1. **Alfred's fan-out** (`isComplex:true` becomes reachable) — which in July manifested as
     *"spamming other agents"* and slow replies (`2026-07-15-decomposer-router-durable-fix.md`).
     Those over-decomposition guards live **in the prompt only** and have **never been
     exercised against a working gate**. First live `isComplex:true` runs are the real first
     test of guards we currently only assume work.
  2. **Sub-agent spawning** (`evaluateSpawn`, §3 V2).
  3. **Tier-1 code review actually failing closed** — reviews that have been auto-passing will
     start rejecting. Expect a burst of newly-failing reviews; that is the gate working, not a
     regression, and it must not be mistaken for one.

  **Mitigation (A.S.A.G.I, adopted):** land C1 with an explicit **rollback switch** — an env
  flag that forces the pre-fix behaviour without a redeploy — plus **structured logging on all
  three**: every `isComplex:true` decision, every `shouldSpawn:true`, and tier-1 pass/fail
  rates, for the first week. "Observability" in v1 was too vague to act on.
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

## 8. Questions — resolved in review

- **Q1 — where does the strip belong? → CENTRAL (`bgChatCompletion`). Author overruled.**
  I leaned consumer-side to limit blast radius. A.S.A.G.I's counter is empirical: consumer-side
  + shared helper has *already* failed here — 2 sites reinvented the fix, the rest never got
  it, which is the present state of the tree, not a hypothetical. A choke point cannot drift
  and is less work. R3 (a consumer wanting reasoning text) was checked and **no current
  consumer surfaces it**. Scope limits and the 2 bypasses are recorded in §5/C1.

- **Q2 — is C2 justified once C1 lands? → SHIP C1 ALONE; C2 SOAKS.** Both of us land here,
  and v2 strengthens it: C1 now changes **two** live behaviours at once (fan-out *and* tier-1
  review). Bundling C2's prompt restructure means a post-deploy regression cannot be
  attributed. C2's ~5 k tokens/call is a cost win riding on a correctness fix — not urgent.

- **Q3 — phantom spec citation. → FIX NOW, independently of C3.** Confirmed by
  `git log --all -- "*decomposer-json-truncation*"` → **0 hits, ever**. The document was never
  committed — not deleted, never existed. A citation to nothing is worse than no citation:
  it implies verified prior art for the fallbacks C3 deletes.

- **Q4 — does the 30 s cache mask this? → NO. My framing was wrong.** The key is
  `sorted-agent-ids + '\x00' + message`, so it only fires on **byte-identical repeats within
  30 s** — rare for organic messages. The real masking mechanism is that `isComplex:false`
  degrades into Alfred answering directly, which is **indistinguishable from normal
  behaviour**. No error, no missing reply — just a single-agent answer that was never
  orchestrated. There is nothing to notice unless you specifically expected fan-out. Same
  shape for V3: a fail-*open* review emits a pass, which looks like a clean review.

- **Q5 — telemetry threshold for C3. → WIDEN BEYOND THE DECOMPOSER.** Gate on
  `decomposer.parse_failure.*` at 0 for **≥ 1 full week including weekday peak**, **and** on a
  **new `review-tier1` fail-open counter** (does not exist today — add it in C1). Gating on
  the decomposer's own counters alone would prove the pattern is gone in the one file patched
  first, not system-wide.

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
- **A generalised "typed decision graph" abstraction.** Explicit A.S.A.G.I constraint, adopted:
  C2 is *two narrow prompts and an extraction regex*. Do not build a reusable decision-graph
  framework before a second consumer needs the pattern — that is the one place this design
  could become architecture for its own sake. If the implementation starts growing a registry,
  a schema DSL, or a generic question-runner, it has overshot the spec.

---

## 9. C1 — SHIPPED 2026-09-23 (`c7b4acef`, Oracle)

**Verified:** 20/20 unit · 8/8 live strict · tsc 0 errors. New tests shown failing on
pristine HEAD first, per §6.

| consumer | before | after |
|---|---|---|
| review-service tier1 | bad diff PASSED (ungradable → `failOpen()`) | **FAIL, severity critical, 3 issues, 0 fail-open** |
| `decomposeTask` | `isComplex` false 3/3, 8.6–14.2 s | **4/4 actionable (`steps≥2`), main path, 2.0–5.2 s** |
| `evaluateSpawn` | always `catch → shouldSpawn:false` | **real judgment** (`benefit 0.15`, cites the covering agent) |

**Deltas from the spec as written:**

1. **Budgets were a SECOND independent blocker.** Stripping cannot recover an answer
   that was never generated. Measured, not guessed:
   `retryComplexityCheck` 32 → 256 (at 32: `finish=length`, zero answer, **for every
   input**); `evaluateSpawn` 100 → 1024 (512 still preamble-only). §6.6 anticipated
   this for spawn; it applied to the retry too.
2. **`extractYesNo` landed in C1, not C2.** One line, and C1 verification #2 tests it.
   The *prompt restructure* — the part that makes a regression unattributable — stays
   in C2.
3. **Canvas bypass audited (§6.5) → confirmed affected, fixed.** It STREAMS, so it can
   never ride a non-streaming choke point; its JSON-parsing critique consumer is
   sanitized in `callModelText` (full body already accumulated). The token-by-token UI
   path is deliberately untouched.
4. **`skill-forge` / `dream-cycle:plan` / `review-tier2-fallback`** ride `preferMinimax`
   → were contaminated, now covered by the choke point. `dream:analyze` is `preferGemini`
   → was never affected.
5. **`sub-agent-runner` keeps its raw-text fallback on purpose.** It returns PROSE to a
   parent agent, where showing reasoning beats showing nothing; parsing callers want `''`.
   A blind swap to the shared contract would have been a silent behaviour change.

**Pristine-HEAD proof** (`git show HEAD:` extraction of both prior copies) — and it
demonstrates the drift concretely, since the two copies **disagree with each other**:

```
DANGLING OPEN   doc-notebooks "<think>\nThe user is asking…" FAILS · sub-agent "The user is asking…" FAILS · new "" PASS
ORPHAN CLOSE    doc-notebooks "preamble</think>\nthe answer"  FAILS · sub-agent ok            · new "the answer" PASS
2b PREDICATE    startsWith('yes') → false (unreachable)                                        · extractYesNo → true PASS
```

**Not yet done:** the §6.8 `review-tier1` fail-open counter (Q5 gates C3 removal on it).
**Still open:** C2 (typed decision graph), C3 (retire fallbacks — gated on telemetry).

**Honest limit — the fallback chain still earns its keep.** One complex decompose during
verification did fall through to the second-chance retry before a later 4/4 clean run.
The main path is now reliable, not infallible, which is exactly why C3 is telemetry-gated
rather than shipped alongside C1.

---

## 10. C2 — SHIPPED 2026-09-23 (`09aaa62e`, Oracle)

**Verified:** 16/16 live · 5 new structural tests (4 fail on pristine HEAD) · C1's 20/20
still pass · tsc 0 errors.

| path | before | after |
|---|---|---|
| simple (`"hi"`) | 1 roster-carrying call, ~5 k input tokens, 724 ms | **1 roster-free call, 591 ms avg, 3/3 short-circuit** |
| complex | 8,626 ms | **6,996 ms, steps=3, all agents resolve** |

Roster measured at **19,828 chars ≈ 4,957 tokens for 74 active agents** — exactly the §C2
estimate, and it is no longer constructed at all on the simple path (`agentsSkipped: 74`).

### Deltas from the spec as written

1. **🔴 C1's budget fix was DEAD ON ARRIVAL — found while grounding C2.**
   `config.decomposer` is a getter that **always returns a number**, so the call-site
   `(config as any).decomposer?.retryMaxTokens ?? 256` could never fire. Effective value
   stayed **32** — the exact budget C1 measured as structurally unsatisfiable (preamble
   consumes the whole budget, `finish=length`, zero answer, gate false for **every** input).
   Same shape for `maxTokens`: effective **900**, while the code comment claimed 1500.

   C1's headline claim still holds — the *main* path was repaired by the strip and was
   verified 4/4 live. But the **fallback retry it also claimed to fix remained broken**, i.e.
   a dead safety net. Root cause: the fix edited the call-site fallback, not the source of
   truth. Defaults corrected in `config.ts`; **both call sites annotated as dead code**;
   a config-floor test added so a number below the measured floor fails CI rather than
   silently disabling a gate.

2. **Deviation from R2 — ambiguous Stage 1 falls through to Stage 2, not `false`.**
   R2 chose `false`, weighing it *only* against `true` (unintended fan-out). Fall-through is
   a third option R2 did not evaluate, and it dominates both:
   - cannot cause an unintended fan-out — Stage 2 **is** today's logic, roster and
     over-decomposition guards intact;
   - cannot silently disable fan-out system-wide if Stage 1 breaks. Not hypothetical: that is
     precisely what the `<think>` outage did, and delta 1 above shows a gate default staying
     broken *through a fix aimed at it*.

   A systematically broken Stage 1 therefore degrades to today's behaviour plus one cheap
   wasted call — loud in `decomposer.stage1.*` metrics, not silent in production.

3. **Stage 1 is recall-biased by design.** The error directions are asymmetric: a false
   "yes" costs one Stage-2 call that then returns `isComplex:false`; a false "no" is
   **unrecoverable**. The prompt therefore instructs "if genuinely torn, answer yes", and
   Stage 2 remains the precision filter.

4. **Non-determinism observed and handled.** An early run answered the gate differently for
   `"hi"` and fell through to Stage 2, which correctly returned `isComplex:false`. A later
   3-run sample short-circuited 3/3. Temperature is 0, but the gate is not perfectly stable —
   which is the concrete case delta 2's fall-through exists for.

5. **Module-spy verification does not work here.** A `bgChatCompletion` monkey-patch recorded
   **zero calls while the code ran normally** (tsx ESM bindings are not patchable), producing
   a confidently wrong "0 calls" reading. Path assertions must come from the decomposer's own
   structured logs (`stage1 complexity gate`, `stage1 short-circuit`, `task decomposed`).

### New permanent guards (`src/system/decomposer.c2.test.ts`)

Deliberately source/config-level, because both regressions they catch are **silent**: a wrong
number behind a getter, and a line moved above another line.

- yes/no budget `>= 256` and plan budget `>= 1500` ← would have caught delta 1 immediately
- gate call precedes `const agentList =` ← guards the ~4,957-token saving
- `complexityGate` body never references `agentList`/`eligible`/`formatAgentCapabilities`
- no `startsWith('yes')` predicate reappears ← C1 regression guard

---

## 12. Telemetry prerequisite — SHIPPED `ab0dcc07`

The §6.8 counter Q5 gates C3 on. Built **before** C3 because a soak cannot measure a counter
that does not exist.

**Delta 2 — the gate was unmeasurable, not just missing one counter.** `incrementMetric` was a
private stub in `decomposer.ts`:

```ts
function incrementMetric(key: string) { logger.info('metric', { key, ts: Date.now() }); }
```

A log line. No aggregation, no read path — so "counters read ~0 across a real sample" was only
checkable by grepping a rotating multi-hundred-MB log, and any other module wanting a counter
had to reinvent the stub (the same local-copy drift C1 was introduced to end).

Promoted to `src/system/metrics.ts`, mirrored into `analytics_events` — already persistent and
indexed on **both** `event_type` and `created_at`, which is exactly the shape a
"zero since `<ts>`" query needs, and it survives restarts. An in-memory counter would reset
every deploy: useless for a gate measured in days.

**Counter placement.** Instrumented inside `failOpen()` — the one choke point all five
fail-open paths route through — so a future path is counted automatically rather than omitted
by whoever adds it. `kind='disabled'` keeps *"review disabled"* (config, not a grading failure)
out of `review.fail_open.tier1`; counting it would pin the gate above zero forever on a
non-problem.

**Hard invariant: `incrementMetric` never throws.** `logAnalytics` is an unguarded sqlite
write. Letting it escape would convert a survivable review fail-open into an exception — the
precise class of bug that left tier-1 rubber-stamping.

**Delta 3 — `created_at` format drift (found by a failing test, not by reading code).** The
column differs by database age: `datetime('now')` → `2026-09-24 14:26:30` here, but
`strftime('%Y-%m-%dT%H:%M:%SZ','now')` → `2026-09-24T14:26:09Z` on a fresh migrate. A raw
string comparison across the two returns **plausible-but-wrong** counts rather than erroring,
because `'T'` (84) sorts above `' '` (32) — every ISO row reads as "later" than a space-format
threshold on the same day. A gate reading "0 this week" off that would be fiction. Both sides
now normalise through `datetime()`; the guard is source-level because the tempting
"optimisation" (drop it to restore the index) silently reintroduces the bug.

**Verified:** 16 live — both timestamp formats, never-throws against an unwritable DB, healthy
review leaves the counter at 0 (§6.8), a forced grading failure increments it, the disabled
path does not — plus 5 permanent guards, all shown failing on pristine `HEAD`. 25/25 C1+C2
no-regression, tsc 0 errors.

---

## 13. C3 status — BLOCKED, clock not started

C3 requires both counters at 0 for **≥ 1 full week including weekday peak** (§6.14, Q5).

- Service last started **2026-09-23 11:50**; C1 landed **14:36**, C2 **15:22** — so **neither is
  live**, and the `decomposer.stage1.*` counters have never emitted in production.
- The `review.fail_open.tier1` counter did not exist until `ab0dcc07`.

Elapsed qualifying soak: **0 days.** Building C3 now would delete a safety net using zero
observations of the repair it compensates for — the exact failure §5/C3 exists to prevent.

**The restart is what starts the clock.** After it, the gate becomes a real query:

```sql
SELECT event_type, COUNT(*) FROM analytics_events
 WHERE event_type IN ('metric.decomposer.parse_failure.unrecoverable',
                      'metric.review.fail_open.tier1')
   AND datetime(created_at) >= datetime('now','-7 days')
 GROUP BY event_type;   -- both absent/0 → C3 unblocked
```

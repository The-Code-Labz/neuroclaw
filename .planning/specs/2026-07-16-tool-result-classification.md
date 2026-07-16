# Spec — Tool-Result Classification (Hermes absorb #1)

**Date:** 2026-07-16
**Author:** Oracle
**Status:** DRAFT → A.S.A.G.I gate → Jarvis build
**Source pattern:** NousResearch/hermes-agent `tool_result_classification.py`
**Lead:** Jarvis (build) · A.S.A.G.I (gate)

---

## 0. Binding build mandate (A.S.A.G.I gate: APPROVE-WITH-CHANGES — authoritative)

Build against THIS section, not §3.4/§4 as originally worded (they contradict each other on the
Canva/abacus retry path). Seven binding items:

1. **Add `onToolFailed()` to `heal-loop.ts`** mirroring `onReviewFailed()`, `phase:'tool'`,
   called from the `invokeTool()` boundary ONLY for `permanent`/`rate_limited` outcomes (never
   for a single `transient` — that's the retry wrapper's job), or for a `transient` that
   exhausted its retry budget. (Fixes F1: `phase:'tool'` is reserved in `failure-event.ts:22`
   but dead — no constructor exists today.)
2. **Fix `clearRun()` (heal-loop.ts:57) — it has ZERO call sites today.** Wire it to actual
   run-end (autonomous-loop end) BEFORE feeding tool-phase volume into `stormCounts`. Until
   then, cap `'_ambient'`-bucket growth (TTL or size-bound) as a stopgap. (F2 — prevents a
   dormant unbounded-map leak from going active.)
3. **Ship a `RETRY_SAFE_MUTATE` allowlist** (Canva generate-design, `abacus_image`, etc. —
   accepted-duplicate-risk generation calls) as an explicit override to the `mutate` default,
   distinct from true idempotency-key coverage (which doesn't exist and is out of scope). This
   is the load-bearing decision: without it, the `mutate` fail-closed default blocks retry on
   the exact two cases this spec exists to fix (F3).
4. **Define precedence with `abacus-media.ts`'s existing internal retry (lines 180-247).**
   Boundary wrapper SKIPS retry for tools that self-report `retriedInternally` in their result
   envelope — avoids 6-attempt stacking (~215s). (F4.)
5. **Wire the boundary retry loop through `checkSpendBreaker`/`estimateCost` per attempt** for
   any tool with `estimateCost() > 0`. This is NET-NEW integration — the spend-breaker today
   has only two call sites, both Studio REST routes; neither abacus nor Canva passes through it.
   Count EACH attempt against the daily ceiling, not just the final one. (F5.)
6. **`classifyOutcome()` MUST reuse the regex constants from `failure-classifier.ts:18-52`**
   (`TRANSIENT_PATTERNS`/`FATAL_PATTERNS`) where shapes overlap — do NOT add a 4th divergent
   copy alongside `isRecoverable`, `failure-classifier`, and `isTransientAbacusError`. (F6.)
7. **Derive the `sideEffect` default from the EXISTING `ToolDef.category`** field
   (`registry.ts:140`, `'retrieval'|'action'|'compute'`) already threaded through
   `invokeTool()` — `'action'` ⇒ `mutate`, `'retrieval'` ⇒ `read`. The new taxonomy table only
   OVERRIDES/fills gaps, never a parallel independent surface (F7). **Ordering (F8):**
   classify → retry-loop-if-needed → `maybeCompressToolResult` ONCE on the settled result
   (never per-attempt).

Own worktree, stop-at-checkpoint, post-build A.S.A.G.I gate before merge.

---

## 1. Problem

Two recurring, code-located failures share one missing primitive:

1. **Transient upstream failures surface as dead-ends.** Canva `design_generation_error`
   and the abacus "only-flux-works" 400 are *retryable transients* Canva/Abacus's ML
   backend throws under load — but an agent reports them as hard failures. We hand-rolled
   a retry for abacus (`project_media_consolidation`); nothing generalizes it.
2. **Recovery / retry can replay side-effecting tools.** The durable-handoff work needed
   A.S.A.G.I's "harvest-not-rerun" rule precisely because re-invoking a side-effecting
   tool (commit/send/delete) on recovery double-fires. We enforce that by hand per-site.

Both are the same gap: **the harness has no principled notion of what a tool result
*means*** — is it retryable? did the mutation land? is it safe to discard/replay?

## 2. What Hermes does (the pattern to absorb)

`tool_result_classification.py` classifies every tool along two axes:
- **Side-effect axis:** `read` (idempotent, safe to discard/retry/replay) vs
  `mutating` (has a side effect — must *verify it landed*, never blind-replay).
- **Outcome axis:** `success | transient | permanent | rate_limited` — derived from the
  result payload + status, so callers know retry-vs-escalate without string-matching.

## 3. Design (NeuroClaw-native)

Add **one module** `src/tools/tool-result-class.ts`, consumed at the single tool boundary
(`invokeTool()` — the same choke point the compression layer already routes through). No
per-adapter work.

### 3.1 Static tool taxonomy
A declarative table keyed on tool name → `{ sideEffect: 'read' | 'mutate' }`. Default is
**`mutate` (fail-closed)** — an unclassified tool is treated as side-effecting, so we never
blind-replay something we didn't explicitly bless as idempotent. `read` requires an explicit
allowlist entry (mirrors the compression retrieval-exemption discipline).

### 3.2 Outcome classifier
`classifyOutcome(result, error): 'success' | 'transient' | 'permanent' | 'rate_limited'`.
Reuses the existing `errorClass` / `isRecoverable()` primitives in
`src/system/self-heal/failure-event.ts` — this is an *extension*, not a parallel system.
Seeds the transient set with the known cases: `design_generation_error`,
abacus moderation/strip-retryable 400s, HTTP 429/500/502/503/504, connection resets.

### 3.3 Generic transient-retry wrapper
At `invokeTool()`: if outcome is `transient` **and** the tool is `read` **or** explicitly
retry-safe → spaced back-off retry (default 3 attempts, 30s → 60s → 120s, jittered).
`rate_limited` → honor Retry-After if present. `permanent` → surface immediately (no retry).
Crucially, this is **spaced**, not tight-loop — Sia's 6/6 immediate-retry test proved
windowed upstream failures need spacing, not hammering.

### 3.4 Two consumers of the classification
- **Self-heal storm-breaker** (`heal-loop.ts`) — feed the *outcome class* into the signature
  so the breaker distinguishes "same transient flapping" (space-and-retry) from "same
  permanent blocker" (escalate as `blocked`). Upgrades Phase 2 without re-architecting it.
- **Handoff/recovery** — the `sideEffect: mutate` flag becomes the *formal* source of the
  harvest-not-rerun rule, so it's no longer per-site tribal knowledge.

## 4. Non-goals / invariants
- **No new DB table** unless the gate says the taxonomy must be persisted (prefer in-code).
- **Never auto-retry a `mutate` tool on a `transient`** without an idempotency key — that's
  the double-fire class. Default-deny.
- Retrieval results stay compression-exempt (unchanged); this is orthogonal.
- User-facing: a `transient` that exhausts retries returns a clean "temporarily unavailable,
  try again shortly" — never a raw `design_generation_error`.

## 5. Open questions for the gate
1. Should the taxonomy live in-code (a `Record`) or in `db.ts` (editable per-tool)? Lean in-code.
2. Is spaced-retry-at-the-boundary the right layer, or should transient-retry live only in
   self-heal so it's centrally observable? (Boundary = simpler; self-heal = more telemetry.)
3. Retry budget interaction with the spend-breaker — a retried gen still costs. Cap retries
   under the existing per-user daily ceiling, or count only the final attempt?
4. Does the `mutate`-default risk over-suppressing legitimate read-tool retries at launch?

## 6. Coordination
- Extends `src/system/self-heal/` (Phase 2, live in shadow) — do **not** touch the shadow
  gate split; this feeds it, doesn't replace it.
- Lands at `invokeTool()` — same boundary as the compression layer; must not double-wrap.
- Own worktree, stop-at-checkpoint, A.S.A.G.I gate before merge.

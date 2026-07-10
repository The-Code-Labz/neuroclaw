# Spec: In-Process Tiered Review Service (replaces MCP Reviewer Council)

**Author:** Oracle · **Date:** 2026-07-09 · **Status:** DRAFT — pending ASAGI review

---

## 0. Grounding findings (verified in code, not memory)

1. **The MCP Reviewer Council is effectively DEAD in the live path.**
   - `reviewArtifact()` in `src/system/review-council.ts` is exported but **has no caller** anywhere in `src/`.
   - The only importer of `review-council.ts` is `holdout-reviewer.ts`, and it imports **types only** (`AggregateVerdict`, `IssueSeverity`, `ReviewerIssue`).
   - `config.review.loopEnabled` (`REVIEW_LOOP_ENABLED`) defaults to **`false`**, so even the dormant merge-loop consumer is off.
   - ⇒ Removing the MCP council is **low-risk**: preserve the shared types, delete the dispatch + sidecar.

2. **The live review path is `runHoldoutReview` only.**
   - Called from `task-manager.ts:236` (`applyHoldoutVerdict`) on the `review` status transition.
   - It is a **single strong-model LLM call** (`config.voidai.model` = `gpt-5.1`, sonnet fallback), grading `task.output` (text artifact) against the spec. **No tools, no diff.**
   - Fail-open throughout: any error → task passes to `done`.

3. **Sidecar launch/removal targets (exact):**
   - `pydantic-agents/reviewer_council/` (dir: `agent.py`, `__init__.py`)
   - `pydantic-agents/docker-compose.yml` lines 58–66 (`reviewer-council` service, port 7102)
   - `pydantic-agents/run-all.sh` lines 20–21 (`python -m reviewer_council.agent &` + `RC_PID` — also any later `wait/kill $RC_PID`)
   - `src/config.ts` `review.councilUrl` (+ `REVIEWER_COUNCIL_URL`)
   - Docs: `docs/wiki/agents/reviewer-council.md`, `pydantic-agents/README.md` refs (low priority)

---

## 1. Goals

- **In-process** review (no Python/MCP sidecar) so:
  - Tier-2 can reach **subscription Claude (Sonnet)** via the Agent SDK / claude-gateway — impossible over the sidecar's OpenAI-HTTP path.
  - Review models become **dashboard-selectable** (reuse the `subagent_providers` store pattern shipped this session).
  - One fewer moving part → the sidecar can't die → removes the fail-open-because-sidecar-dead failure mode.
- **Two-tier + deterministic pre-gate:**
  - Pre-gate (zero model cost) → Tier-1 cheap smell-test → Tier-2 deep review.
- **Feed the real diff** into code review, not a prose description.
- **Preserve fail-open** as a hard invariant — a reviewer error must never block a user response nor wrongly fail a task.
- **Preserve the `AggregateVerdict` contract** so `task-manager` / `holdout` consumers don't churn.

## 2. Non-goals (v1)

- No second Claude account / no Claude on Tier-1 (window-bleed — see prior analysis).
- No auto-patching — review produces verdict + feedback only; the existing bounce-to-`todo` loop handles retries.
- Full worktree diff-capture pipeline is a **follow-up** (see §4) — v1 accepts an optional diff and degrades gracefully.

---

## 3. Architecture

New module: **`src/system/review-service.ts`** (in-process core). `holdout-reviewer.ts` becomes a thin adapter that builds a `ReviewInput` from an `AppTask` and calls the service. Shared types move to **`src/system/review-types.ts`**.

### 3.1 Input model
```ts
interface ReviewInput {
  request:       string;                       // original spec / user request
  artifact:      string;                        // produced output text
  diff?:         string;                        // unified git diff, when available
  changedFiles?: string[];                       // paths touched, when known
  logs?:         string;                        // build/runtime logs as ground truth
  artifactKind:  'code' | 'prose' | 'unknown';
  taskType?:     string;                        // for trivial-skip (e.g. 'session_name')
  priorFeedback?: string;
  runId?:        string;
}
```
Output stays **`AggregateVerdict`** (unchanged shape).

### 3.2 Deterministic pre-gate (zero model cost) — `preGate(input): 'skip' | 'tier1' | 'tier2'`
- **`skip` (auto-pass):** trivial `taskType` in a configurable set (`session_name`, `tagging`, `naming`) → return passed, no model call.
- **`tier2` (auto-escalate, skip Tier-1):** any of —
  - `changedFiles` matches a **risky glob** (`**/auth*`, `**/payment*`, `**/*migration*`, `**/config.ts`, `**/registry.ts`, `**/routes.ts`, `**/*.sql`, `**/.env*`), OR
  - diff line count > `tier1MaxDiffLines` (default 400), OR
  - diff shows **net deletions** beyond a threshold (risk of removing a caller).
- **`tier1`:** everything else with a code diff or prose artifact.

### 3.3 Tier-1 — cheap smell-test (`runTier1`)
- **Model:** code → `gpt-4.1-mini` (VoidAI); non-code → `gpt-4.1-nano` (VoidAI). Both non-reasoning, accept `temperature:0`.
- **Input:** the actual diff (code) or artifact (prose) — NOT a description.
- **Contract:** returns `{ escalate: boolean, verdict: ReviewerVerdict }`, **biased escalate-on-doubt** (prompt instructs: "when unsure whether a change is safe, set escalate=true").
- **Routing:** `escalate` → Tier-2. Otherwise the Tier-1 verdict stands (passes trivial-safe changes, fails only on obvious/clear defects).

### 3.4 Tier-2 — deep review (`runTier2`, gated / low volume)
- **Model:** Claude **Sonnet** (claude-gateway / Agent SDK), **fallback Kimi `kimi-for-coding`**.
- **v1 input:** diff + changed-file context + logs, single strong call → `AggregateVerdict`.
- **v1.1 (flagged, `tier2ToolsEnabled`):** grant real tools — read file, run `tsc` (scoped, read-only), grep for callers — so Tier-2 can see *beyond* the diff. Ship v1 as diff+context; wire tools as a bounded follow-up to avoid scope-creep and an arbitrary-exec surface in the review path.

### 3.5 Model selection (config-first, dashboard-optional)
- v1: env-driven via `config.review` (below). 
- Follow-up: a **Review** sub-panel reusing the `subagent-providers-store` resolve/override pattern so models are live-swappable without restart. Not required for v1.

---

## 4. Diff acquisition (the honest hard part — needs ASAGI's eye)

**Problem:** the task-board path only has `task.output` (text). There is no diff on hand. Agents run in worktrees (`/tmp/ch-work`, scoped workspaces), but the task record doesn't carry which files changed.

**v1 decision (contained):** `ReviewInput.diff` is **optional**. If absent, the service treats the artifact as prose/unknown and routes via the non-code path — i.e. **current holdout behavior is preserved** for tasks with no diff. Code diffs flow in only where a caller can supply them.

**Follow-up (separate change):** capture `git diff` at job completion in the worktree and persist it (task metadata / `task.output` sidecar), so `applyHoldoutVerdict` can pass a real diff. This unlocks true code-tiering on the task board. **Explicitly out of scope for v1** to keep the review-service change reviewable in isolation.

**Open question for ASAGI:** is degrading to prose-review when no diff is present acceptable for v1, or should v1 also land the worktree diff-capture so tiering is real from day one? (I lean: land the service + pre-gate + tiers now, diff-capture as fast-follow.)

---

## 5. Config (`config.review`)
```
enabled            REVIEW_ENABLED            (default true)
tier1CodeModel     REVIEW_T1_CODE_MODEL      (default gpt-4.1-mini)
tier1NonCodeModel  REVIEW_T1_PROSE_MODEL     (default gpt-4.1-nano)
tier2Model         REVIEW_T2_MODEL           (default claude-sonnet via gateway)
tier2Fallback      REVIEW_T2_FALLBACK        (default kimi-for-coding)
tier1MaxDiffLines  REVIEW_T1_MAX_DIFF_LINES  (default 400)
riskyGlobs         REVIEW_RISKY_GLOBS        (default list above)
trivialTaskTypes   REVIEW_TRIVIAL_TYPES      (default session_name,tagging,naming)
tier2ToolsEnabled  REVIEW_T2_TOOLS           (default false in v1)
tierTimeoutMs      REVIEW_TIER_TIMEOUT_MS    (default 45000)
```
**Remove:** `councilUrl` / `REVIEWER_COUNCIL_URL`. Keep `loopEnabled`, `maxIterations` (still meaningful for the bounce loop).

## 6. Fail-open invariants (MUST preserve)
- Every tier wrapped in try/catch + a hard per-tier timeout (`tierTimeoutMs`). Any error/timeout → treat that tier as **pass**, log `warn`.
- If the whole service throws → `failOpen()` (task → `done`), exactly as today.
- Pre-gate `skip` → pass with `summary: 'pre-gate: trivial, skipped'`.

## 7. MCP removal (after service lands + verified)
1. Delete `pydantic-agents/reviewer_council/`.
2. Remove the `reviewer-council` service from `docker-compose.yml` (58–66) and the launch+PID lines in `run-all.sh`.
3. In `review-council.ts`: delete `reviewArtifact`, `callReviewer`, `REVIEWER_TOOLS`, `parseVerdict`, and the `callTool`/`config` imports. **Move the shared types** (`AggregateVerdict`, `IssueSeverity`, `ReviewerIssue`, `ReviewerVerdict`, `ReviewerName`) into `review-types.ts`; update `holdout-reviewer.ts` + `review-service.ts` imports. (Net: `review-council.ts` is deleted.)
4. Remove `config.review.councilUrl`.
5. Doc cleanup: `docs/wiki/agents/reviewer-council.md`, `pydantic-agents/README.md`.
6. **Snapshot check:** the council tools are *sidecar MCP* tools, not entries in the 121-tool native registry — expect **no** snapshot delta. Verify `npm test` (schema snapshot) is unchanged; regenerate only if it moves.

## 8. Testing
- **Unit (pre-gate):** safe small diff → `tier1`; risky glob → `tier2`; oversized diff → `tier2`; trivial taskType → `skip`.
- **Unit (Tier-1):** escalate-on-doubt → returns `escalate:true` on an ambiguous signature change; clear-safe comment edit → `escalate:false, passed:true`.
- **Fail-open:** model throws / times out at each tier → verdict `passed:true`.
- **Contract:** output is a well-formed `AggregateVerdict` for all paths.
- **E2E:** a code diff touching `config.ts` → escalates to Tier-2; a prose task with no diff → Tier-1 non-code pass (== current behavior).

## 9. Rollout
- Server restart (backend runtime). Kill switch `REVIEW_ENABLED=false` → skip review entirely (pass-through), matching today's fail-open-to-done.
- Env defaults chosen so a single-provider box works (VoidAI for Tier-1; Claude sub for Tier-2, Kimi fallback).
- Land review-service + pre-gate + tiers + MCP removal in one change; worktree diff-capture as fast-follow.

---

## 10b. ASAGI review — incorporated (verdict: PASS-WITH-CHANGES)

1. **Tier-2 invocation changed to avoid the window-bleed + subprocess landmines.** Instead of subscription Claude via `claude-cli` (subprocess spawn sharing the interactive OAuth window, no concurrency gate, no JSON mode — ASAGI #1/#3), **v1 Tier-2 = OpenRouter Claude Sonnet via `bgChatCompletion`'s OpenRouter lane** (`preferGemini:true` + `openrouterModel`). API-billed → isolated window, JSON-mode capable, no subprocess. Subscription-CLI Claude deferred to v1.1 (`REVIEW_T2_USE_CLI`) once a proper `KeyedSemaphore` + streaming-collect are built.
2. **Tier-2 concurrency cap** (ASAGI #1): lightweight in-module semaphore, `tier2MaxConcurrent` default 2, bounds OpenRouter rate/cost.
3. **Reentrancy guard + total ceiling** (ASAGI #2): `applyHoldoutVerdict` guarded by an in-process `Set<taskId>`; each tier `tierTimeoutMs`=45s → total ≤~90s, safely under the 5-min `recoverStuckReviewTasks` sweep.
4. **Char caps** (ASAGI #6): `diff`/`logs` truncated to 6000 chars each, mirroring `MAX_ARTIFACT_CHARS`.
5. **No-diff routing** (ASAGI #7): when `diff` absent, model selection forces the **non-code** tier-1 model regardless of `artifactKind` (task.output is a narrative summary, not literal code).
6. **Observability** (ASAGI #4/#5): hive event `review_degraded_no_diff` when a risky-glob match has no diff to grade; **high-severity** `review_failopen_risky` when a risky-escalated review fails open (distinct from routine warn).
7. **`args.model` is dead in `bgChatCompletion`** — tier routing done via `opts.voidaiModel` / `opts.openrouterModel`, NOT `args.model`.

**Q1** → ship v1 prose-degraded, instrument no-op rate (hive). **Q2** → defer Tier-2 tools to v1.1. **Q3** → Tier-2 model stays in `config.review` (no `claude-review` family needed since v1 uses the OpenRouter lane, not the CLI). **Q4** → confirmed: `runHoldoutReview` is the ONLY task-board entry; single tiered pass, no fan-out resurrection.

## 10. Explicit questions for ASAGI
1. **§4 diff acquisition** — accept prose-degradation for v1, or insist worktree diff-capture ships with v1?
2. **Tier-2 tools** — defer to v1.1 (diff+context only in v1) as proposed, or is a review that can't run `tsc` not worth Sonnet cost even at Tier-2?
3. **Single source of truth** — should Tier-2's model resolve through the existing `subagent-providers-store` (unify all model selection) or a dedicated `review` config block (isolation)? Trade-off: unification vs. blast radius.
4. **Holdout vs. council** — v1 keeps `runHoldoutReview` as the task-board entry that delegates to the service; the (dormant) merge-loop `reviewArtifact` consumer is removed. Confirm we are NOT resurrecting the 3-parallel-reviewer fan-out, and a single tiered pass is the intended model.

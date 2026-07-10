# Spec: Review Council Redesign — MCP → In-Process Backend Service

**Date:** 2026-07-09
**Author:** Oracle
**Status:** DRAFT — pending ASAGI review before implementation
**Supersedes:** `reviewer-council` MCP sidecar (`review-council.ts` + Pydantic `reviewer_council/agent.py`)

---

## 1. Problem statement

The current review path has three structural flaws:

1. **Reviews a description, not the work.** The council is fed a prose `artifact` string, not the actual diff. A reviewer that can't see the code can't triage it — confirmed by tracing `reviewer_council/agent.py`: each Pydantic agent is constructed with **no `tools=`** and runs a single `agent.run(prompt)` text→JSON call. Zero tool-calling, zero repo access.
2. **MCP transport blocks subscription models.** The sidecar reaches models over OpenAI-compatible HTTP + API keys. Claude-CLI (subscription-billed) models are only reachable **in-process** via the Agent SDK. To use them as reviewers, review logic must live in the backend.
3. **No tiering.** Every task gets the same flat 3-reviewer fan-out regardless of risk, so trivial tasks burn the same budget as risky diffs, and there's no path to a *deep* reviewer that can run `tsc`/grep.

## 2. Goals

- Move review from the MCP sidecar into an **in-process backend service**.
- **Two-tier** design:
  - **Tier 1 — cheap escalation triage.** Deterministic pre-gate + a cheap LLM smell-test on the *real diff*. Job = "trivially safe, or escalate?" NOT a correctness verdict. Bias: **escalate-on-doubt**.
  - **Tier 2 — deep review with tools.** Fires only when escalated. Real reviewer with repo access (read diff, run `tsc`, grep callers). Renders the actual verdict.
- **Feed the real diff** into review, not a prose artifact.
- **Models selectable from Settings › Sub-Agents** (reuse the `subagent-providers-store` we just built).
- **Fail-open** — a review must never block a user response (hard per-reviewer timeout + try/catch).
- **Remove the MCP version** once the backend service is live and verified.

## 3. Non-goals

- Not building a second Claude account / window isolation. One subscription.
- Not putting any Claude model on the tier-1 (high-volume) path — API models only there.
- Not changing the holdout-reviewer task-board gate in this pass (separate follow-up).

## 4. Model routing (decided)

| Tier | Route | Model | Billing | Rationale |
|---|---|---|---|---|
| Pre-gate | deterministic | none | free | risky globs / big diff / deletions → auto-escalate, no LLM |
| Tier 1 | code | `gpt-4.1-mini` (VoidAI) | flat plan | reads diffs, cheap, no window contention |
| Tier 1 | non-code | `gpt-4.1-nano` (VoidAI) | flat plan | trivial classification |
| Tier 2 | deep | Claude **Sonnet** (primary), **Kimi** fallback | $20 Pro sub / Kimi window | low volume, can't bleed the plane |

All four are overridable live via Settings › Sub-Agents (new `review-*` family entries).

## 5. Architecture

```
task/subtask completes
   │
   ▼
[review-service.ts] runReview(input: { request, diff, artifact?, logs?, changedPaths[] })
   │
   ├─ 5.1 deterministic pre-gate (free)
   │      • no diff / non-code artifact  → tier-1 non-code smell-test
   │      • risky globs (auth,payment,*migration*,config.ts,registry.ts,routes.ts)
   │        OR diff > N lines OR net deletions → SKIP tier-1, auto-escalate to tier-2
   │      • else → tier-1 code smell-test
   │
   ├─ 5.2 tier-1 smell-test (cheap LLM, diff-in-prompt, escalate-on-doubt)
   │      → { verdict: pass | escalate, reason }
   │
   ├─ 5.3 tier-2 deep review (only if escalated)
   │      • Agent SDK in-process, tools: read_file, run_tsc, grep_callers
   │      • → { severity, findings[], blocking }
   │
   ▼
aggregate → ReviewResult (fail-open: any thrown/timeout = non-blocking pass)
```

### 5.1 Deterministic pre-gate
Pure function, zero cost. Inputs: `changedPaths[]`, diff stats. Returns `skipToTier2 | tier1Code | tier1NonCode | skipReview`.
- `skipReview`: no code diff at all (session-naming, prose tasks) → no council pass.
- Risky-path globs and size/deletion thresholds are config-driven (`REVIEW_RISKY_GLOBS`, `REVIEW_MAX_SAFE_LINES`).

### 5.2 Tier 1
- Single cheap LLM call, diff embedded in prompt.
- Output schema: `{ verdict: "pass" | "escalate", reason: string }`.
- Prompt bias: "When uncertain, escalate. False escalation is cheap; a missed risky change is not."
- Model resolved via `subagent-providers-store` (`review-tier1-code` / `review-tier1-noncode` families).

### 5.3 Tier 2
- In-process Agent SDK run (subscription billing path, same as `claude-interactive`).
- Bounded toolset: `read_file` (repo-scoped), `run_tsc` (typecheck the changed project), `grep_callers` (find references to changed symbols).
- Hard timeout; on timeout/error → fail-open non-blocking.
- Output: `{ severity: none|low|medium|high|critical, findings[], blocking: boolean }`. Blocks only on high/critical.

### 5.4 Fail-open contract
Every tier wrapped in `Promise.race([work, timeout])` + try/catch. Any failure → `{ blocking: false, degraded: true }`. A dead reviewer can never wedge a response — preserves the current MCP fail-open guarantee.

## 6. Files

**New**
- `src/review/review-service.ts` — orchestrator (pre-gate → tier1 → tier2 → aggregate).
- `src/review/pre-gate.ts` — deterministic classifier (pure, unit-testable).
- `src/review/tier2-tools.ts` — read_file / run_tsc / grep_callers, repo-scoped.

**Modified**
- `subagent-providers-store.ts` — add `review-tier1-code`, `review-tier1-noncode`, `review-tier2` families (model + endpoint overridable; tier-2 keyed to the Claude sub path).
- callsite that currently invokes the MCP council → call `runReview()` instead, passing the **real diff**.
- config — `REVIEW_RISKY_GLOBS`, `REVIEW_MAX_SAFE_LINES`, per-tier timeouts, `REVIEW_ENABLED`.
- Settings › Sub-Agents UI — surface the three `review-*` families.

**Removed (final step, after verification)**
- `review-council.ts` (MCP client wrapper).
- `reviewer_council/` Pydantic sidecar + its compose entry / `mcp_servers` row.
- Snapshot/baseline regen.

## 7. Rollout

1. Land the service behind `REVIEW_ENABLED` (default true) alongside the MCP path (don't delete yet).
2. Verify: pre-gate unit tests, tier-1 escalation behavior on real diffs, tier-2 tool calls run `tsc` for real, fail-open under induced timeout.
3. Flip the callsite from MCP → `runReview()`.
4. Soak, confirm no wedges / no plane bleed via provider-usage tracker.
5. **Remove** the MCP council + sidecar. Regen tool snapshot.

## 8. Open questions for ASAGI

- Is the pre-gate risky-glob list the right blast radius, or should it be derived from a codeowners-style map?
- Tier-2 `run_tsc` scope: whole repo (slow, correct) vs changed-project-only (fast, may miss cross-project breakage)?
- Should tier-1 ever run *in addition* to an auto-escalate (belt-and-suspenders) or strictly instead of?
- Where exactly is the diff available at the review callsite — do we have a clean `changedPaths[]` + unified diff at that point, or does the service need to compute it from the worktree?

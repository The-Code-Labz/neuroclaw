---
title: Reviewer council
order: 40
---

# Reviewer council

> ## ⚠️ This describes a dormant legacy path
>
> The external Pydantic-AI reviewer council below **cannot be started as written.** There is no `reviewer_council` package under `pydantic-agents/`, no `src/system/review-council.ts`, and no `PYDANTIC_REVIEWER_COUNCIL_PORT` anywhere in the codebase. `config.ts` labels this whole block *"Legacy merge-loop (dormant; kept for the flagged consumer / holdout path)"*.
>
> **Review actually runs in-process.** The live path is the tiered review service — pre-gate → Tier-1 → Tier-2 — in `src/system/review-service.ts`, reached through `src/system/holdout-reviewer.ts`, which is the task board's `review` → `done` gate and the only entry point into it. It needs no external process. Its knobs are `REVIEW_ENABLED` (default **true**), `REVIEW_TIER_TIMEOUT_MS`, `REVIEW_RISKY_GLOBS`, and `REVIEW_TRIVIAL_TYPES`.
>
> `REVIEW_LOOP_ENABLED`, `REVIEWER_COUNCIL_URL` and `REVIEW_LOOP_MAX_ITERATIONS` are still read into `config.ts`, but their resolved values (`reviewLoopEnabled`, `reviewerCouncilUrl`, `reviewLoopMaxIterations`) have **zero consumers** in `src/`. Setting them does nothing.
>
> The rest of this page is retained as a record of the intended design. Do not follow its Setup section.

The reviewer council was designed as an optional quality gate running after Alfred's multi-agent orchestration produces a merged result: with `REVIEW_LOOP_ENABLED=true`, three narrow Pydantic AI reviewer agents fan out in parallel to critique the merged output before delivery, leaving single-agent responses untouched.

## The three reviewers

Each reviewer evaluates exactly one dimension and returns a structured JSON verdict (`passed`, `severity`, `issues`, `summary`). They are backed by `pydantic-agents/reviewer_council/agent.py` and exposed as MCP tools.

| Reviewer | MCP tool | What it checks |
|---|---|---|
| `code_quality` | `review_code_quality` | Bugs, weak typing, duplication, unsafe patterns, missing error handling |
| `runtime` | `review_runtime` | Undefined references, broken imports, unhandled async errors, resource leaks |
| `completion` | `review_completion` | Whether every explicit and implicit requirement in the original request was met |

## The review loop

1. Alfred completes multi-agent orchestration and calls `mergeResults()` to produce a draft.
2. `reviewArtifact()` calls all three MCP tools via `Promise.allSettled` — they run in parallel, keeping added latency low.
3. Each reviewer returns a verdict. An issue rated `high` or `critical` is treated as blocking regardless of the `passed` flag.
4. If all three reviewers pass and no blocking issues exist, the draft ships immediately.
5. If any reviewer fails, the structured feedback is injected back into the merge context and Alfred re-merges with the issues as guidance.
6. Steps 2–5 repeat up to `REVIEW_LOOP_MAX_ITERATIONS` times (default `3`).
7. After the iteration limit is reached, the latest draft ships with any remaining reviewer feedback noted inline.

**Fail-open guarantee**: if a reviewer's MCP call fails (network error, process down), that reviewer is treated as passing so a broken reviewer can never block a response on its own.

## Hive Mind events

Every review cycle emits one of:

- `review_passed` — all reviewers passed; includes pass count, timing, and per-reviewer issue counts.
- `review_failed` — at least one reviewer failed; blocking issue count included.

Both events are visible on the **Hive Mind** tab of the dashboard.

## Setup

**There is no working setup for this path.** The previous revision of this
section told the reader to run `python -m reviewer_council.agent` from
`pydantic-agents/` and to set four `.env` keys. The module does not exist and
one of those keys (`PYDANTIC_REVIEWER_COUNCIL_PORT`) does not appear anywhere in
the codebase, so following it produced a `ModuleNotFoundError` and three
settings nothing reads.

To configure review, use the in-process service instead:

| Variable | Default | Effect |
|---|---|---|
| `REVIEW_ENABLED` | `true` | Master switch for the tiered review service. |
| `REVIEW_TIER_TIMEOUT_MS` | — | Per-tier timeout. |
| `REVIEW_RISKY_GLOBS` | — | Paths that force a deeper tier. |
| `REVIEW_TRIVIAL_TYPES` | — | Task types allowed to skip review. |

Read `src/system/review-service.ts` for current tier behaviour — it is the
source of truth, and unlike this page it cannot drift from itself.

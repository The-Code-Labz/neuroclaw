# Spec — Indexed Standards Library (agent-os absorb #2)

**Date:** 2026-07-16
**Author:** Oracle
**Status:** DRAFT (queued behind #1) → A.S.A.G.I gate → build
**Source patterns:** buildermethods/agent-os (`standards/` + `index.yml` + inject-relevant)
+ NousResearch/hermes-agent (`skills-index` + freshness-check CI)

---

## 0. Binding build mandate (A.S.A.G.I gate: APPROVE-WITH-CHANGES — authoritative)

Items 1, 3, 4 are blocking; item 2 is a wording fix. Resolve all in code:

1. **Commit to ONE delivery channel — the CLAUDE.md path via a hook, NOT the `alfred.ts` seam.**
   Nothing in NeuroClaw's own code reads/assembles `CLAUDE.md` (grep: only two naming-comment
   mentions). It's consumed exclusively by the Claude Code CLI/Agent-SDK at session start. The
   `alfred.ts:405-433` `system_prompt` seam is a **disjoint channel** (feeds VoidAI-driven chat
   agents, not CLI worktree sessions). Build a **`SessionStart`/`UserPromptSubmit` hook** (the
   mechanism `.claude/settings.json` already uses — `gsd-check-update.js`; this session's own
   auto-injected `claudeMd` block proves hook-based `additionalContext` injection works) that
   reads `index.yml`, tag-matches, and emits only the relevant standards. Do NOT reference a
   vague "prompt-build" seam borrowed from a different subsystem.
2. **(Wording) Invariant #3:** swap "must not fight the compression layer" → "coordinate with
   the terse/lean_code directive append (`alfred.ts:393-411`)." The compression layer
   (`tool-middleware.ts`) operates only on tool-output bytes at the `invokeTool` boundary —
   never on system-prompt text, so there is no overlapping seam there.
3. **Pin the always-on core concretely (cite line ranges, not categories):** `CLAUDE.md:1-110`
   (the "MULTI-AGENT WORKTREE DISCIPLINE" + "TASK MANAGEMENT — USE THE NATIVE BOARD" blocks,
   already framed "READ THIS FIRST") is injected unconditionally. `CLAUDE.md:110-299` (Commands,
   Architecture, Constraints, Env Vars, Schema, Key Files, Endpoints, Hive Actions, Wiki) is
   relevance-gateable. **Drop "security"/broker-secrets from the standards set** — that content
   does NOT exist in CLAUDE.md today (it lives in per-agent system prompts); authoring it here
   would violate the reorg-only invariant. If it must be added, flag it explicitly as a scope
   addition — do not smuggle it in under "split."
4. **Fail-safe must cover selector/hook failure, not just an unmatched standard.** Hook
   error/timeout/parse-failure on `index.yml` → fall back to the **full monolithic file** (or
   at minimum the always-on core), NEVER to empty. A crashed hook degrading to zero context is
   strictly worse than today's always-inject-everything behavior.

**Minor (non-blocking):** reuse the jaccard-similarity pattern at `src/skills/collisions.ts:48-51`
for tag-match v1 (don't invent matching code); freshness guard = **boot-time check primary**
(origin push is broken, CI would be inert), CI optional secondary; file-drop export tier stays
deferred to a P2 spec (different consumer — Antigravity `.agent/`).

Own worktree, stop-at-checkpoint, post-build A.S.A.G.I gate before merge.

---

## 1. Problem
Our conventions live in a **monolithic `CLAUDE.md`** that every agent ingests whole, every
turn. That's the exact anti-pattern the token-optimization layer (already in main) exists to
fight — we pay full-context tokens for conventions 90% of which are irrelevant to any given
task. Two external repos independently converged on the fix.

## 2. Pattern to absorb
- **agent-os:** a `standards/` folder of small, single-topic convention docs + an
  `index.yml`, and an **inject-only-what's-relevant** step — pull the 2–5 standards that
  apply to the current task, not the whole book.
- **hermes:** the same for skills, plus a **freshness-check CI** that opens an issue when
  the index drifts from the files (guards against a stale index silently mis-routing).

## 3. Design
1. **Split `CLAUDE.md`** into `standards/*.md` — one concern per file (git-workflow,
   worktree-isolation, review-gate-discipline, broker-secrets, spec-format, etc.).
2. **`standards/index.yml`** — id → {title, path, applies-when tags/keywords}.
3. **Relevance injection** at prompt-build: select the standards whose tags match the task,
   inject only those. Dovetails with the existing `terse`/`lean_code` directive plumbing.
4. **Freshness guard** — a check (CI or boot-time) that fails/warns if `index.yml` references
   a missing file or a file lacks an index entry.
5. **(Byproduct) file-drop export tier** — emit the same `standards/` set into a closed
   tool's watched convention dir (e.g. Antigravity `.agent/`) so we get break-proof shallow
   integration for tools we can't drive at runtime. Optional Phase 2 of this spec.

## 4. Invariants
- **No behavior change to agents** — same conventions, delivered leaner. A missing/unmatched
  standard must fail **safe** (inject the core always-on set), never drop a critical rule.
- The always-on core (security, worktree, git) is injected unconditionally; only the
  situational standards are relevance-gated.
- Must not fight the compression layer — coordinate at the same prompt-build seam.

## 5. Open questions for the gate
1. Relevance selection: keyword/tag match (cheap, deterministic) vs embedding similarity
   (smarter, costs a lookup)? Lean tag-match for v1.
2. What's the always-on core set that's never relevance-gated?
3. Does the file-drop export tier belong here or as its own later spec? (Lean: defer to P2.)

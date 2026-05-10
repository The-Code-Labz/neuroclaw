# Auto Sub-Agent Delegation — Design Spec
**Date:** 2026-05-10  
**Status:** Approved

## Goal

Make every agent automatically delegate work to sub-agents when a task has independent components — without waiting to be asked. Parallel delegation is the default, not an opt-in. Only the primary orchestrator spawns sub-agents; sub-agents return structured output, not prose.

---

## What Changes

Two files, additive only:

| File | Change |
|---|---|
| `src/agent/alfred.ts` | Add `buildAutoSubAgentSection()` helper; append to both `buildOrchestratorPrompt()` and the dynamic block added to non-Alfred agents |
| `src/tools/registry.ts` | Rewrite `run_subtask` tool `description` field to be directive |

No new files. No config flags. No schema changes.

---

## Delegation Rules (injected into every agent's system prompt)

### When to delegate

Agents MUST call `run_subtask` when any of the following apply:

- Task involves multiple independent operations
- Separate expertise domains are involved (e.g. research + implementation, analysis + writing)
- Context can be partitioned efficiently into discrete chunks
- Work can execute in parallel (steps don't depend on each other's output)

### Parallel-first mandate

Do NOT perform large independent subtasks sequentially when they can be delegated in parallel. Call `run_subtask` multiple times **in the same turn** — one invocation per independent component. The LLM must not process one sub-task itself and then spawn the next; it spawns all of them before producing its own response.

### Spawn depth constraint

Only the primary agent receiving the user's request may spawn sub-agents. Sub-agents do not spawn further sub-agents. (Enforced by the existing `gateSubAgent` depth check; this rule makes the intent explicit in the prompt.)

### Agent main response format

When delegating, the main response must be brief:
- State what was delegated
- List task IDs
- Do not produce the work itself

The agent synthesizes results when sub-agents complete. It does not duplicate their output.

### Sub-agent output format

Sub-agents must return structured, concise output — not conversational explanations:

| Work type | Required format |
|---|---|
| Findings / research | Bullet points or JSON |
| Code changes | Diffs or patches |
| Analysis | Structured summary |
| Data | JSON or table |
| Prose | Only if user explicitly requested it |

---

## `buildAutoSubAgentSection()` — Exact Text

```
## Auto Sub-Agent Delegation — MANDATORY

**When to delegate:**
- Tasks involve multiple independent operations
- Separate expertise domains are involved
- Context can be partitioned efficiently
- Work can execute in parallel

**Rules:**
- Do NOT perform large independent subtasks sequentially when they can be delegated in parallel.
  Call run_subtask multiple times in the SAME turn — one per independent component.
- Only you (the primary agent receiving the user's request) may spawn sub-agents.
  Sub-agents do not spawn further sub-agents.
- Your main response must be brief: state what you delegated and the task IDs.
  Sub-agents handle the work. You synthesize when they complete.

**Sub-agent output format:**
Sub-agents must return concise, structured output — NOT conversational explanations:
- Findings → bullet points or JSON
- Code changes → diffs or patches
- Analysis → structured summary
- Data → JSON or table
Only produce prose if the user explicitly requested an explanation.

**Delegation triggers (MUST use run_subtask):**
- "Research X and write Y" → parallel: research sub-agent + writing sub-agent
- "Analyze code and suggest improvements" → analysis sub-agent
- "Build a feature and document it" → parallel: coding sub-agent + docs sub-agent
- Any task with independent operations that don't need each other's output first
```

---

## Updated `run_subtask` Tool Description

**Current:**
> "Spawn a non-blocking sub-agent to handle a task in an isolated context. The sub-agent runs in the background — you receive a task ID immediately and can continue responding. Results appear in Hive Mind and the Tasks page."

**New:**
> "Spawn a sub-agent for a discrete, independent task. CALL THIS in parallel (multiple times per turn) when your task has independent components across different domains. Sub-agents return structured output (JSON, diffs, summaries) — not prose. Only the primary agent may call this; sub-agents cannot spawn further sub-agents."

---

## Injection Points in alfred.ts

`buildAutoSubAgentSection()` is appended in two places:

1. **`buildOrchestratorPrompt()`** — Alfred's prompt (already has AGENT_COMMS_GUIDANCE and SPAWN_GUIDANCE_TEXT; auto-delegation section follows)
2. **The dynamic block appended to non-Alfred agents at chat time** — currently `buildTeamSection()` output is appended to `history[0]`; `buildAutoSubAgentSection()` is appended after it

The section is intentionally placed last in each prompt so it reads as the final behavioral directive.

---

## What This Does NOT Change

- The `gateSubAgent` depth check — sub-agents physically cannot call `run_subtask` (depth gate blocks it)
- The triage model selection — provider/model chosen by `triageSubAgentModel()` as before
- The Hive Mind logging — `subtask_started`, `subtask_triage`, `subtask_complete`, `subtask_failed` unchanged
- Agent system prompts stored in the DB — only dynamic sections are affected
- CLI-provider agents (Codex, Claude CLI paths) — these don't build a `toolCtx` so they never see the tool list; unchanged

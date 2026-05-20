# Self-Learning Skill Forge & User Profiler Design

**Date:** 2026-05-20
**Status:** Approved
**Inspired by:** [Hermes Agent](https://github.com/NousResearch/hermes-agent) — autonomous skill generation and user modeling patterns

---

## Goal

Enable NeuroClaw agents to learn continuously: automatically authoring reusable skill files after solving complex tasks, and building a persistent model of the user that personalizes every agent interaction.

---

## Components

### 1. SkillForge (`src/system/skill-forge.ts`)

Generates `.md` skill files after complex tasks complete. Two entry points share the same generation core:

- **Post-task path:** Called at the end of `chatStream()` when the session segment meets the complexity gate
- **Dream Cycle path:** Called during the nightly promotion pass when a procedural memory recurs 3+ times

**Complexity gate** (post-task path — both conditions must be true):
- The session segment produced ≥ 3 tool calls OR the assistant response contained multi-step reasoning
- No existing skill in any loaded root has keyword overlap > 0.6 with the task domain (checked against all skill `description` frontmatter fields)

**Generation:** Single LLM call. Input: the conversation segment (user turn + tool calls + assistant response). Output: a `.md` skill file in NeuroClaw's standard format.

**Output location:** `skills/generated/<slug>.md`

The skill-loader's existing 30s TTL cache picks up new files automatically — no restart required.

**Skill file format:**

```markdown
---
name: <kebab-case-slug>
description: <one-line description — used for novelty deduplication>
generated: true
generated_at: <ISO timestamp>
version: 1
source_session: <session_id>
---

# <Title>

<Concise, reusable procedure derived from the task. Steps only — no task-specific detail.>
```

**Failure handling:** Wrapped in try/catch. Failures are logged to hive-mind as `skill_forge_failed` with metadata `{ reason, session_id }` and silently dropped — never surfaced to the user.

**Hive-mind events:**
- `skill_authored` — post-task skill written successfully
- `skill_promoted_from_memory` — Dream Cycle promoted a procedural memory to a skill
- `skill_forge_failed` — generation failed (logged only)

---

### 2. UserProfiler (`src/system/user-profiler.ts`)

Builds and maintains a persistent model of the user across sessions. Runs after every `chatStream()` turn regardless of complexity.

**Extraction:** Single LLM call on the last user+assistant exchange. Extracts up to four memory records per turn:

| Dimension | Example |
|---|---|
| `preference` | Prefers concise responses; dislikes step-by-step narration |
| `domain` | Strong TypeScript background; familiar with SQLite schema design |
| `pattern` | Uses `@AgentName` routing for delegation; structures requests as bullet lists |
| `goal` | Currently building self-learning infrastructure for NeuroClaw |

**Storage:** Existing `memories` table with `type: 'user_model'`. One row per dimension — not a single blob. This lets the Dream Cycle's existing merge/prune logic compact stale or duplicate user model entries alongside all other memory types.

**Injection:** `UserProfiler.getContext()` is called inside `buildOrchestratorPrompt()` in `alfred.ts`. Returns a 2-3 line plain-text summary prepended to the system prompt:

```
User context: Prefers concise responses. Strong TypeScript background, skip basics.
Currently focused on NeuroClaw multi-agent orchestration. Uses @AgentName routing often.
```

Called fresh on every turn — consistent with Alfred's existing pattern of rebuilding the full system prompt from the live DB each call.

**Scoping:** `user_model` memories are stored against the requesting user identity. They are never shared across different users in a multi-user deployment.

---

### 3. Skill Loader Integration (`src/skills/skill-loader.ts`)

Add `skills/generated/` as a discovery root alongside the existing four roots (project-local, user-global, installed, plugins).

Generated skills are distinguishable from hand-authored skills via the `generated: true` frontmatter flag. No other changes to skill-loader behavior.

---

### 4. Dream Cycle Hook (`src/memory/dream-cycle.ts`)

One addition to the existing procedural memory promotion pass:

```
For each procedural memory with recurrence_count >= 3:
  existing behavior: promote to semantic
  new behavior: also call SkillForge.generateFromMemory(memory)
```

`generateFromMemory()` uses the same novelty check and generation logic as the post-task path. The memory's `body` field is the LLM input. Output written to `skills/generated/` as usual.

---

### 5. Alfred Wiring (`src/agent/alfred.ts`)

Two changes:

1. **Post-response calls** — after `chatStream()` yields its final token, fire both `SkillForge.evaluate()` and `UserProfiler.update()` as non-blocking async calls (no `await`). Errors from either are caught internally and never propagate.

2. **System prompt injection** — inside `buildOrchestratorPrompt()`, call `await UserProfiler.getContext()` and prepend the result to the prompt string before returning.

---

## Data Flow

```
User message
    │
    ▼
chatStream() ──► streams tokens to client
    │
    ├──► SkillForge.evaluate(segment)        [non-blocking]
    │       complexity gate passes?
    │       novelty check passes?
    │       └─► LLM generates skill
    │       └─► writes skills/generated/<slug>.md
    │       └─► hive-mind: skill_authored
    │
    └──► UserProfiler.update(turn)           [non-blocking]
            └─► LLM extracts dimensions
            └─► upserts memories (type: user_model)

Next turn — buildOrchestratorPrompt():
    UserProfiler.getContext() ──► prepended to system prompt

Nightly — Dream Cycle:
    procedural memory recurs 3+x
    └──► SkillForge.generateFromMemory(memory)
    └──► writes skills/generated/<slug>.md
    └──► hive-mind: skill_promoted_from_memory
```

---

## File Inventory

| Action | File | Change |
|---|---|---|
| Create | `src/system/skill-forge.ts` | New module |
| Create | `src/system/user-profiler.ts` | New module |
| Modify | `src/skills/skill-loader.ts` | Add `skills/generated/` root |
| Modify | `src/agent/alfred.ts` | Wire post-response calls + inject user context |
| Modify | `src/memory/dream-cycle.ts` | Add skill promotion step |
| Create | `skills/generated/.gitkeep` | Ensure directory is tracked |

---

## Key Constraints

- **Non-blocking:** Both SkillForge and UserProfiler must never `await` inside `chatStream()`. Fire-and-forget only.
- **No new LLM client:** Reuse `getClient()` from `openai-client.ts`. Use `VOIDAI_MODEL` (same as decomposer).
- **Idempotent skill writes:** Before writing, check if `skills/generated/<slug>.md` already exists. If it does, skip (version bumping is a future concern).
- **Dream Cycle safety:** `generateFromMemory()` is wrapped in the same try/catch as the post-task path. A skill forge failure must never interrupt the Dream Cycle sweep.
- **Skill quality:** The LLM prompt for generation must explicitly instruct: write reusable steps only, strip all task-specific names/values, keep under 400 words.

---

## Out of Scope (Future)

- Feedback loop: rating skill-use outcomes and rewriting skill files when they underperform
- Skill versioning: diffing v1 vs v2 of a generated skill
- Skills Hub: exporting generated skills to agentskills.io
- Per-agent user profiles: today the profile is global; per-agent modeling is a future refinement

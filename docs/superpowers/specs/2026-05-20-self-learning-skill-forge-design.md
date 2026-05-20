# Self-Learning Skill Forge & User Profiler Design

**Date:** 2026-05-20
**Status:** Approved (rev 2 — post code-review amendments)
**Inspired by:** [Hermes Agent](https://github.com/NousResearch/hermes-agent) — autonomous skill generation and user modeling patterns

---

## Goal

Enable NeuroClaw agents to learn continuously: automatically authoring reusable skill files after solving complex tasks, and building a persistent model of the user that personalizes every agent interaction.

---

## Components

### 1. SkillForge (`src/system/skill-forge.ts`)

Generates skill entries after complex tasks complete. Two entry points share the same generation core:

- **Post-task path:** Called at the end of `chatStream()` when the session segment meets the complexity gate
- **Dream Cycle path:** Called during the nightly promotion pass when an episodic memory group hits 3+ recurrences and is promoted to `procedural`

**Complexity gate** (post-task path — both conditions must be true):
- The session segment produced ≥ 3 tool calls **OR** the assistant's final response was ≥ 400 tokens (heuristic for multi-step reasoning — no extra LLM call)
- No existing skill across all loaded roots has keyword overlap > 0.6 with the task domain (checked against all skill `description` frontmatter fields from `getAllSkills()`)

**Generation:** Single LLM call. Input: the conversation segment (user turn + tool calls + assistant response). LLM returns a JSON object:
```json
{
  "name": "kebab-case-slug",
  "description": "one-line description",
  "body": "Concise, reusable procedure. Steps only — no task-specific names/values. Under 400 words."
}
```

**Skill creation:** SkillForge calls the existing `createSkill()` export from `skill-loader.ts` — **not** raw file writes. `createSkill()` handles the `<name>/SKILL.md` folder structure, frontmatter encoding, and 30s cache invalidation automatically. Generated skills pass `triggers: []`, `tools: []`, `scripts: []` — the loader handles their absence gracefully (confirmed in loader code).

**Idempotency:** `createSkill()` throws if a skill with that name already exists. SkillForge catches this and skips silently. Near-duplicate skills with different names are a known medium-priority risk; deduplication by content hash is deferred to a future iteration.

**Failure handling:** Wrapped in try/catch. Failures are logged to hive-mind as `skill_forge_failed` with metadata `{ reason, session_id }` and silently dropped — never surfaced to the user.

**Hive-mind events:**
- `skill_authored` — post-task skill created successfully
- `skill_promoted_from_memory` — Dream Cycle promoted a procedural memory to a skill
- `skill_forge_failed` — generation or creation failed (logged only)

---

### 2. UserProfiler (`src/system/user-profiler.ts`)

Builds and maintains a persistent model of the user across sessions. Runs after every **5th** `chatStream()` turn (throttled — not every turn) to avoid stacking background LLM calls on active sessions.

**Extraction:** Single LLM call on the last user+assistant exchange. Extracts up to four memory records per run:

| Dimension | Example |
|---|---|
| `preference` | Prefers concise responses; dislikes step-by-step narration |
| `domain` | Strong TypeScript background; familiar with SQLite schema design |
| `pattern` | Uses `@AgentName` routing for delegation; structures requests as bullet lists |
| `goal` | Currently building self-learning infrastructure for NeuroClaw |

**Storage:** Existing `memories` table with `type: 'user_model'`. One row per dimension — not a single blob. This lets the Dream Cycle's existing Jaccard deduplication compact stale or duplicate user model entries alongside all other memory types.

**Injection:** `UserProfiler.getContext()` is called inside `buildOrchestratorPrompt()` in `alfred.ts`. Returns a 2-3 line plain-text summary prepended to the system prompt.

**Sanitization (prompt injection guard):** Before prepending, the summary is stripped of any content resembling instructions, role directives, or meta-commands. Specifically: lines containing `ignore`, `disregard`, `you are`, `your role`, `assistant:`, `system:`, or markdown code fences are dropped. The remaining lines are joined as plain prose.

```
User context: Prefers concise responses. Strong TypeScript background, skip basics.
Currently focused on NeuroClaw multi-agent orchestration. Uses @AgentName routing often.
```

Called fresh on every turn — consistent with Alfred's existing pattern of rebuilding the full system prompt from the live DB each call.

**Scoping:** `user_model` memories are stored against the requesting user identity. They are never shared across different users in a multi-user deployment.

---

### 3. Skill Loader Integration (`src/skills/skill-loader.ts`)

No changes to the discovery roots. SkillForge calls the existing `createSkill()` export which writes into the project-local root (`.claude/skills/` by default) using the standard `<name>/SKILL.md` folder structure. Generated skills are distinguishable from hand-authored skills via a `generated: true` frontmatter field that `createSkill()` will pass through.

The `.gitkeep` placeholder is not needed — `createSkill()` creates the folder on demand.

---

### 4. Dream Cycle Hook (`src/memory/dream-cycle.ts`)

One addition inside `transformMemories()` (Step 3), at the `group.length >= 3` branch (line ~224):

```typescript
// existing
const newType = group.length >= 3 ? 'procedural' : 'semantic';
upd.run(newType, newSalience, head.id);

// new — after the DB update, attempt skill promotion (non-blocking, swallowed)
if (newType === 'procedural') {
  SkillForge.generateFromMemory(head).catch(() => {});
}
```

`generateFromMemory()` uses the same novelty check and `createSkill()` path as the post-task entry point. The memory's `title + summary` fields are the LLM input context.

---

### 5. Alfred Wiring (`src/agent/alfred.ts`)

Two changes:

1. **Post-response calls** — after `chatStream()` yields its final token, fire both `SkillForge.evaluate()` and `UserProfiler.update()` as non-blocking async calls (no `await`). Errors from either are caught internally and never propagate.

2. **System prompt injection** — inside `buildOrchestratorPrompt()`, call `await UserProfiler.getContext()` and prepend the sanitized result to the prompt string before returning.

---

## Data Flow

```
User message
    │
    ▼
chatStream() ──► streams tokens to client
    │
    ├──► SkillForge.evaluate(segment)        [non-blocking]
    │       tool_calls >= 3 OR response >= 400 tokens?
    │       novelty check passes (getAllSkills() overlap < 0.6)?
    │       └─► LLM returns { name, description, body }
    │       └─► createSkill() → .claude/skills/<name>/SKILL.md
    │       └─► hive-mind: skill_authored
    │
    └──► UserProfiler.update(turn)           [non-blocking, every 5th turn]
            └─► LLM extracts dimensions
            └─► upserts memories (type: user_model)

Next turn — buildOrchestratorPrompt():
    UserProfiler.getContext() → sanitize → prepend to system prompt

Nightly — Dream Cycle transformMemories() Step 3:
    group.length >= 3 → newType = 'procedural'
    └──► SkillForge.generateFromMemory(head)   [non-blocking, catch swallowed]
    └──► createSkill() → .claude/skills/<name>/SKILL.md
    └──► hive-mind: skill_promoted_from_memory
```

---

## File Inventory

| Action | File | Change |
|---|---|---|
| Create | `src/system/skill-forge.ts` | New module |
| Create | `src/system/user-profiler.ts` | New module |
| Modify | `src/agent/alfred.ts` | Wire post-response calls + inject user context |
| Modify | `src/memory/dream-cycle.ts` | Add skill promotion call in `transformMemories()` Step 3 |

No changes to `src/skills/skill-loader.ts` — `createSkill()` is called directly, not via a new root.

---

## Key Constraints

- **Non-blocking:** Both SkillForge and UserProfiler must never `await` inside `chatStream()`. Fire-and-forget only.
- **No new LLM client:** Reuse `getClient()` from `openai-client.ts`. Use `VOIDAI_MODEL` (same as decomposer).
- **No raw file writes:** SkillForge must use `createSkill()` from `skill-loader.ts`, not `fs.writeFileSync`. This ensures correct folder structure and cache invalidation.
- **Idempotency via createSkill():** Duplicate name → caught exception → skip. Content-level deduplication is a future concern.
- **UserProfiler throttle:** Maximum one extraction run per 5 turns. Turn counter tracked in module state (reset per session).
- **Dream Cycle safety:** `generateFromMemory()` is non-blocking with `.catch(() => {})`. A skill forge failure must never interrupt the Dream Cycle sweep.
- **Skill quality gate:** LLM prompt must instruct: reusable steps only, strip all task-specific names/values, under 400 words. If LLM returns empty `body`, skip without writing.
- **Prompt injection guard:** `getContext()` output is sanitized before prepending. Strip lines with instruction-like patterns before injecting into system prompt.

---

## Out of Scope (Future)

- Feedback loop: rating skill-use outcomes and rewriting skill files when they underperform
- Skill versioning: diffing v1 vs v2 of a generated skill; content-hash deduplication to prevent near-duplicate accumulation
- Skills Hub: exporting generated skills to agentskills.io
- Per-agent user profiles: today the profile is global; per-agent modeling is a future refinement

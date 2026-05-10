# Auto Sub-Agent Delegation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every agent automatically delegate independent work to parallel sub-agents by injecting mandatory delegation guidance into all agent system prompts.

**Architecture:** Add `buildAutoSubAgentSection()` to `src/agent/alfred.ts` and append it inside `buildOrchestratorPrompt()` and `buildTeamSection()` — both builders are already called at every prompt-refresh site, so fixing the builders fixes all code paths. Update the `run_subtask` tool description in `src/tools/registry.ts` to be directive.

**Tech Stack:** TypeScript, existing alfred.ts prompt builder pattern.

---

## File Map

| Action | File | Change |
|---|---|---|
| Modify | `src/agent/alfred.ts` | Add `buildAutoSubAgentSection()`, append in `buildOrchestratorPrompt()` and `buildTeamSection()` |
| Modify | `src/tools/registry.ts` | Rewrite `run_subtask` `description` string |

---

## Task 1: Add buildAutoSubAgentSection() and wire it into both prompt builders

**Files:**
- Modify: `src/agent/alfred.ts`

- [ ] **Step 1: Read the current buildTeamSection function**

```bash
grep -n "function buildTeamSection\|function buildOrchestratorPrompt\|buildArchonSection\|buildAutoSubAgent" src/agent/alfred.ts | head -20
```

Confirm `buildTeamSection` ends at approximately line 220 and `buildOrchestratorPrompt` ends around line 142.

- [ ] **Step 2: Add buildAutoSubAgentSection() function**

Find the line:

```typescript
function buildArchonSection(agentName: string, isOrchestrator: boolean): string {
```

Insert the new function immediately before it:

```typescript
function buildAutoSubAgentSection(): string {
  return (
    '\n\n---\n## Auto Sub-Agent Delegation — MANDATORY\n\n' +
    '**When to delegate:**\n' +
    '- Tasks involve multiple independent operations\n' +
    '- Separate expertise domains are involved\n' +
    '- Context can be partitioned efficiently\n' +
    '- Work can execute in parallel\n\n' +
    '**Rules:**\n' +
    '- Do NOT perform large independent subtasks sequentially when they can be delegated in parallel.\n' +
    '  Call run_subtask multiple times in the SAME turn — one per independent component.\n' +
    '- Only you (the primary agent receiving the user\'s request) may spawn sub-agents.\n' +
    '  Sub-agents do not spawn further sub-agents.\n' +
    '- Your main response must be brief: state what you delegated and the task IDs.\n' +
    '  Sub-agents handle the work. You synthesize when they complete.\n\n' +
    '**Sub-agent output format:**\n' +
    'Sub-agents must return concise, structured output — NOT conversational explanations:\n' +
    '- Findings → bullet points or JSON\n' +
    '- Code changes → diffs or patches\n' +
    '- Analysis → structured summary\n' +
    '- Data → JSON or table\n' +
    'Only produce prose if the user explicitly requested an explanation.\n\n' +
    '**Delegation triggers (MUST use run_subtask):**\n' +
    '- "Research X and write Y" → parallel: research sub-agent + writing sub-agent\n' +
    '- "Analyze code and suggest improvements" → analysis sub-agent\n' +
    '- "Build a feature and document it" → parallel: coding sub-agent + docs sub-agent\n' +
    '- Any task with independent operations that don\'t need each other\'s output first'
  );
}

```

- [ ] **Step 3: Append to buildOrchestratorPrompt()**

Find the return statement in `buildOrchestratorPrompt()`. It currently ends with:

```typescript
    buildArchonSection('Alfred', true)
  );
}
```

Change it to:

```typescript
    buildArchonSection('Alfred', true) +
    buildAutoSubAgentSection()
  );
}
```

- [ ] **Step 4: Append to buildTeamSection()**

Find the return statement in `buildTeamSection()`. It currently reads:

```typescript
  return teamSection + buildBrowserlessSection() + buildTaskSection(currentAgent?.name ?? 'this agent') + buildMemorySection() + buildArchonSection(currentAgent?.name ?? 'this agent', false);
```

Change it to:

```typescript
  return teamSection + buildBrowserlessSection() + buildTaskSection(currentAgent?.name ?? 'this agent') + buildMemorySection() + buildArchonSection(currentAgent?.name ?? 'this agent', false) + buildAutoSubAgentSection();
```

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

Expected: no output (zero errors).

- [ ] **Step 6: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(sub-agent): inject auto-delegation guidance into all agent prompts"
```

---

## Task 2: Update run_subtask tool description

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Find the current description**

```bash
grep -n "run_subtask\|Spawn a non-blocking" src/tools/registry.ts | head -5
```

The tool is registered around line 1509. The `description` field currently reads:
`'Spawn a non-blocking sub-agent to handle a task in an isolated context. The sub-agent runs in the background — you receive a task ID immediately and can continue responding. Results appear in Hive Mind and the Tasks page.'`

- [ ] **Step 2: Replace the description**

Find:

```typescript
    description: 'Spawn a non-blocking sub-agent to handle a task in an isolated context. The sub-agent runs in the background — you receive a task ID immediately and can continue responding. Results appear in Hive Mind and the Tasks page.',
```

Replace with:

```typescript
    description: 'Spawn a sub-agent for a discrete, independent task. CALL THIS in parallel (multiple times per turn) when your task has independent components across different domains. Sub-agents return structured output (JSON, diffs, summaries) — not prose. Only the primary agent may call this; sub-agents cannot spawn further sub-agents.',
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

Expected: no output (zero errors).

- [ ] **Step 4: Commit**

```bash
git add src/tools/registry.ts
git commit -m "feat(sub-agent): make run_subtask description directive — parallel-first, structured output"
```

---

## Task 3: Push

- [ ] **Step 1: Final type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

- [ ] **Step 2: Push**

```bash
git push origin main
```

Expected: `main -> main` with 2 new commits.

---

## Summary

| Task | Files | What |
|---|---|---|
| 1 | `alfred.ts` | `buildAutoSubAgentSection()` + wire into both prompt builders |
| 2 | `registry.ts` | Directive `run_subtask` description |
| 3 | — | Push |

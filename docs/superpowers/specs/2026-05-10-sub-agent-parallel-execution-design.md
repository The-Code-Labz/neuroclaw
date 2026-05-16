# Sub-Agent Parallel Execution — Design Spec
**Date:** 2026-05-10  
**Status:** Approved

## Goal

Enable every agent in NeuroClaw to spawn non-blocking sub-agents that handle discrete tasks in isolated contexts — relieving context window pressure, increasing task throughput, and keeping the parent agent fully interactive while sub-agents work in the background.

Sub-agents use a model triage system that selects the right provider and model (Codex, Claude CLI, VoidAI, Ollama/Kimi K2) based on task type and complexity.

---

## Architecture

Three new files, one new tool, zero changes to existing spawn/background-task paths:

```
src/system/sub-agent-triage.ts    — provider + model selection
src/system/sub-agent-runner.ts    — isolated execution harness
src/tools/sub-agent-tool.ts       — run_subtask tool definition
src/agent/codex-client.ts         — thin Codex CLI dispatch wrapper
```

**How it fits together:**

```
Agent (any) calls run_subtask(task, context)
  ↓
sub-agent-triage.ts → resolves { provider, model, complexity }
  ↓
sub-agent-runner.ts → creates DB task record → fires non-blocking Promise
  ↓
Agent immediately returns to user (non-blocking)

Background Promise:
  sub-agent-runner.ts spins up isolated 3-message history
  → dispatches to resolved provider (Codex / Claude CLI / VoidAI / Ollama)
  → on complete: updates task record + logs to Hive Mind + emits SSE
```

**Depth limit:** Sub-agents do not receive the `run_subtask` tool. No recursive chains (depth = 1 max). The runner passes `spawnDepth: 1` into the tool context when building the sub-agent's tool list; `registry.ts` suppresses `run_subtask` when `toolCtx.spawnDepth >= 1`.

---

## Model Triage

`triageSubAgentModel(taskText, parentAgent)` runs three keyword-scoring passes to resolve `{ provider, model, complexity }`.

### Provider Selection (Pass 1 — task signal)

| Task Signal | Provider | Trigger Keywords |
|---|---|---|
| Code | Codex | implement, code, write, fix, refactor, build, script, function, debug |
| Reasoning | Claude CLI | analyze, research, summarize, explain, review, compare, plan, investigate |
| General | VoidAI | *(no strong signal — default)* |

### Complexity Selection (Pass 2 — depth signal)

| Complexity | Keywords |
|---|---|
| Simple | quick, brief, check, lookup, summarize, list, short |
| Complex | deep, thorough, full, complete, comprehensive, detailed, multi-step, architecture |
| Frontier | critical, production, novel, groundbreaking, mission, enterprise, best possible, highest quality |

Tie → defaults to **simple** (cheaper). Priority: frontier > complex > simple.

### Resolved Models (Pass 3 — matrix lookup)

| Task Signal | Provider | Simple | Complex | Frontier |
|---|---|---|---|---|
| Code | Codex | `gpt-5.4-mini` | `gpt-5.4` | `gpt-5.5` |
| Reasoning | Claude CLI | `claude-haiku-4-5` | `claude-sonnet-4-6` | `claude-opus-4` or `kimi-k2:6` |
| General | VoidAI | `gpt-4.1` | `gpt-5.4` | `gpt-5.5` or `kimi-k2:6` |

**Kimi K2 (`kimi-k2:6` via Ollama)** is a frontier-tier alternative selected when:
- Claude CLI is unavailable or rate-limited, OR
- Task text explicitly names `kimi` or `ollama`, OR
- `PREFER_KIMI_FRONTIER=true` env var is set

Otherwise frontier defaults to `claude-opus-4` (reasoning) or `gpt-5.5` (general).

The resolved `{ provider, model, complexity }` is logged to Hive Mind as `subtask_triage`.

---

## The `run_subtask` Tool

Injected into every active agent's tool list via `src/tools/registry.ts`.

### Signature

```typescript
run_subtask({
  task: string,         // what to do — becomes the sub-agent's user message
  context: string,      // relevant context from parent (≤2k tokens, no full history)
  agent_name?: string,  // optional: route to a specific specialist by name
  priority?: "simple" | "complex" | "frontier"  // manual triage override
})
```

### Return value (immediate)

```
"SubAgent spawned [task-id: abc123] — tracking in Hive Mind"
```

Parent agent is unblocked. It continues responding to the user.

---

## Data Flow

```
1. Agent calls run_subtask(task, context)
2. sub-agent-triage.ts → { provider, model, complexity }
3. sub-agent-runner.ts:
     → creates DB task record (status: "doing", metadata: { isSubAgent, parentAgentId, provider, model })
     → logs Hive Mind: subtask_started
     → fires non-blocking Promise (no await)
4. run_subtask returns task-id string to agent immediately

Background Promise:
     → builds isolated history:
         [0] system prompt (specialist or Alfred's sub-agent persona)
         [1] user: context block (≤2k tokens)
         [2] user: task description
     → dispatches to resolved provider:
         Codex      → codex-client.ts
         Claude CLI → streamClaudeCliChat() (existing)
         VoidAI     → getClient().chat.completions.create()
         Ollama     → getOllamaClient()
     → on complete:
         → updates task record: status "done", output = result text
         → logs Hive Mind: subtask_complete { taskId, summary, provider, model }
         → emits task_complete SSE → dashboard Tasks + Live Activity pages
     → on error:
         → updates task record: status "failed", error = error message
         → logs Hive Mind: subtask_failed { taskId, error }
         → emits task_failed SSE
```

### Context Isolation

Sub-agents never touch `sessionHistories`. They receive a clean 3-message history. The parent's conversation history does not grow with sub-agent results. This is the mechanism that relieves context window pressure.

---

## Visibility & Monitoring

Sub-agent activity surfaces via:
- **Hive Mind** — `subtask_started`, `subtask_triage`, `subtask_complete`, `subtask_failed` actions visible in Live Activity
- **Task record** — appears in Tasks page with `isSubAgent: true` metadata, status updates in real time via existing task SSE stream
- **No main chat pollution** — parent agent only sees the immediate spawn confirmation, not the sub-agent's full output stream

---

## Integration Points

### New files
| File | Purpose |
|---|---|
| `src/system/sub-agent-triage.ts` | `triageSubAgentModel()` — provider + model resolution |
| `src/system/sub-agent-runner.ts` | `runSubAgent()` — isolated execution harness |
| `src/tools/sub-agent-tool.ts` | `run_subtask` tool definition |
| `src/agent/codex-client.ts` | Thin Codex CLI dispatch wrapper |

### Modified files (additive only)
| File | Change |
|---|---|
| `src/tools/registry.ts` | Register `run_subtask`; suppress at `spawnDepth >= 1` |
| `src/tools/adapters/openai.ts` | Add dispatch case for `run_subtask` |
| `src/system/hive-mind.ts` | Add `subtask_started`, `subtask_triage`, `subtask_complete`, `subtask_failed` action types |

### Unchanged
`spawner.ts`, `background-tasks.ts`, `decomposer.ts`, `context-compactor.ts`, `alfred.ts`, `db.ts` — no schema changes, no modifications to existing paths.

---

## Environment Variables

| Variable | Default | Notes |
|---|---|---|
| `PREFER_KIMI_FRONTIER` | `false` | Use Kimi K2 instead of Claude Opus / GPT-5.5 at frontier tier |
| `SUB_AGENT_CONTEXT_LIMIT` | `2000` | Max tokens injected as context into sub-agent (tokens, not chars) |

---

## Error Handling

- Provider unavailable → triage falls back one tier (frontier → complex model)
- Claude CLI auth/rate error → falls back to VoidAI at same complexity tier
- Sub-agent task failure → logged to Hive Mind, task marked failed, parent is not interrupted
- Context string exceeding limit → truncated with a trailing `[...truncated]` marker

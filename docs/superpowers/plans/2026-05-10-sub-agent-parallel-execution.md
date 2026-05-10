# Sub-Agent Parallel Execution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every NeuroClaw agent a `run_subtask` tool that spawns isolated, non-blocking sub-agents with automatic model triage across Codex, Claude CLI, VoidAI, and Ollama/Kimi K2.

**Architecture:** A dedicated `sub-agent-triage.ts` resolves provider+model from task text; `sub-agent-runner.ts` fires a non-blocking Promise that runs the sub-agent in an isolated 3-message context and writes results to Hive Mind + the tasks table. The `run_subtask` tool is registered in `registry.ts` and automatically dispatched via the existing OpenAI adapter — no new dispatch code needed.

**Tech Stack:** TypeScript, existing `streamCodexCliChat` / `streamClaudeCliChat` providers, `getOllamaClient()` / `getClient()` OpenAI-compat clients, SQLite tasks table, Hive Mind EventEmitter SSE.

---

## File Map

| Action | File | Purpose |
|---|---|---|
| Create | `src/system/sub-agent-triage.ts` | `triageSubAgentModel()` — keyword scoring → provider + model |
| Create | `src/system/sub-agent-runner.ts` | `runSubAgentAsync()` — isolated execution harness |
| Modify | `src/tools/context.ts` | Add `spawnDepth?: number` field |
| Modify | `src/system/hive-mind.ts` | Add 4 new HiveAction union members |
| Modify | `src/tools/registry.ts` | Register `run_subtask` tool with depth gate |
| Modify | `src/agent/alfred.ts` | Pass `spawnDepth` into all 4 `toolCtx` constructions |
| Modify | `src/config.ts` | Add `subAgent` getter |
| Modify | `.env.example` | Document new env vars |

---

## Task 1: Extend ToolContext with spawnDepth

**Files:**
- Modify: `src/tools/context.ts`

- [ ] **Step 1: Read the current file**

```bash
cat src/tools/context.ts
```

- [ ] **Step 2: Add spawnDepth to the interface**

In `src/tools/context.ts`, change:

```typescript
export interface ToolContext {
  /** Calling agent (for write attribution, gating, recursive chatStream parent). */
  agentId?:   string | null;
  /** Current chat session, if any. Some tools annotate writes with it. */
  sessionId?: string | null;
  /** Optional dashboard SSE event sink; only the OpenAI chat path attaches one. */
  onMeta?:    (e: MetaEvent) => void | Promise<void>;
  /** Active run id (v2.0). Tool handlers that recursively call chatStream pass
   *  this through so every event in the spawned turn rolls up under the same
   *  parent run. Optional — null when the tool path has no active run. */
  runId?:     string | null;
}
```

to:

```typescript
export interface ToolContext {
  /** Calling agent (for write attribution, gating, recursive chatStream parent). */
  agentId?:    string | null;
  /** Current chat session, if any. Some tools annotate writes with it. */
  sessionId?:  string | null;
  /** Optional dashboard SSE event sink; only the OpenAI chat path attaches one. */
  onMeta?:     (e: MetaEvent) => void | Promise<void>;
  /** Active run id (v2.0). Tool handlers that recursively call chatStream pass
   *  this through so every event in the spawned turn rolls up under the same
   *  parent run. Optional — null when the tool path has no active run. */
  runId?:      string | null;
  /** Depth of sub-agent nesting. 0 = top-level agent. run_subtask is suppressed
   *  at depth >= 1 to prevent recursive sub-agent chains. */
  spawnDepth?: number;
}
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

Expected: no errors related to `context.ts`.

- [ ] **Step 4: Commit**

```bash
git add src/tools/context.ts
git commit -m "feat(sub-agent): add spawnDepth to ToolContext"
```

---

## Task 2: Add Hive Mind Action Types

**Files:**
- Modify: `src/system/hive-mind.ts`

- [ ] **Step 1: Find the HiveAction type**

```bash
grep -n "HiveAction" src/system/hive-mind.ts | head -5
```

The union starts around line 8. Find the last entry (currently `'archon_task_reviewed'`).

- [ ] **Step 2: Add four new actions**

In `src/system/hive-mind.ts`, find:

```typescript
  | 'archon_task_reviewed';
```

Replace with:

```typescript
  | 'archon_task_reviewed'
  | 'subtask_started'
  | 'subtask_triage'
  | 'subtask_complete'
  | 'subtask_failed';
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

- [ ] **Step 4: Commit**

```bash
git add src/system/hive-mind.ts
git commit -m "feat(sub-agent): add subtask_* hive mind action types"
```

---

## Task 3: Create sub-agent-triage.ts

**Files:**
- Create: `src/system/sub-agent-triage.ts`

- [ ] **Step 1: Create the file**

```typescript
// src/system/sub-agent-triage.ts
// Keyword-scoring triage: resolves { provider, model, complexity } for a
// sub-agent task. Three passes: (1) task type → provider, (2) depth signal
// → complexity tier, (3) matrix lookup → concrete model string.

import { config } from '../config';
import { logger } from '../utils/logger';

export type SubAgentProvider = 'codex' | 'claude-cli' | 'voidai' | 'ollama';
export type SubAgentComplexity = 'simple' | 'complex' | 'frontier';

export interface SubAgentTriage {
  provider:   SubAgentProvider;
  model:      string;
  complexity: SubAgentComplexity;
}

// Pass 1 — task type keywords
const CODE_KEYWORDS      = ['implement', 'code', 'write', 'fix', 'refactor', 'build', 'script', 'function', 'debug'];
const REASONING_KEYWORDS = ['analyze', 'research', 'summarize', 'explain', 'review', 'compare', 'plan', 'investigate'];

// Pass 2 — complexity keywords
const SIMPLE_KEYWORDS   = ['quick', 'brief', 'check', 'lookup', 'list', 'short'];
const COMPLEX_KEYWORDS  = ['deep', 'thorough', 'full', 'complete', 'comprehensive', 'detailed', 'multi-step', 'architecture'];
const FRONTIER_KEYWORDS = ['critical', 'production', 'novel', 'groundbreaking', 'mission', 'enterprise', 'best possible', 'highest quality'];

function score(text: string, keywords: string[]): number {
  const lower = text.toLowerCase();
  return keywords.reduce((n, kw) => n + (lower.includes(kw) ? 1 : 0), 0);
}

function resolveComplexity(text: string, override?: string): SubAgentComplexity {
  if (override === 'simple' || override === 'complex' || override === 'frontier') return override;
  if (score(text, FRONTIER_KEYWORDS) > 0) return 'frontier';
  if (score(text, COMPLEX_KEYWORDS) > score(text, SIMPLE_KEYWORDS)) return 'complex';
  return 'simple';
}

function preferKimi(): boolean {
  return config.subAgent.preferKimiFrontier;
}

// Pass 3 — model matrix
const MODEL_MATRIX: Record<SubAgentProvider, Record<SubAgentComplexity, string>> = {
  codex:      { simple: 'gpt-5.4-mini', complex: 'gpt-5.4',        frontier: 'gpt-5.5'          },
  'claude-cli': { simple: 'claude-haiku-4-5', complex: 'claude-sonnet-4-6', frontier: 'claude-opus-4' },
  voidai:     { simple: 'gpt-4.1',      complex: 'gpt-5.4',        frontier: 'gpt-5.5'          },
  ollama:     { simple: 'kimi-k2:6',    complex: 'kimi-k2:6',      frontier: 'kimi-k2:6'        },
};

export function triageSubAgentModel(
  taskText: string,
  priorityOverride?: string,
  claudeCliAvailable?: boolean,
): SubAgentTriage {
  // Pass 1: provider
  const codeScore      = score(taskText, CODE_KEYWORDS);
  const reasoningScore = score(taskText, REASONING_KEYWORDS);

  let provider: SubAgentProvider;
  if (taskText.toLowerCase().includes('kimi') || taskText.toLowerCase().includes('ollama')) {
    provider = 'ollama';
  } else if (codeScore > reasoningScore) {
    provider = 'codex';
  } else if (reasoningScore > 0) {
    provider = 'claude-cli';
  } else {
    provider = 'voidai';
  }

  // Pass 2: complexity
  const complexity = resolveComplexity(taskText, priorityOverride);

  // Frontier fallback: prefer Kimi or fall back on unavailability
  if (complexity === 'frontier') {
    if (provider === 'claude-cli' && (preferKimi() || claudeCliAvailable === false)) {
      provider = 'ollama';
    } else if (provider === 'voidai' && preferKimi()) {
      provider = 'ollama';
    }
  }

  const model = MODEL_MATRIX[provider][complexity];
  logger.debug('sub-agent triage', { provider, model, complexity, codeScore, reasoningScore });

  return { provider, model, complexity };
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

Expected: errors about `config.subAgent` — that's fine, Task 7 adds it.

- [ ] **Step 3: Commit (after Task 7 resolves config)**

Wait until Task 7 is done, then:

```bash
git add src/system/sub-agent-triage.ts
git commit -m "feat(sub-agent): add triage module — provider+model selection"
```

---

## Task 4: Add subAgent getter to config.ts

**Files:**
- Modify: `src/config.ts`
- Modify: `.env.example`

- [ ] **Step 1: Add the getter to config.ts**

Find the last `get` block in `src/config.ts` (just before the closing `}`). Add after the `openrouter` getter:

```typescript
  get subAgent() {
    return {
      preferKimiFrontier: process.env.PREFER_KIMI_FRONTIER === 'true',
      contextLimitTokens: parseInt(process.env.SUB_AGENT_CONTEXT_LIMIT ?? '2000', 10),
    };
  },
```

- [ ] **Step 2: Add env vars to .env.example**

Find the end of `.env.example` and append:

```bash
# Sub-agent parallel execution
# Use kimi-k2:6 (Ollama) instead of claude-opus-4 / gpt-5.5 at frontier tier
PREFER_KIMI_FRONTIER=false
# Max tokens injected as context into a sub-agent (prevents parent history bleed)
SUB_AGENT_CONTEXT_LIMIT=2000
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/config.ts .env.example
git commit -m "feat(sub-agent): add subAgent config getter and env vars"
```

---

## Task 5: Create sub-agent-runner.ts

**Files:**
- Create: `src/system/sub-agent-runner.ts`

- [ ] **Step 1: Create the file**

```typescript
// src/system/sub-agent-runner.ts
// Non-blocking sub-agent execution harness.
//
// runSubAgentAsync() fires immediately and returns — the caller gets a task ID
// and the work happens in a detached Promise. Results are written to:
//   1. The local DB tasks table (status: done/failed, output field)
//   2. Hive Mind events (subtask_complete / subtask_failed)
//   3. taskEvents emitter → SSE stream → dashboard

import { randomUUID } from 'crypto';
import { getDb }      from '../db';
import { logHive }    from './hive-mind';
import { taskEvents } from './background-tasks';
import { logger }     from '../utils/logger';
import { config }     from '../config';
import { triageSubAgentModel } from './sub-agent-triage';
import { streamCodexCliChat }   from '../providers/codex-cli';
import { streamClaudeCliChat }  from '../providers/claude-cli';
import { getClient }            from '../agent/openai-client';
import { getOllamaClient }      from '../agent/ollama-client';

export interface RunSubAgentOptions {
  task:             string;
  context:          string;
  agentName?:       string;
  parentAgentId?:   string | null;
  parentSessionId?: string | null;
  priorityOverride?: string;
}

export interface SubAgentHandle {
  taskId:   string;
  provider: string;
  model:    string;
}

function truncateContext(text: string): string {
  const limit = config.subAgent.contextLimitTokens * 4; // rough chars per token
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '\n[...truncated]';
}

function insertSubAgentTask(taskId: string, opts: RunSubAgentOptions, provider: string, model: string): void {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO tasks
      (id, title, description, status, agent_id, session_id, metadata, created_at, updated_at)
     VALUES (?, ?, ?, 'doing', ?, ?, ?, datetime('now'), datetime('now'))`,
  ).run(
    taskId,
    opts.task.slice(0, 120),
    opts.task,
    opts.parentAgentId ?? null,
    opts.parentSessionId ?? null,
    JSON.stringify({ isSubAgent: true, parentAgentId: opts.parentAgentId, provider, model }),
  );
}

function resolveSubAgentTask(taskId: string, output: string): void {
  getDb().prepare(
    `UPDATE tasks SET status='done', output=?, updated_at=datetime('now') WHERE id=?`,
  ).run(output, taskId);
}

function failSubAgentTask(taskId: string, error: string): void {
  getDb().prepare(
    `UPDATE tasks SET status='failed', output=?, updated_at=datetime('now') WHERE id=?`,
  ).run(JSON.stringify({ error }), taskId);
}

async function executeSubAgent(opts: RunSubAgentOptions, triage: ReturnType<typeof triageSubAgentModel>): Promise<string> {
  const ctx = truncateContext(opts.context);
  const systemPrompt = opts.agentName
    ? `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`
    : 'You are a focused sub-agent. Complete the assigned task concisely and accurately.';

  if (triage.provider === 'codex') {
    let result = '';
    const prompt = ctx ? `Context:\n${ctx}\n\nTask:\n${opts.task}` : opts.task;
    for await (const chunk of streamCodexCliChat({
      prompt,
      systemPrompt,
      model:     triage.model,
      agentId:   opts.parentAgentId,
      sessionId: opts.parentSessionId,
    })) {
      result += chunk;
    }
    return result;
  }

  if (triage.provider === 'claude-cli') {
    let result = '';
    const prompt = ctx ? `Context:\n${ctx}\n\nTask:\n${opts.task}` : opts.task;
    for await (const chunk of streamClaudeCliChat({
      prompt,
      systemPrompt,
      model:     triage.model,
      agentId:   opts.parentAgentId,
      sessionId: opts.parentSessionId,
    })) {
      result += chunk;
    }
    return result;
  }

  // VoidAI or Ollama (both OpenAI-compat)
  const client = triage.provider === 'ollama' ? getOllamaClient() : getClient();
  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...(ctx ? [{ role: 'user' as const, content: `Context:\n${ctx}` }] : []),
    { role: 'user' as const, content: opts.task },
  ];
  const response = await client.chat.completions.create({
    model:    triage.model,
    messages,
    stream:   false,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (response as any).choices?.[0]?.message?.content ?? '';
}

export function runSubAgentAsync(opts: RunSubAgentOptions): SubAgentHandle {
  const taskId = randomUUID();
  const triage = triageSubAgentModel(opts.task, opts.priorityOverride);

  insertSubAgentTask(taskId, opts, triage.provider, triage.model);

  logHive('subtask_started', `sub-agent spawned for: ${opts.task.slice(0, 80)}`, opts.parentAgentId, {
    taskId, provider: triage.provider, model: triage.model, complexity: triage.complexity,
  });

  logHive('subtask_triage', `${triage.provider}/${triage.model} (${triage.complexity})`, opts.parentAgentId, {
    taskId, provider: triage.provider, model: triage.model, complexity: triage.complexity,
  });

  // Fire-and-forget — never awaited by caller
  (async () => {
    try {
      const result = await executeSubAgent(opts, triage);
      resolveSubAgentTask(taskId, result);
      logHive('subtask_complete', `sub-agent done: ${result.slice(0, 120)}`, opts.parentAgentId, {
        taskId, provider: triage.provider, model: triage.model,
      });
      taskEvents.emit('task_complete', { taskId, result, provider: triage.provider, model: triage.model });
    } catch (err) {
      const msg = (err as Error).message;
      failSubAgentTask(taskId, msg);
      logHive('subtask_failed', `sub-agent failed: ${msg}`, opts.parentAgentId, { taskId, error: msg });
      taskEvents.emit('task_failed', { taskId, error: msg });
      logger.error('sub-agent-runner: task failed', { taskId, error: msg });
    }
  })().catch(() => { /* already logged above */ });

  return { taskId, provider: triage.provider, model: triage.model };
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -30
```

Expected: errors about missing `output` column in tasks table — check Task 6 note below. If the column exists already, no errors.

- [ ] **Step 3: Verify tasks table has output column**

```bash
sqlite3 neuroclaw.db ".schema tasks" 2>/dev/null || echo "DB not running yet"
```

If `output` column is missing, add a migration check — but in this project migrations use try/catch `ALTER TABLE`. Check `src/db.ts` for `runMigrations()` and add if needed:

```typescript
// In runMigrations() in src/db.ts — add inside the try/catch block:
try { db.prepare("ALTER TABLE tasks ADD COLUMN output TEXT").run(); } catch {}
```

- [ ] **Step 4: Commit**

```bash
git add src/system/sub-agent-runner.ts
git commit -m "feat(sub-agent): add non-blocking sub-agent execution harness"
```

---

## Task 6: Register run_subtask in the tool registry

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Find the end of the registry array**

```bash
grep -n "run_workflow\|list_workflows\|visibleTools\|findTool" src/tools/registry.ts | tail -10
```

The tool array ends before the `findTool` / `visibleTools` exports at lines ~1551. Add the new tool before that closing bracket.

- [ ] **Step 2: Add the gate function near the other gate helpers (around line 86)**

Find `function gateSpawn` in `src/tools/registry.ts` and add immediately after it:

```typescript
function gateSubAgent(ctx: ToolContext): GateResult {
  if ((ctx.spawnDepth ?? 0) >= 1) return { allowed: false, reason: 'run_subtask not available inside a sub-agent (depth limit)' };
  return ALLOW;
}
```

- [ ] **Step 3: Add the import for runSubAgentAsync**

At the top of `src/tools/registry.ts`, after the existing system imports (around line 51), add:

```typescript
import { runSubAgentAsync } from '../system/sub-agent-runner';
```

- [ ] **Step 4: Register the tool**

Find the `run_workflow` tool block (last tool in the array, ends around line 1480). After its closing `}` and before the `];` that ends the registry array, add:

```typescript
  {
    name:        'run_subtask',
    description: 'Spawn a non-blocking sub-agent to handle a task in an isolated context. The sub-agent runs in the background — you receive a task ID immediately and can continue responding. Results appear in Hive Mind and the Tasks page.',
    schema: z.object({
      task:     z.string().describe('What the sub-agent should do — be specific and self-contained'),
      context:  z.string().describe('Relevant context the sub-agent needs (max ~2000 tokens). Do NOT paste the full conversation — summarize what matters.'),
      agent_name: z.string().optional().describe('Optional specialist persona name for the sub-agent'),
      priority: z.enum(['simple', 'complex', 'frontier']).optional().describe('Override automatic complexity triage'),
    }),
    shape: {
      task:     z.string().describe('What the sub-agent should do — be specific and self-contained'),
      context:  z.string().describe('Relevant context the sub-agent needs (max ~2000 tokens). Do NOT paste the full conversation — summarize what matters.'),
      agent_name: z.string().optional().describe('Optional specialist persona name for the sub-agent'),
      priority: z.enum(['simple', 'complex', 'frontier']).optional().describe('Override automatic complexity triage'),
    },
    gate: gateSubAgent,
    handler: async (args: { task: string; context: string; agent_name?: string; priority?: string }, ctx: ToolContext) => {
      const handle = runSubAgentAsync({
        task:             args.task,
        context:          args.context,
        agentName:        args.agent_name,
        parentAgentId:    ctx.agentId,
        parentSessionId:  ctx.sessionId,
        priorityOverride: args.priority,
      });
      return {
        ok:       true,
        taskId:   handle.taskId,
        provider: handle.provider,
        model:    handle.model,
        message:  `SubAgent spawned [task-id: ${handle.taskId}] using ${handle.provider}/${handle.model} — tracking in Hive Mind`,
      };
    },
  },
```

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/tools/registry.ts
git commit -m "feat(sub-agent): register run_subtask tool with depth gate"
```

---

## Task 7: Wire spawnDepth into alfred.ts toolCtx

**Files:**
- Modify: `src/agent/alfred.ts`

- [ ] **Step 1: Find all toolCtx constructions**

```bash
grep -n "toolCtx: ToolContext" src/agent/alfred.ts
```

There are 4 occurrences (approximately lines 398, 705, 1545, 1835). Each one looks like:

```typescript
const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId };
```

- [ ] **Step 2: Update all 4 occurrences**

For each of the 4 occurrences, change:

```typescript
const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId };
```

to:

```typescript
const toolCtx: ToolContext = { agentId, sessionId, onMeta, runId: activeRunId, spawnDepth: agentRecord?.spawn_depth ?? 0 };
```

Use a search-and-replace. All 4 occurrences have identical text so you can replace all at once.

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(sub-agent): pass spawnDepth into toolCtx from agent record"
```

---

## Task 8: Add output column migration if missing

**Files:**
- Modify: `src/db.ts`

- [ ] **Step 1: Check if output column already exists**

```bash
grep -n "output" src/db.ts | grep -i "tasks\|ALTER\|column" | head -10
```

- [ ] **Step 2: If missing, add the migration**

Find `runMigrations()` in `src/db.ts`. Inside the function body, after the existing `try/catch` blocks, add:

```typescript
  try { db.prepare("ALTER TABLE tasks ADD COLUMN output TEXT").run(); } catch {}
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | head -20
```

- [ ] **Step 4: Commit**

```bash
git add src/db.ts
git commit -m "feat(sub-agent): add output column migration to tasks table"
```

---

## Task 9: Commit triage module (deferred from Task 3)

Now that `config.subAgent` is available:

- [ ] **Step 1: Final type-check across all new files**

```bash
npx tsc --noEmit 2>&1 | head -40
```

Expected: 0 errors.

- [ ] **Step 2: Commit triage if not yet committed**

```bash
git add src/system/sub-agent-triage.ts
git commit -m "feat(sub-agent): triage module — keyword scoring, provider+model matrix"
```

---

## Task 10: Smoke test

- [ ] **Step 1: Start the dashboard**

```bash
npm run dashboard &
sleep 3
```

- [ ] **Step 2: Send a chat message that exercises run_subtask**

```bash
curl -s -N -H "x-dashboard-token: $(grep DASHBOARD_TOKEN .env | cut -d= -f2)" \
  -H "Content-Type: application/json" \
  -X POST http://localhost:3141/api/chat \
  -d '{"message":"Please run_subtask: analyze the README.md and summarize key features. Context: this is a NeuroClaw project.", "agentId": null}' \
  | head -40
```

Expected: SSE stream includes a `chunk` event with text containing `SubAgent spawned [task-id:`.

- [ ] **Step 3: Check Hive Mind for subtask events**

```bash
curl -s "http://localhost:3141/api/hive?limit=10&token=$(grep DASHBOARD_TOKEN .env | cut -d= -f2)" \
  | python3 -m json.tool | grep -A3 "subtask"
```

Expected: `subtask_started` and `subtask_triage` events appear.

- [ ] **Step 4: Check task record**

```bash
curl -s "http://localhost:3141/api/tasks?token=$(grep DASHBOARD_TOKEN .env | cut -d= -f2)" \
  | python3 -m json.tool | grep -A5 "isSubAgent"
```

Expected: a task with `"isSubAgent": true` in metadata.

- [ ] **Step 5: Kill dashboard**

```bash
kill %1 2>/dev/null || true
```

- [ ] **Step 6: Final commit if any fixes were needed**

```bash
git add -A
git commit -m "fix(sub-agent): smoke test fixes" 2>/dev/null || echo "nothing to commit"
```

---

## Summary

| Task | Files changed | Purpose |
|---|---|---|
| 1 | `context.ts` | Add `spawnDepth` field |
| 2 | `hive-mind.ts` | 4 new action types |
| 3 | `sub-agent-triage.ts` (new) | Keyword scoring → provider+model |
| 4 | `config.ts`, `.env.example` | `subAgent` getter + env vars |
| 5 | `sub-agent-runner.ts` (new) | Non-blocking execution harness |
| 6 | `registry.ts` | Register `run_subtask` tool |
| 7 | `alfred.ts` | Pass `spawnDepth` into all 4 toolCtx |
| 8 | `db.ts` | `output` column migration |
| 9 | — | Commit triage (deferred) |
| 10 | — | Smoke test |

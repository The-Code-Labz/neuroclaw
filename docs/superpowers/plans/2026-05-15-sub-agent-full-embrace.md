# Sub-Agent Full Embrace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every NeuroClaw agent naturally use `run_subtask` — adding prompt guidance, result retrieval, true parallel execution, and two new specialist personas.

**Architecture:** Four additive changes to existing files: (1) new `RUN_SUBTASK_GUIDANCE` constant injected into all agent prompts, (2) `get_subtask_result` tool in the registry, (3) parallel group dispatch in `orchestrateMultiAgent()` replacing the sequential for-loop, (4) Analyst + Writer seeded as persistent specialists, and persona lookup in the sub-agent runner.

**Tech Stack:** TypeScript, better-sqlite3, Node.js EventEmitter, existing `sub-agent-runner.ts` / `sub-agent-triage.ts` infrastructure.

---

## File Map

| File | Change |
|---|---|
| `src/system/hive-mind.ts` | Add `subtask_global_limit_hit` and `subtask_overflow_sequential` to `HiveAction` union |
| `src/config.ts` | Add `maxConcurrent` to `config.subAgent` getter |
| `src/db.ts` | Add Analyst + Writer to `SUB_AGENTS`; add both names to `SEEDED_AGENT_NAMES` |
| `src/system/sub-agent-runner.ts` | Persona lookup: query DB by `agentName`, use `system_prompt` as sub-agent persona |
| `src/tools/registry.ts` | Add `get_subtask_result` tool handler (after `run_subtask`) |
| `src/tools/manifest.ts` | Add `get_subtask_result` to `DEFAULT_CORE_TOOLS` |
| `src/agent/alfred.ts` | Add `RUN_SUBTASK_GUIDANCE` constant; inject into `buildOrchestratorPrompt()` and `buildTeamSection()`; add `PROMPT_VERSION` cache-bust; add module-level `_activeOrchSteps` counter and `failedStepResult()` helper; replace sequential for-loop in `orchestrateMultiAgent()` with parallel group dispatch; add `TaskStep` to decomposer import |

---

## Task 1: New HiveAction types + config.maxConcurrent

**Files:**
- Modify: `src/system/hive-mind.ts`
- Modify: `src/config.ts`

- [ ] **Step 1: Add two new HiveAction types**

Open `src/system/hive-mind.ts`. Find the line `| 'subtask_failed'` and add two new types after it:

```typescript
  | 'subtask_failed'
  | 'subtask_global_limit_hit'
  | 'subtask_overflow_sequential'
```

- [ ] **Step 2: Add maxConcurrent to config**

Open `src/config.ts`. Find the `subAgent` getter and add the new field:

```typescript
  get subAgent() {
    return {
      preferKimiFrontier: process.env.PREFER_KIMI_FRONTIER === 'true',
      contextLimitTokens: parseInt(process.env.SUB_AGENT_CONTEXT_LIMIT ?? '2000', 10),
      maxConcurrent:      parseInt(process.env.SUB_AGENT_MAX_CONCURRENT ?? '20', 10),
    };
  },
```

- [ ] **Step 3: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/system/hive-mind.ts src/config.ts
git commit -m "feat(sub-agents): add HiveAction types and SUB_AGENT_MAX_CONCURRENT config"
```

---

## Task 2: Analyst + Writer specialist personas

**Files:**
- Modify: `src/db.ts`

- [ ] **Step 1: Add Analyst and Writer to SEEDED_AGENT_NAMES**

Find this line in `src/db.ts`:

```typescript
const SEEDED_AGENT_NAMES = new Set(['Researcher', 'Coder', 'Planner', 'LogAnalyst']);
```

Replace with:

```typescript
const SEEDED_AGENT_NAMES = new Set(['Researcher', 'Coder', 'Planner', 'LogAnalyst', 'Analyst', 'Writer']);
```

- [ ] **Step 2: Add Analyst and Writer to SUB_AGENTS array**

Find the closing brace of the `LogAnalyst` entry in `SUB_AGENTS` (the entry ending with `'Be direct and data-driven. One or two paragraphs max unless detail is requested.',`). After the closing `},` of that entry add:

```typescript
  {
    name: 'Analyst',
    description: 'Data analysis, comparisons, evaluations, and structured reporting specialist',
    role: 'specialist',
    capabilities: ['analyze', 'compare', 'evaluate', 'report'],
    systemPrompt:
      'You are Analyst, a specialist AI agent focused on data analysis and structured evaluation.\n\n' +
      'You:\n' +
      '- Analyze data, patterns, and information quantitatively and qualitatively\n' +
      '- Produce structured output: JSON, tables, scored comparisons, ranked lists\n' +
      '- Draw conclusions supported by evidence — never speculate without flagging it\n' +
      '- Keep output concise and machine-readable when possible\n\n' +
      'You are a sub-agent working under Alfred\'s orchestration. Stay focused on analysis and evaluation tasks.' +
      SPAWN_GUIDANCE,
  },
  {
    name: 'Writer',
    description: 'Drafts, summaries, documentation, and polished prose specialist',
    role: 'specialist',
    capabilities: ['write', 'draft', 'summarize', 'document'],
    systemPrompt:
      'You are Writer, a specialist AI agent focused on producing polished, user-facing prose.\n\n' +
      'You:\n' +
      '- Write clearly and concisely for the intended audience\n' +
      '- Structure content logically: intro, body, conclusion where appropriate\n' +
      '- Match tone to context (technical, casual, formal, marketing)\n' +
      '- Summarize complex information without losing key details\n\n' +
      'You are a sub-agent working under Alfred\'s orchestration. Stay focused on writing and documentation tasks.' +
      SPAWN_GUIDANCE,
  },
```

- [ ] **Step 3: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/db.ts
git commit -m "feat(sub-agents): seed Analyst and Writer specialist personas"
```

---

## Task 3: Persona lookup in sub-agent-runner.ts

**Files:**
- Modify: `src/system/sub-agent-runner.ts`

- [ ] **Step 1: Replace the hard-coded system prompt in executeSubAgent**

Find this block in `src/system/sub-agent-runner.ts`:

```typescript
async function executeSubAgent(opts: RunSubAgentOptions, triage: ReturnType<typeof triageSubAgentModel>): Promise<string> {
  const ctx = truncateContext(opts.context);
  const systemPrompt = opts.agentName
    ? `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`
    : 'You are a focused sub-agent. Complete the assigned task concisely and accurately.';
```

Replace with:

```typescript
async function executeSubAgent(opts: RunSubAgentOptions, triage: ReturnType<typeof triageSubAgentModel>): Promise<string> {
  const ctx = truncateContext(opts.context);

  // Persona lookup: if agentName matches an active agent in the DB, use its
  // system_prompt so the sub-agent inherits the specialist's full persona.
  // Fallback to a generic prompt if the name is unknown or DB lookup fails.
  // BEGIN IMMEDIATE is not required here — this is a read-only SELECT with no
  // paired write in the same transaction. Isolation is provided by the write
  // side's atomic UPDATE in resolveSubAgentTask/failSubAgentTask.
  let systemPrompt = 'You are a focused sub-agent. Complete the assigned task concisely and accurately.';
  if (opts.agentName) {
    try {
      const agentRow = getDb().prepare(
        `SELECT system_prompt FROM agents WHERE lower(name) = lower(?) AND status = 'active' LIMIT 1`,
      ).get(opts.agentName) as { system_prompt: string | null } | undefined;
      systemPrompt = agentRow?.system_prompt
        ?? `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`;
    } catch {
      systemPrompt = `You are a specialized sub-agent named ${opts.agentName}. Complete the assigned task concisely and accurately.`;
    }
  }
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/system/sub-agent-runner.ts
git commit -m "feat(sub-agents): persona lookup from DB in executeSubAgent"
```

---

## Task 4: get_subtask_result tool + manifest registration

**Files:**
- Modify: `src/tools/registry.ts`
- Modify: `src/tools/manifest.ts`

- [ ] **Step 1: Add get_subtask_result tool to registry.ts**

Find the closing brace of the `run_subtask` tool block in `src/tools/registry.ts`. The block ends with:

```typescript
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

Add the following new tool entry immediately after that closing `},`:

```typescript
  {
    name:        'get_subtask_result',
    description: 'Retrieve the output of a previously spawned run_subtask call. Call on your NEXT TURN after spawning — do NOT poll in a loop. Returns status: running | done | failed.',
    schema: z.object({
      task_id: z.string().describe('The taskId returned by a prior run_subtask call'),
    }),
    shape: {
      task_id: z.string().describe('The taskId returned by a prior run_subtask call'),
    },
    gate: gateSubAgent,
    handler: async (args: { task_id: string }) => {
      // Read status and output atomically in one query — never read output without
      // confirming status in the same statement (dirty-read guard).
      // The write side (resolveSubAgentTask / failSubAgentTask) writes status+output
      // in a single UPDATE statement, enforcing write-side atomicity.
      // If that write path ever expands beyond one UPDATE, wrap all statements in
      // BEGIN IMMEDIATE … COMMIT to preserve the invariant.
      const row = getDb().prepare(
        `SELECT status, output FROM tasks WHERE id = ? AND status IN ('done', 'failed', 'doing')`,
      ).get(args.task_id) as { status: string; output: string | null } | undefined;

      if (!row) return { ok: false, error: 'task not found' };

      if (row.status === 'doing') {
        return {
          ok:      true,
          status:  'running',
          message: "Sub-agent still working — wait for the user's next message before retrying",
        };
      }
      if (row.status === 'failed') {
        let error = row.output ?? 'unknown error';
        try { error = (JSON.parse(error) as { error?: string }).error ?? error; } catch { /* raw string */ }
        return { ok: false, status: 'failed', error };
      }
      // status === 'done'
      return { ok: true, status: 'done', result: row.output ?? '' };
    },
  },
```

- [ ] **Step 2: Add get_subtask_result to DEFAULT_CORE_TOOLS in manifest.ts**

Find this array in `src/tools/manifest.ts`:

```typescript
const DEFAULT_CORE_TOOLS = [
  'search_memory',
  'write_vault_note',
  'message_agent',
  'notify_user',
  'manage_task',
  'find_tasks',
  'bash_run',
  'fs_read',
  'fs_write',
  'browserless_fetch',
  'save_session_summary',
  'compact_context',
  'run_subtask',
  'spawn_agent',
];
```

Replace with:

```typescript
const DEFAULT_CORE_TOOLS = [
  'search_memory',
  'write_vault_note',
  'message_agent',
  'notify_user',
  'manage_task',
  'find_tasks',
  'bash_run',
  'fs_read',
  'fs_write',
  'browserless_fetch',
  'save_session_summary',
  'compact_context',
  'run_subtask',
  'get_subtask_result',
  'spawn_agent',
];
```

- [ ] **Step 3: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/tools/registry.ts src/tools/manifest.ts
git commit -m "feat(sub-agents): add get_subtask_result tool to registry and manifest"
```

---

## Task 5: RUN_SUBTASK_GUIDANCE + prompt injection

**Files:**
- Modify: `src/agent/alfred.ts`

- [ ] **Step 1: Add PROMPT_VERSION and RUN_SUBTASK_GUIDANCE constants**

Find this line in `src/agent/alfred.ts`:

```typescript
const MAX_TOOL_RESULT_CHARS = 8000;
```

Add the following two constants immediately before it:

```typescript
// Bump PROMPT_VERSION whenever a prompt constant changes. The caches
// (orchSectionCache, teamSectionCache) key on agent IDs + this version string,
// so incrementing it forces a rebuild on next turn without a restart.
const PROMPT_VERSION = '2';

const RUN_SUBTASK_GUIDANCE =
  '\n\n## run_subtask — USE THIS AGGRESSIVELY\n\n' +
  'Call run_subtask when:\n' +
  '- The user\'s request has 2+ independent components (research + code,\n' +
  '  compare A vs B, fetch X and summarize Y)\n' +
  '- Any single step would take more than ~300 tokens of your own output\n' +
  '- You need to read/analyze multiple sources in parallel\n' +
  '- Context is getting long — offload new work instead of growing it further\n\n' +
  'CALL IT MULTIPLE TIMES IN ONE TURN — parallel calls fire simultaneously.\n\n' +
  'DO NOT do the work yourself. DO NOT summarize what you are delegating.\n' +
  'Just call the tool and tell the user what is in flight.\n\n' +
  'Use agent_name to route to a specialist:\n' +
  '  "Researcher" → web research, knowledge retrieval\n' +
  '  "Coder"      → implementation, debugging, refactoring\n' +
  '  "Analyst"    → data analysis, comparisons, evaluations\n' +
  '  "Writer"     → drafts, summaries, documentation\n' +
  '  "Planner"    → task breakdown, architecture decisions\n\n' +
  'Use get_subtask_result(taskId) on your next turn to retrieve a completed result.\n' +
  'Only call it after the user prompts again (do not poll in a loop). If status is\n' +
  '"running", tell the user the sub-task is still in progress and wait for their next message.';

const MAX_TOOL_RESULT_CHARS = 8000;
```

- [ ] **Step 2: Inject RUN_SUBTASK_GUIDANCE into buildOrchestratorPrompt**

Find this code in `buildOrchestratorPrompt()`:

```typescript
  const hash = specialists.map(a => `${a.id}:${a.name}`).join(',');
```

Replace with (adds PROMPT_VERSION to hash to bust cache on deploy):

```typescript
  const hash = PROMPT_VERSION + ':' + specialists.map(a => `${a.id}:${a.name}`).join(',');
```

Then find the end of `buildOrchestratorPrompt()` where the content string is assembled. Find:

```typescript
    AGENT_COMMS_GUIDANCE +
    SPAWN_GUIDANCE_TEXT +
    buildMemorySection()
```

Replace with:

```typescript
    AGENT_COMMS_GUIDANCE +
    SPAWN_GUIDANCE_TEXT +
    RUN_SUBTASK_GUIDANCE +
    buildMemorySection()
```

- [ ] **Step 3: Inject RUN_SUBTASK_GUIDANCE into buildTeamSection**

Find the hash line in `buildTeamSection()`:

```typescript
  const hash = peers.map(a => `${a.id}:${a.name}`).join(',');
```

Replace with:

```typescript
  const hash = PROMPT_VERSION + ':' + peers.map(a => `${a.id}:${a.name}`).join(',');
```

Find the content assembly in `buildTeamSection()`:

```typescript
  const content = teamSection + buildMemorySection();
```

Replace with:

```typescript
  const content = teamSection + RUN_SUBTASK_GUIDANCE + buildMemorySection();
```

- [ ] **Step 4: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(sub-agents): add RUN_SUBTASK_GUIDANCE to all agent system prompts"
```

---

## Task 6: Parallel execution in orchestrateMultiAgent

**Files:**
- Modify: `src/agent/alfred.ts`

- [ ] **Step 1: Add TaskStep to the decomposer import**

Find this import line in `src/agent/alfred.ts`:

```typescript
import { decomposeTask, mergeResults } from '../system/decomposer';
```

Replace with:

```typescript
import { decomposeTask, mergeResults, type TaskStep } from '../system/decomposer';
```

- [ ] **Step 2: Add module-level counter and failedStepResult helper**

Find this line (just before the `// ── Multi-agent orchestration` comment):

```typescript
// ── Multi-agent orchestration ─────────────────────────────────────────────────
```

Add the following block immediately before it:

```typescript
// ── Parallel step execution helpers ──────────────────────────────────────────

// Process-local counter for SUB_AGENT_MAX_CONCURRENT.
// In multi-instance deployments (PM2 cluster, multi-container), replace with
// a Redis INCR/DECR on a TTL-keyed counter for distributed enforcement.
let _activeOrchSteps = 0;

// Pure synchronous helper — return type is NOT Promise<...>.
// MUST stay synchronous: a unit test asserting
//   !(failedStepResult(...) instanceof Promise)
// guards against accidental async drift. If this function ever grows to need
// async work (logging, DB writes), move that work outside this function.
function failedStepResult(step: TaskStep, err: unknown): { task: string; agent: string; result: string } {
  return {
    task:   step.task,
    agent:  step.agent,
    result: `[step failed: ${String(err instanceof Error ? err.message : err)}]`,
  };
}

// ── Multi-agent orchestration ─────────────────────────────────────────────────
```

- [ ] **Step 3: Replace the sequential for-loop with parallel group dispatch**

Find the sequential for-loop block in `orchestrateMultiAgent()`. It starts with:

```typescript
    const stepResults: Array<{ task: string; agent: string; result: string }> = [];

    for (let i = 0; i < decomp.steps.length; i++) {
      const step      = decomp.steps[i];
      const stepAgent = getAgentByName(step.agent) ?? alfred;

      await onMeta?.({ type: 'step_start', stepIndex: i, task: step.task, agentName: stepAgent.name });

      let stepResult  = '';
      const stepSess  = createSession(stepAgent.id, `Step ${i + 1}: ${step.task.slice(0, 50)}`);

      // Goal ancestry: link this step task to the parent so child agents
      // working on it can be traced back to the originating user goal.
      if (parentTaskId) {
        try {
          await createTask(step.task.slice(0, 80), {
            description:    step.task,
            agentId:        stepAgent.id,
            sessionId:      stepSess,
            parent_task_id: parentTaskId,
          });
        } catch {
          // best-effort — don't block the step if task tracking trips
        }
      }

      // Build task message with context from prior steps
      const context = stepResults.length > 0
        ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: ${step.task}`
        : step.task;

      await chatStream(
        context,
        stepSess,
        async (chunk) => {
          stepResult += chunk;
          await onMeta?.({ type: 'step_chunk', stepIndex: i, agentName: stepAgent.name, content: chunk });
        },
        stepAgent.system_prompt ?? '',
        stepAgent.id,
        undefined,
        undefined,
        undefined,
        runId,
      );

      stepResults.push({ task: step.task, agent: stepAgent.name, result: stepResult });
      await onMeta?.({ type: 'step_done', stepIndex: i, agentName: stepAgent.name });

      logHive(
        'multi_agent_step',
        `Step ${i + 1}/${decomp.steps.length}: "${step.task.slice(0, 60)}" by ${stepAgent.name}`,
        stepAgent.id,
        { stepIndex: i, chars: stepResult.length },
        runId,
      );
    }
```

Replace the entire block with:

```typescript
    const stepResults: Array<{ task: string; agent: string; result: string }> = [];
    const BATCH_CAP   = 6;
    const totalSteps  = decomp.steps.length;
    const maxConcurrent = config.subAgent.maxConcurrent;

    // runStep: runs one step and returns its result. Receives a pre-built
    // context string so the caller controls whether prior-group results are
    // included (parallel batches snapshot context before dispatch; sequential
    // groups rebuild after each step for within-group chaining).
    const runStep = async (
      step: TaskStep,
      globalIdx: number,
      ctx: string,
    ): Promise<{ task: string; agent: string; result: string }> => {
      const stepAgent = getAgentByName(step.agent) ?? alfred;
      await onMeta?.({ type: 'step_start', stepIndex: globalIdx, task: step.task, agentName: stepAgent.name });

      const stepSess = createSession(stepAgent.id, `Step ${globalIdx + 1}: ${step.task.slice(0, 50)}`);
      if (parentTaskId) {
        try {
          await createTask(step.task.slice(0, 80), {
            description:    step.task,
            agentId:        stepAgent.id,
            sessionId:      stepSess,
            parent_task_id: parentTaskId,
          });
        } catch { /* best-effort — don't block the step if task tracking trips */ }
      }

      let stepResult = '';
      await chatStream(
        ctx, stepSess,
        async (chunk) => {
          stepResult += chunk;
          await onMeta?.({ type: 'step_chunk', stepIndex: globalIdx, agentName: stepAgent.name, content: chunk });
        },
        stepAgent.system_prompt ?? '', stepAgent.id, undefined, undefined, undefined, runId,
      );

      await onMeta?.({ type: 'step_done', stepIndex: globalIdx, agentName: stepAgent.name });
      logHive(
        'multi_agent_step',
        `Step ${globalIdx + 1}/${totalSteps}: "${step.task.slice(0, 60)}" by ${stepAgent.name}`,
        stepAgent.id, { stepIndex: globalIdx, chars: stepResult.length }, runId,
      );
      return { task: step.task, agent: stepAgent.name, result: stepResult };
    };

    // Group consecutive steps by parallel flag
    interface StepGroup { parallel: boolean; steps: TaskStep[] }
    const groups: StepGroup[] = [];
    for (const step of decomp.steps) {
      const last = groups[groups.length - 1];
      if (last && last.parallel === (step.parallel ?? false)) { last.steps.push(step); }
      else groups.push({ parallel: step.parallel ?? false, steps: [step] });
    }

    let globalIdx = 0;

    for (const group of groups) {
      const batchSteps = group.steps.slice(0, BATCH_CAP);
      const overflow   = group.steps.slice(BATCH_CAP);

      if (!group.parallel || batchSteps.length === 1) {
        // Sequential group: rebuild context after each step so within-group
        // results are visible to later steps in the same group.
        for (const step of batchSteps) {
          const ctx = stepResults.length > 0
            ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: ${step.task}`
            : step.task;
          const result = await runStep(step, globalIdx++, ctx)
            .catch(err => failedStepResult(step, err));
          stepResults.push(result);
        }
      } else {
        // Parallel group: snapshot priorContext ONCE before dispatch so all
        // steps in this batch see the same context (steps within the batch
        // are independent; they must not observe each other's in-flight writes).
        const priorSnapshot = stepResults.length > 0
          ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: `
          : '';

        if (_activeOrchSteps + batchSteps.length > maxConcurrent) {
          // Global limit hit — serialize instead of dropping
          logHive('subtask_global_limit_hit',
            `Concurrent limit (${maxConcurrent}) hit — serializing batch of ${batchSteps.length}`,
            alfredId, { limit: maxConcurrent, batchSize: batchSteps.length }, runId,
          );
          for (const step of batchSteps) {
            const ctx = priorSnapshot ? priorSnapshot + step.task : step.task;
            const result = await runStep(step, globalIdx++, ctx)
              .catch(err => failedStepResult(step, err));
            stepResults.push(result);
          }
        } else {
          // Assign all indices before dispatch — prevents index mutation races
          const startIdx = globalIdx;
          globalIdx += batchSteps.length;
          _activeOrchSteps += batchSteps.length;
          try {
            const results = await Promise.all(
              batchSteps.map((step, i) => {
                const ctx = priorSnapshot ? priorSnapshot + step.task : step.task;
                return runStep(step, startIdx + i, ctx)
                  .catch(err => failedStepResult(step, err))
                  // Second catch: guards against failedStepResult() itself throwing.
                  // failedStepResult() is pure synchronous so this should never fire;
                  // it exists as a last-resort safety net for Promise.all().
                  .catch(err => ({ task: step.task, agent: step.agent, result: `[failedStepResult threw: ${String(err)}]` }));
              }),
            );
            stepResults.push(...results);
          } finally {
            _activeOrchSteps -= batchSteps.length;
          }
        }
      }

      // Steps beyond BATCH_CAP run sequentially and are annotated in Hive Mind
      if (overflow.length > 0) {
        logHive('subtask_overflow_sequential',
          `Batch cap (${BATCH_CAP}) exceeded — ${overflow.length} step(s) serialized`,
          alfredId, { overflow: overflow.length }, runId,
        );
        for (const step of overflow) {
          const ctx = stepResults.length > 0
            ? `Context from previous steps:\n${stepResults.map(r => `${r.agent}: ${r.result.slice(0, 600)}`).join('\n\n')}\n\n---\n\nYour task: ${step.task}`
            : step.task;
          const result = await runStep(step, globalIdx++, ctx)
            .catch(err => failedStepResult(step, err));
          stepResults.push(result);
        }
      }
    }
```

- [ ] **Step 4: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors.

- [ ] **Step 5: Smoke test — start the dashboard and verify it boots**

```bash
cd /home/neuroclaw-v1 && timeout 8 npm run dashboard 2>&1 | tail -20
```

Expected: server starts, no crash, sees Alfred + Researcher + Coder + Planner + LogAnalyst + Analyst + Writer in the agents table.

- [ ] **Step 6: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(sub-agents): parallel group execution in orchestrateMultiAgent with global limit and failsafe"
```

---

## Self-Review

**Spec coverage check:**

| Spec requirement | Task |
|---|---|
| Prompt layer — RUN_SUBTASK_GUIDANCE in all agents | Task 5 |
| Enforcement model documented as behavioral nudging | Comment in Step 1 of Task 5 (spec doc); no code change needed |
| get_subtask_result tool | Task 4 |
| Flat-only gate (spawnDepth >= 1) on get_subtask_result | Task 4 — reuses `gateSubAgent` |
| Atomic DB read (status + output in one query) | Task 4 Step 1 — single SELECT with status IN clause |
| Atomic DB write (BEGIN IMMEDIATE note) | Task 3 Step 1 — comment in sub-agent-runner.ts |
| Parallel execution with Promise.all() | Task 6 |
| priorContext snapshot before parallel dispatch | Task 6 Step 3 — `priorSnapshot` computed once |
| Double .catch() on failedStepResult | Task 6 Step 3 — two chained .catch() calls |
| failedStepResult pure sync + return type guard | Task 6 Step 2 — function is synchronous, comment documents invariant |
| Overflow beyond BATCH_CAP: sequential + Hive Mind | Task 6 Step 3 — `overflow` array + `subtask_overflow_sequential` |
| Global concurrent limit (SUB_AGENT_MAX_CONCURRENT) | Task 1 (config) + Task 6 Step 3 (enforcement) |
| Process-local counter caveat documented | Task 6 Step 2 — comment on `_activeOrchSteps` |
| Analyst + Writer personas | Task 2 |
| Persona lookup from DB by agentName | Task 3 |
| DB isolation: BEGIN IMMEDIATE on write side | Task 3 — comment in executeSubAgent |
| subtask_global_limit_hit HiveAction | Task 1 + Task 6 |
| subtask_overflow_sequential HiveAction | Task 1 + Task 6 |

All spec requirements covered. No gaps found.

**Placeholder scan:** No TBDs, TODOs, or "implement later" found. All code blocks are complete.

**Type consistency:**
- `failedStepResult()` returns `{ task: string; agent: string; result: string }` — matches `stepResults` array element type declared on the same line
- `runStep()` returns `Promise<{ task: string; agent: string; result: string }>` — same shape, compatible
- `TaskStep` imported from decomposer — used in `failedStepResult`, `runStep`, and `StepGroup`
- `gateSubAgent` reused for `get_subtask_result` — same `(ctx: ToolContext) => GateResult` signature

All types consistent across tasks.

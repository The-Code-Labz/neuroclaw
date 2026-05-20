# Self-Learning Skill Forge & User Profiler Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After every complex chat turn, agents automatically write reusable skill files and update a persistent user model that personalizes every system prompt.

**Architecture:** Two new fire-and-forget modules (`skill-forge.ts`, `user-profiler.ts`) are called at the end of `chatStreamOpenAI()` without blocking the response path. SkillForge evaluates complexity + novelty and calls the existing `createSkill()` API if both pass. UserProfiler runs an LLM extraction every 5th turn per session and stores results in `memory_index` as `type: 'user_model'`. The Dream Cycle hooks into `transformMemories()` to call SkillForge when a procedural memory is promoted. Alfred's `buildOrchestratorPrompt()` prepends the sanitized user context on every turn.

**Tech Stack:** TypeScript, SQLite (`better-sqlite3`), OpenAI-compatible client (`src/agent/openai-client.ts`), existing `createSkill` / `listSkills` / `indexMemory` APIs.

---

## File Map

| Action | File | Responsibility |
|---|---|---|
| **Create** | `src/system/skill-forge.ts` | Complexity gate, novelty check, LLM generation, `createSkill()` call |
| **Create** | `src/system/user-profiler.ts` | Turn throttle, LLM dimension extraction, `indexMemory()` calls, `getContext()` |
| **Modify** | `src/agent/alfred.ts` | Track `totalToolCalls`, fire both modules post-response, prepend user context |
| **Modify** | `src/memory/dream-cycle.ts` | Call `SkillForge.generateFromMemory()` on procedural promotions |

---

## Task 1: SkillForge module

**Files:**
- Create: `src/system/skill-forge.ts`

- [ ] **Step 1: Create the file**

```typescript
// src/system/skill-forge.ts
import { getClient } from '../agent/openai-client';
import { config } from '../config';
import { logger } from '../utils/logger';
import { logHive } from './hive-mind';
import { listSkills, createSkill } from '../skills/skill-loader';
import type { MemoryIndexRow } from '../memory/memory-service';

export interface SkillForgeInput {
  sessionId:     string;
  agentId?:      string;
  userText:      string;
  assistantText: string;
  toolCallCount: number;
}

const COMPLEXITY_TOOL_THRESHOLD = 3;
const COMPLEXITY_CHAR_THRESHOLD = 1600; // ≈400 tokens at ~4 chars/token

function tokenize(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/\b\w{3,}\b/g) ?? []);
}

function keywordOverlap(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / Math.min(ta.size, tb.size);
}

function isComplex(input: SkillForgeInput): boolean {
  return (
    input.toolCallCount >= COMPLEXITY_TOOL_THRESHOLD ||
    input.assistantText.length >= COMPLEXITY_CHAR_THRESHOLD
  );
}

function isNovel(description: string): boolean {
  return !listSkills().some(s => keywordOverlap(s.description, description) > 0.6);
}

interface GeneratedSkill { name: string; description: string; body: string }

async function generate(context: string, sessionId: string, agentId?: string): Promise<void> {
  const model = config.voidai.decomposerModel ?? config.voidai.model;
  let parsed: GeneratedSkill;
  try {
    const resp = await getClient().chat.completions.create({
      model,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You generate reusable skill documentation from conversation excerpts. ' +
            'Output JSON with keys: ' +
            'name (kebab-case slug ≤40 chars), ' +
            'description (one sentence ≤120 chars), ' +
            'body (step-by-step procedure ≤400 words, no task-specific names or values). ' +
            'Return {"name":"","description":"","body":""} if the content is not worth a skill.',
        },
        { role: 'user', content: context },
      ],
      temperature: 0.3,
    });
    parsed = JSON.parse(resp.choices[0]?.message?.content ?? '{}') as GeneratedSkill;
  } catch (err) {
    logHive('skill_forge_failed', 'skill-forge: LLM or parse error', agentId,
      { reason: String(err), sessionId });
    return;
  }

  if (!parsed.name?.trim() || !parsed.body?.trim()) return;

  if (!isNovel(parsed.description)) {
    logger.debug('skill-forge: not novel, skipping', { name: parsed.name });
    return;
  }

  try {
    createSkill({
      name:        parsed.name,
      description: parsed.description,
      body:        parsed.body,
      triggers:    [],
      tools:       [],
      scripts:     [],
      always_on:   false,
      authoredBy:  agentId,
    });
    logHive('skill_authored', `skill-forge: authored "${parsed.name}"`, agentId,
      { skill_name: parsed.name, sessionId });
    logger.info('skill-forge: skill authored', { name: parsed.name });
  } catch (err) {
    const msg = String(err);
    if (!msg.includes('already exists')) {
      logHive('skill_forge_failed', `skill-forge: createSkill failed: ${msg}`, agentId,
        { reason: msg, sessionId });
    }
  }
}

export async function evaluate(input: SkillForgeInput): Promise<void> {
  if (!isComplex(input)) return;
  const context =
    `User: ${input.userText.slice(0, 800)}\n\nAssistant: ${input.assistantText.slice(0, 2000)}`;
  await generate(context, input.sessionId, input.agentId);
}

export async function generateFromMemory(memory: MemoryIndexRow): Promise<void> {
  const context =
    `Recurring procedural memory:\nTitle: ${memory.title}\n${memory.summary ?? ''}`;
  await generate(
    context,
    memory.session_id ?? 'dream-cycle',
    memory.agent_id ?? undefined,
  );
  logHive('skill_promoted_from_memory',
    `skill-forge: promoted procedural memory "${memory.title}"`,
    memory.agent_id ?? undefined,
    { memory_id: memory.id });
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit 2>&1 | grep -i "skill-forge"
```

Expected: no output (no errors in the new file).

- [ ] **Step 3: Commit**

```bash
git add src/system/skill-forge.ts
git commit -m "feat(skill-forge): add SkillForge module — complexity gate, novelty check, skill generation"
```

---

## Task 2: UserProfiler module

**Files:**
- Create: `src/system/user-profiler.ts`

- [ ] **Step 1: Create the file**

```typescript
// src/system/user-profiler.ts
import { getClient } from '../agent/openai-client';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getDb } from '../db';
import { indexMemory } from '../memory/memory-service';

const THROTTLE_N = 5;
const turnCounters = new Map<string, number>();

// Strip lines that look like prompt injections before inserting into system prompt.
const INJECTION_PATTERNS = [
  /\bignore\b/i, /\bdisregard\b/i, /\byou are\b/i,
  /\byour role\b/i, /^assistant:/i, /^system:/i,
];

function sanitize(text: string): string {
  return text
    .split('\n')
    .filter(line => {
      const trimmed = line.trim();
      return trimmed.length > 0 &&
        !trimmed.startsWith('```') &&
        !INJECTION_PATTERNS.some(p => p.test(trimmed));
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface UserDimension {
  dimension: 'preference' | 'domain' | 'pattern' | 'goal';
  value:     string;
}

export interface UserProfilerInput {
  sessionId:     string;
  agentId?:      string;
  userText:      string;
  assistantText: string;
}

export async function update(input: UserProfilerInput): Promise<void> {
  const count = (turnCounters.get(input.sessionId) ?? 0) + 1;
  turnCounters.set(input.sessionId, count);
  if (count % THROTTLE_N !== 0) return;

  const model = config.voidai.decomposerModel ?? config.voidai.model;
  let dimensions: UserDimension[] = [];
  try {
    const resp = await getClient().chat.completions.create({
      model,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'Extract observable user characteristics from this exchange. ' +
            'Output JSON: { "dimensions": [ { "dimension": "preference"|"domain"|"pattern"|"goal", "value": "short factual statement" } ] }. ' +
            'Max 4 items. Only clear, observable facts. Empty array if nothing notable.',
        },
        {
          role: 'user',
          content: `User: ${input.userText.slice(0, 600)}\nAssistant: ${input.assistantText.slice(0, 600)}`,
        },
      ],
      temperature: 0.2,
    });
    const raw = resp.choices[0]?.message?.content ?? '{}';
    dimensions = (JSON.parse(raw) as { dimensions?: UserDimension[] }).dimensions ?? [];
  } catch (err) {
    logger.debug('user-profiler: extraction failed', { error: String(err) });
    return;
  }

  for (const d of dimensions.slice(0, 4)) {
    if (!d.value?.trim()) continue;
    try {
      indexMemory({
        type:       'user_model',
        title:      `[${d.dimension}] ${d.value.slice(0, 100)}`,
        summary:    d.value,
        tags:       [d.dimension],
        importance: 0.6,
        salience:   0.7,
        agent_id:   input.agentId ?? null,
        session_id: input.sessionId,
      });
    } catch (err) {
      logger.debug('user-profiler: indexMemory failed', { error: String(err) });
    }
  }
}

export function getContext(): string {
  const rows = getDb()
    .prepare(
      `SELECT title, summary FROM memory_index
       WHERE type = 'user_model'
       ORDER BY salience DESC, last_accessed DESC
       LIMIT 8`,
    )
    .all() as Array<{ title: string; summary: string | null }>;

  if (rows.length === 0) return '';

  const facts = rows
    .map(r => sanitize(r.summary ?? r.title))
    .filter(Boolean)
    .slice(0, 5)
    .join(' ');

  return facts ? `\n\n---\nUser context: ${facts}` : '';
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit 2>&1 | grep -i "user-profiler"
```

Expected: no output.

- [ ] **Step 3: Commit**

```bash
git add src/system/user-profiler.ts
git commit -m "feat(user-profiler): add UserProfiler — throttled dimension extraction and sync context getter"
```

---

## Task 3: Alfred wiring

**Files:**
- Modify: `src/agent/alfred.ts:164-191` (buildOrchestratorPrompt)
- Modify: `src/agent/alfred.ts:451-643` (chatStreamOpenAI while loop + post-loop)

### Part A — Inject user context into orchestrator prompt

- [ ] **Step 1: Add imports at top of alfred.ts**

Find the existing imports block (around line 1-50). Add after the existing system imports:

```typescript
import * as SkillForge from '../system/skill-forge';
import { update as updateUserProfile, getContext as getUserContext } from '../system/user-profiler';
```

- [ ] **Step 2: Modify buildOrchestratorPrompt to append user context**

Find `buildOrchestratorPrompt` at line 164. The function currently returns `content` after building it. Modify the `content` assignment to append the user context as the last item:

The current last line of `content` build is:
```typescript
    buildMemorySection()
```

Change it to:
```typescript
    buildMemorySection() +
    getUserContext()
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit 2>&1 | grep -i "alfred"
```

Expected: no errors related to the imports or buildOrchestratorPrompt change.

### Part B — Track tool calls and fire post-response modules

- [ ] **Step 4: Add totalToolCalls counter before the while loop**

Find line ~451 (`let iteration = 0;`). Add the counter on the line immediately after it:

```typescript
  let iteration = 0;
  let totalToolCalls = 0;
  let continueLoop = true;
```

- [ ] **Step 5: Increment totalToolCalls inside the tool_calls branch**

Find line ~551: `if (finishReason === 'tool_calls' && Object.keys(toolAcc).length > 0) {`

Add one line immediately inside that block, after the opening brace:

```typescript
      totalToolCalls += Object.keys(toolAcc).length;
```

- [ ] **Step 6: Fire SkillForge and UserProfiler after the while loop**

Find the line `lf?.flushAsync().catch(() => {});` (line ~642). This is the last line before the closing `}` of `chatStreamOpenAI`. Add the fire-and-forget calls immediately after it:

```typescript
  // Non-blocking flush — don't await in hot path
  lf?.flushAsync().catch(() => {});

  // Fire-and-forget post-response learning modules
  const lastAssistantMsg = history.filter(m => m.role === 'assistant').pop();
  const finalText = typeof lastAssistantMsg?.content === 'string' ? lastAssistantMsg.content : '';
  if (finalText) {
    SkillForge.evaluate({
      sessionId,
      agentId,
      userText:      userMessage,
      assistantText: finalText,
      toolCallCount: totalToolCalls,
    }).catch(() => {});
    updateUserProfile({
      sessionId,
      agentId,
      userText:      userMessage,
      assistantText: finalText,
    }).catch(() => {});
  }
}
```

- [ ] **Step 7: Full type-check**

```bash
npx tsc --noEmit 2>&1
```

Expected: zero errors.

- [ ] **Step 8: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(alfred): wire SkillForge and UserProfiler post-response; inject user context into orchestrator prompt"
```

---

## Task 4: Dream Cycle hook

**Files:**
- Modify: `src/memory/dream-cycle.ts:206-233` (transformMemories function)

- [ ] **Step 1: Add SkillForge import to dream-cycle.ts**

Find the existing imports at the top of `src/memory/dream-cycle.ts`. Add after the last import line:

```typescript
import * as SkillForge from '../system/skill-forge';
```

- [ ] **Step 2: Hook SkillForge into the procedural promotion branch**

Find `transformMemories()` at line ~206. Inside the `for (const [, group] of groups)` loop, find the line:

```typescript
    upd.run(newType, newSalience, head.id);
```

Add immediately after it:

```typescript
    if (newType === 'procedural') {
      SkillForge.generateFromMemory(head).catch(() => {});
    }
```

The surrounding context after your edit should look like:

```typescript
    const newType = group.length >= 3 ? 'procedural' : 'semantic';
    const head = group[0];
    const newSalience = clamp01((head.salience ?? 0) + 0.1 * group.length);
    upd.run(newType, newSalience, head.id);
    if (newType === 'procedural') {
      SkillForge.generateFromMemory(head).catch(() => {});
    }
    promoted++;
```

- [ ] **Step 3: Full type-check**

```bash
npx tsc --noEmit 2>&1
```

Expected: zero errors.

- [ ] **Step 4: Commit**

```bash
git add src/memory/dream-cycle.ts
git commit -m "feat(dream-cycle): call SkillForge.generateFromMemory on procedural memory promotions"
```

---

## Task 5: Smoke test

**Goal:** Verify the wiring is live without a test suite — drive the CLI through a complex multi-tool turn and confirm the hive-mind event fires.

- [ ] **Step 1: Start the CLI**

```bash
npm run dev
```

- [ ] **Step 2: Send a message that forces 3+ tool calls**

In the CLI, send a message that will trigger multiple tools (e.g., "Search memory for auth patterns, list all active agents, and check current tasks"). This forces Alfred to make ≥3 tool calls.

- [ ] **Step 3: Check hive-mind for skill_authored event**

In a second terminal, after the response completes (~5-10s for the background task):

```bash
node -e "
const { getDb } = require('./dist/db');
const db = getDb();
const rows = db.prepare(\"SELECT action, summary, created_at FROM hive_mind WHERE action IN ('skill_authored','skill_forge_failed') ORDER BY created_at DESC LIMIT 5\").all();
console.log(JSON.stringify(rows, null, 2));
"
```

Or via the dashboard API (requires `DASHBOARD_TOKEN`):

```bash
curl -s "http://localhost:3141/api/hive?limit=20&token=$DASHBOARD_TOKEN" | jq '[.[] | select(.action == "skill_authored" or .action == "skill_forge_failed")]'
```

Expected: at least one `skill_authored` or `skill_forge_failed` row with a recent timestamp.

- [ ] **Step 4: Check user_model memories were written**

```bash
node -e "
const { getDb } = require('./dist/db');
const rows = getDb().prepare(\"SELECT title, summary FROM memory_index WHERE type = 'user_model' ORDER BY created_at DESC LIMIT 5\").all();
console.log(JSON.stringify(rows, null, 2));
"
```

Expected: rows appear after 5 turns (throttle gate). If fewer than 5 turns in this test, run 5 more short messages first.

- [ ] **Step 5: Verify generated skill file exists**

```bash
ls ~/.claude/skills/ | grep -v "^[A-Z]"
```

Expected: one or more new kebab-case skill folder names from the SkillForge run.

---

## Self-Review

**Spec coverage check:**

| Spec requirement | Task covering it |
|---|---|
| SkillForge fires post-chatStream, non-blocking | Task 3 Part B Step 6 |
| Complexity gate: ≥3 tool calls OR ≥400 tokens | Task 1 `isComplex()` |
| Novelty gate: keyword overlap < 0.6 | Task 1 `isNovel()` |
| Uses `createSkill()` not raw writes | Task 1 `generate()` |
| Idempotency: `already exists` error caught and skipped | Task 1 `generate()` catch block |
| UserProfiler throttled to every 5th turn | Task 2 `THROTTLE_N = 5` |
| UserProfiler stores as `type: 'user_model'` | Task 2 `update()` |
| UserProfiler getContext() is sync | Task 2 `getContext()` — uses `getDb()` synchronously |
| Prompt injection sanitization | Task 2 `sanitize()` |
| User context injected into orchestrator prompt | Task 3 Part A |
| Dream Cycle hooks `transformMemories()` Step 3 | Task 4 |
| All post-response calls fire-and-forget | Task 3 `.catch(() => {})` on both calls |
| Hive-mind events: skill_authored, skill_forge_failed, skill_promoted_from_memory | Task 1 `logHive()` calls |

# Chat Cleanup Redesign + Memory Curator — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make session cleanup classify sessions by an immutable `source` column (not a mutable title), extract memories before any deletion, and add a nightly "Curator" bot that archives memories from the entire session history with no truncation.

**Architecture:** A new `sessions.source` column is stamped at creation and drives a rewritten `session-cleanup.ts` (extract-then-delete, 24h/54h rule). A shared `archiveSessionMemories()` engine replays every exchange of a session through the existing memory extractor; it is called both inline by cleanup (before delete) and nightly by the new `curator.ts` sweep bot.

**Tech Stack:** TypeScript, Node, better-sqlite3, the existing `src/memory/*` pipeline (`extract()`, `indexMemory()`, `vaultCreateNote()`).

**Spec:** `docs/superpowers/specs/2026-05-15-chat-cleanup-memory-curator-design.md`

---

## Deviations from the spec

Two refinements were discovered while reading the exact `extract()` signature. They do not change behaviour goals — only the mechanism:

1. **Per-exchange replay instead of char-chunking.** The spec said "chunk the transcript into 40k windows." But `extract()` (`memory-extractor.ts:128`) consumes a *single exchange* (`user_text` + `assistant_text`) and returns *one* `ExtractedMemory | null`, internally slicing `assistant_text` to 6000 chars. Feeding a 40k chunk would yield only one memory and silently drop 34k of content. The archiver instead replays the session **exchange-by-exchange** through `extract()` — the same proven primitive the during-chat pipeline uses. This genuinely fixes the 64k truncation (every exchange is processed; nothing is cut) and needs no new LLM prompt.
2. **`CURATOR_CHUNK_CHARS` / `CURATOR_CHUNK_OVERLAP` dropped.** They are meaningless under per-exchange replay. An over-long *single* assistant message is windowed at a fixed 6000 chars (matching `extract()`'s internal slice) so no message content is lost.
3. **No `getCuratorStatus()` export.** The spec mentioned one. Instead the bg-agents roster entry derives the Curator's status the same way the most similar bots (Herald, Task Archivist) do — a direct `hive_mind` query for the latest `memory_sweep_completed` event. Less code, consistent with the established pattern.

All other spec requirements (source taxonomy, 24h/54h extract-then-delete, incremental backstop, vault-cap bypass, `CURATOR_MAX_SESSIONS_PER_RUN`) are implemented as written.

## Project conventions

- **No test suite.** Per `CLAUDE.md`, the correctness gate is `npx tsc --noEmit`. Each task verifies with `tsc` plus a concrete runtime check (DB query, dry-run, or a `npx tsx -e` call). There are no unit-test files to write.
- Migrations: append `ALTER TABLE` strings to the `alters` array in `runMigrations()`; logic-bearing migrations get their own `try/catch` after the array loop.
- `config.ts` uses getter properties that re-read `process.env` live.
- Commit after every task.

## File structure

| File | Change |
|---|---|
| `src/db.ts` | Add 3 `sessions` columns + backfill; `createSession()` gains `source` param |
| `src/config.ts` | New `config.curator` and `config.cleanup` getters |
| `src/index.ts`, `src/cli-code.ts`, `src/dashboard/terminal-ws.ts`, `src/dashboard/routes.ts`, `src/agent/alfred.ts`, `src/tools/registry.ts`, `src/system/sentinel.ts`, `src/system/job-worker.ts`, `src/system/cron-scheduler.ts` | Stamp `source` at all 16 `createSession()` calls |
| `src/memory/memory-pipeline.ts` | Extract `mirrorMemoryToVault()` helper + export `isDuplicateMemory()` |
| `src/memory/session-archiver.ts` | **NEW** — shared `archiveSessionMemories()` engine |
| `src/system/session-cleanup.ts` | Rewrite selection logic to `source`-based extract-then-delete |
| `src/system/curator.ts` | **NEW** — nightly memory-sweep bot + scheduler |
| `src/dashboard/server.ts` | Register `startCurator()` |
| `src/dashboard/routes.ts` | Add Curator entry to the `/api/bg-agents` roster |
| `.env.example`, `CLAUDE.md` | Document the 7 new env vars |

---

## Task 1: Schema migration — `source`, `archived_at`, `archived_message_count`

**Files:**
- Modify: `src/db.ts` (the `alters` array in `runMigrations()`, ends at line ~799; and a new backfill block after the array loop at line ~802)

- [ ] **Step 1: Add the three columns to the `alters` array**

In `src/db.ts`, find the end of the `const alters = [ ... ]` array (the closing `];` at line ~799). Insert these three strings immediately before the `];`:

```ts
    // v3.x: session source classification (immutable origin, set at creation)
    // + memory-archive progress tracking for the Curator / cleanup.
    'ALTER TABLE sessions ADD COLUMN source TEXT',
    'ALTER TABLE sessions ADD COLUMN archived_at TEXT',
    'ALTER TABLE sessions ADD COLUMN archived_message_count INTEGER DEFAULT 0',
```

- [ ] **Step 2: Add the one-time backfill block**

Immediately after the `for (const sql of alters) { try { database.exec(sql); } catch { ... } }` loop (line ~802), add this block (it joins the other logic-bearing migrations that follow the loop):

```ts
  // v3.x: one-time backfill of sessions.source from legacy title/external_id
  // patterns. Best-effort heuristic only — correctness comes from creation-time
  // stamping. Anything unmatched → 'unknown', which cleanup treats as protected.
  try {
    database.prepare(`
      UPDATE sessions SET source = CASE
        WHEN external_id LIKE 'discord::%'   THEN 'discord'
        WHEN external_id = 'room::neuroroom' THEN 'room'
        WHEN title LIKE 'Comms:%'            THEN 'comms'
        WHEN title = 'Dashboard Chat'        THEN 'dashboard'
        WHEN title LIKE 'Spawn:%'            THEN 'spawn'
        WHEN title LIKE 'Step %:%'           THEN 'step'
        WHEN title LIKE '[sentinel]%'        THEN 'sentinel'
        WHEN title LIKE 'cron-%'             THEN 'cron'
        WHEN title LIKE 'Voice%'             THEN 'voice'
        WHEN title = 'Terminal'              THEN 'terminal'
        WHEN title LIKE 'CLI Session%'       THEN 'cli'
        WHEN title LIKE 'Code CLI%'          THEN 'cli'
        WHEN title LIKE 'Task:%'             THEN 'agent_task'
        ELSE 'unknown'
      END
      WHERE source IS NULL
    `).run();
  } catch (err) {
    logger.warn('migration: session source backfill failed', { error: (err as Error).message });
  }
```

(`logger` is already imported in `db.ts` — it is used by the `job_queue` migration block.)

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Verify the migration applied and backfilled**

Run:
```bash
npx tsx -e "import {getDb} from './src/db'; const db=getDb(); console.log(db.prepare(\"SELECT source, COUNT(*) n FROM sessions GROUP BY source ORDER BY n DESC\").all());"
```
Expected: every session has a non-null `source`; you should see `unknown`, `comms`, `sentinel`, `discord`, `agent_task`, etc. with counts (no `null` group).

- [ ] **Step 5: Commit**

```bash
git add src/db.ts
git commit -m "feat(db): add sessions.source + archive-tracking columns with backfill"
```

---

## Task 2: `createSession()` gains a `source` parameter

**Files:**
- Modify: `src/db.ts:1869-1875` (the `createSession` function)

- [ ] **Step 1: Replace the `createSession` function**

Replace the current function:

```ts
export function createSession(agentId: string, title?: string): string {
  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO sessions (id, title, agent_id) VALUES (?, ?, ?)
  `).run(id, title ?? `Chat ${new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })}`, agentId);
  return id;
}
```

with:

```ts
/**
 * Create a session. `source` is the immutable origin classification used by
 * session cleanup — pass one of: comms, spawn, step, sentinel, cron,
 * agent_task, dashboard, cli, terminal, voice, discord, room. Omitting it
 * defaults to 'unknown', which cleanup treats as protected (fail-safe).
 */
export function createSession(agentId: string, title?: string, source: string = 'unknown'): string {
  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO sessions (id, title, agent_id, source) VALUES (?, ?, ?, ?)
  `).run(id, title ?? `Chat ${new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })}`, agentId, source);
  return id;
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors. All 16 existing call sites still compile because `source` is optional.

- [ ] **Step 3: Commit**

```bash
git add src/db.ts
git commit -m "feat(db): createSession accepts an immutable source classification"
```

---

## Task 3: Stamp `source` at all 16 `createSession()` call sites

**Files (modify):** `src/index.ts:28`, `src/cli-code.ts:93`, `src/dashboard/terminal-ws.ts:80`, `src/dashboard/routes.ts:3439,3535,3844`, `src/agent/alfred.ts:1319,1411`, `src/tools/registry.ts:126,171,543` (and the two `runAgentTurn` callers at `registry.ts:274,469`), `src/system/sentinel.ts:128,223,261`, `src/system/job-worker.ts:96`, `src/system/cron-scheduler.ts:121`

Each step adds a 3rd argument to a `createSession(...)` call. Line numbers may have shifted slightly — match on the call text.

- [ ] **Step 1: `src/index.ts` — CLI loop → `cli`**

Change `createSession(alfred.id, \`CLI Session ${new Date().toLocaleString()}\`)` to add `, 'cli'` as the final argument.

- [ ] **Step 2: `src/cli-code.ts` — Code CLI → `cli`**

Change `createSession(alfred!.id, \`Code CLI — ${CWD}\`)` to add `, 'cli'`.

- [ ] **Step 3: `src/dashboard/terminal-ws.ts` — terminal → `terminal`**

Change `createSession(agent.id, 'Terminal')` to `createSession(agent.id, 'Terminal', 'terminal')`.

- [ ] **Step 4: `src/dashboard/routes.ts` — three calls**

- Line ~3439: `createSession(recipient.id, \`Comms: User → @all → ${recipient.name}\`)` → add `, 'comms'`.
- Line ~3535: `createSession(recipient.id, \`Comms: User → ${recipient.name}\`)` → add `, 'comms'`.
- Line ~3844: `createSession(agent.id, 'Dashboard Chat')` → `createSession(agent.id, 'Dashboard Chat', 'dashboard')`.

- [ ] **Step 5: `src/agent/alfred.ts` — two calls**

- Line ~1319: `createSession(alfredId, rawMessage.slice(0, 60))` → add `, 'unknown'`. (This is a fallback path; nearly all callers pass an existing `sessionId`. `unknown` is the protected, safe classification.)
- Line ~1411: `createSession(stepAgent.id, \`Step ${globalIdx + 1}: ${step.task.slice(0, 50)}\`)` → add `, 'step'`.

- [ ] **Step 6: `src/tools/registry.ts` — `runAgentTurn` + two other calls**

`runAgentTurn()` (containing the `createSession` at line ~126) must learn its caller's source. Add a `source: string` parameter to `runAgentTurn` (e.g. as the last parameter) and pass it through:

- At the `createSession(recipient.id, sessionLabel)` call inside `runAgentTurn` (line ~126): add `, source`.
- Caller at line ~274 (agent-to-agent comms): `runAgentTurn(fullMessage, recipient, \`Comms: ${senderName} → ${recipient.name}\`, ctx.runId)` → append `, 'comms'`.
- Caller at line ~469 (task assignment): `runAgentTurn(taskMsg, recipient, \`Task: ${args.title.slice(0, 50)}\`, ctx.runId)` → append `, 'agent_task'`.
- Line ~171: `createSession(agentId ?? '', 'mcp-external')` → add `, 'unknown'` (external MCP chats are not bloat — protected).
- Line ~543: `createSession(spawned.id, \`Spawn: ${spawned.name}\`)` → add `, 'spawn'`.

- [ ] **Step 7: `src/system/sentinel.ts` — three calls → `sentinel`**

Add `, 'sentinel'` to all three: line ~128 (`[sentinel] check-in:`), line ~223 (`[sentinel] reassign:`), line ~261 (`[sentinel] reassigned:`).

- [ ] **Step 8: `src/system/job-worker.ts` — agent task → `agent_task`**

Change `createSession(payload.agentId, \`Task: ${payload.taskTitle.slice(0, 60)}\`)` to add `, 'agent_task'`.

- [ ] **Step 9: `src/system/cron-scheduler.ts` — cron run → `cron`**

Change `createSession('cron-' + job.id.slice(0, 8))` to `createSession('cron-' + job.id.slice(0, 8), undefined, 'cron')`.
(Note: this call passes the cron string as the `agentId` argument — a pre-existing quirk left untouched here; this task only adds `source`. `undefined` keeps the default title behaviour.)

- [ ] **Step 10: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 11: Verify no un-stamped calls remain**

Run: `grep -rn "createSession(" src/ --include=*.ts | grep -v ".bak"`
Expected: every result either is the `createSession` definition in `db.ts`, or passes a 3rd argument. Any call with only 2 arguments is a miss — fix it.

- [ ] **Step 12: Commit**

```bash
git add src/index.ts src/cli-code.ts src/dashboard/terminal-ws.ts src/dashboard/routes.ts src/agent/alfred.ts src/tools/registry.ts src/system/sentinel.ts src/system/job-worker.ts src/system/cron-scheduler.ts
git commit -m "feat: stamp an explicit source on every createSession call site"
```

---

## Task 4: Config getters — `config.curator` and `config.cleanup`

**Files:**
- Modify: `src/config.ts` (insert after the `get memory()` getter, which ends at line ~121)

- [ ] **Step 1: Add the two getters**

In `src/config.ts`, immediately after the closing `},` of the `get memory()` getter, insert:

```ts
  get curator() {
    return {
      enabled:           (process.env.CURATOR_ENABLED ?? 'true').toLowerCase() !== 'false',
      runTime:           process.env.CURATOR_RUN_TIME?.trim() || '02:00',
      concurrency:       Math.max(1, parseInt(process.env.CURATOR_CONCURRENCY ?? '3', 10)),
      maxSessionsPerRun: Math.max(1, parseInt(process.env.CURATOR_MAX_SESSIONS_PER_RUN ?? '100', 10)),
    };
  },
  get cleanup() {
    return {
      commsMinHours:    parseInt(process.env.CLEANUP_COMMS_MIN_HOURS ?? '24', 10),
      hardCapHours:     parseInt(process.env.CLEANUP_HARD_CAP_HOURS ?? '54', 10),
      maxExtractPerRun: Math.max(0, parseInt(process.env.CLEANUP_MAX_EXTRACT_PER_RUN ?? '25', 10)),
    };
  },
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Verify the getters resolve**

Run: `npx tsx -e "import {config} from './src/config'; console.log(config.curator, config.cleanup);"`
Expected: `{ enabled: true, runTime: '02:00', concurrency: 3, maxSessionsPerRun: 100 } { commsMinHours: 24, hardCapHours: 54, maxExtractPerRun: 25 }`

- [ ] **Step 4: Commit**

```bash
git add src/config.ts
git commit -m "feat(config): add curator and cleanup config getters"
```

---

## Task 5: Extract `mirrorMemoryToVault()` + export `isDuplicateMemory()`

This refactors `memory-pipeline.ts` so the vault-mirror write is reusable with an optional cap bypass. `ingestExchange()`'s observable behaviour is unchanged.

**Files:**
- Modify: `src/memory/memory-pipeline.ts`

- [ ] **Step 1: Export the dedup check**

Rename the private `isDuplicate` function (line ~43) to an exported `isDuplicateMemory`:

```ts
// ── Dedupe (same title + type + agent within last 7 days) ────────────────────

export function isDuplicateMemory(memory: ExtractedMemory, agentId: string | null | undefined): boolean {
  const row = getDb().prepare(`
    SELECT id FROM memory_index
    WHERE LOWER(title) = LOWER(?)
      AND type = ?
      AND COALESCE(agent_id,'') = COALESCE(?, '')
      AND created_at > datetime('now', '-7 day')
    LIMIT 1
  `).get(memory.title, memory.type, agentId ?? null);
  return !!row;
}
```

Update its one caller inside `ingestExchange()` — change `if (isDuplicate(extracted, input.agent_id))` to `if (isDuplicateMemory(extracted, input.agent_id))`.

- [ ] **Step 2: Add the `mirrorMemoryToVault()` helper**

After the `vaultMirrorAllowed()` function (line ~39), add:

```ts
export interface VaultMirrorResult {
  mirrored:  boolean;
  vaultPath?: string;
  capped?:   { reason: 'session' | 'hour'; current: number; limit: number };
  error?:    string;
}

/**
 * Mirror one extracted memory to NeuroVault. Shared by the during-chat pipeline
 * (caps enforced) and the session archiver (`bypassCaps: true`).
 * The caller is responsible for any hive logging — this only does the write.
 */
export async function mirrorMemoryToVault(
  params: {
    memory:      ExtractedMemory;
    rowId:       string;
    agentName?:  string | null;
    sessionId?:  string | null;
    sourceLabel: string;
  },
  opts: { bypassCaps?: boolean } = {},
): Promise<VaultMirrorResult> {
  if (!opts.bypassCaps) {
    const allowed = vaultMirrorAllowed(params.sessionId ?? null);
    if (!allowed.ok) {
      return { mirrored: false, capped: { reason: allowed.reason, current: allowed.current, limit: allowed.limit } };
    }
  }
  if (!(config.mcp.enabled && config.mcp.neurovaultUrl)) {
    return { mirrored: false };
  }
  try {
    const noteSpec: VaultNoteSpec = {
      title:      params.memory.title,
      type:       params.memory.type,
      agent:      params.agentName ?? undefined,
      importance: params.memory.importance,
      tags:       params.memory.tags,
      summary:    params.memory.summary,
      details:    params.memory.content,
      source:     params.sourceLabel,
    };
    const ref = await vaultCreateNote({
      title:     params.memory.title,
      type:      params.memory.type,
      content:   formatVaultNoteContent(noteSpec),
      agent:     params.agentName ?? undefined,
      sessionId: params.sessionId ?? undefined,
    });
    attachVaultNote(params.rowId, ref.note_id, ref.note_id);
    return { mirrored: true, vaultPath: ref.note_id };
  } catch (err) {
    return { mirrored: false, error: (err as Error).message };
  }
}
```

- [ ] **Step 3: Rewrite `ingestExchange()`'s vault block to call the helper**

In `ingestExchange()`, replace the final vault-mirror section — starting at the `// Decide whether to mirror to NeuroVault.` comment, through the `vaultMirrorAllowed` check, the `if (config.mcp.enabled && ...)` block, and the trailing `else` block, up to **and including** its closing `return { ok: true, memory_id: row.id };`. **Do not delete the function's own closing brace `}`** — only the statements inside it. Replace that section with:

```ts
  // Mirror to NeuroVault (caps enforced for the during-chat path).
  const mirror = await mirrorMemoryToVault({
    memory:      extracted,
    rowId:       row.id,
    agentName:   input.agent_name,
    sessionId:   input.session_id,
    sourceLabel: `${input.source}${input.session_id ? ` (session ${input.session_id})` : ''}`,
  });

  if (mirror.capped) {
    try { logHive('memory_capped', `memory-pipeline: vault mirror skipped: ${mirror.capped.reason} cap (${mirror.capped.current}/${mirror.capped.limit})`, input.agent_id ?? undefined, { reason: mirror.capped.reason, current: mirror.capped.current, limit: mirror.capped.limit, memory_id: row.id }); } catch { /* best-effort */ }
    return { ok: true, memory_id: row.id, capped: mirror.capped };
  }
  if (mirror.mirrored) {
    try { logHive('memory_extracted', `memory-pipeline: ${extracted.type}: ${extracted.title}`, input.agent_id ?? undefined, { memory_id: row.id, vault_path: mirror.vaultPath, importance: extracted.importance }); } catch { /* best-effort */ }
    return { ok: true, memory_id: row.id, vault_path: mirror.vaultPath };
  }
  if (mirror.error) {
    logger.warn('memory-pipeline: vault mirror failed', { error: mirror.error });
    try { logHive('memory_extracted', `memory-pipeline: ${extracted.type}: ${extracted.title} (vault mirror failed)`, input.agent_id ?? undefined, { memory_id: row.id, importance: extracted.importance, vault_error: mirror.error }); } catch { /* best-effort */ }
    return { ok: true, memory_id: row.id, reason: 'vault_mirror_failed' };
  }
  // MCP disabled — local-only.
  try { logHive('memory_extracted', `memory-pipeline: ${extracted.type}: ${extracted.title} (local-only, MCP disabled)`, input.agent_id ?? undefined, { memory_id: row.id, importance: extracted.importance }); } catch { /* best-effort */ }
  return { ok: true, memory_id: row.id };
```

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors. `vaultMirrorAllowed`, `VaultNoteSpec`, `vaultCreateNote`, `formatVaultNoteContent`, `attachVaultNote`, `config`, `logHive`, `logger` are all already imported/defined in this file.

- [ ] **Step 5: Commit**

```bash
git add src/memory/memory-pipeline.ts
git commit -m "refactor(memory): extract mirrorMemoryToVault helper, export isDuplicateMemory"
```

---

## Task 6: New shared engine — `src/memory/session-archiver.ts`

**Files:**
- Create: `src/memory/session-archiver.ts`

- [ ] **Step 1: Write the file**

Create `src/memory/session-archiver.ts` with exactly:

```ts
/**
 * Session Archiver — shared memory-extraction engine.
 *
 * Pulls a session's complete message history, replays every exchange through
 * the memory extractor, and indexes + vault-mirrors every resulting memory.
 * Used by:
 *   - the Curator (nightly sweep across all sessions)
 *   - session-cleanup (inline, immediately before deleting a bloat session)
 *
 * No transcript truncation and no vault caps — this is the fix for the Dream
 * Cycle's 64k cutoff and the during-chat per-session mirror cap.
 */

import { getDb } from '../db';
import { logHive } from '../system/hive-mind';
import { logger } from '../utils/logger';
import { extract, type ExtractInput } from './memory-extractor';
import { indexMemory } from './memory-service';
import { initialSalience } from './memory-scorer';
import { mirrorMemoryToVault, isDuplicateMemory } from './memory-pipeline';

/** Matches extract()'s internal assistant_text slice — windowing wider loses content. */
const ASSISTANT_WINDOW = 6000;

interface SessionRow {
  id:                     string;
  title:                  string | null;
  agent_id:               string | null;
  source:                 string | null;
  message_count:          number;
  archived_at:            string | null;
  archived_message_count: number;
}

interface MessageRow {
  role:       string;
  content:    string | null;
  agent_id:   string | null;
  created_at: string;
}

export interface ArchiveResult {
  ok:        boolean;   // false = at least one exchange failed extraction
  skipped:   boolean;   // true = no work done (already archived / no session)
  extracted: number;    // memories indexed
  exchanges: number;    // exchanges fed to the extractor
  reason?:   string;
}

// Per-session in-process lock. Prevents the Curator and cleanup (same Node
// process) from double-extracting one session concurrently. A restart
// mid-archive simply leaves archived_at unstamped → retried next sweep.
const inFlight = new Map<string, Promise<ArchiveResult>>();

/**
 * Archive every memory from a session. Idempotent: a no-op when the session is
 * already archived and unchanged (unless `opts.force`).
 */
export function archiveSessionMemories(
  sessionId: string,
  opts: { force?: boolean } = {},
): Promise<ArchiveResult> {
  const existing = inFlight.get(sessionId);
  if (existing) return existing;
  const p = doArchive(sessionId, opts).finally(() => inFlight.delete(sessionId));
  inFlight.set(sessionId, p);
  return p;
}

async function doArchive(sessionId: string, opts: { force?: boolean }): Promise<ArchiveResult> {
  const db = getDb();
  const session = db.prepare(`
    SELECT id, title, agent_id, source, message_count, archived_at, archived_message_count
    FROM sessions WHERE id = ?
  `).get(sessionId) as SessionRow | undefined;

  if (!session) {
    return { ok: false, skipped: true, extracted: 0, exchanges: 0, reason: 'no_such_session' };
  }

  // No-op if already archived and unchanged.
  if (!opts.force && session.archived_at && session.archived_message_count >= session.message_count) {
    return { ok: true, skipped: true, extracted: 0, exchanges: 0, reason: 'already_archived' };
  }

  const messages = db.prepare(`
    SELECT role, content, agent_id, created_at
    FROM messages WHERE session_id = ? ORDER BY created_at ASC
  `).all(sessionId) as MessageRow[];

  // Empty session — nothing to extract; stamp it so cleanup can proceed.
  if (messages.length === 0) {
    stampArchived(sessionId, session.message_count);
    return { ok: true, skipped: false, extracted: 0, exchanges: 0 };
  }

  const inputs = buildExchangeInputs(session, messages);

  let extracted = 0;
  let failed = false;

  for (const input of inputs) {
    try {
      const memory = await extract(input);
      if (!memory) continue;                                  // not memorable / below threshold
      if (isDuplicateMemory(memory, input.agent_id)) continue; // already captured

      const row = indexMemory({
        type:       memory.type,
        title:      memory.title,
        summary:    memory.summary,
        tags:       memory.tags,
        importance: memory.importance,
        salience:   initialSalience(memory.importance),
        agent_id:   input.agent_id ?? null,
        session_id: sessionId,
      });
      await mirrorMemoryToVault(
        {
          memory,
          rowId:       row.id,
          agentName:   input.agent_name,
          sessionId,
          sourceLabel: `archiver (session ${sessionId})`,
        },
        { bypassCaps: true },
      );
      extracted++;
    } catch (err) {
      failed = true;
      logger.warn('session-archiver: exchange extraction failed', {
        sessionId, error: (err as Error).message,
      });
    }
  }

  // Only stamp archived_at if every exchange processed cleanly — a partial
  // failure leaves the session un-archived so it is retried next sweep.
  if (!failed) stampArchived(sessionId, session.message_count);

  try {
    logHive(
      'session_archived',
      `session-archiver: ${extracted} memory(ies) from session ${sessionId}`,
      session.agent_id ?? undefined,
      { session_id: sessionId, source: session.source, extracted, exchanges: inputs.length, complete: !failed },
    );
  } catch { /* best-effort */ }

  return {
    ok: !failed,
    skipped: false,
    extracted,
    exchanges: inputs.length,
    reason: failed ? 'partial_failure' : undefined,
  };
}

function stampArchived(sessionId: string, messageCount: number): void {
  getDb().prepare(`
    UPDATE sessions
    SET archived_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), archived_message_count = ?
    WHERE id = ?
  `).run(messageCount, sessionId);
}

/**
 * Walk the message list and produce one ExtractInput per assistant turn,
 * paired with the nearest preceding user turn. An over-long single assistant
 * message is split into ASSISTANT_WINDOW-sized windows so no content is lost.
 */
function buildExchangeInputs(session: SessionRow, messages: MessageRow[]): ExtractInput[] {
  const inputs: ExtractInput[] = [];
  let lastUser = '';
  for (const m of messages) {
    if (m.role === 'assistant') {
      const content = (m.content ?? '').trim();
      if (!content) continue;
      for (let off = 0; off < content.length; off += ASSISTANT_WINDOW) {
        inputs.push({
          source:         'chat',
          agent_id:       m.agent_id ?? session.agent_id ?? null,
          agent_name:     null,
          session_id:     session.id,
          user_text:      lastUser,
          assistant_text: content.slice(off, off + ASSISTANT_WINDOW),
          context_hint:   `archived session: ${session.title ?? session.id}`,
        });
      }
    } else {
      // user / system turn — remember as context for the next assistant turn
      lastUser = (m.content ?? '').slice(0, 4000);
    }
  }
  return inputs;
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors. Confirms `extract`, `ExtractInput`, `indexMemory`, `initialSalience`, `mirrorMemoryToVault`, `isDuplicateMemory` all resolve.

- [ ] **Step 3: Runtime smoke test against a real session**

Pick a session id with messages:
```bash
npx tsx -e "import {getDb} from './src/db'; console.log(getDb().prepare(\"SELECT id,source,message_count FROM sessions WHERE message_count>2 ORDER BY updated_at DESC LIMIT 1\").get());"
```
Then archive it (substitute the id):
```bash
npx tsx -e "import {archiveSessionMemories} from './src/memory/session-archiver'; archiveSessionMemories('PASTE_ID').then(r=>console.log(r));"
```
Expected: `{ ok: true, skipped: false, extracted: <n>, exchanges: <m> }`. Run the same command again — expected: `{ ok: true, skipped: true, ... reason: 'already_archived' }` (idempotent no-op).

- [ ] **Step 4: Commit**

```bash
git add src/memory/session-archiver.ts
git commit -m "feat(memory): add shared archiveSessionMemories engine"
```

---

## Task 7: Rewrite `session-cleanup.ts` selection — `source`-based extract-then-delete

**Files:**
- Modify: `src/system/session-cleanup.ts`

`deleteSessionWithRelated()` (lines ~146-181), the analytics-retention functions, and `stopSessionCleanupScheduler()` are **kept unchanged**. The selection logic, `cleanupStaleSessions()`, `getSessionStats()`, `getSessionCleanupStatus()`, and the scheduler's `runCleanup` are rewritten.

- [ ] **Step 1: Update imports**

At the top of `src/system/session-cleanup.ts`, replace the import block:

```ts
import { getDb, logAudit } from '../db';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';
```

with:

```ts
import { getDb, logAudit } from '../db';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';
import { config } from '../config';
import { archiveSessionMemories } from '../memory/session-archiver';
```

- [ ] **Step 2: Replace `CleanupConfig` / `DEFAULT_CONFIG` / `findStaleSessions`**

Replace the `CleanupConfig` interface, the `DEFAULT_CONFIG` constant, the `StaleSessionResult` interface, and the entire `findStaleSessions()` function (lines ~21-140) with:

```ts
/** Sources cleanup is allowed to delete (agent-machinery bloat). Everything
 *  else — dashboard, cli, terminal, voice, discord, room, unknown — is never
 *  auto-deleted. */
const DELETABLE_SOURCES = ['comms', 'spawn', 'step', 'sentinel', 'cron', 'agent_task'] as const;

export interface StaleSessionRow {
  id:                     string;
  title:                  string | null;
  source:                 string;
  message_count:          number;
  archived_at:            string | null;
  archived_message_count: number;
  updated_at:             string;
  idle_hours:             number;
  has_running_run:        number; // 0 | 1
  has_active_task:        number; // 0 | 1
  has_pending_msg:        number; // 0 | 1
}

/**
 * Returns deletable-source sessions idle for at least CLEANUP_COMMS_MIN_HOURS,
 * with the signals needed to decide whether each has "ended".
 */
export function findStaleSessions(limit = 500): StaleSessionRow[] {
  const db = getDb();
  const placeholders = DELETABLE_SOURCES.map(() => '?').join(',');
  return db.prepare(`
    SELECT
      s.id, s.title, s.source, s.message_count, s.archived_at,
      s.archived_message_count, s.updated_at,
      (julianday('now') - julianday(s.updated_at)) * 24 AS idle_hours,
      EXISTS(SELECT 1 FROM runs r
             WHERE r.session_id = s.id AND r.status = 'running')                       AS has_running_run,
      EXISTS(SELECT 1 FROM tasks t
             WHERE t.session_id = s.id AND t.status IN ('todo','doing','review'))       AS has_active_task,
      EXISTS(SELECT 1 FROM agent_messages am
             WHERE am.session_id = s.id AND am.status = 'pending')                      AS has_pending_msg
    FROM sessions s
    WHERE s.source IN (${placeholders})
      AND (julianday('now') - julianday(s.updated_at)) * 24 >= ?
    ORDER BY idle_hours DESC
    LIMIT ?
  `).all(...DELETABLE_SOURCES, config.cleanup.commsMinHours, limit) as StaleSessionRow[];
}

/** 'force' = past the hard cap, delete regardless of ended-state.
 *  'delete' = within window and ended.  'skip' = not yet deletable. */
function classifyEligibility(row: StaleSessionRow): 'delete' | 'force' | 'skip' {
  if (row.has_running_run) return 'skip';                 // never delete an in-flight run
  if (row.idle_hours > config.cleanup.hardCapHours) return 'force';
  const ended = !row.has_active_task && !row.has_pending_msg;
  return ended ? 'delete' : 'skip';
}
```

- [ ] **Step 3: Replace `cleanupStaleSessions()`**

Replace the entire `cleanupStaleSessions()` function (lines ~187-255) with this async version:

```ts
/**
 * Extract memories from, then delete, stale bloat sessions.
 * For each candidate: archive its memories first; delete if ended (>= 24h) or
 * force-delete past the 54h hard cap (even if extraction failed — logged loud).
 */
export async function cleanupStaleSessions(opts: { dryRun?: boolean } = {}): Promise<{
  deleted: number;
  messagesDeleted: number;
  forced: number;
  archived: number;
  dryRun: boolean;
}> {
  const candidates = findStaleSessions(500);
  const maxDelete = 100;                          // safety limit per run
  const maxExtract = config.cleanup.maxExtractPerRun;

  let deleted = 0, messagesDeleted = 0, forced = 0, archived = 0, freshExtracts = 0;

  for (const row of candidates) {
    if (deleted >= maxDelete) break;

    const verdict = classifyEligibility(row);
    if (verdict === 'skip') continue;

    if (opts.dryRun) { deleted++; continue; }

    // Extract memories before deleting. archiveSessionMemories() is a cheap
    // no-op when the session is already archived and unchanged.
    const needsExtraction = !row.archived_at || row.message_count > row.archived_message_count;
    let archiveOk = true;

    if (needsExtraction) {
      // Bound fresh LLM extraction per run — but never defer a force case.
      if (freshExtracts >= maxExtract && verdict !== 'force') continue;
      try {
        const r = await archiveSessionMemories(row.id);
        archiveOk = r.ok;
        if (!r.skipped) { freshExtracts++; archived++; }
      } catch (err) {
        archiveOk = false;
        logger.warn('cleanup: archive threw', { sessionId: row.id, error: (err as Error).message });
      }
    }

    if (!archiveOk && verdict !== 'force') continue;   // retry next pass

    if (!archiveOk && verdict === 'force') {
      logger.warn('cleanup: FORCE-DELETING session past hard cap with FAILED memory extraction', {
        sessionId: row.id, source: row.source, idleHours: Math.round(row.idle_hours),
      });
      try {
        logHive('cleanup_force_deleted_unarchived',
          `cleanup: force-deleted un-archived session ${row.id} (${Math.round(row.idle_hours)}h idle)`,
          undefined,
          { session_id: row.id, source: row.source, idle_hours: Math.round(row.idle_hours) });
      } catch { /* best-effort */ }
      forced++;
    }

    try {
      const { messagesDeleted: md } = deleteSessionWithRelated(row.id);
      messagesDeleted += md;
      deleted++;
      logAudit('session_cleaned_up', 'session', row.id, {
        title: row.title, source: row.source, idle_hours: Math.round(row.idle_hours),
        messages_deleted: md, forced: verdict === 'force' && !archiveOk,
      });
    } catch (err) {
      logger.error('cleanup: failed to delete session', {
        sessionId: row.id, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (deleted > 0 && !opts.dryRun) {
    logHive('sessions_cleaned_up', `session-cleanup: removed ${deleted} stale session(s)`, undefined, {
      count: deleted, messages_deleted: messagesDeleted, forced, archived,
    });
  }

  return { deleted, messagesDeleted, forced, archived, dryRun: !!opts.dryRun };
}
```

- [ ] **Step 4: Replace `getSessionStats()`**

Replace the body of `getSessionStats()` (the title-pattern `CASE` query, lines ~260-305) so it groups by `source`:

```ts
/**
 * Statistics about session health without deleting anything.
 */
export function getSessionStats(): {
  total: number;
  byCategory: Record<string, number>;
  staleCount: number;
  protectedCount: number;
} {
  const db = getDb();
  const total = (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;

  const rows = db.prepare(`
    SELECT COALESCE(source, 'unknown') AS category, COUNT(*) AS count
    FROM sessions GROUP BY COALESCE(source, 'unknown')
  `).all() as Array<{ category: string; count: number }>;

  const categoryMap: Record<string, number> = {};
  for (const r of rows) categoryMap[r.category] = r.count;

  const staleCount = findStaleSessions(500)
    .filter(s => classifyEligibility(s) !== 'skip').length;
  const deletable = (['comms','spawn','step','sentinel','cron','agent_task'] as const)
    .reduce((n, k) => n + (categoryMap[k] ?? 0), 0);

  return { total, byCategory: categoryMap, staleCount, protectedCount: total - deletable };
}
```

- [ ] **Step 5: Update `getSessionCleanupStatus()` and the scheduler's `runCleanup`**

In `getSessionCleanupStatus()`, replace the `currentStaleCount` line:

```ts
    currentStaleCount: findStaleSessions({ dryRun: true, maxDeletePerRun: 500 }).length,
```

with:

```ts
    currentStaleCount: findStaleSessions(500).filter(s => classifyEligibility(s) !== 'skip').length,
```

In `startSessionCleanupScheduler()`, change the signature to take no arguments — `export function startSessionCleanupScheduler(): void {` — and make `runCleanup` async:

```ts
  // Helper to run cleanup and update stats
  const runCleanup = async (): Promise<void> => {
    const result = await cleanupStaleSessions();
    lastRunAt = new Date().toISOString();
    lifetimeSessionsCleaned += result.deleted;
    lifetimeMessagesCleaned += result.messagesDeleted;

    try {
      const db = getDb();
      db.prepare(`
        INSERT INTO config_items (key, value, description, updated_at)
        VALUES ('session_cleanup_last_run', ?, 'Last session cleanup run timestamp', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(lastRunAt);
    } catch { /* ignore */ }

    if (result.deleted > 0) {
      logger.info(`cleanup: pruned ${result.deleted} stale session(s)`, {
        messagesDeleted: result.messagesDeleted, forced: result.forced, archived: result.archived,
      });
    }
  };

  // Run on startup
  void runCleanup();

  // Run every hour
  cleanupTimer = setInterval(() => void runCleanup(), 60 * 60 * 1000);

  logger.info('cleanup: session scheduler started (every 1 hour, source-based)');
```

Delete the now-unused `config: Partial<CleanupConfig> = {}` parameter references and the old `logger.info('cleanup: session scheduler started', { config: ... })` call.

- [ ] **Step 6: Fix other importers of `session-cleanup`**

Run: `grep -rn "session-cleanup" src/ --include=*.ts | grep -v "src/system/session-cleanup.ts"`
For each importer: if it calls `cleanupStaleSessions(...)` with the old `CleanupConfig` object, change it to `cleanupStaleSessions({ dryRun: true })` (for a dry run) or `cleanupStaleSessions()` and `await` it (it is now async). If it calls `findStaleSessions(...)` with the old object argument, change to `findStaleSessions(500)`. If it imports the removed `CleanupConfig` / `StaleSessionResult` types, update to `StaleSessionRow`.

- [ ] **Step 7: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors. If errors point at `runCleanup` being async inside `setInterval`, confirm the `() => void runCleanup()` wrapper is used.

- [ ] **Step 8: Dry-run verification**

Run:
```bash
npx tsx -e "import {cleanupStaleSessions, getSessionStats} from './src/system/session-cleanup'; console.log('stats', getSessionStats()); cleanupStaleSessions({dryRun:true}).then(r=>console.log('dryRun', r));"
```
Expected: `getSessionStats()` shows `byCategory` keyed by source (`comms`, `agent_task`, `unknown`, `discord`, ...); the dry run reports a `deleted` count of sessions that *would* be removed, with `dryRun: true` and zero side effects.

- [ ] **Step 9: Commit**

```bash
git add src/system/session-cleanup.ts
git commit -m "feat(cleanup): source-based selection with extract-then-delete"
```

---

## Task 8: New nightly bot — `src/system/curator.ts`

**Files:**
- Create: `src/system/curator.ts`

- [ ] **Step 1: Write the file**

Create `src/system/curator.ts` with exactly:

```ts
/**
 * Curator — nightly memory backstop.
 *
 * Each night, archives memories from every session not yet fully captured
 * (archived_at IS NULL, or message_count grew since the last archive).
 * Incremental: overflow beyond CURATOR_MAX_SESSIONS_PER_RUN is carried to the
 * next night. The Curator only archives — it never deletes.
 *
 * Runs before the Dream Cycle (02:00 vs 03:00) so freshly archived memories
 * feed nightly consolidation.
 */

import { getDb } from '../db';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';
import { config } from '../config';
import { archiveSessionMemories } from '../memory/session-archiver';

export interface SweepResult {
  sessionsProcessed: number;
  memoriesExtracted: number;
  failures:          number;
  pending:           number; // sessions left for the next sweep (over the cap)
}

let timer: NodeJS.Timeout | null = null;
let running = false;

/**
 * Archive every not-yet-current session, up to CURATOR_MAX_SESSIONS_PER_RUN.
 */
export async function runMemorySweep(): Promise<SweepResult> {
  const empty: SweepResult = { sessionsProcessed: 0, memoriesExtracted: 0, failures: 0, pending: 0 };
  if (running) {
    logger.warn('curator: sweep already in progress — skipping');
    return empty;
  }
  running = true;
  const result: SweepResult = { ...empty };

  try {
    const db = getDb();
    const max = config.curator.maxSessionsPerRun;

    // Fetch max+1 to detect overflow. Oldest-updated first.
    const rows = db.prepare(`
      SELECT id FROM sessions
      WHERE archived_at IS NULL OR message_count > archived_message_count
      ORDER BY updated_at ASC
      LIMIT ?
    `).all(max + 1) as Array<{ id: string }>;

    result.pending = Math.max(0, rows.length - max);
    const batch = rows.slice(0, max);

    try {
      logHive('memory_sweep_started', `curator: sweeping ${batch.length} session(s)`, undefined,
        { batch: batch.length, pending: result.pending });
    } catch { /* best-effort */ }

    // Parallelise across sessions (each archive is internally sequential).
    const limit = Math.max(1, config.curator.concurrency);
    let idx = 0;
    const worker = async (): Promise<void> => {
      while (idx < batch.length) {
        const i = idx++;
        try {
          const r = await archiveSessionMemories(batch[i].id);
          result.sessionsProcessed++;
          result.memoriesExtracted += r.extracted;
          if (!r.ok) result.failures++;
        } catch (err) {
          result.failures++;
          logger.warn('curator: session archive threw', {
            sessionId: batch[i].id, error: (err as Error).message,
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, batch.length) }, worker));

    try {
      logHive('memory_sweep_completed',
        `curator: archived ${result.sessionsProcessed} session(s), ${result.memoriesExtracted} memory(ies)`,
        undefined, { ...result });
    } catch { /* best-effort */ }
    logger.info('curator: sweep complete', { ...result });
  } catch (err) {
    logger.warn('curator: sweep threw', { error: (err as Error).message });
  } finally {
    running = false;
  }

  return result;
}

// ── Scheduler (nightly at CURATOR_RUN_TIME) ──────────────────────────────────

function msUntilNext(timeOfDay: string): number {
  const m = timeOfDay.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 24 * 3_600_000;
  const hour = Math.max(0, Math.min(23, parseInt(m[1], 10)));
  const min  = Math.max(0, Math.min(59, parseInt(m[2], 10)));
  const now  = new Date();
  const next = new Date(now);
  next.setHours(hour, min, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function scheduleNext(): void {
  const ms = msUntilNext(config.curator.runTime);
  if (timer) clearTimeout(timer);
  timer = setTimeout(async () => {
    try { await runMemorySweep(); }
    catch (err) { logger.warn('curator: scheduled run threw', { error: (err as Error).message }); }
    scheduleNext();
  }, ms);
  logger.info('curator: scheduled next sweep', {
    runTime: config.curator.runTime, inMinutes: Math.round(ms / 60000),
  });
}

export function startCurator(): void {
  if (!config.curator.enabled) {
    logger.info('curator: disabled (CURATOR_ENABLED=false)');
    return;
  }
  if (timer) {
    logger.warn('curator: scheduler already running — skipping duplicate start');
    return;
  }
  scheduleNext();
}

export function stopCurator(): void {
  if (timer) { clearTimeout(timer); timer = null; }
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Runtime test — trigger a sweep manually**

Run: `npx tsx -e "import {runMemorySweep} from './src/system/curator'; runMemorySweep().then(r=>console.log(r));"`
Expected: `{ sessionsProcessed: <n>, memoriesExtracted: <m>, failures: 0, pending: <p> }` — `n` ≤ 100, `pending` is the remainder. Verify sessions got stamped:
```bash
npx tsx -e "import {getDb} from './src/db'; console.log(getDb().prepare(\"SELECT COUNT(*) archived FROM sessions WHERE archived_at IS NOT NULL\").get());"
```
Expected: a non-zero `archived` count.

- [ ] **Step 4: Commit**

```bash
git add src/system/curator.ts
git commit -m "feat(curator): nightly memory-archiving backstop bot"
```

---

## Task 9: Wire the Curator into startup and the dashboard roster

**Files:**
- Modify: `src/dashboard/server.ts` (imports ~line 35; scheduler block ~line 373)
- Modify: `src/dashboard/routes.ts` (`/api/bg-agents` array ~line 1917; `validKeys` ~line 1925)

- [ ] **Step 1: Import and start the Curator in `server.ts`**

In `src/dashboard/server.ts`, add to the scheduler imports (near the `startTaskArchivist` import, line ~35):

```ts
import { startCurator } from '../system/curator';
```

In the `serve(...)` startup callback, add `startCurator();` immediately after the `startTaskArchivist();` line (~line 373):

```ts
  startTaskArchivist();
  startCurator();
```

- [ ] **Step 2: Add the Curator entry to the `/api/bg-agents` roster**

In `src/dashboard/routes.ts`, find the `/api/bg-agents` handler's `agents` array. Immediately before its closing `];` (after the Task Archivist entry, ~line 1917), insert:

```ts
      {
        key:         'curator',
        name:        'Curator',
        description: 'Nightly memory backstop — archives memories from every session not yet fully captured, with no length truncation',
        enabled:     true,
        lastRunAt:   (() => {
          const row = db.prepare("SELECT created_at FROM hive_mind WHERE action = 'memory_sweep_completed' ORDER BY created_at DESC LIMIT 1").get() as { created_at: string } | undefined;
          return row?.created_at ?? null;
        })(),
        nextRunAt:   null,
        intervalSec: null,
        keyStat:     {
          label: 'sessions archived (lifetime)',
          value: (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE archived_at IS NOT NULL").get() as { n: number } | undefined)?.n ?? 0,
        },
        avatar:      cfgVal('bg_agent_avatar_curator'),
      },
```

- [ ] **Step 3: Allow the Curator avatar**

In the `PATCH /api/bg-agents/:key/avatar` handler (~line 1925), add `'curator'` to the `validKeys` array:

```ts
    const validKeys = ['sentinel', 'heartbeat', 'dream', 'config_watcher', 'cleanup', 'model_catalog', 'stephanie', 'session_cleanup', 'db_backup', 'curator'];
```

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Verify the roster endpoint**

Start the dashboard (`npm run dashboard`) in one shell, then in another:
```bash
curl -s "http://localhost:3141/api/bg-agents?token=$(grep DASHBOARD_TOKEN .env | cut -d= -f2)" | npx tsx -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).map(a=>a.key)));"
```
Expected: the printed key list includes `curator`. Stop the dashboard.

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/server.ts src/dashboard/routes.ts
git commit -m "feat(curator): start scheduler on boot and list on the bg-agents page"
```

---

## Task 10: Document the new environment variables

**Files:**
- Modify: `.env.example`
- Modify: `CLAUDE.md` (the "Environment Variables" table)

- [ ] **Step 1: Add to `.env.example`**

Append:

```bash
# ── Curator (nightly memory backstop) ───────────────────────────────────────
CURATOR_ENABLED=true
CURATOR_RUN_TIME=02:00
CURATOR_CONCURRENCY=3
CURATOR_MAX_SESSIONS_PER_RUN=100

# ── Session cleanup ─────────────────────────────────────────────────────────
CLEANUP_COMMS_MIN_HOURS=24
CLEANUP_HARD_CAP_HOURS=54
CLEANUP_MAX_EXTRACT_PER_RUN=25
```

- [ ] **Step 2: Add to the `CLAUDE.md` env-vars table**

Add these rows to the Environment Variables table:

```markdown
| `CURATOR_ENABLED` | `true` | Enable the nightly Curator memory-archiving sweep |
| `CURATOR_RUN_TIME` | `02:00` | Curator nightly run time (24h, before the Dream Cycle) |
| `CURATOR_CONCURRENCY` | `3` | Sessions archived in parallel per sweep |
| `CURATOR_MAX_SESSIONS_PER_RUN` | `100` | Hard cap on sessions per nightly sweep; overflow carried to next night |
| `CLEANUP_COMMS_MIN_HOURS` | `24` | Minimum idle hours before a bloat session is deletable |
| `CLEANUP_HARD_CAP_HOURS` | `54` | Force-delete age for bloat sessions, even if not ended |
| `CLEANUP_MAX_EXTRACT_PER_RUN` | `25` | Cap on fresh memory extractions per hourly cleanup pass |
```

- [ ] **Step 3: Commit**

```bash
git add .env.example CLAUDE.md
git commit -m "docs: document Curator and cleanup environment variables"
```

---

## Final verification

- [ ] **Step 1: Full type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 2: End-to-end behaviour check**

```bash
npx tsx -e "
import {getSessionStats, cleanupStaleSessions} from './src/system/session-cleanup';
import {runMemorySweep} from './src/system/curator';
(async () => {
  console.log('BEFORE', getSessionStats());
  console.log('sweep', await runMemorySweep());
  console.log('cleanup dryRun', await cleanupStaleSessions({dryRun:true}));
  console.log('AFTER', getSessionStats());
})();
"
```
Expected: `byCategory` is keyed by `source`; the sweep archives sessions; the dry run reports deletable `comms`/`spawn`/`step`/`sentinel`/`cron`/`agent_task` sessions only — never `dashboard`, `discord`, `cli`, `terminal`, `voice`, `room`, or `unknown`.

- [ ] **Step 3: Confirm protected sources are untouched**

```bash
npx tsx -e "import {findStaleSessions} from './src/system/session-cleanup'; const bad=findStaleSessions(500).filter(s=>['dashboard','discord','cli','terminal','voice','room','unknown'].includes(s.source)); console.log('protected sessions wrongly selected:', bad.length);"
```
Expected: `protected sessions wrongly selected: 0`.

---

## Spec coverage check

| Spec requirement | Task |
|---|---|
| `sessions.source` / `archived_at` / `archived_message_count` columns + backfill | 1 |
| `createSession()` stamps `source`; 15+ call sites updated | 2, 3 |
| `source` taxonomy; `unknown` = protected default | 1, 2 |
| Config getters for Curator + cleanup knobs | 4 |
| `mirrorMemoryToVault()` shared helper with `bypassCaps` | 5 |
| Shared `archiveSessionMemories()` engine, no truncation/caps | 6 |
| `source`-based cleanup; 24h/54h extract-then-delete; force-delete + loud log | 7 |
| Deletable vs protected source split | 7 |
| `CLEANUP_MAX_EXTRACT_PER_RUN` cost guard | 7 |
| Curator nightly incremental sweep; `CURATOR_MAX_SESSIONS_PER_RUN` | 8 |
| Per-session lock; restart-safe | 6 |
| Scheduler registration; bg-agents roster entry | 9 |
| Env-var docs | 10 |
| Hive actions: `memory_sweep_started/completed`, `session_archived`, `cleanup_force_deleted_unarchived` | 6, 7, 8 |

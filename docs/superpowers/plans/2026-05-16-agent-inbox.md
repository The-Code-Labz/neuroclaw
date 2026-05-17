# Agent Inbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give turn-based agents a real inbox so async `agent_messages` (Herald's new-teammate broadcasts, and any other async sender) are surfaced into the agent's next turn instead of sitting unread forever.

**Architecture:** A new `formatAndDrainInbox(agentId)` fetches an agent's oldest pending `agent_messages`, formats them into a text block, marks that batch `delivered`, and returns the block. `chatStream()`'s provider paths append that block to the agent's per-turn system prompt — exactly where they already append `buildTeamSection()`. Synchronous senders (`message_agent`) mark their row `delivered` on creation so it is not double-surfaced.

**Tech Stack:** TypeScript, Node, better-sqlite3.

**Spec:** `docs/superpowers/specs/2026-05-16-agent-inbox-design.md`

---

## Deviation from the spec

The spec's Component 3 says there are **three** leaf provider paths and that `chatStreamAnthropic` should be skipped as a pass-through. Reading `src/agent/alfred.ts` directly during planning corrected this:

`chatStreamAnthropic` (signature ends ~line 600) has `if (config.claude.backend === 'claude-cli') return chatStreamClaudeCli(...)` at line 601-604. It delegates **only** on that early `return`. When the backend is `anthropic-api`, it falls through, builds its own `activeSystemPrompt` with `buildTeamSection()` at line 637, and makes the Anthropic API call itself at line 679. So it **is a real leaf** on the anthropic-api backend.

Therefore the inbox is injected at **all four** `buildTeamSection` call sites (alfred.ts lines ~375, ~637, ~984, ~1132). There is **no double-drain risk**: a turn executes exactly one path — when `chatStreamAnthropic` delegates it `return`s before line 637, so its own injection never runs.

## Project conventions

- **No test suite.** Per `CLAUDE.md`, the gate is `npx tsc --noEmit` (baseline: 0 errors). Each task verifies with `tsc` plus a runtime check via `npx tsx -e`. No unit-test files.
- `config.ts` getters re-read `process.env` live.
- Commit after every task.

## File structure

| File | Change |
|---|---|
| `src/config.ts` | new `config.agentInbox` getter |
| `src/db.ts` | new `getPendingAgentMessages()` + `markAgentMessagesDelivered()` |
| `src/agent/agent-inbox.ts` | **new** — `formatAndDrainInbox()` |
| `src/agent/alfred.ts` | append the inbox block at all 4 `buildTeamSection` sites |
| `src/tools/registry.ts` | `message_agent` marks its row `delivered` on creation |
| `src/system/herald.ts` | honest log wording |
| `.env.example`, `CLAUDE.md` | document `AGENT_INBOX_ENABLED` |

---

## Task 1: Config getter — `config.agentInbox`

**Files:**
- Modify: `src/config.ts` (insert after the `get curator()` getter, which ends ~line 133)

- [ ] **Step 1: Add the getter**

In `src/config.ts`, find the `get curator() { ... },` getter. Immediately after its closing `},` insert:

```ts
  get agentInbox() {
    return {
      enabled: (process.env.AGENT_INBOX_ENABLED ?? 'true').toLowerCase() !== 'false',
    };
  },
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: 0 errors.

- [ ] **Step 3: Verify the getter resolves**

Run: `npx tsx -e "import {config} from './src/config'; console.log(config.agentInbox);"`
Expected: `{ enabled: true }`

- [ ] **Step 4: Commit**

```bash
git add src/config.ts
git commit -m "feat(config): add agentInbox config getter"
```

---

## Task 2: DB helpers — `getPendingAgentMessages` + `markAgentMessagesDelivered`

**Files:**
- Modify: `src/db.ts` (insert after `updateAgentMessageResponse`, which ends ~line 2587)

- [ ] **Step 1: Add the two helpers**

In `src/db.ts`, immediately after the `updateAgentMessageResponse` function, insert:

```ts
/**
 * Pending (undelivered) agent messages addressed to an agent, oldest first.
 * Used by the agent inbox to surface async messages into the agent's next turn.
 */
export function getPendingAgentMessages(agentId: string, limit: number): AgentMessageRecord[] {
  return getDb().prepare(`
    SELECT * FROM agent_messages
    WHERE to_agent_id = ? AND status = 'pending'
    ORDER BY created_at ASC
    LIMIT ?
  `).all(agentId, limit) as AgentMessageRecord[];
}

/**
 * Flip a batch of agent messages to 'delivered'. Called by the inbox when it
 * surfaces messages into an agent turn. No-op on an empty array.
 */
export function markAgentMessagesDelivered(ids: string[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  getDb().prepare(`
    UPDATE agent_messages
    SET status = 'delivered', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id IN (${placeholders})
  `).run(...ids);
}
```

(`AgentMessageRecord` and `getDb` are already defined/in-scope in `db.ts`.)

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: 0 errors.

- [ ] **Step 3: Verify against the DB**

Run:
```bash
npx tsx -e "import {getPendingAgentMessages} from './src/db'; const r=getPendingAgentMessages('00000000-0000-0000-0000-000000000000',25); console.log('rows:',r.length,'(0 expected for a nonexistent agent)');"
```
Expected: `rows: 0 (0 expected for a nonexistent agent)` — confirms the query runs without error.

- [ ] **Step 4: Commit**

```bash
git add src/db.ts
git commit -m "feat(db): add getPendingAgentMessages + markAgentMessagesDelivered"
```

---

## Task 3: New module — `src/agent/agent-inbox.ts`

**Files:**
- Create: `src/agent/agent-inbox.ts`

- [ ] **Step 1: Create the file**

Create `src/agent/agent-inbox.ts` with exactly:

```ts
/**
 * Agent Inbox — surfaces async agent-to-agent messages into an agent's next turn.
 *
 * Turn-based agents have no way to receive a message that arrives with no
 * accompanying turn (e.g. Herald's new-teammate broadcasts). This module drains
 * an agent's pending `agent_messages` into a text block that chatStream()
 * appends to the agent's system prompt, and marks that batch `delivered`.
 *
 * FIFO: at most INBOX_DRAIN_MAX messages are surfaced + drained per turn; any
 * surplus stays `pending` and is surfaced on the next turn — nothing is ever
 * silently dropped, and no message is starved by newer arrivals.
 */

import { getPendingAgentMessages, markAgentMessagesDelivered } from '../db';
import { config } from '../config';
import { logger } from '../utils/logger';

/** Max messages surfaced + drained per turn. Surplus waits for the next turn. */
const INBOX_DRAIN_MAX = 25;
/** Per-message content truncation in the inbox block. */
const CONTENT_MAX = 240;

/** "2h ago" / "3d ago" — plain epoch delta, so timezone is irrelevant. */
function relativeTime(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return 'just now';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/**
 * Fetch the oldest pending agent_messages for `agentId`, format them into an
 * inbox block, mark that batch `delivered`, and return the block. Returns `''`
 * when the inbox is disabled, when there is nothing pending, or on any error —
 * it never throws, so an agent turn is never broken by inbox logic.
 */
export function formatAndDrainInbox(agentId: string): string {
  if (!config.agentInbox.enabled) return '';
  try {
    const pending = getPendingAgentMessages(agentId, INBOX_DRAIN_MAX);
    if (pending.length === 0) return '';

    markAgentMessagesDelivered(pending.map(m => m.id));

    const lines = pending.map(m => {
      const body = m.content.length > CONTENT_MAX
        ? m.content.slice(0, CONTENT_MAX) + '…'
        : m.content;
      return `- From ${m.from_name} (${relativeTime(m.created_at)}): ${body.replace(/\s*\n+\s*/g, ' ')}`;
    });

    return '\n\n---\n' +
      '📬 Messages received while you were away (informational — no reply required):\n' +
      lines.join('\n');
  } catch (err) {
    logger.warn('agent-inbox: drain failed', { agentId, error: (err as Error).message });
    return '';
  }
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: 0 errors. Confirms `getPendingAgentMessages`, `markAgentMessagesDelivered`, `config.agentInbox`, `logger` all resolve.

- [ ] **Step 3: Runtime test — drain a real pending message**

Insert a pending message for a real agent, drain it, confirm the block and the status flip:
```bash
npx tsx -e "
import {getDb, createAgentMessage, getAllAgents} from './src/db';
import {formatAndDrainInbox} from './src/agent/agent-inbox';
const agent = getAllAgents().find(a => a.status==='active');
if(!agent){console.log('no active agent — skip'); process.exit(0);}
const msg = createAgentMessage(null,'Herald',agent.id,agent.name,'New team member: TestBot — Role: assistant');
console.log('block:', JSON.stringify(formatAndDrainInbox(agent.id)));
const row = getDb().prepare('SELECT status FROM agent_messages WHERE id=?').get(msg.id);
console.log('status after drain:', row);
"
```
Expected: `block:` shows the `📬 Messages received…` text containing the TestBot line; `status after drain:` shows `{ status: 'delivered' }`. Run the same command's drain a second time on the same agent with no new message → empty block (`\"\"`).

- [ ] **Step 4: Commit**

```bash
git add src/agent/agent-inbox.ts
git commit -m "feat(agent): add agent inbox — formatAndDrainInbox"
```

---

## Task 4: Inject the inbox at all 4 `buildTeamSection` sites in `alfred.ts`

**Files:**
- Modify: `src/agent/alfred.ts` (one import; four injection sites near lines ~375, ~637, ~984, ~1132)

The inbox block is appended to the per-turn dynamic system prompt right after the existing Alfred/non-Alfred branch that calls `buildTeamSection`. Appending *after* the branch (gated on `agentRecord`) covers Alfred too (Alfred's branch uses `buildOrchestratorPrompt`, not `buildTeamSection`). `agentRecord.id` is in scope at every site.

- [ ] **Step 1: Add the import**

Near the other `../agent`-local or relative imports at the top of `src/agent/alfred.ts`, add:

```ts
import { formatAndDrainInbox } from './agent-inbox';
```

- [ ] **Step 2: OpenAI streaming path (~line 372-376)**

Find this block (the OpenAI path mutates `history[0]`, it has no `activeSystemPrompt` variable):

```ts
  if (agentRecord?.name === 'Alfred') {
    history[0] = { role: 'system', content: buildOrchestratorPrompt(allAgents) };
  } else if (agentRecord) {
    const base = agentRecord.system_prompt ?? systemPrompt;
    history[0] = { role: 'system', content: base + buildTeamSection(agentRecord.id, allAgents) };
  }
```

Immediately after it (after the closing `}`), add:

```ts
  if (agentRecord) {
    history[0].content += formatAndDrainInbox(agentRecord.id);
  }
```

- [ ] **Step 3: The three `activeSystemPrompt` paths (`chatStreamAnthropic` ~637, `chatStreamClaudeCli` ~984, `chatStreamCodexCli` ~1132)**

Each of these three functions contains this **identical** block:

```ts
  let activeSystemPrompt = systemPrompt;
  if (agentRecord?.name === 'Alfred') {
    activeSystemPrompt = buildOrchestratorPrompt(allAgents);
  } else if (agentRecord) {
    activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(agentRecord.id, allAgents);
  }
```

In **all three** functions, immediately after that block's closing `}`, add this line:

```ts
  if (agentRecord) activeSystemPrompt += formatAndDrainInbox(agentRecord.id);
```

Because the block is textually identical in three places, edit each occurrence (e.g. use surrounding context to disambiguate, or apply the same insertion three times). After this step, `grep -n "formatAndDrainInbox" src/agent/alfred.ts` must show **4** call sites (one per Step 2 + three from this step).

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: 0 errors.

- [ ] **Step 5: Verify all 4 sites + balance against buildTeamSection**

Run: `grep -c "formatAndDrainInbox(agentRecord.id)" src/agent/alfred.ts`
Expected: `4` — the four call sites, one per provider path.
Run: `grep -c "buildTeamSection(agentRecord.id" src/agent/alfred.ts`
Expected: `4` — every `buildTeamSection` prompt site now has a matching inbox injection.
Run: `grep -c "import { formatAndDrainInbox }" src/agent/alfred.ts`
Expected: `1` — the import is present.

- [ ] **Step 6: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat(agent): drain the inbox into every chatStream provider path"
```

---

## Task 5: `message_agent` marks its row `delivered` on creation

**Files:**
- Modify: `src/tools/registry.ts` (the import line ~30; the `message_agent` handler ~line 256-285)

`message_agent` is a synchronous delivery — it creates an `agent_messages` row, then immediately runs the recipient via `runAgentTurn`. If the row is left `pending`, the recipient's own turn drains it into the inbox, so the agent sees the message twice (once as an inbox notification, once as the actual turn input). Marking it `delivered` at creation prevents that; the existing `updateAgentMessageResponse(..., 'responded')` still runs afterward (`pending → delivered → responded`).

- [ ] **Step 1: Import `markAgentMessagesDelivered`**

In `src/tools/registry.ts`, find the import line that brings in `createAgentMessage, updateAgentMessageResponse` from `../db` (~line 30). Add `markAgentMessagesDelivered` to that same import:

```ts
  createAgentMessage, updateAgentMessageResponse, markAgentMessagesDelivered,
```

- [ ] **Step 2: Mark the row delivered right after creation**

In the `message_agent` handler, find:

```ts
      const msgRecord = sender
        ? createAgentMessage(sender.id, sender.name, recipient.id, recipient.name, args.message, ctx.sessionId ?? undefined)
        : null;
```

Immediately after it, add:

```ts
      // Synchronous delivery — mark delivered now so the recipient's own turn
      // does not also surface this message via its inbox (double-surfacing).
      if (msgRecord) markAgentMessagesDelivered([msgRecord.id]);
```

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: 0 errors.

- [ ] **Step 4: Verify**

Run: `grep -n "markAgentMessagesDelivered" src/tools/registry.ts`
Expected: two lines — the import, and the call inside the `message_agent` handler.

- [ ] **Step 5: Commit**

```bash
git add src/tools/registry.ts
git commit -m "fix(comms): mark message_agent messages delivered to avoid inbox double-surface"
```

---

## Task 6: Herald log honesty + documentation

**Files:**
- Modify: `src/system/herald.ts` (the `logHive` call ~line 31-36 and the `logger.info` ~line 38)
- Modify: `.env.example`
- Modify: `CLAUDE.md`

- [ ] **Step 1: Make Herald's logging honest**

In `src/system/herald.ts`, find:

```ts
  logHive(
    'agent_introduced',
    `herald: Introduced "${newAgent.name}" to ${ids.length} agent(s)`,
    newAgent.id,
    { newAgentId: newAgent.id, recipientCount: ids.length },
  );

  logger.info('herald: broadcast complete', { newAgent: newAgent.name, recipients: ids.length });
```

Replace it with:

```ts
  logHive(
    'agent_introduced',
    `herald: Queued intro for "${newAgent.name}" to ${ids.length} agent inbox(es)`,
    newAgent.id,
    { newAgentId: newAgent.id, inboxCount: ids.length },
  );

  logger.info('herald: intro queued to agent inboxes', { newAgent: newAgent.name, inboxes: ids.length });
```

The hive **action string `'agent_introduced'` is intentionally kept** — the dashboard background-agents roster queries `hive_mind WHERE action = 'agent_introduced'` for Herald's `lastRunAt`; renaming it would break that panel. Only the human-readable wording changes (and the metadata key `recipientCount` → `inboxCount`).

- [ ] **Step 2: Document `AGENT_INBOX_ENABLED` in `.env.example`**

Append to the end of `.env.example`:

```bash

# ── Agent inbox ─────────────────────────────────────────────────────────────
AGENT_INBOX_ENABLED=true
```

- [ ] **Step 3: Document `AGENT_INBOX_ENABLED` in `CLAUDE.md`**

In `CLAUDE.md`, find the Environment Variables table and add this row at the end of it:

```markdown
| `AGENT_INBOX_ENABLED` | `true` | Drain pending agent_messages into an agent's next turn (Herald intros + async messages) |
```

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: 0 errors.

- [ ] **Step 5: Commit**

```bash
git add src/system/herald.ts .env.example CLAUDE.md
git commit -m "docs(herald): honest inbox-queued logging + document AGENT_INBOX_ENABLED"
```

---

## Final verification

- [ ] **Step 1: Full type-check**

Run: `npx tsc --noEmit`
Expected: 0 errors.

- [ ] **Step 2: End-to-end inbox drain**

```bash
npx tsx -e "
import {getDb, createAgentMessage, getAllAgents} from './src/db';
import {formatAndDrainInbox} from './src/agent/agent-inbox';
const agent = getAllAgents().find(a => a.status==='active' && a.name!=='Alfred');
if(!agent){console.log('no agent — skip'); process.exit(0);}
createAgentMessage(null,'Herald',agent.id,agent.name,'New team member: Liese — Role: assistant — Description: test');
const block = formatAndDrainInbox(agent.id);
console.log('INJECTED BLOCK:'); console.log(block);
const still = getDb().prepare(\"SELECT COUNT(*) n FROM agent_messages WHERE to_agent_id=? AND status='pending'\").get(agent.id);
console.log('pending after drain (expect 0):', still);
console.log('second drain (expect empty):', JSON.stringify(formatAndDrainInbox(agent.id)));
"
```
Expected: the block contains the `📬` header and the Liese line; pending count is 0 after drain; the second drain returns `\"\"`.

---

## Spec coverage check

| Spec requirement | Task |
|---|---|
| `config.agentInbox` getter / `AGENT_INBOX_ENABLED` | 1, 6 |
| `getPendingAgentMessages` + `markAgentMessagesDelivered` | 2 |
| `agent-inbox.ts` — `formatAndDrainInbox`, FIFO drain of oldest 25, `try/catch` | 3 |
| Inject at every provider path (4 sites — see Deviation note) | 4 |
| `delivered` status comes alive | 2, 3, 4 |
| Component 4 — `message_agent` marks `delivered` on creation | 5 |
| Herald honest logging, `agent_introduced` action kept | 6 |
| Docs | 6 |

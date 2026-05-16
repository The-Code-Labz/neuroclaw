# Agent Inbox — Design

**Date:** 2026-05-16
**Status:** Approved design, pending implementation plan
**Author:** brainstorming session

## Problem

The "Herald" background agent announces every new team member by calling
`broadcastIntroduction()` (`src/system/herald.ts`), which inserts one row per
existing agent into the `agent_messages` table with `status = 'pending'`.

Investigation of the codebase found that **nothing ever reads those rows**:

- There is no agent inbox, no poller, and no message consumer. Pending
  `agent_messages` rows sit in the database indefinitely.
- The `status = 'delivered'` value is **dead code** — never set anywhere.
- Herald's hive log reports a "recipient count", but that is just the number of
  active agents in the registry — never a delivery confirmation.
- Background/registry agents are **turn-based**: they only act when given a turn
  (a chat, a `message_agent` call, a task assignment, a Sentinel check-in). A
  row inserted with no accompanying turn is invisible to them.

So Herald's broadcast is fire-and-forget with a fake success metric — "shouting
into the void."

Agents *do* become passively aware of new teammates through a different
mechanism: every `chatStream()` turn rebuilds the system prompt and appends
`buildTeamSection()`, a live "Active team members" roster. That is awareness,
not delivery — agents never receive or process Herald's actual intro message.

The same root cause affects any async agent-to-agent message: a `agent_messages`
row written without a turn to consume it is never seen.

## Goals

1. Give turn-based agents a real **inbox**: pending `agent_messages` are
   surfaced into the agent's next real turn.
2. Make `status = 'delivered'` meaningful — set at the moment an agent's turn
   actually consumes the message.
3. **Zero extra LLM cost** — delivery rides on the next real turn; no turn is
   forced.
4. **General** — the inbox consumes any pending `agent_messages` for the agent,
   so it fixes Herald and any other async agent-to-agent message.

## Non-goals

- Not forcing idle agents to act. An agent that never gets another turn never
  drains its inbox — acceptable; it gets the messages the moment it is next
  used, and the passive prompt roster already covers awareness.
- Agents do **not** reply to inbox messages — the inbox is an informational
  notification surface, not a request surface.
- Sentinel is **not** changed — it already runs agents via `chatStream()`.
- MCP-backed agents (`provider = 'mcp'`) get no inbox — they proxy to an
  external tool and have no LLM turn / system prompt.
- The passive `buildTeamSection()` roster is unchanged — it stays as-is.

## Architecture overview

```
  Herald.broadcastIntroduction()  ──┐
  (and any other async sender)      │ createAgentMessage()
                                    ▼
                          agent_messages  (status = 'pending')
                                    │
        ┌───────────────────────────┘  the agent's NEXT chatStream() turn
        ▼
  formatAndDrainInbox(agentId)
    • fetch pending agent_messages for this agent
    • format an "📬 inbox" block
    • mark them all status = 'delivered'
        │
        ▼
  appended to the turn's dynamic system prompt (next to buildTeamSection)
```

## Component 1 — `src/agent/agent-inbox.ts` (new)

A small focused module. One public function:

### `formatAndDrainInbox(agentId: string): string`

1. If `!config.agentInbox.enabled` → return `''`.
2. `pending = getPendingAgentMessages(agentId)` — all pending rows for the
   agent, oldest-first.
3. If empty → return `''`.
4. `markAgentMessagesDelivered(pending.map(m => m.id))` — drain **all** of them
   to `delivered`, so the inbox never accumulates unboundedly.
5. Format the **most recent `INBOX_DISPLAY_MAX` (15)** of them into a block:

   ```
   \n\n---
   📬 Messages received while you were away (informational — no reply required):
   - From Herald (2h ago): New team member: Rias Gremory — Role: assistant — ...
   - From <name> (<relative time> ago): <content, truncated to ~240 chars>
   ```

   If more than 15 were pending, only the 15 most recent are shown (the rest
   are still marked `delivered`; the prompt roster covers their awareness).
6. Return the block string. Wrapped in `try/catch` — any failure returns `''`
   and never breaks the turn (same best-effort discipline as `logHive`).

Constants: `INBOX_DISPLAY_MAX = 15`, per-message content truncation `240` chars.
A private `relativeTime(iso)` helper renders "2h ago" / "3d ago" style strings.

## Component 2 — DB helpers in `src/db.ts`

Added next to the existing `createAgentMessage` / `updateAgentMessageResponse`:

- `getPendingAgentMessages(agentId: string): AgentMessageRecord[]`
  — `SELECT * FROM agent_messages WHERE to_agent_id = ? AND status = 'pending'
  ORDER BY created_at ASC`.
- `markAgentMessagesDelivered(ids: string[]): void`
  — `UPDATE agent_messages SET status = 'delivered',
  updated_at = strftime(...) WHERE id IN (...)`. No-op on an empty array.

## Component 3 — injection in `chatStream()` (`src/agent/alfred.ts`)

`chatStream()` rebuilds the dynamic system prompt every turn and appends
`buildTeamSection()`. The inbox block is appended in the same place:

```ts
const inbox = formatAndDrainInbox(agentRecord.id);
const activeSystemPrompt =
  (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(...) + inbox;
```

- `chatStream()` has **two provider code paths** (the OpenAI-compatible path and
  the other local path). The inbox must be injected in **both**, exactly where
  each builds its dynamic system prompt.
- The inbox block is **not cached** (unlike `buildTeamSection`'s
  `teamSectionCache`) — it is fetched fresh each turn because it drains.
- `formatAndDrainInbox` is called **exactly once per turn** — fetch the string
  once, reuse it; never call it twice within one turn (it would drain to empty
  on the second call).
- It runs for every local LLM agent turn, including Alfred. Alfred is excluded
  from Herald broadcasts but the inbox is general and drains whatever is pending
  for whichever agent is taking the turn.

## Component 4 — synchronous deliveries must not double-surface

`message_agent` (and any other site that creates an `agent_messages` row and
*immediately* runs the recipient via `runAgentTurn` → `chatStream`) is a
**synchronous** delivery: the recipient processes that message as its turn
input. If such a row is left `pending`, the recipient's own turn will drain it
into the inbox block — so the agent sees the same message twice (once as an
inbox notification, once as the actual turn input).

Fix: every synchronous-delivery site marks its `agent_messages` row
`delivered` immediately after `createAgentMessage()` (via
`markAgentMessagesDelivered`), **before** running the recipient turn. Only
genuinely async writes (Herald, and any future async sender) remain `pending`,
so the inbox surfaces exactly the messages that had no turn of their own.
`message_agent`'s later `updateAgentMessageResponse(..., 'responded')` is
unchanged — the row goes `pending → delivered → responded`. The implementation
plan enumerates every such site (`message_agent` for certain; the
task-assignment caller of `runAgentTurn` must be checked).

## Configuration

New env var, getter-based in `src/config.ts`:

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_INBOX_ENABLED` | `true` | Enable inbox draining/injection on agent turns. |

`config.agentInbox = { enabled: (process.env.AGENT_INBOX_ENABLED ?? 'true').toLowerCase() !== 'false' }`.

Documented in `.env.example` and the `CLAUDE.md` env-vars table.

## Herald change

`broadcastIntroduction()` in `src/system/herald.ts` needs **no functional
change** — it already inserts the `agent_messages` rows correctly; the inbox is
what makes those writes real. The only tweak is honesty in its logging: the
`logHive('agent_introduced', ...)` summary and the `logger.info` line should
read as "queued intro to N agent inbox(es)" rather than implying N agents
received it synchronously.

## Interaction with existing code

- **`delivered` status comes alive.** Flow becomes: Herald / async sender →
  `pending` → (agent's next turn) → `delivered`. The synchronous `message_agent`
  path is unchanged — it still goes straight to `responded`.
- **Session cleanup** (`session-cleanup.ts`, shipped previously) treats a comms
  session with a `pending` agent_message as "not ended". The inbox makes
  `pending` a shorter-lived state, which only makes that check *more* accurate
  (a drained message is genuinely no longer in-flight). No conflict.
- `buildTeamSection()` is untouched; passive awareness still works for agents
  that never drain an inbox.

## Error handling

- `formatAndDrainInbox` is fully wrapped in `try/catch`; on any error it returns
  `''` so an agent turn is never broken by inbox logic.
- If a turn errors *after* the inbox has been drained, that notification is
  lost. Accepted: inbox messages are informational, and the prompt roster still
  conveys teammate awareness.

## Files touched

| File | Change |
|---|---|
| `src/agent/agent-inbox.ts` | **new** — `formatAndDrainInbox()` |
| `src/db.ts` | `getPendingAgentMessages()`, `markAgentMessagesDelivered()` |
| `src/agent/alfred.ts` | inject the inbox block in `chatStream()` (both provider paths) |
| `src/tools/registry.ts` | sync-delivery sites mark their `agent_messages` row `delivered` on creation (Component 4) |
| `src/config.ts` | `config.agentInbox` getter |
| `src/system/herald.ts` | honest log wording |
| `.env.example`, `CLAUDE.md` | document `AGENT_INBOX_ENABLED` |

## Verification

No test suite — `npx tsc --noEmit` is the gate. Plus a runtime check: insert a
`pending` `agent_messages` row for a test agent, run one `chatStream()` turn for
that agent, and confirm (a) the inbox block was present in the turn's system
prompt and (b) the row flipped to `delivered`.

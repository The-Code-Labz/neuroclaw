# Discord Live Streaming Text Design

**Date:** 2026-05-12
**Status:** Approved

## Problem

The Discord bot currently collects the full LLM response before sending it to the user. For long responses this means 10-30+ seconds of silence (just a "thinking..." placeholder). Users want to see tokens arrive live, the same way the dashboard chat and CLI do.

## Goal

Stream LLM tokens into a Discord message in real time by progressively editing a reply as chunks arrive. Responses exceeding 2000 chars split into additional live messages seamlessly.

## Architecture

### `streamChatResponse()` — add optional `onChunk` callback

The existing function gains one optional parameter:

```ts
async function streamChatResponse(
  message: string,
  agentId: string,
  sessionId?: string,
  attachments?: ...,
  discordContext?: ...,
  documents?: ...,
  onChunk?: (token: string) => void,   // NEW — called for every SSE chunk event
): Promise<ChatStreamResult>
```

Inside the SSE loop, where `assembled += evt.content` already runs, add:
```ts
onChunk?.(evt.content);
```

All existing callers pass no `onChunk` and are completely unaffected.

### `liveEditLoop()` — new helper

Owns the Discord live-message state. Called from `handleMessage()` instead of the current `streamChatResponse()` + `msg.reply()` pattern.

```ts
async function liveEditLoop(
  activeMsg: Message,   // already-posted ▌ placeholder, created by handleMessage BEFORE async work
  msg: Message,         // original user message (for subsequent reply() calls on splits)
  agentId: string,
  sessionId: string | undefined,
  text: string,
  imageAttachments: Attachment[],
  discordCtx: DiscordTurnContext,
  documents: Document[],
): Promise<ChatStreamResult>
```

**Internal state:**
- `liveBuffer: string` — accumulated tokens since last message reset
- `lastFlushed: string` — content last sent to Discord; skip edit if unchanged
- `activeMsg: Message` — the message currently being edited (mutable, replaced on splits)
- `isFlushing: boolean` — re-entrancy guard; interval ticks are skipped while a flush is in-flight

Note: `activeMsgs: Message[]` is **not** tracked. No consumer was identified for it; it is dropped to avoid dead state.

**Lifecycle:**

1. `handleMessage` posts `▌` immediately after the duplicate-message check (before any async work) and passes the resulting `Message` as `activeMsg` into `liveEditLoop`
2. `liveEditLoop` starts `setInterval` at 750ms — the flush tick
3. `streamChatResponse(..., onChunk)` is called, where `onChunk` appends `token` to `liveBuffer`
4. Each flush tick (subject to `isFlushing` guard):
   - If `isFlushing`: skip (re-entrancy guard — a normal flush in-flight will handle the buffer on completion)
   - Set `isFlushing = true` (inside `try/finally` so it always releases)
   - If `liveBuffer === lastFlushed`: set `isFlushing = false`, return (no-op)
   - **Split path** (`liveBuffer.length >= 1800`):
     - Clamp: `const content = liveBuffer.slice(0, 1990); const remainder = liveBuffer.slice(1990);`
     - `await activeMsg.edit(content)` — finalizes current message (no cursor)
     - `activeMsg = await msg.reply('▌')` — new placeholder
     - `liveBuffer = remainder`  ← carry over chars beyond 1990; never discard
     - `lastFlushed = ''`  ← must reset here to avoid a spurious empty-edit on the next tick
   - **Normal path**:
     - `await activeMsg.edit(liveBuffer + '▌')`
     - `lastFlushed = liveBuffer`
   - Set `isFlushing = false` (via `finally`)
5. On stream complete: clear interval, then:
   - If `liveBuffer` is empty (stream ended exactly at a split boundary): `await activeMsg.edit('​')` (zero-width space — Discord rejects empty edits)
   - Else: `await activeMsg.edit(liveBuffer)` (no cursor)
6. Return `ChatStreamResult` from `streamChatResponse`

**Large single chunks:** A single oversized SSE event (e.g. a 3000-char code block) will push `liveBuffer` past 1800 between ticks. The split path's 1990-char clamp catches this on the next unblocked tick — no separate emergency flush mechanism or `needsEmergencyFlush` flag is needed. The `isFlushing` guard must not be bypassed; if a flush is already in-flight, the oversized buffer will be handled when that flush completes and releases the guard. Code comment: "oversized buffer caught on next unblocked tick (≤750ms) — not truly immediate."

### `handleMessage()` — updated call site

**Before any async work** (immediately after the duplicate-message check), post the `▌` placeholder:

```ts
let activeMsg: Message | null = null;
if (msg.channel.isSendable()) {
  activeMsg = await msg.reply('▌').catch(() => null);
}
```

Then remove `thinkingMessage`, `thinkingTimeout`, `typingInterval`, and `cleanupThinking`. The `▌` placeholder replaces all of these — it appears before any async work begins, so there is no silence window.

Replace the `streamChatResponse()` call + post-stream `msg.reply(chunks)` block with:

```ts
if (activeMsg) {
  result = await liveEditLoop(activeMsg, msg, agentId, sessionId, text, ...);
} else {
  // channel became unsendable after the check — fall back to silent collect-and-send
  result = await streamChatResponse(text, agentId, sessionId, ...);
  if (result.reply && msg.channel.isSendable()) {
    for (const c of chunkForDiscord(result.reply, config.discordBot.maxReplyChars)) {
      await msg.reply(c);
    }
  }
}
```

**thinkingMessage cleanup:** All references to `thinkingMessage`, `thinkingTimeout`, `typingInterval`, and `cleanupThinking` must be removed from `handleMessage` — including in the error path and any early-return branches. These are the specific diff items:
- Remove `let typingInterval` declaration and `setInterval` block
- Remove `let thinkingMessage` declaration and `setTimeout` block
- Remove `cleanupThinking` function and all call sites
- Remove `sendTyping` calls

## Behavior Details

### Cursor convention
- In-progress message: `${liveBuffer}▌`
- Completed message: `${liveBuffer}` (cursor stripped on final edit)
- Edge case — empty completion: `​` (zero-width space, avoids Discord's empty-edit rejection)

### Message splitting
- Threshold: `liveBuffer.length >= 1800` at a flush tick (200-char headroom for gradual overflow; 1990-char clamp handles large single chunks)
- Edit hard cap: `liveBuffer.slice(0, 1990)` — chars beyond 1990 carried in `remainder` and become the new `liveBuffer` on the next message; nothing is ever discarded
- Split resets `lastFlushed = ''` (must be explicit — avoids spurious empty-edit on the next tick)
- Oversized buffer from a large single SSE chunk caught on next unblocked tick (≤750ms); no separate emergency-flush mechanism needed
- Splits are tick-timed, not word-boundary-aware — intentional; word-boundary logic adds complexity with no user-visible benefit at 750ms cadence

### Re-entrancy
- `isFlushing` boolean guards the interval callback
- Any tick that fires while a flush is in-flight is silently skipped
- The `finally { isFlushing = false }` pattern ensures the guard is always released even if `message.edit()` throws

### Rate limiting
- 750ms interval = ~1.3 edits/sec max per message
- Discord allows 5 edits/sec; this gives ~3.5× headroom
- In channels with multiple active bots, rate limit buckets are shared — the headroom absorbs this in practice, but worth noting in a code comment
- Idle ticks (buffer unchanged) are no-ops and don't count against the rate limit

### Error handling
- `message.edit()` throws (message deleted, permissions lost): swallow, `isFlushing = false`, continue streaming — `streamChatResponse` still returns the assembled reply
- Overall stream error: clear interval, edit last live message to `*(chat error: ...)*`, re-throw so `handleMessage` error path handles user-facing messaging
- `activeMsg` post fails (channel went unsendable): fall through to silent collect-and-send fallback in `handleMessage`

### Backward compatibility
- `onChunk` is optional on `streamChatResponse` — all existing callers unaffected
- Slash command handler, interaction handler (`/chat` slash command), and voice pipeline all bypass `liveEditLoop` and call `streamChatResponse` directly as today — no shared state with `handleMessage`'s live path
- `chunkForDiscord` is retained (used in the fallback path above)

## What Does Not Change
- Session management
- Voice TTS pipeline
- All `/api/chat` call sites outside of `handleMessage`
- SSE event handling logic inside `streamChatResponse`

## Files Changed
- `src/integrations/discord-bot.ts` — only file touched
  - Add `onChunk` param to `streamChatResponse`
  - Add `liveEditLoop` helper (with `isFlushing` guard, 1990-char clamp with remainder carry-over, empty-edit guard, `lastFlushed` reset on split)
  - Update `handleMessage`: post `▌` before async work, remove `thinkingMessage`/`typingInterval`/`cleanupThinking`, call `liveEditLoop` with fallback

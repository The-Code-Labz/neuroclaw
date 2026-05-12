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
  msg: Message,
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
- `lastFlushed: string` — what was last sent to Discord (skip edit if unchanged)
- `activeMsgs: Message[]` — all live messages posted so far (for reference/logging)
- `activeMsg: Message` — the message currently being edited

**Lifecycle:**

1. Send initial reply: `activeMsg = await msg.reply('▌')`
2. Start `setInterval` at 750ms — the flush tick
3. Call `streamChatResponse(..., onChunk)` where `onChunk` appends to `liveBuffer`
4. Each flush tick:
   - If `liveBuffer === lastFlushed`: no-op
   - If `liveBuffer.length >= 1800`: edit `activeMsg` to `liveBuffer` (no cursor), post new `msg.reply('▌')`, reset `liveBuffer = ''`, update `activeMsg`
   - Else: edit `activeMsg` to `${liveBuffer}▌`
   - Update `lastFlushed`
5. On stream complete: clear interval, do one final edit to `liveBuffer` (no cursor)
6. Return `ChatStreamResult` from `streamChatResponse`

### `handleMessage()` — updated call site

Replace:
```ts
result = await streamChatResponse(text, agentId, sessionId, ...);
// ... cleanupThinking() ...
// ... msg.reply(chunks) ...
```

With:
```ts
result = await liveEditLoop(msg, agentId, sessionId, text, ...);
```

The `thinkingMessage` / typing indicator logic is removed — the live `▌` message itself serves as the progress indicator from the first token onward. The 10s `thinkingTimeout` that currently posts `*thinking...*` is replaced: `liveEditLoop` posts the `▌` placeholder immediately on call, so the user sees something within milliseconds of the bot deciding to respond.

## Behavior Details

### Cursor convention
- In-progress message: `${liveBuffer}▌`
- Completed message: `${liveBuffer}` (cursor stripped on final edit)

### Message splitting
- Threshold: `liveBuffer.length >= 1800` (leaves 200 chars of headroom below Discord's 2000-char limit)
- Split happens at the next 750ms tick after the threshold is crossed — no mid-token logic needed
- Each split: finalize current message (no cursor), post new `▌` reply, reset buffer

### Rate limiting
- 750ms interval = ~1.3 edits/sec max per message
- Discord allows 5 edits/sec; this gives 3.5× headroom
- Skip edit if buffer unchanged since last flush (idle ticks are no-ops)

### Error handling
- If `message.edit()` throws (message deleted, permissions lost): swallow error, continue streaming — final reply is still returned from `streamChatResponse`
- If the overall stream errors: edit the last live message to `*(chat error: ...)*`; re-throw so `handleMessage` error path still runs

### Backward compatibility
- `onChunk` is optional on `streamChatResponse` — all existing callers unaffected
- Slash command handler, interaction handler (`/chat` slash command), and voice pipeline all bypass `liveEditLoop` and call `streamChatResponse` directly as today
- `chunkForDiscord` is no longer used in `handleMessage` but remains for potential future use

## What Does Not Change
- Session management
- Voice TTS pipeline
- All `/api/chat` call sites outside of `handleMessage`
- SSE event handling logic inside `streamChatResponse`
- `chunkForDiscord` (kept, unused by live path)

## Files Changed
- `src/integrations/discord-bot.ts` — only file touched
  - Add `onChunk` param to `streamChatResponse`
  - Add `liveEditLoop` helper
  - Update `handleMessage` to use `liveEditLoop`, remove post-stream reply logic and `thinkingTimeout`

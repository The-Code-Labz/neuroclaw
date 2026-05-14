# Discord Live Streaming Text Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stream LLM tokens into Discord messages in real time by progressively editing a reply as chunks arrive, splitting into new messages when the 2000-char limit is approached.

**Architecture:** Add an optional `onChunk` callback to the existing `streamChatResponse()` so token delivery is decoupled from message sending. A new `liveEditLoop()` helper owns all Discord message state — it posts a `▌` placeholder immediately, then a 750ms `setInterval` flushes accumulated tokens via `message.edit()`, splitting into a new reply when the buffer hits 1800 chars. `handleMessage()` posts the placeholder before any async work and delegates to `liveEditLoop()` instead of collecting the full reply.

**Tech Stack:** TypeScript, discord.js v14 (`Message`, `TextChannel`), existing SSE stream from `/api/chat`

---

### Task 1: Add `onChunk` callback to `streamChatResponse`

**Files:**
- Modify: `src/integrations/discord-bot.ts:398-492`

This is a purely additive, backward-compatible change. Every existing caller passes no `onChunk` and is unaffected.

- [ ] **Step 1: Add the `onChunk` parameter to the function signature**

Find the function declaration at line 398:
```ts
async function streamChatResponse(
  message: string,
  agentId: string,
  sessionId?: string,
  attachments?: Array<{ url: string; mime_type?: string; name?: string }>,
  discordContext?: DiscordTurnContext,
  documents?: Array<{ name: string; data: string; mime_type?: string }>,
): Promise<ChatStreamResult> {
```

Replace with:
```ts
async function streamChatResponse(
  message: string,
  agentId: string,
  sessionId?: string,
  attachments?: Array<{ url: string; mime_type?: string; name?: string }>,
  discordContext?: DiscordTurnContext,
  documents?: Array<{ name: string; data: string; mime_type?: string }>,
  onChunk?: (token: string) => void,
): Promise<ChatStreamResult> {
```

- [ ] **Step 2: Call `onChunk` inside the SSE event loop**

Find the line at ~464 that reads:
```ts
        } else if (evt.type === 'chunk' && typeof evt.content === 'string') {
          assembled += evt.content;
```

Replace with:
```ts
        } else if (evt.type === 'chunk' && typeof evt.content === 'string') {
          assembled += evt.content;
          onChunk?.(evt.content);
```

- [ ] **Step 3: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors related to `streamChatResponse` or `onChunk`.

- [ ] **Step 4: Commit**

```bash
git add src/integrations/discord-bot.ts
git commit -m "feat(discord): add optional onChunk callback to streamChatResponse"
```

---

### Task 2: Add `liveEditLoop` helper

**Files:**
- Modify: `src/integrations/discord-bot.ts` — insert new function after `streamChatResponse` (around line 492, before the `handleMessage` block comment)

- [ ] **Step 1: Insert `liveEditLoop` after `streamChatResponse`**

Find the comment block at line 494:
```ts
// ── Per-bot message handler ────────────────────────────────────────────────
```

Insert the full function immediately before it:

```ts
// Streams LLM tokens into a Discord message in real-time by progressively
// editing a reply. Splits into a new message when the buffer approaches
// Discord's 2000-char limit. The ▌ placeholder must already be posted by
// the caller (handleMessage) before any async work so there's no silence window.
async function liveEditLoop(
  initialMsg: Message,   // already-posted ▌ placeholder
  userMsg: Message,      // original user message — used for reply() on splits
  agentId: string,
  sessionId: string | undefined,
  text: string,
  imageAttachments: Array<{ url: string; mime_type?: string; name?: string }>,
  discordCtx: DiscordTurnContext,
  documents: Array<{ name: string; data: string; mime_type?: string }>,
): Promise<ChatStreamResult> {
  let liveBuffer   = '';
  let lastFlushed  = '';
  let activeMsg    = initialMsg;
  let isFlushing   = false;

  const flush = async () => {
    if (isFlushing) return;
    isFlushing = true;
    try {
      if (liveBuffer === lastFlushed) return;

      if (liveBuffer.length >= 1800) {
        // Split path — finalize current message and open a new one.
        // Clamp to 1990 chars; carry remainder into the new message so nothing is lost.
        // Oversized single SSE chunks (e.g. 3000-char code blocks) are caught here on
        // the next unblocked tick (≤750ms) — not truly immediate.
        const content   = liveBuffer.slice(0, 1990);
        const remainder = liveBuffer.slice(1990);
        await activeMsg.edit(content).catch(() => { /* message deleted or permissions lost */ });
        activeMsg   = await userMsg.reply('▌');
        liveBuffer  = remainder;
        lastFlushed = '';   // must reset — avoids a spurious empty-edit on the next tick
      } else {
        // Normal path — edit with cursor appended.
        // Rate limit: 750ms interval ≈ 1.3 edits/sec vs Discord's 5/sec limit.
        // In channels with multiple active bots, buckets are shared; headroom covers this.
        await activeMsg.edit(liveBuffer + '▌').catch(() => { /* best-effort */ });
        lastFlushed = liveBuffer;
      }
    } finally {
      isFlushing = false;
    }
  };

  const intervalId = setInterval(() => { flush().catch(() => {}); }, 750);

  let result: ChatStreamResult;
  try {
    result = await streamChatResponse(
      text,
      agentId,
      sessionId,
      imageAttachments,
      discordCtx,
      documents,
      (token) => { liveBuffer += token; },
    );
  } catch (err) {
    clearInterval(intervalId);
    // Edit the live message to show the error, then re-throw so handleMessage
    // can handle user-facing error logging.
    const errText = `*(chat error: ${(err as Error).message.slice(0, 200)})*`;
    await activeMsg.edit(errText).catch(() => {});
    throw err;
  }

  clearInterval(intervalId);

  // Final edit — strip the cursor. Guard against empty-string edit (Discord rejects it).
  // Empty buffer happens when the stream ends exactly at a split boundary.
  const finalContent = liveBuffer || '​';  // ​ = zero-width space
  await activeMsg.edit(finalContent).catch(() => {});

  return result;
}

```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: no errors. If discord.js `Message.edit()` complains about the argument type, wrap the string in `{ content: liveBuffer + '▌' }` — discord.js accepts both.

- [ ] **Step 3: Commit**

```bash
git add src/integrations/discord-bot.ts
git commit -m "feat(discord): add liveEditLoop helper for progressive message editing"
```

---

### Task 3: Refactor `handleMessage` to use `liveEditLoop`

**Files:**
- Modify: `src/integrations/discord-bot.ts:496-820`

This task makes three coordinated edits to `handleMessage`:
1. Post the `▌` placeholder immediately after the duplicate-message guard (before any async work)
2. Remove all thinking/typing infrastructure (`typingInterval`, `thinkingMessage`, `thinkingTimeout`, `cleanupThinking`)
3. Replace the `streamChatResponse` call + post-stream reply block with `liveEditLoop` + fallback

**Read the current function carefully before editing.** The three edits below must be applied in order.

- [ ] **Step 1: Post `▌` immediately after the duplicate-message guard**

Find the section that starts at ~line 632 (the typing indicator setup):
```ts
  if (msg.channel.isSendable() && 'sendTyping' in msg.channel) {
    const channel = msg.channel;
    channel.sendTyping().catch(() => { /* best-effort */ });
    typingInterval = setInterval(() => {
      channel.sendTyping().catch(() => { /* best-effort */ });
    }, 8_000);

    // After 10s, send a visible "thinking" message so the user knows we're still working
    thinkingTimeout = setTimeout(async () => {
      try {
        thinkingMessage = await msg.reply('*thinking...*');
      } catch { /* best-effort */ }
    }, THINKING_DELAY_MS);
  }

  // Helper to clean up typing indicator and thinking message
  const cleanupThinking = async () => {
    if (typingInterval) clearInterval(typingInterval);
    if (thinkingTimeout) clearTimeout(thinkingTimeout);
    if (thinkingMessage) {
      try { await thinkingMessage.delete(); } catch { /* best-effort */ }
      thinkingMessage = null;
    }
  };
```

And find the declarations just above it (~line 636):
```ts
  let typingInterval: ReturnType<typeof setInterval> | null = null;
  let thinkingMessage: Message | null = null;
  const THINKING_DELAY_MS = 10_000; // Show "thinking" message after 10s
  let thinkingTimeout: ReturnType<typeof setTimeout> | null = null;
```

Replace ALL of this (the four `let` declarations, the `if (msg.channel.isSendable()...)` block, and the `cleanupThinking` helper) with:

```ts
  // Post ▌ immediately — before any async work — so the user sees a response
  // within milliseconds of the bot deciding to reply. Passed into liveEditLoop
  // as the first message to edit. Null if the channel became unsendable.
  let activeMsg: Message | null = null;
  if (msg.channel.isSendable()) {
    activeMsg = await msg.reply('▌').catch(() => null);
  }
```

- [ ] **Step 2: Remove all `cleanupThinking()` call sites**

After the previous edit there will be 4 orphaned `await cleanupThinking()` calls in `handleMessage` (at the `slashHandled` early return, the catch block, the `!result.reply` early return, and the pre-reply cleanup). Remove each one.

Find and delete these four lines (they appear as standalone statements):
```ts
    await cleanupThinking();
```

There are exactly 4 occurrences inside `handleMessage`. Remove all of them.

- [ ] **Step 3: Replace the `streamChatResponse` call and post-stream reply block**

Find the `let result` block starting at ~line 745:
```ts
  let result: ChatStreamResult;
  try {
    // /api/chat already serializes turns per session. Wrapping this HTTP call
    // in the same queue deadlocks: this handler holds the queue slot while the
    // API route waits for that slot before it can stream a response.
    result = await streamChatResponse(text, agentId, sessionId, imageAttachments, discordCtx, documents);
  } catch (err) {
    const errMsg = (err as Error).message;
    const isTimeout = (err as Error).name === 'AbortError' || errMsg === 'This operation was aborted';
    logger.error('discord-bot: chat call failed', {
      botId: bot.row.id,
      err:   errMsg,
      kind:  isTimeout ? `timeout after ${STREAM_TIMEOUT_MS / 1000}s` : 'stream error',
    });
    if (msg.channel.isSendable()) {
      const label = isTimeout
        ? `*(response timed out after ${STREAM_TIMEOUT_MS / 1000}s — the request is still processing on the server; try again in a moment)*`
        : `*(chat error: ${errMsg.slice(0, 200)})*`;
      await msg.reply(label);
    }
    return;
  }

  logger.info('discord-bot: agent replied', { botId: bot.row.id, agentId, replyLen: result.reply.length });

  if (!result.reply) {
    if (msg.channel.isSendable()) await msg.reply('*(no response)*');
    return;
  }
  const chunks = chunkForDiscord(result.reply, config.discordBot.maxReplyChars);
  if (!msg.channel.isSendable()) {
    logger.warn('discord-bot: channel not sendable, reply dropped', { botId: bot.row.id, channelId: msg.channelId, replyLen: result.reply.length });
    return;
  }

  try {
    for (const c of chunks) await msg.reply(c);
    logger.info('discord-bot: reply sent', { botId: bot.row.id, channelId: msg.channelId, chunks: chunks.length });
  } catch (err) {
    logger.error('discord-bot: reply send failed', { botId: bot.row.id, channelId: msg.channelId, err: (err as Error).message });
  }
```

Replace with:

```ts
  let result: ChatStreamResult;
  try {
    if (activeMsg) {
      // Live streaming path — tokens appear in Discord as they arrive.
      // /api/chat already serializes turns per session; no queue wrapping needed here.
      result = await liveEditLoop(activeMsg, msg, agentId, sessionId, text, imageAttachments, discordCtx, documents);
    } else {
      // Fallback: channel became unsendable after the initial ▌ post attempt.
      // Collect the full reply silently and send in chunks if the channel recovers.
      result = await streamChatResponse(text, agentId, sessionId, imageAttachments, discordCtx, documents);
      if (result.reply && msg.channel.isSendable()) {
        for (const c of chunkForDiscord(result.reply, config.discordBot.maxReplyChars)) {
          await msg.reply(c);
        }
      }
    }
  } catch (err) {
    const errMsg = (err as Error).message;
    const isTimeout = (err as Error).name === 'AbortError' || errMsg === 'This operation was aborted';
    logger.error('discord-bot: chat call failed', {
      botId: bot.row.id,
      err:   errMsg,
      kind:  isTimeout ? `timeout after ${STREAM_TIMEOUT_MS / 1000}s` : 'stream error',
    });
    // liveEditLoop already edited the live message with the error text.
    // For the fallback path (activeMsg null), post a new error reply.
    if (!activeMsg && msg.channel.isSendable()) {
      const label = isTimeout
        ? `*(response timed out after ${STREAM_TIMEOUT_MS / 1000}s — the request is still processing on the server; try again in a moment)*`
        : `*(chat error: ${errMsg.slice(0, 200)})*`;
      await msg.reply(label);
    }
    return;
  }

  logger.info('discord-bot: agent replied', { botId: bot.row.id, agentId, replyLen: result.reply.length });

  if (!result.reply && !activeMsg && msg.channel.isSendable()) {
    await msg.reply('*(no response)*');
    return;
  }
```

- [ ] **Step 4: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -40
```

Expected: no errors. Common issues to fix:
- If `Message.edit(string)` is rejected by discord.js types, use `activeMsg.edit({ content: liveBuffer + '▌' })` throughout `liveEditLoop`
- If `liveBuffer` is flagged as `string | undefined` anywhere, check the `finalContent` fallback

- [ ] **Step 5: Verify no orphaned references**

```bash
grep -n "cleanupThinking\|thinkingMessage\|thinkingTimeout\|typingInterval\|THINKING_DELAY_MS\|sendTyping" /home/neuroclaw-v1/src/integrations/discord-bot.ts
```

Expected: no output. If any of these names appear, they were missed in Steps 1-2 — remove them.

- [ ] **Step 6: Commit**

```bash
git add src/integrations/discord-bot.ts
git commit -m "feat(discord): live-stream tokens into Discord messages via progressive edits

- Post ▌ placeholder before any async work (no silence window)
- 750ms interval flushes buffer via message.edit(); skipped if unchanged
- isFlushing guard prevents concurrent flushes
- Split at 1800 chars; clamp to 1990 with remainder carry-over (nothing discarded)
- Zero-width space fallback for empty-buffer final edit
- Fallback path for unsendable channel (collect-and-send)
- Removes thinkingMessage / typingInterval / cleanupThinking infrastructure"
```

---

### Task 4: Final verification

**Files:**
- Read-only: `src/integrations/discord-bot.ts`

- [ ] **Step 1: Full type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1
```

Expected: no errors.

- [ ] **Step 2: Confirm backward-compatible callers are untouched**

```bash
grep -n "streamChatResponse" /home/neuroclaw-v1/src/integrations/discord-bot.ts
```

Expected output — exactly these call sites:
1. The function declaration itself
2. Inside `liveEditLoop` (with `onChunk` argument)
3. Inside the `handleMessage` fallback path (no `onChunk`)
4. The slash command interaction handler (no `onChunk`) — if present

Any call site inside `handleMessage` that is NOT the fallback path is a mistake.

- [ ] **Step 3: Confirm thinking infrastructure is fully removed**

```bash
grep -n "cleanupThinking\|thinkingMessage\|thinkingTimeout\|typingInterval\|sendTyping\|THINKING_DELAY" /home/neuroclaw-v1/src/integrations/discord-bot.ts
```

Expected: no output.

- [ ] **Step 4: Spot-check `liveEditLoop` structure**

```bash
grep -n "isFlushing\|liveBuffer\|lastFlushed\|activeMsg\|clearInterval\|setInterval\|▌\|\\\\u200b" /home/neuroclaw-v1/src/integrations/discord-bot.ts
```

Verify:
- `isFlushing = false` appears in the `finally` block (not just as an assignment at the end of the `try`)
- `lastFlushed = ''` appears in the split path (inside the `liveBuffer.length >= 1800` branch)
- `​` appears in the final-edit fallback
- `clearInterval(intervalId)` appears in both the `catch` block and after the `try/catch`

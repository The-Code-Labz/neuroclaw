# Discord Voice Channel Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add bidirectional Discord voice channel support — bots auto-join routed voice channels, transcribe speech per-user, forward to the assigned agent, and speak the reply back via TTS.

**Architecture:** All voice logic lives in a new `src/integrations/discord-voice.ts` module exporting `handleVoiceStateUpdate()` and `destroyBotSessions()`. `discord-bot.ts` imports these two functions and wires them to the `voiceStateUpdate` gateway event and the shutdown path respectively. Voice channel routes reuse the existing `discord_channel_routes` table unchanged.

**Tech Stack:** `@discordjs/voice`, `@discordjs/opus`, `sodium-native`, `prism-media`, existing `src/audio/transcribe.ts` (Whisper), existing `src/audio/tts.ts` (TTS).

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `src/integrations/discord-voice.ts` | **Create** | `VoiceSession` class; `handleVoiceStateUpdate()`; `destroyBotSessions()` |
| `src/integrations/discord-bot.ts` | **Modify** | Add `GuildVoiceStates` intent; wire `voiceStateUpdate` event; call `destroyBotSessions()` on shutdown |
| `src/db.ts` | **Modify** | Add `voice_channel_enabled` migration; add field to `DiscordBotRow` interface |
| `src/config.ts` | **Modify** | Add `get voice()` getter with `silenceThresholdMs` and `maxUtteranceSec` |
| `package.json` | **Modify** | Add `@discordjs/voice`, `@discordjs/opus`, `sodium-native`, `prism-media` |
| `.env.example` | **Modify** | Document `VOICE_SILENCE_THRESHOLD_MS`, `VOICE_MAX_UTTERANCE_SEC` |

---

## Task 1: Install packages and document env vars

**Files:**
- Modify: `package.json` (via npm)
- Modify: `.env.example`

- [ ] **Step 1: Install the four new packages**

```bash
cd /home/neuroclaw-v1
npm install @discordjs/voice @discordjs/opus sodium-native prism-media
```

Expected: packages added to `node_modules/` and `package.json` dependencies updated. No errors.

- [ ] **Step 2: Add env var documentation to `.env.example`**

Find the Discord section in `.env.example` (search for `DISCORD_MAX_REPLY_CHARS`) and add after it:

```
# Voice channel joining. Bots auto-join voice channels that have a route
# configured in discord_channel_routes (same table as text channels).
# Set voice_channel_enabled=0 on a discord_bots row to disable per-bot.
VOICE_SILENCE_THRESHOLD_MS=500
VOICE_MAX_UTTERANCE_SEC=30
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 4: Commit**

```bash
git add package.json package-lock.json .env.example
git commit -m "feat: install @discordjs/voice and peer deps for voice channel support"
```

---

## Task 2: Config getters and DB migration

**Files:**
- Modify: `src/config.ts` — add `get voice()` getter
- Modify: `src/db.ts` — add migration + extend `DiscordBotRow`

- [ ] **Step 1: Add `voice` getter to `src/config.ts`**

Open `src/config.ts`. Find the `get discordBot()` getter (around line 204). Add the following getter immediately after the closing `},` of `get discordBot()`:

```typescript
  get voice() {
    return {
      silenceThresholdMs: parseInt(process.env.VOICE_SILENCE_THRESHOLD_MS ?? '500', 10),
      maxUtteranceSec:    parseInt(process.env.VOICE_MAX_UTTERANCE_SEC    ?? '30',  10),
    };
  },
```

- [ ] **Step 2: Add `voice_channel_enabled` to `DiscordBotRow` in `src/db.ts`**

Find the `DiscordBotRow` interface (around line 751). The last field before the closing `}` is:

```typescript
  voice_enabled:        number;            // 0/1; gates whether replies attach synthesized audio
}
```

Replace it with:

```typescript
  voice_enabled:         number;            // 0/1; gates whether replies attach synthesized audio
  voice_channel_enabled: number;            // 0/1; gates whether bot joins voice channels
}
```

- [ ] **Step 3: Add DB migration to `src/db.ts`**

In `runMigrations()`, find the last migration comment/statement. It ends around the Archon schema lines. Add the following new migration at the end of the migrations array (before the closing `]`):

```typescript
    // v2.4: per-bot voice-channel-join toggle. Defaults to 1 (enabled) so
    // existing bots gain voice channel capability without manual config.
    // Set to 0 to keep a bot text-only even when voice routes are configured.
    'ALTER TABLE discord_bots ADD COLUMN voice_channel_enabled INTEGER DEFAULT 1',
```

- [ ] **Step 4: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/db.ts
git commit -m "feat: add voice config getters and voice_channel_enabled DB migration"
```

---

## Task 3: Create `src/integrations/discord-voice.ts`

**Files:**
- Create: `src/integrations/discord-voice.ts`

- [ ] **Step 1: Create the file with the full VoiceSession implementation**

Create `/home/neuroclaw-v1/src/integrations/discord-voice.ts` with the following content:

```typescript
// Voice channel support for NeuroClaw Discord bots.
//
// Each routed voice channel gets a VoiceSession — one per bot per guild.
// Sessions are created when the first non-bot user joins a routed channel
// and destroyed when the last user leaves. Each user's speech is transcribed
// independently and forwarded to the assigned agent via the /api/chat SSE
// endpoint, with the reply played back as TTS audio in the channel.

import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  EndBehaviorType,
  entersState,
  VoiceConnection,
  AudioPlayer,
} from '@discordjs/voice';
import { OpusEncoder } from '@discordjs/opus';
import { VoiceState, ChannelType, Client, GuildMember } from 'discord.js';
import { Readable } from 'stream';
import { transcribe } from '../audio/transcribe';
import { synthesize, resolveAgentVoice } from '../audio/tts';
import { getAgentById, getOrCreateSessionByExternalId, listDiscordRoutes } from '../db';
import { config } from '../config';
import { logger } from '../utils/logger';

// ── Types ──────────────────────────────────────────────────────────────────

export interface BotVoiceContext {
  botId:  string;
  client: Client;
  routes: Map<string, { agentId: string }>;
  row:    { id: string; name: string; voice_channel_enabled: number };
}

// ── Module-level session map ───────────────────────────────────────────────

// Key: `${botId}::${guildId}`
const sessions = new Map<string, VoiceSession>();

// ── Helpers ────────────────────────────────────────────────────────────────

function pcmToWav(pcm: Buffer, sampleRate = 48000, channels = 2, bitDepth = 16): Buffer {
  const byteRate   = sampleRate * channels * (bitDepth / 8);
  const blockAlign = channels * (bitDepth / 8);
  const header     = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);           // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Minimal SSE chat client — mirrors discord-bot.ts streamChatResponse without
// creating a circular import. Reads chunk events and returns the full reply.
async function callChatApi(message: string, agentId: string, sessionId: string): Promise<string> {
  const url = `http://127.0.0.1:${config.dashboard.port}/api/chat`;
  const res = await fetch(url, {
    method:  'POST',
    headers: {
      'Content-Type':      'application/json',
      'x-dashboard-token': config.dashboard.token,
    },
    body: JSON.stringify({ message, agentId, sessionId }),
  });
  if (!res.ok || !res.body) throw new Error(`chat API returned ${res.status}`);

  let reply = '';
  const reader  = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const raw = line.slice(6);
      if (raw === '[DONE]') continue;
      try {
        const ev = JSON.parse(raw) as { type?: string; content?: string };
        if (ev.type === 'chunk') reply += ev.content ?? '';
      } catch { /* ignore malformed SSE line */ }
    }
  }
  return reply;
}

// ── VoiceSession ───────────────────────────────────────────────────────────

class VoiceSession {
  readonly botId:     string;
  readonly guildId:   string;
  readonly channelId: string;
  readonly agentId:   string;

  private readonly client:      Client;
  private readonly connection:  VoiceConnection;
  private readonly player:      AudioPlayer;
  private readonly activeUsers: Set<string>              = new Set();
  private readonly userQueues:  Map<string, Promise<void>> = new Map();

  constructor(
    ctx: BotVoiceContext,
    guildId: string,
    channelId: string,
    agentId: string,
    connection: VoiceConnection,
  ) {
    this.botId      = ctx.botId;
    this.guildId    = guildId;
    this.channelId  = channelId;
    this.agentId    = agentId;
    this.client     = ctx.client;
    this.connection = connection;
    this.player     = createAudioPlayer();
    this.connection.subscribe(this.player);

    this.connection.on(VoiceConnectionStatus.Disconnected, () => {
      this.handleDisconnect().catch(err =>
        logger.warn('discord-voice: disconnect handler error', { botId: this.botId, err: (err as Error).message }),
      );
    });

    this.connection.on(VoiceConnectionStatus.Destroyed, () => {
      sessions.delete(`${this.botId}::${this.guildId}`);
    });
  }

  private async handleDisconnect(): Promise<void> {
    try {
      // Try to reconnect within 5 s (covers brief network blips)
      await Promise.race([
        entersState(this.connection, VoiceConnectionStatus.Signalling,  5_000),
        entersState(this.connection, VoiceConnectionStatus.Connecting,  5_000),
      ]);
    } catch {
      // Reconnect failed — give up and clean up
      this.leave();
    }
  }

  subscribeUser(userId: string): void {
    if (this.activeUsers.has(userId)) return;
    this.activeUsers.add(userId);
    this.listenToUser(userId);
    logger.info('discord-voice: user joined', { botId: this.botId, userId });
  }

  unsubscribeUser(userId: string): void {
    this.activeUsers.delete(userId);
    logger.info('discord-voice: user left', { botId: this.botId, userId, remaining: this.activeUsers.size });
    if (this.activeUsers.size === 0) this.leave();
  }

  private listenToUser(userId: string): void {
    const receiver = this.connection.receiver;
    const sub = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: config.voice.silenceThresholdMs },
    });

    const chunks: Buffer[] = [];
    const decoder = new OpusEncoder(48000, 2);
    // 16-bit PCM: sampleRate × channels × bytesPerSample × maxSeconds
    const maxPcmBytes = config.voice.maxUtteranceSec * 48000 * 2 * 2;

    sub.on('data', (opusPacket: Buffer) => {
      const accumulated = chunks.reduce((acc, c) => acc + c.length, 0);
      if (accumulated >= maxPcmBytes) return;
      try {
        chunks.push(decoder.decode(opusPacket));
      } catch { /* discard corrupted Opus packet */ }
    });

    sub.on('end', () => {
      const pcm = Buffer.concat(chunks);
      // < 20ms of audio at 48kHz stereo 16-bit = 3840 bytes — noise or silence, skip
      if (pcm.length < 3840) return;

      const wav = pcmToWav(pcm);
      this.enqueueUtterance(userId, wav);

      // Re-subscribe for the next utterance while we process this one
      if (this.activeUsers.has(userId)) this.listenToUser(userId);
    });
  }

  private enqueueUtterance(userId: string, wav: Buffer): void {
    const prev = this.userQueues.get(userId) ?? Promise.resolve();
    const next = prev
      .then(() => this.handleUtterance(userId, wav))
      .catch(err => logger.warn('discord-voice: utterance queue error', {
        botId: this.botId, userId, err: (err as Error).message,
      }));
    this.userQueues.set(userId, next);
  }

  private async handleUtterance(userId: string, wav: Buffer): Promise<void> {
    // 1. Transcribe
    let text: string;
    try {
      const result = await transcribe({ audio: wav, mimeType: 'audio/wav', filename: 'voice.wav' });
      text = result.text.trim();
    } catch (err) {
      logger.warn('discord-voice: transcription failed', { botId: this.botId, userId, err: (err as Error).message });
      return;
    }
    if (!text) return;
    logger.info('discord-voice: utterance transcribed', { botId: this.botId, userId, preview: text.slice(0, 80) });

    // 2. Get or create per-user voice session (isolated from text-channel history)
    const externalId = `discord-voice::${this.botId}::${userId}`;
    const sessionId  = getOrCreateSessionByExternalId(externalId, this.agentId, `Voice ${userId}`);

    // 3. Chat
    let reply: string;
    try {
      reply = await callChatApi(text, this.agentId, sessionId);
    } catch (err) {
      logger.warn('discord-voice: chat API failed', { botId: this.botId, userId, err: (err as Error).message });
      return;
    }
    if (!reply) return;

    // 4. TTS → play into voice channel
    try {
      const agent    = getAgentById(this.agentId);
      const voice    = agent ? resolveAgentVoice(agent) : { provider: 'voidai' as const, voiceId: '' };
      const tts      = await synthesize({ text: reply, provider: voice.provider, voiceId: voice.voiceId || undefined });
      const resource = createAudioResource(Readable.from(tts.buffer));
      this.player.play(resource);
      await entersState(this.player, AudioPlayerStatus.Idle, 120_000);
    } catch (err) {
      logger.warn('discord-voice: TTS/playback failed, falling back to text', {
        botId: this.botId, userId, err: (err as Error).message,
      });
      await this.sendTextFallback(reply);
    }
  }

  // Post the agent reply as text to the first routed GuildText channel for this bot.
  private async sendTextFallback(text: string): Promise<void> {
    try {
      const routes = listDiscordRoutes(this.botId);
      for (const r of routes) {
        const ch = await this.client.channels.fetch(r.channel_id).catch(() => null);
        if (ch && 'send' in ch) {
          await (ch as { send(t: string): Promise<unknown> }).send(text.slice(0, 1900));
          return;
        }
      }
    } catch (err) {
      logger.warn('discord-voice: text fallback failed', { botId: this.botId, err: (err as Error).message });
    }
  }

  leave(): void {
    try {
      if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        this.connection.destroy();
      }
    } catch { /* ignore */ }
    this.activeUsers.clear();
    this.userQueues.clear();
    sessions.delete(`${this.botId}::${this.guildId}`);
    logger.info('discord-voice: left channel', {
      botId: this.botId, guildId: this.guildId, channelId: this.channelId,
    });
  }
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Called by discord-bot.ts on every `voiceStateUpdate` event for a given bot.
 * Handles user joins, user leaves, and bot-kicked scenarios.
 */
export async function handleVoiceStateUpdate(
  ctx: BotVoiceContext,
  oldState: VoiceState,
  newState: VoiceState,
): Promise<void> {
  const member = newState.member ?? oldState.member;
  if (!member) return;

  // Ignore bot accounts (including this bot's own state changes, handled separately)
  if (member.user.bot) return;

  const guildId    = newState.guild.id;
  const sessionKey = `${ctx.botId}::${guildId}`;

  const oldChannelId = oldState.channelId;
  const newChannelId = newState.channelId;

  // ── User left a voice channel ──────────────────────────────────────────
  if (oldChannelId && oldChannelId !== newChannelId) {
    const session = sessions.get(sessionKey);
    if (session && session.channelId === oldChannelId) {
      session.unsubscribeUser(member.id);
    }
  }

  // ── User joined a voice channel ────────────────────────────────────────
  if (newChannelId && newChannelId !== oldChannelId) {
    if (!ctx.row.voice_channel_enabled) return;

    const route = ctx.routes.get(newChannelId);
    if (!route) return; // channel not routed — ignore

    const channel = newState.channel;
    if (!channel || channel.type !== ChannelType.GuildVoice) return;

    let session = sessions.get(sessionKey);

    if (!session) {
      // Bot is not in this guild yet — join the channel
      const connection = joinVoiceChannel({
        channelId:       channel.id,
        guildId,
        adapterCreator:  newState.guild.voiceAdapterCreator,
        selfDeaf:        false,
        selfMute:        false,
      });

      session = new VoiceSession(ctx, guildId, channel.id, route.agentId, connection);
      sessions.set(sessionKey, session);
      logger.info('discord-voice: joined channel', {
        botId: ctx.botId, guildId, channelId: channel.id, agentId: route.agentId,
      });

      // Subscribe to any non-bot members already in the channel
      for (const existingMember of channel.members.values()) {
        if (!existingMember.user.bot) session.subscribeUser(existingMember.id);
      }
    } else {
      // Bot is already in this guild's voice channel — subscribe only if same channel
      if (session.channelId === newChannelId) {
        session.subscribeUser(member.id);
      }
      // User joined a different channel — bot stays put (one voice session per guild)
    }
  }
}

/**
 * Destroy all active voice sessions for a given bot. Called when a bot is
 * stopped so connections are cleaned up before the gateway disconnects.
 */
export function destroyBotSessions(botId: string): void {
  for (const [key, session] of sessions) {
    if (session.botId === botId) {
      session.leave();
      sessions.delete(key);
    }
  }
}
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors. If you see errors about missing types in `@discordjs/voice` or `@discordjs/opus`, install their type declarations:

```bash
npm install --save-dev @types/node
```

(The voice packages bundle their own types, so this is rarely needed.)

- [ ] **Step 3: Commit**

```bash
git add src/integrations/discord-voice.ts
git commit -m "feat: add VoiceSession and voice channel handler in discord-voice.ts"
```

---

## Task 4: Wire voice into `discord-bot.ts`

**Files:**
- Modify: `src/integrations/discord-bot.ts`

- [ ] **Step 1: Add `GuildVoiceStates` to imports**

Find the existing discord.js import at the top of `src/integrations/discord-bot.ts`:

```typescript
import {
  Client,
  GatewayIntentBits,
  Partials,
  type Message,
  ChannelType,
} from 'discord.js';
```

Replace with:

```typescript
import {
  Client,
  GatewayIntentBits,
  Partials,
  type Message,
  type VoiceState,
  ChannelType,
} from 'discord.js';
```

- [ ] **Step 2: Add import for voice module**

After the existing import block (after the last `import` statement before the constants), add:

```typescript
import { handleVoiceStateUpdate, destroyBotSessions, type BotVoiceContext } from './discord-voice';
```

- [ ] **Step 3: Add `GuildVoiceStates` to the Client intents in `startBot()`**

Find the `new Client({` call in `startBot()` (around line 581). The intents array currently is:

```typescript
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMembers,
    ],
```

Replace with:

```typescript
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
    ],
```

- [ ] **Step 4: Wire the `voiceStateUpdate` event in `startBot()`**

Find the existing event wiring in `startBot()`. It currently has:

```typescript
  client.on('messageCreate', (msg) => {
    handleMessage(bot, msg).catch(err => logger.error('discord-bot: handler crashed', { botId: row.id, err: (err as Error).message }));
  });
```

Add the following immediately after that block:

```typescript
  client.on('voiceStateUpdate', (oldState: VoiceState, newState: VoiceState) => {
    const ctx: BotVoiceContext = {
      botId:  bot.row.id,
      client: bot.client,
      routes: bot.routes,
      row:    bot.row,
    };
    handleVoiceStateUpdate(ctx, oldState, newState).catch(err =>
      logger.error('discord-bot: voice handler crashed', { botId: row.id, err: (err as Error).message }),
    );
  });
```

- [ ] **Step 5: Call `destroyBotSessions` in `stopBot()`**

Find the `stopBot()` function:

```typescript
async function stopBot(botId: string): Promise<void> {
  const bot = running.get(botId);
  if (!bot) return;
  running.delete(botId);
  try { await bot.client.destroy(); } catch { /* ignore */ }
  updateDiscordBot(botId, { status: 'idle', status_detail: null });
  logger.info('discord-bot: stopped', { botId });
}
```

Replace with:

```typescript
async function stopBot(botId: string): Promise<void> {
  const bot = running.get(botId);
  if (!bot) return;
  running.delete(botId);
  destroyBotSessions(botId);
  try { await bot.client.destroy(); } catch { /* ignore */ }
  updateDiscordBot(botId, { status: 'idle', status_detail: null });
  logger.info('discord-bot: stopped', { botId });
}
```

- [ ] **Step 6: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 7: Commit**

```bash
git add src/integrations/discord-bot.ts
git commit -m "feat: wire voice channel events into discord-bot.ts"
```

---

## Verification

After all tasks complete:

- [ ] Start the dashboard: `npm run dashboard`
- [ ] Start the Discord bot manager: `npm run bot:discord`
- [ ] In the dashboard → Discord → Channel Routes, add a voice channel ID with an agent assigned
- [ ] Join that voice channel in Discord — the bot should join automatically
- [ ] Speak a sentence — the bot should transcribe it and reply via TTS in the voice channel
- [ ] Leave the voice channel — the bot should leave when you're the last user

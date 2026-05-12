# Gemini Live Voice Integration — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Gemini Live API as an optional `voice_provider` for Discord voice channels (Phase 1) and LiveKit rooms (Phase 2), replacing the STT→agent→TTS pipeline with a single low-latency bidirectional audio session.

**Architecture:** When an agent has `voice_provider = 'gemini_live'`, `discord-voice.ts` creates a `GeminiLiveVoiceSession` instead of the existing `VoiceSession`. The Gemini session is configured with the agent's `system_prompt` as the system instruction and NeuroClaw tools as function declarations. Audio is decoded from Opus, downmixed to mono, resampled to 16kHz, mixed across concurrent users, and streamed to Gemini; Gemini's 24kHz PCM response is resampled to 48kHz, re-encoded to Opus, and played via the existing AudioPlayer.

**Tech Stack:** `@google/genai` (Google GenAI Node.js SDK), `@discordjs/voice`, `@discordjs/opus`, `livekit-agents` (Python, Phase 2), `google-genai` (Python, Phase 2)

> ⚠️ **SDK note:** Verify the exact `@google/genai` Live API method names against the current npm docs before implementing. The method signatures in this plan are correct as of early 2026 but Google has renamed Live API methods across minor releases.

---

## File Map

**Phase 1 — Foundation + Discord**

| Action | Path | Responsibility |
|--------|------|---------------|
| Modify | `src/db.ts` | Add 3 agent columns + update `AgentRecord` interface |
| Modify | `src/config.ts` | Add `get gemini()` config getter |
| Modify | `.env.example` | Document 4 new env vars |
| Create | `src/integrations/gemini-tools.ts` | Convert NeuroClaw OpenAI tools → Gemini `FunctionDeclaration[]` |
| Create | `src/integrations/discord-voice-gemini.ts` | `GeminiLiveVoiceSession` class + audio utilities |
| Modify | `src/integrations/discord-voice.ts` | Route to `GeminiLiveVoiceSession` when `voice_provider === 'gemini_live'` |
| Modify | `src/dashboard/v2/src/page-agents.jsx` | Voice Provider + Gemini Voice dropdowns in agent edit panel |
| Modify | `src/dashboard/v2/src/page-settings.jsx` | `GEMINI_API_KEY` field in Providers tab |
| Modify | `package.json` | Add `@google/genai` dependency |

**Phase 2 — LiveKit + Tools Endpoint**

| Action | Path | Responsibility |
|--------|------|---------------|
| Modify | `src/dashboard/routes.ts` | Add `POST /api/tools/execute` endpoint |
| Create | `pydantic-agents/gemini-live-voice/requirements.txt` | Python deps |
| Create | `pydantic-agents/gemini-live-voice/.env.example` | Env var template |
| Create | `pydantic-agents/gemini-live-voice/tools.py` | Python OpenAI→Gemini schema converter |
| Create | `pydantic-agents/gemini-live-voice/agent.py` | LiveKit worker + Gemini Live relay |

---

## PHASE 1 — Foundation + Discord Voice

---

### Task 1: DB migrations, `AgentRecord` type, config getter, env vars

**Files:**
- Modify: `src/db.ts` (migrations array ~line 428, `AgentRecord` interface ~line 1104)
- Modify: `src/config.ts`
- Modify: `.env.example`

- [ ] **Step 1: Add 3 migration entries to `runMigrations()` in `src/db.ts`**

  Locate the `alters` array in `runMigrations()` (around line 428). Add these three lines at the end of the array, before the closing `]`:

  ```typescript
  // Gemini Live voice provider
  "ALTER TABLE agents ADD COLUMN voice_provider TEXT DEFAULT 'default'",
  "ALTER TABLE agents ADD COLUMN gemini_live_voice TEXT DEFAULT 'Zephyr'",
  'ALTER TABLE agents ADD COLUMN gemini_tools_enabled INTEGER DEFAULT 1',
  ```

- [ ] **Step 2: Add 3 fields to `AgentRecord` interface in `src/db.ts`**

  The interface is at ~line 1104. Add these 3 fields after `avatar_url`:

  ```typescript
  voice_provider:       string;   // 'default' | 'gemini_live'
  gemini_live_voice:    string;   // e.g. 'Zephyr'
  gemini_tools_enabled: number;   // 0/1
  ```

- [ ] **Step 3: Add `get gemini()` getter to `src/config.ts`**

  Following the same getter pattern used for `get voidai()`, add this getter inside the config object (near the other audio/voice getters):

  ```typescript
  get gemini() {
    const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
    return {
      apiKey,
      liveModel:   process.env.GEMINI_LIVE_MODEL?.trim()   ?? 'gemini-2.0-flash-live',
      liveVoice:   process.env.GEMINI_LIVE_VOICE?.trim()   ?? 'Zephyr',
      idleTimeoutMs: parseInt(process.env.GEMINI_LIVE_IDLE_TIMEOUT_MINUTES ?? '5', 10) * 60_000,
      enabled:     !!apiKey,
    };
  },
  ```

- [ ] **Step 4: Add env vars to `.env.example`**

  Add a new section after the ElevenLabs block:

  ```
  # ── Gemini Live voice (optional — enables voice_provider=gemini_live on agents)
  GEMINI_API_KEY=
  GEMINI_LIVE_MODEL=gemini-2.0-flash-live
  GEMINI_LIVE_VOICE=Zephyr
  GEMINI_LIVE_IDLE_TIMEOUT_MINUTES=5
  ```

- [ ] **Step 5: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit
  ```

  Expected: no errors related to the new fields. Existing unrelated errors (if any) are pre-existing — ignore them.

- [ ] **Step 6: Commit**

  ```bash
  git add src/db.ts src/config.ts .env.example
  git commit -m "feat(gemini-live): db migrations, AgentRecord fields, config getter"
  ```

---

### Task 2: Install `@google/genai`

**Files:**
- Modify: `package.json` (via npm install)

- [ ] **Step 1: Install the package**

  ```bash
  cd /home/neuroclaw-v1 && npm install @google/genai
  ```

  Expected: `@google/genai` appears in `dependencies` in `package.json`.

- [ ] **Step 2: Verify TypeScript can resolve the types**

  ```bash
  npx tsc --noEmit 2>&1 | grep -i google
  ```

  Expected: no output (no errors for `@google/genai`).

- [ ] **Step 3: Commit**

  ```bash
  git add package.json package-lock.json
  git commit -m "chore: add @google/genai dependency"
  ```

---

### Task 3: `src/integrations/gemini-tools.ts` — OpenAI→Gemini schema converter

**Files:**
- Create: `src/integrations/gemini-tools.ts`

This file converts the OpenAI-format tool definitions that NeuroClaw uses internally into Gemini `FunctionDeclaration` objects. It is consumed by `discord-voice-gemini.ts` and (via copy) by the Python agent in Phase 2.

- [ ] **Step 1: Create the file**

  ```typescript
  // Converts NeuroClaw's OpenAI-format tool definitions to Gemini FunctionDeclarations.
  // Gemini's schema format diverges from JSON Schema on several keywords; this
  // file applies the mapping table from the spec. Unsupported constructs ($ref,
  // anyOf, oneOf) are coerced to STRING with a description note.

  export interface OpenAITool {
    type: 'function';
    function: {
      name: string;
      description?: string;
      parameters?: Record<string, unknown>;
    };
  }

  export interface GeminiFunctionDeclaration {
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
  }

  const TYPE_MAP: Record<string, string> = {
    string:  'STRING',
    integer: 'INTEGER',
    number:  'NUMBER',
    boolean: 'BOOLEAN',
    object:  'OBJECT',
    array:   'ARRAY',
  };

  function convertSchema(schema: Record<string, unknown>): Record<string, unknown> {
    if (!schema || typeof schema !== 'object') return { type: 'STRING' };

    // Unsupported: coerce to STRING
    if (schema.$ref || schema.anyOf || schema.oneOf) {
      return {
        type: 'STRING',
        description: `${(schema.description as string) ?? ''} (complex schema coerced to string)`.trim(),
      };
    }

    const result: Record<string, unknown> = {};

    if (typeof schema.type === 'string' && TYPE_MAP[schema.type]) {
      result.type = TYPE_MAP[schema.type];
    }
    if (schema.description)  result.description = schema.description;
    if (schema.enum)         result.enum = schema.enum;
    if (schema.required)     result.required = schema.required;

    if (schema.properties && typeof schema.properties === 'object') {
      result.properties = {};
      for (const [k, v] of Object.entries(schema.properties as Record<string, unknown>)) {
        (result.properties as Record<string, unknown>)[k] = convertSchema(v as Record<string, unknown>);
      }
    }

    if (schema.items) {
      result.items = convertSchema(schema.items as Record<string, unknown>);
    }

    // Drop unsupported keywords
    // (additionalProperties, default are silently omitted)

    return result;
  }

  export function toGeminiFunctionDeclarations(tools: OpenAITool[]): GeminiFunctionDeclaration[] {
    return tools.map(t => ({
      name:        t.function.name,
      description: t.function.description ?? '',
      parameters:  t.function.parameters
        ? convertSchema(t.function.parameters as Record<string, unknown>)
        : undefined,
    }));
  }
  ```

- [ ] **Step 2: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit
  ```

  Expected: no new errors.

- [ ] **Step 3: Commit**

  ```bash
  git add src/integrations/gemini-tools.ts
  git commit -m "feat(gemini-live): OpenAI→Gemini FunctionDeclaration converter"
  ```

---

### Task 4: `src/integrations/discord-voice-gemini.ts` — audio utilities + `GeminiLiveVoiceSession`

**Files:**
- Create: `src/integrations/discord-voice-gemini.ts`

This is the main new file. It exports `GeminiLiveVoiceSession` — a drop-in replacement for `VoiceSession` used when `agent.voice_provider === 'gemini_live'`.

- [ ] **Step 1: Create the file with audio utility functions**

  ```typescript
  // GeminiLiveVoiceSession — replaces the STT→agent→TTS pipeline with a single
  // persistent Gemini Live WebSocket session. One session per bot per guild.
  // Audio path:
  //   Discord Opus (48kHz stereo) → decode → downmix mono → resample 16kHz → mix → Gemini
  //   Gemini PCM 24kHz → resample 48kHz → Opus encode → AudioPlayer

  import {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    EndBehaviorType,
    entersState,
    StreamType,
    VoiceConnection,
    AudioPlayer,
  } from '@discordjs/voice';
  import { Readable } from 'stream';
  import { GoogleGenAI } from '@google/genai';
  import { config } from '../config';
  import { getAgentById, getDiscordVoicePref } from '../db';
  import { toGeminiFunctionDeclarations } from './gemini-tools';
  import { buildTools } from '../agent/alfred';
  import { logger } from '../utils/logger';
  import type { BotVoiceContext } from './discord-voice';
  import type { AgentRecord } from '../db';

  // ── Audio utilities ──────────────────────────────────────────────────────────

  // Downmix stereo Int16 PCM (interleaved L/R) to mono by averaging channels.
  // Input: Buffer of Int16 samples at 2 channels. Output: Int16Array at 1 channel.
  export function downmixToMono(stereoBuffer: Buffer): Int16Array {
    const samples = new Int16Array(stereoBuffer.buffer, stereoBuffer.byteOffset, stereoBuffer.byteLength / 2);
    const mono = new Int16Array(samples.length / 2);
    for (let i = 0; i < mono.length; i++) {
      mono[i] = (samples[i * 2] + samples[i * 2 + 1]) >> 1;
    }
    return mono;
  }

  // Downsample mono Int16 PCM from 48kHz to 16kHz using a box filter (3:1 ratio).
  // Box filter averages 3 input samples per output sample — attenuates
  // frequencies above 8kHz before decimation, preventing aliasing.
  export function downsample48to16(input: Int16Array): Int16Array {
    const out = new Int16Array(Math.floor(input.length / 3));
    for (let i = 0; i < out.length; i++) {
      const base = i * 3;
      out[i] = Math.round((input[base] + input[base + 1] + input[base + 2]) / 3);
    }
    return out;
  }

  // Upsample mono Int16 PCM from 24kHz to 48kHz using linear interpolation (1:2 ratio).
  export function upsample24to48(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    const out = new Int16Array(input.length * 2);
    for (let i = 0; i < input.length - 1; i++) {
      out[i * 2]     = input[i];
      out[i * 2 + 1] = Math.round((input[i] + input[i + 1]) / 2);
    }
    const last = input.length - 1;
    out[last * 2]     = input[last];
    out[last * 2 + 1] = input[last];
    return out;
  }

  // Mix N mono Int16 frames (all same length) into one, clamped to Int16 range.
  export function mixFrames(frames: Int16Array[]): Int16Array {
    if (frames.length === 0) return new Int16Array(0);
    const len = Math.max(...frames.map(f => f.length));
    const out = new Int16Array(len);
    for (const frame of frames) {
      for (let i = 0; i < frame.length; i++) {
        out[i] = Math.max(-32768, Math.min(32767, out[i] + frame[i]));
      }
    }
    return out;
  }
  ```

- [ ] **Step 2: Add the `GeminiLiveVoiceSession` class to the same file**

  Append this after the utility functions:

  ```typescript
  // ── GeminiLiveVoiceSession ───────────────────────────────────────────────────

  // Lazy-load OpusEncoder the same way discord-voice.ts does.
  type OpusEncoderInstance = { decode(p: Buffer): Buffer; encode(p: Buffer): Buffer };
  type OpusEncoderCtor = new (sampleRate: number, channels: number) => OpusEncoderInstance;
  let _opusCtor: OpusEncoderCtor | null | undefined;
  function getOpusCtor(): OpusEncoderCtor | null {
    if (_opusCtor !== undefined) return _opusCtor;
    try {
      const m = require('@discordjs/opus') as { OpusEncoder?: OpusEncoderCtor };
      _opusCtor = m.OpusEncoder ?? null;
    } catch { _opusCtor = null; }
    return _opusCtor;
  }

  export class GeminiLiveVoiceSession {
    readonly botId: string;
    readonly guildId: string;
    readonly channelId: string;
    readonly agentId: string;

    private connection: VoiceConnection;
    private player: AudioPlayer;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private geminiSession: any = null;
    private activeUsers = new Set<string>();
    private mixBuffers  = new Map<string, Int16Array>(); // per-user latest 16kHz mono frame
    private mixInterval: ReturnType<typeof setInterval> | null = null;
    private idleTimer:   ReturnType<typeof setTimeout>  | null = null;
    private lastAudioAt  = Date.now();
    private playQueue    = Promise.resolve();
    private reconnecting = false;

    constructor(
      ctx: BotVoiceContext,
      guildId: string,
      channelId: string,
      agentId: string,
      connection: VoiceConnection,
    ) {
      this.botId     = ctx.botId;
      this.guildId   = guildId;
      this.channelId = channelId;
      this.agentId   = agentId;
      this.connection = connection;
      this.player = createAudioPlayer();
      this.connection.subscribe(this.player);
    }

    async start(): Promise<void> {
      const agent = await getAgentById(this.agentId);
      if (!agent) throw new Error(`gemini-live: agent ${this.agentId} not found`);
      await this.openSession(agent);
      this.startMixLoop();
      this.resetIdleTimer();
    }

    private async openSession(agent: AgentRecord): Promise<void> {
      const ai = new GoogleGenAI({ apiKey: config.gemini.apiKey });
      const voice = agent.gemini_live_voice || config.gemini.liveVoice;

      // Build OpenAI-format tools for this agent then convert to Gemini format
      const openaiTools = agent.gemini_tools_enabled ? buildTools(agent, agent.spawn_depth) : [];
      const functionDeclarations = toGeminiFunctionDeclarations(openaiTools);

      // ⚠️ Verify exact @google/genai Live API against current npm docs
      this.geminiSession = await (ai as any).live.connect({
        model: `models/${config.gemini.liveModel}`,
        config: {
          systemInstruction: agent.system_prompt ?? undefined,
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
          },
          tools: functionDeclarations.length > 0 ? [{ functionDeclarations }] : undefined,
        },
        callbacks: {
          onopen:   () => logger.info('gemini-live: session opened', { botId: this.botId, agentId: this.agentId }),
          onmessage: (msg: unknown) => this.handleMessage(msg),
          onerror:  (e: unknown) => logger.error('gemini-live: session error', { err: e }),
          onclose:  () => logger.info('gemini-live: session closed', { botId: this.botId }),
        },
      });
    }

    // ── Incoming message handler ─────────────────────────────────────────────

    private handleMessage(msg: unknown): void {
      const m = msg as Record<string, unknown>;
      const serverContent = m.serverContent as Record<string, unknown> | undefined;

      // Barge-in: flush the playback queue immediately
      if (serverContent?.interrupted) {
        this.player.stop(true); // true = force-stop and clear internal resource
        this.playQueue = Promise.resolve();
        return;
      }

      // Audio response: queue playback
      const parts = (serverContent?.modelTurn as Record<string, unknown> | undefined)?.parts as unknown[];
      if (parts) {
        for (const part of parts) {
          const p = part as Record<string, unknown>;
          const inlineData = p.inlineData as Record<string, unknown> | undefined;
          if (inlineData?.data && typeof inlineData.data === 'string') {
            const pcm24 = new Int16Array(Buffer.from(inlineData.data, 'base64').buffer);
            const pcm48 = upsample24to48(pcm24);
            const audioBuffer = Buffer.from(pcm48.buffer);
            this.playQueue = this.playQueue.then(() => this.playAudioBuffer(audioBuffer));
          }
        }
      }

      // Tool calls
      const toolCall = m.toolCall as Record<string, unknown> | undefined;
      if (toolCall?.functionCalls) {
        void this.handleToolCalls(toolCall.functionCalls as unknown[]);
      }
    }

    // Input: mono Int16 PCM at 48kHz. Expands to stereo and feeds the AudioPlayer
    // as a raw PCM stream — @discordjs/voice handles Opus encoding internally.
    private async playAudioBuffer(pcmMono48k: Buffer): Promise<void> {
      // Mono → stereo: duplicate each sample into L and R
      const monoSamples = new Int16Array(pcmMono48k.buffer, pcmMono48k.byteOffset, pcmMono48k.byteLength / 2);
      const stereo = new Int16Array(monoSamples.length * 2);
      for (let i = 0; i < monoSamples.length; i++) {
        stereo[i * 2]     = monoSamples[i];
        stereo[i * 2 + 1] = monoSamples[i];
      }
      const resource = createAudioResource(
        Readable.from(Buffer.from(stereo.buffer)),
        { inputType: StreamType.Raw }, // raw signed 16-bit LE PCM, 48kHz stereo
      );
      this.player.play(resource);
      try {
        await entersState(this.player, AudioPlayerStatus.Idle, 30_000);
      } catch {
        // Timeout — player likely cleared by a barge-in; continue
      }
    }

    private async handleToolCalls(calls: unknown[]): Promise<void> {
      const responses: unknown[] = [];
      for (const call of calls) {
        const c = call as Record<string, unknown>;
        let result = 'Error: tool execution failed';
        try {
          // Execute via alfred's buildTools dispatch
          // The tool name and args come from Gemini's function call
          const { executeTool } = await import('../agent/alfred');
          result = await executeTool(c.name as string, c.args as Record<string, unknown>);
        } catch (err) {
          result = `Error: ${(err as Error).message}`;
        }
        responses.push({ id: c.id, name: c.name, response: { output: result } });
      }
      try {
        (this.geminiSession as any).sendToolResponse({ functionResponses: responses });
      } catch (err) {
        logger.warn('gemini-live: failed to send tool response', { err });
      }
    }

    // ── Mix loop: collect per-user frames every 20ms, mix, send to Gemini ────

    private startMixLoop(): void {
      this.mixInterval = setInterval(() => {
        const frames = [...this.mixBuffers.values()];
        this.mixBuffers.clear();
        if (frames.length === 0) return;

        this.lastAudioAt = Date.now();
        const mixed   = mixFrames(frames);
        const b64     = Buffer.from(mixed.buffer).toString('base64');
        try {
          (this.geminiSession as any).sendRealtimeInput({
            audio: { data: b64, mimeType: 'audio/pcm;rate=16000' },
          });
        } catch (err) {
          logger.warn('gemini-live: failed to send audio', { err });
        }
      }, 20);
    }

    // ── Idle timeout ─────────────────────────────────────────────────────────

    private resetIdleTimer(): void {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(async () => {
        const silentMs = Date.now() - this.lastAudioAt;
        if (silentMs >= config.gemini.idleTimeoutMs) {
          logger.info('gemini-live: idle timeout, closing session', { botId: this.botId, silentMs });
          await this.closeGeminiSession();
          // Session will reopen on next subscribeUser call
        } else {
          this.resetIdleTimer();
        }
      }, config.gemini.idleTimeoutMs);
    }

    // ── User subscription ─────────────────────────────────────────────────────

    subscribeUser(userId: string): void {
      if (this.activeUsers.has(userId)) return;
      this.activeUsers.add(userId);

      const receiver = this.connection.receiver;

      // Per-user voice preference check (opt-out)
      void getDiscordVoicePref(this.botId, userId).then(pref => {
        if (pref?.voice_enabled === 0) {
          this.activeUsers.delete(userId);
          return;
        }
        const OpusCtor = getOpusCtor();
        if (!OpusCtor) return;

        const stream = receiver.subscribe(userId, {
          end: { behavior: EndBehaviorType.Manual },
        });
        const decoder = new OpusCtor(48000, 2);

        stream.on('data', (opusPacket: Buffer) => {
          try {
            const pcmBuf = decoder.decode(opusPacket) as Buffer;
            if (!pcmBuf || pcmBuf.length < 4) return; // skip silence/tiny packets
            const mono16k = downsample48to16(downmixToMono(pcmBuf));
            this.mixBuffers.set(userId, mono16k);
          } catch { /* discard corrupted packet */ }
        });

        stream.on('end', () => {
          this.mixBuffers.delete(userId);
        });

        stream.on('error', () => {
          this.mixBuffers.delete(userId);
        });
      });
    }

    unsubscribeUser(userId: string): void {
      this.activeUsers.delete(userId);
      this.mixBuffers.delete(userId);

      if (this.activeUsers.size === 0) {
        void this.leave();
      }
    }

    // ── Session teardown ──────────────────────────────────────────────────────

    private async closeGeminiSession(): Promise<void> {
      if (!this.geminiSession) return;
      try {
        await (this.geminiSession as any).close();
      } catch { /* ignore close errors */ }
      this.geminiSession = null;
    }

    async leave(): Promise<void> {
      if (this.mixInterval) { clearInterval(this.mixInterval); this.mixInterval = null; }
      if (this.idleTimer)   { clearTimeout(this.idleTimer);    this.idleTimer   = null; }
      await this.closeGeminiSession();
      try { this.connection.destroy(); } catch { /* already destroyed */ }
    }
  }
  ```

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -40
  ```

  Expected: any errors should only relate to the `executeTool` dynamic import (that function may not exist yet — if so, ignore it for now; Task 5 covers the fallback). No errors on the audio utility functions or class structure.

- [ ] **Step 4: Commit**

  ```bash
  git add src/integrations/discord-voice-gemini.ts
  git commit -m "feat(gemini-live): GeminiLiveVoiceSession with audio pipeline and tool calling"
  ```

---

### Task 5: Wire up `voice_provider` routing in `discord-voice.ts`

**Files:**
- Modify: `src/integrations/discord-voice.ts` (~lines 424-445)

The only change is in `handleVoiceStateUpdate`. Where it currently creates `new VoiceSession(...)`, add a branch to check `agent.voice_provider` and create `GeminiLiveVoiceSession` instead.

- [ ] **Step 1: Add the import at the top of `discord-voice.ts`**

  Add this import alongside the existing imports (after the `discord-voice.ts` imports block):

  ```typescript
  import { GeminiLiveVoiceSession } from './discord-voice-gemini';
  ```

- [ ] **Step 2: Replace the session creation block in `handleVoiceStateUpdate`**

  Find this block (~line 425):

  ```typescript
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
  ```

  Replace with:

  ```typescript
  if (!session) {
    // Bot is not in this guild yet — join the channel
    const connection = joinVoiceChannel({
      channelId:       channel.id,
      guildId,
      adapterCreator:  newState.guild.voiceAdapterCreator,
      selfDeaf:        false,
      selfMute:        false,
    });

    // Route to GeminiLiveVoiceSession if the agent is configured for it
    const agentRow = await getAgentById(route.agentId);
    if (agentRow?.voice_provider === 'gemini_live' && config.gemini.enabled) {
      const geminiSession = new GeminiLiveVoiceSession(ctx, guildId, channel.id, route.agentId, connection);
      sessions.set(sessionKey, geminiSession as unknown as VoiceSession);
      await geminiSession.start().catch(err => {
        logger.error('discord-voice: GeminiLiveVoiceSession failed to start', { err });
        sessions.delete(sessionKey);
        connection.destroy();
      });
      for (const existingMember of channel.members.values()) {
        if (!existingMember.user.bot) geminiSession.subscribeUser(existingMember.id);
      }
      return; // early return — GeminiLiveVoiceSession manages its own subscriptions
    }

    session = new VoiceSession(ctx, guildId, channel.id, route.agentId, connection);
    sessions.set(sessionKey, session);
  ```

  Note: The `as unknown as VoiceSession` cast is needed because `sessions` is typed as `Map<string, VoiceSession>`. Both classes share the same public API (`subscribeUser`, `unsubscribeUser`, `leave`, `channelId`, `botId`), so this is safe.

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit
  ```

  Expected: the `executeTool` import in `discord-voice-gemini.ts` may still error. To fix it: open `discord-voice-gemini.ts`, find the `handleToolCalls` method, and replace the dynamic import with a simple try/catch that calls tools via the existing `/api/chat` endpoint as a fallback:

  ```typescript
  private async handleToolCalls(calls: unknown[]): Promise<void> {
    const responses: unknown[] = [];
    for (const call of calls) {
      const c = call as Record<string, unknown>;
      // Call the tool via the internal API endpoint (same path used by LiveKit in Phase 2)
      let result = 'Tool execution unavailable';
      try {
        const res = await fetch(
          `http://127.0.0.1:${config.dashboard.port}/api/tools/execute`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-dashboard-token': process.env.DASHBOARD_TOKEN ?? '',
            },
            body: JSON.stringify({ tool: c.name, args: c.args, agent_id: this.agentId }),
            signal: AbortSignal.timeout(10_000),
          },
        );
        const json = await res.json() as { result?: string; error?: string };
        result = json.result ?? json.error ?? 'No result';
      } catch (err) {
        result = `Error: ${(err as Error).message}`;
      }
      responses.push({ id: c.id, name: c.name, response: { output: result } });
    }
    try {
      (this.geminiSession as any).sendToolResponse({ functionResponses: responses });
    } catch (err) {
      logger.warn('gemini-live: failed to send tool response', { err });
    }
  }
  ```

  This makes the tool calling path consistent between Discord and LiveKit (both use `/api/tools/execute`), and removes the circular import. Update `discord-voice-gemini.ts` with this version.

  Re-run: `npx tsc --noEmit` — expected: no new errors.

- [ ] **Step 4: Commit**

  ```bash
  git add src/integrations/discord-voice.ts src/integrations/discord-voice-gemini.ts
  git commit -m "feat(gemini-live): wire voice_provider routing in discord-voice.ts"
  ```

---

### Task 6: Dashboard — agent edit panel voice provider + voice dropdowns

**Files:**
- Modify: `src/dashboard/v2/src/page-agents.jsx`

Add two new state variables (`voiceProvider`, `geminiVoice`) and two new UI elements inside the existing TTS section. The existing TTS provider/voice dropdowns are hidden when `voiceProvider === 'gemini_live'` and replaced with the Gemini voice dropdown.

- [ ] **Step 1: Add state variables**

  In the `AgentEditor` component, alongside the existing TTS state vars (~line 103), add:

  ```javascript
  const [voiceProvider, setVoiceProvider] = React.useState('default');
  const [geminiVoice,   setGeminiVoice]   = React.useState('Zephyr');
  ```

- [ ] **Step 2: Populate from agent on load**

  In the agent load/reset block (~line 193), alongside the existing `setTtsProvider(...)` calls, add:

  ```javascript
  setVoiceProvider(agent._raw?.voice_provider || 'default');
  setGeminiVoice(agent._raw?.gemini_live_voice || 'Zephyr');
  ```

- [ ] **Step 3: Include in save body**

  In the save body object (~line 287), alongside `tts_enabled`, add:

  ```javascript
  voice_provider:       voiceProvider,
  gemini_live_voice:    geminiVoice,
  gemini_tools_enabled: 1,
  ```

- [ ] **Step 4: Add UI elements**

  Inside the `{ttsEnabled && (...)}` block, after the closing `</div>` of the existing TTS provider/voice grid, add:

  ```jsx
  <div style={{ marginTop: 10 }}>
    <div className="field">
      <label>Voice provider</label>
      <select className="nc-select" value={voiceProvider} onChange={e => setVoiceProvider(e.target.value)}>
        <option value="default">Default Pipeline (STT → Agent → TTS)</option>
        <option value="gemini_live">Gemini Live (low-latency, bypasses agent)</option>
      </select>
    </div>
    {voiceProvider === 'gemini_live' && (
      <div className="field" style={{ marginTop: 8 }}>
        <label>Gemini voice</label>
        <select className="nc-select" value={geminiVoice} onChange={e => setGeminiVoice(e.target.value)}>
          {[
            { id: 'Zephyr',      label: 'Zephyr — Bright' },
            { id: 'Puck',        label: 'Puck — Upbeat' },
            { id: 'Charon',      label: 'Charon — Informative' },
            { id: 'Kore',        label: 'Kore — Firm' },
            { id: 'Fenrir',      label: 'Fenrir — Excitable' },
            { id: 'Aoede',       label: 'Aoede — Breezy' },
            { id: 'Orbit',       label: 'Orbit — Authoritative' },
            { id: 'Callirrhoe',  label: 'Callirrhoe — Easy-going' },
            { id: 'Umbriel',     label: 'Umbriel — Easy-going' },
            { id: 'Algieba',     label: 'Algieba — Smooth' },
          ].map(v => <option key={v.id} value={v.id}>{v.label}</option>)}
        </select>
        <p className="muted" style={{ fontSize: 10, marginTop: 4 }}>
          Gemini Live replaces STT/TTS — the agent's system prompt becomes Gemini's persona.
          Requires GEMINI_API_KEY.
        </p>
      </div>
    )}
  </div>
  ```

- [ ] **Step 5: Verify build**

  Start the dashboard and open an agent editor. Verify: enabling TTS shows the Voice Provider dropdown. Selecting "Gemini Live" shows the Gemini voice dropdown. Selecting "Default Pipeline" hides it.

  ```bash
  npm run dashboard
  ```

  Open `http://localhost:3141/dashboard?token=<DASHBOARD_TOKEN>` → Agents tab → edit any agent → enable TTS.

- [ ] **Step 6: Commit**

  ```bash
  git add src/dashboard/v2/src/page-agents.jsx
  git commit -m "feat(gemini-live): voice provider and Gemini voice dropdowns in agent editor"
  ```

---

### Task 7: Dashboard — settings page `GEMINI_API_KEY` field

**Files:**
- Modify: `src/dashboard/v2/src/page-settings.jsx`

Add `GEMINI_API_KEY` to the Providers tab using the existing `SecretRow` + `useEnvConfig` pattern.

- [ ] **Step 1: Add `GEMINI_API_KEY` to the `KEYS` array in `ProvidersTab`**

  Find the `ProvidersTab` component. The `KEYS` array currently looks like:

  ```javascript
  const KEYS = ['ANTHROPIC_API_KEY','VOIDAI_API_KEY','VOIDAI_BASE_URL','VOIDAI_MODEL','CLAUDE_CLI_COMMAND'];
  ```

  Add `'GEMINI_API_KEY'`:

  ```javascript
  const KEYS = ['ANTHROPIC_API_KEY','VOIDAI_API_KEY','VOIDAI_BASE_URL','VOIDAI_MODEL','CLAUDE_CLI_COMMAND','GEMINI_API_KEY'];
  ```

- [ ] **Step 2: Add the `SecretRow` for Gemini**

  Inside the `ProvidersTab` return JSX, after the existing `ANTHROPIC_API_KEY` row, add:

  ```jsx
  <SecretRow envKey="GEMINI_API_KEY" label="Gemini API key" hint="GEMINI_API_KEY — required for voice_provider=gemini_live" prefix="AIza"/>
  ```

- [ ] **Step 3: Verify in browser**

  With the dashboard running, navigate to Settings → Providers tab. Verify the new Gemini API key field appears with a password input and eye toggle.

- [ ] **Step 4: Commit**

  ```bash
  git add src/dashboard/v2/src/page-settings.jsx
  git commit -m "feat(gemini-live): GEMINI_API_KEY field in settings providers tab"
  ```

---

## PHASE 2 — LiveKit Agent + Tools Execute Endpoint

---

### Task 8: `POST /api/tools/execute` endpoint

**Files:**
- Modify: `src/dashboard/routes.ts`

This endpoint is used by both the Discord path (Task 5, Step 3) and the LiveKit Python agent. It receives a tool name + args, executes via NeuroClaw's tool registry, and returns a string result within a 10s timeout.

- [ ] **Step 1: Find where to add the route**

  In `src/dashboard/routes.ts`, find the existing tools-related routes (search for `/api/tasks` or similar). Add the new endpoint nearby. The pattern follows the existing Hono route style.

- [ ] **Step 2: Add the route**

  ```typescript
  // POST /api/tools/execute — internal endpoint for out-of-process tool calls
  // (Gemini Live relay, LiveKit agent). 10s hard timeout; always returns HTTP 200
  // so the caller receives a valid function response even on timeout.
  app.post('/api/tools/execute', async (c) => {
    const body = await c.req.json<{ tool: string; args: Record<string, unknown>; agent_id?: string }>();
    const { tool, args, agent_id } = body;
    if (!tool || typeof tool !== 'string') {
      return c.json({ result: 'Error: missing tool name' });
    }

    let result = 'Error: tool not found';
    const timeoutMs = 10_000;

    try {
      // Run with a hard timeout — Gemini stalls if we don't respond
      result = await Promise.race([
        executeRegistryTool(tool, args ?? {}, agent_id),
        new Promise<string>(resolve => setTimeout(() => resolve('Tool timed out after 10s'), timeoutMs)),
      ]);
    } catch (err) {
      result = `Error: ${(err as Error).message}`;
    }

    return c.json({ result });
  });
  ```

  Then add `executeRegistryTool` as a helper above this route (or in a utility file):

  ```typescript
  async function executeRegistryTool(
    toolName: string,
    args: Record<string, unknown>,
    agentId?: string,
  ): Promise<string> {
    // Import the tool registry and find the handler
    const { getToolHandler } = await import('../tools/registry');
    const handler = getToolHandler(toolName);
    if (!handler) return `Error: unknown tool "${toolName}"`;

    const ctx = {
      agentId: agentId ?? '',
      sessionId: '',
      depth: 0,
    };
    const result = await handler(args, ctx);
    return typeof result === 'string' ? result : JSON.stringify(result);
  }
  ```

  **Note:** If `getToolHandler` doesn't exist in `registry.ts`, check how the existing `/api/chat` route dispatches tool calls and replicate that pattern. The key is getting a callable function by tool name.

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit
  ```

- [ ] **Step 4: Manual test**

  With the dashboard running:

  ```bash
  curl -X POST http://localhost:3141/api/tools/execute \
    -H "x-dashboard-token: $(grep DASHBOARD_TOKEN .env | cut -d= -f2)" \
    -H "Content-Type: application/json" \
    -d '{"tool":"list_tasks","args":{}}'
  ```

  Expected: `{"result":"..."}` — a JSON string with task list or an error message. HTTP 200 in both cases.

- [ ] **Step 5: Commit**

  ```bash
  git add src/dashboard/routes.ts
  git commit -m "feat(gemini-live): POST /api/tools/execute internal endpoint with 10s timeout"
  ```

---

### Task 9: LiveKit Python agent

**Files:**
- Create: `pydantic-agents/gemini-live-voice/requirements.txt`
- Create: `pydantic-agents/gemini-live-voice/.env.example`
- Create: `pydantic-agents/gemini-live-voice/tools.py`
- Create: `pydantic-agents/gemini-live-voice/agent.py`

- [ ] **Step 1: Create `requirements.txt`**

  ```
  livekit-agents>=0.8.0
  livekit-plugins-google>=0.1.0
  google-genai>=1.0.0
  python-dotenv>=1.0.0
  httpx>=0.27.0
  ```

- [ ] **Step 2: Create `.env.example`**

  ```
  # LiveKit
  LIVEKIT_URL=wss://your-project.livekit.cloud
  LIVEKIT_API_KEY=
  LIVEKIT_API_SECRET=
  LIVEKIT_ROOM_NAME=neuroclaw-neuro-room

  # Gemini Live
  GEMINI_API_KEY=

  # NeuroClaw agent to impersonate
  LIVEKIT_AGENT_ID=
  DASHBOARD_URL=http://localhost:3141
  DASHBOARD_TOKEN=
  ```

- [ ] **Step 3: Create `tools.py` — Python OpenAI→Gemini schema converter**

  ```python
  # Mirrors gemini-tools.ts: converts OpenAI tool definitions to Gemini FunctionDeclarations.
  from google.genai import types

  _TYPE_MAP = {
      'string':  'STRING',
      'integer': 'INTEGER',
      'number':  'NUMBER',
      'boolean': 'BOOLEAN',
      'object':  'OBJECT',
      'array':   'ARRAY',
  }


  def _convert_schema(schema: dict) -> dict:
      if not schema or not isinstance(schema, dict):
          return {'type': 'STRING'}

      if any(k in schema for k in ('$ref', 'anyOf', 'oneOf')):
          desc = schema.get('description', '')
          return {'type': 'STRING', 'description': f'{desc} (complex schema coerced to string)'.strip()}

      result = {}
      raw_type = schema.get('type')
      if raw_type and raw_type in _TYPE_MAP:
          result['type'] = _TYPE_MAP[raw_type]
      if 'description' in schema:
          result['description'] = schema['description']
      if 'enum' in schema:
          result['enum'] = schema['enum']
      if 'required' in schema:
          result['required'] = schema['required']
      if 'properties' in schema:
          result['properties'] = {k: _convert_schema(v) for k, v in schema['properties'].items()}
      if 'items' in schema:
          result['items'] = _convert_schema(schema['items'])

      return result


  def to_gemini_declarations(openai_tools: list[dict]) -> list[types.FunctionDeclaration]:
      declarations = []
      for tool in openai_tools:
          fn = tool.get('function', {})
          params = fn.get('parameters')
          declarations.append(
              types.FunctionDeclaration(
                  name=fn['name'],
                  description=fn.get('description', ''),
                  parameters=_convert_schema(params) if params else None,
              )
          )
      return declarations
  ```

- [ ] **Step 4: Create `agent.py` — LiveKit worker**

  ```python
  # LiveKit agent worker: joins neuroclaw-neuro-room and relays audio to Gemini Live.
  # The NeuroClaw agent specified by LIVEKIT_AGENT_ID provides the system prompt
  # and tool configuration; Gemini handles voice conversation in real-time.
  #
  # Run: python agent.py dev
  # Production: python agent.py start

  import os
  import asyncio
  import logging
  import httpx
  from dotenv import load_dotenv

  load_dotenv()

  from livekit.agents import AutoSubscribe, JobContext, WorkerOptions, cli, llm
  from livekit.agents.voice_assistant import VoiceAssistant
  from livekit.plugins import google as livekit_google
  from tools import to_gemini_declarations

  logger = logging.getLogger('gemini-live-voice')
  logging.basicConfig(level=logging.INFO)

  DASHBOARD_URL   = os.environ['DASHBOARD_URL']
  DASHBOARD_TOKEN = os.environ['DASHBOARD_TOKEN']
  AGENT_ID        = os.environ['LIVEKIT_AGENT_ID']
  ROOM_NAME       = os.environ.get('LIVEKIT_ROOM_NAME', 'neuroclaw-neuro-room')
  GEMINI_API_KEY  = os.environ['GEMINI_API_KEY']
  GEMINI_MODEL    = os.environ.get('GEMINI_LIVE_MODEL', 'gemini-2.0-flash-live')
  GEMINI_VOICE    = os.environ.get('GEMINI_LIVE_VOICE', 'Zephyr')
  TOOL_TIMEOUT    = 10.0  # seconds


  async def fetch_agent_config() -> dict:
      async with httpx.AsyncClient() as client:
          r = await client.get(
              f'{DASHBOARD_URL}/api/agents/{AGENT_ID}',
              headers={'x-dashboard-token': DASHBOARD_TOKEN},
              timeout=10.0,
          )
          r.raise_for_status()
          return r.json()


  async def execute_tool(tool_name: str, args: dict, agent_id: str) -> str:
      try:
          async with httpx.AsyncClient() as client:
              r = await client.post(
                  f'{DASHBOARD_URL}/api/tools/execute',
                  headers={
                      'x-dashboard-token': DASHBOARD_TOKEN,
                      'Content-Type': 'application/json',
                  },
                  json={'tool': tool_name, 'args': args, 'agent_id': agent_id},
                  timeout=TOOL_TIMEOUT,
              )
              data = r.json()
              return data.get('result', 'No result')
      except Exception as e:
          return f'Error: {e}'


  async def entrypoint(ctx: JobContext):
      logger.info('gemini-live-voice: connecting to room %s', ROOM_NAME)
      await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)

      # Fetch agent config from NeuroClaw
      agent_cfg = await fetch_agent_config()
      system_prompt    = agent_cfg.get('system_prompt') or ''
      gemini_voice     = agent_cfg.get('gemini_live_voice') or GEMINI_VOICE
      tools_enabled    = bool(agent_cfg.get('gemini_tools_enabled', 1))
      openai_tools     = agent_cfg.get('tools') or []  # NeuroClaw returns tool defs if available

      # Convert tools to Gemini FunctionDeclarations
      function_declarations = to_gemini_declarations(openai_tools) if tools_enabled else []

      # Build Gemini Live model
      # ⚠️ Verify livekit-plugins-google API against current docs
      model = livekit_google.LLM.with_gemini(
          model=GEMINI_MODEL,
          api_key=GEMINI_API_KEY,
          voice=gemini_voice,
      )

      # Wire up tool calling: intercept Gemini function calls and dispatch to NeuroClaw
      async def on_function_call(fn_call):
          result = await execute_tool(fn_call.name, fn_call.arguments, AGENT_ID)
          return result

      assistant = VoiceAssistant(
          vad=ctx.proc.userdata.get('vad'),
          stt=None,          # Gemini Live handles STT natively
          llm=model,
          tts=None,          # Gemini Live handles TTS natively
          chat_ctx=llm.ChatContext().append(
              role='system', text=system_prompt
          ),
          fnc_ctx=llm.FunctionContext(
              functions={d.name: on_function_call for d in function_declarations}
          ) if function_declarations else None,
      )

      assistant.start(ctx.room)
      logger.info('gemini-live-voice: assistant started in room %s for agent %s', ROOM_NAME, AGENT_ID)
      await asyncio.sleep(float('inf'))


  if __name__ == '__main__':
      cli.run_app(WorkerOptions(entrypoint_fnc=entrypoint))
  ```

  > ⚠️ **Note:** The `livekit-agents` + `livekit-plugins-google` API for Gemini Live integration may differ from above. Verify `LLM.with_gemini()` signature and `VoiceAssistant` constructor against the current `livekit-agents` docs before running. The architecture (entrypoint → fetch agent config → build model → start assistant) is correct.

- [ ] **Step 5: Test the Python files parse correctly**

  ```bash
  cd /home/neuroclaw-v1/pydantic-agents/gemini-live-voice
  pip install livekit-agents livekit-plugins-google google-genai python-dotenv httpx
  python -c "import tools; import agent; print('OK')"
  ```

  Expected: `OK` (no import errors).

- [ ] **Step 6: Commit**

  ```bash
  git add pydantic-agents/gemini-live-voice/
  git commit -m "feat(gemini-live): LiveKit Python agent worker with Gemini Live relay"
  ```

---

## End-to-End Smoke Test

After both phases are complete:

**Discord voice test:**
1. Set `GEMINI_API_KEY` in `.env`
2. In the dashboard, edit an agent → enable TTS → set Voice Provider to "Gemini Live" → pick a voice → save
3. Route a Discord voice channel to that agent
4. Join the voice channel — bot should join
5. Speak — within ~500ms (no STT round trip), Gemini should respond in voice
6. Interrupt Gemini mid-response — it should stop immediately (barge-in)
7. Leave the channel — bot disconnects

**Tools test:**
```bash
curl -X POST http://localhost:3141/api/tools/execute \
  -H "x-dashboard-token: $(grep DASHBOARD_TOKEN .env | cut -d= -f2)" \
  -H "Content-Type: application/json" \
  -d '{"tool":"list_tasks","args":{"status":"todo"}}'
```
Expected: `{"result":"..."}` with task list, HTTP 200.

**LiveKit test:**
1. Copy `.env.example` to `.env` in `pydantic-agents/gemini-live-voice/`
2. Fill in `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `GEMINI_API_KEY`, `LIVEKIT_AGENT_ID`, `DASHBOARD_TOKEN`
3. `python agent.py dev`
4. Join `neuroclaw-neuro-room` with a LiveKit client
5. Speak — Gemini should respond in audio in the room

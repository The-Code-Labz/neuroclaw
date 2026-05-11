# Gemini Live Voice Integration

**Date:** 2026-05-11
**Status:** Approved

## Overview

Add Gemini Live API as an optional voice provider for Discord voice channels and LiveKit rooms. When an agent is configured with `voice_provider = 'gemini_live'`, the existing STT→agent→TTS pipeline is replaced by a single persistent Gemini Live WebSocket session. This eliminates the 3-step latency and enables natural, interrupt-driven conversation.

The agent's `system_prompt` becomes Gemini's session instruction (persona), and NeuroClaw tools are registered as Gemini function declarations so Gemini can call them mid-conversation without breaking the audio stream.

---

## Architecture

```
Discord voice channel                    LiveKit room
       │                                      │
  Opus audio                            WebRTC audio
       │                                      │
src/integrations/discord-voice-gemini.ts   pydantic-agents/gemini-live-voice/agent.py
  (Node.js, @google/genai)               (Python, livekit-agents)
       │                                      │
       └──────────────┬───────────────────────┘
                      │
              Gemini Live API
              (gemini-2.0-flash-live)
                      │
           Agent system_prompt → session system instruction
           NeuroClaw tools → Gemini function declarations
           Function call → NeuroClaw tool execution → function response
```

Both integration points share the same session configuration: agent persona via `system_prompt`, voice selection via `gemini_live_voice`, and tool access via `gemini_tools_enabled`. The existing pipeline (`voice_provider = 'default'`) is unchanged.

---

## Section 1 — Discord Voice Pipeline

### New file: `src/integrations/discord-voice-gemini.ts`

Sits alongside the existing `discord-voice.ts`. The existing `VoiceSession` class and pipeline are untouched. `discord-voice.ts` checks `agent.voice_provider` when a session is created:

- `'default'` → existing `VoiceSession` (STT→agent→TTS)
- `'gemini_live'` → new `GeminiLiveVoiceSession`

### Session lifecycle

1. User joins a routed voice channel
2. `discord-voice.ts` fetches agent row, checks `voice_provider`
3. If `'gemini_live'`: creates `GeminiLiveVoiceSession`
4. Opens Gemini Live WebSocket session via `@google/genai` Node.js SDK with:
   - `systemInstruction`: agent's `system_prompt`
   - `responseModalities`: `["AUDIO"]`
   - `speechConfig`: `PrebuiltVoiceConfig(voice_name = agent.gemini_live_voice)`
   - `tools`: NeuroClaw function declarations (see Section 2)
5. Subscribes to all users' audio streams simultaneously
6. On last user leave: closes Gemini session, bot disconnects

### Audio pipeline

```
Discord Opus (48kHz, 20ms frames)
  → @discordjs/opus decode → Int16 PCM at 48kHz
  → downsample to 16kHz (drop 2 of every 3 samples, integer ratio)
  → send as binary to Gemini Live session (audio/pcm;rate=16000)

Gemini Live response (PCM 24kHz)
  → upsample to 48kHz
  → @discordjs/opus encode
  → Discord AudioPlayer (same playback queue as current implementation)
```

### Turn-taking

Gemini Live handles barge-in and interruption natively. The `EndBehaviorType.AfterSilence` subscriber pattern from the existing pipeline is not used in `GeminiLiveVoiceSession`. Gemini stops speaking when it detects user audio.

### Multi-user

All users in the channel feed into one shared Gemini session per channel. Per-user voice preferences (`discord_voice_prefs`) still apply — users who have opted out do not have their audio forwarded to Gemini.

---

## Section 2 — NeuroClaw Tools → Gemini Function Calling

### Mechanism

When the Gemini Live session emits a `ToolCall` event, the relay:
1. Matches the function name to a NeuroClaw tool in the registry
2. Executes it in-process via the existing `buildTools()` / registry path
3. Returns a `ToolResponse` to the Gemini session
4. Gemini incorporates the result and continues speaking

No new tool logic is needed. The Gemini relay reuses the same execution path the LLM uses.

### Exposed tools (default set)

- `create_task`, `update_task`, `list_tasks`
- `search_knowledge_base` (Archon RAG)
- `spawn_agent` (only if `SPAWN_AGENTS_ENABLED=true`)
- `send_discord_message`
- Any additional tools already in the agent's NeuroClaw tool list

### Per-agent control

New `gemini_tools_enabled` boolean column on `agents` (default `true`). Set to `false` for a pure-conversation agent with no tool access.

---

## Section 3 — LiveKit Python Agent

### New worker: `pydantic-agents/gemini-live-voice/agent.py`

Uses the `livekit-agents` Python framework. Follows the existing pydantic-agents pattern but runs as a persistent room participant rather than a FastMCP HTTP server.

### Startup sequence

1. Worker reads `LIVEKIT_AGENT_ID` from env
2. Calls `GET /api/agents/:id?token=DASHBOARD_TOKEN` to fetch agent's `system_prompt`, `gemini_live_voice`, and `gemini_tools_enabled`
3. Joins `neuroclaw-neuro-room` (or `LIVEKIT_ROOM_NAME` env override)
4. Subscribes to all participant audio tracks

### Audio relay

```
LiveKit participant audio track (WebRTC)
  → livekit-agents AudioStream
  → resample to 16kHz PCM
  → Gemini Live session

Gemini Live response (PCM 24kHz)
  → resample to 48kHz
  → published back as AudioSource track in the room
```

### Tool calling

Same function set as the Discord path. Worker makes HTTP calls to `POST /api/tools/execute` (new internal endpoint, token-protected) rather than calling in-process.

### Running

```bash
cd pydantic-agents/gemini-live-voice
pip install livekit-agents google-genai python-dotenv
python agent.py
```

The worker appears as a participant in the LiveKit room. The dashboard's Neuro Room panel shows it in the participant list when connected.

---

## Section 4 — Configuration & Schema

### Database migrations

```sql
-- Voice provider selection per agent
ALTER TABLE agents ADD COLUMN voice_provider TEXT DEFAULT 'default';
-- 'default' = existing STT→agent→TTS pipeline (no change)
-- 'gemini_live' = Gemini Live session path

-- Gemini voice selection per agent
ALTER TABLE agents ADD COLUMN gemini_live_voice TEXT DEFAULT 'Zephyr';

-- Tool access control for Gemini sessions
ALTER TABLE agents ADD COLUMN gemini_tools_enabled INTEGER DEFAULT 1;
```

Added to `runMigrations()` in `src/db.ts` via try/catch (existing pattern).

### New environment variables

```
# Gemini Live (required for gemini_live voice provider)
GEMINI_API_KEY=
GEMINI_LIVE_MODEL=gemini-2.0-flash-live
GEMINI_LIVE_VOICE=Zephyr               # system-wide default voice

# LiveKit agent worker
LIVEKIT_AGENT_ID=                      # NeuroClaw agent ID to impersonate
```

Added to `.env.example`.

### Available Gemini voices

| Voice | Character |
|-------|-----------|
| Zephyr | Bright |
| Puck | Upbeat |
| Charon | Informative |
| Kore | Firm |
| Fenrir | Excitable |
| Aoede | Breezy |
| Orbit | Authoritative |
| Callirrhoe | Easy-going |
| Umbriel | Easy-going |
| Algieba | Smooth |

### Dashboard UI changes

**Agent edit panel:**
- New `Voice Provider` dropdown: `Default Pipeline` / `Gemini Live`
- When `Gemini Live` is selected: show `Gemini Voice` dropdown (populated from the voice table above), replacing the existing TTS voice dropdown
- Both fields only visible when agent has `tts_enabled = 1`

**Settings page:**
- New `GEMINI_API_KEY` field alongside existing provider keys (VOIDAI, ElevenLabs, Deepgram)

### No breaking changes

All existing Discord voice channels and LiveKit config continue working as today. `voice_provider` defaults to `'default'` for all existing agents.

---

## Dependencies

| Integration | New dependency |
|-------------|---------------|
| Discord (Node.js) | `@google/genai` (Google GenAI Node.js SDK) |
| LiveKit (Python) | `livekit-agents`, `google-genai` |

---

## Error handling

| Failure | Behavior |
|---------|----------|
| `GEMINI_API_KEY` not set | `GeminiLiveVoiceSession` creation fails, logs error, falls back to `'default'` pipeline |
| Gemini session drops mid-conversation | Auto-reconnect once (same as existing voice reconnect logic); on second failure destroy session and post text to first routed text channel |
| Tool call execution error | Return error string as function response; Gemini acknowledges and continues |
| LiveKit worker loses room connection | livekit-agents framework handles automatic reconnect |

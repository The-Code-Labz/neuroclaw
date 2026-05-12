# Gemini Live Voice Integration

**Date:** 2026-05-11
**Status:** Approved (rev 2 — post-review)

## Overview

Add Gemini Live API as an optional voice provider for Discord voice channels and LiveKit rooms. When an agent is configured with `voice_provider = 'gemini_live'`, the existing STT→agent→TTS pipeline is replaced by a single persistent Gemini Live WebSocket session. This eliminates the 3-step latency and enables natural, interrupt-driven conversation.

The agent's `system_prompt` becomes Gemini's session instruction (persona), and NeuroClaw tools are registered as Gemini function declarations so Gemini can call them mid-conversation without breaking the audio stream.

> **Note:** Verify `gemini-2.0-flash-live` against current Google API reference before shipping — Google's live model naming has been in flux.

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
5. Subscribes to all users' audio streams simultaneously (opt-out check happens here — see Multi-user mixing)
6. Starts idle timeout watchdog (see Idle session timeout)
7. On last user leave: closes Gemini session, bot disconnects

### Audio pipeline

Discord streams are **stereo Opus at 48kHz**. Gemini Live expects **mono PCM at 16kHz**. All three conversion steps are mandatory.

```
Discord Opus (48kHz, stereo, 20ms frames)
  → @discordjs/opus decode → Int16 PCM at 48kHz, 2-channel

  [1] DOWNMIX: average(L, R) → mono Int16 PCM at 48kHz
      sample[i] = (left[i] + right[i]) >> 1

  [2] RESAMPLE 48kHz → 16kHz (3:1 ratio)
      Use node-resample or a libsamplerate Node.js binding.
      Apply 8kHz anti-alias low-pass filter before decimation.
      Simple sample dropping is NOT acceptable — causes aliasing.

  → mono Int16 PCM at 16kHz → Gemini Live (audio/pcm;rate=16000)

Gemini Live response (PCM 24kHz mono)

  [3] RESAMPLE 24kHz → 48kHz (1:2 ratio)
      Use same resampler library with reconstruction filter.
      Zero-insertion without filtering will sound thin.

  → mono Int16 PCM at 48kHz → @discordjs/opus encode → AudioPlayer
```

**Resampler dependency:** Add `node-resample` (or `@alexanderolsen/libsamplerate-js`) to `package.json`. One shared resampler instance per session direction.

### Multi-user audio mixing

`discordjs/voice` delivers N independent per-user audio streams. These must be mixed into a single mono stream before forwarding to Gemini.

**Opt-out check first:** Before subscribing to a user's stream, check `discord_voice_prefs` for that (botId, userId) pair. Users who have opted out are never subscribed — their audio is never decoded or mixed.

**Per-frame PCM mixer (runs in the audio receive loop):**

```
For each 20ms frame tick:
  1. Collect decoded mono 16kHz buffers from all opted-in active users
  2. For each sample index i:
       mixed[i] = sum of user_buffers[u][i] for all active users u
  3. Clipping guard: clamp mixed[i] to Int16 range [-32768, 32767]
  4. Forward mixed buffer to Gemini Live session
```

If no users have audio in a given frame, send silence (zero-filled buffer) to keep the stream alive and maintain Gemini's activity detection.

### Turn-taking and barge-in

Gemini Live handles interruption detection natively. When Gemini signals an interruption:

1. Receive `interrupted` event from the Gemini session
2. **Flush the Discord AudioPlayer queue immediately** — call `player.stop()` and drain any queued resources. Without this, buffered audio plays for 0.5–2 seconds after the interrupt signal, breaking the barge-in experience.
3. Resume receive mode; Gemini switches back to listening

### Idle session timeout

Gemini Live is billed per minute. An open session with muted or absent users incurs ongoing cost.

- Track `lastAudioAt` timestamp — updated on every non-silent frame forwarded to Gemini
- Watchdog checks every 30s: if `now - lastAudioAt > GEMINI_LIVE_IDLE_TIMEOUT_MS`, close the session gracefully and post a text notification to the first routed text channel
- On next user utterance, a new session is opened automatically
- New env var: `GEMINI_LIVE_IDLE_TIMEOUT_MINUTES=5` (default 5 minutes)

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

### Function declaration conversion

NeuroClaw tools use OpenAI-compatible JSON Schema. Gemini's `FunctionDeclaration` format diverges on several keywords. A shared conversion layer is required.

**Ownership:**
- Discord path: `src/integrations/gemini-tools.ts` — `toGeminiFunctionDeclarations(tools: NeuroclawTool[]): FunctionDeclaration[]`
- LiveKit path: `pydantic-agents/gemini-live-voice/tools.py` — `to_gemini_declarations(tools: list[dict]) -> list[FunctionDeclaration]`

**Conversion rules:**

| OpenAI / JSON Schema | Gemini FunctionDeclaration |
|----------------------|---------------------------|
| `type: "string"` | `type: STRING` |
| `type: "integer"` | `type: INTEGER` |
| `type: "number"` | `type: NUMBER` |
| `type: "boolean"` | `type: BOOLEAN` |
| `type: "object"` | `type: OBJECT` |
| `type: "array"` | `type: ARRAY` |
| `enum` | `enum` (supported) |
| `required` | `required` (supported) |
| `$ref`, `anyOf`, `oneOf` | coerce to `type: STRING`; append schema note to `description` |
| `additionalProperties` | drop (unsupported) |
| `default` | drop (unsupported) |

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

Same conversion steps as Discord (stereo→mono, resample with filters) — handled by livekit-agents' built-in audio pipeline utilities.

```
LiveKit participant audio track (WebRTC, stereo, 48kHz)
  → livekit-agents AudioStream
  → downmix stereo → mono
  → resample 48kHz → 16kHz (with anti-alias filter)
  → Gemini Live session (audio/pcm;rate=16000)

Gemini Live response (PCM 24kHz mono)
  → resample 24kHz → 48kHz (with reconstruction filter)
  → published back as AudioSource track in the room
```

### Tool calling via POST /api/tools/execute

The LiveKit Python worker calls back into NeuroClaw for tool execution via HTTP.

**Request:**
```http
POST /api/tools/execute
x-dashboard-token: <DASHBOARD_TOKEN>
Content-Type: application/json

{
  "tool": "create_task",
  "args": { "title": "...", "description": "..." },
  "agent_id": "<LIVEKIT_AGENT_ID>"
}
```

**Response (success):**
```json
{ "result": "Task created: task-abc123" }
```

**Response (error):**
```json
{ "error": "Tool not found", "result": "Error: Tool not found" }
```

**Timeout:** 10 seconds hard limit. If the tool call exceeds 10s, the endpoint returns `{ "result": "Tool timed out after 10s" }` with HTTP 200 (so Gemini receives a valid function response and continues rather than stalling). Log the timeout to hive mind as `gemini_live_tool_timeout`.

**Auth:** `x-dashboard-token` header, same token as all other `/api/*` routes. The Python worker reads `DASHBOARD_TOKEN` from env.

### Running

```bash
cd pydantic-agents/gemini-live-voice
pip install livekit-agents google-genai python-dotenv
python agent.py
```

The worker appears as a participant in the LiveKit room. The dashboard's Neuro Room panel shows it in the participant list when connected.

> **Scaling note:** One worker process = one agent persona in the room. Running multiple concurrent Gemini Live voice personas in the same LiveKit room requires multiple worker processes, one per agent.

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
GEMINI_LIVE_MODEL=gemini-2.0-flash-live    # verify name against current API docs before shipping
GEMINI_LIVE_VOICE=Zephyr                   # system-wide default voice
GEMINI_LIVE_IDLE_TIMEOUT_MINUTES=5         # close idle sessions after N minutes of silence

# LiveKit agent worker
LIVEKIT_AGENT_ID=                          # NeuroClaw agent ID to impersonate
DASHBOARD_TOKEN=                           # copied from main .env for tool execute calls
```

Added to `.env.example`.

### Available Gemini voices

> **Note:** Verify all voice descriptions against Google's official documentation before shipping. `Callirrhoe` and `Umbriel` may share the same description — confirm this is accurate.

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
| Discord (Node.js) | `@google/genai`, `node-resample` (or `@alexanderolsen/libsamplerate-js`) |
| LiveKit (Python) | `livekit-agents`, `google-genai` |

---

## Error handling

| Failure | Behavior |
|---------|----------|
| `GEMINI_API_KEY` not set | `GeminiLiveVoiceSession` creation fails, logs error, falls back to `'default'` pipeline |
| Gemini session drops mid-conversation | Auto-reconnect once; on reconnect inject compressed conversation summary into `systemInstruction` if available (see Known Limitations). On second failure: destroy session, post text to first routed text channel |
| Barge-in / interruption event | Flush AudioPlayer queue immediately (`player.stop()` + drain), then resume receive mode |
| Tool call execution error | Return error string as function response; Gemini acknowledges and continues |
| Tool call timeout (LiveKit path) | Return `{ "result": "Tool timed out after 10s" }` with HTTP 200; log to hive mind |
| Idle timeout reached | Close session gracefully; post text notification to first routed text channel; reopen on next utterance |
| LiveKit worker loses room connection | livekit-agents framework handles automatic reconnect |

---

## Known Limitations

**Context loss on reconnect:** Gemini Live sessions are stateless — a new session starts with no memory of the prior conversation. Mid-conversation reconnect produces a hard context reset. Mitigation: on reconnect, attempt to inject a compressed summary of the last N turns into `systemInstruction`. This is optional and not required for v1.

**One worker = one persona (LiveKit):** Each Python worker process joins the LiveKit room as a single agent persona. Multiple concurrent Gemini Live voice personas in the same room require multiple worker processes.

**Model name instability:** `gemini-2.0-flash-live` is the current model identifier but Google has renamed live models several times. Verify the name against the current API reference before shipping and consider making it runtime-configurable via `GEMINI_LIVE_MODEL`.

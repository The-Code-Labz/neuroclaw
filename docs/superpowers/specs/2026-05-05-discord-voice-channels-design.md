# Discord Voice Channel Support

**Date:** 2026-05-05
**Status:** Approved

## Summary

Add bidirectional voice channel support to NeuroClaw's Discord bot integration. Bots auto-join voice channels that have a configured route, listen to each user independently, transcribe their speech via Whisper, forward to the assigned agent, and speak the response back via TTS — all within the voice channel.

## Architecture

`discord-bot.ts` handles the `voiceStateUpdate` gateway event. When a non-bot member joins a voice channel it looks up that channel in `discord_channel_routes`. If a route exists and the bot's `voice_channel_enabled` flag is set, it creates a `VoiceSession` and stores it in a `Map<\`${botId}::${guildId}\`, VoiceSession>`. When the last non-bot user leaves, the session is destroyed and the bot disconnects.

All voice-specific logic lives in a new file: `src/integrations/discord-voice.ts`. `discord-bot.ts` imports it and calls two surface methods: `handleVoiceStateUpdate()` and `destroyBotSessions()` (called on bot shutdown).

## VoiceSession Class (`src/integrations/discord-voice.ts`)

```typescript
class VoiceSession {
  botId: string
  guildId: string
  channelId: string
  agentId: string
  connection: VoiceConnection
  player: AudioPlayer
  activeUsers: Set<string>           // non-bot Discord user IDs currently in channel
  userQueues: Map<string, Promise<void>>  // per-user serial response queue
}
```

**Methods:**
- `join()` — connect to the voice channel, configure the receiver, subscribe to existing members
- `leave()` — destroy the connection, flush queues, remove from the session map
- `onUserJoin(userId)` — subscribe to their audio stream via `receiver.subscribe()`
- `onUserLeave(userId)` — remove from `activeUsers`; call `leave()` if set is now empty
- `handleUtterance(userId, wavBuffer)` — transcribe → chatStream → TTS → play; queued per-user so responses never overlap

## Audio Pipeline

```
User speaks in voice channel
  → Discord gateway delivers Opus RTP packets
  → @discordjs/voice receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: VOICE_SILENCE_THRESHOLD_MS } })
  → Opus packets collected until silence timeout or VOICE_MAX_UTTERANCE_SEC hard cut
  → Decode Opus → PCM → WAV buffer (via prism-media / ffmpeg-static)
  → src/audio/transcribe.ts (Whisper)
  → chatStream() keyed to session "discord-voice::{botId}::{userId}"
  → Agent response text
  → src/audio/tts.ts → MP3 buffer
  → createAudioResource(Readable.from(mp3Buffer)) → AudioPlayer
  → Bot speaks in voice channel
```

Per-user session key `"discord-voice::{botId}::{userId}"` isolates each user's conversation history from their text-channel history and from other users in the same voice channel.

## Routing

Voice channels reuse the existing `discord_channel_routes` table unchanged. No new tables. The bot distinguishes voice from text channels at runtime:

```typescript
if (channel.type === ChannelType.GuildVoice && route exists) → VoiceSession
if (channel.type === ChannelType.GuildText)                  → existing text handler
```

Admins configure voice channel routes in the same dashboard UI as text channel routes — same form, same table, one place.

## DB Migration

One additive migration:

```sql
ALTER TABLE discord_bots ADD COLUMN voice_channel_enabled INTEGER DEFAULT 1
```

Defaults to `1` (enabled) so existing bots gain voice capability without any manual change. Set to `0` to disable voice joining for a specific bot.

## New Packages

```
@discordjs/voice    — voice connection, AudioPlayer, AudioReceiver
@discordjs/opus     — Opus encode/decode
sodium-native       — voice packet encryption (required by @discordjs/voice)
prism-media         — Opus stream decoding (peer dep of @discordjs/voice)
```

`ffmpeg-static` is already installed and covers PCM transcoding.

## Environment Variables

| Variable | Default | Notes |
|---|---|---|
| `VOICE_SILENCE_THRESHOLD_MS` | `500` | Silence duration (ms) that marks end of utterance |
| `VOICE_MAX_UTTERANCE_SEC` | `30` | Hard recording cut-off to prevent runaway capture |

Both read via `src/config.ts` getter pattern (no cached values).

## Error Handling

| Failure | Behavior |
|---|---|
| Voice connection drops (`Disconnected` state) | Auto-rejoin once; if that fails, destroy session and remove from map |
| Transcription error | Log warning, skip utterance, session continues |
| TTS error | Log warning; fall back to posting agent text reply as a message in the first `GuildText` channel route found for that `botId` in `discord_channel_routes` (if one exists) |
| Bot kicked from voice channel | `voiceStateUpdate` fires for the bot — `onUserLeave(botId)` detects it and calls `leave()` cleanly |
| Opus decode error | Discard packet, continue — partial Opus is expected and normal |
| `voice_channel_enabled = 0` on bot row | Skip `VoiceSession` creation entirely, no join |

## Discord Gateway Intents Required

The bot client must add `GatewayIntentBits.GuildVoiceStates` to its intents array. This is the only change to the existing client configuration.

## Files Changed

| File | Change |
|---|---|
| `src/integrations/discord-voice.ts` | **New** — `VoiceSession` class, `handleVoiceStateUpdate()`, `destroyBotSessions()` |
| `src/integrations/discord-bot.ts` | Add `GuildVoiceStates` intent, wire `voiceStateUpdate` event to `handleVoiceStateUpdate()`, call `destroyBotSessions()` on shutdown |
| `src/db.ts` | Add `voice_channel_enabled` migration |
| `src/config.ts` | Add `VOICE_SILENCE_THRESHOLD_MS`, `VOICE_MAX_UTTERANCE_SEC` getters |
| `package.json` | Add `@discordjs/voice`, `@discordjs/opus`, `sodium-native`, `prism-media` |
| `.env.example` | Document new env vars |

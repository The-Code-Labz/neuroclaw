# Discord Bot Live Log Panel

**Date:** 2026-05-06  
**Scope:** `src/dashboard/v2/src/page-channels.jsx` only — no backend changes required.

---

## Problem

The Channels page shows bot status and routes but provides no visibility into what a bot is actually doing at runtime. Diagnosing misfires, latency, TTS failures, or routing issues requires switching to the global Logs page and manually grepping for a botId.

## Solution

Add a per-bot collapsible live log panel directly inside each bot card. Clicking "Logs ▼" opens a compact terminal stream filtered to that specific bot's events.

---

## Architecture

### Data sources

Both endpoints already exist — no backend work needed.

| Endpoint | Purpose |
|---|---|
| `GET /api/logs/tail?limit=500` | Seed history on open. Returns `ParsedLogLine[]`. Filter client-side: `src === 'discord-bot'` and `msg.includes(bot.id)`. Keep last 50 matches. |
| `GET /api/logs/stream` (SSE) | Live stream. Same filter applied to each incoming `line` event. |

### Filter logic

The logger emits structured lines:
```json
{ "t": "5/6/2026, 6:42:01 PM", "lvl": "INFO", "src": "discord-bot", "msg": "discord-bot: ready {\"botId\":\"abc123\",...}" }
```

Per-bot filter: `line.src === 'discord-bot' && line.msg.includes(bot.id)`

This catches all events the Discord bot integration logs — ready, message in, reply sent, TTS, errors, guild sync, voice, etc.

### SSE lifecycle

One `EventSource` per open bot panel. Opens on toggle-on, closes on toggle-off and on component unmount. No shared connection needed (local server, low bot count).

---

## Component Design

### New state in `Channels`

```jsx
const [logsOpen,  setLogsOpen]  = React.useState({});  // bot_id → bool
```

### New `BotLogPanel` component (defined in page-channels.jsx)

Props: `botId`, `botName`

Internal state:
- `lines` — `ParsedLogLine[]`, max 300, trimmed from front
- `paused` — bool
- `bufLen` — count of buffered lines when paused (display only)

Refs:
- `pausedRef` — mirror of `paused` accessible inside SSE callback without closure stale issue
- `bufRef` — `ParsedLogLine[]` buffer accumulated while paused
- `bottomRef` — scroll anchor

**On mount:**
1. Fetch `/api/logs/tail?limit=500`, filter for this bot, seed `lines` with last 50 matches.
2. Open `EventSource('/api/logs/stream')`. On each `line` event: apply bot filter; if paused push to `bufRef`, else append to `lines` (capped at 300).

**On unmount:** Close `EventSource`.

**Auto-scroll:** `useEffect` on `[lines, paused]` — scroll `bottomRef` into view when not paused.

### Layout

The "Logs ▼" / "Logs ▲" button is added to the existing bot header action row, independent of the Routes toggle.

The panel renders below the bot header (before the routes section if routes are also expanded):

```
┌──────────────────────────────────────────────────────────┐
│ $ tail · <BotName>        ● LIVE        [⏸ Pause] [Clear]│
├──────────────────────────────────────────────────────────┤
│ 18:42:01  INFO   ready · 12 guilds                       │
│ 18:42:08  INFO   msg from @User → @Alfred                │
│ 18:42:09  INFO   reply sent · 312ms                      │
│ 18:42:15  WARN   tts failed · botId abc123               │
│ ▌                                                        │
└──────────────────────────────────────────────────────────┘
```

**Columns:** `timestamp` (muted) · `level` (colored) · `message`  
Drop the `src` column — it's always `discord-bot` in this context.

**Level colors** (match existing Logs page):
- `ERROR` → `var(--danger)`
- `WARN`  → `var(--amber)`
- `INFO`  → `var(--neon-2)`
- `DEBUG` → `var(--muted)`

**Dimensions:** max-height `200px`, overflow auto, background `rgba(0,4,12,0.7)`.

**Pause/resume:** same pattern as `page-logs.jsx` — toggle `pausedRef`, flush `bufRef` on resume.

**Clear:** sets `lines` to `[]`, empties `bufRef`.

---

## States

| State | Display |
|---|---|
| No lines yet, loading | `// loading...` in muted mono |
| No matching lines in tail | `// no recent events for this bot` |
| Paused | Header shows `PAUSED · N buffered` amber tag instead of `● LIVE` green tag |
| Bot disabled / not ready | Panel still works — shows historical lines, live stream will be quiet |

---

## Out of scope

- Level filter chips inside the bot panel (use the global Logs page for deep filtering)
- Per-bot SSE endpoint on the backend
- Persisting log panel open/close state across page navigations

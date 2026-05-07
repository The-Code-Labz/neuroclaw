# Slash Command Library — Design Spec

**Date:** 2026-05-07
**Status:** Approved

## Summary

Add a complete, discoverable slash command library to NeuroClaw. Typing `/` in the dashboard shows a unified autocomplete popup (built-in commands + skills, sectioned and filterable). Discord gets native slash commands registered via the Discord API so the built-in `/` UI appears there too. A text-based dispatch path remains active on all surfaces for backward compatibility.

---

## Architecture

`slash-registry.ts` is the single source of truth. Every consumer reads from it:

```
slash-registry.ts  ←  single source of truth
       │
       ├──▶  GET /api/commands  (new endpoint)
       │           └──▶  dashboard autocomplete popup
       │
       ├──▶  Discord: client.application.commands.set()  (on ready)
       │           └──▶  interactionCreate handler  → dispatchSlash()
       │
       └──▶  dispatchSlash()  (existing, all surfaces)
```

No separate catalog file. The registry Map is the catalog.

---

## Registry Changes (`src/system/slash-registry.ts`)

### Updated `SlashCommand` interface

```ts
interface SlashCommand {
  description: string           // ≤ 100 chars (Discord limit)
  surfaces?: Surface[]          // if set, command only active on these surfaces
  handler: (ctx: SlashContext, args: string) => Promise<void>
}

type Surface = 'cli' | 'dashboard' | 'discord'
```

### `dispatchSlash()` change

Before calling a handler, check: if `cmd.surfaces` is set and does not include `ctx.surface`, skip (return `false`).

### New builtins

| Command | Surfaces | Description | Handler behavior |
|---|---|---|---|
| `/stop` | all | Stop the active stream | Already exists — no change |
| `/clear` | all | Clear chat history for this session | Calls existing `clearHistory(sessionId)` from `alfred.ts` — clears both OpenAI and Anthropic history maps for all agents in the session |
| `/agent [name]` | dashboard only | Switch the active agent | Finds agent by name in DB; replies with agent ID + confirmation |
| `/status` | all | Show system status | Queries DB for active agent count + session message count; formats reply |
| `/help` | all | List all available commands | Iterates `builtins` Map, formats `name — description` list |

---

## New API Endpoint

**`GET /api/commands`** (token-protected, added to `src/dashboard/routes.ts`)

Response:
```json
[
  { "name": "stop", "description": "Stop the active stream" },
  { "name": "clear", "description": "Clear chat history for this session" },
  { "name": "agent", "description": "Switch the active agent" },
  { "name": "help",  "description": "List all available commands" },
  { "name": "status","description": "Show system status" }
]
```

Filters to commands where `surfaces` includes `'dashboard'` or `surfaces` is undefined.

---

## Dashboard Autocomplete (`src/dashboard/v2/src/page-chat.jsx`)

### Data loading

On page load, fetch `GET /api/commands` and store result alongside the existing `window.NC_DATA.SKILLS`.

### Popup layout (Option A — unified, sectioned)

When input starts with `/`:

```
┌─────────────────────────────────────────────┐
│ COMMANDS                                    │
│  /stop    Stop the active stream    built-in│
│  /clear   Clear chat history        built-in│
│  /help    List all commands         built-in│
│  /status  Show system status        built-in│
│  /agent   Switch active agent       built-in│
├─────────────────────────────────────────────│
│ SKILLS                                      │
│  /brainstorm  Explore ideas before …  skill │
│  /debug       Systematic bug invest…  skill │
│ …                                           │
│  ↑↓ navigate · Tab/Enter select · Esc close │
└─────────────────────────────────────────────┘
```

### Filtering

As the user types (e.g. `/st`), both sections narrow to prefix/substring matches. Empty sections are hidden entirely.

### Keyboard

`↑↓` navigates across both sections. `Tab`/`Enter` accepts highlighted item. `Esc` closes. Identical to existing skill autocomplete behavior.

### `/stop` special-case

`/stop` is registered in the registry (so it appears in autocomplete and `/help`) but retains its special-case handling in `send()`. The dashboard needs to call `abortRef.current?.abort()` to kill the in-flight client-side fetch — routing it through the normal SSE stream would mean sending a new stream request just to stop the previous one. The `send()` block stays: abort client fetch + POST `/api/chat/stop`. On CLI and Discord, `/stop` goes through the normal dispatch path (no client-side abort needed).

---

## Discord Native Slash Commands (`src/integrations/discord-bot.ts`)

### Registration (on ready)

Inside `client.once('ready', ...)`, after bot is online:

```ts
const catalog = Array.from(builtins.entries())
  .filter(([, cmd]) => !cmd.surfaces || cmd.surfaces.includes('discord'))
  .map(([name, cmd]) => ({
    name,
    description: cmd.description.slice(0, 100),
  }));
await client.application.commands.set(catalog);
```

Truncates descriptions to 100 chars with a `console.warn` if over limit.

### Interaction handler

```ts
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const ctx: SlashContext = {
    sessionId: interaction.user.id,
    surface: 'discord',
    reply: async (text) => interaction.reply({ content: text, ephemeral: true }),
  };
  await dispatchSlash('/' + interaction.commandName + ' ' + (interaction.options.getString('args') ?? ''), ctx);
});
```

Replies are ephemeral (only visible to the invoking user) to keep channels clean.

### Text dispatch

The existing `dispatchSlash()` call in the message handler is untouched. Users who type `/stop` as plain text continue to work.

---

## Error Handling

- `/agent [name]` with an unknown name: replies "No agent found named '[name]'."
- `/agent` with no args: replies "Usage: /agent [name]"
- Discord registration failure (network/API error): logged with `console.error`, bot continues without native commands
- `/api/commands` fetch failure in dashboard: autocomplete degrades to skills-only (no error shown to user)

---

## Out of Scope

- CLI autocomplete (readline doesn't support interactive popups)
- Discord slash command options/subcommands (flat commands only)
- Persisting command history or usage analytics

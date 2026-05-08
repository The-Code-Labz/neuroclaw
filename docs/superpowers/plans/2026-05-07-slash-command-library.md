# Slash Command Library Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a complete, discoverable slash command library — `/stop`, `/clear`, `/status`, `/help`, `/agent` — with unified autocomplete in the dashboard and native slash commands in Discord.

**Architecture:** `slash-registry.ts` is the single source of truth: command metadata + handlers live there. The dashboard fetches `GET /api/commands` on load and merges commands with skills in one popup. Discord registers native slash commands from the same registry on startup. All non-dashboard commands dispatch through `dispatchSlash()` server-side; `/agent` and `/stop` are intercepted client-side on the dashboard.

**Tech Stack:** TypeScript, React (page-chat.jsx), Hono (routes.ts), discord.js v14, SQLite (better-sqlite3), Node.js crypto (randomUUID).

---

## File Map

| File | Change |
|---|---|
| `src/system/slash-registry.ts` | Add `Surface` type, `surfaces` field, `getCommandCatalog()`, 4 new builtins |
| `src/dashboard/routes.ts` | Add `GET /api/commands` + slash dispatch intercept in `POST /api/chat` |
| `src/dashboard/v2/src/page-chat.jsx` | Fetch commands, unified autocomplete popup, `/agent` client-side handler |
| `src/integrations/discord-bot.ts` | Native slash command registration + `interactionCreate` handler |

---

## Task 1: Extend slash-registry.ts with surfaces, catalog, and 4 new builtins

**Files:**
- Modify: `src/system/slash-registry.ts` (full rewrite — 70 lines → ~90 lines)

- [ ] **Step 1: Replace slash-registry.ts with the extended version**

```typescript
import { stopStream } from './stream-control';
import { clearHistory } from '../agent/alfred';
import { getDb } from '../db';
import { getAgentByName } from '../db';

export type Surface = 'cli' | 'dashboard' | 'discord';

export interface SlashContext {
  sessionId: string;
  surface: Surface;
  agentId?: string;
  reply: (text: string) => void | Promise<void>;
}

interface SlashCommand {
  description: string;
  surfaces?: Surface[];
  handler: (ctx: SlashContext, args: string) => void | Promise<void>;
}

const builtins = new Map<string, SlashCommand>();

export function registerBuiltin(name: string, cmd: SlashCommand): void {
  builtins.set(name, cmd);
}

/** Returns commands available on the given surface (or all commands if no surface given). */
export function getCommandCatalog(surface?: Surface): { name: string; description: string }[] {
  return Array.from(builtins.entries())
    .filter(([, cmd]) => !surface || !cmd.surfaces || cmd.surfaces.includes(surface))
    .map(([name, cmd]) => ({ name, description: cmd.description }));
}

export function parseSlash(message: string): { name: string; args: string } | null {
  if (!message.startsWith('/')) return null;
  const rest = message.slice(1);
  const spaceIdx = rest.indexOf(' ');
  const name = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
  const args = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
  return builtins.has(name) ? { name, args } : null;
}

export async function dispatchSlash(message: string, ctx: SlashContext): Promise<boolean> {
  const parsed = parseSlash(message);
  if (!parsed) return false;
  const cmd = builtins.get(parsed.name)!;
  if (cmd.surfaces && !cmd.surfaces.includes(ctx.surface)) return false;
  await cmd.handler(ctx, parsed.args);
  return true;
}

registerBuiltin('stop', {
  description: 'Stop the current streaming response',
  handler: async (ctx) => {
    const stopped = stopStream(ctx.sessionId);
    await ctx.reply(stopped ? '// stream stopped' : '// no active stream');
  },
});

registerBuiltin('clear', {
  description: 'Clear chat history for this session',
  handler: async (ctx) => {
    clearHistory(ctx.sessionId);
    await ctx.reply('// chat history cleared');
  },
});

registerBuiltin('status', {
  description: 'Show system status',
  handler: async (ctx) => {
    const db = getDb();
    const active = (db.prepare("SELECT COUNT(*) as n FROM agents WHERE status = 'active'").get() as { n: number }).n;
    const msgs = (db.prepare('SELECT COUNT(*) as n FROM messages WHERE session_id = ?').get(ctx.sessionId) as { n: number }).n;
    await ctx.reply(`// active agents: ${active} · session messages: ${msgs}`);
  },
});

registerBuiltin('help', {
  description: 'List all available commands',
  handler: async (ctx) => {
    const lines = Array.from(builtins.entries())
      .filter(([, cmd]) => !cmd.surfaces || cmd.surfaces.includes(ctx.surface))
      .map(([name, cmd]) => `/${name} — ${cmd.description}`);
    await ctx.reply(lines.join('\n'));
  },
});

registerBuiltin('agent', {
  description: 'Switch the active agent',
  surfaces: ['dashboard'],
  handler: async (ctx, args) => {
    if (!args) { await ctx.reply('// usage: /agent [name]'); return; }
    const agent = getAgentByName(args);
    if (!agent) { await ctx.reply(`// no agent named '${args}'`); return; }
    await ctx.reply(`// switched to ${agent.name}`);
  },
});
```

- [ ] **Step 2: Run TypeScript check**

```bash
npx tsc --noEmit
```

Expected: no errors. If you see "Module not found" for `../agent/alfred`, verify the import path resolves to `src/agent/alfred.ts`.

- [ ] **Step 3: Commit**

```bash
git add src/system/slash-registry.ts
git commit -m "feat: extend slash-registry with surfaces, catalog export, and 4 new builtins"
```

---

## Task 2: Add GET /api/commands + slash dispatch intercept in /api/chat

**Files:**
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Add imports at the top of routes.ts**

Find the existing import block near the top of `src/dashboard/routes.ts`. Add these two imports alongside the other system imports:

```typescript
import { dispatchSlash, getCommandCatalog } from '../system/slash-registry';
```

The file already imports from `'../agent/alfred'` — add this new import on the line after `dispatchSlash`'s adjacent imports.

- [ ] **Step 2: Add GET /api/commands endpoint**

Find the line:
```typescript
  app.get('/api/skills', (c) => {
```

Add the following **before** that line:

```typescript
  app.get('/api/commands', (c) => {
    return c.json(getCommandCatalog('dashboard'));
  });

```

- [ ] **Step 3: Add slash dispatch intercept in POST /api/chat**

Find this line in the `POST /api/chat` handler (around line 3066):
```typescript
    if (!rawMessage && attachments.length === 0) return c.json({ error: 'message or attachments required' }, 400);
```

Add the following block **immediately after** that line:

```typescript

    // ── Built-in slash commands ─────────────────────────────────────────────
    // Intercept before resolveAgent() to avoid an unnecessary classifier call.
    if (rawMessage.startsWith('/')) {
      let slashReply: string | null = null;
      const slashSessionId = body.sessionId ?? randomUUID();
      const handled = await dispatchSlash(rawMessage, {
        sessionId: slashSessionId,
        surface: 'dashboard',
        agentId: body.agentId,
        reply: async (text) => { slashReply = text; },
      });
      if (handled && slashReply !== null) {
        return streamSSE(c, async (stream) => {
          await stream.writeSSE({ data: JSON.stringify({ type: 'session', sessionId: slashSessionId }) });
          await stream.writeSSE({ data: JSON.stringify({ type: 'chunk', content: slashReply }) });
          await stream.writeSSE({ data: JSON.stringify({ type: 'done' }) });
        });
      }
    }

```

- [ ] **Step 4: Run TypeScript check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 5: Smoke-test the endpoint manually**

With the dashboard server running (`npm run dashboard`), open a browser and visit:
```
http://localhost:3141/api/commands?token=<your-DASHBOARD_TOKEN>
```

Expected response:
```json
[
  {"name":"stop","description":"Stop the current streaming response"},
  {"name":"clear","description":"Clear chat history for this session"},
  {"name":"status","description":"Show system status"},
  {"name":"help","description":"List all available commands"},
  {"name":"agent","description":"Switch the active agent"}
]
```

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat: add GET /api/commands and slash dispatch intercept in /api/chat"
```

---

## Task 3: Dashboard unified autocomplete + /agent client-side handler

**Files:**
- Modify: `src/dashboard/v2/src/page-chat.jsx`

- [ ] **Step 1: Add builtinCmds state declaration**

Find this line in the `Chat` component (around line 22):
```javascript
  const [messages, setMessages] = React.useState([]);
```

Add the following line **immediately after** it:

```javascript
  const [builtinCmds, setBuiltinCmds] = React.useState([]);
```

- [ ] **Step 2: Add one-time fetch for /api/commands**

Find this block (around line 157):
```javascript
  // Load session messages whenever the active session changes.
```

Add the following **before** that comment:

```javascript
  // Load built-in slash commands once on mount.
  React.useEffect(() => {
    window.NC_API.get('/api/commands').then(setBuiltinCmds).catch(() => {});
  }, []);

```

- [ ] **Step 3: Replace slashState computation**

Find and replace the entire `slashState` block (the `const slashState = (() => { ... })();` block, around lines 42–54):

**Old:**
```javascript
  const slashState = (() => {
    if (!draft.startsWith('/')) return { open: false, query: '', matches: [], firstWord: '' };
    const rest = draft.slice(1);
    const spaceIdx = rest.indexOf(' ');
    const firstWord = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    if (spaceIdx !== -1) return { open: false, query: firstWord, matches: [], firstWord };
    const all = window.NC_DATA.SKILLS || [];
    const q = firstWord.toLowerCase();
    const matches = all.filter(s => s.name.toLowerCase().startsWith(q)).slice(0, 8);
    return { open: matches.length > 0, query: firstWord, matches, firstWord };
  })();
```

**New:**
```javascript
  const slashState = (() => {
    if (!draft.startsWith('/')) return { open: false, query: '', cmdMatches: [], skillMatches: [], firstWord: '' };
    const rest = draft.slice(1);
    const spaceIdx = rest.indexOf(' ');
    const firstWord = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    if (spaceIdx !== -1) return { open: false, query: firstWord, cmdMatches: [], skillMatches: [], firstWord };
    const q = firstWord.toLowerCase();
    const cmdMatches = builtinCmds.filter(c => c.name.toLowerCase().startsWith(q));
    const skillMatches = (window.NC_DATA.SKILLS || []).filter(s => s.name.toLowerCase().startsWith(q)).slice(0, 8);
    return { open: cmdMatches.length > 0 || skillMatches.length > 0, query: firstWord, cmdMatches, skillMatches, firstWord };
  })();
```

- [ ] **Step 4: Add /agent special-case in send()**

Find the `/stop` special-case block in `send()`:
```javascript
    if (text === '/stop') {
```

Add the following `/agent` handler block **immediately after** the closing `}` of the `/stop` block (after the `return;` on the last line of that block):

```javascript

    if (text.startsWith('/agent')) {
      const name = text.slice(6).trim();
      if (!name) {
        setMessages(m => [...m, { kind: 'event', tone: 'warn', text: '// usage: /agent [name]' }]);
        setDraft('');
        return;
      }
      const found = (window.NC_DATA.AGENTS || []).find(a => a.name.toLowerCase() === name.toLowerCase());
      if (!found) {
        setMessages(m => [...m, { kind: 'event', tone: 'err', text: `// no agent named '${name}'` }]);
        setDraft('');
        return;
      }
      setActiveAgent(found.id);
      setMessages(m => [...m, { kind: 'event', tone: 'ok', text: `// switched to ${found.name}` }]);
      setDraft('');
      return;
    }

```

- [ ] **Step 5: Replace the autocomplete popup render**

Find the popup render block inside `{slashState.open && (...)}`:

**Old:**
```javascript
              {slashState.open && (
                <div className="nc-panel" style={{ position: 'absolute', bottom: 'calc(100% + 6px)', left: 0, right: 0, padding: 4, maxHeight: 240, overflow: 'auto', boxShadow: '0 6px 20px rgba(0,0,0,0.5)', zIndex: 5 }}>
                  <div className="label-tiny" style={{ padding: '4px 8px', color: 'var(--neon)' }}>SKILLS · tab/enter to insert</div>
                  {slashState.matches.map((s, i) => (
                    <div key={s.name}
                         onMouseDown={e => { e.preventDefault(); acceptSlash(s.name); }}
                         className="mono"
                         style={{ padding: '6px 10px', fontSize: 11, cursor: 'pointer', borderRadius: 2, display: 'flex', justifyContent: 'space-between', gap: 12 }}
                         onMouseOver={e => e.currentTarget.style.background = 'rgba(0,183,255,0.10)'}
                         onMouseOut={e => e.currentTarget.style.background = 'transparent'}>
                      <span><span className="neonc">/{s.name}</span> {s.description && <span className="muted" style={{ fontSize: 10, marginLeft: 6 }}>— {s.description}</span>}</span>
                      <span className="muted" style={{ fontSize: 10 }}>{s.source}</span>
                    </div>
                  ))}
                </div>
              )}
```

**New:**
```javascript
              {slashState.open && (
                <div className="nc-panel" style={{ position: 'absolute', bottom: 'calc(100% + 6px)', left: 0, right: 0, padding: 4, maxHeight: 280, overflow: 'auto', boxShadow: '0 6px 20px rgba(0,0,0,0.5)', zIndex: 5 }}>
                  {slashState.cmdMatches.length > 0 && (
                    <>
                      <div className="label-tiny" style={{ padding: '4px 8px', color: 'var(--neon)' }}>COMMANDS · tab/enter to insert</div>
                      {slashState.cmdMatches.map(c => (
                        <div key={c.name}
                             onMouseDown={e => { e.preventDefault(); acceptSlash(c.name); }}
                             className="mono"
                             style={{ padding: '6px 10px', fontSize: 11, cursor: 'pointer', borderRadius: 2, display: 'flex', justifyContent: 'space-between', gap: 12 }}
                             onMouseOver={e => e.currentTarget.style.background = 'rgba(0,183,255,0.10)'}
                             onMouseOut={e => e.currentTarget.style.background = 'transparent'}>
                          <span><span style={{ color: 'var(--accent, #7c7cff)' }}>/{c.name}</span>{c.description && <span className="muted" style={{ fontSize: 10, marginLeft: 6 }}>— {c.description}</span>}</span>
                          <span className="muted" style={{ fontSize: 10 }}>built-in</span>
                        </div>
                      ))}
                    </>
                  )}
                  {slashState.skillMatches.length > 0 && (
                    <>
                      <div className="label-tiny" style={{ padding: '4px 8px', color: 'var(--neon)', borderTop: slashState.cmdMatches.length > 0 ? '1px solid var(--line)' : 'none', marginTop: slashState.cmdMatches.length > 0 ? 4 : 0 }}>SKILLS · tab/enter to insert</div>
                      {slashState.skillMatches.map(s => (
                        <div key={s.name}
                             onMouseDown={e => { e.preventDefault(); acceptSlash(s.name); }}
                             className="mono"
                             style={{ padding: '6px 10px', fontSize: 11, cursor: 'pointer', borderRadius: 2, display: 'flex', justifyContent: 'space-between', gap: 12 }}
                             onMouseOver={e => e.currentTarget.style.background = 'rgba(0,183,255,0.10)'}
                             onMouseOut={e => e.currentTarget.style.background = 'transparent'}>
                          <span><span className="neonc">/{s.name}</span>{s.description && <span className="muted" style={{ fontSize: 10, marginLeft: 6 }}>— {s.description}</span>}</span>
                          <span className="muted" style={{ fontSize: 10 }}>{s.source}</span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
```

- [ ] **Step 6: Update onKeyDown keyboard handler**

Find this block in the `onKeyDown` handler:
```javascript
                       if (slashState.open && (e.key === 'Tab' || (e.key === 'Enter' && slashState.matches[0]?.name !== slashState.firstWord))) {
                         e.preventDefault();
                         acceptSlash(slashState.matches[0].name);
                         return;
                       }
```

Replace with:
```javascript
                       if (slashState.open && (e.key === 'Tab' || (e.key === 'Enter' && [...slashState.cmdMatches, ...slashState.skillMatches][0]?.name !== slashState.firstWord))) {
                         e.preventDefault();
                         acceptSlash([...slashState.cmdMatches, ...slashState.skillMatches][0].name);
                         return;
                       }
```

- [ ] **Step 7: Update input placeholder**

Find:
```javascript
                     placeholder={pendingImages.length > 0 ? `${pendingImages.length} image${pendingImages.length === 1 ? '' : 's'} attached — press Enter to send` : 'Send command — / for skills, @ for agents. Paste images for vision.'}
```

Replace with:
```javascript
                     placeholder={pendingImages.length > 0 ? `${pendingImages.length} image${pendingImages.length === 1 ? '' : 's'} attached — press Enter to send` : 'Send command — / for commands & skills, @ for agents. Paste images for vision.'}
```

- [ ] **Step 8: Verify in browser**

Start the dashboard: `npm run dashboard`

Open `http://localhost:3141/dashboard?token=<DASHBOARD_TOKEN>` and navigate to the Chat page.

Test these manually:
1. Type `/` — popup appears with COMMANDS section listing all 5 builtins and SKILLS section below
2. Type `/st` — popup narrows to `/stop` in commands + any skills starting with "st"
3. Type `/clear` and send — chat replies with `// chat history cleared`
4. Type `/status` and send — chat replies with active agent count + message count
5. Type `/help` and send — chat replies with all command names + descriptions
6. Type `/agent Alfred` and send — agent dropdown switches to Alfred, event bubble shows `// switched to Alfred`
7. Type `/agent xyz` — event bubble shows `// no agent named 'xyz'`

- [ ] **Step 9: Commit**

```bash
git add src/dashboard/v2/src/page-chat.jsx
git commit -m "feat: unified slash command autocomplete and /agent client-side handler in dashboard"
```

---

## Task 4: Discord native slash command registration

**Files:**
- Modify: `src/integrations/discord-bot.ts`

- [ ] **Step 1: Add Interaction to discord.js imports**

Find the existing discord.js import block:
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

Replace with:
```typescript
import {
  Client,
  GatewayIntentBits,
  Partials,
  type Message,
  type VoiceState,
  type Interaction,
  ChannelType,
} from 'discord.js';
```

- [ ] **Step 2: Add getCommandCatalog to the slash-registry import**

Find:
```typescript
import { dispatchSlash } from '../system/slash-registry';
```

Replace with:
```typescript
import { dispatchSlash, getCommandCatalog } from '../system/slash-registry';
```

- [ ] **Step 3: Add command registration in the ready handler**

Find the existing `client.on('ready', ...)` block:
```typescript
  client.on('ready', () => {
    const u = client.user;
    logger.info('discord-bot: ready', { botId: row.id, name: row.name, tag: u?.tag, guilds: client.guilds.cache.size });
    bot.unhealthySince = null;
    updateDiscordBot(row.id, {
      status:        'ready',
      status_detail: null,
      bot_user_id:   u?.id ?? null,
      bot_user_tag:  u?.tag ?? null,
    });
  });
```

Replace with:
```typescript
  client.on('ready', () => {
    const u = client.user;
    logger.info('discord-bot: ready', { botId: row.id, name: row.name, tag: u?.tag, guilds: client.guilds.cache.size });
    bot.unhealthySince = null;
    updateDiscordBot(row.id, {
      status:        'ready',
      status_detail: null,
      bot_user_id:   u?.id ?? null,
      bot_user_tag:  u?.tag ?? null,
    });

    // Register native slash commands so Discord shows the / autocomplete UI.
    const catalog = getCommandCatalog('discord').map(cmd => ({
      name:        cmd.name,
      description: cmd.description.length > 100
        ? (logger.warn('discord-bot: command description truncated', { name: cmd.name }), cmd.description.slice(0, 100))
        : cmd.description,
    }));
    client.application?.commands.set(catalog).catch(err =>
      logger.error('discord-bot: failed to register slash commands', { botId: row.id, err: (err as Error).message }),
    );
  });
```

- [ ] **Step 4: Add interactionCreate handler**

Find:
```typescript
  client.on('messageCreate', (msg) => {
```

Add the following block **immediately before** that line:

```typescript
  client.on('interactionCreate', (interaction: Interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const agentId = row.default_agent_id ?? resolveAgentId(config.discordBot.defaultAgent);
    if (!agentId) return;
    const extId = `discord::${row.id}::${interaction.channelId ?? interaction.user.id}::${interaction.user.id}`;
    const sessionId = getOrCreateSessionByExternalId(
      extId,
      agentId,
      `Discord #${interaction.channelId ?? 'dm'} (${interaction.user.username ?? interaction.user.id})`,
    );
    dispatchSlash(`/${interaction.commandName}`, {
      sessionId,
      surface: 'discord',
      agentId,
      reply: async (text) => {
        await interaction.reply({ content: text, ephemeral: true });
      },
    }).catch(err =>
      logger.error('discord-bot: interaction dispatch failed', { botId: row.id, err: (err as Error).message }),
    );
  });

```

- [ ] **Step 5: Run TypeScript check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 6: Deployment note**

For Discord to show the native `/` autocomplete UI, the bot must be invited to the server with the `applications.commands` OAuth2 scope in addition to `bot`. If re-inviting isn't possible, run:

```bash
# One-time: set commands globally via the Discord REST API
# (This happens automatically from the ready handler — no manual step needed
#  as long as the bot token has applications.commands scope)
```

Test by typing `/` in a Discord channel where the bot is present. The native popup should appear listing `stop`, `clear`, `status`, `help`. Selecting one should trigger the bot to reply (ephemeral).

- [ ] **Step 7: Commit**

```bash
git add src/integrations/discord-bot.ts
git commit -m "feat: register native Discord slash commands and handle interactionCreate"
```

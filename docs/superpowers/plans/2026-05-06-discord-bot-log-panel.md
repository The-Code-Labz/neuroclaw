# Discord Bot Live Log Panel — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a per-bot collapsible live log panel to the Channels page that streams Discord bot events inline without leaving the page.

**Architecture:** Single-file frontend change. A new `BotLogPanel` React component connects to the existing `/api/logs/tail` and `/api/logs/stream` endpoints, filters log lines client-side by `botId`, and renders a compact terminal inside each bot card. A `logsOpen` state map in `Channels` drives which panels are visible.

**Tech Stack:** React (no JSX compile step — served as inline script), existing SSE infrastructure (`/api/logs/stream`), existing log tail endpoint (`/api/logs/tail?limit=500`).

---

## File Map

| File | Change |
|---|---|
| `src/dashboard/v2/src/page-channels.jsx` | Add `BotLogPanel` component (lines 1–2, before `Channels`); add `logsOpen` state; add toggle button; render panel per bot |

No backend changes. No new files.

---

### Task 1: Add the `BotLogPanel` component

**Files:**
- Modify: `src/dashboard/v2/src/page-channels.jsx:1` (insert before the `Channels` declaration)

- [ ] **Step 1: Insert `BotLogPanel` at the top of the file, before `const Channels`**

Replace the first line of `src/dashboard/v2/src/page-channels.jsx`:

```jsx
/* Channels — Discord bot management */
```

With:

```jsx
/* Channels — Discord bot management */

const BotLogPanel = ({ botId, botName }) => {
  const [lines,   setLines]   = React.useState([]);
  const [paused,  setPaused]  = React.useState(false);
  const [bufLen,  setBufLen]  = React.useState(0);
  const [loading, setLoading] = React.useState(true);

  const pausedRef = React.useRef(false);
  const bufRef    = React.useRef([]);
  const bottomRef = React.useRef(null);

  const matchesBot = (line) =>
    (line.src === 'discord-bot' || line.src === 'discord-voice') &&
    line.msg.includes(botId);

  React.useEffect(() => {
    fetch('/api/logs/tail?limit=500', { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : [])
      .then(data => {
        if (Array.isArray(data)) setLines(data.filter(matchesBot).slice(-50));
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [botId]);

  React.useEffect(() => {
    let es;
    try {
      es = new EventSource('/api/logs/stream');
      es.onmessage = (e) => {
        try {
          const ev = JSON.parse(e.data);
          if (ev.type !== 'line' || !matchesBot(ev.line)) return;
          if (pausedRef.current) {
            bufRef.current.push(ev.line);
            setBufLen(bufRef.current.length);
          } else {
            setLines(prev => [...prev.slice(-299), ev.line]);
          }
        } catch { /* ignore */ }
      };
      es.onerror = () => {};
    } catch { /* SSE not supported */ }
    return () => { if (es) es.close(); };
  }, [botId]);

  React.useEffect(() => {
    if (!paused && bottomRef.current)
      bottomRef.current.scrollIntoView({ behavior: 'smooth' });
  }, [lines, paused]);

  const togglePause = () => {
    const next = !paused;
    pausedRef.current = next;
    setPaused(next);
    if (!next && bufRef.current.length > 0) {
      setLines(prev => [...prev, ...bufRef.current].slice(-300));
      bufRef.current = [];
      setBufLen(0);
    }
  };

  const clear = () => { setLines([]); bufRef.current = []; setBufLen(0); };

  const levelColor = (lvl) => ({ ERROR: 'var(--danger)', WARN: 'var(--amber)', DEBUG: 'var(--muted)' }[lvl] || 'var(--neon-2)');

  const cleanMsg = (msg) =>
    msg.replace(/ \{[\s\S]*\}$/, '').replace(/^discord-(?:bot|voice):\s*/, '');

  return (
    <div style={{ marginTop: 10, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
      <div className="nc-panel glow" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '6px 12px', borderBottom: '1px solid var(--line-soft)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="mono neonc" style={{ fontSize: 10 }}>$ tail · {botName}</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {paused
              ? <span className="tag amber" style={{ fontSize: 9 }}>PAUSED · {bufLen} buffered</span>
              : <span className="tag cyan" style={{ fontSize: 9 }}><span className="dot cyan pulse" style={{ marginRight: 4 }}/>LIVE</span>
            }
            <button className="nc-btn ghost" style={{ fontSize: 10, padding: '2px 8px' }} onClick={togglePause}>
              {paused ? 'Resume' : 'Pause'}
            </button>
            <button className="nc-btn ghost" style={{ fontSize: 10, padding: '2px 8px' }} onClick={clear}>Clear</button>
          </div>
        </div>
        <div style={{ background: 'rgba(0,4,12,0.7)', padding: '8px 12px', maxHeight: 200, overflowY: 'auto' }}>
          {loading && <div className="mono muted" style={{ fontSize: 10 }}>// loading...</div>}
          {!loading && lines.length === 0 && (
            <div className="mono muted" style={{ fontSize: 10 }}>// no recent events for this bot</div>
          )}
          {lines.map((l, i) => (
            <div key={i} className="mono" style={{ display: 'grid', gridTemplateColumns: '160px 52px 1fr', gap: 8, padding: '2px 0', fontSize: 10, lineHeight: 1.5 }}>
              <span className="muted">{l.t}</span>
              <span style={{ color: levelColor(l.lvl), fontWeight: 700 }}>{l.lvl}</span>
              <span style={{ color: 'var(--text-soft)', wordBreak: 'break-word' }}>{cleanMsg(l.msg)}</span>
            </div>
          ))}
          <div ref={bottomRef}/>
          <div className="mono neonc" style={{ paddingTop: 4, fontSize: 10 }}>$ <span className="blink">▌</span></div>
        </div>
      </div>
    </div>
  );
};

```

- [ ] **Step 2: Commit**

```bash
git add src/dashboard/v2/src/page-channels.jsx
git commit -m "feat: add BotLogPanel component for per-bot live log stream"
```

---

### Task 2: Wire `logsOpen` state and toggle button into `Channels`

**Files:**
- Modify: `src/dashboard/v2/src/page-channels.jsx` — add state at line ~13, add button at line ~220, render panel at line ~239

- [ ] **Step 1: Add `logsOpen` state after the existing state declarations**

In `src/dashboard/v2/src/page-channels.jsx`, find this block (around line 10–13):

```jsx
  const [expanded, setExpanded] = React.useState({});       // bot_id → bool
  const [newRoute, setNewRoute] = React.useState({});       // bot_id → { channel_id, agent }
  const [guildLists, setGuildLists] = React.useState({});   // bot_id → guilds[] from /api/discord/bots/:id/guilds
  const [guildErr, setGuildErr]     = React.useState({});   // bot_id → error string
```

Add one line after `expanded`:

```jsx
  const [expanded, setExpanded] = React.useState({});       // bot_id → bool
  const [logsOpen, setLogsOpen] = React.useState({});       // bot_id → bool
  const [newRoute, setNewRoute] = React.useState({});       // bot_id → { channel_id, agent }
  const [guildLists, setGuildLists] = React.useState({});   // bot_id → guilds[] from /api/discord/bots/:id/guilds
  const [guildErr, setGuildErr]     = React.useState({});   // bot_id → error string
```

- [ ] **Step 2: Add "Logs" toggle button in the bot card action row**

Find the existing button row (around line 219–236):

```jsx
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={() => setExpanded(p => ({ ...p, [bot.id]: !p[bot.id] }))}>
                {expanded[bot.id] ? 'Hide routes' : 'Routes'}
              </button>
              <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={() => toggleEnabled(bot)}>
```

Add the Logs button immediately after the Routes button:

```jsx
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={() => setExpanded(p => ({ ...p, [bot.id]: !p[bot.id] }))}>
                {expanded[bot.id] ? 'Hide routes' : 'Routes'}
              </button>
              <button className="nc-btn ghost" style={{ fontSize: 10, color: logsOpen[bot.id] ? 'var(--neon-2)' : undefined }} onClick={() => setLogsOpen(p => ({ ...p, [bot.id]: !p[bot.id] }))}>
                {logsOpen[bot.id] ? 'Logs ▲' : 'Logs ▼'}
              </button>
              <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={() => toggleEnabled(bot)}>
```

- [ ] **Step 3: Render `BotLogPanel` when `logsOpen[bot.id]` is true**

Find the closing `</div>` of the bot card header section and the start of the routes section (around line 238–241):

```jsx
          </div>

          {expanded[bot.id] && (
```

Insert the panel render between them:

```jsx
          </div>

          {logsOpen[bot.id] && (
            <BotLogPanel botId={bot.id} botName={bot.name} />
          )}

          {expanded[bot.id] && (
```

- [ ] **Step 4: Verify the dashboard renders correctly**

Start the dashboard:
```bash
npm run dashboard
```

Open `http://localhost:3141/dashboard?token=<your-token>`, navigate to Channels, and confirm:
- Each bot card has a "Logs ▼" button
- Clicking it opens the log panel below the header (lit green when open)
- Panel shows "// loading..." briefly then either log lines or "// no recent events"
- "Logs ▲" button closes it
- Routes section still expands independently
- Pause/Resume and Clear buttons work
- Live events appear as the bot processes messages

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/v2/src/page-channels.jsx
git commit -m "feat: wire BotLogPanel into Channels page with per-bot logs toggle"
```

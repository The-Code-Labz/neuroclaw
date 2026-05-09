# Terminal Tab + PWA Remote Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the hardcoded CLI tools panel with an API-driven registry, add a PWA install button, and add a remote connect screen + session picker so the installed PWA can reach any NeuroClaw server and resume existing sessions.

**Architecture:** New `cli_tools` DB table + 3 API endpoints power the terminal tab's tools panel. The PWA install button captures `beforeinstallprompt` in `app.jsx`. A new `page-connect.jsx` component gates routing in standalone mode when no server is stored; once connected, a `SessionPicker` component in the terminal tab fetches sessions from the target server and opens them in new WebSocket REPL tabs.

**Tech Stack:** TypeScript (better-sqlite3), Hono (routes), React + Babel JSX (frontend), browser localStorage, PWA `beforeinstallprompt` API, WebSocket terminal (`/api/terminal?agent=&session=`)

---

## File Map

| File | Change |
|---|---|
| `src/db.ts` | Add `cli_tools` table, `CliToolRecord` interface, seed data, 3 CRUD helpers |
| `src/dashboard/routes.ts` | Add `GET/POST/PATCH /api/cli-tools` |
| `src/dashboard/v2/src/page-terminal.jsx` | Replace hardcoded tools array, add `CliToolsPanel`, filter bar, `InstallAppButton`, `SessionPicker` |
| `src/dashboard/v2/src/page-connect.jsx` | New file — `ConnectScreen` component |
| `src/dashboard/v2/src/app.jsx` | Capture `beforeinstallprompt`, gate routing for standalone mode |

---

## Task 1: cli_tools table + CliToolRecord interface + CRUD helpers in db.ts

**Files:**
- Modify: `src/db.ts`

- [ ] **Step 1: Add the `cli_tools` table to `initSchema()`**

Find the closing backtick of the `database.exec(...)` call in `initSchema()` (around line 200, after the last `CREATE TABLE IF NOT EXISTS` block). Insert the new table before it:

```typescript
    CREATE TABLE IF NOT EXISTS cli_tools (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      slug            TEXT NOT NULL UNIQUE,
      description     TEXT,
      status          TEXT NOT NULL DEFAULT 'planned',
      install_command TEXT,
      features        TEXT DEFAULT '[]',
      tool_order      INTEGER DEFAULT 0,
      created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
```

- [ ] **Step 2: Add seed data at the end of `seedDefaultData()`**

Find the end of `seedDefaultData()` (around line 1300) and add before the closing brace:

```typescript
  // Seed default CLI tools (idempotent)
  const insertTool = database.prepare(
    `INSERT OR IGNORE INTO cli_tools (id, name, slug, description, status, install_command, features, tool_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertTool.run('cli-tool-code', 'nrclw code', 'code',
    'Claude Code, powered by NeuroClaw agents', 'building',
    'npm install -g @neuroclaw/code',
    JSON.stringify(['AI pair programming via your agents', 'Tool use, file edits, shell access', '@Agent delegation mid-session']),
    20);
  insertTool.run('cli-tool-boilerplates', 'nrclw boilerplates', 'boilerplates',
    'Docker Compose templates via agent', 'planned', null,
    JSON.stringify(['Browse agent-managed template library', 'Select app, agent generates all config files', 'Auto-generated .env guide and deploy docs']),
    10);
  insertTool.run('cli-tool-setup', 'nrclw setup', 'setup',
    'Easy project setup wizard for new NeuroClaw deployments', 'planned', null,
    JSON.stringify(['Interactive .env builder', 'One-command install', 'Health checks']),
    5);
```

- [ ] **Step 3: Add `CliToolRecord` interface near the other record interfaces (around line 1656)**

```typescript
export interface CliToolRecord {
  id:              string;
  name:            string;
  slug:            string;
  description:     string | null;
  status:          string;
  install_command: string | null;
  features:        string;
  tool_order:      number;
  created_at:      string;
}
```

- [ ] **Step 4: Add `getCliTools`, `createCliTool`, `updateCliTool` at the end of the exports section**

```typescript
export function getCliTools(status?: string): CliToolRecord[] {
  const db = getDb();
  if (status) {
    return db.prepare('SELECT * FROM cli_tools WHERE status = ? ORDER BY tool_order DESC').all(status) as CliToolRecord[];
  }
  return db.prepare("SELECT * FROM cli_tools WHERE status != 'archived' ORDER BY tool_order DESC").all() as CliToolRecord[];
}

export function createCliTool(data: {
  name: string;
  slug: string;
  description?: string;
  status?: string;
  install_command?: string;
  features?: string[];
  tool_order?: number;
}): CliToolRecord {
  const id = randomUUID();
  const db = getDb();
  db.prepare(`
    INSERT INTO cli_tools (id, name, slug, description, status, install_command, features, tool_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    data.name,
    data.slug,
    data.description ?? null,
    data.status ?? 'planned',
    data.install_command ?? null,
    JSON.stringify(data.features ?? []),
    data.tool_order ?? 0,
  );
  return db.prepare('SELECT * FROM cli_tools WHERE id = ?').get(id) as CliToolRecord;
}

export function updateCliTool(
  id: string,
  fields: {
    name?: string;
    slug?: string;
    description?: string;
    status?: string;
    install_command?: string | null;
    features?: string[];
    tool_order?: number;
  },
): void {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (fields.name !== undefined)            { sets.push('name = ?');            params.push(fields.name); }
  if (fields.slug !== undefined)            { sets.push('slug = ?');            params.push(fields.slug); }
  if (fields.description !== undefined)     { sets.push('description = ?');     params.push(fields.description); }
  if (fields.status !== undefined)          { sets.push('status = ?');          params.push(fields.status); }
  if (fields.install_command !== undefined) { sets.push('install_command = ?'); params.push(fields.install_command); }
  if (fields.features !== undefined)        { sets.push('features = ?');        params.push(JSON.stringify(fields.features)); }
  if (fields.tool_order !== undefined)      { sets.push('tool_order = ?');      params.push(fields.tool_order); }

  if (sets.length === 0) return;
  params.push(id);
  getDb().prepare(`UPDATE cli_tools SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}
```

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/db.ts
git commit -m "feat(db): add cli_tools table, seed data, and CRUD helpers"
```

---

## Task 2: API endpoints for /api/cli-tools in routes.ts

**Files:**
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Add imports for the new DB helpers**

Find the existing import from `'../db'` at the top of `routes.ts` (line ~6). Add `getCliTools, createCliTool, updateCliTool` to that import list:

```typescript
import {
  getDb, createSession, getAllAgents, getAgentById, getAgentByName,
  createAgentRecord, updateAgentRecord, deactivateAgent, activateAgent, deleteAgentHard,
  getSessions, getSessionById, getSessionMessages, updateSessionTitle, deleteSession, mergeSessions,
  getAgentMessages, createAgentMessage, updateAgentMessageResponse,
  createCommsNote, getCommsNotes, deleteCommsNote, updateCommsNote,
  getAgentUserMessages, getAgentUserMessageById, markAgentUserMessageRead, markAgentUserMessageDismissed, getUnreadAgentUserMessageCount, createAgentUserMessage,
  listAreas, createArea, updateArea, deleteArea, setAgentArea,
  listProjects, getProject, createProject, updateProject, archiveProject, deleteProjectHard,
  startRun, endRun, getRun, listRuns, getRunHiveEvents,
  createApproval, getApproval, resolveApproval, listApprovals,
  getSpawnConfig, setSpawnConfig,
  listMcpServers,
  listAnalystAlerts, dismissAnalystAlert,
  saveMessage,
  getCliTools, createCliTool, updateCliTool,
  type SessionRecord, type MessageRecord,
} from '../db';
```

- [ ] **Step 2: Add the three endpoints inside `registerApiRoutes()`**

Find `app.get('/api/sessions', ...)` (around line 822). Add the new block immediately before it:

```typescript
  // ── CLI Tools ────────────────────────────────────────────────────────────
  app.get('/api/cli-tools', (c) => {
    const status = c.req.query('status');
    return c.json(getCliTools(status || undefined));
  });

  app.post('/api/cli-tools', async (c) => {
    let body: { name?: string; slug?: string; description?: string; status?: string; install_command?: string; features?: string[]; tool_order?: number };
    try { body = await c.req.json() as typeof body; } catch { return c.json({ error: 'Invalid JSON' }, 400); }
    if (!body.name) return c.json({ error: 'name required' }, 400);
    if (!body.slug) return c.json({ error: 'slug required' }, 400);
    const tool = createCliTool(body as { name: string; slug: string; description?: string; status?: string; install_command?: string; features?: string[]; tool_order?: number });
    return c.json(tool, 201);
  });

  app.patch('/api/cli-tools/:id', async (c) => {
    let body: { name?: string; slug?: string; description?: string; status?: string; install_command?: string | null; features?: string[]; tool_order?: number };
    try { body = await c.req.json() as typeof body; } catch { return c.json({ error: 'Invalid JSON' }, 400); }
    updateCliTool(c.req.param('id'), body);
    const all = getCliTools();
    const updated = all.find(t => t.id === c.req.param('id')) ?? getCliTools('archived').find(t => t.id === c.req.param('id'));
    if (!updated) return c.json({ error: 'Not found' }, 404);
    return c.json(updated);
  });

```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat(api): add GET/POST/PATCH /api/cli-tools endpoints"
```

---

## Task 3: Replace hardcoded tools with API-driven CliToolsPanel in page-terminal.jsx

**Files:**
- Modify: `src/dashboard/v2/src/page-terminal.jsx`

- [ ] **Step 1: Delete the hardcoded `CLI_TOOLS` array (lines 3–28)**

Remove the entire block:

```javascript
const CLI_TOOLS = [
  {
    id: 'nrclw-code',
    ...
  },
  {
    id: 'nrclw-boilerplates',
    ...
  },
];
```

- [ ] **Step 2: Replace `CliToolsOverview` with `CliToolsPanel`**

Delete the existing `CliToolsOverview` component (lines 124–136) and replace with:

```javascript
const STATUS_FILTERS = ['all', 'live', 'building', 'planned'];

const CliToolsPanel = () => {
  const [tools, setTools]   = React.useState([]);
  const [filter, setFilter] = React.useState('all');
  const [error, setError]   = React.useState(null);
  const [loading, setLoading] = React.useState(true);

  const load = () => {
    setError(null);
    setLoading(true);
    fetch('/api/cli-tools', { credentials: 'same-origin' })
      .then(r => r.json())
      .then(data => { setTools(Array.isArray(data) ? data : []); setLoading(false); })
      .catch(() => { setError('Failed to load tools'); setLoading(false); });
  };

  React.useEffect(() => { load(); }, []);

  const visible = filter === 'all' ? tools : tools.filter(t => t.status === filter);

  return (
    <div style={{ padding: '14px 16px', overflowY: 'auto', flex: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
        {STATUS_FILTERS.map(f => (
          <span key={f} onClick={() => setFilter(f)}
            style={{
              padding: '2px 10px', borderRadius: 3, cursor: 'pointer',
              fontFamily: 'var(--mono)', fontSize: 10,
              background: filter === f ? 'rgba(0,183,255,0.18)' : 'rgba(255,255,255,0.04)',
              color: filter === f ? 'var(--neon)' : 'var(--muted)',
              border: filter === f ? '1px solid rgba(0,183,255,0.3)' : '1px solid var(--line-soft)',
            }}>
            {f}
          </span>
        ))}
        <span className="mono muted" style={{ marginLeft: 'auto', fontSize: 10, alignSelf: 'center' }}>
          {loading ? '…' : `${visible.length} tool${visible.length !== 1 ? 's' : ''}`}
        </span>
      </div>
      {error && (
        <div style={{ color: 'var(--danger)', fontFamily: 'var(--mono)', fontSize: 11, marginBottom: 12 }}>
          {error} — <span style={{ cursor: 'pointer', color: 'var(--neon)' }} onClick={load}>retry</span>
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', gap: 16 }}>
        {visible.map(tool => (
          <CliToolCard key={tool.id} tool={{
            ...tool,
            features: (() => { try { return JSON.parse(tool.features || '[]'); } catch { return []; } })(),
            install: tool.install_command,
          }} />
        ))}
      </div>
    </div>
  );
};
```

- [ ] **Step 3: Update the divider and bottom panel in `Terminal` to use `CliToolsPanel`**

Find the `{/* DIVIDER */}` block (around line 491) and update the tool count span:

```javascript
        {/* DIVIDER */}
        <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 10, padding: '0 16px', height: 28, background: '#060f1e', borderBottom: '1px solid var(--line-soft)' }}>
          <span style={{ fontFamily: 'var(--mono)', fontSize: 10, color: 'var(--neon-2)', letterSpacing: '0.06em' }}>› nrclw --list-tools</span>
          <div style={{ flex: 1, height: 1, background: 'var(--line-soft)' }} />
        </div>
```

And update the bottom half to use `CliToolsPanel`:

```javascript
        {/* BOTTOM HALF — CLI Tools Panel */}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <CliToolsPanel />
        </div>
```

- [ ] **Step 4: Verify the page loads**

```bash
npm run dashboard
```

Open `http://localhost:3141/dashboard#terminal` (with `?token=<your-token>`) and confirm the tools grid loads from the API (3 cards: nrclw code, nrclw boilerplates, nrclw setup). Test the filter tabs.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/v2/src/page-terminal.jsx
git commit -m "feat(terminal): replace hardcoded tools with API-driven CliToolsPanel + filter bar"
```

---

## Task 4: Install App button in REPL tab bar

**Files:**
- Modify: `src/dashboard/v2/src/app.jsx`
- Modify: `src/dashboard/v2/src/page-terminal.jsx`

- [ ] **Step 1: Capture `beforeinstallprompt` in `app.jsx`**

Inside the `App` component, add a new `useEffect` after the existing `keydown` effect (around line 175):

```javascript
  React.useEffect(() => {
    const handler = (e) => {
      e.preventDefault();
      window.__pwaInstallPrompt = e;
      window.dispatchEvent(new Event('pwa-install-available'));
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);
```

- [ ] **Step 2: Add `InstallAppButton` component to `page-terminal.jsx`**

Add before the `makeTabId` function (around line 138):

```javascript
const InstallAppButton = () => {
  const [showModal, setShowModal] = React.useState(false);

  const install = () => {
    if (window.__pwaInstallPrompt) {
      window.__pwaInstallPrompt.prompt();
      window.__pwaInstallPrompt.userChoice.then(() => { window.__pwaInstallPrompt = null; });
    } else {
      setShowModal(true);
    }
  };

  return (
    <>
      <div onClick={install}
        style={{
          padding: '4px 10px', fontFamily: 'var(--mono)', fontSize: 10, cursor: 'pointer',
          color: 'var(--neon)', border: '1px solid rgba(0,183,255,0.3)', borderRadius: 3,
          background: 'rgba(0,183,255,0.08)',
        }}>
        ⬇ install app
      </div>
      {showModal && (
        <div className="modal-back" onClick={() => setShowModal(false)}>
          <div className="nc-panel glow" onClick={e => e.stopPropagation()} style={{ width: 420 }}>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)' }}>
              <div className="label-tiny neonc">INSTALL NEUROCLAW PWA</div>
            </div>
            <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14, fontFamily: 'var(--mono)' }}>
              <div>
                <div className="label" style={{ marginBottom: 4 }}>Chrome / Edge</div>
                <div className="muted" style={{ fontSize: 11 }}>Click the install icon (⊕) in the address bar, or open browser Settings → Install NeuroClaw.</div>
              </div>
              <div>
                <div className="label" style={{ marginBottom: 4 }}>Safari — iOS</div>
                <div className="muted" style={{ fontSize: 11 }}>Tap the Share icon → Add to Home Screen.</div>
              </div>
              <div>
                <div className="label" style={{ marginBottom: 4 }}>Safari — macOS</div>
                <div className="muted" style={{ fontSize: 11 }}>File menu → Add to Dock.</div>
              </div>
              <div style={{ paddingTop: 4, borderTop: '1px solid var(--line-soft)', color: 'var(--muted)', fontSize: 10 }}>
                Once installed, open the app on any device and use Remote Control to connect.
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
```

- [ ] **Step 3: Add `InstallAppButton` to the terminal tab bar**

Find the tab bar's right-side div in `Terminal` (around line 468):

```javascript
            <div style={{ marginLeft: 'auto', padding: '0 12px', display: 'flex', alignItems: 'center' }}>
              <span className="mono muted hide-mobile" style={{ fontSize: 10 }}>⌘K cmd</span>
            </div>
```

Replace with:

```javascript
            <div style={{ marginLeft: 'auto', padding: '0 8px', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="mono muted hide-mobile" style={{ fontSize: 10 }}>⌘K cmd</span>
              <InstallAppButton />
            </div>
```

- [ ] **Step 4: Verify button renders**

```bash
npm run dashboard
```

Open the Terminal tab. Confirm "⬇ install app" appears in the tab bar. Click it — on Chrome it should trigger the install prompt; on other browsers it should show the modal with instructions.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/v2/src/app.jsx src/dashboard/v2/src/page-terminal.jsx
git commit -m "feat(pwa): add Install App button with platform-specific install modal"
```

---

## Task 5: Create page-connect.jsx — ConnectScreen component

**Files:**
- Create: `src/dashboard/v2/src/page-connect.jsx`

- [ ] **Step 1: Create the file**

```javascript
/* ConnectScreen — shown on first standalone PWA launch when no server is stored in localStorage */

const ConnectScreen = ({ onConnected }) => {
  const [url,      setUrl]      = React.useState('');
  const [token,    setToken]    = React.useState('');
  const [checking, setChecking] = React.useState(false);
  const [error,    setError]    = React.useState(null);

  const connect = async () => {
    setError(null);
    setChecking(true);
    try {
      const base = url.replace(/\/$/, '');
      const r = await fetch(`${base}/api/status?token=${encodeURIComponent(token)}`);
      if (!r.ok) { setError('Invalid token or server returned an error.'); return; }
      localStorage.setItem('nclaw_server', JSON.stringify({ url: base, token }));
      onConnected({ url: base, token });
    } catch {
      setError('Could not reach server. Check the URL and try again.');
    } finally {
      setChecking(false);
    }
  };

  const skipAndStart = () => {
    if (!url || !token) { setError('Enter server URL and token first.'); return; }
    const base = url.replace(/\/$/, '');
    localStorage.setItem('nclaw_server', JSON.stringify({ url: base, token }));
    onConnected({ url: base, token, startNew: true });
  };

  const onKey = (e) => { if (e.key === 'Enter') connect(); };

  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      height: '100vh', background: '#000814',
    }}>
      <div className="nc-panel glow" style={{ width: 420, fontFamily: 'var(--mono)' }}>
        <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--line-soft)' }}>
          <div className="label-tiny neonc">REMOTE CONTROL · CONNECT TO SERVER</div>
        </div>
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <div className="label" style={{ marginBottom: 5 }}>SERVER URL</div>
            <input
              value={url}
              onChange={e => setUrl(e.target.value)}
              onKeyDown={onKey}
              placeholder="https://my.server.com"
              style={{
                width: '100%', boxSizing: 'border-box', background: '#050508',
                border: '1px solid var(--line)', borderRadius: 4, padding: '7px 10px',
                color: 'var(--text)', fontFamily: 'var(--mono)', fontSize: 12, outline: 0,
              }}
            />
          </div>
          <div>
            <div className="label" style={{ marginBottom: 5 }}>DASHBOARD TOKEN</div>
            <input
              type="password"
              value={token}
              onChange={e => setToken(e.target.value)}
              onKeyDown={onKey}
              placeholder="your-dashboard-token"
              style={{
                width: '100%', boxSizing: 'border-box', background: '#050508',
                border: '1px solid var(--line)', borderRadius: 4, padding: '7px 10px',
                color: 'var(--text)', fontFamily: 'var(--mono)', fontSize: 12, outline: 0,
              }}
            />
          </div>
          {error && (
            <div style={{ color: 'var(--danger)', fontSize: 11 }}>{error}</div>
          )}
          <button
            onClick={connect}
            disabled={!url || !token || checking}
            style={{
              padding: '9px 0', background: 'var(--neon)', color: '#000',
              fontFamily: 'var(--mono)', fontSize: 12, fontWeight: 600,
              border: 0, borderRadius: 4, cursor: (!url || !token || checking) ? 'not-allowed' : 'pointer',
              opacity: (!url || !token || checking) ? 0.6 : 1,
            }}>
            {checking ? 'connecting...' : 'Connect & Continue'}
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ flex: 1, height: 1, background: 'var(--line-soft)' }} />
            <span className="muted" style={{ fontSize: 10 }}>or</span>
            <div style={{ flex: 1, height: 1, background: 'var(--line-soft)' }} />
          </div>
          <button
            onClick={skipAndStart}
            disabled={!url || !token}
            style={{
              padding: '7px 0', background: 'transparent', color: 'var(--muted)',
              fontFamily: 'var(--mono)', fontSize: 11,
              border: '1px solid var(--line-soft)', borderRadius: 4,
              cursor: (!url || !token) ? 'not-allowed' : 'pointer',
              opacity: (!url || !token) ? 0.5 : 1,
            }}>
            Skip validation · Start New Session
          </button>
        </div>
      </div>
    </div>
  );
};
```

- [ ] **Step 2: Commit**

```bash
git add src/dashboard/v2/src/page-connect.jsx
git commit -m "feat(pwa): add ConnectScreen component for remote server auth"
```

---

## Task 6: Gate routing in app.jsx for standalone PWA

**Files:**
- Modify: `src/dashboard/v2/src/app.jsx`
- Modify: `src/dashboard/NeuroClaw.html` (to `<script src>` the new file)

- [ ] **Step 1: Add standalone detection helpers at the top of `app.jsx`**

After the `TWEAK_DEFAULTS` block (around line 65) add:

```javascript
const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  navigator.standalone === true;

const getStoredServer = () => {
  try { return JSON.parse(localStorage.getItem('nclaw_server') || 'null'); } catch { return null; }
};
```

- [ ] **Step 2: Add `serverConfig` state to the `App` component**

Inside `App`, after the existing state declarations (around line 117), add:

```javascript
  const [serverConfig, setServerConfig] = React.useState(() =>
    isStandalone() ? getStoredServer() : 'local'
  );
```

- [ ] **Step 3: Add ConnectScreen gate to the `App` render**

In the `App` return, before the main `<>` fragment, add:

```javascript
  if (serverConfig === null) {
    return <ConnectScreen onConnected={(cfg) => {
      setServerConfig(cfg);
      window.__ncServer = cfg;
    }} />;
  }
```

When `serverConfig` is set, also store it on `window.__ncServer` so `SessionPicker` (Task 7) can read it without prop-drilling:

```javascript
  React.useEffect(() => {
    if (serverConfig && serverConfig !== 'local') {
      window.__ncServer = serverConfig;
    }
  }, [serverConfig]);
```

- [ ] **Step 4: Add `page-connect.jsx` to `NeuroClaw.html`**

Find the dashboard HTML file. The JSX files are loaded as `<script>` tags. Search for where other page files are included:

```bash
grep -n "page-terminal\|page-agents\|page-chat" src/dashboard/html.ts | head -5
```

In the same pattern, add a `<script src="/v2/src/page-connect.jsx">` tag immediately before the `<script src="/v2/src/page-terminal.jsx">` tag.

- [ ] **Step 5: Verify connect screen appears in standalone mode**

Install the PWA (Task 4), clear `localStorage.removeItem('nclaw_server')` in DevTools, then reopen the installed app. The connect screen should appear full-screen. Enter a valid server URL + token and verify it redirects to the normal dashboard.

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/v2/src/app.jsx src/dashboard/html.ts
git commit -m "feat(pwa): gate app routing on connect screen in standalone mode"
```

---

## Task 7: SessionPicker component in page-terminal.jsx

**Files:**
- Modify: `src/dashboard/v2/src/page-terminal.jsx`

- [ ] **Step 1: Update `TerminalTab` to accept `sessionId` and `remoteUrl`/`remoteToken` props**

Find `TerminalTab` (line 179). Update its props destructuring:

```javascript
const TerminalTab = ({ tabId, agentId, agentName, sessionId, remoteUrl, remoteToken, active, onWsStateChange }) => {
```

Update the WebSocket URL construction inside the component's `useEffect` (around line 196–197):

```javascript
    const host  = remoteUrl ? new URL(remoteUrl).host : location.host;
    const proto = (remoteUrl ? remoteUrl.startsWith('https') : location.protocol === 'https:') ? 'wss' : 'ws';
    const sessionParam = sessionId ? `&session=${encodeURIComponent(sessionId)}` : '';
    const tokenParam   = remoteToken ? `&token=${encodeURIComponent(remoteToken)}` : '';
    const url = `${proto}://${host}/api/terminal?agent=${agentId}${sessionParam}${tokenParam}`;
```

- [ ] **Step 2: Update tab data shape to include optional session + remote fields**

In `Terminal`, update `addTab` to accept the extra fields:

```javascript
  const addTab = (agent, opts = {}) => {
    const tab = {
      id: makeTabId(),
      agentId: agent.id,
      agentName: agent.name,
      sessionId: opts.sessionId ?? null,
      remoteUrl: opts.remoteUrl ?? null,
      remoteToken: opts.remoteToken ?? null,
    };
    setTabs(prev => [...prev, tab]);
    setActiveTabId(tab.id);
  };
```

Update the `TerminalTab` render in the `tabs.map(...)` block to pass the new props:

```javascript
            tabs.map(tab => (
              <TerminalTab
                key={tab.id}
                tabId={tab.id}
                agentId={tab.agentId}
                agentName={tab.agentName}
                sessionId={tab.sessionId}
                remoteUrl={tab.remoteUrl}
                remoteToken={tab.remoteToken}
                active={activeTabId === tab.id}
                onWsStateChange={(state) => setWsStates(prev => ({ ...prev, [tab.id]: state }))}
              />
            ))
```

- [ ] **Step 3: Add `SessionPicker` component**

Add the following before the `Terminal` component definition (around line 392):

```javascript
const SessionPicker = ({ onClose, onResume }) => {
  const server = window.__ncServer;
  const [sessions, setSessions] = React.useState([]);
  const [loading,  setLoading]  = React.useState(true);
  const [error,    setError]    = React.useState(null);

  const baseUrl   = server && server !== 'local' ? server.url : '';
  const authToken = server && server !== 'local' ? server.token : null;

  React.useEffect(() => {
    const url   = baseUrl ? `${baseUrl}/api/sessions` : '/api/sessions';
    const headers = authToken ? { 'x-dashboard-token': authToken } : {};
    fetch(url, { credentials: baseUrl ? 'omit' : 'same-origin', headers })
      .then(r => r.json())
      .then(data => { setSessions(Array.isArray(data) ? data : []); setLoading(false); })
      .catch(() => { setError('Failed to load sessions'); setLoading(false); });
  }, []);

  const relativeTime = (iso) => {
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (diff < 60)   return `${Math.round(diff)}s ago`;
    if (diff < 3600) return `${Math.round(diff / 60)}m ago`;
    return `${Math.round(diff / 3600)}h ago`;
  };

  const isActive = (s) => (Date.now() - new Date(s.updated_at).getTime()) < 5 * 60 * 1000;

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="nc-panel glow" onClick={e => e.stopPropagation()}
        style={{ width: 480, maxHeight: '75vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div className="label-tiny neonc">SESSIONS{baseUrl ? ` · ${new URL(baseUrl).hostname}` : ''}</div>
          {baseUrl && (
            <span className="muted mono" style={{ fontSize: 9, cursor: 'pointer' }}
              onClick={() => { localStorage.removeItem('nclaw_server'); window.__ncServer = null; window.location.reload(); }}>
              change server
            </span>
          )}
        </div>
        <div style={{ overflowY: 'auto', flex: 1 }}>
          {loading && <div className="mono muted" style={{ padding: '18px 16px', fontSize: 11 }}>// loading…</div>}
          {error   && <div style={{ padding: '18px 16px', color: 'var(--danger)', fontFamily: 'var(--mono)', fontSize: 11 }}>{error}</div>}
          {!loading && !error && sessions.length === 0 && (
            <div className="mono muted" style={{ padding: '18px 16px', fontSize: 11 }}>// no sessions yet</div>
          )}
          {sessions.map(s => (
            <div key={s.id} className="mono"
              style={{ padding: '10px 16px', borderBottom: '1px dashed rgba(0,183,255,0.06)', display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {s.title || s.id.slice(0, 12) + '…'}
                </div>
                <div className="muted" style={{ fontSize: 10, marginTop: 2 }}>
                  {s.message_count} msg · {relativeTime(s.updated_at)}
                </div>
              </div>
              {isActive(s) && (
                <span style={{ padding: '2px 6px', background: 'rgba(0,183,255,0.12)', color: 'var(--neon)', borderRadius: 3, fontSize: 9 }}>active</span>
              )}
              <button className="nc-btn" onClick={() => onResume(s)}
                style={{ padding: '4px 10px', fontSize: 10, flexShrink: 0 }}>
                Resume
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
```

- [ ] **Step 4: Wire `SessionPicker` into `Terminal`**

In the `Terminal` component, add state and a "Sessions" button:

```javascript
  const [pickerOpen,    setPickerOpen]    = React.useState(false);
  const [sessionPickerOpen, setSessionPickerOpen] = React.useState(false);
```

(Note: `pickerOpen` already exists for the agent picker. Add `sessionPickerOpen` as a new state var.)

Add a "sessions" button to the tab bar, next to `+ new`, only when there's a stored server config:

```javascript
            {window.__ncServer && (
              <div onClick={() => setSessionPickerOpen(true)}
                style={{ padding: '8px 12px', color: 'var(--neon-2)', fontFamily: 'var(--mono)', fontSize: 11, display: 'flex', alignItems: 'center', cursor: 'pointer', borderBottom: '2px solid transparent' }}>
                sessions
              </div>
            )}
```

Handle resume inside `Terminal`:

```javascript
  const resumeSession = (session) => {
    const server = window.__ncServer;
    const agents = window.NC_DATA.AGENTS || [];
    const agent = (session.agent_id && agents.find(a => a.id === session.agent_id))
      ?? agents.find(a => a.name === 'Alfred' && (a.status === 'active' || a.status === 'live'))
      ?? agents.find(a => a.status === 'active' || a.status === 'live');
    if (!agent) return;
    addTab(agent, {
      sessionId: session.id,
      remoteUrl:   server && server !== 'local' ? server.url   : null,
      remoteToken: server && server !== 'local' ? server.token : null,
    });
    setSessionPickerOpen(false);
  };
```

Add the picker render at the bottom of `Terminal`'s return, alongside `AgentPickerModal`:

```javascript
      {sessionPickerOpen && (
        <SessionPicker
          onClose={() => setSessionPickerOpen(false)}
          onResume={resumeSession}
        />
      )}
```

- [ ] **Step 5: Verify session resume works**

```bash
npm run dashboard
```

1. Open Terminal tab → click "sessions" (visible only when `window.__ncServer` is set — set it manually in DevTools: `window.__ncServer = { url: 'http://localhost:3141', token: 'change-me' }` to test).
2. Confirm session list loads.
3. Click Resume on a session — confirm a new tab opens in the REPL and connects with the correct session ID in the WebSocket URL (visible in DevTools Network tab).

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/v2/src/page-terminal.jsx
git commit -m "feat(terminal): add SessionPicker with remote session resume via WebSocket"
```

---

## Self-Review Notes

- Spec §3 (Install App button): covered by Task 4 ✓
- Spec §4 (ConnectScreen, standalone gate, localStorage): covered by Tasks 5 + 6 ✓
- Spec §5 (SessionPicker, session list, resume): covered by Task 7 ✓
- Spec §6 (component architecture): `page-connect.jsx` is a separate file imported by `app.jsx` ✓; `CliToolsPanel`, `InstallAppButton`, `SessionPicker` all live in `page-terminal.jsx` ✓
- Spec §7 error handling: retry button in CliToolsPanel ✓; unreachable server shows error in ConnectScreen ✓; resume failure handled by existing WebSocket error path in TerminalTab ✓; `archived` tools excluded from `getCliTools()` default query ✓
- `CliToolCard` receives `features` (array) and `install` (string | null) — the `CliToolsPanel` map correctly parses `tool.features` JSON and maps `tool.install_command → install` before passing to `CliToolCard` ✓
- `addTab` in Task 7 Step 2 uses default `opts = {}` — backward-compatible with `AgentPickerModal` which calls `addTab(agent)` without opts ✓

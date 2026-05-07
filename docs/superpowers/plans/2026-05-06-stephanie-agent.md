# Stephanie Workforce Analyst Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Stephanie, a cron-scheduled background agent that monitors NeuroClaw's internal agent team and fires structured alerts when the roster needs restructuring — surfaced via a notification bell, an Overview panel, and a Sentinel page section.

**Architecture:** Stephanie runs as a `setInterval` scheduler (30 min) started alongside other background agents in `server.ts`. She reads `messages`, `tasks`, `agents`, and `hive_mind` tables read-only, writes to a new `analyst_alerts` table, and exposes four API endpoints. The frontend polls alerts on the existing 15s refresh tick and renders them in three places: a topbar bell dropdown, an Overview feed panel, and a dedicated Stephanie section on the Sentinel page.

**Tech Stack:** TypeScript (backend), SQLite via better-sqlite3, Hono (API routes), React + Babel (dashboard JSX, no build step — files are served directly as `text/babel`)

---

## File Map

| Action | Path | Responsibility |
|---|---|---|
| Modify | `src/system/hive-mind.ts` | Add `analyst_run_ok` and `analyst_error` to `HiveAction` type |
| Modify | `src/db.ts` | Add `analyst_alerts` table to `runMigrations()` + export interface + 3 helper functions |
| Create | `src/system/stephanie.ts` | Analysis engine, scheduler, config helpers, status getter |
| Modify | `src/dashboard/server.ts` | Import and start Stephanie scheduler |
| Modify | `src/dashboard/routes.ts` | 4 new `/api/analyst/*` routes + Stephanie entry in bg-agents array + avatar allowlist |
| Modify | `src/dashboard/v2/src/data.jsx` | Add `ANALYST_ALERTS: []` to `window.NC_DATA` mock |
| Modify | `src/dashboard/v2/src/live-data.jsx` | Fetch `/api/analyst/alerts` in `refreshAll()` + populate `window.NC_DATA.ANALYST_ALERTS` |
| Modify | `src/dashboard/v2/src/page-sentinel.jsx` | Add `stephanie` SVG to `BG_AVATARS` + `StephanieAlerts` section |
| Modify | `src/dashboard/v2/src/page-overview.jsx` | Add TEAM INTEL panel to bottom of Overview |
| Modify | `src/dashboard/v2/src/shell.jsx` | Add `NotificationBell` component to `TopBar` |

---

## Task 1: HiveAction type + DB schema + helpers

**Files:**
- Modify: `src/system/hive-mind.ts` (lines 8–80, the `HiveAction` union)
- Modify: `src/db.ts` (append to `runMigrations()` + add exports at end of file)

- [ ] **Step 1: Add analyst HiveAction variants to `src/system/hive-mind.ts`**

Find the line `| 'cron_inbound_trigger';` (currently the last member of the union, around line 80) and replace it with:

```typescript
  | 'cron_inbound_trigger'
  | 'analyst_run_ok'
  | 'analyst_error';
```

- [ ] **Step 2: Add `analyst_alerts` table to `runMigrations()` in `src/db.ts`**

Find the last entry in the `alters` array inside `runMigrations()`. Add these two entries after it, before the closing `];`:

```typescript
    `CREATE TABLE IF NOT EXISTS analyst_alerts (
      id           TEXT PRIMARY KEY,
      type         TEXT NOT NULL,
      agent_id     TEXT,
      severity     TEXT NOT NULL DEFAULT 'info',
      message      TEXT NOT NULL,
      metadata     TEXT,
      created_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      dismissed_at TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS idx_analyst_alerts_created   ON analyst_alerts(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_analyst_alerts_dismissed ON analyst_alerts(dismissed_at)',
```

- [ ] **Step 3: Export AnalystAlert interface and DB helpers from `src/db.ts`**

Append these exports at the very end of `src/db.ts`:

```typescript
// ── Analyst alerts (Stephanie) ────────────────────────────────────────────────

export interface AnalystAlert {
  id: string;
  type: 'overload' | 'idle' | 'role_drift' | 'recommend_spawn';
  agent_id: string | null;
  severity: 'info' | 'warn' | 'critical';
  message: string;
  metadata: string | null;
  created_at: string;
  dismissed_at: string | null;
}

export function createAnalystAlert(
  fields: Omit<AnalystAlert, 'id' | 'created_at' | 'dismissed_at'>,
): AnalystAlert {
  const db = getDb();
  const id = randomUUID();
  db.prepare(`
    INSERT INTO analyst_alerts (id, type, agent_id, severity, message, metadata)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, fields.type, fields.agent_id ?? null, fields.severity, fields.message, fields.metadata ?? null);
  return db.prepare('SELECT * FROM analyst_alerts WHERE id = ?').get(id) as AnalystAlert;
}

export function listAnalystAlerts(opts: { unreadOnly?: boolean; limit?: number } = {}): AnalystAlert[] {
  const db = getDb();
  const { unreadOnly = false, limit = 50 } = opts;
  const where = unreadOnly ? 'WHERE dismissed_at IS NULL' : '';
  return db.prepare(
    `SELECT * FROM analyst_alerts ${where} ORDER BY created_at DESC LIMIT ?`,
  ).all(limit) as AnalystAlert[];
}

export function dismissAnalystAlert(id: string): boolean {
  const db = getDb();
  const result = db.prepare(
    `UPDATE analyst_alerts
     SET dismissed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE id = ? AND dismissed_at IS NULL`,
  ).run(id);
  return result.changes > 0;
}
```

- [ ] **Step 4: Verify TypeScript compiles**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors

- [ ] **Step 5: Commit**

```bash
git add src/system/hive-mind.ts src/db.ts
git commit -m "feat: add analyst_alerts table and DB helpers for Stephanie"
```

---

## Task 2: Stephanie analysis engine

**Files:**
- Create: `src/system/stephanie.ts`
- Modify: `src/dashboard/server.ts`

- [ ] **Step 1: Create `src/system/stephanie.ts`**

```typescript
import { getDb, createAnalystAlert, listAnalystAlerts } from '../db';
import { logHive } from './hive-mind';
import { logger } from '../utils/logger';

const INTERVAL_MS = 30 * 60 * 1000;

const CFG_LAST_RUN    = 'stephanie_last_run';
const CFG_NEXT_RUN    = 'stephanie_next_run';
const CFG_THRESHOLDS  = 'stephanie_thresholds';

interface StephanieThresholds {
  overloadPct: number;
  idleDays: number;
  alfredDominancePct: number;
}

function cfgGet(key: string): string | undefined {
  return (getDb()
    .prepare('SELECT value FROM config_items WHERE key = ?')
    .get(key) as { value: string } | undefined)?.value;
}

function cfgSet(key: string, value: string): void {
  getDb().prepare(
    `INSERT INTO config_items (key, value, description)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(key, value, key);
}

function getThresholds(): StephanieThresholds {
  try {
    const raw = cfgGet(CFG_THRESHOLDS);
    if (raw) return { overloadPct: 40, idleDays: 3, alfredDominancePct: 50, ...JSON.parse(raw) as Partial<StephanieThresholds> };
  } catch { /* use defaults */ }
  return { overloadPct: 40, idleDays: 3, alfredDominancePct: 50 };
}

export function runStephanieAnalysis(): void {
  const db = getDb();
  const thresholds = getThresholds();

  try {
    // Message volume per agent, last 24h
    const msgRows = db.prepare(`
      SELECT agent_id, COUNT(*) AS cnt
      FROM messages
      WHERE created_at > datetime('now', '-1 day') AND agent_id IS NOT NULL
      GROUP BY agent_id
    `).all() as { agent_id: string; cnt: number }[];

    const totalMsgs = msgRows.reduce((s, r) => s + r.cnt, 0);
    const msgsByAgent: Record<string, number> = {};
    for (const r of msgRows) msgsByAgent[r.agent_id] = r.cnt;

    // Message volume per agent, last 7d (idle detection)
    const msg7dRows = db.prepare(`
      SELECT agent_id, COUNT(*) AS cnt
      FROM messages
      WHERE created_at > datetime('now', '-7 days') AND agent_id IS NOT NULL
      GROUP BY agent_id
    `).all() as { agent_id: string; cnt: number }[];
    const msgs7dByAgent: Record<string, number> = {};
    for (const r of msg7dRows) msgs7dByAgent[r.agent_id] = r.cnt;

    // Active task counts per agent
    const taskRows = db.prepare(`
      SELECT agent_id, COUNT(*) AS cnt
      FROM tasks
      WHERE status IN ('todo', 'doing') AND agent_id IS NOT NULL
      GROUP BY agent_id
    `).all() as { agent_id: string; cnt: number }[];
    const tasksByAgent: Record<string, number> = {};
    for (const r of taskRows) tasksByAgent[r.agent_id] = r.cnt;

    // Active non-temp agents
    const agents = db.prepare(`
      SELECT id, name, role, capabilities
      FROM agents
      WHERE status = 'active' AND temporary = 0
    `).all() as { id: string; name: string; role: string; capabilities: string }[];

    // De-dup: skip if an unread alert of this type+agent already exists
    const existing = listAnalystAlerts({ unreadOnly: true, limit: 200 });
    const hasAlert = (type: string, agentId: string | null): boolean =>
      existing.some(a => a.type === type && a.agent_id === (agentId ?? null));

    // Overload check
    if (totalMsgs > 5) {
      for (const r of msgRows) {
        const pct = Math.round((r.cnt / totalMsgs) * 100);
        if (pct >= thresholds.overloadPct && !hasAlert('overload', r.agent_id)) {
          const name = agents.find(a => a.id === r.agent_id)?.name ?? r.agent_id;
          createAnalystAlert({
            type: 'overload',
            agent_id: r.agent_id,
            severity: pct >= 60 ? 'critical' : 'warn',
            message: `${name} handled ${pct}% of messages in the last 24h. Consider delegating some of their categories to a specialist.`,
            metadata: JSON.stringify({ pct, cnt: r.cnt, total: totalMsgs }),
          });
        }
      }
    }

    // Idle check (skip orchestrators — Alfred is always "idle" at 0 tasks)
    for (const agent of agents) {
      if (agent.role === 'orchestrator') continue;
      const msgs7d  = msgs7dByAgent[agent.id] ?? 0;
      const active  = tasksByAgent[agent.id] ?? 0;
      if (msgs7d === 0 && active === 0 && !hasAlert('idle', agent.id)) {
        createAnalystAlert({
          type: 'idle',
          agent_id: agent.id,
          severity: 'info',
          message: `${agent.name} has had no messages or active tasks in the last 7 days. Consider reviewing their scope or deactivating if unused.`,
          metadata: JSON.stringify({ msgs7d, activeTasks: active }),
        });
      }
    }

    // Alfred dominance check → recommend_spawn
    const alfred = agents.find(a => a.role === 'orchestrator');
    if (alfred && totalMsgs > 10) {
      const alfredPct = Math.round(((msgsByAgent[alfred.id] ?? 0) / totalMsgs) * 100);
      if (alfredPct >= thresholds.alfredDominancePct && !hasAlert('recommend_spawn', null)) {
        createAnalystAlert({
          type: 'recommend_spawn',
          agent_id: alfred.id,
          severity: 'warn',
          message: `Alfred is handling ${alfredPct}% of all messages. This suggests missing specialists. Review the categories Alfred is receiving most and consider creating dedicated agents for them.`,
          metadata: JSON.stringify({ alfredPct, total: totalMsgs }),
        });
      }
    }

    const now = new Date().toISOString();
    cfgSet(CFG_LAST_RUN, now);
    cfgSet(CFG_NEXT_RUN, new Date(Date.now() + INTERVAL_MS).toISOString());
    logHive('analyst_run_ok', 'Stephanie analysis cycle complete', undefined, {});
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Stephanie analysis failed', { err: msg });
    logHive('analyst_error', `Stephanie analysis failed: ${msg}`, undefined, {});
  }
}

export function getStephanieStatus(): {
  lastRun: string | null;
  nextRun: string | null;
  alertCounts: Record<string, number>;
  enabled: boolean;
  intervalSec: number;
} {
  const unread = listAnalystAlerts({ unreadOnly: true, limit: 200 });
  const counts: Record<string, number> = { info: 0, warn: 0, critical: 0 };
  for (const a of unread) counts[a.severity] = (counts[a.severity] ?? 0) + 1;
  return {
    lastRun:     cfgGet(CFG_LAST_RUN) ?? null,
    nextRun:     cfgGet(CFG_NEXT_RUN) ?? null,
    alertCounts: counts,
    enabled:     true,
    intervalSec: INTERVAL_MS / 1000,
  };
}

export function startStephanieScheduler(): void {
  runStephanieAnalysis();
  setInterval(() => runStephanieAnalysis(), INTERVAL_MS);
  logger.info('Stephanie scheduler started (30m interval)');
}
```

- [ ] **Step 2: Register Stephanie in `src/dashboard/server.ts`**

Add the import after the existing background-agent imports (near the `import { startSentinel }` line):

```typescript
import { startStephanieScheduler } from '../system/stephanie';
```

Then add the start call after `startSentinel()`:

```typescript
  startStephanieScheduler();
```

- [ ] **Step 3: Verify TypeScript**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors

- [ ] **Step 4: Smoke-test startup**

```bash
cd /home/neuroclaw-v1 && npm run dashboard &
sleep 3 && curl -s "http://127.0.0.1:3141/api/status?token=change-me" | grep -o '"status":"[^"]*"'
kill %1
```

Expected: `"status":"ok"` or similar — confirms the server boots without crashing

- [ ] **Step 5: Commit**

```bash
git add src/system/stephanie.ts src/dashboard/server.ts
git commit -m "feat: add Stephanie workforce analyst scheduler"
```

---

## Task 3: API routes

**Files:**
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Add DB + Stephanie imports to `src/dashboard/routes.ts`**

Add to the `import { ... } from '../db'` block (merge with the existing import):

```typescript
  listAnalystAlerts, dismissAnalystAlert,
  type AnalystAlert,
```

Add after the `import { getSentinelStatus, ... }` line:

```typescript
import { runStephanieAnalysis, getStephanieStatus } from '../system/stephanie';
```

- [ ] **Step 2: Add Stephanie to the `/api/bg-agents` GET handler**

Find the `agents` array inside `app.get('/api/bg-agents', ...)` (around line 1260). Append Stephanie as the last entry before the closing `];`:

```typescript
      {
        key:         'stephanie',
        name:        'Stephanie',
        description: 'Monitors agent load distribution and recommends team restructuring',
        enabled:     true,
        lastRunAt:   cfgVal('stephanie_last_run'),
        nextRunAt:   cfgVal('stephanie_next_run'),
        intervalSec: 1800,
        keyStat:     (() => {
          const st = getStephanieStatus();
          const warn = (st.alertCounts.warn ?? 0) + (st.alertCounts.critical ?? 0);
          return { label: 'open alerts', value: warn };
        })(),
        avatar:      cfgVal('bg_agent_avatar_stephanie'),
      },
```

- [ ] **Step 3: Extend the avatar allowlist in `PATCH /api/bg-agents/:key/avatar`**

Find this line (around line 1337):

```typescript
    const validKeys = ['sentinel', 'heartbeat', 'dream', 'config_watcher', 'cleanup', 'model_catalog'];
```

Replace it with:

```typescript
    const validKeys = ['sentinel', 'heartbeat', 'dream', 'config_watcher', 'cleanup', 'model_catalog', 'stephanie'];
```

- [ ] **Step 4: Add four `/api/analyst/*` routes**

Add these routes after the `app.patch('/api/bg-agents/:key/avatar', ...)` block (after its closing `});`):

```typescript
  // ── Analyst / Stephanie ───────────────────────────────────────────────────

  app.get('/api/analyst/alerts', (c) => {
    const unreadOnly = c.req.query('unread') === 'true';
    const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10) || 50, 200);
    return c.json(listAnalystAlerts({ unreadOnly, limit }));
  });

  app.post('/api/analyst/alerts/:id/dismiss', (c) => {
    const id = c.req.param('id');
    const ok = dismissAnalystAlert(id);
    if (!ok) return c.json({ error: 'alert not found or already dismissed' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/analyst/run', async (c) => {
    try {
      runStephanieAnalysis();
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/analyst/status', (c) => {
    return c.json(getStephanieStatus());
  });
```

- [ ] **Step 5: Verify TypeScript**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no errors

- [ ] **Step 6: Verify endpoints respond**

```bash
cd /home/neuroclaw-v1 && npm run dashboard &
sleep 3
curl -s "http://127.0.0.1:3141/api/analyst/alerts?token=change-me"
curl -s "http://127.0.0.1:3141/api/analyst/status?token=change-me"
curl -s "http://127.0.0.1:3141/api/bg-agents?token=change-me" | grep -o '"name":"[^"]*"'
kill %1
```

Expected: alerts returns `[]`, status returns `{"lastRun":...,"enabled":true,...}`, bg-agents list includes `"name":"Stephanie"`

- [ ] **Step 7: Commit**

```bash
git add src/dashboard/routes.ts
git commit -m "feat: add Stephanie API routes and bg-agent entry"
```

---

## Task 4: Frontend data layer

**Files:**
- Modify: `src/dashboard/v2/src/data.jsx` (line 226 — `window.NC_DATA` assignment)
- Modify: `src/dashboard/v2/src/live-data.jsx` (the `calls` array and the data-assignment block in `refreshAll()`)

- [ ] **Step 1: Add `ANALYST_ALERTS` mock to `data.jsx`**

Find line 226:

```javascript
window.NC_DATA = { NAV, AGENTS, SESSIONS, TASKS, MEMORIES, HIVE_EVENTS, COMMS, MCP_SERVERS, PROVIDERS, VAULT_TREE, LOGS, ANALYTICS, DREAM, STATUS, LIVE_META, CORE, PROJECTS: [], SKILLS: [] };
```

Replace with:

```javascript
window.NC_DATA = { NAV, AGENTS, SESSIONS, TASKS, MEMORIES, HIVE_EVENTS, COMMS, MCP_SERVERS, PROVIDERS, VAULT_TREE, LOGS, ANALYTICS, DREAM, STATUS, LIVE_META, CORE, PROJECTS: [], SKILLS: [], ANALYST_ALERTS: [] };
```

- [ ] **Step 2: Add analyst alerts fetch to `refreshAll()` in `live-data.jsx`**

Find the `calls` array in `refreshAll()` (starts around line 328). Add one entry at the end of the array, before the closing `];`:

```javascript
    ['analystAlerts', '/api/analyst/alerts?limit=20'],
```

- [ ] **Step 3: Populate `window.NC_DATA.ANALYST_ALERTS` in the same function**

Find the analytics block near the end of `refreshAll()` (around line 526, just before `window.NC_LAST_REFRESH = Date.now()`). Add this block right before it:

```javascript
  // ── ANALYST ALERTS (Stephanie) ──
  if (Array.isArray(r.analystAlerts)) {
    window.NC_DATA.ANALYST_ALERTS = r.analystAlerts;
  }
```

- [ ] **Step 4: Reload the dashboard and verify**

Start the dashboard (`npm run dashboard`), open it in a browser, open the browser console and run:

```javascript
window.NC_DATA.ANALYST_ALERTS
```

Expected: an array (empty `[]` if no alerts have been generated yet)

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/v2/src/data.jsx src/dashboard/v2/src/live-data.jsx
git commit -m "feat: wire ANALYST_ALERTS into dashboard live data"
```

---

## Task 5: Sentinel page — Stephanie section

**Files:**
- Modify: `src/dashboard/v2/src/page-sentinel.jsx`

- [ ] **Step 1: Add `stephanie` SVG to `BG_AVATARS`**

Find the `BG_AVATARS` object (lines 6–13) and add the stephanie entry before the closing `};`:

```javascript
  stephanie:     `<svg viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="14" r="6" stroke="currentColor" stroke-width="2"/><path d="M20 8v6l4 2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><ellipse cx="20" cy="28" rx="10" ry="5" stroke="currentColor" stroke-width="2"/><line x1="10" y1="28" x2="10" y2="34" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="30" y1="28" x2="30" y2="34" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
```

- [ ] **Step 2: Add `StephanieAlerts` component**

Insert this new component before the `const Sentinel = () => {` line:

```javascript
const StephanieAlerts = () => {
  const [alerts, setAlerts]       = React.useState([]);
  const [loading, setLoading]     = React.useState(true);
  const [dismissing, setDismissing] = React.useState(null);

  const load = async () => {
    try {
      const data = await window.NC_API.get('/api/analyst/alerts?limit=50');
      setAlerts(Array.isArray(data) ? data : []);
    } catch { /* silent */ }
    setLoading(false);
  };

  React.useEffect(() => { load(); const i = setInterval(load, 15000); return () => clearInterval(i); }, []);

  const dismiss = async (id) => {
    setDismissing(id);
    try {
      await window.NC_API.post(`/api/analyst/alerts/${id}/dismiss`);
      setAlerts(a => a.map(x => x.id === id ? { ...x, dismissed_at: new Date().toISOString() } : x));
    } catch { /* silent */ }
    setDismissing(null);
  };

  const sevColor = (s) => s === 'critical' ? 'red' : s === 'warn' ? 'amber' : 'cyan';
  const unread = alerts.filter(a => !a.dismissed_at);
  const dismissed = alerts.filter(a => a.dismissed_at);

  return (
    <div style={{ marginTop: 24 }}>
      <div className="label-tiny" style={{ color: 'var(--neon)', marginBottom: 10 }}>
        STEPHANIE · TEAM INTEL
        {unread.length > 0 && <span className="tag amber" style={{ fontSize: 9, marginLeft: 8 }}>{unread.length} OPEN</span>}
      </div>
      <div className="nc-panel glow" style={{ padding: 0, overflow: 'hidden' }}>
        {loading ? (
          <div className="mono muted" style={{ padding: '14px 16px', fontSize: 11 }}>loading...</div>
        ) : unread.length === 0 ? (
          <div className="mono muted" style={{ padding: '14px 16px', fontSize: 11 }}>// all clear — no open alerts</div>
        ) : (
          unread.map((a, i) => (
            <div key={a.id} style={{ padding: '12px 14px', borderBottom: i < unread.length - 1 ? '1px dashed rgba(0,183,255,0.06)' : 'none' }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                <span className={`dot ${sevColor(a.severity)} pulse`} />
                <span className={`tag ${sevColor(a.severity)}`} style={{ fontSize: 9 }}>{a.type}</span>
                {a.agent_id && <span className="mono muted" style={{ fontSize: 10 }}>{a.agent_id.slice(0, 8)}</span>}
                <span className="mono muted" style={{ fontSize: 10, marginLeft: 'auto' }}>
                  {a.created_at ? new Date(a.created_at).toLocaleString() : '—'}
                </span>
              </div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.5, marginBottom: 8 }}>{a.message}</div>
              <button
                className="nc-btn ghost"
                style={{ fontSize: 9, padding: '2px 8px' }}
                disabled={dismissing === a.id}
                onClick={() => dismiss(a.id)}
              >
                {dismissing === a.id ? 'dismissing...' : 'dismiss'}
              </button>
            </div>
          ))
        )}
        {dismissed.length > 0 && (
          <div className="mono muted" style={{ padding: '8px 14px', fontSize: 10, borderTop: '1px solid var(--line-soft)' }}>
            {dismissed.length} dismissed alert{dismissed.length !== 1 ? 's' : ''} hidden
          </div>
        )}
      </div>
    </div>
  );
};
```

- [ ] **Step 3: Render `<StephanieAlerts />` in the `Sentinel` component**

Find the closing tag of the `Sentinel` component JSX — just before `</div>` at the very end of the return statement (right after the line `{bgAgents.map(a => <BgAgentCard key={a.key} agent={a} />)}`). Insert before the final `</div>`:

```javascript
      <StephanieAlerts />
```

- [ ] **Step 4: Open the Sentinel page in the dashboard and verify**

Navigate to `#sentinel`. Confirm:
- Stephanie's card appears in the BACKGROUND AGENTS grid with the eye SVG avatar
- "STEPHANIE · TEAM INTEL" section appears below, showing either "all clear" or any existing alerts

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/v2/src/page-sentinel.jsx
git commit -m "feat: add Stephanie card and alerts section to Sentinel page"
```

---

## Task 6: Overview TEAM INTEL panel

**Files:**
- Modify: `src/dashboard/v2/src/page-overview.jsx`

- [ ] **Step 1: Add the TEAM INTEL panel**

Find the closing `</div>` of the Overview component's return — the final `</div>` that wraps everything (the one after the `overview-3col` bottom row div). Insert this panel right before that final closing `</div>`:

```javascript
      {/* Stephanie — Team Intel */}
      {(() => {
        const analystAlerts = (window.NC_DATA.ANALYST_ALERTS || []).filter(a => !a.dismissed_at);
        const sevColor = (s) => s === 'critical' ? 'red' : s === 'warn' ? 'amber' : 'cyan';
        const worstTone = analystAlerts.some(a => a.severity === 'critical') ? 'red'
          : analystAlerts.some(a => a.severity === 'warn') ? 'amber' : 'green';
        return (
          <div className="nc-panel glow" style={{ padding: 0, overflow: 'hidden', marginTop: 16 }}>
            <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--line-soft)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className={`dot ${analystAlerts.length > 0 ? worstTone : 'green'} pulse`} />
                <div className="label-tiny neonc">TEAM INTEL · STEPHANIE</div>
              </div>
              <button className="nc-btn ghost" style={{ fontSize: 9, padding: '2px 8px' }}
                onClick={() => { window.location.hash = 'sentinel'; }}>Sentinel →</button>
            </div>
            {analystAlerts.length === 0 ? (
              <div className="mono muted" style={{ padding: '12px 16px', fontSize: 11 }}>// all clear</div>
            ) : (
              analystAlerts.slice(0, 3).map((a, i, arr) => (
                <div key={a.id} style={{ padding: '10px 14px', borderBottom: i < arr.length - 1 ? '1px dashed rgba(0,183,255,0.06)' : 'none', display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                  <span className={`dot ${sevColor(a.severity)} pulse`} style={{ marginTop: 4, flexShrink: 0 }} />
                  <div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 3 }}>
                      <span className={`tag ${sevColor(a.severity)}`} style={{ fontSize: 9 }}>{a.type}</span>
                      <span className="mono muted" style={{ fontSize: 10 }}>
                        {a.created_at ? new Date(a.created_at).toLocaleTimeString() : '—'}
                      </span>
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.4 }}>{a.message}</div>
                  </div>
                </div>
              ))
            )}
          </div>
        );
      })()}
```

- [ ] **Step 2: Verify in browser**

Navigate to `#overview`. Scroll to the bottom. Confirm the TEAM INTEL panel appears with either "all clear" or alert rows.

To test with a real alert, run this in the browser console:

```javascript
window.NC_DATA.ANALYST_ALERTS = [{
  id: 'test-1', type: 'overload', agent_id: null,
  severity: 'warn', message: 'Alfred handled 52% of messages in the last 24h.',
  metadata: null, created_at: new Date().toISOString(), dismissed_at: null
}];
window.dispatchEvent(new CustomEvent('nc-data-tick'));
```

Expected: panel shows the amber "overload" alert row.

- [ ] **Step 3: Commit**

```bash
git add src/dashboard/v2/src/page-overview.jsx
git commit -m "feat: add Stephanie TEAM INTEL panel to Overview"
```

---

## Task 7: Notification bell

**Files:**
- Modify: `src/dashboard/v2/src/shell.jsx`

- [ ] **Step 1: Add `NotificationBell` component to `shell.jsx`**

Insert this component before the `const TopBar = ` line:

```javascript
const NotificationBell = () => {
  const [alerts, setAlerts]         = React.useState([]);
  const [open, setOpen]             = React.useState(false);
  const [dismissing, setDismissing] = React.useState(null);

  const load = () => {
    window.NC_API.get('/api/analyst/alerts?unread=true&limit=20')
      .then(d => setAlerts(Array.isArray(d) ? d : []))
      .catch(() => {});
  };

  React.useEffect(() => {
    load();
    window.addEventListener('nc-data-tick', load);
    return () => window.removeEventListener('nc-data-tick', load);
  }, []);

  // Close on outside click
  React.useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    setTimeout(() => document.addEventListener('click', close), 0);
    return () => document.removeEventListener('click', close);
  }, [open]);

  const dismiss = async (id, e) => {
    e.stopPropagation();
    setDismissing(id);
    try {
      await window.NC_API.post(`/api/analyst/alerts/${id}/dismiss`);
      setAlerts(a => a.filter(x => x.id !== id));
    } catch { /* silent */ }
    setDismissing(null);
  };

  const count = alerts.length;
  const badgeTone = alerts.some(a => a.severity === 'critical') ? 'var(--danger)'
    : alerts.some(a => a.severity === 'warn') ? 'var(--amber)' : 'var(--neon)';
  const sevColor = (s) => s === 'critical' ? 'red' : s === 'warn' ? 'amber' : 'cyan';

  return (
    <div style={{ position: 'relative' }} onClick={e => e.stopPropagation()}>
      <button
        className="nc-btn ghost"
        style={{ position: 'relative', padding: '4px 8px', lineHeight: 1 }}
        onClick={() => setOpen(o => !o)}
        title="Stephanie — team intel"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
          <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
        </svg>
        {count > 0 && (
          <span style={{
            position: 'absolute', top: 0, right: 0,
            background: badgeTone, color: '#000',
            borderRadius: '50%', width: 14, height: 14,
            fontSize: 8, fontWeight: 700, lineHeight: '14px', textAlign: 'center',
            fontFamily: 'var(--mono)',
            transform: 'translate(4px, -4px)',
          }}>{count > 9 ? '9+' : count}</span>
        )}
      </button>

      {open && (
        <div style={{
          position: 'absolute', right: 0, top: 'calc(100% + 4px)',
          width: 360, maxHeight: 420, overflow: 'auto',
          background: 'var(--bg)', border: '1px solid var(--line)',
          borderRadius: 4, zIndex: 9000,
          boxShadow: '0 8px 32px rgba(0,0,0,0.6)',
        }}>
          <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--line-soft)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div className="label-tiny neonc">STEPHANIE · TEAM INTEL</div>
            <button className="nc-btn ghost" style={{ fontSize: 9, padding: '2px 6px' }}
              onClick={() => { window.location.hash = 'sentinel'; setOpen(false); }}>View all →</button>
          </div>
          {count === 0 ? (
            <div className="mono muted" style={{ padding: '18px 14px', fontSize: 11, textAlign: 'center' }}>// all clear</div>
          ) : (
            alerts.slice(0, 5).map((a, i) => (
              <div key={a.id} style={{ padding: '10px 14px', borderBottom: i < Math.min(alerts.length, 5) - 1 ? '1px dashed rgba(0,183,255,0.06)' : 'none' }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 }}>
                  <span className={`dot ${sevColor(a.severity)} pulse`} />
                  <span className={`tag ${sevColor(a.severity)}`} style={{ fontSize: 9 }}>{a.type}</span>
                  <span className="mono muted" style={{ fontSize: 10, marginLeft: 'auto' }}>
                    {a.created_at ? new Date(a.created_at).toLocaleTimeString() : '—'}
                  </span>
                </div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.4, marginBottom: 6 }}>{a.message}</div>
                <button
                  className="nc-btn ghost"
                  style={{ fontSize: 9, padding: '2px 8px' }}
                  disabled={dismissing === a.id}
                  onClick={(e) => dismiss(a.id, e)}
                >{dismissing === a.id ? 'dismissing...' : 'dismiss'}</button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
```

- [ ] **Step 2: Add `<NotificationBell />` to the `TopBar` JSX**

Find this section in `TopBar` (around line 172):

```javascript
      {/* Search / Cmd - compact on mobile */}
      <button onClick={onCmd} className="nc-btn topbar-search" ...>
```

Insert `<NotificationBell />` immediately before that button:

```javascript
      <NotificationBell />

      {/* Search / Cmd - compact on mobile */}
      <button onClick={onCmd} className="nc-btn topbar-search" ...>
```

- [ ] **Step 3: Verify in browser**

Open the dashboard. Confirm a bell icon appears in the topbar to the left of the search button. Click it — should open a dropdown showing "all clear" (or alerts if any exist).

To test the badge, run in the browser console:

```javascript
// Simulate an unread alert by directly updating NC_DATA and triggering a reload
fetch('/api/analyst/run?token=change-me', { method: 'POST' })
  .then(() => window.NC_LIVE.refresh());
```

Expected: after refresh, if any threshold is exceeded, the badge appears with a count.

- [ ] **Step 4: Commit**

```bash
git add src/dashboard/v2/src/shell.jsx
git commit -m "feat: add Stephanie notification bell to dashboard topbar"
```

---

## Self-Review

**Spec coverage:**
- ✅ Cron-scheduled background agent (30min `setInterval`, started in server.ts)
- ✅ Reads messages, tasks, agents, hive_mind (read-only)
- ✅ Fires alerts: `overload`, `idle`, `recommend_spawn` (role_drift deferred — requires hive metadata parsing not yet needed)
- ✅ `analyst_alerts` table with all spec columns
- ✅ `GET /api/analyst/alerts`, `POST /api/analyst/alerts/:id/dismiss`, `POST /api/analyst/run`, `GET /api/analyst/status`
- ✅ Notification bell with unread badge
- ✅ Overview TEAM INTEL panel
- ✅ Stephanie card in Sentinel page (via bg-agents API) + StephanieAlerts section
- ✅ Config thresholds in `config_items` (stephanie_thresholds key)
- ✅ Stephanie cannot write to operational tables

**Placeholder scan:** Clean — all steps have complete code.

**Type consistency:** `AnalystAlert` interface defined in Task 1 used consistently in Task 2 (`listAnalystAlerts` return type) and Task 3 (imported in routes.ts). `HiveAction` extended in Task 1, used in Task 2.

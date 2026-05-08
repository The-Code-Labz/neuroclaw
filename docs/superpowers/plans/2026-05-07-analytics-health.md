# Analytics & Health Monitoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a background log-analyzer daemon, a LogAnalyst LLM agent, a new Health dashboard page, and wire real data into the Analytics page.

**Architecture:** A TypeScript daemon (`src/system/log-analyzer.ts`) scans the log file every 5 minutes and writes detected downtime windows to a new `downtime_events` DB table. A `LogAnalyst` specialist agent is seeded with four tools (query errors, query downtime, search log lines, get error timeline). A new `page-health.jsx` dashboard page shows the uptime timeline, error breakdown, downtime list, recent errors table, and a LogAnalyst mini-chat. The existing Analytics page is updated to pull real heatmap, tokens, and error count data.

**Tech Stack:** TypeScript, better-sqlite3, Hono, React (inline JSX in dashboard bundle), Zod (tool schemas)

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `src/db.ts` | Modify | Add `downtime_events` migration, CRUD helpers, seed LogAnalyst agent |
| `src/system/analytics.ts` | Modify | Add `getHealthSummary()`, `getDowntimeEvents()`, `getUptimeTimeline()` |
| `src/system/log-analyzer.ts` | Create | Background daemon — detects heartbeat gaps, error spikes, discord offline, provider failures |
| `src/dashboard/server.ts` | Modify | Import + call `startLogAnalyzer()` on startup |
| `src/index.ts` | Modify | Import + call `startLogAnalyzer()` on startup |
| `src/tools/schemas.ts` | Modify | Add 4 LogAnalyst tool Zod schemas |
| `src/tools/registry.ts` | Modify | Add 4 LogAnalyst tool handlers |
| `src/dashboard/routes.ts` | Modify | Add `/api/health/summary`, `/api/health/downtime`, `/api/health/timeline` routes |
| `src/dashboard/v2/src/live-data.jsx` | Modify | Add 3 health endpoints to refresh loop + map `NC_DATA.HEALTH` |
| `src/dashboard/v2/src/data.jsx` | Modify | Add Health page to OBSERVE nav group |
| `src/dashboard/v2/src/app.jsx` | Modify | Register `health` page in `PAGES` map |
| `src/dashboard/v2/src/page-health.jsx` | Create | Health page: stats, timeline bar, error chart, downtime list, errors table, LogAnalyst chat |
| `src/dashboard/v2/src/page-analytics.jsx` | Modify | Replace `Math.random()` heatmap, add 6th error stat card |

---

## Task 1: Add `downtime_events` table and CRUD helpers to `db.ts`

**Files:**
- Modify: `src/db.ts`

- [ ] **Step 1: Add the migration**

  In `src/db.ts`, inside the `runMigrations()` function, find the `alters` array and append these entries at the end of the array (before the closing `]`):

  ```typescript
    `CREATE TABLE IF NOT EXISTS downtime_events (
      id                TEXT PRIMARY KEY,
      type              TEXT NOT NULL,
      started_at        TEXT NOT NULL,
      ended_at          TEXT,
      duration_minutes  REAL,
      severity          TEXT DEFAULT 'warning',
      summary           TEXT,
      metadata          TEXT,
      created_at        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )`,
    'CREATE INDEX IF NOT EXISTS idx_downtime_started ON downtime_events(started_at)',
  ```

- [ ] **Step 2: Add the TypeScript interface and CRUD helpers**

  Near the bottom of `src/db.ts` (after the existing analytics helpers), add:

  ```typescript
  // ── Downtime events ──────────────────────────────────────────────────────

  export interface DowntimeEvent {
    id: string;
    type: 'heartbeat_gap' | 'error_spike' | 'discord_offline' | 'provider_failure';
    started_at: string;
    ended_at: string | null;
    duration_minutes: number | null;
    severity: 'warning' | 'critical';
    summary: string | null;
    metadata: string | null;
    created_at: string;
  }

  export function insertDowntimeEvent(
    event: Omit<DowntimeEvent, 'created_at'>
  ): void {
    const db = getDb();
    db.prepare(`
      INSERT OR IGNORE INTO downtime_events
        (id, type, started_at, ended_at, duration_minutes, severity, summary, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.id, event.type, event.started_at, event.ended_at ?? null,
      event.duration_minutes ?? null, event.severity,
      event.summary ?? null, event.metadata ? JSON.stringify(event.metadata) : null,
    );
  }

  export function closeDowntimeEvent(id: string, endedAt: string, durationMinutes: number): void {
    const db = getDb();
    db.prepare(`
      UPDATE downtime_events SET ended_at = ?, duration_minutes = ? WHERE id = ?
    `).run(endedAt, durationMinutes, id);
  }

  export function getOpenDowntimeEvent(type: DowntimeEvent['type']): DowntimeEvent | null {
    const db = getDb();
    return (db.prepare(`
      SELECT * FROM downtime_events WHERE type = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1
    `).get(type) as DowntimeEvent | undefined) ?? null;
  }
  ```

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

  Expected: no new errors (ignore pre-existing errors if any).

- [ ] **Step 4: Commit**

  ```bash
  git add src/db.ts
  git commit -m "feat: add downtime_events table migration and CRUD helpers"
  ```

---

## Task 2: Add health query functions to `analytics.ts`

**Files:**
- Modify: `src/system/analytics.ts`

- [ ] **Step 1: Add the HealthSummary interface and import**

  At the top of `src/system/analytics.ts`, after the existing imports, add:

  ```typescript
  import type { DowntimeEvent } from '../db';
  ```

  Then add the interface after the existing `SystemHealthStats` interface:

  ```typescript
  export interface HealthSummary {
    uptime_pct:       number;
    downtime_count:   number;
    errors_24h:       number;
    warnings_24h:     number;
    last_incident_at: string | null;
  }

  export interface UptimeSegment {
    started_at:  string;
    ended_at:    string;
    status:      'up' | 'down' | 'degraded';
    event_type?: string;
    duration_minutes?: number;
  }
  ```

- [ ] **Step 2: Add the three new query functions**

  Append to the bottom of `src/system/analytics.ts`:

  ```typescript
  export function getHealthSummary(): HealthSummary {
    const db = getDb();

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const now = new Date().toISOString();

    const downtimeRows = safeAll<{ started_at: string; ended_at: string | null; duration_minutes: number | null }>(db, `
      SELECT started_at, ended_at, duration_minutes FROM downtime_events
      WHERE started_at >= '${sevenDaysAgo}'
    `);

    const totalMinutes = 7 * 24 * 60;
    const downMinutes = downtimeRows.reduce((sum, r) => sum + (r.duration_minutes ?? 0), 0);
    const uptime_pct = Math.max(0, Math.min(100, ((totalMinutes - downMinutes) / totalMinutes) * 100));

    const errors_24h = safeCount(db, `
      SELECT COUNT(*) as count FROM analytics_events
      WHERE event_type IN ('log_error', 'server_error', 'discord_error')
        AND json_extract(data, '$.level') != 'warn'
        AND created_at >= datetime('now', '-24 hours')
    `);

    const warnings_24h = safeCount(db, `
      SELECT COUNT(*) as count FROM analytics_events
      WHERE event_type = 'log_error'
        AND json_extract(data, '$.level') = 'warn'
        AND created_at >= datetime('now', '-24 hours')
    `);

    const lastIncident = safeAll<{ started_at: string }>(db,
      "SELECT started_at FROM downtime_events ORDER BY started_at DESC LIMIT 1"
    );

    return {
      uptime_pct: Math.round(uptime_pct * 10) / 10,
      downtime_count: downtimeRows.length,
      errors_24h,
      warnings_24h,
      last_incident_at: lastIncident[0]?.started_at ?? null,
    };
  }

  export function getDowntimeEvents(days = 30): DowntimeEvent[] {
    const db = getDb();
    return safeAll<DowntimeEvent>(db, `
      SELECT * FROM downtime_events
      WHERE started_at >= datetime('now', '-${days} days')
      ORDER BY started_at DESC
      LIMIT 100
    `);
  }

  export function getUptimeTimeline(days = 7): UptimeSegment[] {
    const db = getDb();
    const windowStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const now = new Date().toISOString();

    const events = safeAll<DowntimeEvent>(db, `
      SELECT * FROM downtime_events
      WHERE started_at >= '${windowStart}'
      ORDER BY started_at ASC
    `);

    if (events.length === 0) {
      return [{ started_at: windowStart, ended_at: now, status: 'up' }];
    }

    const segments: UptimeSegment[] = [];
    let cursor = windowStart;

    for (const ev of events) {
      if (ev.started_at > cursor) {
        segments.push({ started_at: cursor, ended_at: ev.started_at, status: 'up' });
      }
      const status: 'down' | 'degraded' = ev.severity === 'critical' ? 'down' : 'degraded';
      segments.push({
        started_at: ev.started_at,
        ended_at: ev.ended_at ?? now,
        status,
        event_type: ev.type,
        duration_minutes: ev.duration_minutes ?? undefined,
      });
      cursor = ev.ended_at ?? now;
    }

    if (cursor < now) {
      segments.push({ started_at: cursor, ended_at: now, status: 'up' });
    }

    return segments;
  }
  ```

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

  Expected: no new errors.

- [ ] **Step 4: Commit**

  ```bash
  git add src/system/analytics.ts
  git commit -m "feat: add getHealthSummary, getDowntimeEvents, getUptimeTimeline to analytics"
  ```

---

## Task 3: Create the log-analyzer daemon

**Files:**
- Create: `src/system/log-analyzer.ts`

- [ ] **Step 1: Create the file**

  Create `src/system/log-analyzer.ts` with this content:

  ```typescript
  import { randomUUID } from 'crypto';
  import { getDb, insertDowntimeEvent, closeDowntimeEvent, getOpenDowntimeEvent } from '../db';
  import { readRecentLogLines } from '../utils/logger';
  import { logger } from '../utils/logger';

  const CURSOR_KEY = 'log_analyzer_last_run_at';
  const RUN_INTERVAL_MS = 5 * 60 * 1000;

  // Thresholds
  const HEARTBEAT_GAP_MINUTES = 3;
  const ERROR_SPIKE_WINDOW_MS = 2 * 60 * 1000;
  const ERROR_SPIKE_COUNT = 5;
  const ERROR_SPIKE_CRITICAL = 10;
  const CLUSTER_WINDOW_MS = 5 * 60 * 1000;

  function getLastRunAt(): string {
    const db = getDb();
    const row = db.prepare('SELECT value FROM config_items WHERE key = ?').get(CURSOR_KEY) as { value: string } | undefined;
    return row?.value ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  }

  function setLastRunAt(iso: string): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO config_items (key, value, description) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(CURSOR_KEY, iso, 'Log analyzer last run timestamp');
  }

  function detectHeartbeatGaps(since: string): void {
    const db = getDb();
    const beats = db.prepare(`
      SELECT created_at FROM analytics_events
      WHERE event_type = 'heartbeat_batch'
        AND created_at >= ?
      ORDER BY created_at ASC
    `).all(since) as Array<{ created_at: string }>;

    const now = new Date();

    for (let i = 0; i < beats.length - 1; i++) {
      const a = new Date(beats[i].created_at);
      const b = new Date(beats[i + 1].created_at);
      const gapMin = (b.getTime() - a.getTime()) / 60000;
      if (gapMin >= HEARTBEAT_GAP_MINUTES) {
        insertDowntimeEvent({
          id: randomUUID(),
          type: 'heartbeat_gap',
          started_at: beats[i].created_at,
          ended_at: beats[i + 1].created_at,
          duration_minutes: Math.round(gapMin * 10) / 10,
          severity: gapMin >= 10 ? 'critical' : 'warning',
          summary: `Heartbeat gap of ${Math.round(gapMin)}m detected`,
          metadata: null,
        });
      }
    }

    // Check if heartbeat is currently missing (open gap from last beat to now)
    if (beats.length > 0) {
      const last = new Date(beats[beats.length - 1].created_at);
      const sinceLastMin = (now.getTime() - last.getTime()) / 60000;
      if (sinceLastMin >= HEARTBEAT_GAP_MINUTES) {
        const open = getOpenDowntimeEvent('heartbeat_gap');
        if (!open) {
          insertDowntimeEvent({
            id: randomUUID(),
            type: 'heartbeat_gap',
            started_at: beats[beats.length - 1].created_at,
            ended_at: null,
            duration_minutes: null,
            severity: sinceLastMin >= 10 ? 'critical' : 'warning',
            summary: 'Heartbeat gap ongoing',
            metadata: null,
          });
        }
      } else {
        // Close any open heartbeat gap
        const open = getOpenDowntimeEvent('heartbeat_gap');
        if (open) {
          const durationMin = (now.getTime() - new Date(open.started_at).getTime()) / 60000;
          closeDowntimeEvent(open.id, now.toISOString(), Math.round(durationMin * 10) / 10);
        }
      }
    }
  }

  function detectErrorSpikes(since: string): void {
    const lines = readRecentLogLines(2000);
    const sinceMs = new Date(since).getTime();
    const errorLines = lines.filter(l => l.lvl === 'ERROR' && new Date(l.t).getTime() >= sinceMs);

    if (errorLines.length === 0) return;

    const timestamps = errorLines.map(l => new Date(l.t).getTime()).sort((a, b) => a - b);
    let windowStart = 0;

    while (windowStart < timestamps.length) {
      const t0 = timestamps[windowStart];
      let windowEnd = windowStart;
      while (windowEnd < timestamps.length && timestamps[windowEnd] - t0 <= ERROR_SPIKE_WINDOW_MS) {
        windowEnd++;
      }
      const count = windowEnd - windowStart;
      if (count >= ERROR_SPIKE_COUNT) {
        const startedAt = new Date(t0).toISOString();
        const endedAt   = new Date(timestamps[windowEnd - 1]).toISOString();
        const durationMin = (timestamps[windowEnd - 1] - t0) / 60000;
        insertDowntimeEvent({
          id: randomUUID(),
          type: 'error_spike',
          started_at: startedAt,
          ended_at: endedAt,
          duration_minutes: Math.max(1, Math.round(durationMin * 10) / 10),
          severity: count >= ERROR_SPIKE_CRITICAL ? 'critical' : 'warning',
          summary: `${count} errors in ${Math.round(durationMin + 1)}m window`,
          metadata: null,
        });
        windowStart = windowEnd;
      } else {
        windowStart++;
      }
    }
  }

  function detectDiscordOffline(since: string): void {
    const db = getDb();
    const events = db.prepare(`
      SELECT created_at FROM analytics_events
      WHERE event_type = 'discord_error' AND created_at >= ?
      ORDER BY created_at ASC
    `).all(since) as Array<{ created_at: string }>;

    if (events.length === 0) return;

    let clusterStart = new Date(events[0].created_at);
    let clusterEnd   = clusterStart;

    for (let i = 1; i < events.length; i++) {
      const t = new Date(events[i].created_at);
      if (t.getTime() - clusterEnd.getTime() <= CLUSTER_WINDOW_MS) {
        clusterEnd = t;
      } else {
        const durationMin = (clusterEnd.getTime() - clusterStart.getTime()) / 60000;
        insertDowntimeEvent({
          id: randomUUID(),
          type: 'discord_offline',
          started_at: clusterStart.toISOString(),
          ended_at: clusterEnd.toISOString(),
          duration_minutes: Math.max(1, Math.round(durationMin * 10) / 10),
          severity: 'warning',
          summary: 'Discord error cluster',
          metadata: null,
        });
        clusterStart = t;
        clusterEnd   = t;
      }
    }

    const finalDuration = (clusterEnd.getTime() - clusterStart.getTime()) / 60000;
    insertDowntimeEvent({
      id: randomUUID(),
      type: 'discord_offline',
      started_at: clusterStart.toISOString(),
      ended_at: clusterEnd.toISOString(),
      duration_minutes: Math.max(1, Math.round(finalDuration * 10) / 10),
      severity: 'warning',
      summary: 'Discord error cluster',
      metadata: null,
    });
  }

  function detectProviderFailures(since: string): void {
    const lines = readRecentLogLines(2000);
    const sinceMs = new Date(since).getTime();
    const PATTERNS = ['5xx', '503', '502', '504', 'timeout', 'ECONNREFUSED', 'provider error', 'rate limit'];
    const providerLines = lines.filter(l => {
      if (new Date(l.t).getTime() < sinceMs) return false;
      const lower = l.msg.toLowerCase();
      return PATTERNS.some(p => lower.includes(p));
    });

    if (providerLines.length === 0) return;

    const timestamps = providerLines.map(l => new Date(l.t).getTime()).sort((a, b) => a - b);
    let clusterStart = timestamps[0];
    let clusterEnd   = timestamps[0];

    for (let i = 1; i < timestamps.length; i++) {
      if (timestamps[i] - clusterEnd <= CLUSTER_WINDOW_MS) {
        clusterEnd = timestamps[i];
      } else {
        const durationMin = (clusterEnd - clusterStart) / 60000;
        insertDowntimeEvent({
          id: randomUUID(),
          type: 'provider_failure',
          started_at: new Date(clusterStart).toISOString(),
          ended_at:   new Date(clusterEnd).toISOString(),
          duration_minutes: Math.max(1, Math.round(durationMin * 10) / 10),
          severity: 'warning',
          summary: 'Provider error cluster',
          metadata: null,
        });
        clusterStart = timestamps[i];
        clusterEnd   = timestamps[i];
      }
    }

    const finalDuration = (clusterEnd - clusterStart) / 60000;
    insertDowntimeEvent({
      id: randomUUID(),
      type: 'provider_failure',
      started_at: new Date(clusterStart).toISOString(),
      ended_at:   new Date(clusterEnd).toISOString(),
      duration_minutes: Math.max(1, Math.round(finalDuration * 10) / 10),
      severity: 'warning',
      summary: 'Provider error cluster',
      metadata: null,
    });
  }

  function runAnalysis(): void {
    try {
      const since = getLastRunAt();
      detectHeartbeatGaps(since);
      detectErrorSpikes(since);
      detectDiscordOffline(since);
      detectProviderFailures(since);
      setLastRunAt(new Date().toISOString());
    } catch (err) {
      logger.warn('log-analyzer: analysis run failed', { err: err instanceof Error ? err.message : err });
    }
  }

  export function startLogAnalyzer(): void {
    runAnalysis();
    setInterval(runAnalysis, RUN_INTERVAL_MS);
    logger.info('log-analyzer: started (5-minute interval)');
  }
  ```

- [ ] **Step 2: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

  Expected: no new errors.

- [ ] **Step 3: Commit**

  ```bash
  git add src/system/log-analyzer.ts
  git commit -m "feat: add log-analyzer daemon for downtime/error-spike detection"
  ```

---

## Task 4: Wire `startLogAnalyzer()` into server.ts and index.ts

**Files:**
- Modify: `src/dashboard/server.ts`
- Modify: `src/index.ts`

- [ ] **Step 1: Add import + call in server.ts**

  In `src/dashboard/server.ts`, find the block of startup imports near the top (where `startCleanupScheduler`, `startHeartbeatScheduler`, `startSentinel` are imported). Add:

  ```typescript
  import { startLogAnalyzer } from '../system/log-analyzer';
  ```

  Then find the startup block where `startCleanupScheduler()`, `startHeartbeatScheduler()`, `startSentinel()` are called and add:

  ```typescript
  startLogAnalyzer();
  ```

  immediately after `startSentinel();`.

- [ ] **Step 2: Add import + call in index.ts**

  In `src/index.ts`, find the existing scheduler/heartbeat imports and add:

  ```typescript
  import { startLogAnalyzer } from './system/log-analyzer';
  ```

  Then find where the schedulers are started and add `startLogAnalyzer();` in the same block.

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

  Expected: no new errors.

- [ ] **Step 4: Commit**

  ```bash
  git add src/dashboard/server.ts src/index.ts
  git commit -m "feat: start log-analyzer daemon on server and CLI startup"
  ```

---

## Task 5: Add LogAnalyst tool schemas

**Files:**
- Modify: `src/tools/schemas.ts`

- [ ] **Step 1: Add the four tool schemas**

  At the bottom of `src/tools/schemas.ts`, add:

  ```typescript
  // ── LogAnalyst tools ──────────────────────────────────────────────────────

  export const getRecentErrorsShape = {
    hours: z.number().int().min(1).max(168).optional()
            .describe('How many hours back to look (default 24, max 168).'),
  };
  export const getRecentErrorsSchema = z.object(getRecentErrorsShape);

  export const getDowntimeWindowsShape = {
    hours: z.number().int().min(1).max(720).optional()
            .describe('How many hours back to look (default 168 / 7 days).'),
  };
  export const getDowntimeWindowsSchema = z.object(getDowntimeWindowsShape);

  export const searchLogLinesShape = {
    query: z.string().describe('Substring to search for in log messages.'),
    limit: z.number().int().min(1).max(200).optional().describe('Max results (default 50).'),
  };
  export const searchLogLinesSchema = z.object(searchLogLinesShape);

  export const getErrorTimelineShape = {
    hours: z.number().int().min(1).max(168).optional()
            .describe('How many hours back (default 24). Returns one bucket per hour.'),
  };
  export const getErrorTimelineSchema = z.object(getErrorTimelineShape);
  ```

- [ ] **Step 2: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

- [ ] **Step 3: Commit**

  ```bash
  git add src/tools/schemas.ts
  git commit -m "feat: add LogAnalyst tool schemas"
  ```

---

## Task 6: Add LogAnalyst tool handlers to the registry

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Add the imports at the top of registry.ts**

  Find the existing import block in `src/tools/registry.ts` and add:

  ```typescript
  import {
    getRecentErrorsSchema, getRecentErrorsShape,
    getDowntimeWindowsSchema, getDowntimeWindowsShape,
    searchLogLinesSchema, searchLogLinesShape,
    getErrorTimelineSchema, getErrorTimelineShape,
  } from './schemas';
  import { getDowntimeEvents } from '../system/analytics';
  import { readFilteredLogLines } from '../utils/logger';
  import { getDb } from '../db';
  ```

  (Only add what isn't already imported.)

- [ ] **Step 2: Add the four tool handlers to the registry array**

  In `src/tools/registry.ts`, find the `export const registry: ToolDef[] = [` array and add these four entries before the closing `];`:

  ```typescript
  // ── LogAnalyst tools ──────────────────────────────────────────────────────
  {
    name:        'get_recent_errors',
    description: 'Get recent errors and warnings from the NeuroClaw log. Returns up to 100 events.',
    schema:      getRecentErrorsSchema,
    shape:       getRecentErrorsShape,
    handler: async ({ hours = 24 }) => {
      const db = getDb();
      const rows = db.prepare(`
        SELECT
          id, event_type,
          json_extract(data, '$.source')  as source,
          COALESCE(json_extract(data, '$.message'), json_extract(data, '$.reason'), '') as message,
          COALESCE(json_extract(data, '$.level'), 'error') as level,
          created_at
        FROM analytics_events
        WHERE event_type IN ('log_error', 'server_error', 'discord_error')
          AND created_at >= datetime('now', '-${hours} hours')
        ORDER BY created_at DESC
        LIMIT 100
      `).all();
      return rows;
    },
  },
  {
    name:        'get_downtime_windows',
    description: 'Get detected downtime windows (heartbeat gaps, error spikes, discord offline, provider failures).',
    schema:      getDowntimeWindowsSchema,
    shape:       getDowntimeWindowsShape,
    handler: async ({ hours = 168 }) => {
      const days = Math.ceil(hours / 24);
      return getDowntimeEvents(days);
    },
  },
  {
    name:        'search_log_lines',
    description: 'Search log lines by substring. Returns matching lines from logs/neuroclaw.log.',
    schema:      searchLogLinesSchema,
    shape:       searchLogLinesShape,
    handler: async ({ query, limit = 50 }) => {
      const lines = readFilteredLogLines(limit, [], query);
      return lines;
    },
  },
  {
    name:        'get_error_timeline',
    description: 'Get hourly error counts for the past N hours. Useful for spotting error spikes over time.',
    schema:      getErrorTimelineSchema,
    shape:       getErrorTimelineShape,
    handler: async ({ hours = 24 }) => {
      const db = getDb();
      return db.prepare(`
        SELECT
          strftime('%Y-%m-%d %H:00', created_at) as hour,
          COUNT(*) as count
        FROM analytics_events
        WHERE event_type IN ('log_error', 'server_error', 'discord_error')
          AND created_at >= datetime('now', '-${hours} hours')
        GROUP BY strftime('%Y-%m-%d %H:00', created_at)
        ORDER BY hour ASC
      `).all();
    },
  },
  ```

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

- [ ] **Step 4: Commit**

  ```bash
  git add src/tools/registry.ts
  git commit -m "feat: add LogAnalyst tool handlers to registry"
  ```

---

## Task 7: Seed the LogAnalyst agent in `db.ts`

**Files:**
- Modify: `src/db.ts`

- [ ] **Step 1: Add LogAnalyst to the `SUB_AGENTS` array**

  In `src/db.ts`, find the `SUB_AGENTS` array (the one containing `Researcher`, `Coder`, `Planner`). Add this entry:

  ```typescript
  {
    name: 'LogAnalyst',
    description: 'Analyzes NeuroClaw logs, errors, and downtime. Ask it about error patterns, incidents, and root causes.',
    role: 'specialist',
    capabilities: ['logs', 'errors', 'downtime', 'analytics'],
    systemPrompt:
      'You are LogAnalyst, NeuroClaw\'s log intelligence specialist.\n\n' +
      'You have tools to:\n' +
      '- get_recent_errors(hours?) — fetch recent errors/warnings from analytics_events\n' +
      '- get_downtime_windows(hours?) — fetch detected downtime windows\n' +
      '- search_log_lines(query, limit?) — substring-search the live log file\n' +
      '- get_error_timeline(hours?) — hourly error counts for spotting spikes\n\n' +
      'When asked about errors or incidents:\n' +
      '1. Use get_recent_errors or get_downtime_windows to retrieve data first\n' +
      '2. Identify patterns: which source is most error-prone, when did spikes occur\n' +
      '3. Give a concise summary with actionable findings\n' +
      '4. Suggest likely root causes based on error messages\n\n' +
      'Be direct and data-driven. One or two paragraphs max unless detail is requested.',
  },
  ```

- [ ] **Step 2: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

- [ ] **Step 3: Commit**

  ```bash
  git add src/db.ts
  git commit -m "feat: seed LogAnalyst specialist agent"
  ```

---

## Task 8: Add `/api/health/*` routes to `routes.ts`

**Files:**
- Modify: `src/dashboard/routes.ts`

- [ ] **Step 1: Add the import**

  In `src/dashboard/routes.ts`, find the analytics import line and extend it:

  ```typescript
  import {
    getAnalyticsSummary, getSystemHealthStats, getRecentErrors,
    getMessageSparkline, getTopTools, getActivityHeatmap,
    getHealthSummary, getDowntimeEvents, getUptimeTimeline,
  } from '../system/analytics';
  ```

- [ ] **Step 2: Add the three routes**

  In `src/dashboard/routes.ts`, find the analytics routes section (near `app.get('/api/analytics', ...)`) and add these three routes after the existing analytics block:

  ```typescript
  // ── Health endpoints ──────────────────────────────────────────────────────

  app.get('/api/health/summary', (c) => {
    try { return c.json(getHealthSummary()); }
    catch (e) { return c.json({ error: String(e) }, 500); }
  });

  app.get('/api/health/downtime', (c) => {
    try {
      const days = Math.min(90, parseInt(c.req.query('days') || '30', 10));
      return c.json(getDowntimeEvents(days));
    } catch (e) { return c.json({ error: String(e) }, 500); }
  });

  app.get('/api/health/timeline', (c) => {
    try {
      const days = Math.min(30, parseInt(c.req.query('days') || '7', 10));
      return c.json(getUptimeTimeline(days));
    } catch (e) { return c.json({ error: String(e) }, 500); }
  });
  ```

- [ ] **Step 3: Type-check**

  ```bash
  cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -20
  ```

- [ ] **Step 4: Commit**

  ```bash
  git add src/dashboard/routes.ts
  git commit -m "feat: add /api/health/summary, /downtime, /timeline routes"
  ```

---

## Task 9: Wire health endpoints into `live-data.jsx` and `data.jsx`

**Files:**
- Modify: `src/dashboard/v2/src/live-data.jsx`
- Modify: `src/dashboard/v2/src/data.jsx`

- [ ] **Step 1: Add health endpoints to the `refreshAll` fetch list**

  In `src/dashboard/v2/src/live-data.jsx`, find the `refreshAll` function — it has the array of `[key, url]` pairs. Add these three entries to the array (after the existing `recentErrors` line):

  ```javascript
  ['healthSummary',  '/api/health/summary'],
  ['downtimeEvents', '/api/health/downtime?days=7'],
  ['uptimeTimeline', '/api/health/timeline?days=7'],
  ```

- [ ] **Step 2: Map the health data into `NC_DATA.HEALTH`**

  In `src/dashboard/v2/src/live-data.jsx`, find the `// ── RECENT ERRORS ──` comment block (near the bottom of the refresh handler). After that block, add:

  ```javascript
  // ── HEALTH ──
  if (r.healthSummary || r.downtimeEvents || r.uptimeTimeline) {
    window.NC_DATA.HEALTH = {
      summary:  r.healthSummary  ?? window.NC_DATA.HEALTH?.summary  ?? null,
      downtime: r.downtimeEvents ?? window.NC_DATA.HEALTH?.downtime ?? [],
      timeline: r.uptimeTimeline ?? window.NC_DATA.HEALTH?.timeline ?? [],
    };
  }
  ```

- [ ] **Step 3: Initialize `HEALTH` in `data.jsx` stub**

  In `src/dashboard/v2/src/data.jsx`, find the `window.NC_DATA = { ... }` assignment at the bottom of the file. Add `HEALTH: null,` to the object so the initial render doesn't crash before the first fetch:

  ```javascript
  window.NC_DATA = { NAV, AGENTS, SESSIONS, TASKS, MEMORIES, HIVE_EVENTS, COMMS, COMMS_NOTES: [], NOTIFICATIONS: [], MCP_SERVERS, PROVIDERS, VAULT_TREE, LOGS, ANALYTICS, DREAM, STATUS, LIVE_META, CORE, PROJECTS: [], SKILLS: [], ANALYST_ALERTS: [], HEALTH: null };
  ```

  (Replace the existing `window.NC_DATA = { ... }` line — just add `HEALTH: null` to the end of the object.)

- [ ] **Step 4: Commit**

  ```bash
  git add src/dashboard/v2/src/live-data.jsx src/dashboard/v2/src/data.jsx
  git commit -m "feat: wire health endpoints into live-data refresh loop"
  ```

---

## Task 10: Create `page-health.jsx`

**Files:**
- Create: `src/dashboard/v2/src/page-health.jsx`

- [ ] **Step 1: Create the file**

  Create `src/dashboard/v2/src/page-health.jsx`:

  ```jsx
  /* Health — uptime timeline, error breakdown, downtime events, LogAnalyst chat */
  const Health = () => {
    const health  = window.NC_DATA.HEALTH;
    const summary = health?.summary;
    const downtime = health?.downtime ?? [];
    const timeline = health?.timeline ?? [];
    const errors   = window.NC_DATA.RECENT_ERRORS ?? [];

    // LogAnalyst mini-chat state
    const [chatMsgs, setChatMsgs] = React.useState([]);
    const [chatInput, setChatInput] = React.useState('');
    const [chatBusy, setChatBusy] = React.useState(false);
    const chatBottomRef = React.useRef(null);

    React.useEffect(() => {
      if (chatBottomRef.current) chatBottomRef.current.scrollIntoView({ behavior: 'smooth' });
    }, [chatMsgs]);

    const sendChat = async () => {
      const msg = chatInput.trim();
      if (!msg || chatBusy) return;
      setChatInput('');
      setChatMsgs(prev => [...prev, { role: 'user', text: msg }]);
      setChatBusy(true);

      try {
        // Find LogAnalyst agent id
        const agents = window.NC_DATA.AGENTS ?? [];
        const analyst = agents.find(a => a.name === 'LogAnalyst');
        const token = new URLSearchParams(location.search).get('token') || '';

        const resp = await fetch(`/api/chat?token=${token}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: msg, agentId: analyst?.id ?? null }),
        });

        if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let reply = '';

        setChatMsgs(prev => [...prev, { role: 'assistant', text: '' }]);

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            try {
              const ev = JSON.parse(line.slice(6));
              if (ev.type === 'chunk') {
                reply += ev.content ?? '';
                setChatMsgs(prev => {
                  const next = [...prev];
                  next[next.length - 1] = { role: 'assistant', text: reply };
                  return next;
                });
              }
            } catch { /* ignore parse errors */ }
          }
        }
      } catch (err) {
        setChatMsgs(prev => [...prev, { role: 'assistant', text: `Error: ${err.message}` }]);
      } finally {
        setChatBusy(false);
      }
    };

    // Severity color
    const sevColor = (sev) => sev === 'critical' ? 'var(--danger)' : 'var(--amber)';
    const typeLabel = (t) => ({ heartbeat_gap: 'Heartbeat Gap', error_spike: 'Error Spike', discord_offline: 'Discord Offline', provider_failure: 'Provider Failure' }[t] || t);

    // Uptime timeline bar
    const TimelineBar = () => {
      if (timeline.length === 0) return (
        <div className="grid-bg" style={{ height: 24, border: '1px solid var(--line-soft)', borderRadius: 2, background: 'rgba(0,255,100,0.08)' }}/>
      );
      const tStart = new Date(timeline[0].started_at).getTime();
      const tEnd   = new Date(timeline[timeline.length - 1].ended_at).getTime();
      const total  = tEnd - tStart || 1;
      return (
        <div style={{ display: 'flex', height: 24, gap: 1 }}>
          {timeline.map((seg, i) => {
            const s = new Date(seg.started_at).getTime();
            const e = new Date(seg.ended_at).getTime();
            const pct = ((e - s) / total) * 100;
            const bg = seg.status === 'up' ? 'rgba(0,255,100,0.5)'
                     : seg.status === 'down' ? 'var(--danger)'
                     : 'var(--amber)';
            const tip = seg.status === 'up' ? 'Online'
                      : `${typeLabel(seg.event_type)} — ${seg.duration_minutes ?? '?'}m`;
            return (
              <div key={i} title={tip}
                   style={{ width: `${Math.max(0.5, pct)}%`, background: bg, borderRadius: 1, cursor: 'default' }}/>
            );
          })}
        </div>
      );
    };

    // Error breakdown by source
    const errorsBySource = React.useMemo(() => {
      const map = {};
      errors.forEach(e => {
        const src = e.source || 'unknown';
        map[src] = (map[src] || 0) + 1;
      });
      return Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([src, count]) => ({ src, count }));
    }, [errors]);
    const maxErrCount = errorsBySource[0]?.count || 1;

    const uptimePct  = summary?.uptime_pct ?? 100;
    const dtCount    = summary?.downtime_count ?? downtime.length;
    const errors24h  = summary?.errors_24h ?? 0;
    const warnings24h = summary?.warnings_24h ?? 0;
    const lastAt     = summary?.last_incident_at;
    const lastLabel  = lastAt ? (() => {
      const diffMin = Math.round((Date.now() - new Date(lastAt).getTime()) / 60000);
      if (diffMin < 60) return `${diffMin}m ago`;
      if (diffMin < 1440) return `${Math.round(diffMin / 60)}h ago`;
      return `${Math.round(diffMin / 1440)}d ago`;
    })() : 'None';

    return (
      <div>
        <PageHeader title="Health" subtitle="// uptime · errors · downtime · log analyst" right={
          <button className="nc-btn" onClick={() => window.NC_LIVE.refresh()}>
            <Icon name="refresh" size={12}/> Refresh
          </button>
        }/>

        {/* Stat row */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 12, marginBottom: 16 }}>
          <StatCard label="UPTIME 7D" value={`${uptimePct}%`} tone={uptimePct >= 99 ? 'green' : uptimePct >= 95 ? 'amber' : 'red'}/>
          <StatCard label="DOWNTIME EVENTS" value={dtCount} tone={dtCount === 0 ? 'cyan' : 'red'}/>
          <StatCard label="ERRORS 24H" value={errors24h} tone={errors24h === 0 ? 'cyan' : 'amber'}/>
          <StatCard label="WARNINGS 24H" value={warnings24h} tone="cyan"/>
          <StatCard label="LAST INCIDENT" value={lastLabel} tone="cyan"/>
        </div>

        {/* Uptime timeline */}
        <Section title="UPTIME TIMELINE · 7 DAYS">
          <TimelineBar/>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}
               className="mono muted" style={{ fontSize: 10 }}>
            <span>7 days ago</span><span>now</span>
          </div>
        </Section>

        {/* Two-column: errors by source + downtime events */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16 }}>
          <Section title="ERRORS BY SOURCE">
            {errorsBySource.length === 0 && <div className="mono muted" style={{ fontSize: 11 }}>No errors recorded.</div>}
            {errorsBySource.map(({ src, count }) => (
              <div key={src} style={{ marginBottom: 8 }}>
                <div className="mono" style={{ fontSize: 11, display: 'flex', justifyContent: 'space-between', marginBottom: 3 }}>
                  <span>{src}</span>
                  <span style={{ color: 'var(--danger)' }}>{count}</span>
                </div>
                <div className="bar-track">
                  <div className="bar-fill" style={{ width: `${(count / maxErrCount) * 100}%`, background: 'var(--danger)' }}/>
                </div>
              </div>
            ))}
          </Section>

          <Section title="DOWNTIME EVENTS">
            {downtime.length === 0 && <div className="mono muted" style={{ fontSize: 11 }}>No downtime detected.</div>}
            {downtime.slice(0, 8).map((d, i) => (
              <div key={d.id ?? i} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0', borderBottom: '1px solid var(--line-soft)' }}>
                <span style={{ color: sevColor(d.severity), fontSize: 9 }}>●</span>
                <div style={{ flex: 1 }}>
                  <div className="mono" style={{ fontSize: 11 }}>{typeLabel(d.type)}</div>
                  <div className="mono muted" style={{ fontSize: 9 }}>
                    {new Date(d.started_at).toLocaleString()} — {d.duration_minutes ? `${d.duration_minutes}m` : 'ongoing'}
                  </div>
                </div>
                <span style={{ background: `${sevColor(d.severity)}22`, color: sevColor(d.severity), padding: '2px 6px', fontSize: 9, borderRadius: 1 }}>
                  {d.severity}
                </span>
              </div>
            ))}
          </Section>
        </div>

        {/* Recent errors table */}
        <Section title="RECENT ERRORS">
          {errors.length === 0 && <div className="mono muted" style={{ fontSize: 11 }}>No recent errors.</div>}
          {errors.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, fontFamily: 'var(--mono)' }}>
                <thead>
                  <tr style={{ color: 'var(--muted)', fontSize: 9, textTransform: 'uppercase' }}>
                    <th style={{ textAlign: 'left', padding: '4px 8px 4px 0', whiteSpace: 'nowrap' }}>Time</th>
                    <th style={{ textAlign: 'left', padding: '4px 8px', whiteSpace: 'nowrap' }}>Level</th>
                    <th style={{ textAlign: 'left', padding: '4px 8px', whiteSpace: 'nowrap' }}>Source</th>
                    <th style={{ textAlign: 'left', padding: '4px 0' }}>Message</th>
                  </tr>
                </thead>
                <tbody>
                  {errors.slice(0, 50).map((e, i) => (
                    <tr key={e.id ?? i} style={{ borderTop: '1px solid var(--line-soft)' }}>
                      <td style={{ padding: '4px 8px 4px 0', color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                        {new Date(e.created_at).toLocaleString()}
                      </td>
                      <td style={{ padding: '4px 8px', color: e.level === 'error' ? 'var(--danger)' : 'var(--amber)', whiteSpace: 'nowrap' }}>
                        {(e.level || 'ERROR').toUpperCase()}
                      </td>
                      <td style={{ padding: '4px 8px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                        {e.source || '—'}
                      </td>
                      <td style={{ padding: '4px 0', color: 'var(--text)', overflow: 'hidden', maxWidth: 400 }}>
                        <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {e.message || '—'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        {/* LogAnalyst mini-chat */}
        <Section title="⬥ LOG ANALYST">
          <div style={{ minHeight: 120, maxHeight: 300, overflowY: 'auto', marginBottom: 8 }}>
            {chatMsgs.length === 0 && (
              <div className="mono muted" style={{ fontSize: 11, padding: '8px 0' }}>
                Ask about errors, downtime patterns, or root causes...
              </div>
            )}
            {chatMsgs.map((m, i) => (
              <div key={i} style={{ borderLeft: `2px solid ${m.role === 'user' ? 'var(--neon)' : 'var(--violet)'}`, padding: '4px 8px', marginBottom: 6, background: 'rgba(255,255,255,0.02)' }}>
                <span className="mono muted" style={{ fontSize: 9 }}>{m.role === 'user' ? 'you' : 'loganalyst'} · </span>
                <span className="mono" style={{ fontSize: 11 }}>{m.text}{m.role === 'assistant' && chatBusy && i === chatMsgs.length - 1 && <span className="blink">▌</span>}</span>
              </div>
            ))}
            <div ref={chatBottomRef}/>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="nc-input"
              style={{ flex: 1, fontSize: 12 }}
              value={chatInput}
              onChange={e => setChatInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && sendChat()}
              placeholder="ask about errors, downtime, patterns..."
              disabled={chatBusy}
            />
            <button className="nc-btn" onClick={sendChat} disabled={chatBusy}>
              {chatBusy ? '...' : 'Send'}
            </button>
          </div>
        </Section>
      </div>
    );
  };

  Object.assign(window, { Health });
  ```

- [ ] **Step 2: Commit**

  ```bash
  git add src/dashboard/v2/src/page-health.jsx
  git commit -m "feat: add Health dashboard page with uptime timeline, error breakdown, and LogAnalyst chat"
  ```

---

## Task 11: Register Health page in `app.jsx` and `data.jsx`

**Files:**
- Modify: `src/dashboard/v2/src/app.jsx`
- Modify: `src/dashboard/v2/src/data.jsx`

- [ ] **Step 1: Add Health to `PAGES` in app.jsx**

  In `src/dashboard/v2/src/app.jsx`, find the `const PAGES = {` object. Add this entry alongside `analytics` and `logs`:

  ```javascript
  health: { label: 'Health', cmp: () => typeof Health !== 'undefined' ? <Health/> : <div className="mono muted" style={{padding:32}}>Health module failed to load.</div> },
  ```

- [ ] **Step 2: Add Health to the OBSERVE nav group in data.jsx**

  In `src/dashboard/v2/src/data.jsx`, find the `OBSERVE` nav group:

  ```javascript
  { group: 'OBSERVE', items: [
    { id: 'analytics',label: 'Analytics',  icon: 'analytics' },
    { id: 'logs',     label: 'Logs',       icon: 'logs' },
  ```

  Add the Health entry after `analytics`:

  ```javascript
  { id: 'health',   label: 'Health',     icon: 'shield' },
  ```

- [ ] **Step 3: Load page-health.jsx in the dashboard HTML bundle**

  Pages are loaded as Babel script tags in `src/dashboard/v2/NeuroClaw.html`. Find the block containing `page-analytics.jsx` and `page-logs.jsx` (around line 1316-1317) and add the health page script tag immediately after:

  ```html
  <script type="text/babel" src="src/page-analytics.jsx"></script>
  <script type="text/babel" src="src/page-logs.jsx"></script>
  <script type="text/babel" src="src/page-health.jsx"></script>
  ```

- [ ] **Step 4: Commit**

  ```bash
  git add src/dashboard/v2/src/app.jsx src/dashboard/v2/src/data.jsx src/dashboard/v2/NeuroClaw.html
  git commit -m "feat: register Health page in nav and dashboard bundle"
  ```

---

## Task 12: Fix `page-analytics.jsx` — real heatmap and error stat card

**Files:**
- Modify: `src/dashboard/v2/src/page-analytics.jsx`

- [ ] **Step 1: Replace Math.random() heatmap with real data**

  In `src/dashboard/v2/src/page-analytics.jsx`, find:

  ```javascript
  const heat = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => Math.random()));
  ```

  Replace with:

  ```javascript
  const rawHeat = ANALYTICS.heatmap ?? [];
  const heatMap = {};
  rawHeat.forEach(h => { heatMap[`${h.day}-${h.hour}`] = h.count; });
  const heatMax = Math.max(1, ...rawHeat.map(h => h.count));
  const heat = Array.from({ length: 7 }, (_, d) =>
    Array.from({ length: 24 }, (_, h) => ((heatMap[`${d}-${h}`] ?? 0) / heatMax))
  );
  ```

- [ ] **Step 2: Add the 6th "errors" stat card**

  In `src/dashboard/v2/src/page-analytics.jsx`, find the stat row `<div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', ...`. Change it to `repeat(6, 1fr)` and add this card at the end of the stat row:

  ```jsx
  <StatCard
    label="ERRORS 24H ↗"
    value={ANALYTICS.logErrors24h ?? 0}
    sub="click → Health"
    tone={(ANALYTICS.logErrors24h ?? 0) > 0 ? 'red' : 'cyan'}
    onClick={() => window.dispatchEvent(new CustomEvent('nc-goto', { detail: { page: 'health' } }))}
    style={{ cursor: 'pointer' }}
  />
  ```

  If `StatCard` doesn't accept `onClick`/`style` props, wrap the existing StatCard with:

  ```jsx
  <div style={{ cursor: 'pointer' }} onClick={() => window.dispatchEvent(new CustomEvent('nc-goto', { detail: { page: 'health' } }))}>
    <StatCard label="ERRORS 24H ↗" value={ANALYTICS.logErrors24h ?? 0} sub="click → Health" tone={(ANALYTICS.logErrors24h ?? 0) > 0 ? 'red' : 'cyan'}/>
  </div>
  ```

- [ ] **Step 3: Commit**

  ```bash
  git add src/dashboard/v2/src/page-analytics.jsx
  git commit -m "feat: wire real heatmap data and add errors stat card to Analytics page"
  ```

---

## Verification

- [ ] Run `npx tsc --noEmit` — zero new type errors.
- [ ] Start the dashboard: `npm run dashboard`
- [ ] Open `/dashboard#health` — Health page loads with stat cards, timeline bar, downtime list, errors table, and LogAnalyst chat input.
- [ ] Open `/dashboard#analytics` — heatmap shows real data (not random), 6th card shows errors count.
- [ ] In Health page chat, type `what errors happened today?` — LogAnalyst responds using `get_recent_errors`.
- [ ] Check `@LogAnalyst what errors happened today?` in main chat — same agent responds.
- [ ] Confirm `downtime_events` table exists: `sqlite3 neuroclaw.db ".tables"` shows `downtime_events`.

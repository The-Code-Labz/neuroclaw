# Terminal Tab + PWA Remote Control

**Date:** 2026-05-09
**Status:** Approved

## Goal

Two related improvements:
1. The Terminal tab's CLI tools panel becomes a live, DB-driven registry instead of hardcoded JSX — new tools appear automatically as they're added.
2. The NeuroClaw dashboard becomes a proper remote-control PWA — installable on any device, with a connect screen to reach your server and a session picker to resume any CLI session where you left off.

## Scope

- New `cli_tools` DB table + 3 API endpoints
- Terminal tab (`page-terminal.jsx`): replace hardcoded tools with API-driven grid + status filters + "Install App" button
- PWA connect screen: shown on first standalone launch, stores server URL + token in `localStorage`
- Session picker: shown after connect, lists all sessions with last-active time and a Resume button
- Resume opens the session directly in the WebSocket REPL (existing multi-tab system)

Out of scope: custom PWA build pipeline, baking server URL into manifest, QR code handoff.

---

## 1. Data Model

### New table: `cli_tools`

```sql
CREATE TABLE IF NOT EXISTS cli_tools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'planned',  -- live | building | planned | archived
  install_command TEXT,
  features TEXT,   -- JSON array of strings
  tool_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
```

Seeded on startup with the two existing tools (`nclaw code`, `nclaw boilerplates`) plus `nclaw setup`. Idempotent via `INSERT OR IGNORE`.

---

## 2. Backend

### New API endpoints (all token-protected, added to `routes.ts`)

| Method | Path | Notes |
|---|---|---|
| GET | `/api/cli-tools` | List tools; optional `?status=` filter; ordered by `tool_order DESC` |
| POST | `/api/cli-tools` | Create tool; `name` + `slug` required |
| PATCH | `/api/cli-tools/:id` | Update any field; `archived` status hides from terminal tab |

### DB helpers (added to `db.ts`)

- `getCliTools(status?: string): CliTool[]`
- `createCliTool(data): CliTool`
- `updateCliTool(id, data): CliTool`

---

## 3. Terminal Tab (`page-terminal.jsx`)

### Changes

- Remove hardcoded `CLI_TOOLS` array at top of file.
- On mount, fetch `GET /api/cli-tools` (using the dashboard token from `window.NC_TOKEN`).
- Add status filter bar: `all | live | building | planned` — client-side filter on fetched data.
- Render tools as a responsive grid (3 columns on wide, 2 on medium, 1 on narrow).
- Each tool card shows: name, status badge (color-coded), description, features list, install command (monospace, copy-on-click).
- Add **Install App** button to the REPL tab bar (top-right). Behavior:
  - Captures `beforeinstallprompt` event in `app.jsx` and stores it on `window.__pwaInstallPrompt`.
  - Button is only visible when that prompt is available (i.e., browser supports PWA install and app isn't already installed).
  - Clicking the button calls `window.__pwaInstallPrompt.prompt()`.
  - Shows a fallback modal with platform-specific instructions (Safari: Share → Add to Home Screen) when the native prompt isn't available.

---

## 4. PWA Connect Screen

### When it shows

- Only when the app is running in standalone mode (`window.matchMedia('(display-mode: standalone)').matches` or `navigator.standalone === true`).
- On first launch: `localStorage` has no `nclaw_server` key.
- Re-shown when the user clicks "Change Server" in the session picker header.

### What it shows

- Server URL input (text, placeholder: `https://my.server.com`)
- Dashboard token input (password)
- "Connect & Continue" button — validates by calling `GET <serverUrl>/api/status` with the token before saving
- "Start New Session" link — skips session picker, opens a fresh REPL tab
- Error state if validation fails (wrong URL, bad token, unreachable server)

### Storage

```js
localStorage.setItem('nclaw_server', JSON.stringify({ url, token }))
```

After saving, redirects to session picker.

### Implementation

New component `ConnectScreen` in `page-connect.jsx`. Imported and rendered by `app.jsx` before normal routing when standalone + no server config.

---

## 5. Session Picker

### When it shows

- After successful connect (first launch).
- On subsequent standalone launches when `nclaw_server` is already set — shown instead of the connect screen.
- Accessible via a "Sessions" button in the REPL tab bar.

### What it shows

- Header: server hostname + "Change Server" link
- "+ New Session" button (top right)
- List of sessions ordered by `last` DESC, each row showing:
  - Session title (or truncated ID if no title)
  - Status badge (`active` if last message < 5 min ago, otherwise `idle`)
  - Agent path (e.g., "Alfred → Coder")
  - Message count + relative last-active time
  - "Resume" button — opens session in REPL via existing WebSocket terminal (`/api/terminal?session=<id>`)

### Data source

Calls `GET <serverUrl>/api/sessions` with stored token. Uses existing sessions API — no new endpoint needed.

### Implementation

New component `SessionPicker` rendered inline in the terminal tab when triggered (not a separate page).

---

## 6. Component Architecture

```
app.jsx
  └─ page-connect.jsx / ConnectScreen   (gates routing; shown when standalone + no server config)

page-terminal.jsx
  ├─ TerminalRepl           (existing WebSocket REPL — unchanged)
  │    └─ InstallAppButton  (new, in tab bar)
  ├─ SessionPicker          (new, shown as overlay or inline panel)
  └─ CliToolsPanel          (replaces hardcoded tools section)
       ├─ StatusFilterBar   (all / live / building / planned)
       └─ ToolCard[]        (dynamic, from /api/cli-tools)
```

---

## 7. Error Handling & Edge Cases

- If `GET /api/cli-tools` fails, show a retry button — don't crash the terminal tab.
- If the PWA is running standalone but server is unreachable on launch, show connect screen again with an "Unable to reach server" message and the stored URL pre-filled.
- `archived` tools are excluded from the terminal tab grid (`GET /api/cli-tools` filters them out by default).
- Session resume: if WebSocket connect fails (server restarted, session expired), show an inline error in the REPL tab with a "Try new session" fallback.
- The `beforeinstallprompt` event is not fired on iOS Safari — always show the fallback modal there.

---

## 8. Files Changed

| File | Change |
|---|---|
| `src/db.ts` | Add `cli_tools` table to `initSchema()`, seed data in `seedAgents()`, add 3 CRUD helpers |
| `src/dashboard/routes.ts` | Add `GET/POST/PATCH /api/cli-tools` endpoints |
| `src/dashboard/v2/src/page-terminal.jsx` | Replace hardcoded tools, add filter bar, add `InstallAppButton`, add `SessionPicker` |
| `src/dashboard/v2/src/page-connect.jsx` | New file — `ConnectScreen` component |
| `src/dashboard/v2/src/app.jsx` | Capture `beforeinstallprompt`, gate routing on connect screen for standalone mode |

No new files needed unless `ConnectScreen` grows large enough to warrant splitting.

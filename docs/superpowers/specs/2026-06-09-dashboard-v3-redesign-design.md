# NeuroClaw Dashboard v3 — Redesign, Consolidation & Performance

**Date:** 2026-06-09
**Status:** Approved (brainstormed with visual companion; user picked Hybrid style + Balanced 11-tab nav, approved design preview). Review 2026-06-09 applied: SSE endpoint name fixed, `lazyPage()` wrapper + Suspense, NC_DATA key-ownership audit added as pre-Phase-2 gate, boot limits matched to current fetches, `/api/boot` auth specified. Re-verified against code 2026-06-11 (post usage-tracking): tab count now 29, `providerUsage` joined the 28 secondary keys, all other claims still hold. Second pass same day for the usage-tab overhaul + chat-mode work: Usage's page-owned quota fetches documented in §3.2, provider-color/glow rule added to §2; chat-mode UI (agent-card badge, editor toggle, 💬 session pill) is page-internal and moves with its pages; Venice is image-only now (not a chat provider).
**Scope:** `src/dashboard/v2/` SPA (+ one new backend aggregation endpoint). No agent/runtime behavior changes.

## Goals

1. **Consolidate** 29 nav tabs into 11 pages (was 28 when first drafted; the usage-tracking work added the `usage` tab, already accounted for in the consolidation table under Observability). No feature is removed — merged pages become sub-tabs inside a parent page.
2. **Restyle** to the approved "Hybrid" visual direction: odysseus-inspired calm flat panels on a near-black slate base, with NeuroClaw cyan as the single accent. All colors move into a CSS-variable token layer.
3. **Performance:** cut time-to-interactive and per-tick overhead.
   - Boot: 1 aggregated snapshot call instead of 36 parallel endpoint fetches.
   - Bundle: per-page code-splitting instead of one eager bundle.
   - Renders: pages re-render only when *their* data changes, not on every global tick.

## Non-goals

- No backend feature work beyond the new `GET /api/boot` aggregation route. All existing `/api/*` routes stay as-is (pages still call them directly).
- No rewrite of page internals beyond what merging requires. Page logic, modals, and SSE flows move, they don't change.
- The legacy single-file dashboard (`src/dashboard/html.ts`) is untouched.
- Mobile PWA flow (ConnectScreen, bottom nav, service worker) keeps working but is restyled only via tokens.

## 1. Information architecture

### New NAV (4 groups, 11 entries)

| Group | Page (hash) | Absorbs (as sub-tabs) | Old page files |
|---|---|---|---|
| CORE | `overview` | — (richer command center) | page-overview |
| CORE | `chat` | Sessions (left rail, not a sub-tab) | page-chat, page-sessions |
| CORE | `agents` | Comms · Hive Mind | page-agents, page-comms, page-hivemind |
| CORE | `tasks` (label "Mission Control") | Automation (cron) | page-tasks, page-automation |
| CORE | `studio` | Canvas · NeuroLab · Terminal · Neuro Room | page-canvas, page-neurolab, page-terminal, page-neuroroom |
| MIND | `memory` | Vault · Dream Cycle | page-memory, page-vault, page-dream |
| SYSTEM | `connect` | Providers · MCP · Skills · Channels · Composio | page-providers, page-mcp, page-skills, page-channels, page-connections |
| SYSTEM | `security` | Sentinel · Approvals · Secrets | page-sentinel, page-approvals, page-secrets |
| OBSERVE | `observability` | Analytics · Usage · Health · Logs | page-analytics, page-usage, page-health, page-logs |
| OBSERVE | `settings` | — | page-settings |
| OBSERVE | `docs` | — | page-docs |

Not nav pages, unchanged roles: `page-connect.jsx` (PWA ConnectScreen). Deleted dead code: `page-para.jsx` (not imported by entry.jsx).

### Sub-tab pattern

One shared component `SubTabs` (in shell): a flat segmented bar under the page header (`Analytics | Usage | Health | Logs`), cyan underline on the active tab. Each merged page renders its old page component as the sub-view body — the old components survive as `<AnalyticsView/>` etc. inside the new parent file or kept in their own files and registered with the parent.

### Routing & deep links

- Hash scheme becomes `#page/subtab` (e.g. `#observability/usage`, `#memory/vault`). Bare `#page` opens the page's first sub-tab.
- **Back-compat redirect map** in app.jsx: every old hash maps to its new home (`#analytics → #observability/analytics`, `#vault → #memory/vault`, `#hivemind → #agents/hivemind`, `#sessions → #chat`, etc.). Old bookmarks, `nc-goto` events, and hardcoded `window.location.hash = 'sentinel'`-style jumps (e.g. NotificationBell) keep working; the bell's link is updated to the new hash anyway.
- Command palette lists both pages and sub-tabs ("Go to Observability › Usage").
- Mobile bottom nav: Home · Chat · Agents · Tasks · Memory (unchanged ids, all still valid).

## 2. Visual system (Hybrid)

### Token layer

All palette values move to CSS variables in one place (index.html `:root`), odysseus-style, so future themes are one-file edits. Approved palette:

```css
--bg-0:#0b0f14; --bg-1:#0e131a; --panel:#10161e;
--line:#1c2733; --line-soft:#161f29;
--text:#e6f1f8; --text-soft:#8fa3b3; --muted:#5b6b7a; --muted-2:#33424f;
--accent:#00b7ff;            /* the ONE accent */
--accent-2:#00f5d4;          /* sparing secondary (charts only) */
--violet:#a78bfa; --amber:#e8b341; --danger:#fb3b5f; --green:#2dd4a7;
```

Legacy variable names (`--neon`, `--panel-2`, etc.) are kept as aliases pointing at the new tokens during migration so unmigrated inline styles don't break; pages are then swept to the new names.

### Rules

- **Flat panels:** 1px `--line` borders, 6px radius, no box-shadow glow. Glow allowed in exactly two places: brand logo, active nav item.
- **Accent discipline:** cyan only for active states, key metric values, links/CTAs. Status semantics use green/amber/red/violet. **Provider identity colors** (Usage tab's per-provider hex colors on quota panels, breakdown dots, share bars) count as data-viz and stay — but their glowing dots (`box-shadow: 0 0 5px <color>`) violate the two-glow rule: the restyle sweep drops the shadows, keeps the colored dots. `page-usage.jsx` also reads legacy tokens (`--neon`, `--neon-2`) — covered by the alias-then-sweep plan.
- **Typography:** JetBrains Mono (data/labels) + Space Grotesk (headings) stay. VT323 ("pixel") is dropped.
- **FX defaults:** scanlines and grid overlay default **off** (tweaks panel toggles remain). Note: flipping `TWEAK_DEFAULTS` only affects fresh clients — users with stored tweak values keep their FX on. This is intended; do not migrate stored values.
- **Topbar:** breadcrumb `page / subtab`, 3 status chips max (SYS · MCP · 429s), notification bell, ⌘K search.
- **Footer:** keeps system stats; absorbs the floating "LIVE" debug badge from live-data.jsx (badge element deleted, its status text becomes a footer item).
- The tweaks panel keeps working: accent pickers write to the new token names.

## 3. Performance plan

### 3.1 Boot: one snapshot call

New backend route `GET /api/boot` (dashboard/routes.ts) that returns, in one JSON payload, exactly what the shell + Overview need on first paint: `status`, `core`, `agents`, `sessions` (latest 50), `tasks`, `hive` (limit 120), `notifications` (limit 80), `claude` status. Limits **match today's individual primary fetches exactly** (`hive?limit=120`, `notifications?limit=80`) so the bell's unread count and the Hive Mind sub-tab's first render see the same windows they do today. This is the server-side join of today's 8 `_PRIMARY_CALLS`; handlers reuse the same functions the individual routes call.

`/api/boot` follows the same auth pattern as its sibling routes: `requireAuth` middleware plus query-token support (`?token=` / `x-dashboard-token` header), matching how the frontend's `_withToken()` builds URLs.

live-data.jsx boot sequence becomes: paint shell from `localStorage` cache → `GET /api/boot` → SSE stream (`/api/state/stream` snapshot/event stream, unchanged) for ongoing updates. The 15s primary polling loop is kept only as the SSE-down fallback (existing `_sseFailures` logic).

### 3.2 Page-owned data instead of the global secondary sweep

The 28 `_SECONDARY_CALLS` and the 120s `refreshSecondary()` sweep are **deleted**. Each page declares the endpoints it needs; a small helper handles fetch + cache + subscription:

```js
// usePageData(spec, { refreshMs }) — fetches on mount, caches in NC_DATA,
// serves cache instantly on revisit, re-fetches if stale (>60s default)
const d = usePageData({ providers:'/api/providers', spend:'/api/models/spend' });
```

- Cache lives where it does today (`window.NC_DATA[key]`) so cross-page reads keep working.
- Tab switching is instant (cache first, silent revalidate).
- Existing `applyResults()` mappers are reused — they become per-key mapper functions invoked by the helper, not a monolith.

**Mandatory pre-step: NC_DATA key-ownership audit.** Today every secondary key is refreshed globally every 120s, so *any* component anywhere can read `NC_DATA.SPEND`, `NC_DATA.HEALTH`, `NC_DATA.MCP_SERVERS` etc. and get fresh data regardless of which page is open. After this change, a key is only populated when a page that declares it mounts — and a component that reads an undeclared key renders mock/stale data forever, **silently, with no error**. Before deleting the sweep:

1. Grep every `NC_DATA.<KEY>` read across `src/dashboard/v2/src/` and build a key → consumers table for all 28 secondary keys.
2. Assign each key exactly one owner: the `/api/boot` payload, a shell-level subscription (for cross-page readers like the footer stats, topbar chips, NotificationBell, command palette), or a specific page's `usePageData` spec.

Known cross-page readers to check explicitly: shell footer system stats (which keys beyond core/status?), Overview tiles (spend/provider/health summaries are secondary keys today), the topbar MCP status chip (`mcpServers` is a secondary key), and the command palette / modals that read agents/models/skills from any page. Without this table, Phase 2 ships invisible regressions that only surface as "this panel never updates."

**Existing page-owned fetches (keep as-is).** The Usage tab already follows the target pattern: `page-usage.jsx` fetches `/api/analytics/usage?hours=N` (range-parameterized: 1H/24H/7D/30D) plus five per-provider subscription-quota endpoints (`/api/providers/{antigravity,claude,codex,minimax,kimi}/usage`) directly on mount via `NC_API.get` — none of these are NC_DATA keys, so they're untouched by the sweep deletion. The Observability merge must carry these direct fetches into the Usage sub-view unchanged (they don't need converting to `usePageData` unless caching is wanted). Note `/api/analytics/usage?hours=1` *also* exists as the `providerUsage` secondary key (feeds Overview); the audit assigns that key separately from the page's own range-driven fetch.

### 3.3 Scoped re-renders

`nc-data-tick` gains `detail.keys` (which NC_DATA keys changed). The shell subscribes to `core/status` only; `usePageData` re-renders its page only when its keys are in the tick. The App-level "re-render everything" listener is removed.

### 3.4 Code-splitting

entry.jsx stops importing all 30 page files eagerly; Vite emits one chunk per page. **The page modules have no default export** — they are side-effect modules that `Object.assign(window, { Overview, … })` — so a bare `React.lazy(() => import('./src/page-x.jsx'))` would crash with *Element type is invalid*. The PAGES map uses a wrapper that evaluates the chunk, then resolves to a component reading the window global:

```js
const lazyPage = (loader, globalName) =>
  React.lazy(async () => {
    await loader();                                  // evals chunk → assigns window global
    return { default: () => React.createElement(window[globalName]) };
  });

// PAGES map:
overview: { label: 'Overview', cmp: lazyPage(() => import('./src/page-overview.jsx'), 'Overview') },
```

Two hard requirements:

- **A `<React.Suspense>` boundary** wraps the active page render, with the existing "module failed to load — refresh" panel style as the fallback. `React.lazy` without Suspense throws.
- **Merged parents statically import their sub-view files** (e.g. `page-chat.jsx` imports `page-sessions.jsx`), bundling sub-views into the parent's chunk. No sub-view may *also* be lazy-loaded independently, or Vite emits it twice.

The window-global component convention is kept inside chunks. Heavy vendor deps move into the chunk of the only page using them (e.g. `livekit-client` → studio/neuroroom chunk, `marked` stays shared with chat+docs).

**Expected effect:** first paint ships shell + overview only; `/api/boot` (1 request) replaces 36; background network traffic drops from 36 req/2min to SSE + whatever the open page needs.

## 4. Implementation shape

New/changed files (all under `src/dashboard/v2/` unless noted):

| File | Change |
|---|---|
| `index.html` | new token layer, drop VT323, FX defaults off |
| `entry.jsx` | slim: vendors + shell + lazy PAGES registry (`lazyPage()` wrapper, §3.4) |
| `src/app.jsx` | new NAV, hash `#page/subtab` + redirect map, lazy page mounting inside `<React.Suspense>`, remove global tick listener |
| `src/shell.jsx` | restyle Sidebar/TopBar/Footer to tokens; add `SubTabs`; absorb LIVE badge |
| `src/live-data.jsx` | boot via `/api/boot`; delete secondary sweep + status badge; export `usePageData`; keyed ticks |
| `src/page-observability.jsx` (new) | parent shell for Analytics/Usage/Health/Logs views |
| `src/page-agents.jsx` | gains Comms + Hive Mind sub-tabs |
| `src/page-tasks.jsx` | gains Automation sub-tab |
| `src/page-studio.jsx` (new) | parent for Canvas/NeuroLab/Terminal/NeuroRoom |
| `src/page-memory.jsx` | gains Vault + Dream sub-tabs |
| `src/page-connect-hub.jsx` (new) | parent for Providers/MCP/Skills/Channels/Composio (named to avoid clash with PWA `page-connect.jsx`) |
| `src/page-security.jsx` (new) | parent for Sentinel/Approvals/Secrets |
| `src/page-chat.jsx` | absorbs Sessions as left rail |
| `src/dashboard/routes.ts` (backend) | add `GET /api/boot` |
| deleted | `src/page-para.jsx` |

Old page files that become sub-views keep their filenames where practical (the parent imports them); files only merge when the result stays under ~800 lines.

### Migration order (phases)

1. **Tokens + shell restyle** (no structural change; everything still works on old nav)
2. **NC_DATA key-ownership audit** (see §3.2) — key → consumers table for all 28 secondary keys, each assigned an owner. Gate: no key may be left unowned. Then **`/api/boot` + live-data refactor + `usePageData`** (perf, old nav intact)
3. **Code-splitting** (entry/PAGES lazy)
4. **Page merges + new NAV + redirect map** (one merged page per commit)
5. **Sweep:** legacy token aliases removed, dead files deleted, docs/wiki screenshots note

Each phase leaves the dashboard fully working; `npm run build:dashboard` + `npx tsc --noEmit` gate every phase.

## 5. Error handling

- `/api/boot` failure → fall back to today's individual primary calls (keep `_PRIMARY_CALLS` list as fallback path), UI shows existing degraded states.
- Lazy chunk load failure (stale deploy) → PAGES wrapper catches and shows the existing "module failed to load — refresh" panel, plus auto-reload-once via a sessionStorage guard.
- `usePageData` endpoint failure → page renders cached/mock data exactly as today (applyResults already null-guards), with the existing per-page empty states.

## 6. Testing & verification

- **Type gate:** `npx tsc --noEmit` (backend) — frontend is JSX, gated by `npm run build:dashboard` succeeding.
- **Perf verification:** Network tab before/after — boot requests (expect 36 → ~2), bundle size of initial chunk, time to first meaningful paint on `npm run dashboard`.
- **Manual UAT checklist:** every old hash redirects correctly; every sub-tab renders its old feature set (spot-check the 22 absorbed pages); chat streaming, terminal, neuroroom voice, canvas preview, Composio panel, secrets CRUD all function; mobile width nav works; tweaks panel accent change still applies.
- No automated UI test suite exists in this repo; manual UAT is the acceptance gate (consistent with project norms).

## 7. Risks & constraints

- **Branch hygiene:** the provider-usage-tracking work has **landed** (237067f2 and earlier) — that blocker is cleared. As of 2026-06-11 the only dashboard WIP is an uncommitted RestartButton addition in `shell.jsx`; land or commit it before cutting the redesign branch, since Phase 1 touches `shell.jsx` immediately. Do not rebuild `dist/` over uncommitted WIP (known gotcha).
- **Window-global convention:** pages depend on load order (`Icon`, `Section`, etc. from shell). Lazy chunks must still see shell globals — shell stays in the entry chunk.
- **Old SQLite timestamp format** handling (parseTS) must survive the live-data refactor.
- **Service worker caching:** bump SW cache version with the new asset names so clients don't serve a stale shell against new chunk URLs.

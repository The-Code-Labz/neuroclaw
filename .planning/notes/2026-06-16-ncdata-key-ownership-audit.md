# NC_DATA key-ownership audit (Dashboard v3 Phase 2 gate)

**Date:** 2026-06-16
**Why:** Spec §3.2 mandates this table before the 120s `refreshSecondary()` sweep can be
deleted. Today every secondary key is refreshed globally every 120s, so any component can
read `NC_DATA.<KEY>` and get fresh data regardless of the open page. Once the sweep is gone,
a key is only populated when a page that declares it mounts — an undeclared reader renders
mock/stale data forever, silently. This table assigns every key an owner.

**Important context discovered during the audit:** the SSE stream (`/api/state/stream`)
snapshot already aggregates the 8 *primary* keys in one message, and `/api/boot` (added this
phase) now serves the same set as the first-paint/fallback path. So the primary keys are
already "owned" by boot+SSE. The remaining risk is purely the 28 *secondary* keys below.

Reads found via: direct `NC_DATA.KEY`, destructured `const {KEY}=NC_DATA`, and `data.KEY`
(shell alias). Consumers exclude the writers `live-data.jsx`/`data.jsx`.

## Secondary key → NC_DATA target → consumers → owner

| Secondary call | NC_DATA key | Consumers | Owner (post-sweep) |
|---|---|---|---|
| `providers` | `PROVIDERS` | page-providers, page-overview, **shell topbar** | **shell subscription** (cross-page) |
| `spend` | `SPEND` + ANALYTICS | **shell footer**, overview | **shell subscription** (cross-page) |
| `vaultTree` | `VAULT_TREE` | page-vault, **shell topbar** | **shell subscription** (cross-page) |
| `mcpServers` | `MCP_SERVERS` | page-overview, **shell topbar** | **shell subscription** (cross-page) |
| `memory` | `MEMORIES` | page-overview (+ memory page) | memory page + overview boot tile |
| `memStats` | `MEM_STATS` | page-overview | overview / memory page |
| `comms` | `COMMS` | page-comms | agents › Comms sub-tab |
| `commsNotes` | `COMMS_NOTES` | page-comms | agents › Comms sub-tab |
| `models` | `MODELS` | page-providers | connect › Providers |
| `projects` | `PROJECTS` | page-tasks | tasks page |
| `skills` | `SKILLS` | page-channels, page-chat | connect › Skills + chat |
| `analystAlerts` | `ANALYST_ALERTS` | page-overview | overview (bell self-fetches separately) |
| `dreamHistory` | `DREAM` | page-dream, page-overview | memory › Dream + overview |
| `dreamStatus` | `DREAM` | page-dream | memory › Dream |
| `healthStats` | `HEALTH_STATS` (→ANALYTICS) | (indirect, via ANALYTICS) | observability page |
| `sparkline` | `ANALYTICS.msgs` | page-overview, page-analytics | observability + overview |
| `topTools` | `ANALYTICS.topTools` | page-analytics | observability › Analytics |
| `heatmap` | `ANALYTICS.heatmap` | page-analytics | observability › Analytics |
| `providerUsage` | `USAGE` + ANALYTICS | page-analytics, overview | observability + overview |
| `recentErrors` | `RECENT_ERRORS` | page-health | observability › Health |
| `healthSummary` | `HEALTH` | page-health | observability › Health |
| `downtimeEvents` | `HEALTH` | page-health | observability › Health |
| `uptimeTimeline` | `HEALTH` | page-health | observability › Health |
| `heartbeat` | (merged into AGENTS) | agent cards | boot/agents owner |
| `areas` | `AREAS` | page-para (**DEAD — not imported**) | **DROP** |
| `logs` | `LOGS` | (none — page-logs self-fetches `/api/logs/debug`) | **DROP** |
| `config` | `CONFIG` | (none — page-settings self-fetches `/api/env`) | **DROP** |
| `memHive` | (not applied in applyResults) | (none) | **DROP** |

## Decisions

1. **4 cross-page keys** (`PROVIDERS`, `SPEND`, `VAULT_TREE`, `MCP_SERVERS`) must be owned by a
   **shell-level subscription** (the footer/topbar read them on every page). They cannot be
   pure page-owned `usePageData` keys or the chrome goes stale.
2. **4 keys are droppable** (`AREAS`, `LOGS`, `CONFIG`, `memHive`) — no live consumer.
3. **Everything else** gets a single page owner via `usePageData`.

## Sequencing note (deviation from spec's strict phase order)

The SSE snapshot already aggregates the primary keys, so the headline boot win the spec
described (36→2 requests) is mostly the *secondary-sweep* deletion, not `/api/boot`. Deleting
the sweep requires `usePageData` wired into ~10 pages **plus** the shell-level subscription —
and those pages are reorganized in Phase 4. Wiring data ownership during the Phase 4 merge
(one page per commit, each declaring its keys as it moves) is both safer and less churn than
wiring 30 soon-to-move pages in Phase 2. So:

- **Phase 2 (this turn):** `/api/boot` + boot-first-paint + consolidated fallback + additive
  keyed ticks. Secondary sweep KEPT as the safety net (no regression).
- **Phase 4 (page merges):** adopt `usePageData` per merged page, add the shell subscription
  for the 4 cross-page keys, drop the 4 dead keys, delete the sweep, remove the global
  re-render listener (scoped renders, §3.3). This table is the checklist.

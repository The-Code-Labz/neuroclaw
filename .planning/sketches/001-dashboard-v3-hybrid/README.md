# 001 — Dashboard v3 Hybrid preview

**Design question:** What does the approved dashboard v3 redesign (Hybrid style, 11-tab nav) look and feel like before implementation?

**Source of truth:** `docs/superpowers/specs/2026-06-09-dashboard-v3-redesign-design.md` (approved). This is a single faithful preview, not a variant exploration — the style/nav decisions were already made in the brainstorm.

**Files:**
- `hybrid-preview.html` — self-contained interactive mockup. Clickable 11-tab nav (4 groups), working sub-tab bars, breadcrumb, hash routing (`#page/subtab`). Fleshed-out pages: Overview, Agents (Agents | Comms | Hive Mind), Observability (Analytics | Usage | Health | Logs), Connect (Providers | MCP | Skills | Channels | Composio). Other pages render labeled placeholders.

**What it demonstrates from the spec:**
- Exact token palette (§2) as the only color source
- Flat panels: 1px `--line` borders, 6px radius, glow ONLY on brand logo + active nav item
- Accent discipline: cyan for active/key metrics/links; green/amber/red/violet for status
- JetBrains Mono + Space Grotesk, no VT323
- Topbar: breadcrumb `page / subtab`, 3 chips (SYS · MCP · 429s), bell, ⌘K
- Footer absorbing the LIVE badge
- `SubTabs` segmented bar with cyan underline

**Live data:** fully wired (2026-06-12). Every page/sub-tab with a read endpoint fetches real data same-origin (`?token=` or dashboard cookie): overview KPIs/activity/windows, agents, hive, usage + quotas, providers, MCP, skills, Discord bots, Composio, sessions rail, tasks + crons, canvas projects, memory stats/recent, vault folders, dream history, sentinel + alerts, approvals, analytics sparkline, health summary, log tail. Sections keep their static mock if a fetch fails. Interactive surfaces (chat thread, terminal, neuroroom, secrets CRUD, settings) stay as labeled placeholders.

**Viewing:** served live at `/dashboard/preview/dashboard-v3-hybrid.html` on the running dashboard. The committed copy at `src/dashboard/v2/preview/dashboard-v3-hybrid.html` is canonical (served by the `/dashboard/*` static route); this sketch directory is the working scratch.

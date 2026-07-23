# Changelog

All notable changes to NeuroClaw are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Consumers track **tagged releases** (`vX.Y.Z`) as the stable channel. Run
`./update.sh` to pull the latest stable release — see the "Updating" section of
the README. To track the bleeding edge instead, set `CHANNEL=edge`.

## [Unreleased]

_Changes landed on the main line but not yet cut into a tagged release. This is
a fixes-led batch (with a few additions) and is expected to cut as the next
tagged release._

### Fixed
- **Reviewer no longer fails tasks closed on unparseable output** — when a
  reviewer response could not be parsed into a boolean verdict, the task was
  silently marked *failed* with zero listed issues (`tier1 (none)`). Repeated,
  this tripped the self-heal storm-breaker and parked tasks at `blocked`
  permanently. Ungradable output now routes into the existing fail-open paths
  instead of fail-closed.
- **Stale-task recovery** — added a guarded requeue path for tasks buried by the
  reviewer bug above (`POST /api/tasks/requeue-blocked`, dry-run by default,
  narrow positive selector). Recovered the affected tasks back onto the board.
- **Sentinel escalates to the task owner** — the first escalation step now
  dispatches a real `agent_task` job to the owning agent (so it can actually
  complete or re-classify its own work) instead of a tool-less LLM nudge that
  could never succeed and always fell through to the orchestrator. Kill switch:
  `SENTINEL_OWNER_DISPATCH=false`.
- **`updated_at` timestamp format** — detached-task writes now emit ISO-Z
  (`…Z`) instead of a space-separated form that parsed as local time on non-UTC
  hosts, skewing staleness telemetry.
- **Anthropic-lane model defaults** — unlocked a frozen default and repointed
  four background lanes at the resolved default model.
- **Studio › Generate** — removed a hard-coded "degraded" flag on the
  `voidai_image` provider; fixed mobile hamburger navigation.
- **`send_document` visibility** — marked as a core tool so agents can see and
  use it; fixed a GPT-image proxy that masked sidecar failures as success.

### Added
- **Memory setup guidance** — a boot-time warning now fires when memory is
  configured but inert (no background LLM credential to extract memories, or
  embeddings disabled), instead of failing silently. Documented the memory env
  vars and setup in the README. Note: semantic memory requires an LLM
  credential; the zero-credential public default leaves it inert until one is
  set.
- **Durable agent capabilities** — agent capabilities auto-fill from the system
  prompt and persist.
- **`message_agent` reliability** — configurable timeout plus a poll tool to
  recover a hand-off that timed out without re-sending.
- **`composio_execute`** — a deterministic execution path for Composio tools.
- **Sub-agent graduated turn budget** — per-tier turn budgets with a fail-streak
  guard and upfront tool preloading.

## [1.2.0] - 2026-07-17

Studio expands into a full multi-modal creation suite, and Mission Control gains
its Wave-3 discipline layer. Published via the automated sanitize sync.

### Added
- **Studio › Video** — text/image→video generation via fal, KIE, and Higgsfield.
- **Studio › Music** — audio/music generation (`fal_audio`, `kie_audio`).
- **Studio › Game** — playable browser games generated from a single sentence.
- **Studio › WebApps** — agent-selectable single-file web-app builder, with
  any-agent codegen and GitHub deploy for Canvas / Game / WebApp artifacts.
- **Higgsfield integration** — image + video generation via the Higgsfield MCP
  (OAuth), wired into the Generate and Edit tabs.
- **Loop Engineering** — an adversarial build→verify→loop-until-gate workflow.
- **Artifacts tab** — read-only introspection of agent workspaces.
- **Themes & layouts** — AIOS / Monitor / Agentic themes, Cockpit / Focus
  layouts, and a design-packs axis (shape/radius/button tokens). Notes tab
  redesign ("Calm Instrument").
- **KB localization tooling** — glossary tools and a text-fit estimator.
- **Mission Control Wave 3** — per-agent cumulative **token budget** hard-stop
  (Item F, default-off); **runaway/stop interrupt** now threaded through the
  Claude/gateway plane and the codex / opencode / antigravity CLI planes plus
  the codex app-server and antigravity tmux paths (Items G, I).
- **`DASHBOARD_HOST`** — configurable HTTP bind host.

### Changed
- Background text services routed off intermittent VoidAI to MiniMax-M3 /
  Gemini Flash Lite.
- OpenMontage default image provider switched to KIE (fal fallback), with
  init-time media overrides on `run_montage`.
- Self-heal storm-breaker rebuilt on a bounded-LRU teardown with a rate-limit
  storm threshold.

### Fixed
- crawl4ai now reaps zombie Chrome children (tini as PID 1).

## [1.1.1] - 2026-07-16

### Added
- **`LICENSE`** — the project is now released under the MIT License. Prior public
  releases shipped without a license file; this grants consumers explicit rights
  to use, modify, and redistribute NeuroClaw.

## [1.1.0] - 2026-07-14

### Added
- **Studio › Editor tab** — image editing surface (source from Generate handoff,
  upload, or pasted URL), edit prompt, provider/model pickers, mask inpainting
  for gpt-image, Grok compose slot, before/after results, and "use result as
  source" chaining. Backed by `/api/studio/edit` + `/api/studio/edit-providers`.
- **Consumer update path** — `update.sh` one-command updater (stable-tag channel
  with `CHANNEL=edge` opt-in), `VERSION` file, this `CHANGELOG.md`, an
  `.env`-diff helper that reports newly-required variables, and a `/api/version`
  endpoint surfacing the running version + update availability.

### Notes
- Schema migrations run automatically at boot; no manual migration step needed.
- Consumer config and data (`.env`, `*.db`, `backups/`, `workspaces/`, `dist/`)
  are gitignored and are never touched by an update.

## [1.0.0] - Initial public release

- Multi-agent registry, delegation, task assignment, and local dashboard.

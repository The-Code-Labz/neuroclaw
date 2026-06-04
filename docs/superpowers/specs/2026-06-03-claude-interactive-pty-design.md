# Interactive Claude (tmux REPL) Provider — Design Spec

**Date:** 2026-06-03
**Status:** Approved (design)
**Scope:** Add an opt-in `claude-interactive` execution path that drives a real interactive `claude` REPL in tmux, so Claude-subscription agents draw from the normal subscription pool instead of the post-June-15 metered Agent SDK credit pool. Additive — the existing Agent SDK path (`provider='anthropic'`, `claude-cli.ts`) is untouched.

---

## Problem

On **June 15, 2026** Anthropic splits subscription billing (this is **metering, not a ban**):

- **Agent SDK + `claude -p` (print/headless) + subprocess-print wrappers** keep working but move to a separate, capped **"Agent SDK credit" pool** billed at API rates (Pro ~$20/mo, Max5x ~$100, Max20x ~$200; per-user, no rollover, hard ceiling unless overflow usage-credits are enabled).
- **Interactive Claude Code** (a real terminal/IDE REPL) still draws from the **normal subscription pool**.

NeuroClaw's `provider='anthropic'` path runs through the **Agent SDK `query()`** (`src/providers/claude-cli.ts`) and deletes `ANTHROPIC_API_KEY` so the bundled CLI uses **subscription OAuth** (`buildChildEnv`, line ~103). After June 15 that traffic bills from the finite Agent SDK pool. For heavy/automated Claude usage we want a path that bills from the flat normal pool — i.e. a genuine interactive REPL.

## Goal

Add an **opt-in interactive path** so selected agents run their turns through a real `claude` REPL (normal-pool billing, ToS-white) while everything else — the SDK path, the gateway paths (`claude-gateway`/`kimi`/`minimax`), and NeuroClaw's data model — stays exactly as-is. **Keep both** paths; interactive is for usage we don't want eating the metered pool.

## Non-goals

- Replacing or removing the Agent SDK path. It still works (metered) and remains the default.
- Token-by-token streaming of the answer (interactive TUI can't be scraped reliably — see spike).
- A general multi-user "mission control" product. Single-operator, same trust boundary as the rest of the dashboard.

---

## Spike results (2026-06-03, verified on `claude` 2.1.162)

All design assumptions were validated live (artifacts in `/tmp/spike-claude/`):

1. **`--append-system-prompt` re-applies FRESH on `--resume`/`--session-id`.** T1 launched with a persona ending every reply in `<<ALPHA>>`; resuming the same session with a new append produced `<<BETA>>`. → We can inject fresh persona + dynamic context **every turn** while history persists via the session id (the Codex app-server `developerInstructions`-per-turn pattern).
2. **Interactive REPL is drivable via `tmux send-keys`.** First launch in a new cwd shows a one-time **trust prompt** (auto-accept with `Enter`, or pre-trust).
3. **The `Stop` hook fires on interactive turn completion.** The hook's stdin JSON carries `transcript_path`; the hook script reads it and extracts the clean final assistant text (captured `ready\n\n<<GAMMA>>`). **This is the data transport.**
4. **TUI pane-scraping is unreliable** — the pane rendered `<<GAMMA>>` as `<>`; the transcript had the real text. → Always capture via hook/transcript, never scrape the pane.
5. Interactive (no `-p`) bills from the normal subscription pool — the whole point.

**Operational constraints discovered:**
- Running as **root blocks** `--permission-mode bypassPermissions` and `--dangerously-skip-permissions` ("cannot be used with root/sudo privileges"). NeuroClaw runs via systemd (likely root).
- New-cwd **trust prompt** must be handled programmatically.
- Useful flags: `--session-id <uuid>`, `--settings <file|json>`, `--append-system-prompt <p>`, `--mcp-config <json>`, `--add-dir`, `--model`, `--resume <id>`.

---

## Architecture

```
                         provider='claude-interactive'
 alfred.ts (chatStream)  ─────────────► streamClaudeInteractiveChat()
        ▲                                     │  (src/providers/claude-interactive.ts)
        │ final text (one chunk)              │
        │ onMeta progress events              ▼
        │                          ┌──────────────────────────┐
        │                          │ claude-tmux.ts            │
        │                          │  ensure/send/ready/reap   │
        │                          └──────────────────────────┘
        │                                     │ tmux send-keys
        │                                     ▼
        │                          ┌──────────────────────────┐
        │                          │ tmux session  nc-<sess>  │
        │                          │  claude (interactive REPL)│
        │                          │  --session-id <uuid>      │
        │                          │  --append-system-prompt   │
        │                          │  --settings (hooks+allow) │
        │                          │  --mcp-config (NC MCP)    │
        │                          └──────────────────────────┘
        │                                     │ Stop / PostToolUse / Notification hooks
        │                                     ▼  (hook script POSTs JSON)
        └────────── resolve ◄──── POST /api/claude-hook (per-session secret)
```

The interactive `claude` owns its own conversation history (via `--session-id`/`--resume`); NeuroClaw does **not** re-feed history. NeuroClaw injects only the persona + fresh dynamic context per turn and reads back the result via hooks.

---

## Components

### 1. `src/system/claude-tmux.ts` — tmux primitives

Thin, well-bounded wrapper over the `tmux` CLI. No Claude knowledge.

- `ensureSession(name, launchCmd, cwd): Promise<void>` — `tmux has-session` else `tmux new-session -d`; runs `launchCmd`; polls the pane until the REPL prompt box is ready; auto-accepts the trust prompt (`send-keys Enter`) if detected.
- `sendLine(name, text): void` — `tmux send-keys -l -- "$text"` then `send-keys Enter` (literal flag avoids interpreting the prompt as key chords).
- `isAlive(name): boolean` — `tmux has-session`.
- `kill(name): void` — `tmux kill-session`.
- `capturePane(name): string` — for the watch view (Phase 2) and readiness polling only — never for answer capture.

Session naming: `nc-<sessionId>` (NeuroClaw session id). The Claude `--session-id` UUID is derived deterministically from the NeuroClaw session id (stable across restarts → resume works).

### 2. `src/providers/claude-interactive.ts` — the provider

Same async-generator signature as the other providers (`streamClaudeInteractiveChat(opts)`), so `alfred.ts` dispatch wires it in like `streamClaudeCliChat`/`streamCodexAppServerChat`. Per turn:

1. Compose the launch config (see §3–§5): per-agent `--settings` JSON file, `--mcp-config` JSON file, persona `--append-system-prompt`, `--model`, scoped broker env (`buildAgentScopedEnv`).
2. `ensureSession()` — launch if the tmux session isn't alive (first turn), else reuse.
3. Register an in-process **pending turn** keyed `{sessionId, turnId}` (a Promise + timeout) before sending.
4. `sendLine()` the user prompt (prefixed with fresh dynamic context — see §5).
5. `await` the pending turn → resolved by the `/api/claude-hook` Stop POST → yield the final text as one chunk. `PostToolUse`/`Notification` POSTs resolve to `onMeta` progress events in the meantime.
6. On timeout: emit an error chunk, mark the turn failed, optionally `kill()` the session.

**Long-lived REPL** per session (send-keys each turn). Static persona is set at launch; fresh dynamic context goes in the per-turn prompt prefix or is pulled on demand via the NeuroClaw MCP tools. (Relaunch-with-`--resume` per turn is the documented fallback if full per-turn system-prompt rebuild is ever needed — the spike proved it works.)

### 3. Capture transport — `POST /api/claude-hook`

New route in `src/dashboard/routes.ts`, mounted **before** the dashboard-token middleware, authed instead by a **per-session secret** embedded in the hook command (so only our generated settings can post). Body: `{ sessionId, agentId, turnId, event: 'stop'|'tool'|'notification', text?, tool? }`.

- `event:'stop'` → resolve the pending turn with `text`.
- `event:'tool'|'notification'` → forward as an `onMeta` progress event.

**Input/permission detection via the `Notification` hook (not prompt-string scraping).** When Claude needs attention (a permission decision, or it's waiting on the user), Claude Code fires the `Notification` hook — a stable event, unlike TUI prompt strings which change between versions. We surface it as an `onMeta` event and, if it represents a blocking permission request, treat it per the agent's allowlist policy (allowed → already auto-approved by `--settings`; disallowed → let the model proceed/deny, never hang the operator). The per-turn `CLAUDE_INTERACTIVE_TURN_TIMEOUT_MS` is the backstop: if no `Stop` arrives (e.g. Claude is genuinely stuck waiting), the turn fails cleanly rather than spinning forever. We do **not** pattern-match the pane for prompts.

The hook command (a small shipped script, e.g. `scripts/claude-stop-hook.mjs`) reads its stdin JSON, extracts `transcript_path`, pulls the last assistant text block, and `POST`s to `http://127.0.0.1:<port>/api/claude-hook` with the secret + correlation ids (injected via env or argv in the generated settings).

### 4. Per-agent governance via generated `--settings`

Rebuilds today's per-agent scoping without `bypassPermissions`:

- `permissions.allow` derived from the agent: `exec_enabled` → `Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob`; otherwise file-read-only or none. Pre-approved tools never prompt; anything outside the allowlist is denied (default mode, no bypass — root-safe).
- `hooks` block: `Stop`, `PostToolUse`, `Notification` → the capture script.
- Written to a per-session temp file passed via `--settings`.

### 5. Persona + dynamic context injection

- **Static persona** (the agent's `system_prompt`) → `--append-system-prompt` at launch. (Analogous to Codex app-server `developerInstructions`.)
- **Dynamic context** (live team list, memory recall, inbox) → prepended to each turn's prompt before `send-keys`, and/or available on demand through the NeuroClaw MCP tools (`--mcp-config` → `http://127.0.0.1:<port>/mcp`, already live).
- **MCP scoping** per agent: NeuroClaw HTTP MCP always; composio session minted per agent when enabled (mirrors `claude-cli.ts`).

---

## Config

New `config.claudeInteractive` getter:

| Var | Default | Notes |
|---|---|---|
| `CLAUDE_INTERACTIVE_ENABLED` | `false` | Master switch for the provider. |
| `CLAUDE_INTERACTIVE_RUN_USER` | *(empty)* | Optional non-root user to run `claude` as (sandboxing alternative to allowlist). |
| `CLAUDE_INTERACTIVE_IDLE_REAP_MIN` | `10` | Idle minutes before a tmux session is killed (v1 default low to cap orphan blast radius). |
| `CLAUDE_INTERACTIVE_TURN_TIMEOUT_MS` | `600000` | Per-turn await timeout (no `Stop` hook → fail turn). |
| `CLAUDE_INTERACTIVE_MAX_SESSION_MS` | `3600000` | Absolute hard-kill age for any tmux session, independent of idle (orphan backstop). |

`claude-interactive` is added to `MODEL_PROVIDERS` with a catalog refresher seeded from the `anthropic` model list (reuse `fetchClaudeCliModels()`), and to the agent-editor provider dropdown + `activeCatalog` (mirrors the kimi/minimax model-catalog work). The hook-post port reuses `DASHBOARD_PORT`.

---

## Session lifecycle

- **Create:** first turn for a NeuroClaw session → `ensureSession` launches `claude` in `nc-<sessionId>`, deterministic `--session-id`, auto-accept trust.
- **Reuse:** subsequent turns → same live REPL, `send-keys`.
- **Resume after NeuroClaw restart:** tmux sessions survive a NeuroClaw restart (separate process tree — a feature: history is recoverable). If the tmux session is gone, relaunch with `--resume <uuid>` to recover Claude's own history.
- **Startup orphan reconciliation (required):** because tmux sessions outlive the NeuroClaw process, a crash/forced restart leaves `nc-*` sessions with no in-memory pending-turn registry — orphans that would otherwise linger until idle-reap. On boot, enumerate `tmux list-sessions` matching `nc-*` and **kill any with no corresponding active NeuroClaw session** (re-adopt the rest lazily via `--resume` on their next turn). This is the crash-path complement to the graceful-shutdown kill.
- **Idle reap:** a scheduler kills tmux sessions idle beyond `CLAUDE_INTERACTIVE_IDLE_REAP_MIN`. Default reduced to **10** for v1 (orphan blast-radius cap), tunable up.
- **Concurrency:** one REPL per NeuroClaw session; multiple sessions run in parallel tmux sessions (bounded by a soft cap, logged when exceeded).
- **tmux scrollback:** set the session `history-limit` to ~2000 lines (tmux-process memory, not Node). Capture doesn't depend on scrollback (transcript is the source of truth); this only bounds the Phase-2 watch view.

---

## Error handling

| Condition | Behavior |
|---|---|
| Trust prompt on launch | auto-accept (`send-keys Enter`); if it reappears, fail the turn with a clear message. |
| REPL never reaches ready | timeout in `ensureSession` → error chunk, kill session. |
| Stop hook never arrives | `CLAUDE_INTERACTIVE_TURN_TIMEOUT_MS` → error chunk, mark turn failed, optionally kill session. |
| `claude` exits / crashes mid-turn | detected via `isAlive`/pane → fail turn, relaunch with `--resume` on next turn. |
| Auth/usage-limit message in transcript | surfaced as an error (reuse the auth-error detection pattern from `claude-cli.ts`). |

---

## Security & governance

- **No `bypassPermissions`/skip-permissions** (root-blocked anyway). Tool access is the generated per-agent `permissions.allow` allowlist; default-deny otherwise.
- **`/api/claude-hook`** is unauthenticated by the dashboard token (the Inngest pattern) but requires a **per-session secret** embedded in the generated hook command; reject mismatches. Bind to `127.0.0.1`.
- **Broker secrets** injected into the tmux/`claude` process env via `buildAgentScopedEnv` (same as the SDK path); the stream scrubber is unnecessary (we read clean text from the transcript, not raw stdout) but the hook script must avoid echoing secrets. The `claude` subprocess inherits the parent's `process.env` (incl. API keys) exactly as the existing `spawn`-based `--version`/SDK paths already do — **no new exposure**; note this in code.
- **Optional non-root runner** (`CLAUDE_INTERACTIVE_RUN_USER`) for true sandboxing.
- **Deployment constraint (TTY + shell tools):** an interactive REPL gives `claude` a real terminal. If the agent's allowlist includes `Bash` (or other shell/computer tools), Claude can execute arbitrary commands — intended for `exec_enabled` agents, but a real risk on an unsandboxed host. The per-agent allowlist + `CLAUDE_INTERACTIVE_TURN_TIMEOUT_MS` + `CLAUDE_INTERACTIVE_MAX_SESSION_MS` are the guards; operators **must not** enable shell tools for interactive agents outside a sandboxed deployment (non-root runner, container, or restricted host). `CLAUDE_INTERACTIVE_ENABLED=false` by default is the safe posture until this is reviewed per-deployment.

---

## Phasing

- **Phase 1 — per-turn capture (the cost/ToS win):** tmux primitives, provider, generated settings/mcp-config, `/api/claude-hook`, Stop-hook capture, config + provider wiring (dispatch, catalog, editor). Progress via tool/notification hooks → `onMeta`.
- **Phase 2 — live "watch" terminal:** stream the tmux pane to an xterm in the dashboard via the existing `terminal-ws` infra (`tmux pipe-pane`), with optional type-into-the-session passthrough. Phase-2-specific requirements (these *do* matter for the human-facing pane, unlike the Phase-1 capture path):
  - **Resize:** the watch view must forward xterm cols/rows → `tmux resize-window`/`resize-pane` so Claude's TUI renders at the viewer's width (column width affects TUI markdown/table rendering — though never the captured answer). The Phase-1 tmux session launches at a fixed `-x 220` so unwatched output is well-formed.
  - **Auth parity:** the watch WebSocket/SSE reuses `terminal-ws`'s existing dashboard-token guard (the same `/api/terminal` auth) — *not* the per-session-secret used by the unattended `/api/claude-hook` POST.

---

## What stays unchanged

| Component | Reason |
|---|---|
| `src/providers/claude-cli.ts` (Agent SDK path) | Still works (metered post-June-15); remains the default `provider='anthropic'`. |
| `claude-gateway` / `kimi` / `minimax` | API-key gateways, unaffected by June 15. |
| SQLite schema, sessions/messages | NeuroClaw still owns persistence; Claude's own transient session history is separate. |
| `alfred.ts` orchestration, chatStream contract | New provider conforms to the existing signature. |

---

## Files

**Create:**
- `src/system/claude-tmux.ts` — tmux primitives.
- `src/providers/claude-interactive.ts` — provider + pending-turn registry.
- `scripts/claude-stop-hook.mjs` — hook capture script (Stop/PostToolUse/Notification).

**Modify:**
- `src/config.ts` — `claudeInteractive` getter.
- `src/dashboard/routes.ts` — `POST /api/claude-hook` (pre-token, per-session secret).
- `src/dashboard/server.ts` — mount the hook route before the token middleware; start the idle-reap scheduler.
- `src/agent/alfred.ts` — dispatch `provider='claude-interactive'` to the new provider.
- `src/system/model-catalog.ts` — add `claude-interactive` to `MODEL_PROVIDERS` + refresher.
- `src/dashboard/v2/src/page-agents.jsx` — provider dropdown + `activeCatalog` entry (needs `npm run build:dashboard`).

---

## Open decisions (settled)

- **Long-lived REPL** per session (not relaunch-per-turn). Fallback documented.
- **Default permission mode + per-agent allowlist** (not non-root user by default; `CLAUDE_INTERACTIVE_RUN_USER` available).
- **Phase 1 = capture; Phase 2 = watch view.**

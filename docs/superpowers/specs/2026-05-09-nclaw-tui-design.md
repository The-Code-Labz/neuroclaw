# nclaw TUI — ink Split-Panel Design

**Date:** 2026-05-09
**Status:** Approved — ready for implementation planning

## Overview

Replace the `readline`-based REPL loop and ANSI `Renderer` class in `nclaw-cli/src/index.ts` with an `ink` (React for terminals) split-panel UI. All protocol, executor, config, and tree modules stay untouched — only the UI layer changes.

The result: a persistent split-panel interface with a scrollable conversation pane, a combined sidebar, and a sticky input bar at the bottom — closest to Claude Code's terminal feel.

---

## Layout

```
┌─ ConversationPane (flex:1) ──────────────┬─ Sidebar (22 chars) ─┐
│                                           │  Agent               │
│  nclaw  code agent  ·  ~/my-project       │  ● Alfred            │
│                                           │    orchestrator      │
│  ┌ You                                    │                      │
│  │ fix the auth bug in login.ts           │  Recent tools        │
│  └─                                       │  ◆ fs_read           │
│                                           │    login.ts  0.3s ✓  │
│  ┌ Alfred                                 │  ◆ fs_write          │
│  │ Reading login.ts...                    │    login.ts  0.1s ✓  │
│  │ ◆ fs_read  src/auth/login.ts           │                      │
│  │ ✓ fs_read done                         │  Team                │
│  │ Missing await on validateToken().      │  ○ Coder             │
│  │ ◆ fs_write  src/auth/login.ts          │  ○ Researcher        │
│  │ ✓ fs_write done                        │  ○ Planner           │
│  │ Done. Token validation now awaited.    │                      │
│  └─                                       │  Session             │
│                                           │  ● connected         │
│  ↑↓ scroll history                        │  localhost:3141      │
│                                           │  sess_abc123         │
├───────────────────────────────────────────┴──────────────────────┤
│ ›  _                              /agent · /help · /init · Ctrl+C │
└──────────────────────────────────────────────────────────────────┘
```

Runs in alternate screen buffer (ink default) — exiting nclaw restores the previous terminal state.

---

## Component Tree

```
App                        — ink root; owns all state; orchestrates chat loop
├── ConversationPane       — flex:1, scrollable message list
│   └── MessageBubble[]    — one per user/agent turn; renders chunks, tool events
├── Sidebar                — fixed 22 chars wide
│   ├── AgentSection       — active agent name + role
│   ├── ToolLogSection     — last 8 tool calls (name, short path, duration, status)
│   ├── TeamSection        — inactive agents listed
│   └── SessionSection     — connection status, host, sessionId
└── InputBar               — useInput hook; normal mode + confirm mode
```

All components live in `nclaw-cli/src/ui/`.

---

## State (App)

```ts
type AppState = {
  messages:        Message[];          // full conversation history
  scrollOffset:    number;             // index of first visible message in ConversationPane
  toolLog:         ToolEntry[];        // last 8 tool calls for sidebar
  agents:          RemoteAgent[];      // fetched on start + /agent refresh
  currentAgent:    RemoteAgent;
  sessionId:       string | undefined;
  streaming:       boolean;            // true while SSE in flight
  pendingConfirm:  ConfirmRequest | null;  // non-null = InputBar in confirm mode
  pendingAgentPick: boolean;           // non-false = InputBar accepts 1–N agent selection
  error:           string | null;
};

type Message = { role: 'user' | 'agent'; agentName?: string; chunks: string[] };
type ToolEntry = { tool: string; label: string; status: 'running' | 'done' | 'error'; durationMs?: number };
type ConfirmRequest = { command: string; resolve: (yes: boolean) => void };
```

---

## Data Flow

### Normal turn

```
User types → InputBar.onSubmit(text)
  → App.handleSubmit(text)
      → push user Message to state
      → set streaming = true
      → call chat() from remote.ts with callbacks:
          onChunk(text)       → append to current agent Message chunks
          onDisplay(event)    → update toolLog entries (tool_call / tool_done)
          onSession(id)       → store sessionId
      → on done: set streaming = false
  → React re-renders → ink redraws
```

### Confirm gate (bash_run)

When `remote.ts` receives a `tool_call` for `bash_run`, instead of calling `rl.question()` it calls a `requestConfirm(command)` function that:

1. Sets `pendingConfirm = { command, resolve }` in App state
2. `InputBar` detects `pendingConfirm !== null` and renders: `Run: <command>  [y/N]`
3. On keypress `y` / `Y` / `n` / `N` / `Enter`: calls `resolve(yes)`, clears `pendingConfirm`
4. Normal input mode resumes

`confirm.ts` is kept but its `askConfirm(prompt, rl)` is not used in the ink path. The `requestConfirm` function is a simple Promise wrapper passed into `remote.ts` as a callback alongside `onChunk`/`onDisplay`.

### /agent switcher

`/agent` in InputBar → App fetches fresh agent list → sets `pendingAgentPick` → ConversationPane renders numbered list inline → InputBar accepts `1`–`N` → App updates `currentAgent` → normal mode resumes.

### Scroll

ink has no native scroll widget. `ConversationPane` implements scroll manually: it tracks `scrollOffset` (index of first rendered message) in App state. On Up/Down keypress (when not in confirm or agent-pick mode), `InputBar` increments/decrements `scrollOffset`. `ConversationPane` renders a slice of `messages` starting at `scrollOffset` that fits the available terminal height. When `streaming = true`, `scrollOffset` is pinned to the bottom (auto-scroll); user pressing Up while streaming sets a `userScrolled` flag that disables auto-scroll until the next turn begins.

### Input history

`InputBar` maintains a `history: string[]` array. Up arrow recalls previous entries, down arrow moves forward. Implemented with `useInput` from ink.

---

## Dependencies Added

| Package | Role |
|---------|------|
| `ink` | Terminal UI framework (React for CLI) |
| `react` | ink peer dependency |
| `@types/react` | TypeScript types (devDep) |

ink v5 requires Node ≥ 18. The existing `engines.node` is `>=20` so no constraint change needed.

---

## Files Changed

| Action | Path | Notes |
|--------|------|-------|
| New | `nclaw-cli/src/ui/App.tsx` | Root component; owns state; orchestrates chat |
| New | `nclaw-cli/src/ui/ConversationPane.tsx` | Scrollable message list |
| New | `nclaw-cli/src/ui/MessageBubble.tsx` | One user or agent turn |
| New | `nclaw-cli/src/ui/Sidebar.tsx` | Combined sidebar panel |
| New | `nclaw-cli/src/ui/InputBar.tsx` | useInput, history, confirm mode, slash dispatch |
| Modify | `nclaw-cli/src/index.ts` | Thin launcher: config check → `render(<App />)` |
| Modify | `nclaw-cli/src/remote.ts` | Add `onConfirm` callback param; remove `rl` param from `chat()` signature |
| Modify | `nclaw-cli/package.json` | Add ink, react runtime deps; @types/react devDep |
| Modify | `nclaw-cli/tsconfig.json` | Add `"jsx": "react"` |
| Unchanged | `nclaw-cli/src/executor.ts` | Local tool execution |
| Unchanged | `config.ts` | Config read/write |
| Unchanged | `tree.ts` | CWD scanner |
| Unchanged | `confirm.ts` | Kept for reference; not called in ink path |

---

## nclaw config subcommand

`nclaw config` (re-runs setup wizard) runs before ink is initialized — it uses the existing `readline`-based `runConfig()` from `index.ts` and exits. No ink involved. This keeps the setup wizard simple and avoids ink startup overhead for a one-shot flow.

---

## Error Handling

| Scenario | Behavior |
|----------|----------|
| Connection check fails on startup | Print error to stderr, `process.exit(1)` before ink starts |
| Invalid token mid-session | `onError` callback → App sets `error` state → rendered in ConversationPane as red error line |
| SSE stream drops | Same as above; user can retry by sending another message |
| No active agents on server | Error before ink starts, same as today |
| `pendingConfirm` resolve never called | `remote.ts` has a 30s timeout that rejects with `user denied`; App clears `pendingConfirm` |

---

## Out of Scope

- Mouse support
- Syntax highlighting of code blocks
- Markdown rendering (bold/italic) in conversation
- `/config` inline re-wizard (nclaw config subcommand handles this outside ink)
- Windows compatibility for `bash_run` (existing constraint)

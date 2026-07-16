# Mission Control Wave 3 — Item I: Interrupt Coverage for CLI / tmux Planes

**Status:** DRAFT (awaiting ASAGI review)
**Author:** Oracle
**Date:** 2026-07-16
**Depends on:** Item C (runaway/stop mechanism — `stream-control.ts`, Sentinel runaway pass) and Item G (signal threading for anthropic/gateway plane), both LIVE on `main`.

---

## 1. Purpose & honest scope

Item C shipped the runaway/stop **hard-stop** and proved it works on the **OpenAI-Agents backbone** (0.099 s kill, live-verified). Item G extended the same `AbortSignal` wire to the **anthropic + gateway (claude-gateway/kimi/minimax)** plane via the Claude Agent SDK's HTTP-level abort.

**What is still UNCOVERED today** — a `stopStream`/runaway interrupt is a *silent no-op* on these provider planes because `chatStream()`'s dispatch drops `signal` before calling them:

| Plane | Dispatch fn | Provider generator | Live abort today? |
|---|---|---|---|
| codex (CLI backend) | `chatStreamCodexCli` (alfred.ts:1422) | `streamCodexCliChat` (codex-cli.ts:143) | ❌ none |
| codex (app-server backend) | `chatStreamCodexCli` → `streamCodexAppServerChat` | codex-app-server.ts | ❌ none |
| opencode | `chatStreamOpencodeCli` (alfred.ts:1578) | `streamOpencodeCliChat` (opencode-cli.ts:106) | ❌ none |
| antigravity (tmux `agy`) | `chatStreamAntigravityCli` (alfred.ts:1702) | `AgySessions` (antigravity-session.ts) | ❌ none |
| antigravity (`--print` fallback) | `chatStreamAntigravityCli` | `streamAntigravityChat` (antigravity.ts:162) | ❌ none |
| claude-interactive | inside `chatStreamAnthropic` (alfred.ts:1243) | `streamClaudeInteractiveChat` (claude-interactive.ts:127) | ❌ EXCLUDED (documented) |

**Honest post-Item-I claim (to keep the Wave-1 false-invariant discipline):**
After Item I, interrupt coverage is **genuinely complete for all provider planes** for the *claim-time / task-level* stop, and provides a *true mid-generation kill* for codex-cli / opencode / antigravity `--print`. The tmux planes (antigravity `agy`, claude-interactive) get a **turn-level interrupt (SIGINT / pane-kill), not an in-SDK abort** — the session survives for resume. The codex **app-server** backend is the one genuinely-hard case (persistent JSON-RPC, no child to kill) and is scoped as **I3, gated on a verified cancel path** — if no clean cancel exists it ships as a documented exclusion rather than a fake claim.

Nothing in Item I changes behaviour until a stop/runaway actually fires. All new code is inert plumbing.

---

## 2. The shared plumbing pattern (from Item G, proven)

Item G established the exact wire we mirror: thread one `signal?: AbortSignal` param through each dispatch hop, forward it into the provider generator's options, and at the spawn/subprocess boundary attach a synchronous **already-aborted guard + abort listener**.

**Dispatch call sites in `chatStream()` that currently DROP `signal`** (verified):
- codex: `alfred.ts:2256` — `return chatStreamCodexCli(userMessage, sessionId, onChunk, systemPrompt, agentId, onMeta, extraSystemContext, runId, suppressUserMessage);`
- antigravity: `alfred.ts:2262` — `return chatStreamAntigravityCli(...)` (same 9-arg shape)
- opencode: opencode branch (`alfred.ts:2264`+) — `return chatStreamOpencodeCli(...)`

Each of the three functions has an identical 9-param signature ending in `suppressUserMessage?: boolean` (codex-cli 1422–1432, opencode 1578–1588, antigravity 1702–1712). Add `signal?: AbortSignal` as the 10th positional param — **matching the exact ordering used by `chatStreamAnthropic`/`chatStreamClaudeCli` in Item G** so callers stay consistent.

---

## 3. Items

### I1 — codex-cli subprocess kill  `[risk: LOW]`

**Mechanism.** `runQuery` (codex-cli.ts:152) holds `const child: ChildProcess = spawn(...)` at line 215 and already does `child.kill('SIGKILL')` from the timeout timer at line 217. Reuse that exact primitive for external abort.

**Edits:**
1. `CodexCliOptions` — add `signal?: AbortSignal`.
2. `chatStreamCodexCli` signature (alfred.ts:1422) — add `signal?: AbortSignal` (10th param).
3. Forward into the CLI opts object at the `streamCodexChat({...})` call (alfred.ts:1510). **NOTE:** this call feeds BOTH backends (`streamCodexCliChat` and `streamCodexAppServerChat` — see I3). Passing `signal` here is harmless to the app-server path until I3 consumes it.
4. `runQuery` — after `spawn`, add:
   ```ts
   if (opts.signal?.aborted) { try { child.kill('SIGKILL'); } catch {} throw new Error('codex-cli aborted before start'); }
   const onAbort = () => { try { child.kill('SIGKILL'); } catch {} };
   opts.signal?.addEventListener('abort', onAbort, { once: true });
   ```
   and remove the listener in the `finally`/close path to avoid leaks.
5. Dispatch call site alfred.ts:2256 — pass `signal`.

**Behaviour on abort:** SIGKILL the `codex exec` child → the `for await (chunkBuf of stdout)` loop ends → generator throws/returns → `chatStreamCodexCli` catch closes the run. True mid-generation kill.

**Verification:** live test — dispatch a long codex-cli turn, fire `/api/chat/stop`, confirm the child PID dies (`ps`) and kill latency < 1 s.

---

### I2 — opencode-cli subprocess kill  `[risk: LOW]`

Identical shape to I1. `streamOpencodeCliChat` (opencode-cli.ts:106) → `child` at line 166, existing `child.kill('SIGKILL')` timeout at 167.

**Edits:** `OpencodeCliOptions.signal?`; `chatStreamOpencodeCli` signature +signal; forward into the opts object; already-aborted guard + abort listener after spawn; dispatch call site pass `signal`.

**Verification:** same as I1 against an opencode agent.

---

### I3 — codex app-server cancel  `[risk: MED — gated on a real cancel path]`

**The hard one.** When `config.codex.backend === 'app-server'`, `chatStreamCodexCli` routes to `streamCodexAppServerChat` (codex-app-server.ts) — a **persistent JSON-RPC server**, not a per-turn child. `child.kill` from I1 does not apply; killing the shared server would nuke every concurrent codex agent.

**Required investigation (ASAGI, before build):** does the codex app-server JSON-RPC protocol expose a per-turn **cancel/interrupt request** (e.g. an `interruptConversation` / `turn/cancel` method or a cancellable request id)?
- **If yes** → on abort, send that cancel RPC for the active turn's request id. Scope I3 to wire it.
- **If no** → I3 ships as a **documented exclusion**: app-server codex agents fall back to the backbone/Sentinel *task-level* stop only (reassign/block on the next claim), NOT mid-turn. Do **not** claim mid-turn coverage for app-server. Recommend defaulting affected agents to `CODEX_BACKEND=cli` (I1-covered) if mid-turn kill matters.

**Default:** `CODEX_BACKEND` is `cli` (per memory), so I1 covers the common case regardless of I3's outcome.

---

### I4 — antigravity interrupt  `[risk: MED]`

Two sub-paths behind `config.antigravity.tmuxEnabled`:

**I4a — `--print` fallback (tmuxEnabled=false):** `streamAntigravityChat` (antigravity.ts:162). Confirm whether it spawns a child (mirror I1) or is HTTP (mirror Item G's fetch-abort). *ASAGI to confirm the primitive from antigravity.ts:162–258.*

**I4b — `agy` tmux path (tmuxEnabled=true, the live default per memory):** completion resolves via `waitForRespond(activeRunId)` on the respond bus; the tmux session is owned by `AgySessions` which already exposes `kill(key)` (antigravity-session.ts:405 calls `this.kill(key)`). On abort:
1. `AgySessions.kill(key)` for `key = ${sessionId}::${agentId}` (kills the tmux session running the wedged turn), AND
2. reject/settle the `waitForRespond(activeRunId)` promise so `chatStreamAntigravityCli` unblocks instead of hanging until its own turn timeout.

**Caveat (honest):** killing the tmux session ends `agy`'s persistent context for that key; the next turn re-spawns fresh. This is a turn-level interrupt with a session-recreate cost, not an in-place abort. Acceptable for a runaway (the whole point is to stop a wedged turn), but note it in code.

**Edits:** `chatStreamAntigravityCli` +signal; on abort in the tmux branch, call `AgySessions.kill(key)` + settle the respond-wait; dispatch call site alfred.ts:2262 pass `signal`.

---

### I5 — claude-interactive tmux SIGINT  `[risk: MED]`

Lives inside `chatStreamAnthropic` (alfred.ts:1243) — currently the **documented exclusion** (alfred.ts:1257–1261). `chatStreamAnthropic` already receives `signal` (Item G), so the wire reaches this branch; it just isn't consumed.

**Mechanism.** `streamClaudeInteractiveChat` (claude-interactive.ts:127) drives a persistent claude TUI via `tmux send-keys`. The correct interrupt for a REPL turn is **SIGINT (Ctrl-C)**, not a pane kill — `tmux send-keys -t <pane> C-c` interrupts the current turn while the session **survives for --session-id resume** (the whole reason this provider exists).

**Edits:**
1. Add an optional `signal?: AbortSignal` to `streamClaudeInteractiveChat`'s opts and pass `signal` in from alfred.ts:1263 (remove the "intentionally NOT wired" exclusion note, replace with the SIGINT wiring note).
2. On abort, `tmux send-keys -t <pane> C-c` for the interactive session's pane, then settle the turn's completion wait.

**ASAGI to confirm:** (a) the interactive provider exposes/can-derive the tmux pane name for the active turn, and (b) claude's REPL handles a mid-turn `C-c` gracefully (returns to prompt, session resumable) rather than corrupting the session. **If C-c risks corrupting the resumable session, keep I5 as an exclusion** — a task-level stop (block on next claim) is safer than a corrupted REPL.

---

## 4. Build order & gating

1. **I1 + I2 first** — LOW risk, identical proven pattern, true mid-generation kill. Ship together.
2. **I4** — MED, the live antigravity default; ship after I1/I2 with the session-recreate caveat noted.
3. **I3 / I5** — gated on ASAGI's protocol/behaviour confirmation. Each either wires cleanly or ships as an explicit, documented exclusion. **No mid-turn coverage may be claimed for either without a verified interrupt.**

Every item is inert until a real stop/runaway fires. No flag, no migration, no dashboard rebuild — pure signal plumbing that activates on next restart.

## 5. Verification matrix (per item, live)

For I1/I2/I4a: start a long turn → `/api/chat/stop` → assert child PID gone + kill latency < 1 s + run closes as error/stopped.
For I4b/I5: start a long turn → stop → assert the turn unblocks promptly AND a *subsequent* turn on the same agent still works (session survived / re-spawned cleanly).
For I3: per outcome — either assert the cancel RPC stops the turn, or assert (and document) that only the task-level stop applies.

## 6. Non-goals

- No change to the runaway ceilings (25/30/35 ladder stays).
- No change to the stop/runaway trigger logic — this is purely extending *reach* of the existing signal.
- Per-agent budget (Item F) is unrelated and already shipped.

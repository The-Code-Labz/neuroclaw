# Mission Control Wave 3 — Item I: Interrupt Coverage for CLI / tmux Planes

**Status:** REVIEWED (ASAGI 2026-07-16 — 2 FATAL / 1 MAJOR / MINORs, all folded in below)
**Author:** Oracle · **Reviewer:** A.S.A.G.I
**Date:** 2026-07-16
**Depends on:** Item C (runaway/stop mechanism — `stream-control.ts`, Sentinel runaway pass) and Item G (signal threading for anthropic/gateway plane), both LIVE on `main`.

> **Review outcome:** No item ships as-drafted. Key changes: **I3 PROMOTED** from probable-exclusion to a wired feature (`turn/interrupt` RPC confirmed to exist in codex 0.144.1). **I1 has a FATAL prerequisite** (codex-cli missing `signalCode` exit check → an aborted turn is silently recorded as a *successful truncated response* — the exact failure Item C exists to prevent). **I4b FATAL** — `kill(key)` alone does NOT unblock the turn; the signal must be threaded into `pollCompletion`. **I4a downgraded to LOW** (confirmed spawned child). Full findings inline as `[ASAGI · SEVERITY]`.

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
After Item I — **and only once the two FATAL prerequisites below actually land** — interrupt coverage is **genuinely complete for all provider planes** for the *claim-time / task-level* stop, and provides a *true mid-generation kill* for codex-cli / opencode / antigravity `--print` and codex app-server. The tmux planes (antigravity `agy`, claude-interactive) get a **turn-level interrupt (SIGINT / kill), not an in-SDK abort** — the session survives (or cleanly re-spawns) for resume.

`[ASAGI · FATAL]` **Two of these claims are FALSE as literally drafted until fixed:**
- **codex-cli "true mid-generation kill" is currently false.** `codex-cli.ts`'s post-close exit check (~line 294) is `if (child.exitCode !== 0 && child.exitCode !== null)` — it has **no `child.signalCode !== null` branch** (unlike opencode-cli.ts:223 and antigravity.ts:223, which do). A SIGKILL'd child has `exitCode === null`, so the check is skipped. If the runaway had already streamed partial output before the kill, `textAccum` is non-empty, the empty-output guard (alfred.ts:1541) is skipped, and **the truncated turn is recorded as a normal successful completion** — precisely the failure Item C/Sentinel exists to prevent. **Prerequisite fix (I1):** add `|| child.signalCode !== null` to codex-cli's exit check (mirror opencode), OR set an `aborted` flag from the abort listener and extend the existing `if (timedOut)` early-return to `if (timedOut || aborted)`.
- **I4b "unblocks promptly" is currently false** — see I4b below; `kill(key)` alone spins `pollCompletion` to the full hard timeout.

`[ASAGI · FATAL — upgrade]` **The codex app-server is NOT the "genuinely-hard exclusion" I framed it as.** A real per-turn cancel exists: `turn/interrupt { threadId, turnId }` (confirmed via `codex app-server generate-ts` against the installed 0.144.1 binary; `TurnStatus` includes `"interrupted"`). I3 ships as a **wired feature**, not an exclusion — with the turnId-capture plumbing detailed in I3.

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

6. `[ASAGI · FATAL — prerequisite]` **Fix the exit check so an abort is not recorded as success.** codex-cli.ts's post-close check (~line 294) lacks the `child.signalCode !== null` branch that opencode/antigravity already have. Add it, OR set `aborted = true` in the abort listener and change the existing `if (timedOut)` early-return (~line 285) to `if (timedOut || aborted)`. Without this, a partial-output runaway that gets SIGKILL'd is persisted as a normal completion (alfred.ts:1548+) and `endRun` is never called with `status:'error'`. **This edit is mandatory and must land in the same PR as I1 — the "true mid-generation kill" claim is false without it.**

**Behaviour on abort (post-fix):** SIGKILL the `codex exec` child → the `for await (chunkBuf of stdout)` loop ends → the `aborted`/`signalCode` branch throws → `chatStreamCodexCli` catch closes the run as error. True mid-generation kill.

`[ASAGI · MINOR]` **Queued-turn gap:** `acquire()` (codex-cli.ts:63) has an unbounded FIFO queue when `concurrencyLimit` (default 1) is exhausted. The abort listener only attaches post-spawn, so aborting a turn still *waiting* for a slot doesn't cancel it — it spawns-then-immediately-kills once its slot opens. Acceptable at default concurrency=1; add a comment.

**Verification:** live test — dispatch a long codex-cli turn, fire `/api/chat/stop`, confirm the child PID dies (`ps`), kill latency < 1 s, AND the run is recorded as **stopped/error, not a truncated success** (regression-guard for the FATAL above).

---

### I2 — opencode-cli subprocess kill  `[risk: LOW]`

Identical shape to I1. `streamOpencodeCliChat` (opencode-cli.ts:106) → `child` at line 166, existing `child.kill('SIGKILL')` timeout at 167.

**Edits:** `OpencodeCliOptions.signal?`; `chatStreamOpencodeCli` signature +signal; forward into the opts object; already-aborted guard + abort listener after spawn; dispatch call site pass `signal`.

**Verification:** same as I1 against an opencode agent.

---

### I3 — codex app-server `turn/interrupt`  `[risk: MED — WIRED, was mis-scoped as exclusion]`

`[ASAGI · FATAL — upgrade]` When `config.codex.backend === 'app-server'`, `chatStreamCodexCli` routes to `streamCodexAppServerChat` (codex-app-server.ts) — a **persistent JSON-RPC server**, not a per-turn child. `child.kill` from I1 does not apply. **But a real per-turn cancel exists** (confirmed via `codex app-server generate-ts` against the installed 0.144.1 binary):

```
ClientRequest: … | { method: "turn/interrupt", params: TurnInterruptParams } | …
TurnInterruptParams  = { threadId: string, turnId: string }
TurnInterruptResponse = Record<string, never>   // empty ack
TurnStatus = "completed" | "interrupted" | "failed" | "inProgress"
ServerNotification methods include "turn/started" AND "turn/completed"
```

So I3 is a **wired feature**. Two load-bearing gaps the draft missed:

1. **`turnId` is never captured today.** The code calls `proc.request('turn/start', {threadId, input})` and only awaits `turnPromise` (line 714–717) for error surfacing — the resolved `Turn.id` is discarded. `turn/interrupt` needs `{threadId, turnId}`. **Fix:** add a `once('turn/started:${threadId}', …)` listener in `createTurnSubscription` (mirror the existing `once('turn/completed:${threadId}', onCompleted)` at line 619) to capture `turn.id`. **Handle the race** where abort fires before `turn/started` arrives — buffer the interrupt intent and send it the moment turnId is known.
2. **`onCompleted` (line 612) ignores `turn.status`** — it treats *any* `turn/completed` as a clean finish. After sending `turn/interrupt` we rely on `turn/completed` firing with `status:"interrupted"` to unblock `drain()`. Reasonable given the enum but **unverified from static protocol — must be a live-test gate.** If it doesn't fire, the existing `hardTimer` (config.codex.timeoutMs) is the only backstop → worst-case latency is the full timeout, not fast.
3. **`CodexAppServerOptions` needs a `signal?: AbortSignal` field** (currently absent) — required both to consume the signal and to keep the shared `streamCodexChat({...})` union call-site (alfred.ts:1510, feeds both backends) type-checking.

**Default:** `CODEX_BACKEND` is `cli` (per memory), so I1 covers the common case; I3 makes app-server first-class rather than a hole.

`[ASAGI · INFO]` codex-app-server.ts's header says "verified against codex 0.128.0"; this box runs 0.144.1 (where `turn/interrupt` is confirmed). The live binary is whatever `CODEX_CLI_COMMAND`/PATH resolves — re-confirm `turn/interrupt` existed at 0.128.0 if any deployed box is pinned older.

---

### I4 — antigravity interrupt  `[risk: MED]`

Two sub-paths behind `config.antigravity.tmuxEnabled`:

**I4a — `--print` fallback (tmuxEnabled=false):** `[ASAGI · confirmed → risk LOW]` `streamAntigravityChat` (antigravity.ts:162) **spawns a child**: `const child: ChildProcess = spawn(cmd, ['--print', fullPrompt], {...})` (line 195). Mirror I1's `child.kill('SIGKILL')`. Its exit check (line 223) **already includes `|| child.signalCode !== null`**, so a SIGKILL from the abort listener correctly throws instead of silently succeeding — I4a needs **no** codex-cli-style prerequisite fix. Same abort-listener + already-aborted-guard pattern as I1/I2.

**I4b — `agy` tmux path (tmuxEnabled=true, the live default per memory):** `[ASAGI · FATAL]` The draft's premise was wrong. **There is no `waitForRespond(activeRunId)` to settle.** The actual blocking call is `AgySessions.sendAndAwait()` → `pollCompletion()` (antigravity-session.ts:246–309) — a `while (Date.now() < deadline)` loop that polls `this.capture(name)` every 800 ms. `capture()` swallows tmux errors (`.catch(() => ({ stdout: '' }))`), so after `kill(key)` every poll returns `''`, neither the `generating` nor `idle` regex matches, `settled` never flips → **the loop spins to the full `config.antigravity.timeoutMs`, i.e. same latency as no interrupt at all.** Kill-only defeats the entire item.

**Required fix (not in draft):** thread `signal` into `sendAndAwait`/`pollCompletion` and check `opts.signal?.aborted` **inside the `while` loop** (break/throw immediately), *in addition to* killing the tmux session. Both are needed: the loop-check unblocks the caller; the `kill(key)` stops the wedged `agy` process.

- **Key construction (`[ASAGI · MINOR]`):** the real key is `` `${sessionId}::${agentId ?? 'default'}` `` (alfred.ts:1771) — note the `'default'` fallback the draft omitted. The abort handler's lookup must match exactly.
- **Session-identity race (`[ASAGI · MINOR]`):** `kill(key)` is idempotent, but if abort fires just as turn N completes and turn N+1 has already re-spawned a fresh session on the same key, a naive `kill(key)` kills N+1's fresh session. Low likelihood (per-session dispatch is serial) — guard by comparing session identity, not just key, before killing.

**Caveat (honest):** killing the tmux session ends `agy`'s persistent context for that key; the next turn re-spawns fresh. Turn-level interrupt with a session-recreate cost, not an in-place abort. Acceptable for a runaway — note it in code.

**Edits:** `chatStreamAntigravityCli` +signal; thread `signal` into `pollCompletion` + check in the loop; on abort call `AgySessions.kill(key)` (identity-guarded); dispatch call site alfred.ts:2262 pass `signal`.

---

### I5 — claude-interactive tmux SIGINT  `[risk: MED — gated on a live corruption test]`

Lives inside `chatStreamClaudeCli` (defined alfred.ts:1147; the branch is at line 1243) — currently the **documented exclusion** (alfred.ts:1257–1261). `[ASAGI · MINOR]` the draft mislabeled the enclosing function as `chatStreamAnthropic` (947), which is a thin retired shim forwarding to `chatStreamClaudeCli`; the line number 1243 is correct. `signal` already reaches this branch via Item G; it just isn't consumed.

**Mechanism.** `streamClaudeInteractiveChat` (claude-interactive.ts:127) drives a persistent claude TUI via `tmux send-keys`. Interrupt = **SIGINT (Ctrl-C)** via `tmux send-keys -t <pane> C-c`, so the session **survives for --session-id resume**.

`[ASAGI · confirmed]` **Pane name is derivable:** `tmuxName(sessionId) = 'nc-' + sessionId` (claude-interactive.ts:34, private — export or wrap it).

`[ASAGI · MAJOR — the load-bearing correction]` Completion is driven by the `pending` map + Stop-hook callback (`resolveClaudeHook`, claude-interactive.ts:236–257) and a `setTimeout` reject (203–206). **There is NO guarantee the Stop hook fires after a mid-generation C-c** (it's documented for normal turn completion; interrupt semantics are undocumented). So the abort handler must **NOT wait for the Stop hook** — it must directly do what the timeout callback already does, immediately, paired with the C-c: `clearTimeout(p.timer); pending.delete(sessionId); p.reject(new Error('interactive turn interrupted'))`. Settling directly is buildable regardless of the corruption answer.

`[ASAGI · MAJOR — live test required before shipping]` Whether a mid-turn `C-c` **corrupts the resumable session** is an empirical property of the Claude Code CLI's own REPL, unknowable from this codebase. **Gate:** run a live test — interrupt mid-turn, ideally while an `mcp__neuroclaw__*` tool call is in flight (a `tool_use` block open with no `tool_result`), then verify `--resume` still works cleanly. **If that test isn't run or fails, I5 stays an EXCLUSION exactly as today** — a task-level stop (block on next claim) is safer than a corrupted REPL.

**Edits (only if the corruption test passes):**
1. Add `signal?: AbortSignal` to `streamClaudeInteractiveChat`'s opts; pass `signal` from alfred.ts:1263; replace the "intentionally NOT wired" note with the SIGINT wiring note.
2. On abort: `tmux send-keys -t nc-<sessionId> C-c` **and** immediately settle `pending` directly (clearTimeout + delete + reject) — do not await the Stop hook.

---

## 4. Build order & gating  `[revised per ASAGI]`

1. **I2 + I4a first** — genuinely LOW, correct as-specced, both already have the `signalCode` exit branch. Cleanest wins. Ship together.
2. **I1** — LOW *once the FATAL prerequisite lands in the same PR* (codex-cli `signalCode`/`aborted` exit-check fix). Do not ship I1 without it — an aborted turn recorded as success is worse than no interrupt.
3. **I4b** — MED; the live antigravity default. Requires threading `signal` into `pollCompletion` (kill-only is a no-op) + the identity-guarded key. Ship after I1/I2 with the session-recreate caveat.
4. **I3** — MED, **wire it** (not an exclusion): `turn/interrupt` RPC + turnId-capture plumbing + `CodexAppServerOptions.signal`. Gated on a live check that `turn/completed` fires with `status:"interrupted"` post-interrupt.
5. **I5** — **gated on the live C-c-mid-tool-call corruption test.** Passes → wire SIGINT + direct `pending` settle. Fails/skipped → stays the current documented exclusion. No mid-turn claim without the passing test.

`[ASAGI · MINOR]` **Listener-leak is LOW by architecture, not by cleanup.** `stream-control.ts` mints a fresh `AbortController` per turn and deletes it after; listeners attached to a per-turn signal die with the turn regardless of manual removal (nothing else holds a reference). The "remove listener in finally" instruction is correct hygiene but is **not** covering a real leak — state it as hygiene, don't imply it's load-bearing. Double-kill races (timeout timer + abort listener both firing `child.kill`) are harmless — `try{}catch{}`-wrapped kill on a dead child is a no-op.

Every item is inert until a real stop/runaway fires. No flag, no migration, no dashboard rebuild — pure signal plumbing that activates on next restart.

## 5. Verification matrix (per item, live)

For I1/I2/I4a: start a long turn → `/api/chat/stop` → assert child PID gone + kill latency < 1 s + run closes as error/stopped.
For I4b/I5: start a long turn → stop → assert the turn unblocks promptly AND a *subsequent* turn on the same agent still works (session survived / re-spawned cleanly).
For I3: per outcome — either assert the cancel RPC stops the turn, or assert (and document) that only the task-level stop applies.

## 6. Non-goals

- No change to the runaway ceilings (25/30/35 ladder stays).
- No change to the stop/runaway trigger logic — this is purely extending *reach* of the existing signal.
- Per-agent budget (Item F) is unrelated and already shipped.

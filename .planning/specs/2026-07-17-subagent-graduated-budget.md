# Spec: Sub-Agent Graduated Turn Budget + Resumable Ceiling + Discovery-Skip

**Date:** 2026-07-17
**Author:** Oracle
**Status:** REVISED v2 — ASAGI reviewed (approve-with-corrections), all 5 folded in. Build-ready.
**Origin:** User observed that parent agents (Jarvis, F.R.I.D.A.Y, Charlotte, video agents) can run long tool loops, but when they **delegate** a long bounded job to a `run_subtask` sub-agent, it dies at a low ceiling. Charlotte's full-playlist YouTube audit failed **three times** (Jul 10, Jul 11, Jul 17) at the *same page-6 wall* — a structural budget failure, not flaky work.

---

## 1. Problem — two separate turn-budget systems, and delegation falls into the weak one

| | Parent agents | Sub-agents (`run_subtask`) |
|---|---|---|
| Governed by | `src/agent/turn-budget.ts` — **graduated presets** | `src/system/sub-agent-runner.ts` — **flat number** |
| Budget | light 10/20 · normal 60/120 · heavy 80/160 · **marathon 200/400** + per-agent + per-session overrides | `SUB_AGENT_MAX_TOOL_TURNS` = **16**, full stop |
| On limit | **soft** (checkpoint + pause, resumable) → **hard** (stop) | hard die → returns `[sub-agent incomplete]` *string* |
| Fail-streak guard | yes (give-up condition, this session) | **none** — bare `for` loop |
| Progress-aware | yes | no |

**Consequence:** when Charlotte (a parent who can run marathon = 400 turns) delegates a 44-page sequential pagination to a sub-agent, the sub-agent runs under the flat **16** on cheap Kimi/MiniMax. At ~5 turns/page (discovery + fetch + normalize + save + validate) it hits the wall at ~page 6. **Three failures, identical ceiling — structural, not flaky.** The same trap will bite any video-agent that delegates a long render-poll loop, or any agent that delegates a multi-page fetch.

### 1.1 Root cause has two layers
1. **Cap mismatch** — sub-agents get a flat, low, non-resumable ceiling while their parents get graduated/resumable/marathon budgets. `run_subtask` has a `priority` knob (`simple|complex|frontier`) but it only picks the **model tier** — there is **no turn-budget knob at all**.
2. **Per-page cost** — ~5 turns/page is the real killer. The sub-agent **re-runs tool discovery** (`search_tools → get_tool_schema → call_tool`) every loop because the parent didn't hand it the exact tool. Even a big budget gets eaten by wasteful re-discovery.

---

## 2. Non-goals

- **NOT** raising the flat number 16→128 (band-aid: reintroduces runaway-token risk on cheap models with no progress-guard).
- **NOT** true transcript-resume of a detached sub-agent (sub-agents are stateless fire-and-forget promises; persisting the full messages array across a re-spawn is a much larger change — see §4.2 for the honest, pragmatic version).
- **NOT** changing parent (`turn-budget.ts`) behavior — only sub-agents.
- **NOT** removing the flat `SUB_AGENT_MAX_TOOL_TURNS` env var (kept as an absolute clamp / kill-switch — see §3.1).

---

## 3. Design

### 3.1 Component A — Graduated budget keyed off the EXISTING `triage.complexity`

`triage.complexity` already resolves to `simple|complex|frontier` (from `run_subtask`'s `priority` enum or the keyword scorer). Introduce a preset map mirroring `WORKLOAD_PRESETS`:

```ts
// src/system/sub-agent-runner.ts (or a small sibling for testability)
export const SUBAGENT_TURN_PRESETS = {
  simple:   parseInt(process.env.SUB_AGENT_TURNS_SIMPLE   ?? '32',  10),
  complex:  parseInt(process.env.SUB_AGENT_TURNS_COMPLEX  ?? '96',  10),
  frontier: parseInt(process.env.SUB_AGENT_TURNS_FRONTIER ?? '200', 10),
} as const;
```

- `runOnRoute` reads its ceiling from `SUBAGENT_TURN_PRESETS[triage.complexity]` instead of the flat `MAX_TOOL_TURNS`. **The module-level `const MAX_TOOL_TURNS` (sub-agent-runner.ts:271) is DELETED** — it's evaluated once at import, not per-request; the budget must resolve per-call inside `runOnRoute` off `triage.complexity`.
- **Backward-compat / absolute clamp — ⚠️ ASAGI C1 (BLOCKING):** the clamp must read **`process.env.SUB_AGENT_MAX_TOOL_TURNS` directly**, NOT `config.subAgent.maxToolTurns`. The config getter is `parseInt(process.env.SUB_AGENT_MAX_TOOL_TURNS ?? '16', 10)` — it is *always* a number, so you cannot distinguish "operator pinned 16" from "nobody touched it." Sourcing the clamp from the config field would silently clamp **every** deployment to 16 forever → the whole feature is a no-op. Copy the exact precedent already in the same `subAgent` getter (`kimi.enabled`, config.ts:726):
  ```ts
  const clampRaw = process.env.SUB_AGENT_MAX_TOOL_TURNS;
  const clamp    = clampRaw !== undefined ? parseInt(clampRaw, 10) : null;
  const budget   = clamp !== null ? Math.min(preset, clamp) : preset;
  ```
  Unset ⇒ presets govern. Set ⇒ hard upper bound. `config.subAgent.maxToolTurns` stays for anything that wants "the flat default," but Component A must not source its clamp from it.
- **No new `run_subtask` schema field.** The parent already declares scale via `priority` → `triage.complexity`. Zero call-site churn for existing spawns.
- **Plumbing:** `runOnRoute(opts, route, ctx, systemPrompt)` does not currently receive `triage`. `executeSubAgent` (line 365) already has `triage` in scope and is the **sole** caller (line 408) — one-line signature change, one call site, no fan-out risk.

### 3.2 Component B — Progress-guard (the safety net that makes a 200 ceiling SAFE)

A big budget on a cheap model is dangerous *only* if a flailing loop can burn all of it. Port the **shape** of the consecutive-fail-streak give-up (streak-resets-on-success) into `runOnRoute` — but **⚠️ ASAGI C-Q2: do NOT blind-port the Claude-CLI regex taxonomy** (`"has not been read yet"`, `InputValidationError`, stale-read text). Those are Claude Code tool-error strings that never appear in an **OpenAI-shaped** sub-agent tool result. Port the shape from `openai-agents-backbone.ts`'s `onToolResult` (JSON-parse the result, check `p.error` / `p.ok===false`, reset-on-clean), and build a **new taxonomy from what `dispatchOpenAiTool`/`dispatchMetaTool` actually emit** on this surface:

| Result string | Weight | Rationale |
|---|---|---|
| `"Invalid ${name} arguments"` (malformed tool-call JSON) | **half** | Kimi/MiniMax mis-format JSON often (see minimax `argChunk normalization` memory) — self-correcting; the model just needs to fix its JSON |
| `"Unknown tool: ${name}. Use search_tools…"` | **half** | model named it wrong — self-correcting via discovery |
| `"Tool '${name}' is not available inside a sub-agent"` / gated | **full** | retrying the same gated tool will NEVER work — burn the streak fast |
| any clean (non-error) result | **reset to 0** | progress |

- `failStreak` **resets to 0 on any clean tool result**.
- Bail early when `failStreak` crosses `SUB_AGENT_MAX_FAIL_STREAK` (default **4**) — **regardless of remaining turn budget**. Given cheap models' worse JSON discipline, lean generous on half-weight (≈3 half-weight hits to trip, not 2).

Net: **big budget for productive loops, fast death for flailing ones.** Non-negotiable pairing with Component A — a graduated ceiling without a progress-guard is a token bomb.

### 3.2.1 Component B (extended) — mid-loop quota-fallback preservation ⚠️ ASAGI C3 (root-cause interaction the draft missed)

`executeSubAgent`'s route-fallback loop (lines 405-428) catches **any** error from `runOnRoute` and retries the next provider family by calling `runOnRoute` **fresh** — `messages` re-initializes from scratch (line 286). Today at flat-16 a mid-loop 429 wastes ≤16 turns. **Under a frontier preset (200), a 429 at turn 150 throws away 150 turns of paid, real progress** and restarts on MiniMax with zero memory. This gets *strictly worse* the more Component A succeeds. The existing fallback was implicitly built for **fail-fast-at-turn-0** failures (bad key, 403 UA mismatch), not mid-run 429s on a long loop.

**Fix (fold into Component B, not a 4th component):** only fail over to the next route if the error occurs **before the first successful turn** (track a `turnsCompleted` counter). A provider error *after* real progress is treated as a **fail-streak increment on the same route** with a short backoff/retry — never a silent reroute that discards the transcript. (Alternative — thread the accumulated `messages[]` out of a failed `runOnRoute` for same-conversation continuation on the fallback — is more code; the turn-index guard is cheaper and pairs naturally with the fail-streak machinery above.)

### 3.3 Component C — Discovery-skip efficiency lever (folds in the user's ask)

Today the sub-agent is offered only the **upfront** surface (core + `search_tools`/`get_tool_schema`/`call_tool`) and must re-discover any real tool each loop. `allowedToolOverrides` already exists but is used for *gating* (bash/composio), not for *offering specific tools upfront*.

Add an optional `run_subtask` param **`preload_tools?: string[]`** (⚠️ ASAGI C4: add to **both** the `schema: z.object({…})` AND the identical `shape: {…}` blocks in the tool def — they're duplicated per-tool and will drift/silently omit the field if only one is edited — plus `RunSubAgentOptions`):
- When the parent already knows the exact tool(s) the job needs (e.g. `COMPOSIO_MULTI_EXECUTE_TOOL` for a paginated fetch), it names them.
- `runOnRoute` offers those tool schemas **upfront** (in addition to the core + meta set), so the sub-agent calls the tool directly on turn 1 — **no `search_tools → get_tool_schema` round-trips per page.**
- **Resolution paths (⚠️ ASAGI C5 — "offer it" needs a named resolver, not a hand-wave):**
  - static registry names (`fs_read`, …) → `findTool(name)` — synchronous, splice into the offered `tools` array.
  - `COMPOSIO_*` names → `await buildComposioOpenAiTools(toolCtx)` **once** at `runOnRoute` setup, filter by name. (Composio schemas are async-minted + TTL-cached per `ctx.agentId` = the *parent's* Composio config, which sub-agents borrow via `opts.parentAgentId`.) The spec's worked example `COMPOSIO_MULTI_EXECUTE_TOOL` has a fixed wrapper schema → resolves fine; a *specific* action tool (`YOUTUBE_LIST_PLAYLIST_ITEMS`) needs this async filter.
  - `mcp__server__tool` names → `findMcpRegistryTool` — **build-time check required**: verify it has a synchronous schema getter before assuming preload works for MCP tools.
  - anything that resolves to nothing → **silently dropped** (typo'd name doesn't error the spawn).
- Still dispatch-gated by `isToolBlockedForSubAgent` (a preloaded blocked tool is dropped, not offered).
- **Cap + dedupe (ASAGI Q4):** cap at **5**, **dedupe** the list, drop unresolvable names. On >5 supplied, truncate but return a **visible `warning` field** in the `run_subtask` response (mirror the existing `shellWarning` pattern at registry.ts:4648) so a misbehaving parent finds out instead of silently getting partial preload. Rationale for the cap: prevents a parent stuffing the whole registry upfront and blowing the sub-agent's context — reintroducing the very cost we're cutting.
- **Effect:** ~5 turns/page collapses to ~1–2. That alone roughly quadruples effective throughput per unit of budget — often the difference between finishing and not, independent of the ceiling.

### 3.4 The honest escape hatch (documented, not built)

A **pure sequential MCP-pagination loop** (each page = one Composio MCP turn, tokens chained so it *cannot* parallelize) is turn-expensive by nature. Even with A+B+C, a 44-page audit is a real cost. Charlotte's instinct — drive it from the **parent** (marathon budget, rock-solid Composio) — stays a valid pattern. This spec fixes the *class* of long bounded delegations; it does not claim pagination becomes free. The `run_subtask` doc note should say: *for very long sequential pagination, prefer `preload_tools` + `priority: 'frontier'`, or drive from the parent.*

---

## 4. What "resumable" means here (honest scoping)

### 4.1 The real constraint
Sub-agents are **detached fire-and-forget promises** with no session to resume into. The parent's soft-pause (`status='paused'`, resume on next user message) has no analog because there's no live conversation.

### 4.2 The pragmatic version — structured pause signal, not transcript resume
On exhaustion, replace the bare `[sub-agent incomplete…]` string with a **structured, actionable** terminal state (mark **blocked**, not done):

```
[sub-agent PAUSED: reached {N}-turn budget for {complexity} tier without finishing.
 Progress: {lastAssistantText, truncated}.
 On-disk artifacts (if any) are preserved. To finish: re-spawn with the same task +
 a "resume from <where it stopped>" note, priority:'frontier', and preload_tools:[...].]
```

- **⚠️ ASAGI C2 (BLOCKING) — must NOT route via text-pattern sniffing.** `isProgressOnlyOutput` (verified) is fully `^`-anchored to `I'll`/`Let me`/bare-imperatives — a `[`-prefixed PAUSED string matches **none** of its four regexes → returns `false` → `runSubAgentAsync` (line 454) marks it **`done`, not `blocked`**. This is a **pre-existing bug**: today's `[sub-agent incomplete: exhausted…]` fallback (line 362) is *also* silently marked done right now. **Fix:** change `runOnRoute`'s return from `string` → `{ text: string; exhausted: boolean }`, thread it through `executeSubAgent`, and in `runSubAgentAsync` compute `isBlocked = result.exhausted || isProgressOnlyOutput(result.text)`. Component B's fail-streak bail sets the same `exhausted: true` flag — never a specially-worded string. **Side effect (call out in PR):** this retroactively fixes the pre-existing done-not-blocked bug on the current exhaustion path.
- This is **not** a literal transcript resume (re-spawn is a fresh context). It is a machine-readable "you stopped here, here's how to continue" — the sub-agent equivalent of the parent's soft-pause, sized to what a stateless detached runner can honestly deliver.
- **Q3 RESOLVED (ASAGI agrees):** structured-blocked signal now; true transcript persistence + `resume_subtask` deferred until A+B+C+§3.2.1's mid-loop preservation prove insufficient with live data. Building real resume before observing a graduated-budget failure is solving an unobserved problem.

---

## 5. Files touched (estimate)

| File | Change |
|---|---|
| `src/system/sub-agent-runner.ts` | delete module-level `MAX_TOOL_TURNS`; `runOnRoute` returns `{text, exhausted}`; per-call budget from `triage.complexity` + env-clamp; fail-streak guard; mid-loop quota-preservation (§3.2.1); `preload_tools` offer; **extract pure `resolveSubAgentTurnBudget(complexity, envOverride)` + `classifyStreakDelta(toolResultJson)`** (mirroring `turn-budget.ts`'s pure `resolveTurnBudget`) so A/B are unit-testable without mocking Kimi/MiniMax clients + DB |
| `src/system/sub-agent-triage.ts` | **none** (confirmed — already emits `complexity`) |
| `src/tools/registry.ts` | `run_subtask`: add `preload_tools?: string[]` to **both** `schema` AND `shape` blocks (C4); cap-5 + `warning` field; thread to `RunSubAgentOptions` |
| `src/config.ts` | keep `subAgent.maxToolTurns` (flat default), but clamp reads `process.env.SUB_AGENT_MAX_TOOL_TURNS` directly (C1); add `SUB_AGENT_TURNS_{SIMPLE,COMPLEX,FRONTIER}` + `SUB_AGENT_MAX_FAIL_STREAK` |
| `src/tools/adapters/composio.ts` | **read-only reference** — `buildComposioOpenAiTools` resolution path for C5 preload |
| `src/utils/progress-only-detector.ts` | **not touched** — but flag: the `isBlocked` fix lives in the `exhausted` flag (C2), NOT by tweaking these regexes |
| test (**new file** — none exists for sub-agent-runner) | unit on the extracted pure fns: preset per complexity; `SUB_AGENT_MAX_TOOL_TURNS=50` clamps frontier→50; unset ⇒ preset; fail-streak weights (half vs full) + bail; preload cap/dedupe |

**Signature note (ASAGI verified):** `runOnRoute(opts, route, ctx, systemPrompt)` doesn't receive `triage`; `executeSubAgent` has it in scope and is the **sole** caller → one-line change, one call site, no fan-out. Not scary.

---

## 6. Verification

1. **Unit:** `simple→32, complex→96, frontier→200`; `SUB_AGENT_MAX_TOOL_TURNS=50` clamps frontier to 50; unset ⇒ preset governs.
2. **Fail-streak:** 4 consecutive genuine errors bail before the turn budget; scattered benign errors among successes do **not** bail (mirror the parent give-up test cases).
3. **Preload:** `preload_tools:['COMPOSIO_MULTI_EXECUTE_TOOL']` ⇒ tool schema present in turn-1 offer; a blocked preloaded tool is dropped, not offered.
4. **Live E2E (the actual origin):** re-run Charlotte's playlist audit as a sub-agent with `priority:'frontier'` + `preload_tools` ⇒ completes past page 6 (target: all ~44 pages, or a structured-pause with an actionable resume note if it still can't fit — which itself proves the dead-end is gone).
5. **Regression:** a normal `simple` research sub-agent still behaves (≤32 turns, returns text) — no latency/cost regression on the common case.

---

## 7. Open questions — RESOLVED (ASAGI)

- **Q1 — clamp semantics:** ✅ unset ⇒ presets govern. **But** the mechanism must read `process.env.SUB_AGENT_MAX_TOOL_TURNS` directly (C1) — the config field can't detect "unset."
- **Q2 — fail-streak threshold:** ✅ 4 as default, **but** build a new OpenAI-shaped taxonomy (not the Claude regex list) and lean generous on half-weight (≈3 half-hits to trip) — Kimi/MiniMax have worse tool-JSON discipline. (§3.2)
- **Q3 — resume depth:** ✅ structured-blocked signal now; transcript-persist deferred until live failure data shows A+B+C insufficient. (§4.2)
- **Q4 — preload_tools cap:** ✅ cap 5, dedupe, drop unresolvable, **visible `warning`** on truncation (not silent). (§3.3)

## 8. Build order (dependency-ordered)

1. Extract pure `resolveSubAgentTurnBudget` + `classifyStreakDelta` → unit tests (red).
2. Component A: delete `MAX_TOOL_TURNS`, thread `triage` into `runOnRoute`, env-direct clamp.
3. **Return-type change** `runOnRoute → {text, exhausted}` (C2) — do this before B so the fail-streak bail sets the flag, not a string.
4. Component B: fail-streak guard + §3.2.1 mid-loop quota-preservation (turn-index guard).
5. Component C: `preload_tools` (both schema blocks, resolvers, cap-5 warning).
6. Verify §6 + live E2E (Charlotte's playlist audit, `priority:'frontier'` + `preload_tools`).

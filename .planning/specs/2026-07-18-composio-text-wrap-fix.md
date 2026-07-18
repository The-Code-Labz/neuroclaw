# Spec: Composio nested-arg `$text` corruption — durable fix

**Status:** REVISED v2 — ASAGI reviewed (Approve Option C, corrections folded). BUILD-READY.
**Author:** Oracle · **Reviewer:** A.S.A.G.I
**Date:** 2026-07-18

## 0. Root mechanism — CONFIRMED by ASAGI (this is the real cause)

`$text` is **Composio's own server-side NL-mode fallback field**, not our transport.
`@composio/client` `ToolExecuteParams` has two mutually-exclusive fields: `arguments`
(structured) and `text` ("natural language description... mutually exclusive with arguments").
When a model emits something Composio's **hosted MCP shim** can't validate as a clean object
for the nested `tools[].arguments` slot, Composio falls back to NL-mode and stuffs the raw
string into `text` → on the wire that surfaces as `{"$text":"..."}`. ASAGI grepped `$text`
across every bundled SDK (`@openai/agents*`, `@modelcontextprotocol/sdk`,
`@anthropic-ai/claude-agent-sdk*`, `@composio/*`) — **zero hits.** So the corruption is
**remote Composio behavior**, produced on their server on receipt — nothing in our code (or
any SDK we ship) creates or can reliably pre-empt it. This is why a local unwrap can never be
a *complete* fix, and why bypassing the meta-tool's nested channel is the only guarantee.
**Origin:** Charlotte's playlist audit failed 4× — final root cause was NOT the sub-agent
turn budget (that was a real, separate structural bug, now fixed). The load-bearing blocker
was that `COMPOSIO_MULTI_EXECUTE_TOOL`'s nested `arguments` object arrives at Composio
wrapped as `{"$text":"<stringified-json>"}`, so required params (e.g. `playlistId`) never
reach the underlying tool → `missing: {'playlistId'}` on turn 1, every time.

---

## 1. Confirmed facts (grounded this session)

- `$text` is **not a literal anywhere in `src/`** (grep, 0 hits) → it is injected by a
  serialization layer, not authored by us.
- **Our dispatch is a clean pass-through.** `dispatchComposioTool` (`src/tools/adapters/composio.ts:133`)
  does `JSON.parse(argsStr)` → `mcpCallTool(url, name, args, headers)`. It does not wrap.
- **The model-facing schema is open.** The Composio meta-tool `COMPOSIO_MULTI_EXECUTE_TOOL`
  exposes an inner `tools[].arguments` field typed as a free-form object. Under `strict:false`
  (`openai-agents-tools.ts:55`) some models (MiniMax/the sub-agent tier especially) emit an
  open object they cannot structure as `{"$text":"<json string>"}`.
- **The SDK direct path is structurally immune and PROVEN LIVE (2026-07-18).**
  `composio.tools.execute(slug, { userId, version:'latest', arguments:{...flat...} })`
  fetched real YouTube playlist data (`SUCCESS:true`, `nextPageToken` chaining,
  `TOTAL_RESULTS:2360`) with a flat `arguments` object — no MCP meta-tool, no `$text`.
- **`ToolExecuteParams` has a `text` field** — consistent with the meta-tool path collapsing
  a nested object into that `text`/`$text` slot when it can't type it.

## 2. The "fix both planes" hazard (must not repeat the two-chat-UI lesson)

Composio is reached by **two independent transport paths**:

| Plane | Path to Composio | Covered by a `dispatchComposioTool` fix? |
|---|---|---|
| OpenAI-agents backbone + **sub-agents** (MiniMax/Kimi) | our `mcpCallTool` via `dispatchComposioTool` | ✅ yes |
| Claude-SDK plane (`mcp__composio__*`) | Claude Agent SDK's **own built-in MCP client** | ❌ NO — bypasses our dispatch entirely |

⇒ A fix placed only in `dispatchComposioTool` (or even in our `mcpCallTool`) fixes the
backbone/sub-agent plane but **leaves the Claude plane broken**. Charlotte's failure was on
the backbone plane; a Claude-plane agent hitting the same meta-tool would still corrupt.
This is exactly the [[project_dashboard_two_chat_uis]] "fix BOTH or it persists" trap.

**Q1 CONFIRMED by ASAGI:** No shared choke point exists. `mcpServers.composio = {type:'http',
url, headers}` (`claude-cli.ts:416`) is handed straight to `@anthropic-ai/claude-agent-sdk`,
which instantiates its **own** MCP client internally — nothing in `src/` observes that
traffic. A single normalizer cannot cover both planes. The plane-agnostic cure must be a
**registry tool** (exposed uniformly to all planes via our adapters), not a transport patch.

## 3. Options

### Option A — Defensive `$text` unwrap normalization (partial, cheap)
In `dispatchComposioTool`, after `JSON.parse`, recursively walk `args`; wherever a node is
**exactly** `{"$text": <string>}` and that string `JSON.parse`s to an object/array, replace
the wrapper with the parsed value. No-op when absent; shape-agnostic (any nesting depth).
- ✅ Small, contained, reversible; fixes the failing sub-agent/backbone case.
- ✅ Safe: `$text` is synthetic (leading `$`), never a real Composio key; only unwrap when
  the inner string parses to structured JSON, so plain-text `$text` (if ever legit) is untouched.
- ❌ **Does NOT cover the Claude-SDK plane** (§2). Partial fix.
- ❌ **Can never be complete** (§0): `$text` is produced remotely by Composio on receipt;
  our dispatch only sees it *after* corruption, and only on one plane. Symptom-cleanup, not cure.

### Option B — Native `composio_execute` registry tool (plane-agnostic, shallower) — RECOMMENDED
Add a first-class registry tool `composio_execute({ tool_slug, arguments, user_id? })` that
calls the Composio **SDK** `composio.tools.execute` directly (the proven path), resolving the
agent's `composio_user_id` + connected account server-side, broker key injected.
- ✅ **Plane-agnostic** — a registry tool is exposed uniformly to backbone, Claude SDK, and
  sub-agents through the existing adapters, so all planes get the deterministic path.
- ✅ **Shallower + deterministic** (ASAGI correction — NOT "immune"): the meta-tool needs
  `tools:[{tool_slug, arguments}]` = 3 nesting levels, and Composio's *remote shim* decides
  text-vs-structured on receipt. `composio_execute` needs one flat `{tool_slug, arguments}` =
  2 levels, and **we** control the SDK call — we never populate `text`, so there is no
  NL-fallback branch for Composio to slip into. That's real risk reduction, not immunity:
  `arguments` is still an open object a weak model must fill, so a bad model *could* still
  emit garbage — but there's no `$text` fallback slot and the payload is one level shallower.
- ✅ Matches how agents already think ("call this Composio tool with these args").
- ⚠️ **Must NEVER populate `ToolExecuteParams.text`** — only `arguments`. Code comment
  required so a future edit can't "helpfully" add text-mode and reintroduce the exact bug.
- ⚠️ Version handling — see §5.4 (pin via `toolkitVersions`, NOT default `dangerouslySkip…`).
- ⚠️ New tool surface — agents steered to it over the meta-tool for single-tool calls
  (the meta-tool remains valid for genuine parallel fan-out).

### Option C — Do both: B as the durable fix + A as cheap defense-in-depth
Ship B (the real fix), and add A as a belt-and-suspenders normalizer so any *residual*
meta-tool call that still corrupts is auto-healed on the backbone plane.

## 4. Recommendation

**Option C, sequenced B-first.** B is the structural, plane-agnostic cure and it's already
live-proven end-to-end (the 2360-item YouTube fetch ran through exactly this call). A is a
20-line defensive net that costs almost nothing and protects the backbone plane while agents
migrate to `composio_execute`. Together: the meta-tool stops being a single point of
corruption, and any straggler is auto-unwrapped.

## 5. Build outline (for review — do not build until ASAGI signs off)

1. **`composio_execute` tool** in the registry (`src/tools/…`):
   - Args: `tool_slug` (string), `arguments` (open object), optional `user_id` (defaults to
     the calling agent's `composio_user_id`), optional `connected_account_id`.
   - Resolve `composio_user_id` from `getAgentById(ctx.agentId)`; refuse if the agent isn't
     Composio-opted-in (mirror `shouldUseComposio`).
   - Call `composio.tools.execute(tool_slug, { userId, arguments, connectedAccountId? })`;
     broker `SHARED_COMPOSIO_API_KEY`. **Pass ONLY `arguments` — never `text`** (code comment:
     "populating `text` reintroduces the `$text` NL-fallback corruption this tool eliminates").
   - Return the raw execute result JSON.
   - **Toolkit-scope parity (Q2 — ASAGI correction): allowlist-MEMBERSHIP, not prefix-derivation.**
     For each toolkit in the agent's *own* `parseAgentToolkits(agent.composio_toolkits)` set,
     test `slug.toUpperCase().startsWith(tk.toUpperCase() + '_')`. Closed check against a small
     known set; trailing `_` blocks false matches (`YOUTUBE_` vs `YOUTUBEMUSIC_`). Empty
     allowlist = all-connected (matches MCP behavior). Do the local check FIRST (fail-closed
     locally, no out-of-scope attempt telemetry leaked to Composio); Composio 404s server-side
     as a backstop. Do NOT reverse-derive a toolkit name from an arbitrary slug.
2. **Version handling (Q4 — ASAGI correction): pin, don't skip.**
   Construct the client with `new Composio({ toolkitVersions: {...} })` sourced from
   `COMPOSIO_TOOLKIT_VERSION_<SLUG>` env vars for toolkits agents actually use. Only fall back
   to per-call `dangerouslySkipVersionCheck` for an *unpinned/ad-hoc* toolkit, and **log a
   warning when that path is taken** so it's visible in telemetry, never silent. (Default
   `dangerouslySkip…` risks silent breakage when Composio ships new toolkit versions.)
3. **`$text` unwrap normalizer (Option A defense-in-depth)** — pure helper
   `normalizeComposioArgs(obj)` + call it in `dispatchComposioTool` right after `JSON.parse`.
   Backbone-plane only (by nature); unit-tested in isolation. Explicitly a *net*, not the cure.
4. **Steer usage** — a one-line note in the Composio tool guidance so single-tool calls prefer
   `composio_execute`; keep `COMPOSIO_MULTI_EXECUTE_TOOL` for real parallel fan-out.
5. Config/flags: reuses `config.composio` + broker key; adds optional
   `COMPOSIO_TOOLKIT_VERSION_<SLUG>` env surface (no new required config).

## 6. Verification

- **Unit:** `normalizeComposioArgs` — `{"$text":"{\"a\":1}"}` → `{a:1}`; plain string `$text`
  left intact; deep nesting; no-`$text` no-op; arrays.
- **Live (read-only, cheap):** `composio_execute("YOUTUBE_LIST_PLAYLIST_ITEMS",
  {playlistId, maxResults:2})` under a youtube-connected identity (`lotte`) → real items,
  no `missing playlistId`.
- **MODEL-DRIVEN re-verification (Q1 — ASAGI, blocking):** the live proof so far used a
  *hand-built* flat object (programmatic). Before sign-off, drive `composio_execute` with an
  **actual MiniMax/Kimi sub-agent** — the exact model tier that corrupted on Charlotte's run —
  and confirm it fills `arguments` cleanly with no `$text`. "Already proven manually" does NOT
  substitute for this; a weak model filling the open `arguments` is the residual risk.
- **Plane parity:** invoke `composio_execute` from the backbone AND a Claude-plane agent →
  both succeed (the §2 hazard is the whole point).

## 7. Open questions — RESOLVED by ASAGI

- **Q1 (was blocking):** ✅ Confirmed — no shared choke point; Claude SDK owns its MCP client,
  invisible to `src/`. Cure = registry tool. **Carry-forward:** model-driven re-verification
  with a real MiniMax/Kimi sub-agent is a mandatory build gate (§6).
- **Q2:** ✅ Resolved — allowlist-**membership** test (not prefix-derivation). See §5.1.
- **Q3:** ✅ Keep `COMPOSIO_MULTI_EXECUTE_TOOL` for parallel fan-out. Agreed.
- **Q4:** ✅ Resolved — pin via `toolkitVersions`/env; per-call `dangerouslySkip…` only as
  logged ad-hoc fallback. See §5.2.

**ASAGI verdict:** *Approve Option C* (native `composio_execute` as the cure + backbone
`$text`-unwrap as defense-in-depth), cleared to build once Q1 model-driven re-verification +
Q2/Q4 corrections are folded in — **now folded (v2).**

---

**Note:** This is separate from — and does NOT touch — the 1,539-item YouTube dedup deletion,
which remains gated on an explicit "delete" from the user.

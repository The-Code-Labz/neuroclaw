# send_document silently fails on the claude-cli plane (onMeta not threaded)

## §0 BINDING MANDATE (A.S.A.G.I gate, APPROVE-WITH-CHANGES @ main 3e1ea421)
This section OVERRIDES the body below where they differ. All 4 items required before merge.
Build on a branch (own worktree), NOT direct-to-main. Stop at checkpoint for post-build gate.

M1 — FIX A as spec'd (3-hop threading), confirmed correct against real code, no change:
   - `NeuroclawMcpOptions` (claude-sdk.ts:16-27): add `onMeta?: (e: MetaEvent) => void | Promise<void>`
   - `createNeuroclawMcpServer` ctx (claude-sdk.ts:71): set `onMeta: opts.onMeta`
   - `claude-cli.ts:407`: pass `onMeta` through. NOTE: `ClaudeCliOptions` (claude-cli.ts:44-92)
     has NO onMeta field today (only onUsage) — must ADD it, and source it from
     `chatStreamClaudeCli`'s `_onMeta` (alfred.ts:774) which is currently used ONLY at
     alfred.ts:884 (the claude-interactive tmux branch), never in the primary SDK loop 890-913.
   - Do NOT touch `runAgentTurn` (registry.ts:375-385) peer turns — they pass onMeta=undefined
     by design and MUST stay silent (R1-clean). Same for codex plane (codex-app-server.ts:722,
     identical bug) — explicitly OUT OF SCOPE, file as follow-up.

M2 — FIX B semantics (BOTH send_document registry.ts:5142 AND send_image_to_user :1557):
   - `ok:true` is FORBIDDEN when `ctx.onMeta` is undefined (that is the original sin).
   - Do NOT bare-hard-error with nothing — the file IS staged/copied/fetchable.
   - REQUIRED shape when no channel: keep staging, return `ok:false` + `error` naming the
     undeliverable channel + STILL populate `url`/`filename`/`mime`/`size` in the same payload.
   - Rewrite the `instructions` string (currently "File delivered..." at registry.ts:5164) to:
     "File staged but NOT delivered inline — no live delivery channel for this turn. If you can
     still reach the user via text (background/cron job or peer hand-off), share this URL
     directly: <url>. Do NOT claim you 'sent' or 'delivered' the file."
   - Error text MUST NOT match TRANSIENT_SEEDS/TRANSIENT_PATTERNS in tool-result-class.ts
     (avoid "try again", "unavailable", "temporary"). Currently moot (no category set →
     mutate → not retry-safe → invokeTool breaks after 1 attempt, tool-middleware.ts:442),
     but do NOT add a `category` to these tools later without re-checking this.

M3 — R2 HARDENING (the false-negative killer): wrap EVERY `ctx.onMeta` invocation in
   try/catch + a short timeout (1-2s via Promise.race). A throwing/stalling notification
   consumer must NEVER (a) flip the tool's own ok verdict, or (b) hang the tool loop.
   Centralize if practical (invokeTool/tool-middleware) rather than repeating at all 8
   call sites (1337/1457/1557/2922/3037/3052/3059/5142).

M4 — LOG TRUTH: registry.ts:5152 logs "staged and delivered" unconditionally. Change to
   distinguish `staged-only` (no onMeta) vs `staged+delivered` (onMeta fired), for both tools,
   so a future log-grep can't be misled again.

## Symptom
Agents call `send_document`, get `ok: true`, and tell the user "delivered."
No file card ever appears in Discord. No error is logged anywhere.
Reproduced 5x (Akeno x4, Oracle test x1) on 2026-07-19.

## Root cause (traced, file:line)
1. `send_document` (registry.ts:5125) stages the file, then emits delivery via
   `await ctx.onMeta?.({ type: 'agent_file', ... })`.
2. The claude-cli plane builds its ToolContext in
   `src/tools/adapters/claude-sdk.ts:71` (`createNeuroclawMcpServer`).
   That ctx has agentId/sessionId/runId/spawnDepth/allowedToolOverrides —
   **no `onMeta`**. `NeuroclawMcpOptions` (claude-sdk.ts:16) has no such field.
3. Call site `src/providers/claude-cli.ts:407` therefore cannot pass one.
4. `chatStreamAnthropic` (alfred.ts:573) delegates ALL anthropic agents to
   `chatStreamClaudeCli` (alfred.ts:770), whose param is `_onMeta` — used only
   for `mcp_call_start`, never threaded to tools.
=> `ctx.onMeta` is `undefined`; the optional-call is a silent no-op.
=> routes.ts:6716 never emits `agent_file` on SSE.
=> discord-bot.ts:673 `capturedFiles` stays empty.
=> `postAgentFiles([])` returns at `if (!files.length) return;` — no warning.

Evidence: 5 "send_document: staged and delivered" log lines, ZERO
"failed to post agent file" warnings, zero file cards. Staged files verified
present on disk and fetchable (HTTP 200) — the fetch path is fine.

## Blast radius
Every `provider='anthropic'` agent (most of the roster). Affects BOTH Discord
and dashboard. `send_image_to_user` uses the same `ctx.onMeta` and is therefore
broken on this plane too.

## Fix A — thread onMeta (3 hops)
- `NeuroclawMcpOptions`: add `onMeta?: (e: MetaEvent) => void | Promise<void>`
- `createNeuroclawMcpServer` ctx: `onMeta: opts.onMeta`
- `claude-cli.ts:407`: pass `onMeta` through from the provider opts, sourced
  from `chatStreamClaudeCli`'s existing `_onMeta` (already in scope, used at
  the `mcp_call_start` line).

## Fix B — fail loud, never claim delivery you cannot verify
`send_document` must NOT return `ok: true` when `ctx.onMeta` is undefined.
Return an explicit error naming the undeliverable channel. Same for
`send_image_to_user`. Rationale: the whole incident class here is an agent
truthfully reporting a tool's `ok: true` that only ever proved *staging*.
Delivery-claiming tools must assert the delivery channel exists.

## Risks to review
- R1 Behaviour change: enabling onMeta on this plane makes ALL meta events fire
  for tools that previously no-op'd (agent_image, agent_file, others). Confirm
  no duplicate emission where a plane already emits, and no unintended emission
  in sub-agent contexts (spawnDepth >= 1).
- R2 Ordering: onMeta is awaited inside the tool handler. Confirm a slow/throwing
  consumer cannot stall or break the tool loop; emission must be best-effort.
- R3 Fix B must not break legitimate non-interactive callers (cron/job-worker)
  that stage files with no live channel — decide error vs warn for those.

## Out of scope
Retrofitting onMeta onto codex/antigravity/opencode CLI planes (same `_onMeta`
discard). File as follow-up once this pattern is proven on claude-cli.

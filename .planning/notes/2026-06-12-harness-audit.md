# NeuroClaw Harness/Bridge Audit — 2026-06-12

> **STATUS UPDATE (same day):** ALL items SHIPPED on main and live
> (server restarted, web_search verified end-to-end, boot validation
> passing for 74 tools).
> Wave 1 (28a98fe9..66a86395): A1+A2, B1, B2, C1, B3+C5, C4, C2, C3
> (stale-Stop guard seeded from transcript — NOTE: the original "reset at
> turn start" suggestion below was wrong and was not applied).
> Wave 2 (ca456c2d..39d610fc): C6 (cleanup tick defers to session sweep),
> C7 (intermediate think-strip), C8 (codex semaphore handoff — old code
> over-admitted at limit>1), C9 (context cap 2000→8000 tokens), and the
> full 🔵 list: external MCP surface filter (list+dispatch, meta-tools
> excluded for external clients), buildSubAgentTool hardening,
> schema/shape drift validation at boot (immediately caught + fixed a
> real list_my_subtasks drift), expanded translateClaudeError, unknown
> SDK event warn-once, give-up report-back parity (codex timeout
> previously ended SILENTLY with truncated output — exitCode null skips
> the non-zero check; claude-interactive + agy timeouts now report back
> too), backbone usage-extraction documented. Audit fully closed.

Full-system audit of the agent harness: sub-agent runner, tool registry + 3 adapters,
OpenAI Agents backbone, Claude SDK/CLI planes, job queue + lifecycle. `npx tsc --noEmit`
is clean including the uncommitted kimi/minimax sub-agent rework.

Severity: 🔴 broken · 🟠 fragile · 🔵 improvement

---

## A. Why sub-agents can't web search (root cause, two layers)

### A1. 🔴 Sub-agents are hardcoded to file tools only
`src/system/sub-agent-runner.ts:171,219-226` — the candidate tool list is statically
`['fs_read','fs_write','fs_list','bash_run']`. Then `isToolBlockedForSubAgent` filters
against `config.subAgent.blockedTools` (config.ts ~403), which blocks `fs_write` and
`bash_run` by default. **Net result: sub-agents get exactly two tools — fs_read and
fs_list.** No search, no meta-tools (`search_tools`/`call_tool` not in the candidate
list), no MCP merge (`getMcpRegistryTools()` never called here, unlike
`visibleTools()` in registry.ts:2619).

### A2. 🔴 There is no web_search tool in the static registry at all
Confirmed by grep: zero static `web_search` tool among the ~73 registry tools.
Web search exists only via optional MCP bridges (`RESEARCHLM_SEARCH_TOOL` /
`INSIGHTSLM_SEARCH_TOOL`, config.ts:97-100) and the Perplexity/Sonar MCP agent.
`browser_render` (registry.ts:1632) explicitly says "NOT web_search". Main agents can
reach MCP search through meta-tools; sub-agents (A1) cannot reach anything.

**Fix direction:** add a first-class `web_search` registry tool (SearXNG or Sonar
backend), mark it sub-agent-safe, and either extend `candidateToolNames` or switch
sub-agents to the same `visibleTools(ctx)` + blocklist path main agents use.

---

## B. Other BROKEN findings

### B1. 🔴 403 (and any non-429 error) bypasses the kimi↔minimax fallback chain
`sub-agent-runner.ts:80-84,302-311` — `isQuotaError()` only matches 429/quota text;
everything else hits `throw err` immediately. The new Kimi `/coding` route **gates by
User-Agent and returns 403 for unrecognized clients** (subagent-clients.ts:18,
default UA `claude-code/1.0.0`). If Kimi rejects the UA, every code-routed sub-agent
fails outright even though MiniMax is sitting in the fallback map. This is the most
likely live breakage of the uncommitted rework. Fix: treat 401/403/5xx as
route-fallback-eligible (mark route dead, try next), only throw when all routes fail.

### B2. 🔴 MCP-registry tools can't be dispatched directly on OpenAI/HTTP-MCP planes
`src/tools/adapters/openai.ts:66`, `src/tools/adapters/http-mcp.ts:96` —
`findTool(name) ?? findMcpBackedAgentTool(name)` is missing
`?? findMcpRegistryTool(name)` (and Composio). `search_tools` advertises MCP tools the
direct dispatcher then can't find → "Unknown tool". Meta-tool `call_tool` works (it
checks all four sources), so behavior is inconsistent: model sometimes succeeds,
sometimes gets unknown-tool. Classic "agents randomly can't do things" instability.

### B3. 🔴 hive_mind table grows forever
`session-cleanup.ts:102` only nulls `session_id`; nothing ever DELETEs hive_mind rows.
analytics_events/model_spend have daily pruning; hive_mind doesn't. At current event
volume this is tens of thousands of rows/day → DB bloat, slowing `created_at DESC`
dashboard queries. Add a retention sweep (e.g. 90d) to `pruneOldAnalyticsData()`.

---

## C. FRAGILE findings (likely contributors to "general instability")

1. 🟠 **Sub-agent blocklist not enforced on Claude SDK / HTTP-MCP planes** —
   `claude-sdk.ts:28-32` and `http-mcp.ts:128-136` invoke handlers without
   `isToolBlockedForSubAgent` (OpenAI adapter at openai.ts:75 and meta-tools.ts:197 do
   check). A depth≥1 agent on those planes can call tools the lockdown spec blocks.
2. 🟠 **MAX_TOOL_TURNS=8 exhaustion returns `''` silently** —
   sub-agent-runner.ts:264-267. Task is marked complete with empty output; parent gets
   no "ran out of turns" signal. Return an explicit report-back note instead.
3. 🟠 **Stop-hook count race on claude-interactive** — claude-interactive.ts:177-195:
   `lastMsgCount` is never reset at turn start, so a stale Stop hook from turn N can
   resolve turn N+1 with turn N's text on back-to-back session reuse.
4. 🟠 **Temp-agent leak paths** — job-worker.ts:150-161 (post-restart
   `background_agent` success skips `deactivateAgent`) and :198-255 (`agent_task`
   failure never deactivates a temp agent). Both leave temp agents active until TTL
   reap, eating the soft/hard spawn limits.
5. 🟠 **tts_deliveries ledger never pruned** — db.ts:4103-4128. Small rows, but same
   class of unbounded-growth as B3; fold into the retention sweep.
6. 🟠 **Cleanup schedulers unserialized** — cleanup.ts (5min) vs session-cleanup.ts
   (hourly) can overlap on the same tables; SQLITE_BUSY risk on big sweeps.
7. 🟠 **`stripThinkBlocks` only at final return** — sub-agent-runner.ts: think tags in
   *intermediate* assistant messages stay in the transcript fed back to the model
   (minor token waste / confusion, not corruption).
8. 🟠 **Codex concurrency queue is only safe because limit=1** — codex-cli.ts:53-70;
   raising `codex.concurrencyLimit` >1 needs a real semaphore.
9. 🟠 **SUB_AGENT_CONTEXT_LIMIT=2000 tokens (~8K chars, char-count heuristic)** —
   sub-agent-runner.ts:111-115. Very tight for code tasks; context silently truncated.

---

## D. IMPROVEMENTS (worth doing, not urgent)

- 🔵 `externalSurface` flag + `clientType:'external'` option exist but http-mcp.ts:63-79
  never filters by them — external MCP clients see ALL tools, including manage_skill etc.
  (security-adjacent; bump to fragile if external clients are ever pointed at it).
- 🔵 `buildSubAgentTool` silently drops unknown tools and has no try/catch around
  `z.toJSONSchema` — log drops, catch conversion errors.
- 🔵 Inline-defined tools duplicate `schema` + `shape` by hand (ask_alfred,
  run_subtask, run_workflow, n8n trio…) — divergence between planes is undetectable;
  move to schemas.ts pattern or add a startup assertion that shape ⊆ schema.
- 🔵 `translateClaudeError` doesn't classify billing_error / server_error /
  max_output_tokens — users can't tell retriable from permanent.
- 🔵 `mapClaudeSdkMessage` returns null for unknown SDK event types with no log —
  future SDK changes will look like wedged "thinking".
- 🔵 Give-up UX asymmetry: claude-cli + backbone yield a polite report-back; codex-cli,
  antigravity, claude-interactive still throw on timeout (→ "stream closed" style errors).
- 🔵 Backbone usage extraction (`stream.state?.usage`) is untyped best-effort;
  silently degrades to estimation.

## E. Verified healthy (clean bill)

- **OpenAI Agents backbone**: give-up condition, idle watchdog, abort propagation,
  Composio wiring, idle/give-up race guard — all correct; no throwing paths left.
- Job claim heartbeat (touchJobClaim on all job types), orphan agent_task recovery,
  AsyncQueue, tool-dispatch exception wrapping, zod4 `z.toJSONSchema` everywhere,
  schemas.ts-paired tools in sync, tool gating (exec/mcp/spawn/browser).
- `npx tsc --noEmit` passes with the uncommitted changes.

## Suggested fix order

1. **A1+A2** — give sub-agents a real toolset incl. a first-class web_search tool (the user-visible complaint).
2. **B1** — widen fallback trigger beyond 429 (the new kimi route is one bad UA away from total sub-agent failure).
3. **B2** — add findMcpRegistryTool/Composio to direct dispatch in openai.ts + http-mcp.ts.
4. **C1** — enforce sub-agent blocklist on claude-sdk + http-mcp adapters.
5. **B3 + C5** — retention sweeps for hive_mind + tts_deliveries.
6. **C4** — temp-agent deactivation on the two missed job paths.
7. **C2, C3** then the 🔵 list.

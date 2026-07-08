# Spike Manifest

## Idea

A first-class `@Gemini` agent in NeuroClaw backed by the `agy` CLI (Antigravity CLI) using a tmux+webhook architecture. Instead of the `agentapi` gRPC route (ruled out — new-conversation requires a project_id internal to agy; send-message requires a `.pb` trajectory file that only exists for conversations started in the current session), we:

1. Spawn `agy --dangerously-skip-permissions` in a detached tmux session
2. Send user messages via `tmux send-keys`
3. Use NeuroClaw's MCP server as the webhook — agy's system prompt instructs it to call `respond(content)` as its **final action every turn**
4. NeuroClaw's `respond` MCP tool fires → emits on `respondBus` → resolves the waiting `chatStreamAntigravityCli` Promise → streams content to Discord/SSE

## Requirements

- MCP config for agy **must** be written to `~/.gemini/config/mcp_config.json` — NOT `~/.gemini/antigravity-cli/mcp.json`
- Config format **must** use HTTP transport: `{ url: "http://...", headers: {} }` — NOT stdio `{ command, args, env }`
- The `respond` tool must be `core: true` and `externalSurface: true` so agy discovers it in `tools/list`
- The `respond` instruction must be in the **system prompt** ("Always call respond as your final action"), not the user message — complex instructions in user messages are treated as investigatable tasks
- `waitForRespond(key, ms)` is keyed by `runId` (preferred) or `sessionId::agentId` — same key must be injected into agy's system prompt
- Round-trip time: ~5 seconds from `tmux send-keys` to `respond` call arriving

## Spikes

| # | Name | Type | Validates | Verdict | Tags |
|---|------|------|-----------|---------|------|
| 001 | respond-tool-mcp-config | standard | respond tool in tools/list; mcp.json uses HTTP format | ✓ VALIDATED | mcp, antigravity, config |
| 002 | agy-tmux-webhook-e2e | standard | agy in tmux calls respond; tool call received by server | ✓ VALIDATED | agy, tmux, e2e, webhook |

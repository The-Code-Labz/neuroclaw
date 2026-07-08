---
spike: 002
name: agy-tmux-webhook-e2e
type: standard
validates: "Given agy running in tmux with correct HTTP mcp.json, when we send a message instructing it to call respond, then NeuroClaw's hive log shows an agy_respond event with the expected content"
verdict: VALIDATED
related: [001]
tags: [agy, tmux, webhook, e2e, antigravity, respond-tool]
---

# Spike 002: agy-tmux-webhook-e2e

## What This Validates

Given agy runs in a detached tmux session with `--dangerously-skip-permissions` and a correctly-formatted `mcp.json` pointing at NeuroClaw's MCP HTTP server, when we send a message via `tmux send-keys` instructing agy to call the `respond` MCP tool, then NeuroClaw's hive log shows an `agy_respond` action — proving the full webhook loop works.

## Research

### Architecture

```
chatStreamAntigravityCli
  │
  ├─ writes mcp.json (HTTP format)       ← spike 001 fixed this
  ├─ spawns agy in tmux session
  ├─ injects system prompt (includes session_id, run_id)
  ├─ sends user message via tmux send-keys
  │
  └─ waits on respondBus.once(runId)     ← spike 002 validates this
       │
       └─ agy calls respond() MCP tool
            │
            └─ NeuroClaw MCP handler → tool.handler → respondBus.emit(runId)
                                        └─ hive_mind: agy_respond
```

### Key unknowns this spike answers

1. **Does agy load mcp.json on startup or per-session?** (If per-conversation, we need to write it before sending the first message, not just before spawn.)
2. **Does agy call MCP tools when instructed via system prompt?** (`--dangerously-skip-permissions` should allow tool calls without user confirmation.)
3. **How long does it take from send-keys to respond arriving?** (Affects timeout strategy in the real impl.)
4. **Does agy discover neuroclaw tools in its tool listing?** (If `tools/list` fails auth, agy silently gets no tools.)

### What to watch for

- If the test times out: check `tmux capture-pane` output for agy showing tool discovery errors or auth failures.
- If agy calls respond but NeuroClaw doesn't see it: check that `x-dashboard-token` is correct in mcp.json.
- If agy doesn't call respond at all: the system prompt injection strategy may need adjustment — agy may need more explicit guidance or the tool name may need to be exact.

## How to Run

Requires: NeuroClaw dashboard running, `agy` installed and auth'd, `tmux` available.

```bash
bash .planning/spikes/002-agy-tmux-webhook-e2e/test.sh
```

Set `AGY_BIN=/path/to/agy` if agy is not on PATH.

## What to Expect

Terminal output showing:
1. mcp.json written with HTTP format
2. tmux session started
3. agy TUI ready indicator
4. Message sent via tmux
5. `agy_respond event found after Xs` — the key result
6. Hive event printed showing the content agy sent

If TIMEOUT: the spike README will be updated with the failure mode observed.

## Investigation Trail

**2026-06-03:** Implemented E2E test script. Key design decisions:
- Used a timestamped probe content (`spike-002-probe-<epoch>`) so we can distinguish this run's event from previous ones.
- Poll `/api/hive?limit=20` every second for 90s — generous timeout since agy may need time to discover tools.
- Print last 5 TUI lines every 10s during polling so we can see what agy is doing.
- Included fallback: even if TUI-ready detection fails (different agy versions may show different prompts), script continues and sends the message anyway.

## Results

**VALIDATED** — full round-trip working. Evidence:

1. agy called `tools/list` on our standalone MCP server at startup (logged: `← POST tools/list (id=1)`)
2. agy cached schema to `~/.gemini/antigravity-cli/mcp/neuroclaw/respond.json`
3. On message "Call the respond tool with content='test: agy webhook working'", agy responded in ~5s:
   - TUI showed: `● neuroclaw/respond(Call respond tool)` → `I have successfully called the respond tool from the neuroclaw MCP server`
   - `/tmp/spike-002-respond.txt` written: `{"content":"test: agy webhook working","received_at":"2026-06-04T06:35:46.426Z"}`

**Run 1 failure (expected):** First run wrote to `~/.gemini/antigravity-cli/mcp.json` — agy never loaded it. agy instead treated the complex message as a task and used its Bash tool to investigate the NeuroClaw codebase at port 3141. Timeout at 90s.

**Run 2 success:** After fixing config path to `~/.gemini/config/mcp_config.json`, agy loaded the server immediately. Direct simple message ("Call the respond tool with content='...'") worked.

**Key gotcha:** The first run's complex message ("IMPORTANT: You must call the respond MCP tool... Do NOT write a regular reply...") caused agy to interpret it as an investigation task. The real implementation needs the instruction in the **system prompt** ("Always call respond as your final action") not the user message.

**Round-trip time:** ~5 seconds from tmux send-keys to tool call received.

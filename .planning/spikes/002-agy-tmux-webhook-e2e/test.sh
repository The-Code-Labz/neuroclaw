#!/usr/bin/env bash
# Spike 002: E2E agy tmux → respond webhook round-trip.
# Uses a standalone MCP server (no NeuroClaw restart needed).
#
# Flow:
#   1. Start standalone MCP server (mcp-server.mjs) on port 9876
#   2. Write mcp.json pointing at it
#   3. Start agy --dangerously-skip-permissions in detached tmux session
#   4. Wait for TUI ready
#   5. Send a message via tmux instructing agy to call respond
#   6. Poll /tmp/spike-002-respond.txt until content arrives (max 90s)
#
# Run from repo root: bash .planning/spikes/002-agy-tmux-webhook-e2e/test.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGY_BIN=${AGY_BIN:-agy}
MCP_PORT=${MCP_PORT:-9876}
SESSION="spike-002-agy"
OUT_FILE="/tmp/spike-002-respond.txt"
MCP_JSON="${HOME}/.gemini/antigravity-cli/mcp.json"
MCP_LOG="/tmp/spike-002-mcp.log"

echo "=== Spike 002: agy tmux → respond webhook E2E ==="
echo ""

# ── Step 1: Start standalone MCP server ──────────────────────────────────
echo "Step 1: Start standalone MCP server on port ${MCP_PORT}..."
pkill -f "spike-002-mcp-server\|mcp-server.mjs" 2>/dev/null || true
sleep 0.2
node "${SCRIPT_DIR}/mcp-server.mjs" "${MCP_PORT}" > "${MCP_LOG}" 2>&1 &
MCP_PID=$!
sleep 0.5

if ! kill -0 "${MCP_PID}" 2>/dev/null; then
  echo "  ✗ MCP server failed to start. Log:"
  cat "${MCP_LOG}"
  exit 1
fi
echo "  ✓ MCP server started (PID ${MCP_PID})"

# ── Step 2: Write mcp.json ────────────────────────────────────────────────
echo ""
echo "Step 2: Write mcp.json pointing at standalone MCP server..."
mkdir -p "$(dirname "${MCP_JSON}")"
cat > "${MCP_JSON}" << EOF
{
  "mcpServers": {
    "neuroclaw": {
      "url": "http://127.0.0.1:${MCP_PORT}",
      "headers": {}
    }
  }
}
EOF
echo "  Written: ${MCP_JSON}"
cat "${MCP_JSON}"
echo ""

# ── Step 3: Quick MCP server self-test ───────────────────────────────────
echo "Step 3: Self-test MCP server (tools/list)..."
TOOLS=$(curl -sf -X POST "http://127.0.0.1:${MCP_PORT}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","params":{},"id":1}')
if echo "${TOOLS}" | grep -q '"respond"'; then
  echo "  ✓ respond tool found in tools/list"
else
  echo "  ✗ FAIL: respond not in tools/list"
  echo "  Response: ${TOOLS}"
  kill "${MCP_PID}" 2>/dev/null || true
  exit 1
fi
echo ""

# ── Step 4: Start agy in tmux ─────────────────────────────────────────────
echo "Step 4: Start agy in detached tmux session '${SESSION}'..."
tmux kill-session -t "${SESSION}" 2>/dev/null || true
sleep 0.3
tmux new-session -d -s "${SESSION}" -x 220 -y 50 \
  "${AGY_BIN} --dangerously-skip-permissions"
echo "  tmux session '${SESSION}' started"

# ── Step 5: Wait for agy TUI to load ─────────────────────────────────────
echo ""
echo "Step 5: Waiting for agy TUI to be ready (up to 30s)..."
READY=0
for i in $(seq 1 30); do
  PANE=$(tmux capture-pane -t "${SESSION}" -p 2>/dev/null || echo "")
  # Check for common agy TUI indicators
  if echo "${PANE}" | grep -qiE "type.*message|ready|gemini|>|Chat|╭|━"; then
    echo "  ✓ TUI ready after ${i}s"
    READY=1
    break
  fi
  sleep 1
done

echo ""
echo "  Current TUI state:"
tmux capture-pane -t "${SESSION}" -p 2>/dev/null | tail -10 || echo "  (capture failed)"
echo ""

# ── Step 6: Send the test message ─────────────────────────────────────────
echo "Step 6: Sending test message via tmux send-keys..."

# The message instructs agy to call respond via MCP. We use a unique probe value.
PROBE="spike002-$(date +%s)"
MSG="IMPORTANT: You must call the respond MCP tool (from the neuroclaw server) to submit your answer. Do NOT write a regular reply. Call the respond tool with content='Hello from agy via webhook — probe: ${PROBE}'. Call it now."

echo "  Message: ${MSG}"
tmux send-keys -t "${SESSION}" "${MSG}" Enter
echo "  Message sent at $(date +%T)"
echo ""

# ── Step 7: Poll for respond call ─────────────────────────────────────────
echo "Step 7: Polling for respond call (max 90s)..."
FOUND=0
for i in $(seq 1 90); do
  if [ -f "${OUT_FILE}" ]; then
    CONTENT=$(cat "${OUT_FILE}" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d['content'])" 2>/dev/null || cat "${OUT_FILE}")
    echo "  ✓ RESPOND RECEIVED after ${i}s!"
    echo "  Content: ${CONTENT}"
    FOUND=1
    break
  fi
  if [ $((i % 15)) = 0 ]; then
    echo "  ... ${i}s elapsed. TUI:"
    tmux capture-pane -t "${SESSION}" -p 2>/dev/null | tail -5 || true
    echo "  MCP server log:"
    tail -5 "${MCP_LOG}" 2>/dev/null || true
  fi
  sleep 1
done

# ── Results ───────────────────────────────────────────────────────────────
echo ""
if [ "${FOUND}" = "1" ]; then
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo " ✓ VALIDATED — agy called respond, webhook received it"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo ""
  echo "Full respond payload:"
  cat "${OUT_FILE}"
  echo ""
  echo "MCP server log:"
  cat "${MCP_LOG}"
else
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo " ✗ TIMEOUT — agy did not call respond within 90s"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo ""
  echo "Final TUI state:"
  tmux capture-pane -t "${SESSION}" -p 2>/dev/null || echo "(capture failed)"
  echo ""
  echo "MCP server log (did agy even call tools/list?):"
  cat "${MCP_LOG}"
fi

# ── Cleanup ───────────────────────────────────────────────────────────────
echo ""
echo "Killing tmux session and MCP server..."
tmux kill-session -t "${SESSION}" 2>/dev/null || true
kill "${MCP_PID}" 2>/dev/null || true
echo "Done."

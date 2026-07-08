#!/usr/bin/env bash
# Spike 001: Verify respond tool appears in MCP tools/list and mcp.json is correct format.
# Run with: bash .planning/spikes/001-respond-tool-mcp-config/test.sh
# Requires: NeuroClaw dashboard running (npm run dashboard)

set -euo pipefail

PORT=${DASHBOARD_PORT:-3141}
TOKEN=${DASHBOARD_TOKEN:-change-me}
BASE="http://127.0.0.1:${PORT}"
MCP_JSON="${HOME}/.gemini/antigravity-cli/mcp.json"

echo "=== Spike 001: respond tool + mcp.json format ==="
echo ""

# 1. Regenerate mcp.json by calling the config writer
echo "Step 1: Regenerate ~/.gemini/antigravity-cli/mcp.json via API..."
curl -sf -X POST "${BASE}/api/config/antigravity-mcp-register?token=${TOKEN}" \
  -H "Content-Type: application/json" 2>/dev/null || true

# Fallback: generate directly via Node
if [ ! -f "${MCP_JSON}" ]; then
  echo "  API route not wired yet — generating directly..."
  node -e "
    require('dotenv').config();
    const { ensureAntigravityMcpRegistered } = require('./dist/system/antigravity-config-writer');
    ensureAntigravityMcpRegistered().then(() => console.log('  mcp.json written')).catch(console.error);
  " 2>/dev/null || npx tsx -e "
    import { ensureAntigravityMcpRegistered } from './src/system/antigravity-config-writer';
    await ensureAntigravityMcpRegistered();
    console.log('  mcp.json written');
  "
fi

# 2. Check mcp.json format
echo ""
echo "Step 2: Verify mcp.json uses HTTP format (url key, no command key)..."
if [ -f "${MCP_JSON}" ]; then
  echo "  Content:"
  cat "${MCP_JSON}" | jq .

  if cat "${MCP_JSON}" | grep -q '"url"'; then
    echo "  ✓ PASS: 'url' key found"
  else
    echo "  ✗ FAIL: 'url' key missing"
    exit 1
  fi

  if cat "${MCP_JSON}" | grep -q '"command"'; then
    echo "  ✗ FAIL: 'command' key found (still in stdio format)"
    exit 1
  else
    echo "  ✓ PASS: no 'command' key (HTTP format)"
  fi
else
  echo "  ✗ FAIL: ${MCP_JSON} not found"
  exit 1
fi

# 3. Check respond appears in MCP tools/list
echo ""
echo "Step 3: Query MCP tools/list for 'respond' tool..."
TOOLS_RESPONSE=$(curl -sf -X POST "${BASE}/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "x-dashboard-token: ${TOKEN}" \
  -d '{"jsonrpc":"2.0","method":"tools/list","params":{},"id":1}')

echo "  Raw response (truncated):"
echo "${TOOLS_RESPONSE}" | jq '.result.tools | map(.name) | .[]' 2>/dev/null | head -20

if echo "${TOOLS_RESPONSE}" | grep -q '"respond"'; then
  echo "  ✓ PASS: 'respond' tool found in tools/list"
else
  echo "  ✗ FAIL: 'respond' tool not found in tools/list"
  echo "  Full response:"
  echo "${TOOLS_RESPONSE}" | jq .
  exit 1
fi

# 4. Call respond directly and verify hive log
echo ""
echo "Step 4: Call respond tool directly via MCP and check hive log..."
CALL_RESPONSE=$(curl -sf -X POST "${BASE}/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "x-dashboard-token: ${TOKEN}" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"respond","arguments":{"content":"spike-001-test-probe"}},"id":2}')
echo "  Call response: ${CALL_RESPONSE}"

sleep 0.5

HIVE=$(curl -sf "${BASE}/api/hive?limit=10&token=${TOKEN}" | jq '.events // .[] // .')
if echo "${HIVE}" | grep -q 'agy_respond'; then
  echo "  ✓ PASS: agy_respond event found in hive log"
else
  echo "  ✗ FAIL: agy_respond not found in hive log"
  echo "  Recent hive events:"
  echo "${HIVE}" | jq '.[0:5]' 2>/dev/null || echo "${HIVE}"
fi

echo ""
echo "=== Spike 001 complete ==="

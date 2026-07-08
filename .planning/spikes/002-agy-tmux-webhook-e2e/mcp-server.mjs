#!/usr/bin/env node
// Minimal standalone MCP HTTP server for spike 002.
// Exposes only the `respond` tool. When agy calls it, writes the content to
// /tmp/spike-002-respond.txt and logs to stdout.
//
// Usage: node mcp-server.mjs [port]
// Default port: 9876

import http from 'http';
import fs from 'fs';

const PORT = parseInt(process.argv[2] ?? '9876', 10);
const OUT_FILE = '/tmp/spike-002-respond.txt';

const TOOLS_LIST_RESPONSE = {
  jsonrpc: '2.0',
  id: null,
  result: {
    tools: [
      {
        name: 'respond',
        description: 'Send your completed response back to NeuroClaw. ALWAYS call this as your FINAL action each turn — pass your full answer as `content`.',
        inputSchema: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'Your complete response to the user\'s message.' },
            session_id: { type: 'string', description: 'Session ID from the system prompt (if provided).' },
            run_id: { type: 'string', description: 'Run ID from the system prompt (if provided).' },
          },
          required: ['content'],
        },
      },
    ],
  },
};

function handleToolCall(id, name, args) {
  if (name === 'respond') {
    const content = args?.content ?? '(empty)';
    console.log(`\n✓ RESPOND CALLED at ${new Date().toISOString()}`);
    console.log(`  content: ${content}`);
    fs.writeFileSync(OUT_FILE, JSON.stringify({ content, received_at: new Date().toISOString() }, null, 2) + '\n');
    return {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, received: true }) }] },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Unknown tool: ${name}` },
  };
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let rpc;
    try { rpc = JSON.parse(body); } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'bad json' }));
      return;
    }

    console.log(`← ${req.method} ${rpc.method ?? '?'} (id=${rpc.id})`);

    let response;
    if (rpc.method === 'tools/list') {
      response = { ...TOOLS_LIST_RESPONSE, id: rpc.id };
    } else if (rpc.method === 'tools/call') {
      response = handleToolCall(rpc.id, rpc.params?.name, rpc.params?.arguments);
    } else if (rpc.method === 'initialize') {
      response = {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'spike-002-mcp', version: '0.1.0' },
          capabilities: { tools: {} },
        },
      };
    } else {
      response = { jsonrpc: '2.0', id: rpc.id, result: {} };
    }

    res.writeHead(200);
    res.end(JSON.stringify(response));
  });
});

// Clean output file on start
try { fs.unlinkSync(OUT_FILE); } catch { /* ok */ }

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Spike 002 MCP server listening on http://127.0.0.1:${PORT}`);
  console.log(`Will write respond calls to ${OUT_FILE}`);
  console.log(`Waiting for agy to call respond...`);
});

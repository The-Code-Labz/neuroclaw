# MCP Server Exposure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make NeuroClaw consumable as an MCP server by Cursor (HTTP) and Claude Desktop (stdio), exposing a curated tool surface (`ask_alfred`, `list_agents`, `search_memory`, `find_tasks`) so external AI clients can talk to the agent team without seeing 50+ internal tools.

**Architecture:** A new `externalSurface` flag on `ToolDef` marks the curated tools. The existing HTTP MCP server at `/mcp` gets a `clientType` option that filters to those tools when `external`. The `mcp-route.ts` handler sets `clientType` based on a request header or query param. A standalone `src/mcp/stdio-server.ts` entry point wires the same curated server to `StdioServerTransport` for Claude Desktop. A new `ask_alfred` tool routes messages through Alfred's full chat pipeline.

**Tech Stack:** `@modelcontextprotocol/sdk` (already installed — `StdioServerTransport` at `@modelcontextprotocol/sdk/server/stdio.js`), better-sqlite3, existing alfred chatStream, existing http-mcp.ts factory

---

## File Map

| Action | File | What changes |
|--------|------|--------------|
| Modify | `src/tools/registry.ts` | Add `externalSurface?: boolean` to `ToolDef`; tag `list_agents`, `search_memory`, `find_tasks`; add `ask_alfred` tool |
| Modify | `src/tools/adapters/http-mcp.ts` | Add `clientType: 'external' \| 'internal'` to `McpHttpOptions`; filter `buildToolsList()` when external |
| Modify | `src/dashboard/mcp-route.ts` | Detect `x-neuroclaw-client: external` header or `?client=external` query param; pass `clientType` to server factory |
| Create | `src/mcp/stdio-server.ts` | Standalone entry point: init DB, create curated MCP server, wire `StdioServerTransport` |
| Modify | `package.json` | Add `"mcp:stdio": "tsx src/mcp/stdio-server.ts"` script |
| Create | `docs/wiki/deployment/mcp-clients.md` | Copy-paste Cursor + Claude Desktop config |

---

## Task 1: Add externalSurface flag to ToolDef and tag curated tools

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Add the field to the ToolDef interface**

In `src/tools/registry.ts`, find the `ToolDef` interface:

```typescript
export interface ToolDef<Schema extends z.ZodTypeAny = z.ZodTypeAny> {
  name:        string;
  description: string;
  /** Used directly by Claude SDK; converted to JSON Schema for OpenAI / MCP. */
  schema:      Schema;
  /** Same shape as Zod's `.shape` for Claude SDK's tool() helper. */
  shape:       z.ZodRawShape;
  gate?:       (ctx: ToolContext) => GateResult;
  handler:     (args: z.infer<Schema>, ctx: ToolContext) => Promise<unknown>;
}
```

Replace with:

```typescript
export interface ToolDef<Schema extends z.ZodTypeAny = z.ZodTypeAny> {
  name:             string;
  description:      string;
  /** Used directly by Claude SDK; converted to JSON Schema for OpenAI / MCP. */
  schema:           Schema;
  /** Same shape as Zod's `.shape` for Claude SDK's tool() helper. */
  shape:            z.ZodRawShape;
  gate?:            (ctx: ToolContext) => GateResult;
  handler:          (args: z.infer<Schema>, ctx: ToolContext) => Promise<unknown>;
  /** When true, this tool appears in the curated external MCP surface
   *  (Cursor, Claude Desktop). Omit or false for internal-only tools. */
  externalSurface?: boolean;
}
```

- [ ] **Step 2: Tag list_agents with externalSurface: true**

Find the `list_agents` tool definition (search for `name: 'list_agents'`). Add `externalSurface: true` to it:

```typescript
  {
    name:            'list_agents',
    externalSurface: true,
    description:     // ... existing description unchanged
```

- [ ] **Step 3: Tag search_memory with externalSurface: true**

Find the `search_memory` tool definition (search for `name: 'search_memory'`). Add `externalSurface: true`:

```typescript
  {
    name:            'search_memory',
    externalSurface: true,
    description:     // ... existing description unchanged
```

- [ ] **Step 4: Tag find_tasks with externalSurface: true**

Find the `find_tasks` tool definition (search for `name: 'find_tasks'`). Add `externalSurface: true`:

```typescript
  {
    name:            'find_tasks',
    externalSurface: true,
    description:     // ... existing description unchanged
```

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors (new optional field, all existing tools still valid without it).

- [ ] **Step 6: Commit**

```bash
git add src/tools/registry.ts
git commit -m "feat: add externalSurface flag to ToolDef and tag curated tools"
```

---

## Task 2: Add the ask_alfred tool

**Files:**
- Modify: `src/tools/registry.ts`

- [ ] **Step 1: Add ask_alfred to the registry**

In `src/tools/registry.ts`, find a logical insertion point (e.g., just before the `spawn_agent` tool or at the very top of the registry array). Add:

```typescript
  {
    name:            'ask_alfred',
    externalSurface: true,
    description:     'Send a message to the NeuroClaw agent team and get a response. Alfred (the orchestrator) receives the message, routes it to the right specialist if needed, and returns the full response. Use this as the primary way to interact with NeuroClaw from an external client.',
    schema:          z.object({
      message:    z.string().describe('The message or question to send to the agent team.'),
      agent_name: z.string().optional().describe('Route directly to a named agent instead of Alfred. Must match the agent\'s name exactly (case-insensitive).'),
      session_id: z.string().optional().describe('Continue an existing conversation session. Omit to start a fresh session.'),
    }),
    shape: {
      message:    z.string().describe('The message or question to send to the agent team.'),
      agent_name: z.string().optional().describe('Route directly to a named agent instead of Alfred. Must match the agent\'s name exactly (case-insensitive).'),
      session_id: z.string().optional().describe('Continue an existing conversation session. Omit to start a fresh session.'),
    },
    handler: async (args, _ctx) => {
      // Dynamic import avoids the registry → alfred → registry circular dep.
      const { chatStream }                      = await import('../agent/alfred');
      const { createSession, getAgentByName }   = await import('../db');

      const targetAgent = args.agent_name
        ? getAgentByName(args.agent_name)
        : getAgentByName('Alfred');

      const agentId    = targetAgent?.id ?? null;
      const sysPrompt  = targetAgent?.system_prompt ?? 'You are a helpful AI assistant.';
      const sessionId  = args.session_id ?? createSession(agentId ?? undefined, 'mcp-external');

      let response = '';
      await chatStream(
        args.message,
        sessionId,
        (chunk) => { response += chunk; },
        sysPrompt,
        agentId,
      );

      return { response, session_id: sessionId, agent: targetAgent?.name ?? 'Alfred' };
    },
  },
```

- [ ] **Step 2: Verify getAgentByName exists in db.ts**

```bash
grep -n "export function getAgentByName" src/db.ts
```

If it does not exist, add it to `src/db.ts`:

```typescript
export function getAgentByName(name: string): AgentRow | null {
  return (getDb().prepare(
    "SELECT * FROM agents WHERE LOWER(name) = LOWER(?) AND status = 'active' LIMIT 1"
  ).get(name) as AgentRow | undefined) ?? null;
}
```

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/tools/registry.ts src/db.ts
git commit -m "feat: add ask_alfred tool to MCP external surface"
```

---

## Task 3: Add clientType filtering to http-mcp.ts

**Files:**
- Modify: `src/tools/adapters/http-mcp.ts`

- [ ] **Step 1: Add clientType to McpHttpOptions**

Find the `McpHttpOptions` interface in `src/tools/adapters/http-mcp.ts`:

```typescript
export interface McpHttpOptions {
  /** Resolves the calling agent context (agentId, sessionId, runId) from request
   *  metadata. This is a closure set up by mcp-route.ts that captures headers. */
  resolveContext?: () => ToolContext;
}
```

Replace with:

```typescript
export interface McpHttpOptions {
  /** Resolves the calling agent context (agentId, sessionId, runId) from request
   *  metadata. This is a closure set up by mcp-route.ts that captures headers. */
  resolveContext?: () => ToolContext;
  /** 'external' shows only tools tagged externalSurface:true. Default: 'internal' (all tools). */
  clientType?: 'external' | 'internal';
}
```

- [ ] **Step 2: Filter buildToolsList when clientType is external**

Find the `buildToolsList` function inside `createNeuroclawHttpMcpServer`:

```typescript
  const buildToolsList = (): Array<{ name: string; description: string; inputSchema: any }> =>
    [...getAllTools(), ...getMcpBackedAgentTools()].map(t => {
```

Replace with:

```typescript
  const buildToolsList = (): Array<{ name: string; description: string; inputSchema: any }> => {
    const allTools = [...getAllTools(), ...getMcpBackedAgentTools()];
    const tools = opts.clientType === 'external'
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? allTools.filter(t => (t as any).externalSurface === true)
      : allTools;
    return tools.map(t => {
```

Make sure the `.map(t => {` block is properly closed — add a closing `});` to match the new function body structure.

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/tools/adapters/http-mcp.ts
git commit -m "feat: add clientType filter to HTTP MCP server for external surface"
```

---

## Task 4: Detect external client in mcp-route.ts

**Files:**
- Modify: `src/dashboard/mcp-route.ts`

- [ ] **Step 1: Pass clientType to the server factory**

In `src/dashboard/mcp-route.ts`, find the line inside `handleMcpRequest` where `createNeuroclawHttpMcpServer` is called:

```typescript
  const server = createNeuroclawHttpMcpServer({
    resolveContext: (): ToolContext => ({
      agentId:   callerAgent,
      sessionId: callerSession,
      runId:     callerRun,
    }),
  });
```

Replace with:

```typescript
  const isExternal =
    c.req.header('x-neuroclaw-client') === 'external' ||
    c.req.query('client') === 'external';

  const server = createNeuroclawHttpMcpServer({
    clientType: isExternal ? 'external' : 'internal',
    resolveContext: (): ToolContext => ({
      agentId:   callerAgent,
      sessionId: callerSession,
      runId:     callerRun,
    }),
  });
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Smoke-test the external surface**

Start the dashboard server:

```bash
npm run dashboard:once &
```

Then probe the external tool list:

```bash
curl -s -X POST http://localhost:3141/mcp?client=external \
  -H "Content-Type: application/json" \
  -H "x-dashboard-token: change-me" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq '.result.tools[].name'
```

Expected: only `ask_alfred`, `list_agents`, `search_memory`, `find_tasks` appear. Kill the server after.

- [ ] **Step 4: Commit**

```bash
git add src/dashboard/mcp-route.ts
git commit -m "feat: detect x-neuroclaw-client external header and filter MCP surface"
```

---

## Task 5: Create the stdio server entry point

**Files:**
- Create: `src/mcp/stdio-server.ts`

- [ ] **Step 1: Create the file**

Create `src/mcp/stdio-server.ts`:

```typescript
// Standalone MCP stdio server for Claude Desktop and other stdio MCP clients.
// Exposes the curated external tool surface (ask_alfred, list_agents,
// search_memory, find_tasks). No auth required — this process is spawned
// locally by the MCP client and inherits the user's environment.
//
// Usage: npm run mcp:stdio
// Claude Desktop config: { "command": "node", "args": ["dist/mcp/stdio-server.js"] }

import 'dotenv/config';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getDb } from '../db';
import { createNeuroclawHttpMcpServer } from '../tools/adapters/http-mcp';
import { logger } from '../utils/logger';

// Silence logger output — stdio transport uses stdout for MCP protocol messages.
// Writing logs to stdout would corrupt the MCP framing.
logger.silent = true;

async function main(): Promise<void> {
  // Initialize SQLite (idempotent — runs schema + migrations).
  getDb();

  const server    = createNeuroclawHttpMcpServer({ clientType: 'external' });
  const transport = new StdioServerTransport();

  await server.connect(transport);
  // server.connect() blocks until the transport closes (client disconnects).
}

main().catch((err) => {
  process.stderr.write(`NeuroClaw MCP stdio server error: ${err}\n`);
  process.exit(1);
});
```

- [ ] **Step 2: Verify logger has a silent property**

```bash
grep -n "silent\|Logger" src/utils/logger.ts | head -10
```

If `logger.silent` does not exist, replace the `logger.silent = true` line with:

```typescript
// Redirect all log output to stderr so stdout stays clean for MCP framing.
process.env['LOG_SILENT'] = 'true';
```

And check whether the logger respects `LOG_SILENT` or use `process.stderr` redirect instead. If neither works, simply remove the logger silence line — the MCP SDK is robust to stderr noise but sensitive only to stdout.

- [ ] **Step 3: Type-check**

```bash
npx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 4: Test the stdio server manually**

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | npx tsx src/mcp/stdio-server.ts
```

Expected: a JSON response on stdout containing `ask_alfred`, `list_agents`, `search_memory`, `find_tasks`.

- [ ] **Step 5: Commit**

```bash
git add src/mcp/stdio-server.ts
git commit -m "feat: add stdio MCP server entry point for Claude Desktop"
```

---

## Task 6: Add npm script and wiki doc

**Files:**
- Modify: `package.json`
- Create: `docs/wiki/deployment/mcp-clients.md`

- [ ] **Step 1: Add mcp:stdio script to package.json**

In `package.json`, find the `"scripts"` block and add:

```json
"mcp:stdio": "tsx src/mcp/stdio-server.ts",
"mcp:stdio:built": "node dist/mcp/stdio-server.js"
```

- [ ] **Step 2: Create the wiki doc**

Create `docs/wiki/deployment/mcp-clients.md`:

```markdown
---
title: MCP Clients (Cursor & Claude Desktop)
order: 30
---

# Connect Cursor or Claude Desktop to NeuroClaw

NeuroClaw exposes a curated MCP surface with four tools:

| Tool | What it does |
|------|--------------|
| `ask_alfred` | Send a message to the agent team and get a response |
| `list_agents` | See all active agents |
| `search_memory` | Query the memory vault |
| `find_tasks` | Look up tasks |

---

## Cursor (HTTP)

Add to `~/.cursor/mcp.json` (or your project's `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "neuroclaw": {
      "url": "http://localhost:3141/mcp",
      "headers": {
        "x-dashboard-token": "your-DASHBOARD_TOKEN-value",
        "x-neuroclaw-client": "external"
      }
    }
  }
}
```

Replace `your-DASHBOARD_TOKEN-value` with the value of `DASHBOARD_TOKEN` from your `.env`.

---

## Claude Desktop (stdio)

Build the project first:

```bash
npm run build
```

Then add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "neuroclaw": {
      "command": "node",
      "args": ["/absolute/path/to/neuroclaw-v1/dist/mcp/stdio-server.js"]
    }
  }
}
```

Replace `/absolute/path/to/neuroclaw-v1` with the actual path to this repo.

Restart Claude Desktop after editing the config.

---

## Verify the connection

In Cursor or Claude Desktop, ask:

> "List the available NeuroClaw agents"

The `list_agents` tool should fire and return the agent registry.
```

- [ ] **Step 3: Type-check + test script**

```bash
npx tsc --noEmit
npm run mcp:stdio -- <<< '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Expected: JSON response with the four curated tools.

- [ ] **Step 4: Commit**

```bash
git add package.json docs/wiki/deployment/mcp-clients.md
git commit -m "feat: add mcp:stdio script and Cursor/Claude Desktop setup docs"
```

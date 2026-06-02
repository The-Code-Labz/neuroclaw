// Streamable-HTTP MCP server adapter. Exposes the unified registry as a
// real MCP server over HTTP so external runtimes (Codex CLI, future
// non-Anthropic clients) can call NeuroClaw tools the same way Claude does.
//
// Mounted by src/dashboard/server.ts at /mcp. Bearer-auth uses DASHBOARD_TOKEN.
//
// We use the low-level `Server` + `setRequestHandler` so the SDK's heavy
// generic inference doesn't chew through TS's heap on a 16-tool registry.
// The trade-off: handler bodies are typed as `any` at the SDK boundary, but
// argument validation is still performed via zod inside.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
// The Zod request schemas in the MCP SDK are deeply nested generic types that
// blow tsc's instantiation depth limit when used via setRequestHandler<T>'s
// type inference. We import them as plain values (untyped) below to dodge
// the recursion.
import { z } from 'zod';
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js') as { CallToolRequestSchema: unknown; ListToolsRequestSchema: unknown };
import { logger } from '../../utils/logger';
import { registry, findTool, visibleCoreTools } from '../registry';
import { findMcpBackedAgentTool } from './mcp-backed-agent-adapter';
import { META_TOOL_DEFS, META_TOOL_NAMES, dispatchMetaTool } from '../meta-tools';
import type { ToolContext } from '../context';

export interface McpHttpOptions {
  /** Resolves the calling agent context (agentId, sessionId, runId) from request
   *  metadata. This is a closure set up by mcp-route.ts that captures headers. */
  resolveContext?: () => ToolContext;
  /** 'external' shows only tools tagged externalSurface:true. Default: 'internal' (all tools). */
  clientType?: 'external' | 'internal';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stripMeta(schema: any): any {
  if (schema && typeof schema === 'object') {
    const copy = { ...schema };
    delete copy.$schema;
    delete copy.definitions;
    return copy;
  }
  return schema;
}

export function createNeuroclawHttpMcpServer(opts: McpHttpOptions = {}): Server {
  const server = new Server(
    { name: 'neuroclaw', version: '1.6.0' },
    { capabilities: { tools: {} } },
  );

  // The SDK's setRequestHandler<T> recursively materializes the entire request
  // schema's Zod shape, which blows tsc's instantiation depth on a 16-tool
  // registry. Bracket-access the method to bypass the type system entirely.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const setHandler = (server as any)['setRequestHandler'].bind(server) as (schema: unknown, handler: (req: unknown) => Promise<unknown>) => void;

  // Only core tools are listed upfront; everything else is reachable via
  // search_tools + call_tool. For external surfaces, further filter to
  // externalSurface:true tools only.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buildToolsList = (ctx: ToolContext = {}): Array<{ name: string; description: string; inputSchema: any }> => {
    const base = visibleCoreTools(ctx);
    const filtered = opts.clientType === 'external'
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? base.filter(t => (t as any).externalSurface === true)
      : base;
    const coreEntries = filtered.map(t => ({
      name:        t.name,
      description: t.description,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      inputSchema: stripMeta(z.toJSONSchema(t.schema as any, { target: 'draft-7' })),
    }));
    const metaEntries = (Object.entries(META_TOOL_DEFS) as [string, typeof META_TOOL_DEFS[keyof typeof META_TOOL_DEFS]][]).map(([name, def]) => ({
      name,
      description: def.description,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      inputSchema: stripMeta(z.toJSONSchema(def.schema as any, { target: 'draft-7' })),
    }));
    return [...coreEntries, ...metaEntries];
  };

  setHandler(ListToolsRequestSchema, async () => ({ tools: buildToolsList() }));

  setHandler(CallToolRequestSchema, async (req: unknown) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const request = req as any;
    const name: string = request.params.name;

    // Meta-tools (search_tools, call_tool) handle their own dispatch.
    if (META_TOOL_NAMES.has(name)) {
      const ctx: ToolContext = opts.resolveContext?.() ?? {};
      const argsStr = JSON.stringify(request.params.arguments ?? {});
      const result = await dispatchMetaTool(name, argsStr, ctx);
      return { content: [{ type: 'text', text: result }] };
    }

    const tool = findTool(name) ?? findMcpBackedAgentTool(name);
    if (!tool) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `unknown tool: ${name}` }) }],
        isError: true,
      };
    }

    // resolveContext is called with no arguments — it's a closure that captures
    // the context from HTTP headers (agentId, sessionId, runId) set up in mcp-route.ts.
    // Previously this incorrectly passed request.params.arguments which are the
    // tool's input args, not context metadata.
    const ctx: ToolContext = opts.resolveContext?.() ?? {};

    if (tool.gate) {
      const g = tool.gate(ctx);
      if (!g.allowed) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: g.reason ?? 'tool gated' }) }],
          isError: true,
        };
      }
    }

    const validation = tool.schema.safeParse(request.params.arguments ?? {});
    if (!validation.success) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'invalid arguments', details: validation.error.message }) }],
        isError: true,
      };
    }

    try {
      const result = await tool.handler(validation.data, ctx);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (e) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: (e as Error).message }) }],
        isError: true,
      };
    }
  });

  logger.info('NeuroClaw MCP HTTP server: created', { nativeToolCount: registry.length });
  return server;
}

export { StreamableHTTPServerTransport };

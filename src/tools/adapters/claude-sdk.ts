// Claude Agent SDK adapter. Builds an in-process MCP server (the SDK's
// `createSdkMcpServer`) from the unified registry. Used by
// src/providers/claude-cli.ts via the SDK's mcpServers option.
//
// Only core tools are registered upfront; every other tool is reachable
// via the search_tools + call_tool meta-tools to keep context small.

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '../../utils/logger';
import { visibleCoreTools } from '../registry';
import { META_TOOL_DEFS, handleSearchTools, handleGetToolSchema, handleCallTool } from '../meta-tools';
import type { ToolContext } from '../context';

export interface NeuroclawMcpOptions {
  agentId?:   string | null;
  sessionId?: string | null;
}

function ok(payload: unknown)  { return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] }; }
function err(message: string)   { return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: message }) }], isError: true }; }

export function createNeuroclawMcpServer(opts: NeuroclawMcpOptions = {}) {
  const ctx: ToolContext = {
    agentId:   opts.agentId   ?? null,
    sessionId: opts.sessionId ?? null,
  };

  const coreTools = visibleCoreTools(ctx).map(t =>
    tool(t.name, t.description, t.shape, async (args) => {
      try { return ok(await t.handler(args as never, ctx)); }
      catch (e) { return err((e as Error).message); }
    }),
  );

  const metaTools = [
    tool('search_tools', META_TOOL_DEFS.search_tools.description, META_TOOL_DEFS.search_tools.shape, async (args) => {
      try { return ok(await handleSearchTools(args as never, ctx)); }
      catch (e) { return err((e as Error).message); }
    }),
    tool('get_tool_schema', META_TOOL_DEFS.get_tool_schema.description, META_TOOL_DEFS.get_tool_schema.shape, async (args) => {
      try { return ok(await handleGetToolSchema(args as never, ctx)); }
      catch (e) { return err((e as Error).message); }
    }),
    tool('call_tool', META_TOOL_DEFS.call_tool.description, META_TOOL_DEFS.call_tool.shape, async (args) => {
      try { return ok(await handleCallTool(args as never, ctx)); }
      catch (e) { return err((e as Error).message); }
    }),
  ];

  const tools = [...coreTools, ...metaTools];

  logger.info('NeuroClaw MCP server: created (in-process via Claude SDK)', {
    agentId:   ctx.agentId,
    sessionId: ctx.sessionId,
    toolCount: tools.length,
  });

  return createSdkMcpServer({
    name:    'neuroclaw',
    version: '1.6.0',
    tools,
  });
}

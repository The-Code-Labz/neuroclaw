// OpenAI function-calling adapter. Reshapes the registry into
// ChatCompletionTool[] for the OpenAI/VoidAI chat path, and provides a single
// dispatch entry that the alfred chat loop calls when the model emits a
// tool_call.

import type { ChatCompletionTool } from 'openai/resources';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { visibleCoreTools, findTool, isToolBlockedForSubAgent } from '../registry';
import { findMcpBackedAgentTool } from './mcp-backed-agent-adapter';
import { META_TOOL_NAMES, buildMetaChatCompletionTools, dispatchMetaTool } from '../meta-tools';
import type { ToolContext } from '../context';
import { logger } from '../../utils/logger';
import { logAnalytics } from '../../db';

export function buildOpenAiTools(ctx: ToolContext): ChatCompletionTool[] {
  // Only core tools ship upfront; everything else is reachable via
  // search_tools + call_tool to keep the tool payload small.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coreTools = visibleCoreTools(ctx).map(t => ({
    type: 'function' as const,
    function: {
      name:        t.name,
      description: t.description,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      parameters:  stripSchemaMeta(zodToJsonSchema(t.schema as any)),
    },
  }));
  return [...coreTools, ...buildMetaChatCompletionTools()];
}

export async function dispatchOpenAiTool(
  name: string,
  argsStr: string,
  ctx: ToolContext,
): Promise<string> {
  // Meta-tools (search_tools, call_tool) handle their own dispatch.
  if (META_TOOL_NAMES.has(name)) return dispatchMetaTool(name, argsStr, ctx);

  const tool = findTool(name) ?? findMcpBackedAgentTool(name);
  if (!tool) return JSON.stringify({ error: `Unknown tool: ${name}. Use search_tools to find available tools.` });

  if (tool.gate) {
    const g = tool.gate(ctx);
    if (!g.allowed) return JSON.stringify({ error: g.reason ?? 'tool gated' });
  }

  // Sub-agent tool lockdown — block dangerous tools for spawnDepth >= 1.
  if (isToolBlockedForSubAgent(name, ctx, ctx.allowedToolOverrides)) {
    logger.warn('tool-gate: blocked for sub-agent', {
      tool:       name,
      spawnDepth: ctx.spawnDepth,
      agentId:    ctx.agentId,
    });
    try {
      logAnalytics('sub_agent_tool_blocked', { tool: name, spawnDepth: ctx.spawnDepth }, ctx.sessionId ?? undefined);
    } catch { /* non-critical */ }
    return JSON.stringify({
      error: `Tool '${name}' is not available inside a sub-agent. ` +
             `Return your result as text — the parent agent handles writes and actions.`,
    });
  }

  let parsed: unknown;
  try { parsed = JSON.parse(argsStr || '{}'); }
  catch { return JSON.stringify({ error: `Invalid ${name} arguments` }); }

  const validation = tool.schema.safeParse(parsed);
  if (!validation.success) {
    return JSON.stringify({ error: `Invalid ${name} arguments`, details: validation.error.message });
  }

  try {
    const result = await tool.handler(validation.data, ctx);
    return JSON.stringify(result);
  } catch (err) {
    return JSON.stringify({ ok: false, error: (err as Error).message });
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sanitizeSchemaNode(node: any): any {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode);

  const copy = { ...node };

  // Strip JSON Schema / zod-to-json-schema meta fields that many providers reject.
  delete copy.$schema;
  delete copy.$ref;
  delete copy.definitions;
  delete copy.title;    // Python pydantic adds title to every field; xAI rejects it
  delete copy.format;   // xAI does not support format keywords (e.g. "uri", "email")
  delete copy.default;  // not part of OpenAI tool spec; some providers error on it

  // Normalize additionalProperties: {} → true. Some providers (e.g. strict
  // OpenAI schema validators) require additionalProperties to be a boolean;
  // zodToJsonSchema emits an empty object for z.record(z.string(), z.unknown()).
  if (copy.additionalProperties !== undefined
      && typeof copy.additionalProperties === 'object'
      && !Array.isArray(copy.additionalProperties)
      && Object.keys(copy.additionalProperties).length === 0) {
    copy.additionalProperties = true;
  }

  // Remove enum values containing '/' — xAI rejects MIME-type-style enum values
  // (e.g. ["image/png", "image/jpeg"]). If every value has '/', drop the enum
  // entirely so the model still receives valid schema.
  if (Array.isArray(copy.enum)) {
    const safe = copy.enum.filter((v: unknown) => typeof v !== 'string' || !v.includes('/'));
    if (safe.length === 0) delete copy.enum;
    else copy.enum = safe;
  }

  // Recurse into all child schema locations
  if (copy.properties && typeof copy.properties === 'object') {
    copy.properties = Object.fromEntries(
      Object.entries(copy.properties).map(([k, v]) => [k, sanitizeSchemaNode(v)])
    );
  }
  if (copy.items)                     copy.items = sanitizeSchemaNode(copy.items);
  if (Array.isArray(copy.anyOf))      copy.anyOf = copy.anyOf.map(sanitizeSchemaNode);
  if (Array.isArray(copy.oneOf))      copy.oneOf = copy.oneOf.map(sanitizeSchemaNode);
  if (Array.isArray(copy.allOf))      copy.allOf = copy.allOf.map(sanitizeSchemaNode);

  return copy;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stripSchemaMeta(schema: any): any {
  return sanitizeSchemaNode(schema);
}

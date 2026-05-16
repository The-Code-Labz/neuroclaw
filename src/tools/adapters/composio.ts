// Composio tool adapter for the OpenAI/Anthropic-API chat path.
//
// At chat-turn start, if the active agent has Composio enabled + a user_id,
// we mint (or reuse) a hosted MCP session, list its tools, and return them
// as ChatCompletionTool[]. The dispatch helper routes calls back through
// the same MCP client. The Composio MCP URL/headers are session-scoped, so
// list/call must use the same session — we cache them here per agent for
// the lifetime of the chat turn.

import type { ChatCompletionTool } from 'openai/resources';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { getAgentById } from '../../db';
import { getComposioMcp, parseAgentToolkits, type ComposioMcpEndpoint } from '../../composio/client';
import { listTools as mcpListTools, callTool as mcpCallTool } from '../../mcp/mcp-client';
import type { ToolContext } from '../context';

// Per-agent endpoint cache for the duration of a chat turn.
const endpointCache = new Map<string, ComposioMcpEndpoint>();

// Turn-scoped tool list cache — keyed by "agentId::sessionId".
// Populated by buildComposioOpenAiTools at the top of each chat turn.
// isComposioTool reads from this cache to avoid re-fetching on every
// tool-loop iteration inside the same turn.
const toolListCache = new Map<string, ChatCompletionTool[]>();

function turnKey(ctx: ToolContext): string {
  return `${ctx.agentId ?? ''}::${ctx.sessionId ?? ''}`;
}

function shouldUseComposio(ctx: ToolContext): boolean {
  if (!config.composio.enabled || !ctx.agentId) return false;
  const agent = getAgentById(ctx.agentId);
  return !!(agent?.composio_enabled && agent.composio_user_id);
}

async function getEndpoint(ctx: ToolContext): Promise<ComposioMcpEndpoint | null> {
  if (!shouldUseComposio(ctx)) return null;
  const agent = getAgentById(ctx.agentId!);
  if (!agent?.composio_user_id) return null;
  try {
    const endpoint = await getComposioMcp(agent.composio_user_id, parseAgentToolkits(agent.composio_toolkits));
    endpointCache.set(ctx.agentId!, endpoint);
    return endpoint;
  } catch (err) {
    logger.warn('Composio session mint failed', { agentId: ctx.agentId, err: (err as Error).message });
    return null;
  }
}

/**
 * Returns the Composio tool surface as OpenAI ChatCompletionTool[]. Empty
 * when Composio is disabled, the agent isn't opted-in, or the session
 * couldn't be minted. Caps the list at config.composio.maxToolsPerAgent and
 * caches the result for the remainder of this chat turn so isComposioTool
 * can look up names without re-fetching.
 */
export async function buildComposioOpenAiTools(ctx: ToolContext): Promise<ChatCompletionTool[]> {
  const endpoint = await getEndpoint(ctx);
  if (!endpoint) return [];

  const key = turnKey(ctx);
  // Always refresh at turn start (this function is called once per turn).
  toolListCache.delete(key);

  try {
    const maxTools = config.composio.maxToolsPerAgent;
    const rawTools = (await mcpListTools(endpoint.url, endpoint.headers)).slice(0, maxTools);
    // Composio tool names are already namespace-prefixed (e.g. GITHUB_CREATE_ISSUE)
    // so collisions with our registry are unlikely.
    const tools: ChatCompletionTool[] = rawTools.map(t => ({
      type: 'function' as const,
      function: {
        name:        t.name,
        description: t.description,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        parameters:  (t.inputSchema as any) ?? { type: 'object', properties: {} },
      },
    }));
    toolListCache.set(key, tools);
    logger.debug('Composio tools loaded', { agentId: ctx.agentId, count: tools.length, max: maxTools });
    return tools;
  } catch (err) {
    logger.warn('Composio listTools failed', { agentId: ctx.agentId, err: (err as Error).message });
    return [];
  }
}

/**
 * True when the named tool was sourced from Composio for this agent's session.
 * Reads from the turn-scoped cache populated by buildComposioOpenAiTools to
 * avoid a redundant MCP round-trip on every tool-loop iteration.
 */
export async function isComposioTool(name: string, ctx: ToolContext): Promise<boolean> {
  if (!shouldUseComposio(ctx)) return false;
  const key = turnKey(ctx);
  const cached = toolListCache.get(key);
  if (cached) return cached.some(t => t.function.name === name);
  // Cache miss — fetch fresh (fallback; should not happen if buildComposioOpenAiTools ran first).
  const endpoint = ctx.agentId ? endpointCache.get(ctx.agentId) ?? await getEndpoint(ctx) : null;
  if (!endpoint) return false;
  try {
    const tools = await mcpListTools(endpoint.url, endpoint.headers);
    return tools.some(t => t.name === name);
  } catch {
    return false;
  }
}

/** Dispatch a Composio tool call. Returns a JSON string for parity with dispatchOpenAiTool. */
export async function dispatchComposioTool(name: string, argsStr: string, ctx: ToolContext): Promise<string> {
  const endpoint = ctx.agentId ? endpointCache.get(ctx.agentId) ?? await getEndpoint(ctx) : null;
  if (!endpoint) return JSON.stringify({ ok: false, error: 'Composio is not available for this agent' });

  let args: Record<string, unknown>;
  try { args = JSON.parse(argsStr || '{}'); }
  catch { return JSON.stringify({ ok: false, error: `Invalid ${name} arguments` }); }

  try {
    const result = await mcpCallTool(endpoint.url, name, args, endpoint.headers);
    return typeof result === 'string' ? result : JSON.stringify(result);
  } catch (err) {
    return JSON.stringify({ ok: false, error: (err as Error).message });
  }
}

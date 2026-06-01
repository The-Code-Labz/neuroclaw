// Tool manifest system for small-context models.
// Replaces full JSON schemas in the API `tools` parameter with a compact
// manifest embedded in the system prompt. Full schemas are injected
// just-in-time when the model signals intent to use a non-core tool.
//
// Phase 1 (manifest at startup):
//   - Append a lightweight `## Available Tools` block to the system prompt.
//   - Only "core" tools ship with full schemas on the first turn.
//   - Everything else is listed by name + one-line description.
//
// Phase 2 (on-demand schema injection):
//   - After each assistant turn, scan the text for mentions of non-core tools.
//   - On the next API call, add the full schema for any mentioned tools.
//   - Schemas are dropped from the active set after N turns of non-use
//     (compaction pass cleans them up).

import { config } from '../config';
import { logger } from '../utils/logger';
import type { ToolContext } from './context';
import { visibleTools, findTool, type ToolDef } from './registry';
import { getMcpBackedAgentTools } from './adapters/mcp-backed-agent-adapter';
import { getMcpRegistryTools } from './adapters/mcp-registry-adapter';
import { buildComposioOpenAiTools } from './adapters/composio';
import type { ChatCompletionTool } from 'openai/resources';

// ── Core tool list ──────────────────────────────────────────────────────────

const DEFAULT_CORE_TOOLS = [
  'search_memory',
  'write_vault_note',
  'message_agent',
  'notify_user',
  'manage_task',
  'find_tasks',
  'bash_run',
  'fs_read',
  'fs_write',
  'browserless_fetch',
  'save_session_summary',
  'compact_context',
  'run_subtask',
  'get_subtask_result',
  'list_my_subtasks',
  'spawn_agent',
];

function getCoreToolNames(): string[] {
  const env = process.env.TOOL_MANIFEST_CORE_TOOLS?.trim();
  if (!env) return DEFAULT_CORE_TOOLS;
  return env.split(',').map(s => s.trim()).filter(Boolean);
}

export function isCoreTool(name: string): boolean {
  return getCoreToolNames().includes(name);
}

// ── Manifest cache ───────────────────────────────────────────────────────────────────────────────
// The manifest is identical across turns for the same set of tools.
// Cache it keyed by a fingerprint of sorted tool names to avoid rebuilding
// ~3000 tokens of string on every single agent turn.
const _manifestCache = new Map<string, string>();

/** Invalidate the manifest cache (e.g. after a new MCP server connects). */
export function invalidateManifestCache(): void {
  _manifestCache.clear();
}

// Maximum number of on-demand tools to list in the prompt. Beyond this limit
// agents can still mention a tool name to unlock it; this keeps the list
// from exploding as more MCP servers come online.
const MAX_ON_DEMAND_LISTED = 20;

// Description first-line truncation for the tool listing.
const TOOL_DESC_MAX_CHARS = 80;

// ── Manifest text ───────────────────────────────────────────────────────────────────────────────

export function buildToolManifest(ctx: ToolContext): string {
  // NOTE: MCP registry tools (getMcpRegistryTools) are intentionally excluded
  // from the on-demand listing — they are too numerous (37+) and add ~7K tokens.
  // They are still available for on-demand injection if the agent mentions them.
  const all = [...visibleTools(ctx), ...getMcpBackedAgentTools()];
  if (all.length === 0) return '';

  // Cache key: sorted tool names fingerprint. Rebuilds only when tool set changes.
  const cacheKey = all.map(t => t.name).sort().join(',');
  const cached = _manifestCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const coreNames = getCoreToolNames();
  const coreLines: string[] = [];
  const extraLines: string[] = [];

  for (const t of all) {
    const firstLine = t.description.split('\n')[0].slice(0, TOOL_DESC_MAX_CHARS).trim();
    const line = `- \`${t.name}\` — ${firstLine}`;
    if (coreNames.includes(t.name)) coreLines.push(line);
    else extraLines.push(line);
  }

  let out = '\n\n## Available Tools\n';
  out += 'You have access to the following tools. **Core tools** are ready to use immediately. ';
  out += 'For any other tool, mention its name in your reasoning (e.g. "I will use \\`discord_react\\`...") ';
  out += 'and the system will inject its full parameter schema on the next turn so you can call it.\n\n';

  if (coreLines.length > 0) {
    out += '### Core tools (always available)\n' + coreLines.join('\n') + '\n';
  }
  if (extraLines.length > 0) {
    const listed  = extraLines.slice(0, MAX_ON_DEMAND_LISTED);
    const omitted = extraLines.length - listed.length;
    out += '\n### On-demand tools (mention to unlock)\n' + listed.join('\n') + '\n';
    if (omitted > 0) {
      out += `_(${omitted} more available — mention the tool name to unlock its schema)_\n`;
    }
  }

  _manifestCache.set(cacheKey, out);
  return out;
}

// ── Intent detection ────────────────────────────────────────────────────────

/** Scan assistant text for mentions of non-core tool names. */
export function detectToolIntents(text: string, ctx: ToolContext): string[] {
  const all = [...visibleTools(ctx), ...getMcpBackedAgentTools(), ...getMcpRegistryTools()];
  const mentioned = new Set<string>();
  for (const t of all) {
    if (isCoreTool(t.name)) continue; // already available
    // Escape regex special chars in the tool name
    const escaped = t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escaped}\\b`, 'i');
    if (regex.test(text)) mentioned.add(t.name);
  }
  return Array.from(mentioned);
}

// ── Per-session injected-schema tracking ──────────────────────────────────

export interface InjectedToolMeta {
  /** Turn number (iteration) when the schema was last used. */
  lastUsedTurn: number;
}

export type SessionInjectedTools = Map<string, InjectedToolMeta>;

/** Global map: session key → injected-tool metadata. */
const sessionInjected = new Map<string, SessionInjectedTools>();

export function getSessionInjectedTools(sessionKey: string): SessionInjectedTools {
  if (!sessionInjected.has(sessionKey)) {
    sessionInjected.set(sessionKey, new Map());
  }
  return sessionInjected.get(sessionKey)!;
}

export function clearSessionInjectedTools(sessionKey: string): void {
  sessionInjected.delete(sessionKey);
}

/**
 * After a turn, promote detected intents into the injected set.
 * Returns the list of newly-added tool names (for logging).
 */
export function registerToolIntents(
  sessionKey: string,
  intents: string[],
  currentTurn: number,
): string[] {
  const map = getSessionInjectedTools(sessionKey);
  const added: string[] = [];
  for (const name of intents) {
    if (!map.has(name)) {
      added.push(name);
    }
    map.set(name, { lastUsedTurn: currentTurn });
  }
  return added;
}

/**
 * Remove schemas that haven't been mentioned for `staleTurns` turns.
 * Call this on compaction or periodically.
 */
export function pruneStaleInjectedSchemas(sessionKey: string, currentTurn: number, staleTurns = 3): string[] {
  const map = getSessionInjectedTools(sessionKey);
  const pruned: string[] = [];
  for (const [name, meta] of map) {
    if (currentTurn - meta.lastUsedTurn > staleTurns) {
      map.delete(name);
      pruned.push(name);
    }
  }
  if (pruned.length > 0) {
    logger.debug('Pruned stale injected tool schemas', { sessionKey, pruned, currentTurn });
  }
  return pruned;
}

// ── Tool lookup for on-demand injection ───────────────────────────────────

export function findToolForInjection(name: string, ctx: ToolContext): ToolDef | undefined {
  // Search native + MCP-backed + MCP-registry
  const all = [...visibleTools(ctx), ...getMcpBackedAgentTools(), ...getMcpRegistryTools()];
  return all.find(t => t.name === name);
}

export function getActiveToolAllowList(sessionKey: string): string[] {
  const core = getCoreToolNames();
  const injected = Array.from(getSessionInjectedTools(sessionKey).keys());
  return [...core, ...injected];
}

// ── Feature flag ───────────────────────────────────────────────────────────

export function isToolManifestEnabled(): boolean {
  return (process.env.TOOL_MANIFEST_ENABLED ?? 'true').toLowerCase() !== 'false';
}

export function isToolManifestEnabledForModel(model: string): boolean {
  if (!isToolManifestEnabled()) return false;
  // When TOOL_MANIFEST_MODELS is set, only enable for those models.
  // Otherwise enable globally (default).
  const env = process.env.TOOL_MANIFEST_MODELS?.trim();
  if (!env) return true;
  const allowed = env.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const bareModel = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  return allowed.some(a => bareModel.toLowerCase().includes(a));
}

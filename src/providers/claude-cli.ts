import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { spawn, spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { createNeuroclawMcpServer } from '../mcp/neuroclaw-mcp-server';
import { getComposioMcp, parseAgentToolkits } from '../composio/client';
import { config as appConfig } from '../config';
import { getAgentById } from '../db';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber } from '../broker/scrubber';

function resolveCliBinary(): string | undefined {
  const cmd = config.claude.cliCommand;
  if (path.isAbsolute(cmd) && fs.existsSync(cmd)) return cmd;

  const which = spawnSync('which', [cmd], { encoding: 'utf-8' });
  const found = which.stdout?.trim();
  if (found) return found;

  // Fall back to known install locations — useful when the parent process
  // was started without ~/.local/bin in PATH.
  const home = process.env.HOME ?? '';
  const candidates = [
    home && path.join(home, '.local/bin', cmd),
    home && path.join(home, '.claude/local', cmd),
    `/usr/local/bin/${cmd}`,
    `/opt/homebrew/bin/${cmd}`,
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

export interface ClaudeCliUsage {
  input_tokens?:  number;
  output_tokens?: number;
  total_cost_usd?: number;
}

export interface ClaudeCliOptions {
  prompt:        string;
  systemPrompt?: string;
  cwd?:          string;
  sessionId?:    string;
  model?:        string;
  /**
   * Maximum agentic turns. Omit or pass `null`/`undefined` for no cap (unlimited).
   * Pass an explicit number to enforce a specific ceiling.
   */
  maxTurns?:     number | null;
  /**
   * When true, the bundled Claude binary's built-in tools (Bash/Read/Write/Edit/
   * Grep/Glob) are enabled for this call. Defaults to false (text-only).
   */
  execEnabled?:  boolean;
  /**
   * The agent's id, threaded through to the in-process NeuroClaw MCP server
   * so its tool handlers know which agent is calling them.
   */
  agentId?:      string | null;
  /**
   * When true, skip mounting all MCP servers (NeuroClaw in-process, Composio,
   * and user-registered HTTP servers). Use for lightweight sub-agent calls
   * where 230+ tool definitions would overflow the API request or trigger
   * invalid_request on smaller models like Haiku.
   */
  noMcp?:        boolean;
  /**
   * Called once when the stream's terminal `result` message is observed.
   * Carries real usage and cost from the Agent SDK.
   */
  onUsage?:      (usage: ClaudeCliUsage) => void;
  /**
   * When set, point the SDK at an Anthropic-compatible gateway/endpoint (LiteLLM,
   * or a provider's own native endpoint like Kimi/MiniMax) instead of subscription
   * OAuth — lets the same loop drive any model. Sets ANTHROPIC_BASE_URL +
   * ANTHROPIC_API_KEY from this target and suppresses the Claude Code params some
   * upstreams reject. The caller resolves which target from the agent's provider.
   */
  gateway?:      { baseURL: string; apiKey: string };
}

export class ClaudeCliRateLimitError extends Error {
  constructor(message = 'Claude CLI returned 429 (rate limit)') {
    super(message);
    this.name = 'ClaudeCliRateLimitError';
  }
}

export class ClaudeCliAuthError extends Error {
  constructor(message = 'Claude CLI authentication failed') {
    super(message);
    this.name = 'ClaudeCliAuthError';
  }
}

// ── Env scrubbing ─────────────────────────────────────────────────────────────

function buildChildEnv(): Record<string, string | undefined> {
  // Strip ANTHROPIC_API_KEY so the bundled CLI uses subscription OAuth.
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  return env;
}

// Overlay the LiteLLM-gateway env onto the SDK child env. Points the bundled
// CLI at the gateway's /v1/messages with x-api-key auth, and disables the
// Claude Code features (extended-thinking effort, context-management/compaction)
// that emit params some gateway upstreams (e.g. OpenRouter) reject. Validated in
// scripts/claude-gateway-spike.ts.
function applyGatewayEnv(env: Record<string, string | undefined>, target: { baseURL: string; apiKey: string }): Record<string, string | undefined> {
  const { baseURL, apiKey } = target;
  return {
    ...env,
    ANTHROPIC_BASE_URL:                       baseURL,
    ANTHROPIC_API_KEY:                        apiKey,
    ANTHROPIC_AUTH_TOKEN:                     apiKey,
    MAX_THINKING_TOKENS:                      '0',
    DISABLE_AUTOCOMPACT:                      '1',
    DISABLE_MICROCOMPACT:                     '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Stream a single Claude completion through the local Claude CLI / Agent SDK.
 * Yields text chunks. Tool execution is owned by the caller, so we disable
 * built-in tools and pass a custom system prompt.
 */
export async function* streamClaudeCliChat(
  opts: ClaudeCliOptions,
): AsyncGenerator<string, void, void> {
  yield* runQuery(opts);
}

async function* runQuery(opts: ClaudeCliOptions): AsyncGenerator<string, void, void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), config.claude.timeoutMs);

  try {
    const cliPath = resolveCliBinary();
    const tools: string[] = opts.execEnabled
      ? ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob']
      : [];
    // In-process NeuroClaw MCP server so Claude-CLI agents can call our
    // memory / vault / agent-comms / spawn tools natively. MCP_ENABLED gates
    // this — if MCP is off, the server is omitted and the agent is text-only.
    // noMcp skips all MCP mounting (used by lightweight sub-agent calls where
    // 230+ tool definitions would overflow the request or trigger invalid_request).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mcpServers: Record<string, any> = {};
    if (!opts.noMcp && config.mcp.enabled) {
      mcpServers.neuroclaw = createNeuroclawMcpServer({ agentId: opts.agentId ?? null, sessionId: opts.sessionId ?? null });
    }
    // Composio: per-agent identity + optional toolkit allowlist. Both the
    // global API key AND the agent's composio_enabled flag must be set.
    if (!opts.noMcp && appConfig.composio.enabled && opts.agentId) {
      const agent = getAgentById(opts.agentId);
      if (agent?.composio_enabled && agent.composio_user_id) {
        try {
          const endpoint = await getComposioMcp(agent.composio_user_id, parseAgentToolkits(agent.composio_toolkits));
          mcpServers.composio = { type: 'http', url: endpoint.url, headers: endpoint.headers };
        } catch (err) {
          logger.warn('Composio session mint failed (claude-cli path)', { agentId: opts.agentId, err: (err as Error).message });
        }
      }
    }
    // User-managed MCP server registry — every enabled, ready row is mounted
    // directly as an `http` mcpServer so Claude can call its tools natively
    // (it'll surface them as mcp__<server>__<tool> automatically). The same
    // tools also appear synthesized in our unified registry, so the OpenAI
    // and HTTP-MCP runtimes can call them via NeuroClaw's tool dispatch.
    if (!opts.noMcp && config.mcp.enabled) {
      try {
        const { getEnabledServersWithTools } = await import('../mcp/mcp-registry');
        const { parseMcpHeaders } = await import('../db');
        for (const { row } of getEnabledServersWithTools()) {
          if (mcpServers[row.name]) continue;   // don't shadow neuroclaw/composio
          const headers = parseMcpHeaders(row.headers);
          mcpServers[row.name] = {
            type:    'http',
            url:     row.url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          };
        }
      } catch (err) {
        logger.warn('MCP registry load failed (claude-cli path)', { err: (err as Error).message });
      }
    }
    const hasMcpServers = Object.keys(mcpServers).length > 0;
    // Pre-approve everything we deliberately offer. This process is headless —
    // there is no interactive permission prompt and no canUseTool handler, and
    // settingSources is [] (no on-disk allow rules) — so the SDK's default
    // permission mode DENIES any tool that is "available" but not in
    // allowedTools. That silently killed Bash/Write/Edit for exec_enabled
    // agents (they were offered via `tools` but never auto-approved). Approve:
    //   - mcp__<server>__*  : every mounted MCP server's tools (dashboard/composio)
    //   - the built-in tools we enabled above (Bash/Read/Write/Edit/Grep/Glob)
    const allowedToolPatterns = [
      ...Object.keys(mcpServers).map(k => `mcp__${k}__*`),
      ...tools,
    ];
    const allowedTools = allowedToolPatterns.length > 0 ? allowedToolPatterns : undefined;
    // Inject the agent's full scoped broker secret set into the Claude Agent
    // SDK child env, and prepare a scrubber for the streamed deltas.
    const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'claude-cli', buildChildEnv());
    // Gateway mode wins last so its ANTHROPIC_* overrides any broker-injected key.
    const childEnv = opts.gateway ? applyGatewayEnv(sub.env, opts.gateway) : sub.env;
    const scrubber = createStreamScrubber(sub.resolved);
    const iter = query({
      prompt: opts.prompt,
      options: {
        cwd:                       opts.cwd ?? process.cwd(),
        systemPrompt:              opts.systemPrompt,
        model:                     opts.model,
        // Only pass maxTurns when an explicit numeric cap is requested.
        // null / undefined both mean unlimited — no option sent to the SDK.
        ...(typeof opts.maxTurns === 'number' ? { maxTurns: opts.maxTurns } : {}),
        tools,
        includePartialMessages:    true,
        env:                       childEnv,
        abortController:           abort,
        settingSources:            [],
        ...(hasMcpServers ? { mcpServers } : {}),
        ...(allowedTools ? { allowedTools } : {}),
        ...(cliPath ? { pathToClaudeCodeExecutable: cliPath } : {}),
      },
    });

    for await (const msg of iter as AsyncIterable<SDKMessage>) {
      const chunk = extractTextChunk(msg);
      if (chunk) {
        const safe = scrubber.push(chunk);
        if (safe) yield safe;
      }

      // Terminal result message — extract real usage + cost.
      if (msg.type === 'result' && opts.onUsage) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const m: any = msg;
        opts.onUsage({
          input_tokens:   m.usage?.input_tokens,
          output_tokens:  m.usage?.output_tokens,
          total_cost_usd: m.total_cost_usd,
        });
      }

      const err = detectError(msg);
      if (err) throw err;
    }
    const tail = scrubber.flush();
    if (tail) yield tail;
  } finally {
    clearTimeout(timer);
    // Abort the underlying SDK process immediately (no-op if already finished).
    // Without this, a caller that `break`s the for-await loop leaves the abort
    // timer running for the full timeoutMs before the subprocess is cancelled.
    abort.abort();
  }
}

function extractTextChunk(msg: SDKMessage): string | null {
  if (msg.type === 'stream_event') {
    const ev = msg.event;
    if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
      return ev.delta.text;
    }
  }
  return null;
}

function detectError(msg: SDKMessage): Error | null {
  if (msg.type === 'assistant' && msg.error) {
    if (msg.error === 'rate_limit')           return new ClaudeCliRateLimitError();
    if (msg.error === 'authentication_failed') return new ClaudeCliAuthError();
    return new Error(`Claude CLI error: ${msg.error}`);
  }
  if (msg.type === 'result' && msg.subtype && msg.subtype !== 'success') {
    return new Error(`Claude CLI ended with subtype=${msg.subtype}`);
  }
  return null;
}

// ── Subprocess fallback ───────────────────────────────────────────────────────
// Used by the diagnostics command and as a sanity probe.

export interface CliProbeResult {
  ok:         boolean;
  binaryPath: string | null;
  version:    string | null;
  error:      string | null;
}

export async function probeClaudeCli(): Promise<CliProbeResult> {
  return new Promise(resolve => {
    const cmd = resolveCliBinary() ?? config.claude.cliCommand;
    const child = spawn(cmd, ['--version'], { env: buildChildEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => {
      resolve({ ok: false, binaryPath: null, version: null, error: err.message });
    });
    child.on('close', code => {
      if (code === 0) {
        resolve({ ok: true, binaryPath: cmd, version: stdout.trim(), error: null });
      } else {
        resolve({ ok: false, binaryPath: cmd, version: null, error: stderr.trim() || `exit ${code}` });
      }
    });
  });
}

export function fetchClaudeCliModels(): string[] {
  const cmd = resolveCliBinary() ?? config.claude.cliCommand;
  const result = spawnSync(cmd, ['--print', '/model'], {
    encoding: 'utf-8',
    timeout: 10_000,
    env: buildChildEnv(),
  });
  if (result.error || result.status !== 0) return [];
  const text = (result.stdout ?? '').trim();
  // Extract all claude model IDs from the output text
  const matches = text.match(/claude-[a-z]+-\d[\w.-]*/gi) ?? [];
  return [...new Set(matches)];
}

export function logClaudeCliInfo(): void {
  logger.info('Claude backend: claude-cli', {
    cliCommand: config.claude.cliCommand,
    maxTurns:   'unlimited',
    timeoutMs:  config.claude.timeoutMs,
  });
}

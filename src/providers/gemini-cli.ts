// Gemini CLI provider (Google account auth via the local `gemini` binary).
//
// Uses Gemini CLI headless mode with stream-json output. This mirrors the
// Codex CLI subprocess path: build per-turn MCP config, spawn the binary,
// parse JSONL events, and yield assistant text chunks.

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getAgentById } from '../db';
import { getComposioMcp, parseAgentToolkits } from '../composio/client';
import { ensureGeminiMcpRegistered, syncComposioInGeminiConfig } from '../system/gemini-config-writer';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber, scrubOutput } from '../broker/scrubber';

export class GeminiCliAuthError extends Error {
  constructor(message = 'gemini login required (run `gemini` to authenticate)') {
    super(message);
    this.name = 'GeminiCliAuthError';
  }
}

export class GeminiCliRateLimitError extends Error {
  constructor(message = 'gemini rate limit') {
    super(message);
    this.name = 'GeminiCliRateLimitError';
  }
}

export interface GeminiCliUsage {
  input_tokens?:  number;
  output_tokens?: number;
}

export interface GeminiCliOptions {
  prompt:        string;
  systemPrompt?: string;
  cwd?:          string;
  model?:        string;
  agentId?:      string | null;
  sessionId?:    string | null;
  runId?:        string | null;
  onUsage?:      (u: GeminiCliUsage) => void;
  onToolActivity?: (toolName: string, phase: 'start' | 'done', status?: string) => void | Promise<void>;
}

let inflight = 0;
const queue: Array<() => void> = [];

async function acquire(): Promise<void> {
  const limit = Math.max(1, config.gemini.concurrencyLimit);
  if (inflight < limit) { inflight++; return; }
  await new Promise<void>(resolve => queue.push(resolve));
  inflight++;
}

function release(): void {
  inflight--;
  const next = queue.shift();
  if (next) next();
}

export function getGeminiCliQueueLength(): number {
  return queue.length;
}

function resolveCliBinary(): string | undefined {
  const cmd = config.gemini.cliCommand;
  if (path.isAbsolute(cmd) && fs.existsSync(cmd)) return cmd;
  const which = spawnSync('which', [cmd], { encoding: 'utf-8' });
  const found = which.stdout?.trim();
  if (found) return found;
  const home = process.env.HOME ?? '';
  const candidates = [
    home && path.join(home, '.local/bin', cmd),
    `/usr/local/bin/${cmd}`,
    `/opt/homebrew/bin/${cmd}`,
  ].filter(Boolean) as string[];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return undefined;
}

export interface GeminiProbeResult {
  ok:         boolean;
  binaryPath: string | null;
  version:    string | null;
  error?:     string;
}

export async function probeGeminiCli(): Promise<GeminiProbeResult> {
  return new Promise(resolve => {
    const cmd = resolveCliBinary();
    if (!cmd) return resolve({ ok: false, binaryPath: null, version: null, error: 'gemini binary not found' });
    const child = spawn(cmd, ['--version']);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => resolve({ ok: false, binaryPath: cmd, version: null, error: err.message }));
    child.on('close', code => {
      if (code !== 0) return resolve({ ok: false, binaryPath: cmd, version: null, error: stderr.trim() || `exit ${code}` });
      resolve({ ok: true, binaryPath: cmd, version: stdout.trim() });
    });
  });
}

export async function* streamGeminiCliChat(opts: GeminiCliOptions): AsyncGenerator<string, void, void> {
  await acquire();
  try {
    yield* runQuery(opts);
  } finally {
    release();
  }
}

async function* runQuery(opts: GeminiCliOptions): AsyncGenerator<string, void, void> {
  const cmd = resolveCliBinary();
  if (!cmd) { yield `[gemini binary not found at '${config.gemini.cliCommand}']`; return; }

  if (config.mcp.enabled) {
    const headers: Record<string, string> = {
      // Required: NeuroClaw's MCP endpoint is auth-gated. Without this the
      // Gemini CLI subprocess gets 401 on every MCP request and its MCP client
      // connection resets (the socket is destroyed by the error handler), which
      // can cause Gemini CLI to exit non-zero and the chat to fail entirely.
      'x-dashboard-token': config.dashboard.token,
    };
    if (opts.agentId)   headers['x-neuroclaw-agent-id'] = opts.agentId;
    if (opts.sessionId) headers['x-neuroclaw-session-id'] = opts.sessionId;
    if (opts.runId)     headers['x-neuroclaw-run-id'] = opts.runId;
    try {
      await ensureGeminiMcpRegistered({
        url: `http://127.0.0.1:${config.dashboard.port}/mcp`,
        headers,
      });
    } catch (err) {
      logger.warn('Gemini MCP registration failed before spawn', { agentId: opts.agentId, err: (err as Error).message });
    }
  }

  if (config.composio.enabled && opts.agentId) {
    const agent = getAgentById(opts.agentId);
    if (agent?.composio_enabled && agent.composio_user_id) {
      try {
        const endpoint = await getComposioMcp(agent.composio_user_id, parseAgentToolkits(agent.composio_toolkits));
        syncComposioInGeminiConfig({ url: endpoint.url, headers: endpoint.headers });
      } catch (err) {
        logger.warn('Composio session mint failed (gemini-cli path)', { agentId: opts.agentId, err: (err as Error).message });
        syncComposioInGeminiConfig(null);
      }
    } else {
      syncComposioInGeminiConfig(null);
    }
  }

  const args = [
    '--prompt',
    '',
    '--output-format',
    'stream-json',
    '--skip-trust',
    '--yolo',   // headless: auto-approve tool calls — prevents approval prompts hanging the subprocess
  ];
  if (opts.model) args.push('--model', opts.model);

  const fullPrompt = opts.systemPrompt
    ? `[SYSTEM]\n${opts.systemPrompt}\n[/SYSTEM]\n\n${opts.prompt}`
    : opts.prompt;

  // Inject the agent's full scoped broker secret set into the gemini subprocess
  // env, and prepare a scrubber to redact those values from streamed output.
  const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'gemini-cli', process.env);
  const scrubber = createStreamScrubber(sub.resolved);
  const child: ChildProcess = spawn(cmd, args, { cwd: opts.cwd ?? process.cwd(), env: sub.env });
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, config.gemini.timeoutMs);

  let buf = '';
  let stderrAccum = '';
  let textEmitted = false;
  let finalResponse = '';
  let stdoutErrorEvent: unknown = null;
  let lastEvent: string | null = null;

  // Must attach error handlers BEFORE writing — if the child exits early the
  // stdin pipe gets EPIPE and stderr may emit errors. Without listeners these
  // become uncaught exceptions that crash the server.
  child.stdin?.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EPIPE') stderrAccum += `stdin_err: ${e.message}\n`;
  });
  child.stderr?.on('error', (e: Error) => { stderrAccum += `stderr_err: ${e.message}\n`; });
  child.stderr?.on('data', d => { stderrAccum += d.toString('utf8'); });

  child.stdin?.write(fullPrompt);
  child.stdin?.end();

  try {
    for await (const chunkBuf of child.stdout!) {
      buf += chunkBuf.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let evt: any;
        try { evt = JSON.parse(line); } catch {
          stderrAccum += '[stdout-nonjson] ' + line + '\n';
          continue;
        }
        if (evt?.type) lastEvent = evt.type;

        // Only yield assistant message content, not user messages or tool events
        if (evt.type === 'message' && evt.role === 'assistant') {
          const chunk = extractText(evt);
          if (chunk) {
            textEmitted = true;
            const safe = scrubber.push(chunk);
            if (safe) yield safe;
          }
        } else if (evt.type === 'result') {
          const chunk = extractText(evt);
          if (chunk) finalResponse = chunk;
          const usage = extractUsage(evt);
          if (usage && opts.onUsage) opts.onUsage(usage);
        } else if (evt.type === 'tool_use') {
          if (opts.onToolActivity && typeof evt.tool_name === 'string') {
            try { await opts.onToolActivity(evt.tool_name, 'start'); } catch { /* stream gone */ }
          }
        } else if (evt.type === 'tool_result') {
          if (opts.onToolActivity && typeof evt.tool_id === 'string') {
            try { await opts.onToolActivity(evt.tool_id, 'done', String(evt.status ?? 'success')); } catch { /* stream gone */ }
          }
        } else if (evt.type === 'error') {
          stdoutErrorEvent = evt;
        }
      }
    }

    if (buf.trim()) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const evt: any = JSON.parse(buf.trim());
        if (evt.type === 'message' && evt.role === 'assistant') {
          const chunk = extractText(evt);
          if (chunk) {
            textEmitted = true;
            const safe = scrubber.push(chunk);
            if (safe) yield safe;
          }
        } else if (evt.type === 'result') {
          const chunk = extractText(evt);
          if (chunk) finalResponse = chunk;
        }
        const usage = extractUsage(evt);
        if (usage && opts.onUsage) opts.onUsage(usage);
      } catch {
        stderrAccum += '[stdout-nonjson] ' + buf.trim() + '\n';
      }
    }

    await new Promise<void>(resolve => child.on('close', () => resolve()));
    if (child.exitCode !== 0 && child.exitCode !== null) {
      const rawCombined = [stderrAccum.trim(), extractMessage(stdoutErrorEvent), lastEvent ? `(last event: ${lastEvent})` : '']
        .filter(Boolean)
        .join(' | ');
      // Scrub broker secret values out of the error text before it is thrown
      // or logged — gemini stderr/error events can echo an injected value.
      const combined = scrubOutput(rawCombined, sub.resolved).scrubbed;
      const summary = combined || '(no stderr or error event)';
      logger.error('gemini headless exited non-zero', { exitCode: child.exitCode, error: combined.slice(0, 1000), lastEvent, model: opts.model });
      if (/auth|login|credentials|oauth|api key/i.test(combined)) throw new GeminiCliAuthError(summary.slice(0, 400));
      if (/rate.?limit|429|quota/i.test(combined))                throw new GeminiCliRateLimitError(summary.slice(0, 400));
      throw new Error(`gemini failed (${child.exitCode}): ${summary.slice(0, 800)}`);
    }

    if (!textEmitted && finalResponse) {
      const safe = scrubber.push(finalResponse);
      if (safe) yield safe;
    }
    const tail = scrubber.flush();
    if (tail) yield tail;
  } finally {
    clearTimeout(timer);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractText(evt: any): string {
  if (!evt) return '';
  if (typeof evt.response === 'string') return evt.response;
  if (typeof evt.text === 'string') return evt.text;
  if (typeof evt.delta === 'string') return evt.delta;
  if (typeof evt.chunk === 'string') return evt.chunk;
  if (typeof evt.content === 'string') return evt.content;
  if (typeof evt.message?.content === 'string') return evt.message.content;
  if (Array.isArray(evt.message?.content)) {
    return evt.message.content
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((part: any) => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')
      .join('');
  }
  return '';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractUsage(evt: any): GeminiCliUsage | null {
  const stats = evt?.stats ?? evt?.usage ?? evt?.result?.stats;
  if (!stats || typeof stats !== 'object') return null;
  return {
    input_tokens:  firstNumber(stats.input_tokens, stats.inputTokens, stats.prompt_tokens, stats.promptTokenCount),
    output_tokens: firstNumber(stats.output_tokens, stats.outputTokens, stats.completion_tokens, stats.candidatesTokenCount),
  };
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const v of values) if (typeof v === 'number') return v;
  return undefined;
}

function extractMessage(evt: unknown): string {
  if (!evt) return '';
  if (typeof evt === 'string') return evt;
  if (typeof evt !== 'object') return String(evt);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e = evt as any;
  return extractMessage(e.message ?? e.error ?? e.reason ?? e.details ?? JSON.stringify(e).slice(0, 400));
}

export function logGeminiCliInfo(): void {
  logger.info('Gemini backend: gemini-cli', {
    cliCommand:       config.gemini.cliCommand,
    model:            config.gemini.model,
    timeoutMs:        config.gemini.timeoutMs,
    concurrencyLimit: config.gemini.concurrencyLimit,
  });
}

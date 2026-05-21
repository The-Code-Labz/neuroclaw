// Kimi CLI provider (local binary auth via `kimi` CLI).
//
// Mirrors src/providers/codex-cli.ts in shape: spawns the binary, parses its
// streamed output, yields text chunks. Kimi emits JSONL events on stdout
// when run with `--json`.

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getAgentById } from '../db';
import { getComposioMcp, parseAgentToolkits } from '../composio/client';
import { ensureKimiMcpRegistered, syncComposioInKimiConfig } from '../system/kimi-config-writer';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber, scrubOutput } from '../broker/scrubber';

export class KimiCliAuthError    extends Error { constructor(m='kimi login required') { super(m); this.name='KimiCliAuthError'; } }
export class KimiCliRateLimitError extends Error { constructor(m='kimi rate limit') { super(m); this.name='KimiCliRateLimitError'; } }

export interface KimiCliUsage {
  input_tokens?:   number;
  output_tokens?:  number;
}

export interface KimiCliOptions {
  prompt:        string;
  systemPrompt?: string;
  cwd?:          string;
  model?:        string;
  agentId?:      string | null;
  sessionId?:    string | null;
  runId?:        string | null;
  onUsage?:      (u: KimiCliUsage) => void;
}

// ── Concurrency gate ───────────────────────────────────────────────────────

let inflight = 0;
const queue: Array<() => void> = [];

async function acquire(): Promise<void> {
  const limit = Math.max(1, config.kimi.concurrencyLimit);
  if (inflight < limit) { inflight++; return; }
  await new Promise<void>(resolve => queue.push(resolve));
  inflight++;
}
function release(): void {
  inflight--;
  const next = queue.shift();
  if (next) next();
}

export function getKimiCliQueueLength(): number { return queue.length; }

// ── Binary resolution ──────────────────────────────────────────────────────

function resolveCliBinary(): string | undefined {
  const cmd = config.kimi.cliCommand;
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

// ── Probe ──────────────────────────────────────────────────────────────────

export interface KimiProbeResult {
  ok:         boolean;
  binaryPath: string | null;
  version:    string | null;
  error?:     string;
}

export async function probeKimiCli(): Promise<KimiProbeResult> {
  return new Promise(resolve => {
    const cmd = resolveCliBinary();
    if (!cmd) return resolve({ ok: false, binaryPath: null, version: null, error: 'kimi binary not found' });
    const child = spawn(cmd, ['--version']);
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => resolve({ ok: false, binaryPath: cmd, version: null, error: err.message }));
    child.on('close', code => {
      if (code !== 0) return resolve({ ok: false, binaryPath: cmd, version: null, error: stderr.trim() || `exit ${code}` });
      resolve({ ok: true, binaryPath: cmd, version: stdout.trim() });
    });
  });
}

// ── Stream chat ──────────────────────────────────────────────────────────────

export async function* streamKimiCliChat(opts: KimiCliOptions): AsyncGenerator<string, void, void> {
  await acquire();
  try {
    yield* runQuery(opts);
  } finally {
    release();
  }
}

async function* runQuery(opts: KimiCliOptions): AsyncGenerator<string, void, void> {
  const cmd = resolveCliBinary();
  if (!cmd) { yield `[kimi binary not found at '${config.kimi.cliCommand}']`; return; }

  // NeuroClaw MCP registration
  if (config.mcp.enabled) {
    const headers: Record<string, string> = {};
    if (opts.agentId)   headers['x-neuroclaw-agent-id'] = opts.agentId;
    if (opts.sessionId) headers['x-neuroclaw-session-id'] = opts.sessionId;
    if (opts.runId)     headers['x-neuroclaw-run-id'] = opts.runId;
    try {
      await ensureKimiMcpRegistered({
        url: `http://127.0.0.1:${config.dashboard.port}/mcp`,
        headers,
      });
    } catch (err) {
      logger.warn('Kimi MCP registration failed before spawn', { agentId: opts.agentId, err: (err as Error).message });
    }
  }

  if (config.composio.enabled && opts.agentId) {
    const agent = getAgentById(opts.agentId);
    if (agent?.composio_enabled && agent.composio_user_id) {
      try {
        const endpoint = await getComposioMcp(agent.composio_user_id, parseAgentToolkits(agent.composio_toolkits));
        syncComposioInKimiConfig({ url: endpoint.url, headers: endpoint.headers });
      } catch (err) {
        logger.warn('Composio session mint failed (kimi-cli path)', { agentId: opts.agentId, err: (err as Error).message });
        syncComposioInKimiConfig(null);
      }
    } else {
      syncComposioInKimiConfig(null);
    }
  }

  const args = [
    'run',
    '--json',
  ];
  if (opts.model) args.push('--model', opts.model);
  if (opts.cwd)   args.push('--cwd', opts.cwd);

  const fullPrompt = opts.systemPrompt
    ? `[SYSTEM]\n${opts.systemPrompt}\n[/SYSTEM]\n\n${opts.prompt}`
    : opts.prompt;

  // Pass via stdin
  args.push('-');

  const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'kimi-cli', process.env);
  const scrubber = createStreamScrubber(sub.resolved);
  const child: ChildProcess = spawn(cmd, args, { env: sub.env });
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, config.kimi.timeoutMs);

  child.stdin?.write(fullPrompt);
  child.stdin?.end();

  let buf = '';
  const stdout = child.stdout!;
  const stderr = child.stderr!;
  let stderrAccum = '';
  let stdoutErrorEvent: { type?: string; message?: string; error?: string } | null = null;
  let lastEvent: string | null = null;
  stderr.on('data', d => { stderrAccum += d.toString('utf8'); });

  try {
    for await (const chunkBuf of stdout) {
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

        if (evt.type === 'output' && typeof evt.text === 'string' && evt.text) {
          const safe = scrubber.push(evt.text);
          if (safe) yield safe;
        } else if (evt.type === 'usage' && opts.onUsage) {
          opts.onUsage({
            input_tokens:  evt.input_tokens,
            output_tokens: evt.output_tokens,
          });
        } else if (evt.type === 'error') {
          stdoutErrorEvent = evt;
        }
      }
    }

    const tail = scrubber.flush();
    if (tail) yield tail;

    await new Promise<void>(resolve => child.on('close', () => resolve()));
    if (child.exitCode !== 0 && child.exitCode !== null) {
      const rawCombined = [stderrAccum.trim(), stdoutErrorEvent ? extractMessage(stdoutErrorEvent) : '', lastEvent ? `(last event: ${lastEvent})` : '']
        .filter(Boolean)
        .join(' | ');
      const combined = scrubOutput(rawCombined, sub.resolved).scrubbed;
      const summary = combined || '(no stderr or error event; check ~/.kimi logs)';
      logger.error('kimi run exited non-zero', { exitCode: child.exitCode, error: combined.slice(0, 1000), lastEvent, model: opts.model });
      if (/auth|login|credentials|expired/i.test(combined)) throw new KimiCliAuthError(summary.slice(0, 400));
      if (/rate.?limit|429|quota/i.test(combined))           throw new KimiCliRateLimitError(summary.slice(0, 400));
      throw new Error(`kimi run failed (${child.exitCode}): ${summary.slice(0, 800)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

function extractMessage(evt: unknown): string {
  if (!evt) return '';
  if (typeof evt === 'string') return evt;
  if (typeof evt !== 'object') return String(evt);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e = evt as any;
  return e.message ?? e.error ?? JSON.stringify(e).slice(0, 400);
}

export function logKimiCliInfo(): void {
  logger.info('Kimi backend: kimi-cli', {
    cliCommand:       config.kimi.cliCommand,
    timeoutMs:        config.kimi.timeoutMs,
    concurrencyLimit: config.kimi.concurrencyLimit,
  });
}

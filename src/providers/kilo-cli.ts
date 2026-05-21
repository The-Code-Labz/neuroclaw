// Kilo CLI provider (local binary auth via `kilo` CLI).
//
// Mirrors src/providers/codex-cli.ts in shape: spawns the binary, parses its
// streamed output, yields text chunks. Kilo emits JSONL events on stdout
// when run with `--json`.

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getAgentById } from '../db';
import { getComposioMcp, parseAgentToolkits } from '../composio/client';
import { ensureKiloMcpRegistered, syncComposioInKiloConfig } from '../system/kilo-config-writer';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber, scrubOutput } from '../broker/scrubber';

export class KiloCliAuthError    extends Error { constructor(m='kilo login required') { super(m); this.name='KiloCliAuthError'; } }
export class KiloCliRateLimitError extends Error { constructor(m='kilo rate limit') { super(m); this.name='KiloCliRateLimitError'; } }

export interface KiloCliUsage {
  input_tokens?:   number;
  output_tokens?:  number;
}

export interface KiloCliOptions {
  prompt:        string;
  systemPrompt?: string;
  cwd?:          string;
  model?:        string;
  agentId?:      string | null;
  sessionId?:    string | null;
  runId?:        string | null;
  onUsage?:      (u: KiloCliUsage) => void;
}

// ── Concurrency gate ───────────────────────────────────────────────────────

let inflight = 0;
const queue: Array<() => void> = [];

async function acquire(): Promise<void> {
  const limit = Math.max(1, config.kilo.concurrencyLimit);
  if (inflight < limit) { inflight++; return; }
  await new Promise<void>(resolve => queue.push(resolve));
  inflight++;
}
function release(): void {
  inflight--;
  const next = queue.shift();
  if (next) next();
}

export function getKiloCliQueueLength(): number { return queue.length; }

// ── Binary resolution ──────────────────────────────────────────────────────

function resolveCliBinary(): string | undefined {
  const cmd = config.kilo.cliCommand;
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

export interface KiloProbeResult {
  ok:         boolean;
  binaryPath: string | null;
  version:    string | null;
  error?:     string;
}

export async function probeKiloCli(): Promise<KiloProbeResult> {
  return new Promise(resolve => {
    const cmd = resolveCliBinary();
    if (!cmd) return resolve({ ok: false, binaryPath: null, version: null, error: 'kilo binary not found' });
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

export async function* streamKiloCliChat(opts: KiloCliOptions): AsyncGenerator<string, void, void> {
  await acquire();
  try {
    yield* runQuery(opts);
  } finally {
    release();
  }
}

async function* runQuery(opts: KiloCliOptions): AsyncGenerator<string, void, void> {
  const cmd = resolveCliBinary();
  if (!cmd) { yield `[kilo binary not found at '${config.kilo.cliCommand}']`; return; }

  // NeuroClaw MCP registration
  if (config.mcp.enabled) {
    const headers: Record<string, string> = {};
    if (opts.agentId)   headers['x-neuroclaw-agent-id'] = opts.agentId;
    if (opts.sessionId) headers['x-neuroclaw-session-id'] = opts.sessionId;
    if (opts.runId)     headers['x-neuroclaw-run-id'] = opts.runId;
    try {
      await ensureKiloMcpRegistered({
        url: `http://127.0.0.1:${config.dashboard.port}/mcp`,
        headers,
      });
    } catch (err) {
      logger.warn('Kilo MCP registration failed before spawn', { agentId: opts.agentId, err: (err as Error).message });
    }
  }

  if (config.composio.enabled && opts.agentId) {
    const agent = getAgentById(opts.agentId);
    if (agent?.composio_enabled && agent.composio_user_id) {
      try {
        const endpoint = await getComposioMcp(agent.composio_user_id, parseAgentToolkits(agent.composio_toolkits));
        syncComposioInKiloConfig({ url: endpoint.url, headers: endpoint.headers });
      } catch (err) {
        logger.warn('Composio session mint failed (kilo-cli path)', { agentId: opts.agentId, err: (err as Error).message });
        syncComposioInKiloConfig(null);
      }
    } else {
      syncComposioInKiloConfig(null);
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

  const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'kilo-cli', process.env);
  const scrubber = createStreamScrubber(sub.resolved);
  const child: ChildProcess = spawn(cmd, args, { env: sub.env });
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, config.kilo.timeoutMs);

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
      const summary = combined || '(no stderr or error event; check ~/.kilo logs)';
      logger.error('kilo run exited non-zero', { exitCode: child.exitCode, error: combined.slice(0, 1000), lastEvent, model: opts.model });
      if (/auth|login|credentials|expired/i.test(combined)) throw new KiloCliAuthError(summary.slice(0, 400));
      if (/rate.?limit|429|quota/i.test(combined))           throw new KiloCliRateLimitError(summary.slice(0, 400));
      throw new Error(`kilo run failed (${child.exitCode}): ${summary.slice(0, 800)}`);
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

export function logKiloCliInfo(): void {
  logger.info('Kilo backend: kilo-cli', {
    cliCommand:       config.kilo.cliCommand,
    timeoutMs:        config.kilo.timeoutMs,
    concurrencyLimit: config.kilo.concurrencyLimit,
  });
}

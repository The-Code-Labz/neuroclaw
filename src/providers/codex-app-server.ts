// Codex `app-server` provider (subscription auth via the local `codex` binary).
//
// Unlike codex-cli.ts (which spawns `codex exec --json` per message — text-only,
// cold-start, no in-process tools), this drives a single persistent
// `codex app-server` JSON-RPC 2.0 server over stdio. Codex agents get full
// NeuroClaw tool access via `dynamicTools` (registered on thread/start) +
// `item/tool/call` server-initiated callbacks, true token streaming via
// `item/agentMessage/delta`, and session continuity via a persistent threadId.
//
// Spec: docs/specs/codex-app-server-spec.md. Protocol shapes verified against
// codex 0.136.0 via `codex app-server generate-ts`.
//
// Tool building + dispatch deliberately reuse the OpenAI adapter
// (buildOpenAiTools / dispatchOpenAiTool) so the dynamicTools schemas are the
// SAME zod-4-correct JSON Schemas the OpenAI Agents backbone and HTTP-MCP server
// emit (z.toJSONSchema + stripSchemaMeta), and so meta-tools (search_tools /
// get_tool_schema / call_tool), gating, and sub-agent lockdown all work. The
// spec's hand-rolled findTool dispatcher predated the zod-4 migration and would
// have produced empty schemas — not used.

import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber } from '../broker/scrubber';
import { buildOpenAiTools, dispatchOpenAiTool } from '../tools/adapters/openai';
import type { ToolContext } from '../tools/context';
import type { CodexCliUsage } from './codex-cli';

// ── Error types ───────────────────────────────────────────────────────────
export class CodexAppServerAuthError      extends Error { constructor(m = 'codex login required (run `codex login`)') { super(m); this.name = 'CodexAppServerAuthError'; } }
export class CodexAppServerRateLimitError extends Error { constructor(m = 'codex rate limit')                          { super(m); this.name = 'CodexAppServerRateLimitError'; } }
export class CodexAppServerCrashError     extends Error { constructor(m = 'codex app-server exited unexpectedly')      { super(m); this.name = 'CodexAppServerCrashError'; } }

// ── Protocol shapes (subset, from `codex app-server generate-ts`) ───────────
interface DynamicToolSpec { namespace?: string; name: string; description: string; inputSchema: unknown; deferLoading?: boolean; }
interface DynamicToolCallParams { threadId: string; turnId: string; callId: string; namespace: string | null; tool: string; arguments: unknown; }
interface DynamicToolCallResponse { contentItems: Array<{ type: 'inputText'; text: string }>; success: boolean; }
interface AgentMessageDeltaNotification { threadId: string; turnId: string; itemId: string; delta: string; }
interface TokenUsageBreakdown { totalTokens: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number; }
interface ThreadTokenUsageUpdatedNotification { threadId: string; turnId: string; tokenUsage: { total: TokenUsageBreakdown; last: TokenUsageBreakdown; modelContextWindow: number | null }; }

// ── JSON-RPC transport ──────────────────────────────────────────────────────
type ServerRequestHandler = (params: unknown, id: number | string) => Promise<unknown>;

class CodexAppServerProcess {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private buf = '';
  private initialized = false;
  private pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private handlers = new Map<string, ServerRequestHandler>();      // one handler per method (Map.set semantics)
  private emitter = new EventEmitter();

  constructor() { this.emitter.setMaxListeners(0); }

  isRunning(): boolean { return this.proc !== null && !this.proc.killed && this.proc.exitCode === null; }

  async start(env: Record<string, string | undefined>): Promise<void> {
    if (this.isRunning()) return;
    const cmd = config.codex.cliCommand;
    const proc = spawn(cmd, ['app-server'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.buf = '';
    this.initialized = false;

    proc.stdout!.setEncoding('utf-8');
    proc.stdout!.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr!.setEncoding('utf-8');
    proc.stderr!.on('data', (d: string) => { const s = d.trim(); if (s) logger.debug('codex app-server stderr', { line: s.slice(0, 400) }); });

    proc.on('exit', (code, signal) => this.onExit(code, signal));
    proc.on('error', (err) => { logger.error('codex app-server spawn error', { err: err.message }); this.onExit(null, null); });

    // Required handshake before any thread/start. `experimentalApi: true` is
    // mandatory to use `dynamicTools` on thread/start (the server rejects it
    // otherwise: "thread/start.dynamicTools requires experimentalApi capability").
    await this.request('initialize', {
      clientInfo: { name: 'neuroclaw', title: 'NeuroClaw', version: '1.0.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.initialized = true;
    logger.info('codex app-server: started + initialized', { cmd });
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    const proc = this.proc;
    if (!proc || !proc.stdin) throw new CodexAppServerCrashError('codex app-server not running');
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try { proc.stdin!.write(JSON.stringify(payload) + '\n'); }
      catch (e) { this.pending.delete(id); reject(e as Error); }
    });
  }

  onServerRequest(method: string, handler: ServerRequestHandler): void { this.handlers.set(method, handler); }
  on(event: string, listener: (...args: unknown[]) => void): void   { this.emitter.on(event, listener); }
  once(event: string, listener: (...args: unknown[]) => void): void { this.emitter.once(event, listener); }
  off(event: string, listener: (...args: unknown[]) => void): void  { this.emitter.off(event, listener); }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let msg: any;
    try { msg = JSON.parse(line); } catch { logger.warn('codex app-server: non-JSON line', { line: line.slice(0, 200) }); return; }

    // Response to one of our requests.
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(this.toError(msg.error));
      else p.resolve(msg.result);
      return;
    }

    // Server-initiated request (has id + method): dispatch to a handler, write the response.
    if (msg.id !== undefined && msg.method) {
      const handler = this.handlers.get(msg.method);
      if (!handler) {
        this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `No handler for ${msg.method}` } });
        return;
      }
      handler(msg.params, msg.id)
        .then((result) => this.write({ jsonrpc: '2.0', id: msg.id, result }))
        .catch((err: Error) => this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: err.message } }));
      return;
    }

    // Notification (method, no id) — emit namespaced by threadId where present.
    if (msg.method) {
      const tid = msg.params?.threadId;
      const suffix = tid ? `:${tid}` : '';
      this.emitter.emit(`${msg.method}${suffix}`, msg.params);
    }
  }

  private write(msg: object): void {
    try { this.proc?.stdin?.write(JSON.stringify(msg) + '\n'); }
    catch (e) { logger.warn('codex app-server: write failed', { err: (e as Error).message }); }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private toError(err: any): Error {
    const m = typeof err?.message === 'string' ? err.message : JSON.stringify(err);
    if (/unauthor|login|401/i.test(m)) return new CodexAppServerAuthError(m);
    if (/rate.?limit|quota|429/i.test(m)) return new CodexAppServerRateLimitError(m);
    return new Error(m);
  }

  private onExit(code: number | null, signal: string | null): void {
    logger.warn('codex app-server: exited', { code, signal });
    const err = new CodexAppServerCrashError(`codex app-server exited (code=${code}, signal=${signal})`);
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
    this.emitter.emit('process_exit', err);
    this.proc = null;
    this.initialized = false;
    // Threads + the dispatch handler die with the process — reset shared state.
    sessionThreads.clear();
    _toolDispatchRegistered = false;
  }

  async stop(): Promise<void> {
    if (this.proc) { try { this.proc.kill(); } catch { /* ignore */ } this.proc = null; }
  }
}

// ── Module state ──────────────────────────────────────────────────────────
let _instance: CodexAppServerProcess | null = null;
const sessionThreads = new Map<string, string>();   // sessionId → threadId
let _toolDispatchRegistered = false;

function getProcess(): CodexAppServerProcess {
  if (!_instance) _instance = new CodexAppServerProcess();
  return _instance;
}

// Strip OPENAI_API_KEY so Codex uses ~/.codex/auth.json subscription tokens.
// NOTE: the process is a singleton shared across all Codex agents, so per-agent
// broker secrets are NOT injected into its shell environment (that would leak
// one agent's secrets into another's turn). NeuroClaw tools invoked via
// item/tool/call still get the correct per-agent ToolContext (and thus their own
// broker-backed behavior); only Codex's own sandboxed shell is shared-env.
function buildChildEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  return env;
}

// ── Dynamic tools ───────────────────────────────────────────────────────────
function buildDynamicTools(ctx: ToolContext): DynamicToolSpec[] {
  // Reuse the canonical OpenAI tool list: core tools + the 3 meta-tools, with
  // zod-4-correct JSON Schemas. (Spec Section 3's zodToJsonSchema(.schema) path
  // is dead under zod 4 — buildOpenAiTools is the live, correct source.)
  return buildOpenAiTools(ctx).map((t) => ({
    name:        t.function.name,
    description: t.function.description ?? '',
    inputSchema: t.function.parameters ?? { type: 'object', properties: {} },
  }));
}

// ── Tool dispatcher (registered once per process lifetime) ──────────────────
function registerToolDispatch(proc: CodexAppServerProcess, ctx: ToolContext): void {
  if (_toolDispatchRegistered) return;
  _toolDispatchRegistered = true;

  proc.onServerRequest('item/tool/call', async (raw: unknown): Promise<DynamicToolCallResponse> => {
    const params = raw as DynamicToolCallParams;
    logger.debug('codex app-server: item/tool/call', { tool: params.tool, agentId: ctx.agentId });
    try {
      // dispatchOpenAiTool handles meta-tools, registry lookup, gating, and the
      // sub-agent lockdown — and returns a JSON string result. The ctx is captured
      // from the call that started the process (per spec; tool dispatch needs the
      // originating agent/session context).
      const argsStr = JSON.stringify(params.arguments ?? {});
      const result = await dispatchOpenAiTool(params.tool, argsStr, ctx);
      return { success: true, contentItems: [{ type: 'inputText', text: result }] };
    } catch (err) {
      return { success: false, contentItems: [{ type: 'inputText', text: (err as Error).message }] };
    }
  });

  // Token refresh: read ~/.codex/auth.json and map to ChatgptAuthTokensRefreshResponse.
  proc.onServerRequest('account/chatgptAuthTokens/refresh', async () => {
    const authFile = path.join(process.env.HOME ?? '', '.codex', 'auth.json');
    const auth = JSON.parse(fs.readFileSync(authFile, 'utf-8'));
    const tokens = (auth.tokens ?? {}) as { accessToken?: string; chatgptAccountId?: string; chatgptPlanType?: string | null };
    return {
      accessToken:      tokens.accessToken      ?? '',
      chatgptAccountId: tokens.chatgptAccountId ?? '',
      chatgptPlanType:  tokens.chatgptPlanType  ?? null,
    };
  });

  // Approval prompts: auto-approve (we set approvalPolicy:'never', but handle residuals).
  for (const method of [
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/permissions/requestApproval',
    'applyPatchApproval',
    'execCommandApproval',
  ]) {
    proc.onServerRequest(method, async () => ({ approved: true }));
  }

  proc.onServerRequest('mcpServer/elicitation/request', async (raw: unknown) => {
    const p = raw as { serverName?: string };
    return p?.serverName === 'neuroclaw'
      ? { action: 'accept', content: null, _meta: null }
      : { action: 'decline', content: null, _meta: null };
  });
}

// ── Per-turn subscription (attach listeners BEFORE turn/start — no delta race) ─
function createTurnSubscription(proc: CodexAppServerProcess, threadId: string) {
  const queue: string[] = [];
  let done = false;
  let pendingError: Error | undefined;
  let wake: (() => void) | null = null;
  let latestUsage: TokenUsageBreakdown | undefined;
  let sawCompletion = false;
  const ping = () => { wake?.(); wake = null; };

  const onDelta = (raw: unknown) => { const p = raw as AgentMessageDeltaNotification; if (p?.delta) { queue.push(p.delta); ping(); } };
  const onUsageNote = (raw: unknown) => { const p = raw as ThreadTokenUsageUpdatedNotification; if (p?.tokenUsage?.last) latestUsage = p.tokenUsage.last; };
  const onCompleted = () => { sawCompletion = true; done = true; ping(); };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onError = (raw: unknown) => { const p = raw as any; pendingError = new Error(p?.error?.message ?? 'codex turn error'); done = true; ping(); };
  const onProcExit = (err: unknown) => { pendingError = err as Error; done = true; ping(); };

  proc.on(`item/agentMessage/delta:${threadId}`, onDelta);
  proc.on(`thread/tokenUsage/updated:${threadId}`, onUsageNote);
  proc.once(`turn/completed:${threadId}`, onCompleted);
  proc.once(`error:${threadId}`, onError);
  proc.once('process_exit', onProcExit);

  const dispose = () => {
    proc.off(`item/agentMessage/delta:${threadId}`, onDelta);
    proc.off(`thread/tokenUsage/updated:${threadId}`, onUsageNote);
    proc.off(`turn/completed:${threadId}`, onCompleted);
    proc.off(`error:${threadId}`, onError);
    proc.off('process_exit', onProcExit);
  };

  async function* drain(
    scrubber: ReturnType<typeof createStreamScrubber>,
    onUsage?: (u: CodexCliUsage) => void,
  ): AsyncGenerator<string, void, void> {
    try {
      while (!done || queue.length > 0) {
        while (queue.length > 0) { const safe = scrubber.push(queue.shift()!); if (safe) yield safe; }
        if (!done) await new Promise<void>((res) => { wake = res; });
      }
      const tail = scrubber.flush();
      if (tail) yield tail;
      if (pendingError) throw pendingError;
      if (latestUsage && onUsage) {
        onUsage({
          input_tokens:            latestUsage.inputTokens,
          output_tokens:           latestUsage.outputTokens,
          cached_input_tokens:     latestUsage.cachedInputTokens,
          reasoning_output_tokens: latestUsage.reasoningOutputTokens,
        });
      }
    } finally {
      dispose();
    }
  }

  return { drain, fail: (e: Error) => { pendingError = e; done = true; ping(); }, get sawCompletion() { return sawCompletion; }, dispose };
}

// ── Public API ───────────────────────────────────────────────────────────────
export interface CodexAppServerOptions {
  prompt:        string;
  systemPrompt?: string;
  model?:        string;
  agentId?:      string | null;
  sessionId?:    string | null;
  cwd?:          string;
  onUsage?:      (u: CodexCliUsage) => void;
}

export async function* streamCodexAppServerChat(
  opts: CodexAppServerOptions,
): AsyncGenerator<string, void, void> {
  const ctx: ToolContext = { agentId: opts.agentId ?? null, sessionId: opts.sessionId ?? null };
  const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'codex-app-server', buildChildEnv());
  const scrubber = createStreamScrubber(sub.resolved);

  const proc = getProcess();
  if (!proc.isRunning()) await proc.start(buildChildEnv());

  registerToolDispatch(proc, ctx);   // no-op after first call (guarded)

  // Get or create this session's thread. The thread persists across turns and
  // owns the conversation history; the system prompt (which on a fresh in-memory
  // session is just activeSystemPrompt, and on a DB-restored session also carries
  // the prior transcript) is set once as developerInstructions at thread/start.
  const sessionKey = opts.sessionId ?? 'default';
  let threadId = sessionThreads.get(sessionKey);
  if (!threadId) {
    // `dynamicTools` is accepted by the server though it's absent from the
    // generated ThreadStartParams bindings (verified against OpenClaw). Typed
    // loosely to pass through.
    const startParams: Record<string, unknown> = {
      cwd:                   opts.cwd ?? process.cwd(),
      developerInstructions: opts.systemPrompt,
      dynamicTools:          buildDynamicTools(ctx),
      approvalPolicy:        'never',
    };
    if (opts.model) startParams.model = opts.model;
    const res = await proc.request<{ thread: { id: string } }>('thread/start', startParams);
    threadId = res.thread.id;
    sessionThreads.set(sessionKey, threadId);
  }

  // Attach listeners BEFORE starting the turn so no agentMessage/delta is missed.
  const turnSub = createTurnSubscription(proc, threadId);
  const turnPromise = proc.request('turn/start', {
    threadId,
    input: [{ type: 'text', text: opts.prompt }],
  }).catch((e: Error) => { turnSub.fail(e); });

  yield* turnSub.drain(scrubber, opts.onUsage);
  await turnPromise;
}

// Best-effort shutdown for process exit / tests.
export async function stopCodexAppServer(): Promise<void> {
  if (_instance) { await _instance.stop(); _instance = null; }
}

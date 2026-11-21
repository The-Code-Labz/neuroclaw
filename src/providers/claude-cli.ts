import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { spawn, spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { createNeuroclawMcpServer } from '../mcp/neuroclaw-mcp-server';
import type { MetaEvent } from '../agent/alfred';
import { getComposioMcp, parseAgentToolkits } from '../composio/client';
import { config as appConfig } from '../config';
import { getAgentById } from '../db';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber, scrubOutput } from '../broker/scrubber';
import { recordGiveUp } from '../system/give-up-telemetry';
import { resolveContextWindow } from '../memory/context-compactor';
import { NativeSpanTracker } from './native-trace';
import { NativeToolEventTracker } from './native-tool-events';
import { prepareProviderGitEnv } from '../system/nc-git-env';

/**
 * Genuine "the prompt no longer fits the model's window" signatures, as the
 * upstream providers actually word them. Used ONLY on the gateway lane and
 * ONLY in the error path, to turn a real overflow into an actionable bail
 * instead of an opaque rethrow.
 *
 * Deliberately narrow. Its predecessor keyed on `[claude-code:unrecognized_model]`,
 * a notice Claude Code emits on EVERY call for an unknown model id — including
 * successful ones — so it matched every gateway failure and mislabelled them
 * all. These phrases only appear when a request was actually refused for size.
 */
const CONTEXT_OVERFLOW_RE =
  /context[_ ]length[_ ]exceeded|exceeded model token limit|prompt is too long|maximum context length|input length exceeds|too many tokens/i;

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
  /** Anthropic semantics: UNCACHED prompt tokens only (NOT the total prompt). */
  input_tokens?:  number;
  output_tokens?: number;
  /**
   * Prompt tokens served from Anthropic's prompt cache (discounted). This is
   * the "hit" figure — NOT total input. Callers that log to model_spend
   * (OpenAI-shaped: input_tokens = total prompt, cached_input_tokens = subset
   * of it) must add this into input_tokens themselves; see the onUsage
   * consumers in alfred.ts.
   */
  cached_input_tokens?: number;
  /**
   * Prompt tokens newly WRITTEN into Anthropic's cache this call (billed at a
   * premium, not a discount). Part of total prompt tokens but NOT a cache hit
   * — do not fold into cached_input_tokens.
   */
  cache_creation_input_tokens?: number;
  total_cost_usd?: number;
}

/**
 * Convert a raw Anthropic ClaudeCliUsage into the model_spend convention
 * already used by every other provider (openai-client.ts, codex-cli.ts):
 * input_tokens = TOTAL prompt tokens, cached_input_tokens = the subset of
 * input_tokens that was a cache HIT.
 *
 * Anthropic's input_tokens is disjoint (uncached-only), so the total must be
 * reconstructed as input + cache_read + cache_creation. cache_creation is
 * folded into the total but deliberately excluded from cached_input_tokens —
 * it is a premium-billed cache WRITE, not a discounted hit, and conflating
 * the two would inflate the reported cache-hit rate.
 *
 * Missing fields record 0, never null/NaN/throw — model_spend columns are
 * NOT NULL and a missing cache field must not break the whole metered row.
 */
export function claudeCliUsageToSpend(u: ClaudeCliUsage): {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
} {
  const uncached = u.input_tokens ?? 0;
  const cacheRead = u.cached_input_tokens ?? 0;
  const cacheCreate = u.cache_creation_input_tokens ?? 0;
  return {
    input_tokens:        uncached + cacheRead + cacheCreate,
    output_tokens:       u.output_tokens ?? 0,
    cached_input_tokens: cacheRead,
  };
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
   * The active run id, threaded through to the in-process NeuroClaw MCP server
   * so tool-call traces attach to their run in the Traces view.
   */
  runId?:        string | null;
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
   * Structured event sink for this turn. Threaded through to the in-process
   * NeuroClaw MCP server so tools can emit agent_file / agent_image events.
   */
  onMeta?:       (e: MetaEvent) => void | Promise<void>;
  /**
   * When set, point the SDK at an Anthropic-compatible gateway/endpoint (LiteLLM,
   * or a provider's own native endpoint like Kimi/MiniMax) instead of subscription
   * OAuth — lets the same loop drive any model. Sets ANTHROPIC_BASE_URL +
   * ANTHROPIC_API_KEY from this target and suppresses the Claude Code params some
   * upstreams reject. The caller resolves which target from the agent's provider.
   */
  gateway?:      { baseURL: string; apiKey: string };
  /**
   * External abort signal (Item C — stop/runaway interrupt). When it aborts,
   * the internal SDK AbortController is aborted too, SIGTERMing the subprocess.
   * The already-aborted guard in runQuery handles a stop that fires before the
   * listener attaches.
   */
  signal?:       AbortSignal;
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
  // Long-running MCP tools (browser-based image generation: grok_web,
  // gemini_web, gpt_image) exceed the Claude Code SDK's default 60s MCP tool
  // timeout → "MCP error -32001: Request timed out" while the sidecar finishes
  // fine server-side. These sidecars run ~304s (measured), so 300s was a dead
  // heat that cut them off; 420s gives headroom above the tool's ceiling.
  //
  // Internal agent-to-agent messages (message_agent / assign_task_to_agent) are
  // a DIFFERENT beast: the recipient can run a full build+test turn that legit
  // takes many minutes, and cutting the caller off at 420s just orphans the work
  // (it keeps running; we lose the reply and have to poll). So the TOTAL ceiling
  // is raised to 30min — long enough for a real agent turn to complete. The idle
  // ceiling below is kept tight (hang-detection for genuinely-silent tools);
  // agent tools stay alive under it via the heartbeat in claude-sdk.ts, which
  // emits MCP progress every ~20s to reset the idle timer while the peer works.
  if (!env.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = '1800000';
  if (!env.MCP_TIMEOUT)      env.MCP_TIMEOUT      = '120000';
  // THE binding one for silent long tools: Claude Code (2.1.x) aborts an MCP
  // tool that emits NO output for CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ms (default
  // 300s), SEPARATE from the total above. grok/gemini/chatgpt image gen streams
  // nothing for ~304s, so the idle timer — not the total — killed every call at
  // exactly 300s. Kept at 420s so a truly-hung non-agent tool still gets caught;
  // agent-comms tools defeat it cooperatively via the progress heartbeat.
  if (!env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT) env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = '420000';
  return env;
}

// Overlay the LiteLLM-gateway env onto the SDK child env. Points the bundled
// CLI at the gateway's /v1/messages with x-api-key auth, and disables the
// Claude Code features (extended-thinking effort, context-management/compaction)
// that emit params some gateway upstreams (e.g. OpenRouter) reject. Validated in
// scripts/claude-gateway-spike.ts.
//
// CONTEXT WINDOW (project: gateway_unrecognized_model_window). Claude Code only
// knows the context window of models IT ships support for. For any other id
// (kimi-for-coding, MiniMax-M3, ...) it prints
//   [claude-code:unrecognized_model] {"model":"...","query_source":"sdk"}
// to stderr and then ENFORCES AN ASSUMED 200k WINDOW client-side. Its own
// notice: "...so auto-compact will keep this session within 200k tokens (the
// context window it assumes)". Because this lane also sets DISABLE_AUTOCOMPACT
// /DISABLE_MICROCOMPACT, there is no compaction available to satisfy that
// ceiling — so the turn dies instead. Measured: kimi-for-coding actually
// carries 1,048,576, i.e. we were being cut off at ~19% of the real window.
//
// Declaring the TRUE window moves the client-side ceiling to the provider's own
// limit, so the enforcement stops firing. The window comes from the shared
// MODEL_CTX_WINDOWS table (memory/context-compactor) — one source of truth, so
// compaction maths and this ceiling can never disagree. Unknown model ⇒ we do
// NOT assert a window (the var is left unset and Claude Code keeps its own
// behaviour) rather than invent a number.
export function applyGatewayEnv(
  env: Record<string, string | undefined>,
  target: { baseURL: string; apiKey: string },
  model?: string,
): Record<string, string | undefined> {
  const { baseURL, apiKey } = target;
  const ctxWindow = resolveContextWindow(model, 0);
  return {
    ...env,
    ANTHROPIC_BASE_URL:                       baseURL,
    ANTHROPIC_API_KEY:                        apiKey,
    ANTHROPIC_AUTH_TOKEN:                     apiKey,
    MAX_THINKING_TOKENS:                      '0',
    DISABLE_AUTOCOMPACT:                      '1',
    DISABLE_MICROCOMPACT:                     '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(ctxWindow > 0 ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(ctxWindow) } : {}),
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

async function* runQuery(opts: ClaudeCliOptions, attempt = 0): AsyncGenerator<string, void, void> {
  const abort = new AbortController();
  // Item C — external stop/runaway interrupt. Link the caller's signal to our
  // internal controller. The already-aborted guard is MANDATORY: if the stop
  // fired before we attached the listener, the abort event is already gone and
  // would be lost — check .aborted synchronously first.
  if (opts.signal) {
    if (opts.signal.aborted) abort.abort();
    else opts.signal.addEventListener('abort', () => abort.abort(), { once: true });
  }
  // Diagnostic instrumentation (claude-cli-abort-probe): the Agent SDK reports
  // every abort — our 900s timer, an internal SDK abort, or the subprocess
  // dying — as the same opaque "aborted by user". To tell those apart we track
  // elapsed time, whether OUR timer fired, and a scrubbed tail of the
  // subprocess's stderr (where MCP-connect failures and boot errors surface).
  const startedAt = Date.now();
  let timedOut = false;
  // ABSOLUTE backstop (project: Jarvis long-run triage): fires REGARDLESS of
  // activity at config.claude.timeoutMs. The liveness-gated idle watchdog below
  // (idleAbortMs + no tool in flight) is the primary stop for wedged turns; this
  // only catches a turn still ACTIVE past the ceiling (runaway) or a tool hung
  // with no give-up trigger. Raised in prod well above the old 900s so legit
  // long Forge builds aren't guillotined while genuinely working.
  const timer = setTimeout(() => { timedOut = true; abort.abort(); }, config.claude.timeoutMs);

  // Give-up condition — bail early and report back instead of grinding to the
  // hard timeout. Two triggers: (1) the model re-runs the SAME tool call
  // maxRepeatedToolCalls times (a non-converging retry loop, e.g. a failing
  // `docker compose run`), (2) an optional soft wall-clock budget. On either, we
  // abort the SDK and the catch path yields a bail message (not an error) so the
  // user gets the agent's progress + the blocker and can discuss before retrying.
  let gaveUp = false;
  let gaveUpKind: 'failures' | 'repeat' | 'soft-timeout' | 'idle' | null = null;
  let gaveUpCmd = '';
  let gaveUpCount = 0;
  // Tracks whether any real content has already streamed to the caller this
  // call — used by the context-overflow bail below so we only claim "the work
  // above this line still stands" when something actually reached the user.
  let yieldedAny = false;
  let lastToolResult = '';                       // scrubbed tail of the most recent tool result
  let failedToolCalls = 0;                        // CUMULATIVE is_error count this turn (reporting only)
  let recoverableReadErrors = 0;                  // self-correcting "read-before-write" hits (observability)
  let failStreak = 0;                             // CONSECUTIVE failure streak — resets on any clean result; drives the give-up bail
  const toolSigCounts  = new Map<string, number>();
  const toolUseIdCmd   = new Map<string, string>(); // tool_use_id → command, to name a failing step
  // Native-plane tracer. Tools the SDK executes itself (Bash/Read/Write/... and
  // external MCP servers) never reach tool-middleware's choke point, so this is
  // their only span source. See providers/native-trace.ts for the dedup rule.
  const nativeTrace = new NativeSpanTracker();
  // Live progress events for those same calls. SEPARATE from nativeTrace on
  // purpose: the tracer skips mcp__neuroclaw__* because tool-middleware already
  // spans them, but the middleware emits NO MetaEvent — so this tracker must
  // cover them or the tools agents use most stay invisible in Discord. See
  // providers/native-tool-events.ts; the two dedup rules are inverses.
  const nativeEvents = new NativeToolEventTracker();
  /**
   * Fire-and-forget MetaEvent emit.
   *
   * `opts.onMeta` arrives RAW here — only tool-middleware wraps its own copy
   * (safeOnMeta) — and this is driven from trackActivity, which runs before
   * extractTextChunk in the SDK message loop. So it must neither throw nor
   * await: a throwing or stalling consumer would otherwise kill or stall the
   * turn's entire output stream for the sake of a cosmetic progress frame.
   */
  const emitMeta = (e: MetaEvent | null): void => {
    if (!e || !opts.onMeta) return;
    try { void Promise.resolve(opts.onMeta(e)).catch(() => { /* liveness only */ }); }
    catch { /* liveness only — never costs a turn */ }
  };
  const softTimer = config.claude.softTimeoutMs > 0
    ? setTimeout(() => { if (!gaveUp) { gaveUp = true; gaveUpKind = 'soft-timeout'; abort.abort(); } }, config.claude.softTimeoutMs)
    : null;

  // Stall watchdog: if no SDK message arrives for STALL_WARN_MS, log a warning
  // naming the in-flight tool — so we see a hang the moment it happens instead
  // of waiting the full timeout. Fires at most once per distinct stall.
  const STALL_WARN_MS = 120_000;
  let warnedThisStall = false;

  // Scrubbed ring buffer of recent subprocess stderr, capped so a chatty
  // process can't grow it unbounded. Logged only on the failure path.
  const STDERR_CAP = 8192;
  const stderrBuf: string[] = [];
  let stderrBytes = 0;
  let scrubSecrets: Record<string, string> = {};
  const captureStderr = (data: string) => {
    if (!data) return;
    stderrBuf.push(data);
    stderrBytes += data.length;
    while (stderrBytes > STDERR_CAP && stderrBuf.length > 1) {
      stderrBytes -= stderrBuf.shift()!.length;
    }
  };
  const stderrTail = (): string =>
    scrubOutput(stderrBuf.join('').slice(-STDERR_CAP), scrubSecrets).scrubbed.trim();

  // Activity tracking — distinguishes a HUNG turn (no SDK messages for minutes,
  // usually a tool call that never returns) from a RUNAWAY loop (messages keep
  // flowing, turns never converge). lastTool names the suspected culprit when
  // the stall happens right after a tool call with no result coming back.
  let lastMsgAt = startedAt;
  let msgCount = 0;
  let assistantCount = 0;
  let toolUseCount = 0;
  let lastTool: string | null = null;       // most recent tool the model invoked
  let lastToolAt = 0;                        // when that tool_use was emitted
  let pendingTool: string | null = null;     // tool_use seen but no result yet
  let pendingToolInput: string | null = null; // scrubbed preview of the stuck call's args
  const trackActivity = (msg: SDKMessage) => {
    lastMsgAt = Date.now();
    warnedThisStall = false;   // activity resumed — re-arm the stall warning
    msgCount++;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m: any = msg;
    if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
      assistantCount++;
      for (const block of m.message.content) {
        if (block?.type === 'tool_use') {
          toolUseCount++;
          lastTool = String(block.name ?? '(unnamed)');
          lastToolAt = lastMsgAt;
          pendingTool = lastTool;
          // Scrubbed, truncated preview of the call's args — for Bash this is
          // the command string, naming exactly what stalled the turn.
          let rawInput = '';
          try {
            rawInput = typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {});
            pendingToolInput = scrubOutput(rawInput.slice(0, 400), scrubSecrets).scrubbed;
          } catch { pendingToolInput = null; }
          // Give-up: count repeats of the SAME tool call. Signature = tool name +
          // its command (Bash) or args, whitespace-collapsed so trivial diffs
          // still match. The expensive failing step (e.g. `docker compose run`)
          // is byte-identical each loop, so it trips reliably.
          const cmd = (block.input && typeof block.input === 'object' && typeof block.input.command === 'string')
            ? block.input.command
            : rawInput;
          if (block.id) toolUseIdCmd.set(String(block.id), cmd);
          // Open a trace span. The SDK emits this assistant message BEFORE
          // running the tool (the premise the stall watchdog's `pendingTool`
          // already relies on), so the span is in-flight for the call's real
          // duration — which is what turns the activity floor from "last
          // finished" into "running now".
          nativeTrace.open({
            toolUseId:   String(block.id ?? ''),
            toolName:    lastTool,
            agentId:     opts.agentId,
            runId:       opts.runId,
            // Already literal-scrubbed above; startRunStep additionally
            // pattern-redacts and caps it.
            argsPreview: pendingToolInput ?? rawInput,
          });
          // Live progress frame for the same edge. Carries NO args — only the
          // tool name reaches the user's Discord/SSE feed, so there is nothing
          // here to scrub. Covers mcp__neuroclaw__* too (see nativeEvents).
          emitMeta(nativeEvents.open(String(block.id ?? ''), lastTool));
          const sig = `${lastTool}:${cmd}`.replace(/\s+/g, ' ').trim().slice(0, 300);
          const n = (toolSigCounts.get(sig) ?? 0) + 1;
          toolSigCounts.set(sig, n);
          if (!gaveUp && config.claude.maxRepeatedToolCalls > 0 && n >= config.claude.maxRepeatedToolCalls) {
            gaveUp = true;
            gaveUpKind = 'repeat';
            gaveUpCount = n;
            gaveUpCmd = scrubOutput(cmd.slice(0, 300), scrubSecrets).scrubbed;
            abort.abort();
          }
        }
      }
    } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
      // The SDK feeds tool results back as a user message — clear the pending
      // marker so a tool that DID return isn't blamed for the stall, and keep a
      // scrubbed tail of the latest result so a give-up bail can show WHY.
      for (const b of m.message.content) {
        if (b?.type === 'tool_result') {
          pendingTool = null;
          pendingToolInput = null;
          let txt = b.content;
          if (Array.isArray(txt)) txt = txt.map((x: { text?: string }) => x?.text ?? '').join('');
          if (typeof txt === 'string' && txt) lastToolResult = scrubOutput(txt.slice(-600), scrubSecrets).scrubbed;
          // Settle this call's span, correlated by tool_use_id so parallel
          // tools each settle against their OWN start time.
          nativeTrace.settle(
            String(b.tool_use_id ?? ''),
            b.is_error === true,
            typeof txt === 'string' ? txt : '',
            scrubSecrets,
          );
          // Completion frame. Resolved by tool_use_id, never by "the last tool
          // started" — the model routinely runs several at once and an
          // unmatched done would corrupt the consumer's running tally.
          emitMeta(nativeEvents.settle(String(b.tool_use_id ?? '')));
          // Give-up (primary): the SDK sets is_error on a non-zero exit / tool
          // failure (verified reliable on Bash). Count them; bail once a turn has
          // failed maxFailedToolCalls times — that's "it keeps failing".
          if (b.is_error === true) {
            // SELF-CORRECTING model mistakes are NOT task blockers — the model just
            // needs to adjust and retry (Read the file again, re-emit valid JSON),
            // so they carry HALF weight toward the streak. Covers:
            //   • read-before-write / stale-read guard (Edit/Write)
            //   • malformed tool input (JSON parse / InputValidationError) — the
            //     tool never even RAN, so it can't be a real failure
            //   • JSON/decode errors on output the tool itself already flagged as
            //     truncated (…[truncated, N bytes]) — the model correctly noticed
            //     the data is malformed and is retrying a parse strategy, not
            //     stuck on a real bug (see project_honoka_bash_truncation_json)
            //   • unresolved tool name ("No such tool available: …") — the SDK
            //     refused the call before dispatch, so the tool never ran either;
            //     same class as malformed input, not a real failure (Aiba
            //     crawl4ai give-up-corpus incident, 2026-11-21 Oracle review)
            const isSelfCorrecting = typeof txt === 'string' && (
              /has not been read yet|Read it first before|has been modified since read|Read it again/i.test(txt) ||
              /could not be parsed as JSON|InputValidationError|InputValidation/i.test(txt) ||
              /No such tool available/i.test(txt) ||
              (/…\[truncated, \d+ bytes\]/.test(txt) && /JSONDecodeError|Invalid control character|Unterminated string|Expecting|json\.decoder/i.test(txt))
            );
            failedToolCalls++;                                 // cumulative (reporting)
            if (isSelfCorrecting) recoverableReadErrors++;     // observability
            // CONSECUTIVE streak drives the bail: a real failure counts full, a
            // self-correcting mistake counts half (needs ~2x to trip). Any clean
            // result below wipes it — so only a genuine unbroken run of failures,
            // not scattered benign errors across a productive turn, gives up.
            failStreak += isSelfCorrecting ? 0.5 : 1;
            const fc = toolUseIdCmd.get(String(b.tool_use_id));
            if (fc) gaveUpCmd = scrubOutput(fc.slice(0, 300), scrubSecrets).scrubbed;
            if (!gaveUp && config.claude.maxFailedToolCalls > 0 && failStreak >= config.claude.maxFailedToolCalls) {
              gaveUp = true;
              gaveUpKind = 'failures';
              gaveUpCount = failedToolCalls;
              abort.abort();
            }
          } else {
            // A clean tool result = real progress → reset the streak. This is the
            // root-cause fix: the give-up condition means "it KEEPS failing", which
            // is a consecutive notion, not a running total across the whole turn.
            failStreak = 0;
          }
        }
      }
    }
  };
  const activitySnapshot = () => ({
    msgCount,
    assistantCount,
    toolUseCount,
    lastTool,
    pendingTool,                                // non-null ⇒ this tool never returned
    pendingToolInput,                           // the stuck call's args (e.g. the Bash command)
    idleMs:          Date.now() - lastMsgAt,    // gap since last SDK message
    sinceLastToolMs: lastToolAt ? Date.now() - lastToolAt : null,
  });
  // Liveness-gated idle abort (project: Jarvis long-run triage). PRIMARY stop
  // signal: a turn that goes genuinely SILENT — no SDK message for IDLE_ABORT_MS
  // AND no tool in flight (pendingTool === null) — is wedged, so we bail with a
  // graceful report-back (gaveUpKind='idle'). A long-running tool (Forge build,
  // slow gen) keeps pendingTool set, so this never cuts legit work; that case is
  // bounded only by the absolute backstop (timer above). The stall WARN
  // (observability, names the in-flight tool) still fires at STALL_WARN_MS,
  // independent of the abort threshold.
  const IDLE_ABORT_MS = config.claude.idleAbortMs;
  const watchdog = setInterval(() => {
    const idle = Date.now() - lastMsgAt;
    if (!warnedThisStall && idle >= STALL_WARN_MS) {
      warnedThisStall = true;
      logger.warn('claude-cli: turn stalled', {
        agentId: opts.agentId ?? null,
        model:   opts.model,
        gateway: opts.gateway?.baseURL ?? '(subscription)',
        ...activitySnapshot(),
      });
    }
    if (!gaveUp && IDLE_ABORT_MS > 0 && pendingTool === null && idle >= IDLE_ABORT_MS) {
      gaveUp = true;
      gaveUpKind = 'idle';
      gaveUpCount = Math.round(idle / 1000);
      logger.warn('claude-cli: idle abort — no progress, no tool in flight', {
        agentId:     opts.agentId ?? null,
        model:       opts.model,
        gateway:     opts.gateway?.baseURL ?? '(subscription)',
        idleAbortMs: IDLE_ABORT_MS,
        ...activitySnapshot(),   // includes idleMs (gap since last SDK message)
      });
      abort.abort();
    }
  }, 30_000);
  if (typeof (watchdog as { unref?: () => void }).unref === 'function') (watchdog as unknown as { unref: () => void }).unref();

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
      mcpServers.neuroclaw = createNeuroclawMcpServer({
        agentId: opts.agentId ?? null,
        sessionId: opts.sessionId ?? null,
        runId: opts.runId ?? null,
        onMeta: opts.onMeta,
      });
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
    // User-managed MCP server registry — mounted as native `http` mcpServers so
    // Claude can call their tools directly (surfaced as mcp__<server>__<tool>).
    //
    // GATED PER AGENT — do not revert to an unconditional mount. Mounting every
    // enabled row for every agent cost ~232KB of tool schema (153 tools across
    // 11 servers) on EVERY turn, fleet-wide, and leaked each server's
    // instructions block into every system prompt. DaVinci + Canva alone were
    // 84% of that and have never been called once. The Composio branch above
    // already gates on agent.composio_enabled; this loop did not, which is how
    // an image-prompt agent ended up holding live Blender/Resolve tool access.
    //
    // Dropping a server here does NOT remove the capability: the same tools are
    // synthesized into the unified registry (unmarked as `core`), so any agent
    // can still reach them lazily via search_tools + call_tool — the same
    // deny-by-default shape skills and Composio toolkits already use. The mount
    // is only about what is EAGERLY loaded into the prompt.
    if (!opts.noMcp && config.mcp.enabled) {
      try {
        const { getEnabledServersWithTools } = await import('../mcp/mcp-registry');
        const { parseMcpHeaders } = await import('../db');

        // Shared infrastructure: every agent genuinely needs it, and it is cheap.
        // docuflow is the file/document text-extraction path used by all upload
        // and notebook flows (8 tools, ~3.5KB). Override with a comma list.
        const sharedMcp = new Set(
          (process.env.SHARED_MCP_SERVERS ?? 'docuflow')
            .split(',').map(s => s.trim()).filter(Boolean),
        );

        // The agent's own elevated-tool allowlist. Entries look like
        // `mcp__<server>__<tool>`, so a server is owned if any entry names it.
        const owned = new Set<string>();
        if (opts.agentId) {
          const agent = getAgentById(opts.agentId);
          let extra: unknown = agent?.extra_core_tools ?? null;
          if (typeof extra === 'string') {
            try { extra = JSON.parse(extra); } catch { extra = null; }
          }
          if (Array.isArray(extra)) {
            for (const t of extra) {
              if (typeof t !== 'string') continue;
              const m = /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(t);
              if (m) owned.add(m[1]);
            }
          }
        }

        const skipped: string[] = [];
        for (const { row } of getEnabledServersWithTools()) {
          if (mcpServers[row.name]) continue;   // don't shadow neuroclaw/composio
          if (!sharedMcp.has(row.name) && !owned.has(row.name)) {
            skipped.push(row.name);
            continue;
          }
          const headers = parseMcpHeaders(row.headers);
          mcpServers[row.name] = {
            type:    'http',
            url:     row.url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          };
        }
        if (skipped.length > 0) {
          logger.debug('MCP mount gated — reachable lazily via call_tool', {
            agentId: opts.agentId ?? null, skipped, mounted: Object.keys(mcpServers),
          });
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
    // Force browser/sidecar IMAGE-generation tools through the archiving backend
    // wrappers (mcp__neuroclaw__{gpt_image_generate,grok_image_edit,gemini_image,…})
    // rather than the raw sidecar tools. The raw tools return the image inline to the
    // model but BYPASS deliverMcpImage → they never archive to the Gallery, and their
    // local_url/path delivery channels 404 (the uploads dir isn't mounted into the
    // sidecar container). Blocking them only affects what the MODEL may call directly;
    // the wrappers reach the same sidecars via internal callTool, which is untouched.
    const disallowedTools = [
      'mcp__gpt_image__chatgpt_image_generate',
      'mcp__gpt_image__chatgpt_image_edit',
      'mcp__grok_web__grok_web_generate_image',
      // Same reasoning as the line above — these two now have archiving
      // wrappers (grok_web_generate_image_batch / grok_web_edit_image in
      // registry.ts). Left unblocked, an agent calling the raw sidecar tool
      // gets the image inline but nothing reaches the Gallery, and the
      // returned /data/outputs path 404s because the sidecar's output volume
      // is not mounted into the dashboard.
      'mcp__grok_web__grok_web_generate_image_batch',
      'mcp__grok_web__grok_web_edit_image',
      'mcp__gemini_web__gemini_generate_image',
      'mcp__gemini_web__gemini_edit_image',
      'mcp__grok_image_edit__grok_image_edit',
      'mcp__grok_image_edit__grok_image_compose',
    ];
    // Inject the agent's full scoped broker secret set into the Claude Agent
    // SDK child env, and prepare a scrubber for the streamed deltas.
    const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'claude-cli', buildChildEnv());
    // Gateway mode wins last so its ANTHROPIC_* overrides any broker-injected key.
    const gatewayEnv = opts.gateway ? applyGatewayEnv(sub.env, opts.gateway, opts.model) : sub.env;
    // When this turn's cwd is the guarded main checkout, route the Agent SDK's
    // native Bash/git calls through the coordination-lock shim with real
    // attribution (Phase 2 WS-A — mirrors codex-cli.ts/opencode-cli.ts).
    const childEnv = await prepareProviderGitEnv(
      gatewayEnv, opts.agentId ?? undefined, opts.sessionId, opts.cwd ?? process.cwd(),
    );
    const scrubber = createStreamScrubber(sub.resolved);
    // Redact broker-resolved secrets AND the gateway key from any logged stderr.
    scrubSecrets = { ...sub.resolved, ...(opts.gateway?.apiKey ? { GATEWAY_KEY: opts.gateway.apiKey } : {}) };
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
        stderr:                    captureStderr,
        abortController:           abort,
        settingSources:            [],
        ...(hasMcpServers ? { mcpServers } : {}),
        ...(allowedTools ? { allowedTools } : {}),
        ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
        ...(cliPath ? { pathToClaudeCodeExecutable: cliPath } : {}),
      },
    });

    for await (const msg of iter as AsyncIterable<SDKMessage>) {
      trackActivity(msg);
      const chunk = extractTextChunk(msg);
      if (chunk) {
        const safe = scrubber.push(chunk);
        if (safe) { yieldedAny = true; yield safe; }
      }

      // Terminal result message — extract real usage + cost, and log the full
      // structured diagnostics so a non-success terminal state tells us WHY
      // (subtype / errors[] / stop_reason / permission_denials / api_error).
      if (msg.type === 'result') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const m: any = msg;
        if (opts.onUsage) {
          opts.onUsage({
            input_tokens:   m.usage?.input_tokens,
            output_tokens:  m.usage?.output_tokens,
            // Previously discarded here — the Agent SDK's m.usage carries these
            // alongside input_tokens, but only input/output/cost were forwarded,
            // so every claude-cli call reported 0% cache hits regardless of
            // actual cache behavior. See ClaudeCliUsage for field semantics.
            cached_input_tokens:         m.usage?.cache_read_input_tokens,
            cache_creation_input_tokens: m.usage?.cache_creation_input_tokens,
            total_cost_usd: m.total_cost_usd,
          });
        }
        const diag = {
          agentId:           opts.agentId ?? null,
          model:             opts.model,
          gateway:           opts.gateway?.baseURL ?? '(subscription)',
          subtype:           m.subtype,
          is_error:          m.is_error,
          stop_reason:       m.stop_reason ?? null,
          api_error_status:  m.api_error_status ?? null,
          num_turns:         m.num_turns,
          duration_ms:       m.duration_ms,
          permission_denials: Array.isArray(m.permission_denials) ? m.permission_denials.length : 0,
          terminal_reason:   m.terminal_reason ?? null,
          errors:            Array.isArray(m.errors) ? m.errors.slice(0, 5) : undefined,
        };
        if (m.subtype && m.subtype !== 'success') {
          logger.warn('claude-cli: terminal result (non-success)', { ...diag, stderrTail: stderrTail(), ...activitySnapshot() });
        } else {
          logger.debug('claude-cli: terminal result', diag);
        }
      }

      const err = detectError(msg);
      if (err) throw err;
    }
    const tail = scrubber.flush();
    if (tail) { yieldedAny = true; yield tail; }
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    // Give-up path: we deliberately aborted to bail early. Don't surface an error
    // (which Discord shows as "stream closed without a response") — yield a
    // report-back message so the user gets the agent's progress + the blocker and
    // can decide whether to retry. The turn is treated as a normal completion.
    if (gaveUp) {
      logger.warn('claude-cli: gave up early', {
        agentId: opts.agentId ?? null,
        model:   opts.model,
        kind:    gaveUpKind,
        cmd:         gaveUpCmd || undefined,
        count:       gaveUpCount || undefined,
        failedToolCalls,
        failStreak,
        recoverableReadErrors,
        elapsedMs,
        ...activitySnapshot(),
      });
      // Structured telemetry → the async give-up pattern detector clusters these
      // across turns and proposes carve-outs. Fail-safe: never breaks the bail.
      recordGiveUp({
        plane:      'claude-cli',
        kind:       gaveUpKind ?? 'unknown',
        agentId:    opts.agentId ?? null,
        model:      opts.model,
        cmd:        gaveUpCmd || null,
        count:      gaveUpCount || null,
        failStreak,
        output:     lastToolResult,
      });
      const lastOut = lastToolResult.trim().slice(-600);
      const hardMin = Math.round(config.claude.timeoutMs / 60000);
      let note: string;
      if (gaveUpKind === 'failures') {
        note = `\n\n---\n🛑 **Stopping early to report back** instead of running out the ${hardMin}-minute limit.\n\n` +
          `A step kept failing — ${gaveUpCount} failed attempts this turn` + (gaveUpCmd ? `, most recently \`${gaveUpCmd}\`` : '') + `. This looks like a blocker I can't clear by retrying.\n\n` +
          (lastOut ? `**Last failure:**\n\`\`\`\n${lastOut}\n\`\`\`\n\n` : '') +
          `Let's sort out the blocker, then tell me to continue.`;
      } else if (gaveUpKind === 'repeat') {
        note = `\n\n---\n🛑 **Stopping early to report back** instead of running out the ${hardMin}-minute limit.\n\n` +
          `I kept repeating the same step with no progress — ran \`${gaveUpCmd}\` ${gaveUpCount}×.\n\n` +
          (lastOut ? `**Last output:**\n\`\`\`\n${lastOut}\n\`\`\`\n\n` : '') +
          `Let's sort out the blocker, then tell me to continue.`;
      } else if (gaveUpKind === 'idle') {
        const idleLabel = gaveUpCount >= 120 ? `${Math.round(gaveUpCount / 60)} min` : `${gaveUpCount}s`;
        note = `\n\n---\n🛑 **Stopping — the turn went quiet.**\n\n` +
          `No new output for ${idleLabel} with no tool running — that's a stall, not work in progress, so I'm cutting it rather than hanging.\n\n` +
          (lastOut ? `Where I'm at (last step output):\n\`\`\`\n${lastOut}\n\`\`\`\n\n` : '') +
          `Reply to have me continue.`;
      } else {
        note = `\n\n---\n🛑 **Stopping early to report back** — I hit the soft time budget (${Math.round(config.claude.softTimeoutMs / 60000)} min) before finishing, and didn't want to run out the hard limit with no reply.\n\n` +
          (lastOut ? `Where I'm at (last step output):\n\`\`\`\n${lastOut}\n\`\`\`\n\n` : '') +
          `Reply to have me continue.`;
      }
      yield note;
      return;
    }
    // CONTEXT OVERFLOW on the gateway lane.
    //
    // This branch REPLACES an `[claude-code:unrecognized_model]` stderr matcher
    // that used to live here. That matcher was a false positive by construction:
    // Claude Code prints that line for EVERY request whose model id it doesn't
    // ship support for, INCLUDING successful ones (verified 2026-09-20 — a call
    // that exited 0 with correct output still emitted it). It is a diagnostic
    // notice, not a rejection. Because the check only ran in the error path it
    // looked meaningful, but it matched on EVERY gateway failure — timeout,
    // stall, subprocess death, OOM — and relabelled all of them "the provider
    // rejected your model", masking the real cause and ending the run with
    // advice that didn't apply. The earlier "plan-level entitlement/throttle"
    // conclusion recorded above was drawn from that same bad signal.
    //
    // The REAL failure it was mis-detecting is the assumed-200k window
    // enforcement described on applyGatewayEnv, now fixed at the source by
    // declaring the true window. What can still legitimately happen is a
    // genuine overflow of the model's ACTUAL window, and providers report that
    // honestly (measured on Kimi: a 600k-token prompt returns
    // "exceeded model token limit: 1048576"). So we key on THAT, not on the
    // unconditional notice.
    //
    // Everything else now falls through to the generic error path below, which
    // logs the real cause and rethrows — and alfred already handles the genuine
    // cases better than this branch did (model_not_found → actionable message,
    // server_error/overloaded/unknown → backoff retry).
    const errText = err instanceof Error ? err.message : String(err);
    if (!!opts.gateway && CONTEXT_OVERFLOW_RE.test(`${errText}\n${stderrTail()}`)) {
      logger.warn('claude-cli: gateway context overflow — reporting back', {
        agentId: opts.agentId ?? null, model: opts.model, gateway: opts.gateway?.baseURL,
        elapsedMs, rawError: errText, ...activitySnapshot(),
      });
      yield `\n\n---\n🛑 **Stopping — this turn outgrew \`${opts.model}\`'s context window.**\n\n` +
        `The conversation is now larger than the model can accept, so the provider refused the request. ` +
        `Retrying the same session will hit the same wall.\n\n` +
        (yieldedAny ? `The work I produced above this line still stands.\n\n` : '') +
        `What actually helps:\n` +
        `- **Start a fresh session** (or compact this one) for the remaining work, or\n` +
        `- **Switch this agent to a larger-context model.**`;
      return;
    }

    // The abort/death path. Log enough to tell apart: (a) our 900s timer firing,
    // (b) an early subprocess death (elapsed << timeout), (c) a clean SDK error.
    // stderrTail() carries the real reason (MCP-connect failure, boot error)
    // that the SDK otherwise masks as "aborted by user".
    logger.warn('claude-cli: query threw', {
      agentId:    opts.agentId ?? null,
      model:      opts.model,
      gateway:    opts.gateway?.baseURL ?? '(subscription)',
      elapsedMs,
      timedOut,                                  // true ⇒ OUR 900s timer fired
      timeoutMs:  config.claude.timeoutMs,
      rawError:   err instanceof Error ? err.message : String(err),
      stderrTail: stderrTail(),
      ...activitySnapshot(),
    });
    throw err;
  } finally {
    // Close any span still open — every bail path (give-up, soft/hard timeout,
    // context-overflow return, caller `break`) aborts without the SDK ever
    // delivering a tool_result. See NativeSpanTracker.settleAll.
    nativeTrace.settleAll();
    // Same bail paths leave the live feed with a row pinned at "running" for a
    // call that will never return — a spinner outliving its work. Resolve them.
    for (const e of nativeEvents.settleAll()) emitMeta(e);
    clearTimeout(timer);
    if (softTimer) clearTimeout(softTimer);
    clearInterval(watchdog);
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

/**
 * Force the bundled CLI to refresh ~/.claude/.credentials.json.
 *
 * The 8-hour access token goes stale whenever nothing invokes the CLI for a while
 * (e.g. overnight). That is transient and mechanically repairable — a single CLI
 * invocation refreshes the token and writes it back, scopes and refresh token
 * untouched (verified live 2026-07-27: stale 2.8h -> fresh in one command).
 *
 * WHY A REAL PROMPT AND NOT A CHEAPER SUBCOMMAND: the refresh only happens if the
 * CLI's auth layer actually runs. Verified 2026-07-27 in an EMPTY HOME with zero
 * credentials — `claude --print /model` exits 0 and `claude auth status` reports
 * cleanly, so BOTH are purely local and would never refresh anything. (Note that
 * `/model` is what fetchClaudeCliModels uses; it is a probe, not an auth path.)
 * A tiny prompt is the cheapest thing that provably drives the auth layer; it is
 * pinned to haiku so the token cost — and the perturbation of the very usage
 * windows this supports — stays negligible.
 *
 * WHY THE FALLBACK TOKEN IS STRIPPED: a long-lived CLAUDE_CODE_OAUTH_TOKEN is
 * hydrated into process.env as a durability fallback. If the child inherited it,
 * the CLI could satisfy this call from that token and never rewrite the credential
 * file — the heal would report success while the file it exists to repair stayed
 * stale. Removing it forces the credentials path.
 *
 * We never write .credentials.json ourselves; only the CLI does.
 */
export async function refreshClaudeCredentials(
  timeoutMs = 45_000,
): Promise<{ ok: boolean; error?: string }> {
  const cmd = resolveCliBinary();
  if (!cmd) return { ok: false, error: 'claude binary not found' };

  const env = buildChildEnv();
  delete env.CLAUDE_CODE_OAUTH_TOKEN;

  return new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (r: { ok: boolean; error?: string }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };

    const child = spawn(cmd, ['--model', 'haiku', '--print', 'ping'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Both streams are captured, bounded: the CLI reports auth failures such as
    // "Not logged in · Please run /login" on STDOUT, while stderr carries only
    // advisory warnings — so draining stdout unread would discard the one line
    // that explains a failed heal.
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', d => { if (stdout.length < 4000) stdout += d.toString(); });
    child.stderr.on('data', d => { if (stderr.length < 4000) stderr += d.toString(); });
    child.on('error', err => done({ ok: false, error: err.message }));
    child.on('close', code => {
      if (code === 0) return done({ ok: true });
      // The CLI emits advisory warnings on stderr (e.g. "Ignoring N permissions.allow
      // entries ... workspace has not been trusted") ahead of the real failure. Taking
      // the whole buffer let a warning masquerade as the cause, so keep the LAST
      // meaningful line and always carry the exit code.
      const meaningful = (s: string): string | undefined => s
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !/^Ignoring \d+ permissions\./i.test(l))
        .pop();
      const reason = meaningful(stderr) ?? meaningful(stdout);
      done({ ok: false, error: `${reason ?? 'no output'} (exit ${code})`.slice(0, 300) });
    });

    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      done({ ok: false, error: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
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
  const ids = new Set<string>();
  // Legacy format: full model IDs embedded in the output (older CLI builds).
  for (const m of text.match(/claude-[a-z]+-\d[\w.-]*/gi) ?? []) ids.add(m);
  // Current format: aliases only, with the active model on a "Current model:" line —
  // e.g. "Current model: Sonnet 5 (default)" or "Current model: Opus 4.8 (1M context) (default)".
  // Derive the canonical id: "Sonnet 5" -> claude-sonnet-5, "Opus 4.8" -> claude-opus-4-8.
  const cur = text.match(/Current model:\s*([A-Za-z]+)\s+(\d[\d.]*)/i);
  if (cur) ids.add(`claude-${cur[1].toLowerCase()}-${cur[2].replace(/\./g, '-')}`);
  return [...ids];
}

export function logClaudeCliInfo(): void {
  logger.info('Claude backend: claude-cli', {
    cliCommand: config.claude.cliCommand,
    maxTurns:   'unlimited',
    timeoutMs:  config.claude.timeoutMs,
  });
}

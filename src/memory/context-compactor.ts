// Auto context compaction.
// Path-agnostic core: caller passes in a generic { role, text } slice of their
// history; we compute whether to compact, summarize the cold range, retrieve
// relevant memories, and return a splice plan + a synthetic replacement string.
//
// Each chat path (OpenAI / Anthropic API / Claude CLI) wraps this with its
// own typed message shapes — see usage in src/agent/alfred.ts.

import { config } from '../config';
import { logger } from '../utils/logger';
import { logHive } from '../system/hive-mind';
import { estimateTokens } from '../system/langfuse';
import { bgChatCompletion } from '../agent/openai-client';
import { saveSessionSummaryTool } from './memory-tools';
import { retrieve } from './memory-retriever';
import { isCompactionSafe, markCompactionGateUsed } from '../agent/turn-state';
import { compactionTriggerTokens } from '../utils/token-guard';

// ── Model context-window registry ───────────────────────────────────────────
// Maps model name prefixes → token capacity. Compaction fires at 75% so agents
// with large windows aren't cut off mid-thought.
// OpenRouter names arrive as "provider/model" — we strip the prefix before lookup.
const MODEL_CTX_WINDOWS: Record<string, number> = {
  // VoidAI / OpenAI
  'gpt-5.1':        1_000_000,
  // gpt-5.6-* (sol/luna/terra) publish 1,050,000; without this row they fell to
  // the 'gpt-5' catch-all at 200k. Codex is not a GATEWAY_PROVIDER, so as with
  // the Anthropic rows this only moves our own trigger point.
  'gpt-5.6':        1_050_000,
  'gpt-5.5':          272_000,
  'gpt-5.5-pro':      272_000,
  'gpt-5.4-mini':     400_000,
  'gpt-5.4':          272_000,
  'gpt-5.4-pro':      272_000,
  'gpt-5.2':          272_000,
  'gpt-5':            200_000,
  'gpt-4.1':          128_000,
  'gpt-4.1-mini':     128_000,
  'gpt-4.1-nano':      64_000,
  'gpt-4o':           128_000,
  'gpt-4o-mini':      128_000,
  'gpt-4-turbo':      128_000,
  'gpt-4':              8_192,
  'o1':               200_000,
  'o3':               200_000,
  'o4-mini':          200_000,
  // Anthropic. The 5-generation carries 1M; without these entries every
  // claude-*-5 id fell through to the 200k `fallback` and compacted at
  // 200k*triggerRatio = 140k, i.e. ~14% of the real window — the single
  // largest source of needless history loss on this box (49 of 75 agents:
  // sonnet-5 x41 + opus-5 x7 + fable-5 x1; 56 counting grok-4.6 x5 + gpt-5.6 x2).
  // Values are the context_length the provider publishes (OpenRouter
  // /api/v1/models, read live 2026-09-22), the same class of source used for
  // the kimi/minimax rows below.
  //
  // SAFETY: overshooting is only dangerous on a GATEWAY lane, where
  // applyGatewayEnv asserts CLAUDE_CODE_MAX_CONTEXT_TOKENS *and* sets
  // DISABLE_AUTOCOMPACT (no backstop => a client-side ceiling becomes a hard
  // 400). GATEWAY_PROVIDERS is claude-gateway|kimi|minimax — provider
  // 'anthropic' is NOT one, so applyGatewayEnv never runs for these ids, no
  // ceiling is asserted, and Claude Code's own auto-compact stays enabled as a
  // backstop. Here the number only moves OUR trigger point.
  'claude-opus-5':    1_000_000,
  'claude-sonnet-5':  1_000_000,
  'claude-fable-5':   1_000_000,
  'claude-opus-4':    200_000,
  'claude-sonnet-4':  200_000,
  'claude-haiku-4':   200_000,
  'claude-3-5-sonnet': 200_000,
  'claude-3-5-haiku':  200_000,
  'claude-3-opus':    200_000,
  'claude-3-sonnet':  200_000,
  'claude-3-haiku':   200_000,
  // Google Gemini
  'gemini-3.1-flash-lite': 1_000_000,
  'gemini-2.5-pro':        1_000_000,
  'gemini-2.5-flash':      1_000_000,
  'gemini-2.0-flash':      1_000_000,
  'gemini-1.5-pro':        1_000_000,
  'gemini-1.5-flash':      1_000_000,
  // Ollama / local
  'llama3':           128_000,
  'llama3.2':         128_000,
  'llama3.1':         128_000,
  'mistral':           32_000,
  'mixtral':           32_000,
  'deepseek':         128_000,
  'qwen':             128_000,
  'phi':              128_000,
  // gemma-3-* publish 131,072. Without this row they take the 200k DEFAULT
  // fallback — an OVERSHOOT (a 140k trigger on a model that dies at 131k),
  // which is the dangerous direction: the trigger never fires before the
  // provider's own limit. Verified on OpenRouter /v1/models.
  // Keyed 'gemma-3', NOT bare 'gemma': gemma-1/gemma-2 publish 8,192, so a bare
  // key would hand them a 131k window — re-introducing the exact overshoot this
  // row exists to remove. Unlike the deliberately-conservative 'kimi'/'qwen'
  // catch-alls, a bare 'gemma' would not be undershoot-safe by construction.
  'gemma-3':          131_072,
  // xAI / Grok. Longest-prefix wins, so the specific ids below override the
  // generic 'grok-4' catch-all. Values are the context_length xAI reports on the
  // Hermes proxy's /v1/models (verified live) — the old single 'grok-4' entry was
  // compacting grok-4.3 at 256k when it actually carries 1M, forcing needless
  // summarization ~4x early on every Hermes agent.
  'grok-4':         256_000,   // conservative catch-all for older grok-4* ids
  'grok-4.20':    1_000_000,   // grok-4.20-*-reasoning / non-reasoning / multi-agent
  'grok-4.3':     1_000_000,
  'grok-4.5':       500_000,
  'grok-4.6':       500_000,   // published 500k; was taking the grok-4 256k catch-all
  'grok-4.7':       500_000,   // published 500k; was taking the grok-4 256k catch-all
  'grok-build':     256_000,   // grok-build-0.1 (aka grok-code-fast)
  'grok-code':      256_000,
  // Moonshot / Kimi — native-gateway lane (provider='kimi'). Values are the
  // context_length Kimi reports on its own /v1/models (verified live
  // 2026-09-20). Longest-prefix wins, so the specific ids override the
  // conservative 'kimi' catch-all.
  'kimi':                      262_144,   // catch-all for unlisted kimi-* ids
  'kimi-for-coding':         1_048_576,   // "K2.8 Preview"
  'kimi-for-coding-highspeed': 262_144,   // "K2.7 Code Highspeed"
  // K3 family. 2026-09-29: Kimi retired the kimi-k2.x ids on /coding in favour
  // of k3 / k3-256k (verified live against api.kimi.com/coding/v1/models —
  // limit.context). 'k3-256k' MUST keep its own row: it starts with 'k3', so
  // without it longest-prefix hands a 256k model the 1M window, which
  // applyGatewayEnv asserts as CLAUDE_CODE_MAX_CONTEXT_TOKENS with autocompact
  // DISABLED — a hard upstream 400, not a soft over-compaction. 'k3' is also a
  // catch-all key below so a future k3-* variant warns instead of inheriting 1M.
  'k3':                      1_048_576,
  'k3-256k':                   262_144,
  // MiniMax — native-gateway lane (provider='minimax'). M3 advertises "up to 1M
  // with a GUARANTEED MINIMUM of 512K"; we take the guaranteed floor so we can
  // never overshoot a real provider limit (overshooting = a hard upstream 400;
  // undershooting only compacts a little early). Only M3 is verified — the
  // 'minimax' catch-all is the documented M2-series window and is unconfirmed
  // for 2.5/2.7.
  'minimax':      204_800,
  'minimax-m3':   512_000,
  // ── Self-hosted / LiteLLM-proxied local models ───────────────────────────
  // bonsai-2:9b (ternary pack, hybrid SSM/attention, served by Ollama behind
  // LiteLLM). Registered 2026-11-08 to close a FAIL-OPEN, not to tune
  // compaction: LiteLLM declares max_input_tokens=null for this alias, so there
  // was no 'catalog' row either, classifyContextWindow returned 'fallback', and
  // resolveToolResultCapBytes leaves contextCap UNCAPPED on a fallback
  // (TOOL_RESULT_CAP_FALLBACK_BYTES defaults to 0). Net effect: a 9B model with
  // the SMALLEST window in the fleet was the one model with NO per-result
  // ceiling at all — one fat tool result could eat the whole window and lose
  // the turn with no error. That is the exact class of bug the mid-loop size
  // guard in openai-agents-tools exists to prevent.
  //
  // WHY 65_536 AND NOT THE MEASURED ~90K: the 90K figure is the measured
  // THROUGHPUT ceiling, not a safe operating point. Live sweep on an RTX 3070
  // put 65-90K at 5.70-5.76 GB fully GPU-resident on a 6-8 GB card, with CPU
  // offload and a sharp slowdown past 100K. 90K is already VRAM-tight, and the
  // box is shared, so declaring the edge as the window would push the derived
  // cap to the one place we know spills. 65_536 sits at the bottom of the
  // verified-resident band with real headroom, and yields a sane
  // 65_536 * 4 * 0.25 = 65_536-byte (~16k-token) per-result ceiling.
  //
  // SAFETY: provider 'litellm' is NOT in GATEWAY_PROVIDERS, so applyGatewayEnv
  // never asserts this as CLAUDE_CODE_MAX_CONTEXT_TOKENS — same reasoning as
  // the Anthropic rows above. The number only moves OUR trigger point and the
  // tool-result cap; it cannot become a hard upstream 400. And if num_ctx is
  // raised upstream so LiteLLM starts declaring a real max_input_tokens, the
  // 'catalog' tier outranks this row automatically — no code edit needed.
  //
  // SIZE-SPECIFIC ON PURPOSE. Keyed 'bonsai-2:9b', NOT 'bonsai-2': the 27B is a
  // DENSE Qwen3.8-27B derivative with none of the 9B's ~4:1 attention-layer KV
  // discount, so it must NOT inherit this window by prefix. A future
  // 'bonsai-2:27b' correctly falls through to the fallback until measured.
  'bonsai-2:9b':   65_536,
  // bumblebee/qwen3.5-9b (llama.cpp behind llama-swap behind LiteLLM). Registered
  // 2026-11-18 to close the SAME fail-open as bonsai-2:9b above: LiteLLM's
  // /models declares `max_input_tokens: null` for this alias, so there is no
  // 'catalog' row, classifyContextWindow returns 'fallback', and
  // resolveToolResultCapBytes then leaves contextCap UNCAPPED. Two 9B models,
  // both with the smallest nominal windows in the fleet, were the only two in it
  // with no per-result ceiling at all.
  //
  // MEASURED, not assumed — needle-at-the-front sweep through LiteLLM 2026-11-18:
  //
  //    target    echoed prompt_tokens    needle    latency
  //      1k               935            HIT         1.9s
  //     16k            14,060            HIT         5.8s
  //     48k            42,060            HIT        13.1s
  //     64k            56,060            HIT        14.7s
  //    140k           122,560            HIT        48.8s
  //
  // The needle was planted at the START of the prompt specifically to catch
  // SILENT truncation: a backend that drops oldest-first would still answer
  // `finish: stop` with a plausible completion while the needle vanished. It
  // never did, and echoed prompt_tokens stayed LINEAR in input with no plateau,
  // which is the second independent signature of a real window rather than a
  // quiet trim. This settles the open question of whether this model was
  // silently truncating at ~49k like the 35B on the same box — it is not. That
  // 49,152 wall is the 35B's own `-c`, not a property of the gateway.
  //
  // WHY 131_072 AND NOT THE OBSERVED 122_560: 122,560 is the largest size
  // probed, not an edge that was found — nothing in the sweep showed strain
  // approaching it. Registering the largest successful probe would understate a
  // verified-working window. Deliberately the OPPOSITE call to bonsai-2:9b,
  // where 90K genuinely WAS the measured edge and 65_536 backs off from it.
  //
  // LATENCY IS THE REAL BOUND HERE, NOT TOKENS — 48.8s for one 122k-token prompt
  // on a single-seat GPU. This table does not and must not express that; see
  // config.litellm.timeoutMs. 'litellm' is not in GATEWAY_PROVIDERS, so this
  // value only moves OUR compaction trigger and tool-result cap and can never
  // become a hard upstream 400. If num_ctx changes upstream and LiteLLM starts
  // declaring a real max_input_tokens, 'catalog' outranks this row automatically.
  //
  // SIZE-SPECIFIC ON PURPOSE, same as bonsai-2:9b: keyed to the 9b alias so the
  // 35B on the SAME gateway — which genuinely does hard-400 at 49,152, verified
  // 2026-11-16 — cannot inherit this window by prefix.
  'bumblebee/qwen3.5-9b': 131_072,
  'qwen3.5-9b':           131_072,
  // qwen3.6-35b-a3b-heretic (Q5_K_M, llama.cpp on bumblebee AND on Optimus/WSL,
  // both behind LiteLLM). Registered 2026-11-18 to fix a PRE-EXISTING overshoot
  // found while registering the 9B above, and it is the dangerous direction.
  //
  // Before this row the id fell through to the 'qwen' CATCH-ALL at 128_000 —
  // the family's architectural window. But this deployment serves it with
  // `-c 49152`, and llama.cpp enforces the launch flag, not the architecture.
  // Verified 2026-11-16: a 49,261-token request returns a clean HTTP 400
  // (`request (49261 tokens) exceeds the available context size (49152)`), and
  // 49,151 runs but comes back flagged `truncated: 1`. So the catch-all was
  // telling compaction it had 2.6x the room it really has — an overshoot is a
  // hard upstream 400, whereas undershooting only compacts a little early.
  //
  // WHY 49_152 AND NOT A SAFER 32K: this number is the KV cache, shared between
  // prompt AND completion, so the usable input ceiling is lower still — reserve
  // the enforced 16,384 max_tokens plus the 1,024 reasoning budget and real
  // usable input is ~31.7k. That reservation belongs to the caller's own token
  // budgeting, not here: this table's contract is "the window the backend
  // declares", and quietly folding a completion reserve into it would make the
  // two numbers mean different things for different rows.
  //
  // UNLIKE the 9B row above, this one is NOT size-keyed to one host: the same
  // alias at the same `-c` is served from two boxes, so a shared row is correct.
  // If either upstream raises `-c` and LiteLLM starts declaring a real
  // max_input_tokens, the 'catalog' tier outranks this automatically.
  'qwen3.6-35b-a3b-heretic-q5_k_m': 49_152,
};

/**
 * Returns the context window size for a model, stripping OpenRouter-style
 * "provider/model-name" prefixes before lookup. Falls back to `fallback`.
 *
 * EXPORTED so the Claude-CLI gateway lane can reuse the SAME table rather than
 * keeping a second, drifting copy: Claude Code assumes a 200k window for any
 * model id it doesn't recognise and enforces it client-side, so the gateway
 * child env needs the true window (see applyGatewayEnv in providers/claude-cli).
 * Pass fallback=0 to mean "unknown — don't assert a window".
 */
export type CtxResolutionKind = 'catalog' | 'specific' | 'catch-all' | 'fallback';

export interface CtxResolution {
  /**
   * 'catalog'     — the LIVE window the serving backend itself declares (or
   *                 that we OBSERVED from an overflow error), injected from
   *                 model_catalog.context_window. Outranks every static row
   *                 below: the table under it is a hand-maintained guess, this
   *                 is what the backend reported. This tier is what makes a
   *                 hardware change a non-event — bump num_ctx upstream and the
   *                 hourly refresh carries it, no code edit.
   * 'specific'    — matched a model-specific row (healthy).
   * 'catch-all'   — matched only a generic family key from an id that extends
   *                 past it ('grok-4.7' → 'grok-4'). This is the case that
   *                 hides: it returns a REAL number, so any check that only
   *                 asks "did it avoid the fallback?" passes while the window
   *                 is silently wrong. That is exactly how grok-4.7 ran on
   *                 the 256k 'grok-4' catch-all for 3 days instead of its
   *                 real 500k while fleet-ctx-window.test.ts kept PASSing.
   * 'fallback'    — no key matched at all; returned the caller's fallback.
   */
  kind:   CtxResolutionKind;
  /** Winning table key, or null on fallback. */
  key:    string | null;
  /** Resolved window (the fallback value when kind === 'fallback'). */
  window: number;
}

/**
 * Keys that serve as family catch-alls rather than model-specific rows. A
 * match against one of these only counts as weak when the looked-up id is
 * LONGER than the key — an exact match ('grok-4' → 'grok-4') means the table
 * row IS the best available knowledge and is not drift. When a new catch-all
 * row is added to MODEL_CTX_WINDOWS it must be added here too; an omission is
 * itself visible, as ids extending past the new catch-all stop warning.
 *
 * KNOWN LIMIT — this is an allowlist of keys we have RECOGNISED as generic; it
 * cannot detect a key that looks model-specific but later becomes an accidental
 * catch-all for a longer live id. Real example: 'claude-haiku-4' is absent here
 * (it reads as a specific row), so the live 'claude-haiku-4-5-20251001' matches
 * it as a plain prefix and classifies 'specific' — never warned, despite being
 * structurally the identical risk shape. It is deliberately NOT added: Haiku 4.5
 * really is 200k, so the inherited value is correct and a warning would be pure
 * noise. The detector narrows this blind spot; it does not close it.
 *
 * FALSE POSITIVES ARE ACCEPTED BY DESIGN. 'gemma-3' is listed even though every
 * gemma-3 variant publishes the same 131,072 — so 'gemma-3-4b' will warn while
 * its inherited window is right. That trade is deliberate: a false positive
 * costs one verification, a false negative costs days of silent wrong-window
 * compaction (the bug that produced this file). Fail toward warning.
 */
const CTX_WINDOW_CATCH_ALL_KEYS: ReadonlySet<string> = new Set([
  'grok-4', 'gpt-5', 'gpt-4',
  'kimi', 'k3', 'minimax',
  'llama3', 'mistral', 'mixtral', 'deepseek', 'qwen', 'phi',
  'gemma-3',
]);

/**
 * Pure classifier behind resolveContextWindow(). Exposed so diagnostics can
 * probe fleet health WITHOUT polluting the runtime counter below.
 */
// ── Live catalog tier (INJECTED, not read from the DB here) ────────────────
// Populated by model-catalog.hydrateContextWindows() from
// model_catalog.context_window — the value the provider declares via
// /model/info, or one we observed from an overflow error.
//
// INJECTION rather than a direct getDb() read, deliberately, for three reasons:
//   1. HOT PATH. classifyContextWindow runs on every compaction check and on
//      every gateway child-env build. A Map lookup is free; a query is not.
//   2. PURITY. The two test files that pin this table (ctx-window-drift,
//      fleet-ctx-window) call it directly with no DB. An empty map means they
//      exercise exactly the old behaviour, so the static table stays honestly
//      covered instead of being shadowed by whatever the live DB happens to hold.
//   3. BLAST RADIUS. applyGatewayEnv asserts this number as
//      CLAUDE_CODE_MAX_CONTEXT_TOKENS with autocompact DISABLED, so a wrong
//      value is a hard 400, not a soft compaction. An explicit feed is
//      auditable; an ambient DB read is not.
//
// Keyed by BARE lowercased id (provider prefix stripped) to match the lookup
// below — 'bumblebee/qwen3-8b' and 'qwen3-8b' must resolve identically.
const _catalogWindows = new Map<string, number>();

/** Replace the live catalog tier wholesale. Called after each catalog refresh. */
export function setCatalogContextWindows(entries: Iterable<[string, number]>): void {
  _catalogWindows.clear();
  for (const [model, window] of entries) {
    if (!model || !Number.isFinite(window) || window <= 0) continue;
    const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
    _catalogWindows.set(bare.toLowerCase(), Math.floor(window));
  }
}

/** How many models currently carry a live window. Diagnostics/tests. */
export function getCatalogContextWindowCount(): number {
  return _catalogWindows.size;
}

export function classifyContextWindow(model: string | undefined, fallback: number): CtxResolution {
  if (!model) return { kind: 'fallback', key: null, window: fallback };
  const bare  = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  const lower = bare.toLowerCase();
  // Live catalog first — an exact id match from the serving backend beats any
  // prefix guess. No prefix matching here ON PURPOSE: a catalog entry is a
  // claim about one specific model id, and prefix-extending it would recreate
  // the exact catch-all failure documented below with worse consequences.
  const live = _catalogWindows.get(lower);
  if (live !== undefined) return { kind: 'catalog', key: lower, window: live };
  let best = '';
  for (const key of Object.keys(MODEL_CTX_WINDOWS)) {
    if (lower.startsWith(key) && key.length > best.length) best = key;
  }
  if (!best) return { kind: 'fallback', key: null, window: fallback };
  const weakCatchAll = CTX_WINDOW_CATCH_ALL_KEYS.has(best) && lower.length > best.length;
  return { kind: weakCatchAll ? 'catch-all' : 'specific', key: best, window: MODEL_CTX_WINDOWS[best] };
}

export function resolveContextWindow(model: string | undefined, fallback: number): number {
  if (!model) return fallback;
  const res = classifyContextWindow(model, fallback);
  // 'catalog' is the STRONGEST tier (the backend's own number), so it is not
  // weak — without this it would be recorded as a fallback and the drift
  // detector would warn loudest about the models it just resolved correctly.
  if (res.kind !== 'specific' && res.kind !== 'catalog') recordWeakCtxResolution(model, res);
  return res.window;
}

// ── Weak-resolution observability (runtime fleet-drift detector) ────────────
// MODEL_CTX_WINDOWS is a static table; the live fleet drifts faster than it
// (grok-4.6 → grok-4.7 x5 took 3 days to notice). resolveContextWindow()
// records every weak lookup here — BOTH the true fallback and the catch-all,
// which is the one that hides because it returns a real number. Consumed by
// src/diagnostics/memory-check.ts, which WARNs against the live agents table.
// Per-process and monotonic — same contract as getUnresolvedAgeCount() in
// memory-scorer.ts: a smoke-test signal, not a live gauge. The consumer ships
// in the same commit as this counter by deliberate policy (unresolvedAgeCount
// originally shipped incrementing into the void — a getter without a reader
// is dead telemetry).
//
// UNBOUNDED BY DESIGN, bounded in practice by the CALLERS. The Map is never
// evicted, so cardinality is exactly "distinct model ids seen this process".
// Every caller was enumerated and all are DB/config-sourced, never raw user
// text: maybeCompactHistory (5 alfred.ts call sites, all passing
// agentRecord?.model) and applyGatewayEnv in providers/claude-cli (opts.model,
// tracing to agentRecord?.model || r.defaultModel). Both read agents.model,
// currently 12 distinct values. The only growth vector is an operator
// repeatedly writing novel strings into agents.model — admin-only, and it
// would show up in this very counter. Add an eviction policy before wiring
// any caller that can pass an attacker- or user-supplied model id.

export interface WeakCtxResolution {
  /** Bare (provider-stripped, lowercased) model id, as first seen. */
  model: string;
  /** 'catch-all' = generic family key; 'fallback' = no key matched at all. */
  kind:  'catch-all' | 'fallback';
  /** The winning catch-all key, or null for a true fallback. */
  key:   string | null;
  /** How many times this id resolved weakly in this process. */
  count: number;
}

const _weakCtxResolutions = new Map<string, WeakCtxResolution>();

function recordWeakCtxResolution(model: string, res: CtxResolution): void {
  const bare = model.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  const id = bare.toLowerCase();
  const prev = _weakCtxResolutions.get(id);
  if (prev) { prev.count++; return; }
  _weakCtxResolutions.set(id, {
    model: id,
    kind:  res.kind === 'catch-all' ? 'catch-all' : 'fallback',
    key:   res.kind === 'catch-all' ? res.key : null,
    count: 1,
  });
}

export function getWeakCtxResolutionCount(): number {
  let n = 0;
  for (const r of _weakCtxResolutions.values()) n += r.count;
  return n;
}

/** Offending ids + counts, most-observed first. */
export function getWeakCtxResolutions(): WeakCtxResolution[] {
  return [..._weakCtxResolutions.values()].sort((a, b) => b.count - a.count);
}

export function resetWeakCtxResolutions(): void { _weakCtxResolutions.clear(); }

// ── Generic history slice (caller-provided projection) ──────────────────────

export interface HistoryTurn {
  role: 'user' | 'assistant' | 'system' | 'tool';
  text: string;
  /**
   * True serialized char cost of the source message, when it exceeds `text`.
   *
   * Anthropic histories carry `tool_use` / `tool_result` content blocks, and
   * the converters render only the `text` blocks into `text` — deliberately,
   * because raw tool JSON is noise in a summarizer prompt. But those blocks
   * are still paid for on the wire. Measured: a tool_result turn holding 4 000
   * chars of output rendered as `text: ''` and so counted as ZERO tokens, so a
   * tool-heavy session could sit far above the trigger while the compactor
   * believed it was nearly empty — an under-trigger independent of the budget
   * bug this field was added alongside.
   *
   * Keeping weight separate from text is the point: accounting gets the honest
   * number, the summarizer still gets clean prose.
   */
  chars?: number;
}

/** Estimated tokens for one turn, charging the true serialized weight. */
export function turnTokens(t: HistoryTurn): number {
  const chars = Math.max(t.chars ?? 0, t.text.length);
  return Math.ceil(chars / 4);
}

export interface CompactionPlan {
  /**
   * Indices into the caller's history array. Replace the inclusive range
   * [from, to] with `replacement`. `from` is always 1 (we never touch the
   * system prompt at index 0).
   */
  from:        number;
  to:          number;
  /** The single synthetic message to splice in. Caller wraps it in its own type. */
  replacement: { role: 'system'; text: string };
  /** What got persisted — for telemetry. */
  summaryWritten: { memory_id?: string; vault_path?: string };
  /** Tokens estimated to have been removed (rough). */
  tokensReclaimed: number;
  /** Tokens estimated to remain after compaction. */
  tokensRemaining: number;
}

// ── Public entry ────────────────────────────────────────────────────────────

export interface MaybeCompactInput {
  history:      HistoryTurn[];
  agentId?:     string | null;
  agentName?:   string | null;
  sessionId?:   string | null;
  /** The new user message about to be appended. Used to retrieve relevant memory. */
  newUserText?: string;
  /** The model being used — drives per-model context-window lookup. */
  model?:       string;
}

/**
 * Returns null when no compaction is needed. Otherwise runs the LLM
 * summarizer + memory retrieval and returns a splice plan.
 *
 * Ratio-based logic (default):
 *   trigger  = contextWindow * triggerRatio  (e.g. 200k * 0.70 = 140k)
 *   target   = contextWindow * targetRatio   (e.g. 200k * 0.75 = 150k)
 *
 * We remove the oldest possible turns so that remaining tokens ≈ target,
 * but we always keep at least `keepRecentMin` turns and never compact
 * more than `maxCompactTurns` in a single pass.
 */
export async function maybeCompactHistory(input: MaybeCompactInput): Promise<CompactionPlan | null> {
  if (!config.compaction.enabled) return null;
  // Never splice a history array the agent loop is already iterating over.
  //
  // This used to gate on isTurnFinished(), which deadlocked: routes.ts calls
  // startTurn() before invoking the agent, and every compaction call site sits
  // at the TOP of a chatStream* variant — before the loop — so a turn was
  // always registered and unfinished. Result: compaction never ran in
  // production (0 hive_mind events carrying a real session_id, 279 skip lines
  // in three days). isCompactionSafe() permits that first pre-loop call and
  // refuses every later one, which is the splice the guard actually exists for.
  if (input.sessionId && !isCompactionSafe(input.sessionId)) {
    logger.debug('compactor: skipped, compaction already taken this turn', { sessionId: input.sessionId });
    return null;
  }
  // Consume the per-turn budget on GATE PASS, not on success — a pass that
  // produces no plan must still block a later mid-loop attempt.
  if (input.sessionId) markCompactionGateUsed(input.sessionId);
  const { history } = input;
  if (history.length < 2) return null;

  // Count the message that is ABOUT to be appended. It is not in `history`
  // yet, so excluding it let compaction cut to target, report success, and
  // then have the incoming turn land on top of the freshly-trimmed array in
  // the same turn. Discord inlines attachment bodies into the message text,
  // so one incoming message can be six figures of chars on its own.
  const totalTokens = estimateHistoryTokens(history) + estimateTokens(input.newUserText ?? '');
  const cw = resolveContextWindow(input.model, config.compaction.contextWindow);

  let shouldCompact: boolean;
  let targetTokens: number;
  let keepRecent: number;
  // Hoisted purely so telemetry can record the threshold that actually fired.
  // 0 means legacy absolute mode, which has no derived trigger.
  let triggerFired = 0;

  if (cw > 0) {
    // Budget-derived mode. The trigger comes from historyBudgetChars() — the
    // SAME number capHistoryByBytes() enforces — so compaction always gets a
    // chance before the byte cap starts deleting. See the ordering invariant
    // in token-guard.ts: this used to be `cw * triggerRatio`, which for a
    // 1M-window model sat 5.8x above the cap and so could never be reached.
    const triggerTokens = compactionTriggerTokens(cw);
    // Target is a fraction OF THE TRIGGER, not of the window. Expressed
    // against the window it was 0.75 while the trigger was 0.70 — target
    // above trigger, so `remaining > targetTokens` below could never fire,
    // the deepening loop was dead, and the cut fell through to keepRecent
    // plus the 60-turn ceiling. Deriving it from the trigger makes
    // `target < trigger` arithmetic rather than a convention, which gives
    // real hysteresis: cut well under, then stay quiet until it climbs back.
    const targetOfTrigger = Math.min(0.95, Math.max(0.3, config.compaction.targetRatio));
    targetTokens = Math.floor(triggerTokens * targetOfTrigger);
    shouldCompact = totalTokens > triggerTokens;
    triggerFired = triggerTokens;
    keepRecent = Math.max(config.compaction.keepRecentMin, config.compaction.keepRecent);
  } else {
    // Legacy absolute-threshold fallback
    shouldCompact =
      history.length >= config.compaction.turnThreshold ||
      totalTokens >= config.compaction.tokenThreshold;
    targetTokens = config.compaction.tokenThreshold;
    keepRecent = Math.max(2, config.compaction.keepRecent);
  }

  if (!shouldCompact) return null;

  // Skip system prompt at index 0; keep tail of size `keepRecent`.
  const from = 1;

  // Determine how many turns we need to cut to get under targetTokens.
  let to = history.length - 1 - keepRecent;
  if (to < from) {
    // History too short to compact meaningfully; but we're over threshold,
    // so force a minimal compaction (keep only system + last user/assistant).
    to = from;
  }

  let chainedSummaries: string[] | null = null;   // budget mode only
  let passes = 0;

  if (cw > 0) {
    // Cut ONLY as much as needed to land at/below targetTokens.
    //
    // The previous implementation always cut [from .. len-1-keepRecent] on any
    // trigger, then capped the cut at maxCompactTurns "and let the next turn
    // trigger again". That catch-up never comes: isCompactionSafe() allows ONE
    // compaction per registered turn, so a backlog wider than the cap never
    // converged — the session stayed over threshold indefinitely and the byte
    // cap had to delete the overflow instead, unsummarized.
    //
    // Sub-pass bound: each pass feeds summarizeRange(), which hard-caps its LLM
    // input at 64K chars. Packing ~56K chars of turn text per pass leaves
    // headroom for the [role] prefixes and the instruction, so every summarizer
    // call stays bounded however many turns the cold range holds — the property
    // maxCompactTurns was trying, and failing, to guarantee by count.
    const SUBRANGE_CHAR_BUDGET = 56_000;

    // Deep-cut boundary. The tail is protected BY COUNT, not by size — a
    // handful of pathologically large recent messages can alone exceed the
    // target, in which case no legal cut exists and the session is stuck. If
    // even a max-depth count-floor cut leaves us over target, deepen the cut
    // to keep only the very last turn raw. (The anthropic/openai splice
    // extenders still pull dangling tool pairs into the cold range, so
    // boundary tool_use/tool_result pairing stays intact.)
    let toMax = Math.max(from, history.length - 1 - config.compaction.keepRecentMin);
    if (totalTokens - estimateRangeTokens(history.slice(from, toMax + 1)) > targetTokens) {
      const deepest = history.length - 2;
      if (deepest > toMax) {
        logger.warn('compactor: keep-recent tail alone exceeds target; cutting below keepRecentMin', {
          sessionId:  input.sessionId ?? null,
          tailTokens: estimateRangeTokens(history.slice(deepest + 1)),
          targetTokens,
        });
        toMax = deepest;
      }
    }

    // Start with an empty cold range and extend only as far as the overage
    // demands, so a cut is never wider than the budget actually requires.
    to = from - 1;
    let remaining = totalTokens;
    chainedSummaries = [];
    while (remaining > targetTokens && to < toMax) {
      // Pack the next sub-range greedily up to the char budget, always >= 1
      // turn so the loop makes progress even on a single oversized message.
      let end = to + 1;
      let chars = 0;
      while (end <= toMax && (chars < SUBRANGE_CHAR_BUDGET || end === to + 1)) {
        chars += history[end].text.length;
        end++;
      }
      const sub       = history.slice(to + 1, end);
      const subTokens = estimateRangeTokens(sub);
      const subSummary = await summarizeRange(sub);
      passes++;
      if (!subSummary || subSummary.trim().length < 20) {
        // Do not advance the cut across a failed summary. Chained summaries
        // from earlier passes are still spliced — partial convergence beats
        // none — and with zero passes we fall through to the null return below.
        logger.warn('compactor: summarizer returned too little content; stopping chain', {
          passes, turnsCutSoFar: to - from + 1,
        });
        break;
      }
      chainedSummaries.push(subSummary);
      to = end - 1;
      remaining -= subTokens;
    }
    logger.debug('compactor: cut planned', {
      from, to, passes, totalTokens, targetTokens, remaining,
      converged: remaining <= targetTokens,
    });
    if (to < from) return null;   // nothing summarized — nothing to splice
  }

  const cold = history.slice(from, to + 1);
  if (cold.length === 0) return null;

  let summary: string;
  if (chainedSummaries) {
    // Budget mode already summarized the cold range, one summary per sub-pass,
    // chained oldest-first. Parts are labelled only when there is more than
    // one, so the single-pass shape stays identical to summaries already
    // riding in live sessions.
    summary = chainedSummaries.length === 1
      ? chainedSummaries[0]
      : chainedSummaries.map((s, i) => `### Part ${i + 1} of ${chainedSummaries!.length}\n${s}`).join('\n\n');
  } else {
    // Legacy absolute-threshold mode: one call over the whole cold range.
    summary = await summarizeRange(cold);
    if (!summary || summary.trim().length < 20) {
      logger.warn('compactor: summarizer returned too little content; skipping');
      return null;
    }
  }

  // Sequential, not Promise.all: the retrieval query is now DERIVED from the
  // working state (see buildRetrievalQuery). summarizeRange above is already
  // sequential and is the slow call, so the added cost is one retrieval
  // (~700ms measured) on a post-turn background path. Worth it — the parallel
  // version could only ever query the bare last user message.
  const workingState  = await extractWorkingState(history, keepRecent);
  const relevantBlock = await buildRelevantMemoryBlock(
    buildRetrievalQuery(workingState, history, keepRecent, input.newUserText),
    input.agentId ?? null,
  );

  // Persist the summary as a session_summary memory — ONE row per session,
  // rewritten in place on each pass (see upsertCompactionSummary).
  let summaryRef: { memory_id?: string; vault_path?: string } = {};
  try {
    summaryRef = await upsertCompactionSummary({
      summary,
      agentId:   input.agentId ?? null,
      agentName: input.agentName ?? null,
      sessionId: input.sessionId ?? null,
    });
  } catch (err) {
    logger.warn('compactor: summary persist failed', { error: (err as Error).message });
  }

  const tokensReclaimed = estimateRangeTokens(cold);
  const tokensRemaining = totalTokens - tokensReclaimed;

  const replacementText =
    (workingState ? workingState + '\n' : '') +
    `[Prior context (auto-compacted ${cold.length} turns, ~${tokensReclaimed} tokens)]\n` +
    summary +
    relevantBlock;

  try {
    logHive('memory_extracted',
      `auto-compacted ${cold.length} turns into a summary`,
      input.agentId ?? undefined,
      {
        source:                  'auto_compact',
        turns:                   cold.length,
        // The sub-pass count is the only DURABLE evidence that the deepening
        // loop ran. Target used to sit above trigger, so that loop was
        // unreachable and every event was one blind whole-range cut; `passes
        // > 1` is how you tell real convergence from that. It reached the
        // debug log but not this row, which left the fix unverifiable from
        // telemetry after the log rotates. 0 in legacy absolute mode.
        passes,
        tokens_before:           totalTokens,
        tokens_reclaimed:        tokensReclaimed,
        tokens_remaining:        tokensRemaining,
        // Durable proof of the ordering invariant: trigger must stay strictly
        // below the byte cap, or tier 2 deletes before tier 1 summarizes.
        // Recording the threshold that actually fired means a future
        // regression is visible in the row itself, not only by re-deriving it
        // from whatever config happened to be live at the time.
        trigger_tokens:          triggerFired,
        target_tokens:           targetTokens,
        memory_id:               summaryRef.memory_id,
        vault_path:              summaryRef.vault_path,
        session_id:              input.sessionId ?? null,
        working_state_extracted: workingState.length > 0,
      });
  } catch { /* hive logging is best-effort */ }

  return {
    from,
    to,
    replacement:     { role: 'system', text: replacementText },
    summaryWritten:  summaryRef,
    tokensReclaimed,
    tokensRemaining,
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

export function estimateHistoryTokens(history: HistoryTurn[]): number {
  let total = 0;
  for (const t of history) total += turnTokens(t);
  return total;
}

function estimateRangeTokens(slice: HistoryTurn[]): number {
  return estimateHistoryTokens(slice);
}

// INSTRUCTION PLACEMENT — measured, do not move back into `role: 'system'`.
// A 5-needle recall benchmark over a real 15.9k-token transcript (2026-09-25):
//   gemini-3.1-flash-lite  system -> 3.33/5 [4,4,2]   instruction-last -> 4.00/5 [4,4,4]
//   gemini-2.5-flash-lite  system -> 2.00/5 [2,2,2]   instruction-last -> 3.00/5 [3,3,3]
//   gemma-3-4b             system -> 1.00/5 (+fabricated content)  instruction-last -> 4.00/5
// With a long transcript the system-role instruction gets buried and recency wins.
// Gemma has no native system role at all, which is why it degrades to answering
// the last user turn instead of summarising. Keeping the instruction in the
// recency position is model-agnostic and removed the run-to-run variance.
const SUMMARIZE_INSTRUCTION =
  'You are compressing the conversation above so an agent can keep working with reduced context. ' +
  'Output a tight Markdown summary that preserves: open questions, unresolved decisions, established preferences, ' +
  'concrete commitments / TODOs, and any constraints or rules the user stated. Skip greetings, repetition, and resolved chitchat. ' +
  'Use short bulleted sections. Aim for 400-800 words. Do not invent — every claim must trace to the transcript above. ' +
  'Do NOT answer the last question in the transcript; summarise the whole thing.';

/**
 * Drop a previous compaction's re-injected memory list before re-summarising.
 *
 * The compacted block is spliced in at history index 1 (see compactAnthropic /
 * compactOpenAi in src/agent/alfred.ts). The NEXT compaction's cold range also
 * starts at index 1 — so without this, every retrieved memory line gets fed
 * back through the summariser and laundered into summary prose, where no
 * relevance floor can ever reach it again. One bad row survives for the life
 * of the session and compounds on each pass.
 *
 * The summary itself is deliberately left in — chaining summaries IS how
 * compaction works. Only the memory list is dropped, and it is re-retrieved
 * fresh (against a fresh query, through the floor) on every pass anyway.
 *
 * Anchored on the literal header rather than a new sentinel because live
 * sessions already carry blocks written with it; a new marker would mean
 * supporting both forms forever.
 */
export function stripReinjectedMemories(text: string): string {  // exported for compactor-relevance.test.ts
  const at = text.indexOf(RELEVANT_MEMORY_HEADER);
  return at === -1 ? text : text.slice(0, at).trimEnd();
}

/** Stable, session-scoped title. Exported so the test can assert the upsert key. */
export function compactionSummaryTitle(sessionId: string | null): string {
  return sessionId
    ? `Compacted context — session ${sessionId.slice(0, 8)}`
    : `Compacted context — ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`;
}

/** An auto-compact summary row carries both tags; a manual save_session_summary does not. */
function isAutoCompactRow(row: { tags?: unknown }): boolean {
  const t = row.tags;
  const arr: unknown[] = Array.isArray(t)
    ? t
    : typeof t === 'string' ? (() => { try { const p = JSON.parse(t); return Array.isArray(p) ? p : []; } catch { return []; } })()
    : [];
  return arr.includes('auto_compact');
}

/**
 * Write ONE session_summary row per session and rewrite it in place thereafter.
 *
 * Every compaction used to INSERT a fresh row under a timestamped title, so a
 * long session accumulated one row per pass — 66 for the worst live session,
 * 127 redundant rows across 14 sessions. Every title was unique by construction,
 * so title-based dedup could never merge a single one of them.
 *
 * Replacing is NOT lossy, and that is the load-bearing fact. The compacted block
 * is spliced in at history index 1 and the next pass's cold range also starts at
 * index 1 — so pass N's summariser input CONTAINS pass N-1's summary. Each
 * summary already supersedes its predecessor; keeping both stored the same
 * narrative twice, once truncated.
 *
 * Deliberately NOT pushed down into saveSessionSummaryTool: that chaining
 * invariant is a property of this call site. A manual save_session_summary from
 * an agent carries no such guarantee, so replacing one WOULD lose content — hence
 * the auto_compact tag check before adopting an existing row.
 *
 * A null sessionId (no upsert key) falls back to the old insert-per-pass
 * behaviour under a timestamped title. Those are already the minority and a
 * session is detached — session_id nulled — only when it is deleted, which is
 * after its last compaction.
 */
export async function upsertCompactionSummary(opts: {   // exported for compactor-summary-upsert.test.ts
  summary:   string;
  agentId:   string | null;
  agentName: string | null;
  sessionId: string | null;
}): Promise<{ memory_id?: string; vault_path?: string }> {
  const title = compactionSummaryTitle(opts.sessionId);

  if (opts.sessionId) {
    try {
      const { getMemoryStore } = await import('./memory-store');
      const store = await getMemoryStore();
      const existing = (await store.listMemoryIndex({
        type: 'session_summary', sessionId: opts.sessionId, limit: 20, order: 'asc',
      })).find(isAutoCompactRow);
      if (existing) {
        // updateMemory re-enqueues the embedding job on a content change, so the
        // vector tracks the rewritten summary instead of the first pass's text.
        await store.updateMemory(existing.id, { title, summary: opts.summary });
        return { memory_id: existing.id };
      }
    } catch (err) {
      // Lookup unavailable (store outage). Fall through and insert: an extra row
      // is strictly better than dropping the summary this pass produced.
      logger.debug('compactor: summary upsert lookup failed, inserting', { error: String(err) });
    }
  }

  const wrote = await saveSessionSummaryTool({
    summary:    opts.summary,
    title,
    tags:       ['auto_compact', 'session_summary'],
    importance: 0.6,
    agent_id:   opts.agentId,
    agent_name: opts.agentName,
    session_id: opts.sessionId,
  });
  return { memory_id: wrote.memory_id, vault_path: wrote.vault_path };
}

async function summarizeRange(turns: HistoryTurn[]): Promise<string> {
  const transcript = turns
    .map(t => `[${t.role}] ${stripReinjectedMemories(t.text)}`)
    .join('\n\n')
    .slice(0, 64000);  // hard cap to keep the summarizer call bounded

  const model = config.compaction.model ?? config.background.model ?? config.voidai.model;
  try {
    const resp = await bgChatCompletion({
      model,
      max_tokens:  2000,
      temperature: 0.2,
      messages: [
        {
          role: 'user',
          content: `[TRANSCRIPT]\n${transcript}\n\n[END TRANSCRIPT]\n\n${SUMMARIZE_INSTRUCTION}`,
        },
      ],
    }, { preferGemini: true, openrouterModel: config.background.geminiModel, label: 'compactor:summarize' });
    return resp.choices[0]?.message?.content?.trim() ?? '';
  } catch (err) {
    logger.warn('compactor: summarizer LLM failed', { error: (err as Error).message });
    return '';
  }
}

/**
 * Retrieval query for the re-injected memory block.
 *
 * WAS `input.newUserText` — the single new user message, alone. That is the
 * defect the user reported as "irrelevant memories chucked into context": on
 * this box a large share of user turns are bare acknowledgements ("go", "ok go
 * ahead", "status check", "anything else"), and a 2-word query against an 80k
 * row vector store returns arbitrary nearest neighbours. Measured 2026-10-12,
 * 10 real short turns from a live transcript, limit=3:
 *
 *   "go"               -> [preference] Felicity Working Directory      0.846
 *                         [insight]    Decoupling Lovable Sheets GW    0.198
 *   "anything else"    -> [procedural] Hard-fencing systemd cgroups    0.732
 *                         [insight]    Quarantine needs dir-level ...  0.609
 *   "status check"     -> [procedure]  Raphtalia Notes Hub Setup       0.796
 *   "alright its restarted" -> 3 rows, all < 0.29
 *
 * 14 of 30 rows scored under the 0.58 pre-injection floor. The floor below is
 * necessary but NOT sufficient — note that the systemd/quarantine/Raphtalia
 * rows all PASS it while being plainly unrelated, because the composite is
 * 0.6*relevance + 0.4*baseline and a thin query lets a popular row's baseline
 * carry it. A thin query cannot be rescued by a threshold; it has to stop
 * being thin.
 *
 * So the query is composed from what the conversation is actually about:
 *   1. the distilled Task/Last-completed/Next-action block, which is the best
 *      one-paragraph statement of the session's current work AND is already
 *      paid for by extractWorkingState() — no new LLM call, and
 *   2. the warm tail (the turns we are keeping), which is the "last few
 *      messages" half, and
 *   3. the new user text, which is the trigger but not the whole signal.
 *
 * Deliberately NOT a stopword/acknowledgement classifier. Classifying "is this
 * message substantive" is brittle and was the wrong shape of fix — composing a
 * richer query makes a thin trigger harmless without having to detect it.
 */
export function buildRetrievalQuery(   // exported for compactor-relevance.test.ts
  workingState: string,
  history:     HistoryTurn[],
  keep:        number,
  newUserText: string | undefined,
): string {
  const parts: string[] = [];
  // Strip the display chrome extractWorkingState wraps around the raw block —
  // the "review it before continuing" footer is instruction text, not signal.
  if (workingState) {
    const inner = workingState
      .replace(/^\[Active Task[^\]]*\]\n?/, '')
      .replace(/\nContext: A summary of all prior work[\s\S]*$/, '')
      .trim();
    if (inner) parts.push(inner);
  }
  // Per-part cap so one long assistant turn cannot dominate the embedding.
  for (const t of history.slice(Math.max(1, history.length - keep))) {
    if (t.text?.trim()) parts.push(t.text.trim().slice(0, 500));
  }
  if (newUserText?.trim()) parts.push(newUserText.trim().slice(0, 500));
  // workingState is pushed first for two reasons: the overall cap can never
  // truncate it away, AND the lexical pass inside searchStore truncates the
  // query at 512 chars for URL safety (observed: "lexical query truncated for
  // URL safety ... cap:512"). So the two retrieval passes deliberately see
  // different amounts of this string — lexical gets the distilled task state,
  // vector gets the full window. That is fine: the merge is max-blend, i.e.
  // strongest evidence of relevance wins, so a richer vector query cannot be
  // dragged down by the shorter lexical one. Ordering is load-bearing.
  return parts.join('\n').replace(/\s+/g, ' ').trim().slice(0, 2000);
}

/** Marker for the re-injected memory list. Also the strip anchor in summarizeRange. */
const RELEVANT_MEMORY_HEADER = '[Relevant memories]';

async function buildRelevantMemoryBlock(query: string, agentId: string | null): Promise<string> {
  const limit = Math.max(0, config.compaction.reinjectMemories);
  if (limit === 0) return '';
  // Defence in depth. With the warm tail folded in by buildRetrievalQuery a
  // thin query is now nearly unreachable, but a floor on signal is cheap and a
  // 2-char query is strictly worse than injecting nothing.
  if (query.replace(/\s/g, '').length < 24) {
    logger.debug('compactor: retrieval query too thin, skipping memory re-injection', {
      chars: query.replace(/\s/g, '').length,
    });
    return '';
  }
  try {
    const result = await retrieve({ query, agentId, limit });
    if (result.total === 0) return '';
    // Same floor, same config key, as the per-turn pre-injection path in
    // memory-tools.ts. This function previously injected result.raw unfiltered,
    // so raising MEMORY_PREINJECT_MIN_SCORE to 0.58 on 2026-10-08 fixed exactly
    // ONE of the two injectors — this one kept admitting everything the store
    // returned above its raw 0.30 cosine. Read the floor from config.memory
    // rather than config.compaction on purpose: two different thresholds for
    // "is this memory relevant enough to show a model" is a bug generator.
    const minScore = Number.isFinite(config.memory.preinjectMinScore)
      ? config.memory.preinjectMinScore
      : 0;
    // `?? 0` is fail-CLOSED, deliberately diverging from memory-tools.ts which
    // uses `?? 1`. There, a test pins "hits must never silently vanish" and the
    // type makes score mandatory, so fail-open is a guarded choice. Here there
    // is no such invariant and this block is purely additive context — dropping
    // a scoreless row costs nothing, injecting one defeats the filter.
    const all  = result.raw.slice(0, limit);
    const kept = minScore > 0 ? all.filter(h => (h.score ?? 0) >= minScore) : all;
    if (kept.length === 0) {
      logger.debug('compactor: all retrieved memories below floor, injecting none', {
        considered: all.length, minScore,
      });
      return '';
    }
    if (kept.length < all.length) {
      logger.debug('compactor: dropped low-scoring memories from re-injection', {
        kept: kept.length, dropped: all.length - kept.length, minScore,
      });
    }
    const lines: string[] = ['', '', RELEVANT_MEMORY_HEADER];
    for (const h of kept) {
      const tag = h.type ? `[${h.type}]` : '';
      const where = h.memory_id ? ` (${h.memory_id})` : '';
      lines.push(`- ${tag} ${h.title}${where} — ${h.summary.slice(0, 200)}`);
    }
    return lines.join('\n');
  } catch (err) {
    logger.warn('compactor: relevant-memory retrieve failed', { error: (err as Error).message });
    return '';
  }
}

async function extractWorkingState(history: HistoryTurn[], keep: number): Promise<string> {
  if (!config.compaction.extractWorkingState) return '';

  // Warm tail + 4 turns before the splice point — where current state lives.
  const to          = history.length - 1 - keep;
  const windowStart = Math.max(1, to - 3);
  const window      = history.slice(windowStart);
  if (window.length === 0) return '';

  const transcript = window
    .map(t => `[${t.role}] ${t.text}`)
    .join('\n\n')
    .slice(0, 16000);

  const model = config.compaction.model ?? config.background.model ?? config.voidai.model;
  try {
    const resp = await bgChatCompletion({
      model,
      max_tokens:  300,
      temperature: 0,
      messages: [
        {
          // Instruction last — same measured reason as SUMMARIZE_INSTRUCTION above.
          role: 'user',
          content:
            `[TRANSCRIPT]\n${transcript}\n\n[END TRANSCRIPT]\n\n` +
            'Extract the active working state from the conversation above so an agent can ' +
            'resume without losing its place. Output ONLY this block (no prose, no explanation):\n\n' +
            'Task: <what the agent is currently working on — one sentence>\n' +
            'Last completed: <most recent step finished — one sentence, or "none">\n' +
            'Next action: <the immediate next step — one sentence>\n' +
            'Blockers: <anything blocking progress, or "none">\n\n' +
            'If there is no active task in progress, output exactly: NO_ACTIVE_TASK',
        },
      ],
    }, { preferGemini: true, openrouterModel: config.background.geminiModel, label: 'compactor:working-state' });
    const raw = resp.choices[0]?.message?.content?.trim() ?? '';
    if (!raw || raw === 'NO_ACTIVE_TASK') return '';
    return `[Active Task — resumption state]\n${raw}\nContext: A summary of all prior work in this session is in [Prior context] immediately below — review it before continuing.`;
  } catch (err) {
    logger.warn('compactor: extractWorkingState failed', { error: (err as Error).message });
    return '';
  }
}

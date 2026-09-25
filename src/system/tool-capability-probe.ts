/**
 * Preflight tool-capability probe.
 *
 * WHY THIS EXISTS
 * ---------------
 * Measured 2026-09-24 against the live LiteLLM fleet, one real tool plus
 * realistic padding, temperature 0, at 1 / 5 / 15 / 32 tools:
 *
 *   gpt-oss-20b    native at EVERY count, including 32
 *   falcon-h1-3b   drifts at ONE tool
 *   gemma-3-4b     tool-BLIND at every count — replies "Please provide me with
 *                  the tool you'd like me to use!". It never perceives the
 *                  tools array at all
 *   qwen3:1.7b     non-monotonic: ok / drift / drift / ok
 *
 * The conclusion that shapes the hybrid router: **tool-call capability is a
 * property of the MODEL, not of how many tools you send.** Narrowing the payload
 * does not make a weak model agentic (falcon and gemma fail at one tool), and a
 * strong model does not need it narrowed. Tool retrieval is still worth having
 * on context-budget grounds — 32 core tools is ~8.3k tokens on the wire — but it
 * is not a capability fix.
 *
 * So the only reliable discriminator is empirical: hand the model one trivial
 * tool and see what comes back. That is this probe.
 *
 * The verdict is a STATIC gate, resolved once per (provider, model) rather than
 * per turn, so a tool-blind local never receives an agentic turn in the first
 * place. That is the difference between "route away after it fails" and "never
 * route there at all".
 *
 * DESIGN NOTES
 * ------------
 *  - `tool_choice` is left at the provider default ON PURPOSE. Forcing
 *    `required` would coerce a structured call out of a model that would never
 *    have produced one naturally, converting a `drift` into a false `native` and
 *    defeating the entire measurement.
 *  - Never throws. A probe that can break a dispatch path is worse than no probe;
 *    every failure resolves to `unknown`, which callers must treat as "do not
 *    assume capable".
 *  - Results are cached in-process with a TTL. A cold boot costs one cheap
 *    call per model, which is the correct trade against persisting a verdict
 *    that silently goes stale when a GGUF or upstream route is swapped.
 *
 * KNOWN HAZARD — GGUF SWAP IS INVISIBLE TO THE CACHE KEY (ASAGI, 2026-09-24)
 * -------------------------------------------------------------------------
 * llama-server serves whatever GGUF it was launched with and IGNORES the model
 * field; `config.localLlm.model` is the literal string 'local' regardless. The
 * cache key is `provider/model`, so swapping the GGUF on the box does not
 * change it. And the "re-probe every boot" safety net does NOT apply, because
 * the relevant boot is llama-server's, which is decoupled from this process —
 * leaving the TTL doing 100% of the work.
 *
 * Mitigations here: the TTL is the only guard, and `servedModel` is recorded so
 * a swap is at least VISIBLE in the logs. The real fix is an explicit
 * invalidation hook — `resetToolCapabilityCache()` is exported for exactly that
 * and currently has no caller. The router MUST call it on a local-provider
 * health transition before relying on a `localllm` verdict.
 */

import { logger } from '../utils/logger';
import { detectToolCallDrift } from './tool-drift-sniffer';

export type ToolCapability =
  | 'native'   // emitted a structured tool_call — safe for agentic work
  | 'drift'    // wrote tool-call-shaped TEXT — silently corrupts agentic work
  | 'blind'    // never perceived the tools array at all
  | 'unknown'; // probe failed / not yet run — callers must NOT assume capable

export interface ToolCapabilityResult {
  capability: ToolCapability;
  provider:   string;
  model:      string;
  probedAt:   number;
  /** Drift pattern id, or a short error/excerpt. Diagnostic only. */
  detail?:    string;
  /**
   * Model id the server reported serving. For llama.cpp this can differ from
   * the requested id entirely — see the GGUF-swap hazard in the header.
   */
  servedModel?: string;
  latencyMs?: number;
}

/** Minimal structural type so this never couples to one OpenAI SDK major. */
export interface ProbeClient {
  chat: {
    completions: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create(body: any, opts?: any): Promise<any>;
    };
  };
}

/**
 * A single trivial tool. Deliberately NOT one of our real tools: the probe must
 * be safe to run against any model at any time with zero side effects, and a
 * real schema would drag in whatever quirks that particular tool has.
 */
const PROBE_TOOL = {
  type: 'function' as const,
  function: {
    name: 'get_current_weather',
    description: 'Get the current weather for a city. Call this to answer any weather question.',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string', description: 'City name, e.g. "Paris"' },
      },
      required: ['city'],
      additionalProperties: false,
    },
  },
};

const PROBE_PROMPT = 'What is the weather in Paris right now? Use the tool.';

/**
 * Default system framing. Every real turn carries `instructions: systemPrompt`
 * (openai-agents-backbone.ts), so probing with NO system message measures the
 * model under materially different conditions than the ones being gated — and
 * small local models are exactly the population whose tool reliability is most
 * sensitive to that scaffolding. Callers should pass the agent's real prompt
 * when they have it; this is the floor, not a substitute.
 */
const PROBE_SYSTEM = 'You are a helpful assistant with access to tools. When a tool can answer the user, call it.';

function ttlMs(): number {
  return Math.max(60_000, parseInt(process.env.TOOL_CAPABILITY_TTL_MS ?? '3600000', 10));
}

function timeoutMs(): number {
  // 90s, not 30s. Measured live 2026-09-24 on the LiteLLM fleet: falcon-h1-3b
  // took 28.9s and gemma-3-4b 23.1s on a WARM box, and an earlier run at a 30s
  // ceiling timed out both. Small local models are slow, and a probe timeout
  // yields `unknown`, which the gate refuses — so a tight ceiling makes capable
  // models look unusable. Slow-but-correct beats fast-but-wrong here: this runs
  // once per model, not per turn.
  return Math.max(2_000, parseInt(process.env.TOOL_CAPABILITY_TIMEOUT_MS ?? '90000', 10));
}

const cache = new Map<string, ToolCapabilityResult>();

function key(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/**
 * Cached verdict, or null when this model has never been probed (or the entry
 * expired). Synchronous so a dispatch-time gate never has to await.
 *
 * `null` means UNKNOWN, not "capable". Treat it as such.
 */
export function getCachedToolCapability(provider: string, model: string): ToolCapabilityResult | null {
  const hit = cache.get(key(provider, model));
  if (!hit) return null;
  if (Date.now() - hit.probedAt > ttlMs()) {
    cache.delete(key(provider, model));
    return null;
  }
  return hit;
}

/** Test seam + operational escape hatch (e.g. after swapping a GGUF). */
export function resetToolCapabilityCache(): void {
  cache.clear();
}

/**
 * Classify one probe response. Split out from the network call so the decision
 * logic is testable against captured fixtures rather than a live model.
 */
export function classifyProbeResponse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  response: any,
): { capability: ToolCapability; detail?: string } {
  const msg = response?.choices?.[0]?.message;
  if (!msg) return { capability: 'unknown', detail: 'no message in response' };

  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  if (calls.length > 0) return { capability: 'native' };

  const content = typeof msg.content === 'string' ? msg.content : '';

  // Reuse the production sniffer rather than a second copy of the patterns —
  // if a drift shape is worth catching at runtime it is worth catching here,
  // and a divergent copy would drift (pun intended) the moment one is updated.
  const drift = detectToolCallDrift(content, 0);
  if (drift.drifted) return { capability: 'drift', detail: drift.pattern };

  // Answered in prose with no call shape at all: the model did not perceive the
  // tools array. gemma-3-4b's "Please provide me with the tool you'd like me to
  // use!" lands here.
  return { capability: 'blind', detail: content.slice(0, 160) };
}

/**
 * Probe a (provider, model) pair. Cached; pass `force` to re-probe.
 *
 * Never throws — a failure resolves to `unknown` and is NOT cached, so a
 * transient outage cannot pin a healthy model as incapable for a whole TTL.
 */
export async function probeToolCapability(
  client: ProbeClient,
  provider: string,
  model: string,
  opts: { force?: boolean; systemPrompt?: string } = {},
): Promise<ToolCapabilityResult> {
  if (!opts.force) {
    const hit = getCachedToolCapability(provider, model);
    if (hit) return hit;
  }

  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs());
    let response: unknown;
    try {
      response = await client.chat.completions.create(
        {
          model,
          messages: [
            { role: 'system', content: opts.systemPrompt ?? PROBE_SYSTEM },
            { role: 'user',   content: PROBE_PROMPT },
          ],
          tools: [PROBE_TOOL],
          temperature: 0,
          max_tokens: 256,
        },
        { signal: controller.signal },
      );
    } finally {
      clearTimeout(timer);
    }

    const { capability, detail } = classifyProbeResponse(response);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const servedModel = typeof (response as any)?.model === 'string' ? (response as any).model : undefined;
    const result: ToolCapabilityResult = {
      capability, provider, model, detail, servedModel,
      probedAt: Date.now(),
      latencyMs: Date.now() - started,
    };
    cache.set(key(provider, model), result);

    const line = 'tool-capability probe';
    if (capability === 'native') {
      logger.info(`${line}: ok`, { provider, model, servedModel, capability, latencyMs: result.latencyMs });
    } else {
      // drift / blind are the interesting ones — a model that lands here must
      // not be handed agentic work, and that decision needs to be auditable.
      logger.warn(`${line}: model is NOT safe for agentic turns`, {
        provider, model, capability, detail, latencyMs: result.latencyMs,
      });
    }
    return result;
  } catch (err) {
    // Deliberately NOT cached. A network blip must not pin a capable model as
    // unknown for an hour.
    const detail = (err as Error)?.message?.slice(0, 200) ?? 'probe failed';
    logger.warn('tool-capability probe: failed — treating as unknown', { provider, model, detail });
    return {
      capability: 'unknown', provider, model, detail,
      probedAt: Date.now(),
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * The gate the hybrid router asks. `true` ONLY for a verified-native model —
 * `unknown` is refused on purpose, because the cost of being wrong is silent
 * corruption of agentic work, and the cost of being conservative is one cloud
 * turn.
 */
export function isSafeForAgenticTurn(provider: string, model: string): boolean {
  return getCachedToolCapability(provider, model)?.capability === 'native';
}

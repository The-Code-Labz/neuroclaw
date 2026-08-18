import OpenAI from 'openai';
import { config } from '../config';
import { logger } from '../utils/logger';

let client: OpenAI | null = null;

// Venice prepends its own ~1k-token system prompt to every chat completion unless
// told otherwise. Measured live: an "You are Oracle." + one-line user turn costs
// 1106 prompt tokens with it on, 72 with it off. For agent traffic that is both a
// per-turn cost and a behavioural variable — a foreign system prompt sitting in
// front of the agent's own persona. NeuroClaw always supplies its own system
// prompt, so we opt out by default.
//
// This is applied in the client (not at a call site) deliberately: Venice traffic
// reaches four independent paths — the agents backbone, chat mode, canvas/engine
// and heartbeat — and all four resolve through getVeniceClient(). Patching one
// call site would leave the other three contaminated. The backbone's
// `providerData` passthrough exists for exactly this kind of quirk but only
// covers the backbone plane.
//
// Set VENICE_INCLUDE_SYSTEM_PROMPT=1 to restore Venice's default behaviour
// without a code change. A caller that sets its own venice_parameters wins.
// Some Venice model deployments cap the number of function definitions they
// accept and reject anything above it with a bare `400 "Invalid request
// parameters"` — no mention of tools, no count, nothing actionable. Measured
// live 2026-08-18 against `gemma-4-uncensored`:
//
//   20 tools ->  PASS      21 tools ->  400        (regardless of schema size:
//   21 *tiny* tools (649 prompt tokens total) fail just as hard as 21 real ones,
//   so it is a COUNT limit, not a token budget. Confirmed separately that the
//   model happily accepts a 6k-token prompt with no tools, and that Venice
//   advertises availableContextTokens=256000 for it — the advertised context is
//   not the constraint and cannot be used to predict this.)
//
// NeuroClaw ships 39 core tools, so an agent pinned to an affected model 400s on
// EVERY turn, permanently. Observed on `gemma-4-uncensored` and
// `google-gemma-4-31b-it`; NOT on `google-gemma-4-26b-a4b-it`, `venice-uncensored`,
// `llama-3.3-70b`, `mistral-31-24b`, `qwen3-235b`, `zai-org-glm-5` — i.e. it is
// per-deployment and cannot be inferred from the model family or the catalog.
//
// There is no capability flag for this, so it is discovered by observation: on a
// 400 for a request that carried more tools than the cap, retry once with a
// trimmed set and remember the model so later turns pre-trim and skip the wasted
// round trip. Fail-safe — it only ever engages on a response that was already a
// hard failure.
const VENICE_TOOL_CAP = Number(process.env.VENICE_TOOL_CAP?.trim() || 20);
const cappedModels = new Map<string, number>();

// Trimming must PROMOTE these. buildOpenAiTools() appends the meta tools LAST
// (`[...coreTools, ...buildMetaChatCompletionTools()]`), so a naive
// `tools.slice(0, cap)` drops precisely the escape hatch the agent needs to
// reach every non-core tool — turning a hard failure into a silently crippled
// agent, which is worse. Keeping them means a trimmed payload loses no
// capability: anything cut is still reachable via search_tools -> call_tool.
const TOOL_TRIM_PRIORITY = ['respond', 'search_tools', 'get_tool_schema', 'call_tool'];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function trimToolsForCap(tools: any[], cap: number): any[] {
  const keep = new Set(TOOL_TRIM_PRIORITY);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const name = (t: any) => t?.function?.name ?? '';
  const hatch = tools.filter(t => keep.has(name(t)));
  const rest  = tools.filter(t => !keep.has(name(t)));
  return [...hatch, ...rest].slice(0, cap);
}

async function veniceFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  // Only chat completions accept venice_parameters / tools; leave /models et al. untouched.
  if (!init?.body || typeof init.body !== 'string' || !/\/chat\/completions/.test(url)) {
    return fetch(input, init);
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    return fetch(input, init); // Non-JSON or unexpected shape — send untouched.
  }

  if (process.env.VENICE_INCLUDE_SYSTEM_PROMPT?.trim() !== '1') {
    const existing = body.venice_parameters as Record<string, unknown> | undefined;
    body.venice_parameters = { include_venice_system_prompt: false, ...(existing ?? {}) };
  }

  // The SDK has already set Content-Length for the ORIGINAL body. Any edit
  // changes its length, so a stale Content-Length makes the server wait for
  // bytes that never arrive — the request hangs and surfaces as an opaque
  // "Connection error." Drop it and let undici recompute.
  const send = (b: Record<string, unknown>) => {
    const headers = new Headers(init.headers as HeadersInit | undefined);
    headers.delete('content-length');
    return fetch(input, { ...init, body: JSON.stringify(b), headers });
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools = Array.isArray(body.tools) ? (body.tools as any[]) : null;
  const model = typeof body.model === 'string' ? body.model : '';

  // Already-known offender: pre-trim so we don't pay a doomed round trip.
  const knownCap = cappedModels.get(model);
  if (tools && knownCap != null && tools.length > knownCap) {
    body.tools = trimToolsForCap(tools, knownCap);
    return send(body);
  }

  const res = await send(body);

  // Only consider a retry when the request plausibly tripped the cap; a 400 on a
  // small payload is a genuine bad-parameter error and must surface unchanged.
  if (res.status !== 400 || !tools || tools.length <= VENICE_TOOL_CAP) return res;

  const trimmed = trimToolsForCap(tools, VENICE_TOOL_CAP);
  const retry   = await send({ ...body, tools: trimmed });
  if (!retry.ok) return retry; // Trim didn't help — surface the real error.

  cappedModels.set(model, VENICE_TOOL_CAP);
  logger.warn('venice: model rejected the tool payload — retried with a trimmed set', {
    model,
    sentTools: tools.length,
    cap: VENICE_TOOL_CAP,
    note: 'dropped tools remain reachable via search_tools -> call_tool',
  });
  return retry;
}

// Lazy init — must stay lazy so dotenv loads before we read env vars.
// Recreates the client when the API key changes at runtime (e.g. after a
// .env reload), so no config-watcher wiring is needed.
export function getVeniceClient(): OpenAI {
  const currentKey = config.venice.apiKey;
  if (!client || (client as any)._apiKey !== currentKey) {
    if (!currentKey) {
      logger.warn('Venice client created without API key - set VENICE_API_KEY in .env');
    }
    client = new OpenAI({ apiKey: currentKey, baseURL: config.venice.baseURL, fetch: veniceFetch });
    (client as any)._apiKey = currentKey;
  }
  return client;
}

// Call when API key changes at runtime (e.g. from config-watcher)
export function resetVeniceClient(): void {
  client = null;
}

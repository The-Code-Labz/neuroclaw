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
function veniceFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (process.env.VENICE_INCLUDE_SYSTEM_PROMPT?.trim() === '1') return fetch(input, init);
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  // Only chat completions accept venice_parameters; leave /models et al. untouched.
  if (!init?.body || typeof init.body !== 'string' || !/\/chat\/completions/.test(url)) {
    return fetch(input, init);
  }
  try {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    const existing = body.venice_parameters as Record<string, unknown> | undefined;
    body.venice_parameters = { include_venice_system_prompt: false, ...(existing ?? {}) };
    // The SDK has already set Content-Length for the ORIGINAL body. Adding
    // venice_parameters lengthens it, so a stale Content-Length makes the server
    // wait for bytes that never arrive — the request hangs and surfaces as an
    // opaque "Connection error." Drop the header and let undici recompute it.
    const headers = new Headers(init.headers as HeadersInit | undefined);
    headers.delete('content-length');
    return fetch(input, { ...init, body: JSON.stringify(body), headers });
  } catch {
    // Non-JSON or unexpected shape — send untouched rather than break the call.
    return fetch(input, init);
  }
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

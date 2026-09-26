/**
 * Local LLM client — llama.cpp (`llama-server`) on the local GPU box.
 *
 * DELIBERATELY SEPARATE FROM `ollama`.
 * -----------------------------------
 * The obvious shortcut is to repoint OLLAMA_BASE_URL at llama-server, since both
 * are OpenAI-compatible. Do not.
 *
 * HISTORY (2026-09-25, Oracle): this block used to say OLLAMA_BASE_URL pointed at
 * Ollama CLOUD and carried the sub-agent coding tier via SUBAGENT_OLLAMA_MODEL.
 * That is NO LONGER TRUE — the public host (ollama.neurolearninglabs.com) was dead
 * (404 on every path) and both settings were removed. `config.ollama` is now an
 * opt-in slot for a genuine local `ollama serve`, disabled unless OLLAMA_BASE_URL
 * is explicitly set. The old rationale is kept here only so nobody re-derives it
 * from a stale comment and "restores" a dead endpoint.
 *
 * The conclusion still stands for a different reason: one runtime per provider.
 * `ollama` and `llama-server` have different tool-calling semantics (see below),
 * different failure modes, and different tuning knobs. Sharing one config entry
 * means a change for one silently alters the other. Keeping `localllm` distinct
 * bounds the blast radius: the local box going down cannot affect cloud routing,
 * and it can be tuned (context, timeouts, tool-stripping) in isolation.
 *
 * NOTE: heartbeat Ollama (HEARTBEAT_OLLAMA_BASE_URL -> ollama.internal.*) is a
 * DIFFERENT, LIVE host. Do not conflate it with either of the above.
 *
 * llama-server notes that matter here:
 *   - Launch with `--jinja` or there is NO tool-call support at all, silently.
 *   - Tool support lives in the GGUF's baked-in chat template, so two quants of
 *     the same model from different publishers can differ. Verify per-file.
 *   - When it cannot satisfy the tool grammar it returns HTTP 500 rather than a
 *     200 with an empty tool_calls array. Loud beats silent in an agent harness —
 *     treat a 500 here as a retry/escalate signal, not a crash.
 */

import OpenAI from 'openai';
import { config } from '../config';

let client: OpenAI | null = null;

export function getLocalLlmClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey:     config.localLlm.apiKey,   // llama-server ignores it; the SDK requires one
      baseURL:    config.localLlm.baseURL,
      timeout:    config.localLlm.timeoutMs,
      maxRetries: config.localLlm.retryMax,
    });
  }
  return client;
}

export function resetLocalLlmClient(): void {
  client = null;
}

/** Liveness probe. Used by the pilot harness and any future health surface. */
export async function localLlmHealthy(): Promise<boolean> {
  try {
    const base = config.localLlm.baseURL.replace(/\/v1\/?$/, '');
    const res = await fetch(`${base}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

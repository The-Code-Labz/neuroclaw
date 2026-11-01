import OpenAI from 'openai';
import { config } from '../config';
import { logger } from '../utils/logger';

let client: OpenAI | null = null;

// 2026-10-30 (Oracle): this file previously installed a custom undici Agent
// with rejectUnauthorized:false, because the direct internal Ollama host sat
// behind Traefik serving a Cloudflare-origin cert Node's CA bundle couldn't
// chain. Heartbeat now routes through LiteLLM, whose cert chains cleanly in
// Node (verified live). The TLS relaxation is gone — do NOT reintroduce it.

// Lazy init — must stay lazy so dotenv loads before we read env vars.
// Recreates the client when the API key changes at runtime (e.g. after a
// .env reload), so no config-watcher wiring is needed.
export function getHeartbeatOllamaClient(): OpenAI {
  const currentKey = config.heartbeatOllama.apiKey;
  const currentBaseURL = config.heartbeatOllama.baseURL;
  if (
    !client ||
    (client as any)._apiKey !== currentKey ||
    (client as any)._baseURL !== currentBaseURL
  ) {
    if (!currentKey) {
      logger.warn('Heartbeat client created without API key — set HEARTBEAT_OLLAMA_API_KEY in .env');
    }
    client = new OpenAI({
      apiKey:  currentKey,
      baseURL: currentBaseURL,
    });
    (client as any)._apiKey = currentKey;
    (client as any)._baseURL = currentBaseURL;
  }
  return client;
}

// Call when API key changes at runtime (e.g. from config-watcher)
export function resetHeartbeatOllamaClient(): void {
  client = null;
}

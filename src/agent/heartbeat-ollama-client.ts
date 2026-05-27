import OpenAI from 'openai';
import { config } from '../config';
import { logger } from '../utils/logger';

let client: OpenAI | null = null;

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
      logger.warn('Heartbeat Ollama client created without API key — set HEARTBEAT_OLLAMA_API_KEY in .env');
    }
    client = new OpenAI({ apiKey: currentKey, baseURL: currentBaseURL });
    (client as any)._apiKey = currentKey;
    (client as any)._baseURL = currentBaseURL;
  }
  return client;
}

// Call when API key changes at runtime (e.g. from config-watcher)
export function resetHeartbeatOllamaClient(): void {
  client = null;
}

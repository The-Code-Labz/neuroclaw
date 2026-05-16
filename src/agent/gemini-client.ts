import OpenAI from 'openai';
import { config } from '../config';
import { logger } from '../utils/logger';

let client: OpenAI | null = null;
let cachedKey = '';
let cachedUrl = '';

/**
 * Gemini API client (OpenAI-compatible endpoint).
 *
 * Google's Gemini exposes an OpenAI-compatible chat completions endpoint at
 * https://generativelanguage.googleapis.com/v1beta/openai/... which lets us
 * reuse the existing OpenAI SDK, streaming, tool-calling, and vision paths.
 *
 * Agent provider === 'gemini-api' routes through this client; agent provider
 * === 'gemini' stays on the CLI subprocess path.
 */
export function getGeminiClient(): OpenAI {
  const key = config.geminiApi.apiKey;
  const url = config.geminiApi.baseURL;

  if (!client || cachedKey !== key || cachedUrl !== url) {
    if (!key) {
      logger.warn('Gemini API client created without API key — set GEMINI_API_KEY in .env');
    }

    client = new OpenAI({
      apiKey: key || 'no-key',
      baseURL: url,
    });

    cachedKey = key;
    cachedUrl = url;
  }

  return client;
}

export function resetGeminiClient(): void {
  client = null;
  cachedKey = '';
  cachedUrl = '';
}

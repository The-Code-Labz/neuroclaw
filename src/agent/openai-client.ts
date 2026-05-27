import OpenAI from 'openai';
import { config } from '../config';

let client:           OpenAI | null = null;
let bgClient:         OpenAI | null = null;
let skillForgeClient: OpenAI | null = null;

// Read a positive-integer env var, falling back when unset or invalid.
function envInt(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// Lazy init — must stay lazy so dotenv loads before we read env vars
export function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey:  config.voidai.apiKey,
      baseURL: config.voidai.baseURL,
      // The SDK default timeout is 600000ms (10 min) — longer than the 3-min
      // stale-run sweeper window. A stalled VoidAI call with no timeout hangs
      // the turn forever and jams its whole session queue. A finite timeout
      // makes a hung call throw, so the turn errors out and the session frees.
      timeout:    envInt('LLM_TIMEOUT_MS', 120000),
      maxRetries: envInt('LLM_MAX_RETRIES', 1),
    });
  }
  return client;
}

// Background tasks (decomposer, dream-cycle, etc.) — uses VOIDAI_BG_API_KEY
export function getBgClient(): OpenAI {
  if (!bgClient) {
    bgClient = new OpenAI({ apiKey: config.voidai.bgApiKey, baseURL: config.voidai.baseURL });
  }
  return bgClient;
}

// Skill-forge — uses its own dedicated SKILL_FORGE_API_KEY from broker
export function getSkillForgeClient(): OpenAI {
  if (!skillForgeClient) {
    const key = config.voidai.skillForgeApiKey || config.voidai.bgApiKey;
    skillForgeClient = new OpenAI({ apiKey: key, baseURL: config.voidai.baseURL });
  }
  return skillForgeClient;
}

// Call when API key changes at runtime (e.g. from config-watcher)
export function resetClient(): void {
  client           = null;
  bgClient         = null;
  skillForgeClient = null;
}

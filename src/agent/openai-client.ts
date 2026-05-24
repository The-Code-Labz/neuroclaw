import OpenAI from 'openai';
import { config } from '../config';

let client:           OpenAI | null = null;
let bgClient:         OpenAI | null = null;
let skillForgeClient: OpenAI | null = null;

// Lazy init — must stay lazy so dotenv loads before we read env vars
export function getClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey:      config.voidai.apiKey,
      baseURL:     config.voidai.baseURL,
      maxRetries:  0,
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

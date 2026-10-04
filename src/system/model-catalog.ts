import { getDb, logAudit } from '../db';
import { getClient } from '../agent/openai-client';
import { getOpenRouterClient } from '../agent/openrouter-client';
import { getAbacusClient } from '../agent/abacus-client';
import { getAnthropicClient } from '../agent/anthropic-client';
import { ANTIGRAVITY_MODELS, MODEL_DISPLAY_NAMES, fetchAntigravityModels, slugifyAntigravityModel } from '../providers/antigravity';
import { config } from '../config';
import { logger } from '../utils/logger';
import { setCatalogContextWindows } from '../memory/context-compactor';

// Live model catalog. Refreshed hourly from each provider's /v1/models endpoint
// (when available) or seeded from a hardcoded list. Tier is auto-classified by
// name pattern unless the user has explicitly pinned an override.

export type ModelTier = 'low' | 'mid' | 'high';
export const MODEL_PROVIDERS = ['voidai', 'anthropic', 'codex', 'antigravity', 'openrouter', 'ollama', 'kimi', 'minimax', 'claude-interactive', 'litellm', 'claude-gateway', 'abacus', 'omniroute', 'hermes', 'venice'] as const;
export type ModelProvider = typeof MODEL_PROVIDERS[number];

export interface ModelCatalogRow {
  id:                  string;
  provider:            string;
  model_id:            string;
  tier:                ModelTier;
  tier_overridden:     number;
  context_window:      number | null;
  is_available:        number;
  last_seen_at:        string | null;
  created_at:          string;
  updated_at:          string;
  /**
   * MISNOMER, kept for schema compatibility: these hold USD per MILLION tokens,
   * not per 1k. Every provider refresh writes per-million rates (OpenRouter's
   * published pricing, the name-based fallback table, manual overrides), so any
   * cost query MUST divide token counts by 1e6. Dividing by 1e3 reads 1000x
   * high — that was a live bug in /usage until 2026-09-29.
   */
  cost_per_1k_input:   number | null;
  /** USD per MILLION output tokens. See cost_per_1k_input. */
  cost_per_1k_output:  number | null;
  price_overridden:    number;
  /** 1 = context_window was learned from an overflow error, pinned vs refresh. */
  ctx_window_observed: number;
  chat_capable:        number;
  media_type:          string | null;   // 'image'|'video'|'audio'|null(chat)
}

// Per-model metadata a provider refresh can attach (overrides name-based
// inference). Set from the provider's /v1/models listing (e.g. Abacus model_type).
export interface ModelMeta {
  chatCapable?: boolean;
  mediaType?:   'image' | 'video' | 'audio' | null;
  tier?:        ModelTier;
  /**
   * Max INPUT tokens the serving backend declares, from the provider's own
   * metadata (LiteLLM /model/info → model_info.max_input_tokens). Feeds
   * model_catalog.context_window, which the compactor prefers over its static
   * table.
   *
   * Omit/null when the provider doesn't say — NEVER guess. A too-HIGH value is
   * the dangerous direction twice over: it pushes the compaction trigger past
   * the real wall so compaction can never fire, and on the gateway lane it is
   * asserted as CLAUDE_CODE_MAX_CONTEXT_TOKENS with autocompact disabled,
   * turning a soft compaction into a hard 400.
   */
  contextWindow?: number | null;
  /**
   * Provider-DECLARED price, USD per MILLION tokens (the unit the cost_per_1k_*
   * columns actually hold despite their name — every query divides by 1e6).
   *
   * Set only from a provider that publishes exact rates (OpenRouter's
   * /v1/models.pricing). When present these outrank priceFor()'s regex table,
   * which is a maintained guess and goes stale silently: it priced
   * google/gemini-3.5-flash at 0.075/0.30 via /gemini-3.*flash/ while OpenRouter
   * actually bills 1.50/9.00 — 20x low on input, 30x on output, on the single
   * most expensive path we have (vision). A declared rate is a fact; a pattern
   * match is a hope.
   *
   * Omit when the provider doesn't say — NEVER default to 0, which would read as
   * "free" and hide real spend instead of merely mis-scaling it.
   */
  costInput?:  number | null;
  costOutput?: number | null;
}

// ── Known prices (USD per 1 MILLION tokens) ─────────────────────────────────
// Patterns checked in order; first match wins. Update when new models ship.
//
// UNITS: per MILLION tokens, despite the `price_input_per_1k` /
// `price_output_per_1k` column names these feed. Those columns are misnamed and
// hold per-million values; every cost query divides by 1_000_000 accordingly
// (see spendByCaller and friends). This comment previously read "per 1K", which
// was wrong in the same direction as the column names — opus-4 at 15.00 is
// $15/M, not $15/1K. A /1000 divisor anywhere downstream inflates reported
// spend 1000x; that bug shipped once in the /usage command and was fixed in
// 1feaab5b. Do not "correct" these numbers to match the column names.

interface PriceEntry { pattern: RegExp; input: number; output: number }

const KNOWN_PRICES: PriceEntry[] = [
  // Anthropic
  { pattern: /opus-4/i,         input: 15.00, output: 75.00 },
  { pattern: /opus-3/i,         input: 15.00, output: 75.00 },
  { pattern: /sonnet-4/i,       input:  3.00, output: 15.00 },
  { pattern: /sonnet-3-?7/i,    input:  3.00, output: 15.00 },
  { pattern: /sonnet-3-?5/i,    input:  3.00, output: 15.00 },
  { pattern: /sonnet/i,         input:  3.00, output: 15.00 },
  { pattern: /haiku-4/i,        input:  1.00, output:  5.00 },
  { pattern: /haiku-3-?5/i,     input:  0.80, output:  4.00 },
  { pattern: /haiku/i,          input:  0.25, output:  1.25 },
  // OpenAI
  { pattern: /^gpt-5\.1/i,      input: 10.00, output: 30.00 },
  { pattern: /^gpt-5/i,          input: 10.00, output: 30.00 },
  { pattern: /^gpt-4\.5/i,      input: 75.00, output:150.00 },
  { pattern: /gpt-4o-mini/i,    input:  0.15, output:  0.60 },
  { pattern: /gpt-4o/i,         input:  2.50, output: 10.00 },
  { pattern: /chatgpt-4o/i,     input:  2.50, output: 10.00 },
  { pattern: /gpt-4-turbo/i,    input: 10.00, output: 30.00 },
  { pattern: /gpt-4/i,          input: 30.00, output: 60.00 },
  { pattern: /gpt-3\.5/i,       input:  0.50, output:  1.50 },
  { pattern: /^o3-mini/i,        input:  3.00, output: 12.00 },
  { pattern: /^o3/i,             input: 60.00, output:240.00 },
  { pattern: /^o1-mini/i,        input:  3.00, output: 12.00 },
  { pattern: /^o1/i,             input: 15.00, output: 60.00 },
  // Google
  { pattern: /gemini-3.*pro/i,    input: 1.25, output:  5.00 },
  { pattern: /gemini-3.*flash/i,  input: 0.075, output: 0.30 },
  { pattern: /gemini-2\.5-pro/i,  input: 1.25, output:  5.00 },
  { pattern: /gemini-2.*flash/i,  input: 0.075, output: 0.30 },
  { pattern: /gemini-1\.5-flash/i, input: 0.075, output: 0.30 },
  { pattern: /gemini-1\.5-pro/i, input: 1.25, output:  5.00 },
  { pattern: /gemini.*ultra/i,  input:  7.00, output: 21.00 },
  // DeepSeek / Qwen / Mistral / Llama families — rough approximations
  { pattern: /deepseek-v3/i,    input:  0.14, output:  0.28 },
  { pattern: /deepseek-r1/i,    input:  0.55, output:  2.19 },
  { pattern: /qwen-?2.*72b/i,    input:  0.40, output:  1.20 },
  { pattern: /llama-3.*70b/i,    input:  0.59, output:  0.79 },
  { pattern: /mistral-large/i,  input:  2.00, output:  6.00 },
];

// Tier fallbacks for completely unknown models — rough rates so budget queries
// still produce a number. Conservative high-tier estimate.
const TIER_FALLBACK: Record<ModelTier, { input: number; output: number }> = {
  high: { input: 15.00, output: 60.00 },
  mid:  { input:  3.00, output: 12.00 },
  low:  { input:  0.50, output:  1.50 },
};

export function priceFor(modelId: string, tier: ModelTier): { input: number; output: number; source: 'known' | 'tier' } {
  for (const e of KNOWN_PRICES) {
    if (e.pattern.test(modelId)) return { input: e.input, output: e.output, source: 'known' };
  }
  const fb = TIER_FALLBACK[tier];
  return { input: fb.input, output: fb.output, source: 'tier' };
}

// ── Tier classifier ─────────────────────────────────────────────────────────

const HIGH_PATTERNS = [
  /opus/i,
  /\bo[1-9]\b/i,
  /^o[1-9]/i,
  /gpt-5/i,
  /gpt-4\.5/i,
  /\bultra\b/i,
  /405b/i,
  /llama-3.*70b/i,
  /llama-4/i,
  /gemini-.*ultra/i,
  /\bsonar-pro\b/i,
  /reasoner/i,
];

const LOW_PATTERNS = [
  /haiku/i,
  /-mini/i,
  /-nano/i,
  /gpt-3\.5/i,
  /gpt-4o-mini/i,
  /\bflash\b/i,
  /flash-lite/i,
  /1b\b/i,
  /3b\b/i,
  /7b\b/i,
  /8b\b/i,
  /\bphi-/i,
  /tiny/i,
  /\bsmall\b/i,
];

export function classifyTier(modelId: string): ModelTier {
  // LOW patterns checked first so size-suffixed cheaper variants (e.g.
  // gpt-5-mini, claude-haiku-4-5) don't get caught by their base-model HIGH
  // regex (e.g. /gpt-5/, /opus/).
  for (const p of LOW_PATTERNS)  if (p.test(modelId)) return 'low';
  for (const p of HIGH_PATTERNS) if (p.test(modelId)) return 'high';
  return 'mid';
}

// ── Chat-capability filter ────────────────────────────────────────────────────
// VoidAI (and some other providers) expose non-chat models — TTS, image gen,
// embeddings, moderation — in their /v1/models list. These must never be picked
// as a subagent model; triage filters them via the chat_capable column.

const NON_CHAT_PATTERNS = [
  // ── audio / speech / transcription / music ──
  /tts/i,                   // tts-1, tts-1-hd, gpt-4o-mini-tts, openai_tts
  /\bwhisper\b/i,           // whisper-1 (transcription)
  /-transcribe$/i,          // gpt-4o-mini-transcribe, gpt-4o-transcribe
  /gpt[_-]?audio/i,         // gpt-audio-1.5, gpt-audio-mini
  /elevenlabs/i,            // ElevenLabs voice
  /^hume$/i,                // Hume emotional voice
  // ── embeddings / rerankers / moderation ──
  /text-embedding/i,        // text-embedding-3-small/large
  /\bembedding/i,           // embeddinggemma, and other *embedding* names
  // \bembedding above misses the far more common "embed" spelling used by the
  // ollama/HF families (nomic-embed-text, mxbai-embed-large, snowflake-arctic-embed).
  // Those were being served to chat triage as ordinary models.
  /\bembed\b/i,             // nomic-embed-text, mxbai-embed-large, cohere-embed-v4
  /minilm/i,                // all-minilm — sentence-transformer, never a chat model
  /^bge[-_]/i,              // BAAI bge-* embeddings
  /^gte[-_]/i,              // GTE embeddings
  /\brerank/i,              // rerankers are scoring models, not chat
  /\bmoderation\b/i,        // omni-moderation-latest
  // ── image generation ──
  /gpt[_-]?image/i,         // gpt-image-1/1.5/2, gpt_image2_edit, gpt_image_edit
  /-image$/i,               // gemini-2.5-flash-image, etc.
  /-image-preview$/i,       // gemini-3.1-flash-image-preview
  /qwen[_-]?image/i,        // qwen_image_edit (plain Qwen chat models stay)
  /hunyuan[_-]?image/i,     // hunyuan_image (plain 'hunyuan' chat LLM stays)
  /dall-?e/i,               // dall-e-2/3, dalle
  /^flux/i,                 // flux-kontext, flux2, flux_pro, flux_pro_ultra
  /\bmidjourney\b/i,        // midjourney
  /recraft/i,               // recraft, recraft_svg, recraft_vectorize
  /\bstable-diffusion\b/i,  // stable-diffusion variants
  /^ideogram/i,             // ideogram, ideogram_character
  /^imagen/i,               // Google Imagen
  /imagine[_-]?art/i,       // imagine_art
  /grok[_-]?imagine/i,      // grok_imagine_image / grok_imagine_video
  /nano[_-]?banana/i,       // nano_banana, nano_banana_pro
  /^dreamina/i,             // Dreamina image gen
  /^seedream/i,             // Seedream image gen
  /^magnific/i,             // Magnific image upscaler
  /^topaz/i,                // Topaz image/video enhancer
  // ── video generation ──
  /kling/i,                 // kling_ai, kling_ai_v3, kling_ai_v26_motion
  /luma/i,                  // luma_labs
  /^runway/i,               // Runway
  /seedance/i,              // seedance, seedance_pro
  /^sora/i,                 // OpenAI Sora
  /^veo/i,                  // veo, veo3, veo31_lite
  /^wan\d*$/i,              // wan, wan25, wan27 (Alibaba Wan video)
];

export function isChatCapable(modelId: string): boolean {
  for (const p of NON_CHAT_PATTERNS) if (p.test(modelId)) return false;
  return true;
}

// ── Refresh ─────────────────────────────────────────────────────────────────

function antigravityTierFromName(displayName: string): ModelTier {
  const n = displayName.toLowerCase();
  if (/\(high\)/.test(n) || /\(thinking\)/.test(n) || /opus/.test(n)) return 'high';
  if (/\(medium\)/.test(n) || /sonnet/.test(n) || /pro/.test(n)) return 'mid';
  return 'low';
}

async function refreshAntigravity(): Promise<{ added: number; updated: number; missing: number }> {
  const displayNames = await fetchAntigravityModels();

  // Fall back to compile-time list when agy is unreachable
  const modelIds: string[] = [];
  const tierOverrides: Record<string, ModelTier> = {};

  if (displayNames.length > 0) {
    for (const name of displayNames) {
      const id = slugifyAntigravityModel(name);
      MODEL_DISPLAY_NAMES[id] = name;
      modelIds.push(id);
      tierOverrides[id] = antigravityTierFromName(name);
    }
  } else {
    for (const id of ANTIGRAVITY_MODELS) {
      modelIds.push(id);
      tierOverrides[id] = antigravityTierFromName(MODEL_DISPLAY_NAMES[id] ?? id);
    }
  }

  return upsertSeen('antigravity', modelIds, false, tierOverrides);
}

// opts.probeGateway — opt into the claude-gateway /v1/messages INFERENCE probe.
// Off by default and never set by the hourly scheduler: that probe bills on metered
// routes and cold-loads lazy backends (see refreshGatewayModels). Human-initiated
// only, via POST /api/models/refresh?provider=claude-gateway&probe=1.
export async function refreshCatalog(
  provider: ModelProvider = 'voidai',
  opts: { probeGateway?: boolean } = {},
): Promise<{ added: number; updated: number; missing: number }> {
  const result = await dispatchRefresh(provider, opts);
  // Re-publish the live window tier after EVERY refresh, for every provider —
  // this is the step that makes a backend reconfiguration self-propagating:
  // change num_ctx upstream, update the provider's metadata, and within one
  // refresh cycle the compactor is using the new number with no code change.
  hydrateContextWindows();
  return result;
}

async function dispatchRefresh(
  provider: ModelProvider,
  opts: { probeGateway?: boolean },
): Promise<{ added: number; updated: number; missing: number }> {
  if (provider === 'antigravity') return refreshAntigravity();
  if (provider === 'voidai')      return refreshVoidAi();
  if (provider === 'anthropic')   return refreshAnthropic();
  if (provider === 'codex')       return refreshCodex();
  if (provider === 'kimi')        return refreshNativeGateway('kimi');
  if (provider === 'minimax')     return refreshNativeGateway('minimax');
  if (provider === 'claude-interactive') return refreshClaudeInteractive();
  if (provider === 'openrouter')  return refreshOpenRouter();
  if (provider === 'ollama')      return refreshOllama();
  if (provider === 'litellm')       return refreshLiteLlm();
  if (provider === 'claude-gateway') return refreshGatewayModels(opts.probeGateway === true);
  if (provider === 'abacus')        return refreshAbacus();
  if (provider === 'omniroute')     return refreshOmniRoute();
  if (provider === 'hermes')        return refreshHermes();
  if (provider === 'venice')        return refreshVenice();
  return { added: 0, updated: 0, missing: 0 };
}

// Venice (provider='venice') — OpenAI-compatible, privacy-first (no server-side
// retention) with an uncensored + e2ee catalog. `/models?type=text` returns rich
// per-model metadata, so tier comes from Venice's own published output price
// rather than the generic name-regex, which reads 'mid' for nearly every Venice
// id (zai-org-glm-5, qwen-3-8-max, venice-uncensored-*).
//
// Thresholds are Venice's own USD-per-1M output figures. Only the *relative*
// ordering matters here — we derive a tier label, never a stored price (upsertSeen
// computes that from KNOWN_PRICES/tier like every other provider) — so this stays
// correct even if Venice restates the unit. Live distribution at time of writing:
// min 0.13 / q1 0.94 / median 3.2 / q3 9.375 / max 225.
function veniceTierFromPrice(outputUsd: number | undefined): ModelTier | undefined {
  if (typeof outputUsd !== 'number' || !Number.isFinite(outputUsd)) return undefined;
  if (outputUsd >= 10) return 'high';   // claude-opus-5 (60), openai-gpt-54-pro (225)
  if (outputUsd >= 1)  return 'mid';    // zai-org-glm-5 (3.2) — the configured default
  return 'low';                          // gpt-oss-120b (0.3), gemma-3-27b (0.2)
}

async function refreshVenice(): Promise<{ added: number; updated: number; missing: number }> {
  const fallback = [config.venice.model].filter(Boolean);
  if (!config.venice.apiKey) return upsertSeen('venice', fallback);

  const meta: Record<string, ModelMeta> = {};
  let modelIds: string[] = [];
  let noToolCall = 0;
  try {
    const base = config.venice.baseURL.replace(/\/+$/, '');
    const res = await fetch(`${base}/models?type=text`, {
      headers: { Authorization: `Bearer ${config.venice.apiKey}` },
      signal:  AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body: any = await res.json();
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    for (const m of rows) {
      const id = String(m?.id ?? '').trim();
      if (!id) continue;
      const spec    = m?.model_spec ?? {};
      const outUsd  = spec?.pricing?.output?.usd;
      const canTool = spec?.capabilities?.supportsFunctionCalling !== false;
      // Every NeuroClaw agent turn is tool-driven, so a model without function
      // calling produces an agent that breaks on its first tool call. Marking it
      // chat_capable=0 keeps it out of *automatic* triage (the column's documented
      // purpose) while leaving it deliberately selectable in the agent editor,
      // which does not filter on that column — e.g. picking an e2ee/private model
      // for a companion agent stays possible, it just won't be auto-chosen.
      if (!canTool) noToolCall++;
      meta[id] = { tier: veniceTierFromPrice(outUsd), chatCapable: canTool };
      modelIds.push(id);
    }
  } catch (err) {
    logger.warn('model-catalog: Venice /models?type=text failed', { error: (err as Error).message });
    modelIds = fallback;
  }

  if (modelIds.length === 0) modelIds = fallback;
  if (noToolCall > 0) {
    logger.info('model-catalog: Venice models without function calling excluded from auto-triage', { count: noToolCall });
  }
  return upsertSeen('venice', modelIds, false, {}, meta);
}

// Hermes (xAI/Grok) tier map. xAI's ids carry their own capability signal, so we
// classify by family rather than the generic name-regex (which returns 'mid' for
// every grok-* id). Mirrors the tiers the agent-editor previously hardcoded.
function hermesTierFor(modelId: string): ModelTier {
  // grok-build / grok-code-fast — the cheap, fast coding model.
  if (/grok[-_]?(build|code)/i.test(modelId)) return 'low';
  // Explicit non-reasoning variants trade depth for latency/price.
  if (/non[-_]?reasoning/i.test(modelId))     return 'mid';
  // Flagships + reasoning + multi-agent (grok-4.3, grok-4.5, grok-4.20-*).
  return 'high';
}

// Hermes proxy (provider='hermes') — a local OpenAI-compatible shim that attaches
// the user's xAI OAuth credentials from ~/.hermes/auth.json. It exposes the live
// xAI catalog at /v1/models, so new Grok releases (e.g. grok-4.5) appear the hour
// they ship instead of waiting on a hardcoded list. Billed against the user's
// Grok subscription window, not per-token → subscriptionProvider=true (cost $0).
//
// Non-chat ids (grok-imagine-image/video) are stripped by isChatCapable's
// /grok[_-]?imagine/ pattern so they never reach the agent model picker.
async function refreshHermes(): Promise<{ added: number; updated: number; missing: number }> {
  const base = config.hermes.proxyUrl.replace(/\/+$/, '');
  const fallback = [config.hermes.model].filter(Boolean);
  try {
    const res = await fetch(`${base}/models`, {
      headers: { Authorization: 'Bearer hermes-proxy' },
      signal:  AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json() as { data?: Array<{ id?: string }> };
    const modelIds = (body?.data ?? [])
      .map((m) => String(m?.id ?? '').trim())
      .filter(Boolean)
      .filter(isChatCapable);
    if (modelIds.length === 0) throw new Error('empty model list');
    const tiers: Record<string, ModelTier> = {};
    for (const id of modelIds) tiers[id] = hermesTierFor(id);
    return upsertSeen('hermes', modelIds, true /* subscription */, tiers);
  } catch (err) {
    // The proxy is a local process that may simply not be running. Never call
    // upsertSeen with an empty list here: a non-additive refresh would mark every
    // previously-seen Grok model unavailable and empty the picker on a transient
    // blip. Keep the last good snapshot; only seed the configured default when the
    // catalog has nothing at all (fresh install).
    const existing = getDb()
      .prepare('SELECT COUNT(*) AS n FROM model_catalog WHERE provider = ?')
      .get('hermes') as { n: number } | undefined;
    if ((existing?.n ?? 0) > 0) {
      logger.debug('model-catalog: hermes proxy unreachable — keeping last snapshot', { error: (err as Error).message });
      return { added: 0, updated: 0, missing: 0 };
    }
    if (fallback.length === 0) return { added: 0, updated: 0, missing: 0 };
    logger.warn('model-catalog: hermes /v1/models failed — seeding configured default', { error: (err as Error).message });
    const seedTiers: Record<string, ModelTier> = {};
    for (const id of fallback) seedTiers[id] = hermesTierFor(id);
    return upsertSeen('hermes', fallback, true, seedTiers);
  }
}

async function refreshVoidAi(): Promise<{ added: number; updated: number; missing: number }> {
  let modelIds: string[] = [];
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = await getClient().models.list();
    const data = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allIds = data.map((m: any) => String(m?.id ?? m?.model ?? '')).filter(Boolean) as string[];
    // Strip non-chat models (TTS, image-gen, embeddings, moderation) so they
    // never appear in the agent model picker or triage pool.
    modelIds = allIds.filter(isChatCapable);
  } catch (err) {
    logger.warn('model-catalog: VoidAI /v1/models failed', { error: (err as Error).message });
    // Fallback so the catalog isn't left empty on a transient error.
    modelIds = ['claude-opus-4-7', 'gpt-5.5', 'gpt-5.4-mini', 'gpt-4.1-mini', 'gpt-4o-mini'];
  }
  return upsertSeen('voidai', modelIds);
}

async function refreshAnthropic(): Promise<{ added: number; updated: number; missing: number }> {
  const { fetchClaudeCliModels } = await import('../providers/claude-cli');
  const cliIds = fetchClaudeCliModels();
  // additive: the CLI now names only the *current* model — never deactivate the rest.
  if (cliIds.length > 0) return upsertSeen('anthropic', cliIds, false, {}, {}, true);

  // Fall back to SDK when CLI subprocess is unavailable (e.g. nested inside Claude Code)
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = await getAnthropicClient().models.list({ limit: 100 });
    const data = Array.isArray(result?.data) ? result.data : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ids = data.map((m: any) => String(m?.id ?? '')).filter(isChatCapable);
    if (ids.length === 0) throw new Error('empty model list');
    return upsertSeen('anthropic', ids);
  } catch (err) {
    logger.warn('model-catalog: Anthropic models.list failed', { error: (err as Error).message });
    return upsertSeen('anthropic', ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001']);
  }
}

async function refreshClaudeInteractive(): Promise<{ added: number; updated: number; missing: number }> {
  if (!config.claudeInteractive.enabled) return { added: 0, updated: 0, missing: 0 };
  const { fetchClaudeCliModels } = await import('../providers/claude-cli');
  const ids = fetchClaudeCliModels();
  if (ids.length === 0) return upsertSeen('claude-interactive', ['claude-opus-4-7', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001'], true);
  // additive: CLI names only the current model — never deactivate the rest.
  return upsertSeen('claude-interactive', ids, true /* subscription */, {}, {}, true);
}

async function refreshCodex(): Promise<{ added: number; updated: number; missing: number }> {
  const { fetchCodexModels } = await import('../providers/codex-cli');
  const ids = await fetchCodexModels();
  if (ids.length === 0) return { added: 0, updated: 0, missing: 0 };
  return upsertSeen('codex', ids, true /* subscription */);
}


// Native Anthropic-endpoint gateways (provider='kimi' / 'minimax') — the Claude
// SDK drives these at each vendor's OWN /v1/messages endpoint. They each expose an
// Anthropic-style /v1/models listing ({data:[{id}]}); pull from it so the agent
// editor shows THEIR models, not VoidAI's. Billed via the user's subscription key,
// so subscriptionProvider=true (tokens tracked, cost $0). Falls back to the single
// configured default model if the listing is unreachable.
async function refreshNativeGateway(provider: 'kimi' | 'minimax'): Promise<{ added: number; updated: number; missing: number }> {
  const gw = config.claude.gateways[provider];
  if (!gw.baseURL || !gw.apiKey) return { added: 0, updated: 0, missing: 0 };
  const fallback = [gw.model].filter(Boolean);
  const url = `${gw.baseURL.replace(/\/+$/, '')}/v1/models`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${gw.apiKey}` },
      signal:  AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      logger.warn(`model-catalog: ${provider} /v1/models failed`, { status: res.status });
      return upsertSeen(provider, fallback, true);
    }
    const data = await res.json() as { data?: Array<{ id?: string; model?: string }> };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows: any[] = (data?.data ?? []) as any[];
    const modelIds = rows.map((m: any) => String(m?.id ?? m?.model ?? '')).filter(Boolean).filter(isChatCapable);
    if (modelIds.length === 0) return upsertSeen(provider, fallback, true);
    // Kimi's /coding listing DECLARES the real window (context_length, mirrored
    // as limit.context). We were dropping it, so every kimi row landed with
    // context_window NULL and the compactor fell back to its hand-maintained
    // static table — the tier that goes stale on a vendor rename (2026-09-29:
    // kimi-k2.x → k3/k3-256k). Reading the declaration makes the catalog tier
    // authoritative, so a future rename needs no code edit. Omitted when absent
    // — never guessed: too HIGH is asserted as CLAUDE_CODE_MAX_CONTEXT_TOKENS
    // with autocompact off, i.e. a hard 400.
    const meta: Record<string, ModelMeta> = {};
    for (const m of rows) {
      const id = String(m?.id ?? m?.model ?? '');
      if (!id) continue;
      const declared = Number(m?.context_length ?? m?.limit?.context ?? NaN);
      if (Number.isFinite(declared) && declared > 0) meta[id] = { contextWindow: Math.floor(declared) };
    }
    return upsertSeen(provider, modelIds, true /* subscription */, {}, meta);
  } catch (err) {
    logger.warn(`model-catalog: ${provider} refresh failed`, { error: (err as Error).message });
    return upsertSeen(provider, fallback, true);
  }
}

async function refreshOpenRouter(): Promise<{ added: number; updated: number; missing: number }> {
  // OpenRouter is OpenAI-compatible — /v1/models is the standard list endpoint.
  if (!config.openrouter.enabled) {
    // Not configured — seed with popular models (including free tier) so dashboard pickers work.
    const fallbackIds = [
      // Paid models
      'anthropic/claude-sonnet-4',
      'anthropic/claude-3.5-sonnet',
      'anthropic/claude-3-haiku',
      'openai/gpt-4o',
      'openai/gpt-4o-mini',
      'google/gemini-2.5-pro-preview',
      'google/gemini-3.1-flash-lite',
      'meta-llama/llama-3.3-70b-instruct',
      'deepseek/deepseek-r1',
      // Free models
      'qwen/qwen3-next-80b-a3b-instruct:free',
      'nvidia/nemotron-nano-12b-v2-vl:free',
      'openai/gpt-oss-20b:free',
      'openai/gpt-oss-120b:free',
      'baidu/cobuddy:free',
    ];
    return upsertSeen('openrouter', fallbackIds);
  }

  let modelIds: string[] = [];
  // OpenRouter publishes EXACT per-token rates in the same payload as the ids.
  // We were discarding them and falling back to priceFor()'s regex table, which
  // had gemini-3.5-flash at 0.075/0.30 against a real 1.50/9.00 — so every cost
  // figure for the vision path read ~20x low. Read what the biller tells us.
  const meta: Record<string, ModelMeta> = {};
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = await getOpenRouterClient().models.list();
    const data = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    modelIds = data.map((m: any) => String(m?.id ?? m?.model ?? '')).filter(Boolean);
    // pricing.prompt / .completion are USD per SINGLE token, as decimal STRINGS
    // ("0.00000015"). Scale to per-million to match the column's real unit.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const m of data as any[]) {
      const id = String(m?.id ?? m?.model ?? '');
      if (!id) continue;
      const perM = (v: unknown): number | undefined => {
        const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN;
        // Reject non-finite AND negative. OpenRouter uses "-1" on a handful of
        // dynamically-priced entries to mean "not quotable" — treated as absent
        // so those fall through to the regex table rather than booking as free.
        return Number.isFinite(n) && n >= 0 ? n * 1_000_000 : undefined;
      };
      const input  = perM(m?.pricing?.prompt);
      const output = perM(m?.pricing?.completion);
      if (input === undefined || output === undefined) continue;
      // context_length is OpenRouter's declared window — same field the
      // compactor wants, and we were dropping it too.
      const ctx = Number(m?.context_length);
      meta[id] = {
        costInput:  input,
        costOutput: output,
        ...(Number.isFinite(ctx) && ctx > 0 ? { contextWindow: Math.floor(ctx) } : {}),
      };
    }
  } catch (err) {
    logger.warn('model-catalog: OpenRouter /v1/models failed', { error: (err as Error).message });
    // Fallback to known models (including free tier)
    modelIds = [
      'anthropic/claude-sonnet-4',
      'anthropic/claude-3.5-sonnet',
      'anthropic/claude-3-haiku',
      'openai/gpt-4o',
      'openai/gpt-4o-mini',
      'google/gemini-2.5-pro-preview',
      'google/gemini-3.1-flash-lite',
      'meta-llama/llama-3.3-70b-instruct',
      'deepseek/deepseek-r1',
      'qwen/qwen3-next-80b-a3b-instruct:free',
      'nvidia/nemotron-nano-12b-v2-vl:free',
      'openai/gpt-oss-20b:free',
      'openai/gpt-oss-120b:free',
    ];
  }

  // meta is empty on the fallback path (the fetch failed), so those ids keep the
  // existing priceFor() behaviour rather than being priced from a stale cache.
  return upsertSeen('openrouter', modelIds, false, {}, meta);
}

// Abacus AI (RouteLLM) — OpenAI-compatible; /v1/models is the standard list
// endpoint. Unlike the other refreshers we DO NOT pre-filter via isChatCapable:
// the whole point of this provider is its media models (image/video/audio gen),
// so we pull EVERY model id and let upsertSeen() flag each with chat_capable=0/1.
// Media models are stored + visible but excluded from the chat/triage pool.
// Map Abacus's model_type → our media_type + chat-capability. This metadata is
// authoritative (name regexes can't tell e.g. video 'hunyuan'/'minimax' from a
// chat model), so we classify off it directly.
function abacusMetaFromType(modelType: string | undefined): ModelMeta {
  switch ((modelType ?? '').toLowerCase()) {
    case 'image_generation': return { chatCapable: false, mediaType: 'image' };
    case 'video_generation': return { chatCapable: false, mediaType: 'video' };
    case 'audio_generation': return { chatCapable: false, mediaType: 'audio' };
    case 'text_generation':  return { chatCapable: true,  mediaType: null };
    default:                 return {}; // unknown → fall back to name-based isChatCapable
  }
}

async function refreshAbacus(): Promise<{ added: number; updated: number; missing: number }> {
  if (!config.abacus.enabled) return { added: 0, updated: 0, missing: 0 };
  let modelIds: string[] = [];
  const meta: Record<string, ModelMeta> = {};
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = await getAbacusClient().models.list();
    const data = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
    for (const m of data) {
      const id = String(m?.id ?? m?.model ?? '');
      if (!id) continue;
      modelIds.push(id);
      meta[id] = abacusMetaFromType(m?.model_type);
    }
  } catch (err) {
    logger.warn('model-catalog: Abacus /v1/models failed', { error: (err as Error).message });
    // Fall back to seeding only the configured default model so the catalog
    // isn't left empty on a transient error.
    modelIds = [config.abacus.model].filter(Boolean);
  }
  return upsertSeen('abacus', modelIds, false, {}, meta);
}

async function refreshOmniRoute(): Promise<{ added: number; updated: number; missing: number }> {
  // OmniRoute is a self-hosted, OpenAI-compatible gateway — /v1/models lists the
  // routing aliases (auto/best-*, oc/*-free, etc.). It's a local service, so a
  // failed listing just means the gateway is offline: seed the configured default
  // alias so the picker isn't empty rather than treating it as an error.
  const { getOmniRouteClient } = await import('../agent/omniroute-client');
  const fallback = [config.omniroute.model].filter(Boolean);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = await getOmniRouteClient().models.list();
    const data = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const modelIds = data.map((m: any) => String(m?.id ?? m?.model ?? '')).filter(Boolean).filter(isChatCapable);
    if (modelIds.length === 0) return upsertSeen('omniroute', fallback);
    return upsertSeen('omniroute', modelIds);
  } catch (err) {
    logger.warn('model-catalog: OmniRoute /v1/models failed (gateway offline?)', { error: (err as Error).message });
    return upsertSeen('omniroute', fallback);
  }
}

async function refreshOllama(): Promise<{ added: number; updated: number; missing: number }> {
  if (!config.ollama.enabled) return { added: 0, updated: 0, missing: 0 };
  try {
    const res = await fetch(`${config.ollama.baseURL}/models`, {
      headers: { Authorization: 'Bearer ollama' },
      signal:  AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      logger.warn('model-catalog: Ollama /v1/models failed', { status: res.status });
      return { added: 0, updated: 0, missing: 0 };
    }
    const data = await res.json() as { data?: Array<{ id: string }> };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const modelIds = (data?.data ?? []).map((m: any) => String(m?.id ?? m?.name ?? '')).filter(Boolean);
    return upsertSeen('ollama', modelIds, true);
  } catch (err) {
    logger.warn('model-catalog: Ollama refresh failed', { error: (err as Error).message });
    return { added: 0, updated: 0, missing: 0 };
  }
}

/**
 * Declared context windows from LiteLLM's /model/info.
 *
 * WHY a second call instead of /models: /models is the OpenAI-compatible
 * listing and carries no window metadata at all. /model/info is LiteLLM's own
 * admin view and exposes model_info.max_input_tokens — the number the serving
 * backend was configured with.
 *
 * max_input_tokens (not max_tokens): the compactor budgets the PROMPT. On
 * self-hosted Ollama routes the two are usually configured identically, but
 * where they differ, output budget is the wrong ceiling to compact against.
 *
 * Returns {} on any failure — never throws, never shrinks the catalog.
 */
async function fetchLiteLlmModelInfo(headers: Record<string, string>): Promise<Record<string, ModelMeta>> {
  try {
    const res = await fetch(`${config.litellm.baseURL}/model/info`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      logger.debug('model-catalog: LiteLLM /model/info unavailable', { status: res.status });
      return {};
    }
    const body = await res.json() as {
      data?: Array<{ model_name?: string; model_info?: { max_input_tokens?: number | null } }>;
    };
    const out: Record<string, ModelMeta> = {};
    let declared = 0;
    for (const row of body?.data ?? []) {
      const name = String(row?.model_name ?? '').trim();
      if (!name) continue;
      const win = row?.model_info?.max_input_tokens;
      if (typeof win === 'number' && Number.isFinite(win) && win > 0) {
        out[name] = { contextWindow: Math.floor(win) };
        declared++;
      }
    }
    logger.debug('model-catalog: LiteLLM declared context windows', { declared, seen: body?.data?.length ?? 0 });
    return out;
  } catch (err) {
    logger.debug('model-catalog: LiteLLM /model/info failed', { error: (err as Error).message });
    return {};
  }
}

async function refreshLiteLlm(): Promise<{ added: number; updated: number; missing: number }> {
  if (!config.litellm.enabled) return { added: 0, updated: 0, missing: 0 };
  try {
    const headers: Record<string, string> = {};
    if (config.litellm.apiKey) headers['Authorization'] = `Bearer ${config.litellm.apiKey}`;
    const res = await fetch(`${config.litellm.baseURL}/models`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      logger.warn('model-catalog: LiteLLM /v1/models failed', { status: res.status });
      // Fall back to seeding only the configured default model
      return upsertSeen('litellm', [config.litellm.model].filter(Boolean));
    }
    const data = await res.json() as { data?: Array<{ id: string }> };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const modelIds = (data?.data ?? []).map((m: any) => String(m?.id ?? m?.model ?? '')).filter(Boolean).filter(isChatCapable);
    if (modelIds.length === 0) {
      return upsertSeen('litellm', [config.litellm.model].filter(Boolean));
    }
    // Enrich with declared context windows. Separate endpoint and STRICTLY
    // best-effort: /models is what defines availability, /model/info only adds
    // metadata. A failure here must degrade to "no declared window" (static
    // table) rather than shrinking the catalog.
    const meta = await fetchLiteLlmModelInfo(headers);
    return upsertSeen('litellm', modelIds, false, {}, meta);
  } catch (err) {
    logger.warn('model-catalog: LiteLLM refresh failed', { error: (err as Error).message });
    return upsertSeen('litellm', [config.litellm.model].filter(Boolean));
  }
}

// Cold-start backends to EXCLUDE from the /v1/messages probe below.
//
// The probe is a real inference POST, and that is not free for a dynamically
// loaded backend: it forces the upstream to LOAD the model into memory. The
// bumblebee/* and optimus/* routes are Ollama-backed on a local box, so probing
// them at CONC=12 cold-loads the ENTIRE local model set — every hour, and again
// on every boot. That is the "random models keep loading" symptom.
//
// It also produces no usable signal for them. MEASURED 2026-09-25: four
// consecutive runs over the identical 8-model list returned onMessages
// 1, 1, 2, 2 — and each run burned the full 15s timeout. A capability check is
// deterministic; this was measuring which models happened to finish loading
// inside the timeout. Nothing was learned, and 8 models were loaded to learn it.
//
// Skipping costs nothing: these models are reachable via provider='litellm'
// (their real lane) and the claude-gateway plane has zero agents on it.
// Comma-separated prefix list; add a prefix here when a new local/lazy-loaded
// backend is registered on LiteLLM.
const GATEWAY_PROBE_SKIP_PREFIXES = (process.env.GATEWAY_PROBE_SKIP_PREFIXES ?? 'bumblebee/,optimus/')
  .split(',').map(s => s.trim()).filter(Boolean);

// HARD BILLING GUARD — ids matching this are NEVER sent an inference probe, even
// when probing is explicitly enabled. The skip-prefix list above is about
// cold-loads; this one is about money, so it is not overridable by accident.
//
// This is not hypothetical. The catalog still holds the receipts: a model only
// enters the gateway catalog by returning HTTP 200 to the billable probe POST
// below, and these rows did, on the probe's own hourly cadence —
//   literouter/claude-opus-4.6-cheap:metered:full-context   18:45, 19:45, 20:45
//   lightrouter/claude-opus-4.7-cheap:metered:full-context  2026-07-13
//   literouter/claude-sonnet-4.6-cheap:metered:full-context 2026-08-01
// i.e. metered Claude Opus/Sonnet inference, once an hour, forever, to populate
// a catalog that (see below) nothing reads. They are dormant only because
// LiteLLM stopped listing them — re-register one and the billing resumes.
const GATEWAY_PROBE_BILLABLE_RE = new RegExp(
  process.env.GATEWAY_PROBE_BILLABLE_PATTERN ?? '(:metered|^literouter/|^lightrouter/)',
);

// The claude-gateway plane drives models through LiteLLM's Anthropic /v1/messages
// endpoint, which registers a DIFFERENT (much smaller) model set than the OpenAI
// chat-completions endpoint — e.g. void/* and some metered upstream models
// 404/403/500 on /v1/messages even though they list on /models.
//
// Availability comes from the `/models` GET — a free listing, and enough to answer
// "which models exist". The /v1/messages inference probe answers a strictly
// narrower question ("does this model accept the Anthropic agentic wire shape"),
// and it is NOT free: it bills on metered routes and cold-loads lazy backends.
// So it is now OPT-IN (`probe`), never on the hourly schedule. Rationale:
//   - ZERO agents run provider='claude-gateway' (measured 2026-09-25); the only
//     consumer of this catalog is one dashboard dropdown.
//   - The probe was non-deterministic anyway: four consecutive runs over the
//     identical 8-model list returned 1, 1, 2, 2 — it was measuring which models
//     finished loading inside the 15s timeout, not capability.
// Trade-off accepted: list-only can catalog a model that 404s on /v1/messages.
// On a plane with no agents that is a stale dropdown entry; the alternative was
// billable inference every hour. Pass probe=true to validate before relying on one.
async function refreshGatewayModels(probe = false): Promise<{ added: number; updated: number; missing: number }> {
  if (!config.litellm.enabled) return { added: 0, updated: 0, missing: 0 };
  const base   = config.litellm.baseURL.replace(/\/$/, '');
  const apiKey = config.litellm.apiKey;
  const fallback = [config.claude.gateway.model].filter(Boolean);

  // Step 1 — the free listing. Always runs; this is the availability signal.
  let listed: string[] = [];
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json() as { data?: Array<{ id?: string; model?: string }> };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      listed = (data?.data ?? []).map((m: any) => String(m?.id ?? m?.model ?? '')).filter(Boolean).filter(isChatCapable);
    } else {
      logger.warn('model-catalog: gateway /models failed', { status: res.status });
    }
  } catch (err) {
    logger.warn('model-catalog: gateway candidate list failed', { error: (err as Error).message });
  }

  // Step 2 — default path: catalog the listing as-is. No inference, no cost.
  if (!probe) {
    logger.info('model-catalog: claude-gateway list-only refresh (probe disabled)', { listed: listed.length });
    return upsertSeen('claude-gateway', listed.length > 0 ? listed : fallback);
  }

  // Step 3 — opt-in validation only. Drop billable ids (money) and cold-start
  // backends (load), in that order so the billing guard is never bypassed.
  const billable   = listed.filter(id => GATEWAY_PROBE_BILLABLE_RE.test(id));
  const candidates = listed.filter(id => !GATEWAY_PROBE_BILLABLE_RE.test(id)
                                      && !GATEWAY_PROBE_SKIP_PREFIXES.some(p => id.startsWith(p)));
  const skipped = listed.length - candidates.length - billable.length;
  if (billable.length > 0) {
    logger.warn('model-catalog: gateway probe refused on billable models', { refused: billable });
  }
  if (candidates.length === 0) {
    // Log rather than return silently: with every listed model skipped, the
    // probe line below never prints, and a missing log reads like a broken
    // refresh instead of a deliberate skip.
    logger.info('model-catalog: claude-gateway probe skipped (no probeable candidates)', { skipped, billable: billable.length, listed: listed.length });
    return upsertSeen('claude-gateway', listed.length > 0 ? listed : fallback);
  }

  // Representative agentic probe — NOT a plain "hi". The real claude-gateway
  // traffic (Claude Agent SDK over /v1/messages) carries tool definitions and
  // array-content blocks (assistant tool_use, user tool_result). Some upstreams
  // accept plain text but mistranslate those blocks (e.g. void/* → a Responses-API
  // ZodError on the content arrays), so a plain-text probe would false-pass them.
  // This exercises the exact content shapes that break, so a 200 means the model
  // can actually run an agentic turn through the gateway, not just echo text.
  const probeBody = (model: string) => JSON.stringify({
    model,
    max_tokens: 16,
    tools: [{ name: 'echo', description: 'Echo the text back', input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
    messages: [
      { role: 'user',      content: [{ type: 'text', text: 'Echo hello.' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_probe1', name: 'echo', input: { text: 'hello' } }] },
      { role: 'user',      content: [{ type: 'tool_result', tool_use_id: 'toolu_probe1', content: 'hello' }] },
    ],
  });
  async function onMessages(model: string): Promise<boolean> {
    try {
      const r = await fetch(`${base}/v1/messages`, {
        method:  'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body:    probeBody(model),
        signal:  AbortSignal.timeout(15000),
      });
      return r.status === 200;
    } catch { return false; }
  }

  const working: string[] = [];
  const CONC = 12;
  for (let i = 0; i < candidates.length; i += CONC) {
    const chunk = candidates.slice(i, i + CONC);
    const results = await Promise.all(chunk.map(async (m) => ({ m, ok: await onMessages(m) })));
    for (const { m, ok } of results) if (ok) working.push(m);
  }
  logger.info('model-catalog: claude-gateway /v1/messages probe', { probed: candidates.length, skipped, billable: billable.length, onMessages: working.length });
  // Billable ids are kept as listed-but-unvalidated rather than dropped: we chose
  // not to test them (our cost guard, not their failure), so removing them from the
  // catalog would punish a model for a decision we made on its behalf.
  const keep = [...working, ...billable];
  return upsertSeen('claude-gateway', keep.length > 0 ? keep : fallback);
}

// subscriptionProvider: true means the provider is billed via a flat subscription
// (Gemini CLI, Codex CLI, Claude CLI) — tokens are tracked but cost is always $0.
// tierOverrides: explicit tier pins applied at seed time (tier_overridden=1 is set
// so auto-classify never clobbers them on subsequent refreshes).
function upsertSeen(
  provider: string,
  modelIds: string[],
  subscriptionProvider = false,
  tierOverrides: Record<string, ModelTier> = {},
  meta: Record<string, ModelMeta> = {},
  additive = false,
): { added: number; updated: number; missing: number } {
  const db = getDb();
  const now = new Date().toISOString();
  const seen = new Set(modelIds);
  let added = 0;
  let updated = 0;

  const insert = db.prepare(`
    INSERT INTO model_catalog (id, provider, model_id, tier, tier_overridden, is_available, last_seen_at,
                               cost_per_1k_input, cost_per_1k_output, chat_capable, media_type, context_window)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      is_available       = 1,
      last_seen_at       = excluded.last_seen_at,
      updated_at         = datetime('now'),
      tier               = CASE WHEN tier_overridden = 1 THEN tier ELSE excluded.tier END,
      tier_overridden    = CASE WHEN tier_overridden = 1 THEN 1
                                WHEN excluded.tier_overridden = 1 THEN 1
                                ELSE 0 END,
      cost_per_1k_input  = CASE WHEN price_overridden = 1 THEN cost_per_1k_input  ELSE excluded.cost_per_1k_input  END,
      cost_per_1k_output = CASE WHEN price_overridden = 1 THEN cost_per_1k_output ELSE excluded.cost_per_1k_output END,
      chat_capable       = excluded.chat_capable,
      media_type         = excluded.media_type,
      -- Precedence: OBSERVED (learned from a real overflow) > declared > keep.
      -- ctx_window_observed pins a value we measured from the backend's own
      -- error, which outranks what it CLAIMS — those disagree exactly when the
      -- declaration is stale, which is the case worth surviving a refresh.
      -- COALESCE, not a bare overwrite: a transient /model/info hiccup returns
      -- null, and reverting to null would drop us back onto the static
      -- catch-all guess (10x too high for these models) until the next refresh.
      context_window     = CASE WHEN ctx_window_observed = 1 THEN context_window
                                ELSE COALESCE(excluded.context_window, context_window) END
  `);
  for (const modelId of modelIds) {
    const id = `${provider}:${modelId}`;
    const m = meta[modelId] ?? {};
    const manualTier = m.tier ?? tierOverrides[modelId];
    const tier = manualTier ?? classifyTier(modelId);
    const tierOverridden = manualTier ? 1 : 0;
    // Price precedence: subscription (flat-rate, genuinely 0 per token)
    // > provider-declared > priceFor() regex guess. Both declared values must be
    // present and finite; a half-declared pair would silently mix a real input
    // rate with a guessed output rate, which is harder to spot than either being
    // wrong on its own. Negative is rejected as malformed, 0 accepted (free tier).
    const declared =
      Number.isFinite(m.costInput as number)  && (m.costInput  as number) >= 0 &&
      Number.isFinite(m.costOutput as number) && (m.costOutput as number) >= 0
        ? { input: m.costInput as number, output: m.costOutput as number }
        : null;
    const price = subscriptionProvider ? { input: 0, output: 0 } : (declared ?? priceFor(modelId, tier));
    // Metadata wins over the name-regex when the provider gave us a model_type.
    const chatCapable = (m.chatCapable ?? isChatCapable(modelId)) ? 1 : 0;
    const mediaType = m.mediaType ?? null;
    // Only a positive integer counts as a declaration; 0/NaN/negative mean
    // "the provider didn't say" and must stay NULL so the static table is used.
    const ctxWindow = Number.isFinite(m.contextWindow) && (m.contextWindow as number) > 0
      ? Math.floor(m.contextWindow as number)
      : null;
    const before = db.prepare('SELECT id FROM model_catalog WHERE id = ?').get(id);
    insert.run(id, provider, modelId, tier, tierOverridden, now, price.input, price.output, chatCapable, mediaType, ctxWindow);
    if (before) updated++; else added++;
  }

  // Mark anything else for this provider as missing — UNLESS additive. Additive sources
  // are known to report an incomplete set (e.g. the Claude CLI now names only the *current*
  // model), so deactivating unseen entries would collapse a rich catalog snapshot.
  let missing = 0;
  if (!additive) {
    const provRows = db.prepare('SELECT id, model_id FROM model_catalog WHERE provider = ?').all(provider) as { id: string; model_id: string }[];
    const markMissing = db.prepare(`UPDATE model_catalog SET is_available = 0, updated_at = datetime('now') WHERE id = ?`);
    for (const row of provRows) {
      if (!seen.has(row.model_id)) {
        markMissing.run(row.id);
        missing++;
      }
    }
  }

  logAudit('model_catalog_refresh', 'model_catalog', undefined, { provider, added, updated, missing, total_seen: modelIds.length });
  logger.info('model-catalog: refresh complete', { provider, added, updated, missing, total: modelIds.length });
  return { added, updated, missing };
}

// ── Live context-window plumbing ────────────────────────────────────────────

/**
 * Push every known context window into the compactor's live tier.
 *
 * Call after any refresh that can change a window, and once on boot. Cheap
 * (one indexed SELECT over ~1.3k rows, then a Map rebuild) and idempotent.
 *
 * Provider-GENERIC by design: the static table exists precisely because this
 * column was always NULL, so every provider that starts publishing a window
 * benefits with no further code. Only rows with a non-null window participate;
 * everything else keeps falling through to the static table exactly as before.
 */
export function hydrateContextWindows(): number {
  try {
    const rows = getDb().prepare(`
      SELECT model_id, context_window FROM model_catalog
      WHERE context_window IS NOT NULL AND context_window > 0 AND is_available = 1
    `).all() as { model_id: string; context_window: number }[];
    setCatalogContextWindows(rows.map(r => [r.model_id, r.context_window] as [string, number]));
    logger.debug('model-catalog: hydrated context windows', { count: rows.length });
    return rows.length;
  } catch (err) {
    // Never let this break a refresh — an empty live tier degrades to the
    // static table, which is the pre-existing behaviour.
    logger.warn('model-catalog: context-window hydration failed', { error: (err as Error).message });
    return 0;
  }
}

/**
 * Parse the TRUE window out of an overflow error.
 *
 * A declared value is a CLAIM; this is a MEASUREMENT. They diverge exactly when
 * the declaration is stale — e.g. num_ctx was raised on Ollama but LiteLLM's
 * model_info was not updated — and that divergence is the dangerous direction:
 * a too-high declared window means compaction never fires and the turn dies at
 * the wall instead. One error teaches the real number and it stops recurring.
 *
 * MEASURED on this fleet: the same model reported 16384 on 2026-09-25 and 49152
 * on 2026-09-26, so the served window genuinely moves and no static config can
 * track it.
 */
const OBSERVED_CTX_RE = /available context size(?:\s+is)?\s*\(?\s*(\d{3,9})\s*tokens?/i;

export function parseObservedContextWindow(message: string): number | null {
  const m = OBSERVED_CTX_RE.exec(message ?? '');
  if (!m) return null;
  const n = Number(m[1]);
  // Sanity floor/ceiling: below ~512 is certainly not a window (it is a chunk
  // size or a token count from some other sentence), and above 10M is not a
  // real serving config. Writing either would be worse than learning nothing.
  if (!Number.isFinite(n) || n < 512 || n > 10_000_000) return null;
  return Math.floor(n);
}

/**
 * Persist an observed window and pin it against the hourly refresh.
 *
 * No-op unless the row already exists and the value actually changes, so a
 * repeated overflow does not churn the row or re-log.
 */
export function recordObservedContextWindow(provider: string, modelId: string, tokens: number): boolean {
  if (!provider || !modelId || !Number.isFinite(tokens) || tokens <= 0) return false;
  try {
    const db = getDb();
    const id = `${provider}:${modelId}`;
    const row = db.prepare('SELECT context_window FROM model_catalog WHERE id = ?')
      .get(id) as { context_window: number | null } | undefined;
    if (!row) return false;                              // unknown model — nothing to correct
    if (row.context_window === Math.floor(tokens)) return false;  // already learned
    db.prepare(`
      UPDATE model_catalog
         SET context_window = ?, ctx_window_observed = 1, updated_at = datetime('now')
       WHERE id = ?
    `).run(Math.floor(tokens), id);
    logger.warn('model-catalog: learned observed context window', {
      provider, model: modelId, declared: row.context_window, observed: Math.floor(tokens),
    });
    logAudit('model_ctx_window_observed', 'model_catalog', id, {
      declared: row.context_window, observed: Math.floor(tokens),
    });
    hydrateContextWindows();   // take effect immediately, not at the next refresh
    return true;
  } catch (err) {
    logger.warn('model-catalog: failed to record observed context window', { error: (err as Error).message });
    return false;
  }
}

// ── Public read API ─────────────────────────────────────────────────────────

export interface ListCatalogOpts {
  provider?:           string;
  tier?:               ModelTier;
  includeUnavailable?: boolean;
  chatCapable?:        boolean;  // true = only return chat-capable models (triage use)
  mediaType?:          'image' | 'video' | 'audio';  // filter to a media category
}

export function listCatalog(opts: ListCatalogOpts = {}): ModelCatalogRow[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.provider)     { where.push('provider = ?'); args.push(opts.provider); }
  if (opts.tier)         { where.push('tier = ?');     args.push(opts.tier); }
  if (!opts.includeUnavailable) where.push('is_available = 1');
  if (opts.chatCapable)  where.push('chat_capable = 1');
  if (opts.mediaType)    { where.push('media_type = ?'); args.push(opts.mediaType); }
  const sql = `
    SELECT * FROM model_catalog
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY provider ASC, tier ASC, model_id ASC
  `;
  return getDb().prepare(sql).all(...args) as ModelCatalogRow[];
}

// Effort/reasoning suffixes some CLIs append to a model id (notably agy, e.g.
// "gemini-3-5-flash-medium"). Stripped before a normalized equivalence match.
const EFFORT_SUFFIXES = ['-thinking-lite', '-thinking', '-medium', '-minimal', '-low', '-high', '-max'];

function stripEffortSuffix(id: string): string {
  const lower = id.toLowerCase();
  for (const s of EFFORT_SUFFIXES) {
    if (lower.endsWith(s)) return id.slice(0, id.length - s.length);
  }
  return id;
}

// Separator-insensitive key so agy's dash-versioned slug (gemini-3-5-flash)
// matches the catalog's dot-versioned id (gemini-3.5-flash).
function modelKey(id: string): string {
  return id.toLowerCase().replace(/[-.]/g, '');
}

/**
 * Resolve any model id (e.g. a CLI provider's model) to the equivalent model(s)
 * on an API provider, for chat-mode fallback. Returns an ORDERED list of
 * candidates — VoidAI preferred, OpenRouter as the resilience fallback (so a
 * flaky VoidAI model, e.g. its gemini, can be retried on OpenRouter). Strategy
 * per provider: strip a provider prefix, try an exact catalog match, then a
 * normalized match (effort suffix removed, dash/dot-insensitive). Empty when
 * nothing matches.
 *
 *   gpt-5.4                              -> [voidai gpt-5.4, openrouter openai/gpt-5.4]
 *   claude-sonnet-4-6                    -> [voidai claude-sonnet-4-6]
 *   antigravity/gemini-3-5-flash-medium  -> [voidai gemini-3.5-flash, openrouter google/gemini-3.5-flash]
 */
export function resolveEquivalentApiModels(rawModel: string): Array<{ provider: 'voidai' | 'openrouter'; model: string }> {
  const out: Array<{ provider: 'voidai' | 'openrouter'; model: string }> = [];
  if (!rawModel) return out;
  const bare = rawModel.includes('/') ? rawModel.split('/').pop()! : rawModel;
  const voidaiRows = listCatalog({ provider: 'voidai' }).map(r => r.model_id);
  const orRows     = listCatalog({ provider: 'openrouter' }).map(r => r.model_id);
  const push = (provider: 'voidai' | 'openrouter', model: string | undefined) => {
    if (model && !out.some(o => o.provider === provider && o.model === model)) out.push({ provider, model });
  };

  // 1. Exact id match (VoidAI preferred, then OpenRouter family-prefixed).
  if (voidaiRows.includes(bare)) push('voidai', bare);
  push('openrouter', orRows.find(m => m === bare || m.endsWith('/' + bare)));

  // 2. Normalized match: drop the effort suffix, compare separator-insensitively.
  const key = modelKey(stripEffortSuffix(bare));
  push('voidai', voidaiRows.find(m => modelKey(m) === key));
  push('openrouter', orRows.find(m => modelKey(m.split('/').pop()!) === key));

  return out;
}

export function setPriceOverride(provider: string, modelId: string, input: number | null, output: number | null): void {
  const id = `${provider}:${modelId}`;
  if (input === null && output === null) {
    // Reset → re-derive on next refresh.
    getDb().prepare(`
      UPDATE model_catalog
      SET price_overridden = 0, updated_at = datetime('now')
      WHERE id = ?
    `).run(id);
  } else {
    getDb().prepare(`
      UPDATE model_catalog
      SET price_overridden   = 1,
          cost_per_1k_input  = ?,
          cost_per_1k_output = ?,
          updated_at         = datetime('now')
      WHERE id = ?
    `).run(input, output, id);
  }
  logAudit('model_price_override', 'model_catalog', id, { input, output });
}

export function setTierOverride(provider: string, modelId: string, tier: ModelTier | null): void {
  const id = `${provider}:${modelId}`;
  if (tier === null) {
    // Reset override; auto-classify will reapply on next refresh.
    getDb().prepare(`
      UPDATE model_catalog
      SET tier_overridden = 0, tier = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(classifyTier(modelId), id);
  } else {
    getDb().prepare(`
      UPDATE model_catalog
      SET tier_overridden = 1, tier = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(tier, id);
  }
  logAudit('model_tier_override', 'model_catalog', id, { tier });
}

// ── Background refresh scheduler ────────────────────────────────────────────

let refreshTimer: NodeJS.Timeout | null = null;

export function startCatalogRefresh(): void {
  // Publish the live window tier from what the DB ALREADY holds, before any
  // network call. runAll() is async and the first turn can beat it; without
  // this, a boot-time compaction would silently use the static table for the
  // models we already know the real window for.
  hydrateContextWindows();
  // Run immediately, then every hour.
  void runAll();
  refreshTimer = setInterval(() => { void runAll(); }, 60 * 60 * 1000);
}

export function stopCatalogRefresh(): void {
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
}

// Drop catalog rows for providers that are no longer in MODEL_PROVIDERS (e.g.
// venice/kimi-api/opencode/gemini after being pruned). Otherwise stale rows keep
// the removed provider visible on the Providers status page and in model lists.
// MODEL_PROVIDERS values are fixed literals — safe to inline in the SQL.
function pruneRemovedProviders(): void {
  const valid = MODEL_PROVIDERS.map(p => `'${p}'`).join(', ');
  try {
    const res = getDb().prepare(`DELETE FROM model_catalog WHERE provider NOT IN (${valid})`).run();
    if (res.changes > 0) logger.info('model-catalog: pruned rows for removed providers', { removed: res.changes });
  } catch (err) {
    logger.warn('model-catalog: prune removed-providers failed', { err: (err as Error).message });
  }
}

async function runAll(): Promise<void> {
  pruneRemovedProviders();
  for (const provider of MODEL_PROVIDERS) {
    if (provider === 'voidai'  && !config.voidai.apiKey)   continue;
    if (provider === 'kimi'    && !config.claude.gateways.kimi.apiKey)    continue;
    if (provider === 'minimax' && !config.claude.gateways.minimax.apiKey) continue;
    if (provider === 'claude-interactive' && !config.claudeInteractive.enabled) continue;
    if (provider === 'ollama'  && !config.ollama.enabled)   continue;
    if (provider === 'litellm' && !config.litellm.enabled)  continue;
    if (provider === 'claude-gateway' && !config.litellm.enabled) continue;
    if (provider === 'abacus'  && !config.abacus.apiKey)    continue;
    if (provider === 'venice'  && !config.venice.apiKey)    continue;
    try {
      await refreshCatalog(provider);
    } catch (err) {
      logger.warn('catalog refresh failed', { provider, err: (err as Error).message });
    }
  }
}

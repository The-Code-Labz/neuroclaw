import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import type { ChatCompletionTool } from 'openai/resources';
import { config } from '../config';
import { toGeminiFunctionDeclarations, type OpenAITool } from '../integrations/gemini-tools';
import { createStreamScrubber } from '../broker/scrubber';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';

// ── Error types ──────────────────────────────────────────────────────────────

export class AntigravityAuthError extends Error {
  constructor(m = 'run "antigravity auth login" to authenticate') {
    super(m); this.name = 'AntigravityAuthError';
  }
}

export class AntigravityRateLimitError extends Error {
  constructor(m = 'Antigravity rate limit exceeded') {
    super(m); this.name = 'AntigravityRateLimitError';
  }
}

// ── Credentials — V4 multi-account format ────────────────────────────────────

interface AntigravityAccount {
  refreshToken: string;
  email?: string;
  enabled?: boolean;
}

interface AntigravityCredentials {
  version: number;
  accounts: AntigravityAccount[];
  activeIndex: number;
}

interface TokenCache { accessToken: string; expiresAt: number }
let _tokenCache: TokenCache | null = null;
let _refreshPromise: Promise<string> | null = null;

function resolveCredentialsPath(): string {
  const envPath = config.antigravity.credentialsPath;
  if (envPath) return envPath;
  return join(homedir(), '.config', 'opencode', 'antigravity-accounts.json');
}

async function readActiveRefreshToken(): Promise<string> {
  try {
    const raw = await readFile(resolveCredentialsPath(), 'utf-8');
    const data = JSON.parse(raw) as AntigravityCredentials;
    const account = data.accounts?.[data.activeIndex ?? 0];
    if (!account?.refreshToken) throw new AntigravityAuthError();
    return account.refreshToken;
  } catch (e) {
    if (e instanceof AntigravityAuthError) throw e;
    throw new AntigravityAuthError();
  }
}

async function doRefresh(refreshToken: string): Promise<string> {
  const clientId     = config.antigravity.clientId;
  const clientSecret = config.antigravity.clientSecret;
  if (!clientId || !clientSecret) {
    throw new AntigravityAuthError('ANTIGRAVITY_CLIENT_ID and ANTIGRAVITY_CLIENT_SECRET must be set');
  }
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'refresh_token',
      refresh_token: refreshToken,
      client_id:     clientId,
      client_secret: clientSecret,
    }),
  });
  if (res.status === 400 || res.status === 401) {
    throw new AntigravityAuthError('Refresh token revoked — run "antigravity auth login"');
  }
  if (!res.ok) throw new Error(`Token refresh failed: HTTP ${res.status}`);
  const data = (await res.json()) as { access_token: string; expires_in: number };
  // Clamp to 0 so a very short expires_in (< 60s) doesn't produce a past timestamp
  // that poisons the cache and causes a refresh storm on every subsequent call.
  _tokenCache = { accessToken: data.access_token, expiresAt: Date.now() + Math.max(0, data.expires_in - 60) * 1000 };
  return data.access_token;
}

export async function getAntigravityToken(): Promise<string> {
  if (_tokenCache && Date.now() < _tokenCache.expiresAt) return _tokenCache.accessToken;
  if (_refreshPromise) return _refreshPromise;
  const refreshToken = await readActiveRefreshToken();
  _refreshPromise = doRefresh(refreshToken).finally(() => { _refreshPromise = null; });
  return _refreshPromise;
}

// ── Concurrency queue ────────────────────────────────────────────────────────

const _queue: Array<() => void> = [];
let _active = 0;
function acquire(): Promise<void> {
  const limit = Math.max(1, config.antigravity.concurrencyLimit || 1);
  return new Promise(resolve => {
    if (_active < limit) { _active++; resolve(); return; }
    _queue.push(() => { _active++; resolve(); });
  });
}
function release(): void {
  _active--;
  const next = _queue.shift();
  if (next) next();
}
export function getAntigravityQueueLength(): number { return _queue.length; }

// ── Types ────────────────────────────────────────────────────────────────────

export interface AntigravityUsage {
  input_tokens?:  number;
  output_tokens?: number;
}

export interface AntigravityOptions {
  prompt:        string;
  systemPrompt?: string;
  model?:        string;
  tools?:        ChatCompletionTool[];
  agentId?:      string | null;
  sessionId?:    string | null;
  onUsage?:      (u: AntigravityUsage) => void;
}

interface GeminiStreamChunk {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { code: number; message: string };
}

// ── Stream ───────────────────────────────────────────────────────────────────

export async function* streamAntigravityChat(opts: AntigravityOptions): AsyncGenerator<string, void, void> {
  await acquire();
  const sub      = await buildAgentScopedEnv(opts.agentId ?? null, 'antigravity', {});
  const scrubber = createStreamScrubber(sub.resolved);
  try {
    const token    = await getAntigravityToken();
    const model    = opts.model ?? config.antigravity.model;
    const endpoint = `${config.antigravity.apiEndpoint}/v1internal:streamGenerateContent?alt=sse`;

    const body: Record<string, unknown> = {
      model,
      contents: [{ role: 'user', parts: [{ text: opts.prompt }] }],
    };
    if (opts.systemPrompt) {
      body.systemInstruction = { parts: [{ text: opts.systemPrompt }] };
    }
    if (opts.tools?.length) {
      body.tools = [{ functionDeclarations: toGeminiFunctionDeclarations(opts.tools as unknown as OpenAITool[]) }];
    }

    const res = await fetch(endpoint, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(config.antigravity.timeoutMs),
    });

    if (res.status === 401) throw new AntigravityAuthError();
    if (res.status === 429) throw new AntigravityRateLimitError();
    if (!res.ok) { const t = await res.text().catch(() => ''); throw new Error(`Antigravity ${res.status}: ${t}`); }

    const reader  = res.body!.getReader();
    const decoder = new TextDecoder();
    let   buf     = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const json = line.slice(6).trim();
        if (!json || json === '[DONE]') continue;
        let chunk: GeminiStreamChunk;
        try { chunk = JSON.parse(json); } catch { continue; }
        if (chunk.error) {
          if (chunk.error.code === 401) throw new AntigravityAuthError();
          if (chunk.error.code === 429) throw new AntigravityRateLimitError();
          throw new Error(`Antigravity stream error: ${chunk.error.message}`);
        }
        const text = chunk.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) yield scrubber.push(text);
        if (chunk.usageMetadata) {
          opts.onUsage?.({ input_tokens: chunk.usageMetadata.promptTokenCount, output_tokens: chunk.usageMetadata.candidatesTokenCount });
        }
      }
    }
    // Flush scrubber holdback at end of stream
    const tail = scrubber.flush();
    if (tail) yield tail;
  } finally {
    release();
  }
}

// ── Probe ────────────────────────────────────────────────────────────────────

export interface AntigravityProbeResult { ok: boolean; model: string | null; error?: string }

export async function probeAntigravity(): Promise<AntigravityProbeResult> {
  const model = config.antigravity.model;
  try {
    const token = await getAntigravityToken();
    const res = await fetch(`${config.antigravity.apiEndpoint}/v1internal:generateContent`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify({ model, contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
      signal:  AbortSignal.timeout(10_000),
    });
    if (res.status === 401) return { ok: false, model, error: 'auth error — run "antigravity auth login"' };
    if (!res.ok)            return { ok: false, model, error: `HTTP ${res.status}` };
    return { ok: true, model };
  } catch (err) {
    if (err instanceof AntigravityAuthError) return { ok: false, model, error: err.message };
    return { ok: false, model: null, error: (err as Error).message };
  }
}

// ── Model list ───────────────────────────────────────────────────────────────

// Model IDs must match `opencode models` output exactly — OpenCode resolves
// these via the antigravity plugin when provider=antigravity agents run.
export const ANTIGRAVITY_MODELS = [
  'google/antigravity-gemini-3.1-pro',
  'google/antigravity-gemini-3-flash',
  'google/antigravity-claude-sonnet-4-6',
  'google/antigravity-claude-opus-4-6-thinking',
] as const;

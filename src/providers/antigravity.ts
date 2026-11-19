// Antigravity CLI provider — drives the `agy` binary via subprocess.
// Replaces the previous OAuth/HTTP approach which relied on the OpenCode
// antigravity plugin and violated Google's ToS.
//
// Auth is handled entirely by the `agy` binary (Google OAuth via browser on
// first launch). This harness just spawns it, passes the prompt via --print,
// and streams stdout as plain text.

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import { logger } from '../utils/logger';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber, scrubOutput } from '../broker/scrubber';

// ── Error types ──────────────────────────────────────────────────────────────

export class AntigravityAuthError extends Error {
  constructor(m = 'agy authentication required — run `agy` once to log in via Google OAuth') {
    super(m); this.name = 'AntigravityAuthError';
  }
}

export class AntigravityRateLimitError extends Error {
  constructor(m = 'Antigravity rate limit or quota exceeded') {
    super(m); this.name = 'AntigravityRateLimitError';
  }
}

// ── Binary resolution ────────────────────────────────────────────────────────

export function resolveCliBinary(): string | undefined {
  const cmd = config.antigravity.cliCommand;
  if (path.isAbsolute(cmd) && fs.existsSync(cmd)) return cmd;
  const which = spawnSync('which', [cmd], { encoding: 'utf-8' });
  const found = which.stdout?.trim();
  if (found) return found;
  const home = process.env.HOME ?? '';
  const candidates = [
    home && path.join(home, '.local/bin', cmd),
    `/usr/local/bin/${cmd}`,
    `/opt/homebrew/bin/${cmd}`,
  ].filter(Boolean) as string[];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return undefined;
}

// ── Settings / model ─────────────────────────────────────────────────────────

function resolveSettingsPath(): string {
  const override = config.antigravity.settingsDir;
  const base = override || path.join(process.env.HOME ?? '', '.gemini', 'antigravity-cli');
  return path.join(base, 'settings.json');
}

// Authoritative model list — display names must match agy EXACTLY, because
// writeModelToSettings() puts them straight into settings.json and agy rejects
// anything it doesn't recognise ("Error: invalid model selection").
//
// Ground truth (re-verified live 2026-11-04, agy 1.5.0) via `agy models`, which
// as of this version emits "slug<TAB>Display Name" pairs directly — no more
// guessing. Gemini 3.6/3.5 Flash and 3.1 Pro have been retired and replaced by
// the 3.8 Flash family. Update here when agy adds or removes models; the live
// refresh below keeps availability in sync automatically.
export const MODEL_DISPLAY_NAMES: Record<string, string> = {
  'antigravity/gemini-3-8-flash-high':     'Gemini 3.8 Flash (High)',
  'antigravity/gemini-3-8-flash-medium':   'Gemini 3.8 Flash (Medium)',
  'antigravity/gemini-3-8-flash-low':      'Gemini 3.8 Flash (Low)',
  'antigravity/claude-sonnet-4-6-thinking':'Claude Sonnet 4.6 (Thinking)',
  'antigravity/claude-opus-4-6-thinking':  'Claude Opus 4.6 (Thinking)',
  'antigravity/gpt-oss-120b-medium':       'GPT-OSS 120B (Medium)',
};

// Converts an agy display name to a slug-style internal model ID.
export function slugifyAntigravityModel(displayName: string): string {
  return 'antigravity/' + displayName
    .toLowerCase()
    .replace(/[():,]/g, '')
    .trim()
    .replace(/[\s.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function toDisplayName(modelId: string): string {
  return MODEL_DISPLAY_NAMES[modelId] ?? modelId;
}

function writeModelToSettings(modelId: string): void {
  const displayName = MODEL_DISPLAY_NAMES[modelId];
  if (!displayName) {
    // Unknown model ID — skip write to avoid corrupting settings.json with a raw slug.
    logger.warn('antigravity: unknown model ID, skipping settings.json write', { modelId });
    return;
  }
  const p = resolveSettingsPath();
  let settings: Record<string, unknown> = {};
  try { settings = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { /* start fresh */ }
  settings.model = displayName;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
}

// ── Concurrency gate ─────────────────────────────────────────────────────────
// All agents share one model written once at startup (initAntigravityModel).
// The gate still throttles parallel agy processes to ANTIGRAVITY_CONCURRENCY_LIMIT
// but no longer needs to be 1 to prevent settings.json write races.

const _queue: Array<() => void> = [];
let _active = 0;
function acquire(): Promise<void> {
  const limit = config.antigravity.concurrencyLimit;
  // 0 = unlimited — skip the gate entirely, let agy quota be the natural limit.
  if (limit <= 0) return Promise.resolve();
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

// ── One-time startup model init ───────────────────────────────────────────────
// Call once when the server boots. Writes the configured model to settings.json
// so every subsequent agy spawn picks it up without per-call writes or races.
export function initAntigravityModel(): void {
  const model = config.antigravity.model;
  if (!model) return;
  try {
    writeModelToSettings(model);
    logger.info('antigravity: model written to settings.json', { model });
  } catch (err) {
    logger.warn('antigravity: failed to write model to settings.json at startup', { err: (err as Error).message });
  }
}


// ── Types ─────────────────────────────────────────────────────────────────────

export interface AntigravityUsage {
  input_tokens?:  number;
  output_tokens?: number;
}

export interface AntigravityOptions {
  prompt:        string;
  systemPrompt?: string;
  model?:        string;
  agentId?:      string | null;
  sessionId?:    string | null;
  onUsage?:      (u: AntigravityUsage) => void;
  /** External abort (runaway/stop). SIGKILLs the agy --print child. [Item I4a] */
  signal?:       AbortSignal;
}

// ── Stream ────────────────────────────────────────────────────────────────────

const THINKING_MODELS = new Set([
  'antigravity/claude-sonnet-4-6-thinking',
  'antigravity/claude-opus-4-6-thinking',
]);

export async function* streamAntigravityChat(opts: AntigravityOptions): AsyncGenerator<string, void, void> {
  const resolvedModel = opts.model ?? config.antigravity.model;
  if (THINKING_MODELS.has(resolvedModel)) {
    throw new Error(
      `antigravity thinking model '${resolvedModel}' is not supported in --print mode — assign a non-thinking model to this agent`
    );
  }

  await acquire();

  // Always write the model to settings.json while holding the gate — agy has no
  // --model flag so settings.json is the only way to select a model. Writing
  // unconditionally prevents stale-config bugs when the env var changes at runtime
  // without a restart (hot-reload updates config but not settings.json).
  const globalModel    = config.antigravity.model;
  const requestedModel = opts.model ?? globalModel;
  writeModelToSettings(requestedModel);

  const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'antigravity', process.env as Record<string, string>);
  const scrubber = createStreamScrubber(sub.resolved);
  try {
    const cmd = resolveCliBinary();
    if (!cmd) {
      yield '[antigravity (agy) binary not found — install it or set ANTIGRAVITY_CLI_COMMAND]';
      return;
    }

    const model = requestedModel;

    const fullPrompt = opts.systemPrompt
      ? `[SYSTEM]\n${opts.systemPrompt}\n[/SYSTEM]\n\n${opts.prompt}`
      : opts.prompt;

    const child: ChildProcess = spawn(cmd, ['--print', fullPrompt], {
      env:   sub.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(
      () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } },
      config.antigravity.timeoutMs,
    );
    // External abort (runaway/stop): SIGKILL the child. The exit check below already
    // has a `signalCode !== null` branch, so a killed child throws (closes as error)
    // rather than returning truncated output as success. [Item I4a]
    const onAbort = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    let stderrAccum = '';
    const STDERR_MAX = 50_000;
    child.stderr!.on('data', (d: Buffer) => {
      stderrAccum += d.toString('utf8');
      if (stderrAccum.length > STDERR_MAX) stderrAccum = stderrAccum.slice(-STDERR_MAX);
    });

    let yieldedBytes = 0;
    try {
      for await (const chunk of child.stdout!) {
        const text = (chunk as Buffer).toString('utf8');
        yieldedBytes += text.length;
        const safe = scrubber.push(text);
        if (safe) yield safe;
      }
      const tail = scrubber.flush();
      if (tail) { yieldedBytes += tail.length; yield tail; }

      await new Promise<void>(resolve => child.on('close', () => resolve()));
      if ((child.exitCode !== 0 && child.exitCode !== null) || child.signalCode !== null) {
        const rawErr = stderrAccum.trim();
        const scrubbed = rawErr ? scrubOutput(rawErr, sub.resolved).scrubbed : '';
        const signal = child.signalCode ? ` (signal: ${child.signalCode})` : '';
        const summary = scrubbed || `(no stderr${signal})`;
        logger.error('agy exited non-zero', { exitCode: child.exitCode, signal: child.signalCode, error: scrubbed.slice(0, 1000) });
        if (/auth|login|credentials|expired|unauthenticated|unauthorized/i.test(summary)) throw new AntigravityAuthError(summary.slice(0, 400));
        if (/rate.?limit|429|quota/i.test(summary)) throw new AntigravityRateLimitError(summary.slice(0, 400));
        throw new Error(`agy exited ${child.exitCode}${signal}: ${summary.slice(0, 800)}`);
      }
      // agy exited 0 but wrote nothing to stdout — this is not a silent success;
      // it means the model produced no response (e.g. a thinking model that only
      // wrote its reasoning chain to stderr, or agy doesn't support --print for
      // this model). Surface as an explicit error so the SSE route can send a
      // proper `error` event instead of a silent empty stream.
      if (yieldedBytes === 0) {
        const stderrHint = stderrAccum.trim();
        const scrubbed   = stderrHint ? scrubOutput(stderrHint, sub.resolved).scrubbed : '';
        const hint       = scrubbed ? `: ${scrubbed.slice(0, 400)}` : ' (check that this model supports --print mode)';
        logger.warn('agy exited 0 with no stdout output', {
          model:  opts.model ?? config.antigravity.model,
          stderr: scrubbed.slice(0, 500),
        });
        throw new Error(`agy produced no response${hint}`);
      }
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    if (requestedModel !== globalModel) writeModelToSettings(globalModel);
    release();
  }
}

// ── Probe ──────────────────────────────────────────────────────────────────────

export interface AntigravityProbeResult { ok: boolean; model: string | null; error: string | null }

export async function probeAntigravity(): Promise<AntigravityProbeResult> {
  const model = config.antigravity.model;
  return new Promise(resolve => {
    const cmd = resolveCliBinary();
    if (!cmd) return resolve({ ok: false, model, error: 'agy binary not found — install Antigravity CLI' });
    const child = spawn(cmd, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout!.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('error', (err: Error) => resolve({ ok: false, model, error: err.message }));
    child.on('close', (code: number | null) => {
      if (code !== 0) return resolve({ ok: false, model, error: stderr.trim() || `exit ${code}` });
      resolve({ ok: true, model: stdout.trim() || model, error: null });
    });
  });
}

// ── Model list ────────────────────────────────────────────────────────────────

// Internal model IDs used in the NeuroClaw catalog and agent model picker.
// Maps to agy display names via MODEL_DISPLAY_NAMES above.
// Fallback list used only when `agy --print /models` is unavailable.
export const ANTIGRAVITY_MODELS = Object.keys(MODEL_DISPLAY_NAMES);

// ── Live queries via CLI slash commands ───────────────────────────────────────

const TIER_WORDS = new Set(['high', 'medium', 'low', 'thinking']);

// agy's own slug↔display naming is not bijective: `agy models` reports
// "claude-sonnet-4-6" but its display name is "Claude Sonnet 4.6 (Thinking)",
// which slugifies to "...-4-6-thinking" — so the reverse lookup misses and we'd
// derive "Claude Sonnet 4 6", a name agy rejects outright. Exact-slug overrides
// for those irregular cases. (Claude Opus already carries "-thinking" in its
// slug, so it maps cleanly and needs no entry.)
const SLUG_DISPLAY_OVERRIDES: Record<string, string> = {
  'claude-sonnet-4-6': 'Claude Sonnet 4.6 (Thinking)',
};

// Best-effort slug → display name, used ONLY for models agy grows that aren't in
// the curated map yet (e.g. "gemini-4.0-flash-high" → "Gemini 4.0 Flash (High)").
// Irregular names (Claude's "4.6" + implicit "(Thinking)") are covered by the map,
// so derivation never has to guess at them.
function deriveDisplayName(slug: string): string {
  const parts = slug.split('-');
  const tier = parts.length > 1 && TIER_WORDS.has(parts[parts.length - 1]) ? parts.pop()! : null;
  const base = parts
    .map(p => (/^[0-9]/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)))
    .join(' ');
  return tier ? `${base} (${tier.charAt(0).toUpperCase()}${tier.slice(1)})` : base;
}

/**
 * Live model list via the `agy models` subcommand.
 *
 * History: this used to run `agy --print /models`, which sends "/models" as a
 * *chat message* — the LLM's prose reply got slugified straight into the catalog
 * (82 rows of junk like "antigravity/###-how-to-switch-models..."). It was then
 * hard-disabled to stop the bleeding, which froze the list and left the entire
 * Gemini 3.6 family unselectable.
 *
 * `agy models` is a real subcommand: deterministic, exit 0. As of agy 1.5.0 it
 * emits "slug<TAB>Display Name" pairs — agy's own official display name, no
 * more guessing/deriving. Older agy builds emitted one bare slug per line with
 * no display name; that shape is still handled below as a fallback via the
 * curated map / deriveDisplayName(), in case a future agy build reverts to it.
 * The strict slug guard is what makes this safe either way — any prose line
 * (spaces/punctuation, no tab) is rejected rather than slugified into the
 * catalog. Returns display names because refreshAntigravity() keys off them.
 */
export async function fetchAntigravityModels(timeoutMs = 15_000): Promise<string[]> {
  const cmd = resolveCliBinary();
  if (!cmd) return [];
  return new Promise(resolve => {
    const child = spawn(cmd, ['models'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve([]);
    }, timeoutMs);
    child.stdout!.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      if (code !== 0) return resolve([]);
      const names: string[] = [];
      const slugGuard = /^[a-z0-9][a-z0-9.-]*$/;
      for (const raw of out.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const tab = line.indexOf('\t');
        if (tab !== -1) {
          // Current format (agy >= 1.5.0): "slug<TAB>Display Name" — trust
          // agy's own display name directly, skip guessing entirely.
          const slug = line.slice(0, tab).trim();
          const display = line.slice(tab + 1).trim();
          if (!slug || !display || !slugGuard.test(slug)) continue;
          names.push(display);
          continue;
        }
        // Legacy format: bare slug per line, no display name supplied.
        const slug = line;
        if (!slugGuard.test(slug) || !slug.includes('-')) continue;
        const known = SLUG_DISPLAY_OVERRIDES[slug] ?? MODEL_DISPLAY_NAMES[slugifyAntigravityModel(slug)];
        if (known) { names.push(known); continue; }
        const derived = deriveDisplayName(slug);
        logger.warn('antigravity: model not in curated map — derived display name', { slug, derived });
        names.push(derived);
      }
      // Never let a partial/empty parse wipe the catalog; caller falls back to
      // the curated list when we return [].
      return resolve(names.length > 0 ? names : []);
    });
  });
}

export interface AntigravityUsageRow {
  provider:     string;
  callCount:    number;
  inputTokens:  number;
  outputTokens: number;
  totalTokens:  number;
  estCost:      string;
}

export async function fetchAntigravityUsage(timeoutMs = 8_000): Promise<AntigravityUsageRow[]> {
  return new Promise(resolve => {
    const cmd = resolveCliBinary();
    if (!cmd) return resolve([]);
    const child = spawn(cmd, ['--print', '/usage'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve([]);
    }, timeoutMs);

    child.stdout!.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('close', () => {
      clearTimeout(timer);
      const rows: AntigravityUsageRow[] = [];
      for (const line of out.split('\n')) {
        // Match markdown table rows with 6 cells
        const cells = line.split('|').map(c => c.trim()).filter(Boolean);
        if (cells.length !== 6) continue;
        const [provider, callCount, inputTokens, outputTokens, totalTokens, estCost] = cells;
        if (!provider || /^-+$/.test(provider) || provider.toLowerCase() === 'provider') continue;
        const parseNum = (s: string) => parseInt(s.replace(/[^0-9]/g, ''), 10) || 0;
        rows.push({
          provider:     provider.replace(/\*\*/g, '').trim(),
          callCount:    parseNum(callCount),
          inputTokens:  parseNum(inputTokens),
          outputTokens: parseNum(outputTokens),
          totalTokens:  parseNum(totalTokens),
          estCost:      estCost.trim(),
        });
      }
      resolve(rows);
    });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
  });
}

export function logAntigravityCliInfo(): void {
  logger.info('Antigravity backend: agy CLI', {
    cliCommand:       config.antigravity.cliCommand,
    model:            config.antigravity.model,
    timeoutMs:        config.antigravity.timeoutMs,
    concurrencyLimit: config.antigravity.concurrencyLimit,
  });
}

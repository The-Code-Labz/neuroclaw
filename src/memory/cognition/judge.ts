// Judge provider abstraction for the memory cognition worker
// (spec §4.3; security conditions C6a/C6b/C6c/C6d — Nightwing §N6).
//
// EGRESS IS THE RISK HERE. `MEMORY_COGNITION_JUDGE_URL` / `_FALLBACK_URLS` are
// env-sourced and env is live-writable in-process (PATCH /api/env hot-reloads
// dotenv with override:true), so a changed URL would silently redirect every
// judge payload — full vault prose — to an attacker-chosen host. And the
// dialect probe has no server-identity check: it will confirm a dialect from
// ANYTHING returning the right 400 shape. The controls, in order:
//
//  1. C6a/C6b HOST ALLOW-LIST: every configured URL must resolve to the mesh
//     CGNAT range (100.64/10) or loopback, enforced BEFORE any probe or
//     payload leaves the process. Plaintext HTTP is acceptable only because
//     Netbird encrypts mesh transport peer-to-peer — that reasoning is pinned
//     here and enforced, not left incidental. ~20 lines, kills the worst case.
//  2. C6c CANARY: the first payload an unconfirmed endpoint ever receives is a
//     hardcoded, content-free constant — never real vault prose.
//  3. C6d CHAT-FALLBACK: off by default; a local-judge outage degrades to NO
//     judgment, never to silently shipping the vault to a hosted provider.

import { config } from '../../config';
import { logHive } from '../../system/hive-mind';
import { resolveChatLane } from './chat-fallback';
import { kevBody } from './systemone-kev';
import { d1Body } from './systemone-d1';
import {
  BackendExhaustedError, ContractError, TransportError,
  type AnswerValue, type JudgeBackend, type JudgeResult, type JudgeSpec,
} from './types';
// The margin definition is cross-validated and lives in exactly one module.
// Reimplementing it here is how two call sites end up gating on slightly
// different statistics and only one of them is the validated one.
import { computeMargin } from '../../system/kev4b-client';

// ── C6a/C6b: host allow-list ─────────────────────────────────────────────────

/**
 * Mesh (100.64/10 CGNAT) + loopback only. Anything else is refused before any
 * network I/O. Hostnames other than literal localhost do NOT resolve — the
 * allow-list is address-shaped on purpose: a DNS name is one registrar move
 * away from pointing anywhere; a 100.64/10 address is not.
 */
export function isAllowedJudgeHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127) return true;                    // loopback range
  return a === 100 && b >= 64 && b <= 127;       // 100.64.0.0 – 100.127.255.255 (Netbird mesh)
}

/** Parse + allow-list a judge URL. Throws (and hive-events) on refusal. */
export function assertJudgeUrlAllowed(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return refuse(rawUrl, 'unparseable URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return refuse(rawUrl, `protocol ${url.protocol}`);
  if (!isAllowedJudgeHost(url.hostname)) return refuse(rawUrl, `host ${url.hostname} is outside mesh/loopback`);
  return url;
}

function refuse(rawUrl: string, reason: string): never {
  try {
    logHive('cognition_host_refused',
      `cognition: judge URL refused by allow-list (${reason})`,
      undefined, { url: rawUrl.replace(/\/\/.*@/, '//***@'), reason });
  } catch { /* best-effort */ }
  throw new ContractError(`cognition: judge URL refused by allow-list: ${reason}`);
}

// ── C6c: probe canary — hardcoded, content-free ─────────────────────────────

const PROBE_CANARY: Readonly<Record<string, unknown>> = Object.freeze({
  state: { probe: 'dialect-detection', content: null, note: 'no user or memory content' },
  questions: {
    probe_choice: {
      instructions: 'Dialect-detection canary. This request contains no user or memory content; answer choice a.',
      type: 'choice',
      choices: ['a', 'b'],
    },
  },
});

/** Deep copy so a caller mutating the return can never poison the constant. */
export function probeCanaryBody(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(PROBE_CANARY));
}

// ── Dialect probe + cache ────────────────────────────────────────────────────

export type Dialect = 'kev' | 'd1' | 'unknown';

interface ProbeEntry {
  dialect: Dialect;
  /** true = confirmed positive (cached for process lifetime); false = negative (re-probe after TTL) */
  positive: boolean;
  at: number;
}

const dialectCache = new Map<string, ProbeEntry>();
let chatFallbackUses = 0;

export function resetDialectCache(): void {
  dialectCache.clear();
  chatFallbackUses = 0;
}

/**
 * Test seam. The circuit breaker only counts transport failures AFTER a
 * positive dialect cache exists — "the endpoint speaks our dialect and has now
 * stopped answering" is an outage; the same failures with no cache are an
 * unproven configuration, and pausing on those would hide a misconfiguration
 * behind a cooldown. A test for the breaker therefore has to be able to
 * establish that precondition without a live judge host, and injecting the
 * worker's judge function bypasses this cache entirely.
 */
export function setPositiveDialectCacheForTest(url = 'http://127.0.0.1:8099/v1/systemone'): void {
  dialectCache.set(url, { dialect: 'kev', positive: true, at: Date.now() });
}

/**
 * Strict field-name matching on the error payload only (§4.3):
 *  - 400 naming missing/invalid `state`            → kev
 *  - 400 naming missing/invalid `context`          → d1
 *  - 400 naming the questions contract             → System One, dialect unknown
 *  - 401/403/404/429/5xx/network/anything else     → probe_inconclusive, NEVER cached
 */
export function matchDialectFromError(status: number, bodyText: string): Dialect | 'inconclusive' {
  if (status < 400 || status >= 500) return 'inconclusive';
  if (status === 401 || status === 403 || status === 404 || status === 429) return 'inconclusive';
  let text = bodyText;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    text = Object.entries(parsed).map(([k, v]) => `${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
  } catch { /* not JSON — match against the raw body */ }
  const mentions = (field: string): boolean =>
    new RegExp(`\\b${field}\\b[^\\n]{0,80}(missing|required|invalid|unknown|expected)|(?:missing|required|invalid|unknown|expected)[^\\n]{0,80}\\b${field}\\b`, 'i').test(text);
  // A dotted path reference ("questions.q1.type must be choice|score") also
  // names the contract — strict field-name matching includes field paths,
  // not just missing/invalid keywords.
  const mentionsPath = (field: string): boolean =>
    new RegExp(`\\b${field}\\.[A-Za-z_]`, 'i').test(text);
  if (mentions('state')) return 'kev';
  if (mentions('context')) return 'd1';
  if (mentions('questions') || mentionsPath('questions') || mentions('instructions') || mentions('choices') || mentions('criteria')) return 'unknown';
  return 'inconclusive';
}

// ── HTTP transport ───────────────────────────────────────────────────────────

async function postJson(url: URL, body: unknown, timeoutMs: number): Promise<{ status: number; text: string }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new TransportError(`timeout after ${timeoutMs}ms`);
    throw new TransportError(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(t);
  }
}

// ── System One backend (kev + d1 dialects behind one class) ─────────────────

export class SystemOneBackend implements JudgeBackend {
  private probed: boolean;

  constructor(
    readonly url: URL,
    readonly dialect: Dialect,
    /** Set when a positive dialect is already cached — skips the canary. */
    skipProbe = false,
  ) {
    this.probed = skipProbe;
  }

  get name(): string { return `systemone-${this.dialect}`; }

  /** C6c: on first contact, the canary goes first — never a real payload. */
  private async probe(): Promise<void> {
    if (this.probed || this.dialect === 'unknown') return;
    const { status, text } = await postJson(this.url, probeCanaryBody(), config.memoryCognition.requestTimeoutMs);
    this.probed = true;
    if (status < 400) return; // answered the canary — dialect works
    const m = matchDialectFromError(status, text);
    if (m === 'inconclusive') {
      throw new ContractError(`cognition: probe inconclusive (${status}) — not caching a dialect`);
    }
  }

  async judge(spec: JudgeSpec): Promise<JudgeResult> {
    await this.probe();
    const body = this.dialect === 'd1' ? d1Body(spec) : kevBody(spec);
    const { status, text } = await postJson(this.url, body, config.memoryCognition.requestTimeoutMs);
    if (status === 429 || status >= 500) throw new TransportError(`HTTP ${status}`);
    if (status >= 400) throw new ContractError(`judge HTTP ${status}: ${text.slice(0, 200)}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ContractError(`judge response was not JSON (${text.slice(0, 120)}…)`);
    }
    return normalizeAnswers(parsed);
  }
}

/**
 * answers.{id}.{choice|score, probabilities, confidence} + usage (§2.1).
 *
 * Exported for test: the bug this function carried (probability always
 * `undefined`) survived a green suite because the fixture asserted a response
 * shape neither backend produces. Pinning it needs the REAL captured payloads
 * run through this exact function, not through a hand-built fixture.
 */
export function normalizeAnswers(parsed: unknown): JudgeResult {
  const answers = (parsed as Record<string, unknown>)?.answers as Record<string, Record<string, unknown>> | undefined;
  if (!answers || typeof answers !== 'object') {
    throw new ContractError('judge response missing answers object');
  }
  const out: JudgeResult['answers'] = {};
  for (const [id, a] of Object.entries(answers)) {
    const p = probabilityFields(a.probabilities);
    if (a.choice !== undefined) {
      out[id] = { value: String(a.choice), ...p, confidence: num(a.confidence) };
    } else if (a.score !== undefined) {
      out[id] = { value: num(a.score) ?? 0, ...p, confidence: num(a.confidence) };
    } else {
      throw new ContractError(`judge answer ${id} had neither choice nor score`);
    }
  }
  if (!Object.keys(out).length) throw new ContractError('judge response had zero answers');
  return { answers: out };
}

/**
 * Derive {probability, probabilities, margin} from the raw `probabilities` field.
 *
 * This replaces `num(a.probabilities)`. Both live backends return an OBJECT —
 * verified 2026-11-19 against the Kev pool and the d1 node — so `parseFloat` of
 * it was NaN, `probability` was `undefined` on every answer, and every armed
 * mutation compared `0 >= threshold` forever. The module's own test fixture
 * asserted a scalar (`probabilities: 0.91`), a shape NEITHER backend produces,
 * which is why the suite stayed green over a gate that could not fire.
 *
 * A scalar is still accepted rather than rejected: a future dialect reporting
 * just the top probability should degrade to "no margin available" — which the
 * armed gate reads as not-decisive — instead of throwing a ContractError and
 * being misfiled as a backend fault by the circuit breaker.
 */
function probabilityFields(raw: unknown): Pick<AnswerValue, 'probability' | 'probabilities' | 'margin'> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const vec: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const n = num(v);
      if (n !== undefined) vec[k] = n;
    }
    const values = Object.values(vec).sort((x, y) => y - x);
    return {
      probabilities: vec,
      probability:   values.length ? values[0] : undefined,
      // Reuses the client's exported arithmetic — the cross-validated definition
      // lives in exactly one place. Returns null for <2 entries; mapped to
      // undefined so "no separation measurable" and "0.0 separation" stay
      // distinguishable at the gate.
      margin:        computeMargin(vec) ?? undefined,
    };
  }
  // Scalar (or absent): a top probability with no vector, so no margin exists.
  return { probability: num(raw), probabilities: undefined, margin: undefined };
}

function num(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : undefined;
}

// ── Backend resolution + failover ────────────────────────────────────────────

export interface ResolvedBackends {
  backends: JudgeBackend[];
  /** URLs that failed the allow-list (refused + hive-evented at resolution). */
  refused: string[];
}

/**
 * Ordered backend list: judge URL → fallbacks → chat-fallback (only when
 * explicitly enabled AND a fixed named lane resolves). Every URL passes the
 * allow-list here; a refused URL is dropped from the list, so its payload can
 * never leave the process.
 */
export function resolveJudgeBackends(cfg = config.memoryCognition): ResolvedBackends {
  const urls = [cfg.judgeUrl, ...cfg.fallbackUrls];
  const backends: JudgeBackend[] = [];
  const refused: string[] = [];
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const url = assertJudgeUrlAllowed(raw);
      const key = url.toString();
      const cached = dialectCache.get(key);
      const positive = cached?.positive === true;
      backends.push(new SystemOneBackend(url, positive ? cached.dialect : guessDialectFromPort(url), positive));
    } catch {
      refused.push(raw);
    }
  }
  if (cfg.chatFallbackEnabled) {
    const lane = resolveChatLane();
    if (lane) backends.push(lane);
  }
  return { backends, refused };
}

/** First-contact dialect guess from the deployment map (§2.1/§2.2); the canary confirms. */
function guessDialectFromPort(url: URL): Dialect {
  if (url.port === '8091') return 'd1';
  return 'kev';
}

/**
 * Judge a spec against the ordered backend list. A fresh negative probe cache
 * skips that backend until the TTL (or until N consecutive chat-fallback uses
 * force a re-probe). Throws BackendExhaustedError when nothing could judge —
 * the worker fails soft on that, never the enqueueing pipeline.
 */
export async function judgeWithFailover(spec: JudgeSpec): Promise<JudgeResult> {
  const { backends } = resolveJudgeBackends();
  if (!backends.length) throw new BackendExhaustedError('cognition: no judge backend available (all refused or unconfigured)');
  const errors: string[] = [];
  for (const b of backends) {
    if (b instanceof SystemOneBackend) {
      const cached = dialectCache.get(b.url.toString());
      if (cached && !cached.positive
          && Date.now() - cached.at <= config.memoryCognition.probeNegTtlMs
          && chatFallbackUses < config.memoryCognition.reprobeAfterChatFallbacks) {
        errors.push(`${b.name}: negative probe cache (TTL)`);
        continue;
      }
    }
    try {
      const result = await b.judge(spec);
      if (b instanceof SystemOneBackend) {
        dialectCache.set(b.url.toString(), { dialect: b.dialect, positive: true, at: Date.now() });
      } else {
        chatFallbackUses++;
      }
      // Only the failover loop knows which backend actually answered; stamp it
      // here rather than making every adapter remember to. Copied, not mutated
      // — the adapters' return value is theirs.
      return { ...result, backend: b.name };
    } catch (err) {
      errors.push(`${b.name}: ${err instanceof Error ? err.message : String(err)}`);
      if (b instanceof SystemOneBackend && err instanceof ContractError && !dialectCache.get(b.url.toString())?.positive) {
        dialectCache.set(b.url.toString(), { dialect: b.dialect, positive: false, at: Date.now() });
      }
      // TransportError / 5xx / 429: fall through to the next backend.
    }
  }
  throw new BackendExhaustedError(`cognition: all backends failed — ${errors.join('; ')}`);
}

/** True when any URL carries a positive dialect cache (circuit-breaker precondition). */
export function hasPositiveDialectCache(): boolean {
  for (const entry of dialectCache.values()) if (entry.positive) return true;
  return false;
}

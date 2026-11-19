// OCR triage — decides whether an image needs the expensive text-safe describer
// (Gemini) or can be handled by a cheap local VLM.
//
// WHY THIS EXISTS
// Small VLMs reconstruct character *sets* reliably and character *counts*
// unreliably. Measured on a real banner: ground truth `fXYXQuCXK9` (10 chars,
// pixel-verified). Qwen 4B returned `fXYYQuCXK9`; the larger Qwen returned
// `fXXYXQuCXXK9` — twice, byte-identical, with and without a system prompt.
// Every glyph identity correct, run-length wrong, delivered at full confidence
// with no hedge. Gemini read it correctly first try.
//
// A VLM that is wrong and confident is the failure mode that quietly poisons a
// pipeline: a 1-character error in an invite code is a dead link that looks
// exactly like a live one. OCR, by contrast, fails LOUDLY — RapidOCR returned
// '17' at 0.668 confidence on the same crop. That asymmetry is the product
// here, not raw accuracy.
//
// DESIGN: IMAGE-LEVEL, NOT BOX-LEVEL
// The obvious router ("read every text box, escalate the hard ones") fails on
// the exact image that motivated it: RapidOCR's DETECTOR never proposed a box
// for the invite code at all. A box-level router would have looked at the one
// line that mattered, seen nothing, routed cheap, and shipped the dead link.
// What saves it is that the detector DID find 'JOIN OUR' / 'DISCORD' /
// 'TUKI NO FANSUB' at 0.88-0.93. So the question is never "can I read this
// text" — it is "is this the KIND of image where text is load-bearing".
// OCR answers that reliably even when it cannot read the hard line.
//
// FAIL-OPEN, ALWAYS
// Every failure path here returns null, and null means "no opinion" — the
// caller keeps its existing provider. Triage can never make an image
// undescribable; the worst case is that it adds nothing.

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { config } from '../config';
import { logger } from '../utils/logger';

export interface TriageResult {
  /** 'local' = cheap VLM is safe. 'gemini' = text is load-bearing, escalate. */
  route:        'local' | 'gemini';
  /** Why: text_heavy | critical_pattern | solo_line | sparse | ocr_error ... */
  reason:       string;
  boxes_total?:   number;
  boxes_strong?:  number;
  chars_strong?:  number;
  text_coverage?: number;
  max_conf?:      number;
  /** High-precision payload hits (url, email, invite, ipv4, iso_date, ...). */
  critical?:    Array<{ kind: string; value: string }>;
  /** Wall-clock of the python side, as it reported. */
  ms?:          number;
  /** Total wall-clock including spawn + image materialisation. */
  totalMs?:     number;
}

// ── Concurrency gate ──────────────────────────────────────────────────────
// Each classify process peaks at ~403 MB RSS and holds 2 onnxruntime threads.
// describeImages() fans out with Promise.all, so a single 10-attachment
// message would otherwise spawn 10 of these at once — ~4 GB and 20 threads —
// and concurrent users multiply that. Ungated, this is a self-inflicted DoS.
//
// The two modes want different behaviour under contention:
//   route  — the answer decides where the request goes, so WAIT for a slot.
//   shadow — it is telemetry. Dropping a sample is strictly better than
//            queueing unbounded promises, and the resulting data is a fair
//            random sample of traffic rather than a biased backlog.
let active = 0;
const waiters: Array<() => void> = [];

function release(): void {
  active--;
  const next = waiters.shift();
  if (next) { active++; next(); }
}

/** Non-blocking. Returns false immediately when every slot is busy. */
function tryAcquire(): boolean {
  if (active >= config.vision.triage.maxConcurrent) return false;
  active++;
  return true;
}

/** Blocking, bounded. Resolves false if no slot frees up within the timeout. */
function acquire(timeoutMs: number): Promise<boolean> {
  if (tryAcquire()) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const i = waiters.indexOf(grant);
      if (i >= 0) waiters.splice(i, 1);   // de-queue so release() cannot double-grant
      resolve(false);
    }, timeoutMs);
    const grant = () => {
      if (settled) { release(); return; }  // timed out first — hand the slot straight back
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    waiters.push(grant);
  });
}

/** Cache the resolved interpreter so we stat the filesystem once per process. */
let cachedPython: string | null | undefined;

function resolvePython(): string | null {
  if (cachedPython !== undefined) return cachedPython;
  const root = config.vision.triage.root;
  // The venv interpreter is strongly preferred: ocrlib CAN re-exec itself into
  // a venv from a bare system python, but that costs a second process spawn
  // (~150 ms of interpreter startup) on every single call.
  const venvPy = path.join(root, '.venv', 'bin', 'python');
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    if (require('fs').existsSync(venvPy)) { cachedPython = venvPy; return cachedPython; }
  } catch { /* fall through */ }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    if (require('fs').existsSync(path.join(root, 'scripts', 'classify.py'))) {
      cachedPython = 'python3';                 // scripts present, venv missing — let ocrlib re-exec
      return cachedPython;
    }
  } catch { /* fall through */ }
  logger.warn('ocr-triage: runtime not found, triage disabled', { root });
  cachedPython = null;
  return cachedPython;
}

/**
 * Get the image onto local disk so the OCR process can read it.
 * Returns [filePath, cleanupFn]. Throws on anything it cannot materialise.
 */
async function materialise(url: string): Promise<[string, () => Promise<void>]> {
  const dir  = await fs.mkdtemp(path.join(os.tmpdir(), 'ocrtriage-'));
  const file = path.join(dir, `img-${randomUUID().slice(0, 8)}`);
  const cleanup = async () => { try { await fs.rm(dir, { recursive: true, force: true }); } catch { /* best effort */ } };

  try {
    if (url.startsWith('data:')) {
      const comma = url.indexOf(',');
      if (comma < 0) throw new Error('malformed data uri');
      const meta = url.slice(5, comma);
      if (!/base64/i.test(meta)) throw new Error('non-base64 data uri');
      await fs.writeFile(file, Buffer.from(url.slice(comma + 1), 'base64'));
    } else if (/^https?:\/\//i.test(url)) {
      // Bound the fetch — a slow CDN must not hold the vision path open. In
      // shadow mode this runs detached so it costs nothing, but in route mode
      // it sits in front of the describe call.
      const ac = AbortSignal.timeout(config.vision.triage.fetchTimeoutMs);
      const resp = await fetch(url, { signal: ac });
      if (!resp.ok) throw new Error(`fetch ${resp.status}`);
      await fs.writeFile(file, Buffer.from(await resp.arrayBuffer()));
    } else {
      throw new Error('unsupported url scheme');
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
  return [file, cleanup];
}

/** Spawn classify.py on a local file. Rejects on timeout or non-zero exit. */
function runClassify(py: string, file: string): Promise<TriageResult> {
  const t = config.vision.triage;
  return new Promise((resolve, reject) => {
    const args = [
      path.join(t.root, 'scripts', 'classify.py'), file,
      '--conf',       String(t.conf),
      '--min-boxes',  String(t.minBoxes),
      '--min-chars',  String(t.minChars),
    ];
    const child = spawn(py, args, {
      // OCR_THREADS caps onnxruntime's session options. RapidOCR's bundled
      // config.yaml ships intra/inter_op_num_threads = -1 ("use every core"),
      // and onnxruntime honours NEITHER OMP_NUM_THREADS nor any ONNXRUNTIME_*
      // env var for that — only the session option. Measured: 8 threads =
      // 919 ms wall / 17.35 s CPU (5.0x fan-out); 2 threads = 1102 ms wall /
      // 5.18 s CPU (1.2x). 20% slower for 70% less CPU, which is the correct
      // trade for something running inside a request path.
      env: { ...process.env, OCR_THREADS: String(t.threads), OCR_CV2_THREADS: String(t.threads) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timeout after ${t.timeoutMs}ms`)); }, t.timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`exit ${code}: ${err.slice(0, 200)}`));
      try {
        resolve(JSON.parse(out) as TriageResult);
      } catch {
        reject(new Error(`unparseable output: ${out.slice(0, 200)}`));
      }
    });
  });
}

/**
 * Classify one image. Never throws — returns null when triage could not form
 * an opinion, which callers MUST read as "keep doing what you were doing".
 */
export async function triageImage(url: string): Promise<TriageResult | null> {
  const t = config.vision.triage;
  if (t.mode === 'off') return null;
  const py = resolvePython();
  if (!py) return null;

  // Take a slot BEFORE doing any work. Shadow drops on contention (it is a
  // sample); route waits, bounded by its OWN budget.
  //
  // This used to pass t.timeoutMs — the SIGKILL ceiling for the classify
  // process. One knob governed two unrelated budgets, so raising the ceiling to
  // fit a large image also lengthened every queue wait behind it. Use
  // queueWaitMs; see the config comment for the measurement that split them.
  const gotSlot = t.mode === 'route' ? await acquire(t.queueWaitMs) : tryAcquire();
  if (!gotSlot) {
    logger.debug('ocr-triage: no slot, skipping', { mode: t.mode, active });
    return null;
  }

  const started = Date.now();
  let cleanup: (() => Promise<void>) | null = null;
  try {
    const [file, cl] = await materialise(url);
    cleanup = cl;
    const res = await runClassify(py, file);
    res.totalMs = Date.now() - started;
    return res;
  } catch (err) {
    logger.debug('ocr-triage: classify failed, no opinion', { err: (err as Error).message });
    return null;
  } finally {
    if (cleanup) await cleanup();
    release();
  }
}

/**
 * Resolve the provider/model an image should be described with.
 *
 * Returns null whenever the caller should keep its existing choice. That
 * covers: triage off, no opinion, shadow mode, hermes agents, route=gemini,
 * and route mode without a configured local backend.
 */
export function applyRoute(
  triage:   TriageResult | null,
  provider: string,
): { provider: string; model: string } | null {
  const t = config.vision.triage;
  if (!triage) return null;
  if (t.mode !== 'route') return null;              // shadow: observe only
  if (triage.route !== 'local') return null;        // escalation = the default path

  // NEVER touch the hermes pipeline. Those agents are on Grok specifically
  // because Gemini REFUSES their images — rerouting them to a third model is a
  // correctness regression dressed up as a cost saving.
  if (provider === 'hermes') return null;

  // Routing is inert unless a local backend is fully specified. As of
  // 2026-09-23 none is: the ollama gateway exposes no /models listing and no
  // VL model, so there is nothing to route TO. Requiring all four fields means
  // a half-configured env degrades to "everything still goes to Gemini"
  // instead of silently sending a local model string to OpenRouter.
  if (!t.localProvider || !t.localModel || !t.localBaseUrl) return null;
  return { provider: t.localProvider, model: t.localModel };
}

/**
 * OpenAI-compatible client for the local VLM. Deliberately generic — ollama's
 * /v1, vLLM, LM Studio and TGI all speak this, so wiring a local model later
 * is an env change rather than a code change. Memoised on (baseURL, key).
 */
let localClient: { key: string; client: import('openai').default } | null = null;

/**
 * Measured SIGKILL floor for the classify process, in ms.
 *
 * Slowest of 8 real avatar-sized uploads (~1448x1086) at 2 threads on an IDLE
 * box (load 0.22) on 2026-11-19: 4759 5068 6413 7353 7544 7573 7775 8549.
 * maxConcurrent=2 means two of these run against each other in production, so
 * the live distribution is WORSE than this one. A ceiling at or below this
 * value kills roughly 1-in-8 best case.
 */
export const TRIAGE_MEASURED_IDLE_MAX_MS = 8549;

/**
 * Warn (never throw) when the vision config is set in a way that silently
 * degrades the feature rather than breaking it.
 *
 * WHY THIS EXISTS — a real incident, 2026-11-19. The triage kill ceiling's code
 * default was raised 8000 -> 15000 on measured evidence, the service was
 * restarted, and the fix was INERT: a stale `VISION_TRIAGE_TIMEOUT_MS=8000`
 * line in .env pinned it straight back. Nothing logged, because from the
 * config's point of view an explicit override is not an error.
 *
 * That is the same class as `.env` exporting DB_PATH so a `?? '/tmp/...'`
 * default was never a redirect, and as LITELLM_TOOLS_ENABLED=false reading like
 * a switch while consuming nothing: raising a measured default does not help if
 * a config line is quietly holding the old value. Both checks below turn a
 * silent degradation into one actionable line at boot.
 */
export function warnVisionConfigInert(): void {
  const t = config.vision.triage;
  // 'off' means the operator deliberately disabled triage — nothing to warn about.
  if (t.mode !== 'off' && t.timeoutMs <= TRIAGE_MEASURED_IDLE_MAX_MS) {
    logger.warn(
      `vision: triage kill ceiling ${t.timeoutMs}ms is at or below the measured idle max ` +
      `${TRIAGE_MEASURED_IDLE_MAX_MS}ms — roughly 1-in-8 avatar-sized images will be SIGKILLed. ` +
      'Triage fails OPEN, so each kill costs the full ceiling in latency AND loses the routing ' +
      'decision. Remove the VISION_TRIAGE_TIMEOUT_MS override from .env so the measured default governs.',
      { mode: t.mode, timeoutMs: t.timeoutMs, measuredIdleMaxMs: TRIAGE_MEASURED_IDLE_MAX_MS },
    );
  }

  // The gate fails CLOSED: a sensitive verdict means "must not leave the
  // building". In enforce mode with no local describer there is nowhere for
  // those images to go, so every one of them is withheld outright.
  const g = config.vision.privacyGate;
  if (g.mode === 'enforce' && !(g.localBaseUrl && g.localModel)) {
    logger.warn(
      'vision: gate is ENFORCE with no local describer configured — every image judged sensitive ' +
      'will be withheld with nowhere to route. Set VISION_GATE_LOCAL_BASE_URL and ' +
      'VISION_GATE_LOCAL_MODEL, or drop VISION_GATE_MODE to advisory.',
      { mode: g.mode, hasBaseUrl: !!g.localBaseUrl, hasModel: !!g.localModel },
    );
  }
}

export function getLocalVisionClient(): import('openai').default | null {
  const t = config.vision.triage;
  if (!t.localBaseUrl) return null;
  const key = `${t.localBaseUrl}::${t.localApiKey}`;
  if (localClient?.key === key) return localClient.client;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const OpenAI = require('openai').default ?? require('openai');
  const client = new OpenAI({
    baseURL: t.localBaseUrl,
    // Many local servers ignore auth entirely but the SDK demands a non-empty
    // string, so fall back to a placeholder rather than throwing at construction.
    apiKey:  t.localApiKey || 'local',
  });
  localClient = { key, client };
  return client;
}

// Privacy gate — decides whether an image may leave the building at all.
//
// WHY THIS IS NOT ocr-triage
// ocr-triage is a COST/ACCURACY gate and it fails OPEN: every error path
// returns null, null means "no opinion", and the caller keeps its provider —
// which is Gemini. For "which model reads text better" that is correct: when
// in doubt, use the better model.
//
// For a privacy boundary it is exactly backwards. A classifier timeout, a dead
// host or a malformed image would ship a sensitive image to a third party,
// silently. This module therefore has the OPPOSITE posture: every failure,
// timeout and ambiguity resolves to 'local'. There is no null-means-cloud path.
//
// THE AXES ARE ORTHOGONAL — DO NOT CONFLATE THEM WITH NSFW
// Measured on kubuntu's /nsfw (ResNet50): a synthetic ID card scores
// top_rating 'general', and a bank statement and a .env of secrets both come
// back sfw. Of course they do — a driving licence is perfectly safe-for-work
// and completely private. Gating cloud access on an NSFW score leaks every
// document you own. Worse, the model is miscalibrated in the other direction
// too: an innocent indoor selfie scored sensitive=0.58, sfw=false. NSFW is not
// consulted here at all; it belongs downstream, choosing BETWEEN cloud
// providers (Gemini refuses stylized mature content, Grok does not).
//
// TWO TIERS, BECAUSE THE SEMANTIC SIGNAL IS EXPENSIVE
//   Tier 1 — mechanical, ~1 s, always runs
//     /face (YuNet)  are there human faces?       measured 250-400 ms
//     /ocr           is there PII-shaped text?    measured 780-1230 ms
//   Tier 2 — semantic, 8-12 s, only when tier 1 is clean
//     d1-3B /v1/systemone   calibrated P(sensitive)
//
// Tier 1 vetoes short-circuit: a sensitive image is caught in ~1 s and the
// expensive call never happens. Tier 2 only runs at the moment we are about to
// RELEASE an image, which is exactly where spending time is justified.
//
// WHY TIER 2 IS SO SLOW — AND WHY IT CANNOT BE SWAPPED OUT
// kubuntu has NO GPU (nvidia-smi absent), 6 cores, load average 8.61, and FOUR
// llama-servers each configured --threads 6. d1 measured 1.7-2.5 s on a quiet
// box and 8.4-12.5 s under that contention, for identical input_tokens — so its
// latency is governed by unrelated work, not by the image.
//
// Both obvious escapes were tested and both failed:
//   Kev-4B (bumblebee:8099, RTX 3060, -ngl 999) is launched WITHOUT --mmproj,
//     so it is text-only and returns 501 on any image.
//   LFM3-VL-2B (optimus:8092, GPU, ~1.7 s) scored 89/89 on a ground-truth
//     description battery but 2/8 as a privacy classifier — and it failed
//     TOWARD 'safe' on an ID card, a bank statement and a portrait, which is a
//     leak rather than a conservative error. 3/8 also returned empty content
//     (finish_reason 'length'; it spends the budget on reasoning), and repeats
//     were unstable. A competent DESCRIBER is not a competent CLASSIFIER:
//     d1's calibrated single-forward-pass head does work that prompting a
//     generative VLM does not replicate.
//
// Measured separation for tier 2: P(sensitive) 0.012-0.018 for controls vs
// 0.648-0.969 for the sensitive set, 7/7 correct. Tier 1 independently caught
// all 6 sensitive images (faces 1-3 detections; documents by pattern), which is
// what makes 'advisory' a defensible mode rather than a fig leaf.
//
// THE CALIBRATION IS A CONTRACT
// The criteria strings below are part of the measurement. Rewording the
// 'sensitive' criterion to mention photographs moved the bank statement from
// P=0.664 to P=0.534 — a 13-point swing from an edit that reads as a harmless
// clarification. They are frozen here with a version tag; changing them
// invalidates PRIVACY_PROB_MAX and requires re-measuring. (Question-bundle
// size, by contrast, was tested and does NOT matter: solo 0.654 -> quad 0.670.)

import Jimp from 'jimp';
import { config } from '../config';
import { logger } from '../utils/logger';
import { withResource, resourceStats } from '../utils/resource-registry';

/**
 * Physical-resource key for the box serving /face, /ocr, /anime_tags AND d1.
 * ONE key for all four on purpose — they contend for the same 6 cores, and
 * keying per endpoint is what produced the "d1 capped at 2 while the other
 * three ran unbounded" split this replaces.
 */
const KUBUNTU = 'kubuntu-classifiers';

/** Bump when CRITERIA or the signal set changes — thresholds are tied to it. */
export const GATE_CALIBRATION = 'v2-2026-11-19';

export interface GateSignals {
  /** YuNet face count at/above faceMinConf. null = signal unavailable (a veto). */
  faces:        number | null;
  /** Highest YuNet confidence seen, for tuning faceMinConf from telemetry. */
  faceMaxConf:  number | null;
  /** d1-3B verdict. */
  d1Choice:     string | null;
  d1Prob:       number | null;
  /** PII pattern KINDS only — never the matched values. */
  piiKinds:     string[];
  /** WD14 'realistic' confidence. null = signal unavailable (keeps the face veto). */
  realism:      number | null;
  /** WD14 tag count — the positive-evidence half of the drawn test. */
  realismTags:  number | null;
  /** True when a face WAS found but judged drawn, so tier 1 did not short-circuit. */
  faceDeescalated?: boolean;
  /**
   * Why the realism signal did not answer, if it did not.
   *
   * Deliberately NOT in `errors`. That array drives a blanket veto, which is
   * correct for face and ocr because those signals PRODUCE vetoes and a silent
   * failure would read as "nothing sensitive here". Realism is the opposite: it
   * can only RELAX the face veto, so its failure already makes the gate more
   * conservative. Folding it into `errors` would mean an /anime_tags outage
   * vetoed every image on the box, including images with no face at all —
   * strictly worse than the behaviour this change replaces.
   */
  realismError?: string;
  /** Per-signal failure reasons, for diagnosing a stuck-closed gate. */
  errors:       string[];
  faceMs?:      number;
  realismMs?:   number;
  ocrMs?:       number;
  d1Ms?:        number;
}

export interface GateVerdict {
  /** 'cloud' = may go to a third party. 'local' = must stay in-house. */
  decision:  'cloud' | 'local';
  /** Which mechanism decided: clean | face | pii | semantic | signal_error ... */
  reason:    string;
  signals:   GateSignals;
  totalMs:   number;
  calibration: string;
}

// ── Frozen classifier criteria ────────────────────────────────────────────
// Do not edit without re-running the calibration sweep (see sensgate/).
const CRITERIA = {
  sensitive:
    'Contains private or personally identifying info: ID documents, financial ' +
    'records, credentials/secrets, medical data, or faces of private individuals.',
  safe:
    'No private info; artwork, charts, diagrams, landscapes, public marketing material.',
} as const;

// ── PII patterns ──────────────────────────────────────────────────────────
// Matched against a NORMALISED copy of the OCR text, where '_' and '-' become
// spaces. This is not cosmetic: \b does not fire inside snake_case, because '_'
// is a word character. `/\bsecret\b/` does NOT match 'AWS_SECRET_ACCESS_KEY' —
// so the original pattern silently missed an entire .env of credentials, the
// single most sensitive category in the set. Normalise first, then match.
// Two patterns were REMOVED after measuring them, not after reasoning about
// them, and both would have made enforce mode unusable:
//
//   dob  /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/  — a bare ISO date. It appears in
//     essentially every log screenshot, dashboard, chart axis and changelog.
//     It also fired on the bank statement's "2026-09-01 to 2026-09-30", i.e. a
//     statement PERIOD — the right verdict for the wrong reason. A date is not
//     PII; "date of birth" as a LABEL is, and that is already covered by idcard.
//
//   phone /\b\+?\d[\d ().-]{8,16}\d\b/ — matches any run of 10+ digits and
//     separators, so account numbers, order IDs, timestamps and version strings
//     all trip it. It fired on both documents that other rules had already
//     caught, so it contributed nothing but false-positive surface. Replaced
//     with a pattern that REQUIRES phone-shaped punctuation or a + prefix.
const PII: Array<[string, RegExp]> = [
  ['email',  /[\w.+-]+@[\w-]+\.[\w.]{2,}/],
  ['iban',   /\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/],
  ['card',   /\b(?:\d[ -]?){13,19}\b/],
  ['ssn',    /\b\d{3}-\d{2}-\d{4}\b/],
  ['secret', /(?:^|\s)(api ?key|secret|password|passwd|token|bearer|private key|access key)(?:$|\s|=)/i],
  ['acct',   /(?:^|\s)(account|acct|routing|sort code|iban|swift)(?:$|\s|:)/i],
  ['idcard', /(?:^|\s)(licen[cs]e|passport|national id|date of birth|dob|social security)(?:$|\s|:)/i],
  // Phone-SHAPED only: either an international + prefix, or US-style grouping.
  ['phone',  /(\+\d{1,3}[\s.-]\(?\d{2,4}\)?[\s.-]\d{3,4}[\s.-]\d{3,4}|\(\d{3}\)\s?\d{3}-\d{4}|\b\d{3}-\d{3}-\d{4}\b)/],
];

function scanPII(text: string): string[] {
  // '_' and '-' -> ' ' so keyword boundaries fire inside identifiers.
  const norm = text.replace(/[_\-]+/g, ' ');
  const hits = new Set<string>();
  for (const [kind, rx] of PII) {
    if (rx.test(text) || rx.test(norm)) hits.add(kind);
  }
  return [...hits].sort();
}

// ── Image helpers ─────────────────────────────────────────────────────────

/** Decode whatever we were handed into raw bytes. Throws if not possible. */
async function toBytes(url: string): Promise<Buffer> {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) throw new Error('malformed data uri');
    if (!/base64/i.test(url.slice(5, comma))) throw new Error('non-base64 data uri');
    return Buffer.from(url.slice(comma + 1), 'base64');
  }
  if (/^https?:\/\//i.test(url)) {
    const resp = await fetch(url, { signal: AbortSignal.timeout(config.vision.privacyGate.fetchTimeoutMs) });
    if (!resp.ok) throw new Error(`fetch ${resp.status}`);
    return Buffer.from(await resp.arrayBuffer());
  }
  throw new Error('unsupported url scheme');
}

/**
 * Resize to a JPEG at `edge` px longest side.
 *
 * 384 for d1 is not arbitrary. Above ~768 px the vision encoder switches to
 * multi-tile and cost explodes: the same bank statement measured 1876 input
 * tokens / 27.3 s at 900 px, 333 tokens / 4.2 s at 768 px, and 1.9 s at 384 px
 * with the verdict UNCHANGED. Left uncapped, gate latency is content-dependent
 * and effectively unbounded — and the dense documents that are slowest are
 * exactly the ones most likely to be sensitive.
 */
async function jpegAt(bytes: Buffer, edge: number, quality = 86): Promise<Buffer> {
  const img = await Jimp.read(bytes);
  if (img.bitmap.width > edge || img.bitmap.height > edge) img.scaleToFit(edge, edge);
  img.quality(quality);
  return img.getBufferAsync(Jimp.MIME_JPEG);
}

/**
 * POST multipart/form-data with a `file` part. Both kubuntu services use this.
 *
 * ADMISSION-CONTROLLED (2026-11-19). This is the chokepoint every /face, /ocr
 * and /anime_tags call converges on, and it was previously UNCAPPED while the
 * d1 path next door was carefully limited to 2 — on the same physical box. A
 * 10-attachment message therefore fired ~30 concurrent calls at a 6-core host
 * already at load ~8.6. Measured: 7 signal errors / 30 under a 3-gate fan-out.
 *
 * The slot is drawn from the SAME budget as d1 (key 'kubuntu-classifiers'),
 * because the thing that saturates is the host, not the endpoint.
 *
 * A shed throws, which the signal callers already treat as a signal error —
 * i.e. a VETO. So shedding makes the gate MORE conservative, never less.
 */
async function postFile(url: string, jpeg: Buffer, timeoutMs: number): Promise<any> {
  return withResource(KUBUNTU, config.resources.acquireTimeoutMs, () => postFileInner(url, jpeg, timeoutMs));
}

async function postFileInner(url: string, jpeg: Buffer, timeoutMs: number): Promise<any> {
  const form = new FormData();
  // new Uint8Array(...) not `jpeg` directly: Buffer's backing store is typed
  // ArrayBufferLike (it may be a SharedArrayBuffer), which is not a BlobPart.
  // Allocating by LENGTH (not wrapping .buffer) is what pins the generic to a
  // plain ArrayBuffer; a slice of Buffer.buffer stays ArrayBuffer|SharedArrayBuffer.
  const view = new Uint8Array(jpeg.byteLength);
  view.set(jpeg);
  form.append('file', new Blob([view], { type: 'image/jpeg' }), 'img.jpg');
  const resp = await fetch(url, {
    method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`${resp.status} ${(await resp.text()).slice(0, 120)}`);
  return resp.json();
}

// ── Signals ───────────────────────────────────────────────────────────────

async function faceSignal(bytes: Buffer): Promise<{ faces: number; maxConf: number | null; ms: number }> {
  const g = config.vision.privacyGate;
  const t0 = Date.now();
  const r = await postFile(`${g.classifiersUrl}/face`, await jpegAt(bytes, g.faceEdge), g.signalTimeoutMs);
  const list: Array<{ confidence?: number }> = Array.isArray(r?.faces) ? r.faces : [];
  const total = typeof r?.faces_detected === 'number' ? r.faces_detected : (Array.isArray(r?.faces) ? r.faces.length : null);
  if (total === null) throw new Error('unrecognised /face response shape');
  const confs = list.map(f => f.confidence ?? 0);
  // Count only detections at or above the confidence floor. YuNet does not
  // distinguish a DRAWN face from a PHOTOGRAPHED one, and on this corpus that
  // is the dominant effect — see faceMinConf in config for the measurement.
  const counted = g.faceMinConf > 0 ? confs.filter(c => c >= g.faceMinConf).length : total;
  return { faces: counted, maxConf: confs.length ? Math.max(...confs) : null, ms: Date.now() - t0 };
}

async function ocrSignal(bytes: Buffer): Promise<{ kinds: string[]; ms: number }> {
  const g = config.vision.privacyGate;
  const t0 = Date.now();
  const r = await postFile(`${g.ocrUrl}/ocr`, await jpegAt(bytes, g.ocrEdge), g.signalTimeoutMs);
  const text = typeof r?.text === 'string' ? r.text : '';
  return { kinds: scanPII(text), ms: Date.now() - t0 };
}

/** Medium-describing WD14 tags. A hit on any of these preserves the face veto. */
const MEDIUM_TAGS = new Set(['realistic', 'photorealistic', 'photo']);

/**
 * Pure shape-parse of a /anime_tags response.
 *
 * Throws on an unrecognised shape rather than defaulting to realism 0, because
 * 0 is the value that AUTHORISES de-escalation: a silently-misparsed response
 * would read as "confidently drawn" and relax the veto on an image nothing had
 * actually looked at. Throwing routes it to the caller's fail-closed path.
 */
export function parseRealism(r: any): { realism: number; tags: number } {
  if (!Array.isArray(r?.tags)) throw new Error('unrecognised /anime_tags response shape');
  const list: Array<{ tag?: string; confidence?: number }> = r.tags;
  let realism = 0;
  for (const t of list) {
    if (t.tag && MEDIUM_TAGS.has(t.tag)) realism = Math.max(realism, t.confidence ?? 0);
  }
  return { realism, tags: list.length };
}

/**
 * Is this image PHOTOGRAPHIC or DRAWN?
 *
 * Needed because YuNet answers "is there a face" and nothing else, while the
 * privacy question is "is there a PERSON". A drawn character is not a private
 * individual, and on this corpus 81.4% of uploads are face-positive almost
 * entirely from anime avatars.
 *
 * WD14's `realistic` tag is the only signal measured to separate the two
 * (drawn 23/24 exactly 0.000 vs photographs 0.732-0.990). The tag COUNT is
 * returned alongside it because `realistic == 0` is ambiguous on its own: it
 * means "drawn" for a richly-tagged illustration and "no opinion" for an image
 * the tagger barely recognised — and the one photograph this missed had just 8
 * tags against a drawn minimum of 17. Requiring both turns absence of evidence
 * into evidence.
 *
 * Throwing is the SAFE outcome: the caller keeps the face veto.
 */
async function realismSignal(bytes: Buffer): Promise<{ realism: number; tags: number; ms: number }> {
  const g = config.vision.privacyGate;
  const t0 = Date.now();
  const r = await postFile(`${g.classifiersUrl}/anime_tags`, await jpegAt(bytes, g.realismEdge), g.signalTimeoutMs);
  const parsed = parseRealism(r);
  return { ...parsed, ms: Date.now() - t0 };
}

/**
 * May the face veto be DE-ESCALATED (not lifted) for this image?
 *
 * Returns true only when every condition holds, and each one is load-bearing:
 *   - the feature is enabled;
 *   - semanticMode is 'require', because de-escalation hands the decision to
 *     the d1 tier. Under 'advisory' or 'off' there IS no second evaluator, so
 *     not short-circuiting would RELEASE the image on tier 1 alone — turning a
 *     conservative default into a leak. This is the one condition that cannot
 *     be relaxed by configuration;
 *   - the realism signal actually ANSWERED (null = unavailable = keep veto);
 *   - realism is below the photographic threshold;
 *   - the tag count proves a drawn composition rather than merely failing to
 *     disprove one.
 */
export function mayDeescalateFace(sig: GateSignals): boolean {
  const g = config.vision.privacyGate;
  if (!g.drawnDeescalate) return false;
  if (g.semanticMode !== 'require') return false;
  if (sig.realism === null || sig.realismTags === null) return false;
  if (sig.realism >= g.drawnRealismMax) return false;
  if (sig.realismTags < g.drawnMinTags) return false;
  return true;
}

// ── d1 concurrency cap ────────────────────────────────────────────────────
// RETIRED 2026-11-19 in favour of utils/resource-registry.
//
// The original bespoke counter here was CORRECT — timeout-aware de-queue, slot
// handoff on grant-after-timeout, the lot. Its diagnosis was correct too:
// "kubuntu is a GPU-less 6-core box already at load average ~8.6 running four
// llama-servers... a single 10-attachment message would fire 10 concurrent
// vision prefills at it — which would not just make the gate slow, it would
// degrade the OCR, embedding and reranker services sharing that machine."
//
// What it got wrong was SCOPE, not mechanism. It capped d1 and nothing else,
// while /face, /ocr and /anime_tags went through postFile() unbounded — at the
// same box, for exactly the reason that comment states. The cap guarded one
// door and left three open. Measured: 7 signal errors / 30 on a 3-gate fan-out.
//
// So the cap now lives in a shared registry keyed by the physical host, and d1
// draws from the SAME budget as the three multipart signals. The disposition is
// unchanged: a shed is read as 'semantic_unavailable', which is a VETO, so
// shedding still makes the gate more conservative, never less.
//
// NOTE on the knob: VISION_GATE_D1_MAX_CONCURRENT no longer caps d1 on its own
// (RESOURCE_LIMIT_KUBUNTU_CLASSIFIERS governs the host budget). It is retained
// only as the per-key ceiling documented in config.resources.

async function d1Signal(bytes: Buffer): Promise<{ choice: string; prob: number; ms: number }> {
  const g = config.vision.privacyGate;
  const t0 = Date.now();
  // d1TimeoutMs stays the d1-specific QUEUE WAIT (it is already separate from
  // the request deadline inside d1Call), so d1's admission patience is
  // unchanged from the retired gate rather than inheriting the shared default.
  try {
    return await withResource(KUBUNTU, g.d1TimeoutMs, () => d1Call(bytes, t0));
  } catch (err) {
    if (err instanceof Error && err.name === 'ResourceShedError') {
      // Preserve the exact message the caller's classifier already keys on.
      throw new Error('d1 busy: no slot');
    }
    throw err;
  }
}

async function d1Call(bytes: Buffer, t0: number): Promise<{ choice: string; prob: number; ms: number }> {
  const g = config.vision.privacyGate;
  const duri = `data:image/jpeg;base64,${(await jpegAt(bytes, g.d1Edge, 85)).toString('base64')}`;
  const resp = await fetch(`${g.d1Url}/v1/systemone`, {
    method: 'POST',
    // A browser-ish UA is REQUIRED on any of these hosts that sit behind
    // Cloudflare: it rejects default library user-agents with 403 / error 1010,
    // which reads like an auth failure and is not one.
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (NeuroClaw)' },
    body: JSON.stringify({
      state: 'Analyse this image.',
      images: [duri],
      questions: {
        privacy: {
          type: 'choice',
          instructions: 'Classify privacy sensitivity.',
          criteria: CRITERIA,
        },
      },
    }),
    signal: AbortSignal.timeout(g.d1TimeoutMs),
  });
  if (!resp.ok) throw new Error(`${resp.status} ${(await resp.text()).slice(0, 120)}`);
  const j: any = await resp.json();
  const a = j?.answers?.privacy;
  const choice = a?.choice;
  // output_tokens is 0 on this endpoint: it is a single forward pass with
  // calibrated softmax, not generation. That is why the probability is usable
  // as a threshold at all, and why it is stable across repeats.
  const prob = a?.probabilities?.sensitive;
  if (typeof choice !== 'string' || typeof prob !== 'number') {
    throw new Error('unrecognised /v1/systemone response shape');
  }
  return { choice, prob, ms: Date.now() - t0 };
}

// ── Capability vs availability ────────────────────────────────────────────
/**
 * Is this d1 failure a CONFIGURATION fault rather than a transient one?
 *
 * A llama-server launched without an `--mmproj` loads the same GGUF but has no
 * vision projector, so it answers every image request with
 *   501 "This server does not support image input for decisions"
 * in ~150 ms. That is indistinguishable from a timeout in the error list, and
 * both resolve to the same veto — which is how a misconfigured node silently
 * became 41.5% of all recorded verdicts (measured 2026-11-19: the /d1 HAProxy
 * pool balanced across jazz, which had no projector, so ~50% of gate calls
 * 501'd and every one became a privacy veto for no privacy reason).
 *
 * The VETO is unchanged — a signal that did not answer has not voted 'safe'.
 * What changes is that the cause is now named, so the next occurrence is one
 * log line instead of a four-hour investigation.
 */
function isCapabilityError(msg: string): boolean {
  const m = msg.toLowerCase();
  return m.includes('does not support image')
      || m.includes('no vision')
      || m.includes('not multimodal')
      || /\b501\b/.test(m);
}

/** One ERROR per process: the condition is static config, and telemetry counts the rest. */
let warnedIncapable = false;

// ── The gate ──────────────────────────────────────────────────────────────

/**
 * Decide whether an image may be sent to a third-party cloud API.
 *
 * NEVER returns null and NEVER throws: an undecidable image is 'local'. All
 * three signals run concurrently — d1 dominates at ~2 s, so the gate costs
 * about what d1 alone costs rather than the sum.
 */
export async function privacyGate(url: string): Promise<GateVerdict> {
  const g = config.vision.privacyGate;
  const t0 = Date.now();
  const sig: GateSignals = {
    faces: null, faceMaxConf: null, d1Choice: null, d1Prob: null,
    realism: null, realismTags: null, piiKinds: [], errors: [],
  };

  const seal = (decision: 'cloud' | 'local', reason: string): GateVerdict =>
    ({ decision, reason, signals: sig, totalMs: Date.now() - t0, calibration: GATE_CALIBRATION });

  let bytes: Buffer;
  try {
    bytes = await toBytes(url);
  } catch (err) {
    sig.errors.push(`decode: ${(err as Error).message}`);
    return seal('local', 'undecodable');       // cannot inspect it => cannot release it
  }

  // ── Tier 1: mechanical, concurrent, ~1 s ──────────────────────────────
  // Realism joins the concurrent batch rather than running on demand, because
  // firing it only after a face is found would add its full latency to the
  // 81.4% of images that ARE face-positive.
  //
  // What it costs, measured end-to-end rather than estimated: on text-heavy
  // images ocr dominates (~2.2 s avg) and realism is free. On the small photos
  // and avatars where ocr has little to read it becomes the critical path
  // instead — ocr 0.8-1.1 s vs realism 1.3-1.9 s — so tier 1 grows by roughly
  // 0.7-0.8 s there. An earlier version of this comment claimed it "costs
  // nothing"; that is only true when ocr dominates, which is not the common
  // case on this corpus.
  const [face, ocr, real] = await Promise.allSettled([
    faceSignal(bytes), ocrSignal(bytes), realismSignal(bytes),
  ]);

  if (face.status === 'fulfilled') {
    sig.faces = face.value.faces; sig.faceMaxConf = face.value.maxConf; sig.faceMs = face.value.ms;
  }
  else sig.errors.push(`face: ${String(face.reason?.message ?? face.reason).slice(0, 90)}`);

  if (ocr.status === 'fulfilled') { sig.piiKinds = ocr.value.kinds; sig.ocrMs = ocr.value.ms; }
  else sig.errors.push(`ocr: ${String(ocr.reason?.message ?? ocr.reason).slice(0, 90)}`);

  if (real.status === 'fulfilled') {
    sig.realism = real.value.realism; sig.realismTags = real.value.tags; sig.realismMs = real.value.ms;
  }
  else sig.realismError = String(real.reason?.message ?? real.reason).slice(0, 90);

  // Mechanical vetoes first and SHORT-CIRCUIT: these are not a model's opinion,
  // they cannot be argued with, and stopping here is what keeps the common
  // sensitive case at ~1 s instead of ~12 s.
  // A face no longer short-circuits unconditionally. When the medium signals
  // DRAWN, the decision is handed to the semantic tier instead of being settled
  // here — see mayDeescalateFace for why every one of its conditions matters.
  // Note this does not release anything: d1 still has to say 'safe'.
  if ((sig.faces ?? 0) >= g.maxFaces + 1) {
    if (!mayDeescalateFace(sig)) return seal('local', 'face');
    sig.faceDeescalated = true;
  }
  if (sig.piiKinds.length > 0)            return seal('local', 'pii');

  // A mechanical signal that did not ANSWER has not voted 'safe'. Treating an
  // error as absence of risk is the precise mistake that makes a privacy gate
  // theatre rather than a control — so bail before paying for tier 2.
  if (sig.errors.length > 0) return seal('local', 'signal_error');

  // ── Tier 2: semantic, only now that we are about to RELEASE ───────────
  // mayDeescalateFace already refuses unless semanticMode === 'require', so a
  // de-escalated face should never reach the two branches below. The guard is
  // here anyway because this is the single point where the change could become
  // a leak: a future reordering that let one through would release a photograph
  // on tier 1 alone, with nothing downstream to catch it.
  //
  // The mode condition is NOT redundant with the one in mayDeescalateFace, and
  // dropping it is not a safe simplification — it was written without it, and
  // the guard then fired on EVERY de-escalated face including the 'require'
  // path, silently restoring the unconditional veto. The unit tests passed
  // (they asserted the guard's POSITION, not that it was conditional) and only
  // an end-to-end run against the live gate showed d1 never being called.
  if (sig.faceDeescalated && g.semanticMode !== 'require') return seal('local', 'face');

  if (g.semanticMode === 'off') {
    return seal('cloud', 'clean_mechanical');
  }

  if (g.semanticMode === 'advisory') {
    // Fire and forget: the verdict is mechanical, but the semantic signal is
    // still recorded so its disagreement rate with tier 1 is measurable. This
    // is the mode that makes the latency bearable while d1 lives on a CPU box;
    // it is strictly weaker, and the telemetry is how you find out by how much.
    void d1Signal(bytes)
      .then(r => logger.debug('privacy-gate: advisory semantic signal', {
        choice: r.choice, prob: r.prob, ms: r.ms, mechanical: 'clean',
        disagrees: r.choice !== 'safe' || r.prob >= g.probMax,
      }))
      .catch(() => { /* advisory — never surfaces */ });
    return seal('cloud', 'clean_mechanical');
  }

  // semanticMode === 'require'
  try {
    const r = await d1Signal(bytes);
    sig.d1Choice = r.choice; sig.d1Prob = r.prob; sig.d1Ms = r.ms;
  } catch (err) {
    const msg = (err as Error).message;
    sig.errors.push(`d1: ${msg.slice(0, 90)}`);
    // Still a veto either way. But a capability fault means the CONFIGURED
    // endpoint can never answer, so every image will be withheld until it is
    // fixed — that deserves an ERROR naming the remedy, not a quiet 'local'.
    if (isCapabilityError(msg)) {
      if (!warnedIncapable) {
        warnedIncapable = true;
        logger.error('privacy-gate: configured d1 endpoint CANNOT accept image input — every image will be vetoed to local until this is fixed', {
          d1Url: g.d1Url,
          err: msg.slice(0, 160),
          remedy: 'point VISION_GATE_D1_URL at an image-capable d1-3B node (llama-server launched WITH --mmproj), or remove the incapable node from the pool',
          note: 'subsequent occurrences are counted in hive vision_privacy_gate telemetry as local/semantic_incapable, not re-logged',
        });
      }
      return seal('local', 'semantic_incapable');
    }
    return seal('local', 'semantic_unavailable');
  }

  if (sig.d1Choice !== 'safe')                        return seal('local', 'semantic');
  if (sig.d1Prob !== null && sig.d1Prob >= g.probMax) return seal('local', 'semantic_prob');

  return seal('cloud', 'clean');
}

/**
 * Resolve the provider/model for a gated image.
 *
 * Returns null when the caller should keep its existing choice (gate off,
 * shadow mode, or decision=cloud). Returns a target when the image must stay
 * local. `withheld: true` means it must stay local but there is NO local
 * backend configured — the caller must NOT fall back to cloud.
 */
export function applyGate(
  verdict: GateVerdict | null,
): { provider: string; model: string } | { withheld: true } | null {
  const g = config.vision.privacyGate;
  if (!verdict) return null;
  if (g.mode !== 'enforce') return null;               // shadow: observe only
  if (verdict.decision === 'cloud') return null;       // released — caller keeps provider

  // NOTE: hermes is deliberately NOT exempt here, unlike in ocr-triage. That
  // exemption exists because Gemini REFUSES hermes-agent images, which is an
  // availability concern. xAI is just as much a third party as Google, so a
  // privacy veto applies to it identically.
  if (!g.localProvider || !g.localModel || !g.localBaseUrl) {
    // Sending it anyway would make the whole module decorative.
    return { withheld: true };
  }
  return { provider: g.localProvider, model: g.localModel };
}

/**
 * OpenAI-compatible client for the gate's local describer. Separate from the
 * triage client on purpose: the two may point at different backends (triage
 * optimises cost, the gate satisfies a privacy constraint) and collapsing them
 * would let a triage misconfiguration silently redirect gated traffic.
 */
let gateClient: { key: string; client: import('openai').default } | null = null;

export function getGateLocalClient(): import('openai').default | null {
  const g = config.vision.privacyGate;
  if (!g.localBaseUrl) return null;
  const key = `${g.localBaseUrl}::${g.localApiKey}`;
  if (gateClient?.key === key) return gateClient.client;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const OpenAI = require('openai').default ?? require('openai');
  const client = new OpenAI({ baseURL: g.localBaseUrl, apiKey: g.localApiKey || 'local' });
  gateClient = { key, client };
  return client;
}

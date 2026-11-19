// Vision preprocessor — takes an image URL/data and returns a text
// description via VISION_MODEL. Used by:
//   - chatStream paths whose agent has vision_mode='preprocess' (or 'auto'
//     resolved to preprocess because the agent's model doesn't support vision)
//   - Codex CLI / Claude CLI paths where native multi-modal is patchy
//
// We share the existing OpenAI client (so VoidAI is the default backend),
// but VISION_PROVIDER + VISION_MODEL can override. The output is a single
// concise text description capped at VISION_MAX_DESCRIPTION_CHARS.

import { config } from '../config';
import { logger } from '../utils/logger';
import { getHermesProxyClient } from '../agent/hermes-proxy-client';
import { getOpenRouterClient } from '../agent/openrouter-client';
import { logHive } from '../system/hive-mind';
import { logSpend } from '../system/model-spend';
import { shrinkDataUriIfLarge } from './image-utils';
import { Semaphore, type AcquiredPermit } from '../utils/semaphore';
import { triageImage, applyRoute, getLocalVisionClient, type TriageResult } from './ocr-triage';
import { privacyGate, applyGate, getGateLocalClient, type GateVerdict } from './privacy-gate';

export interface ImageAttachment {
  /** Public URL or data: URI. data: URIs work for VoidAI/OpenAI vision endpoints. */
  url:       string;
  /** Optional MIME type for routing. Defaults inferred from extension when absent. */
  mime_type?: string;
  /** Optional friendly name (e.g. Discord attachment filename) — surfaced in the
   *  preprocess description so the agent knows what file the user sent. */
  name?:     string;
}

export interface DescribeOptions {
  /** The user's actual question/prompt. Threaded into the vision describer so
   *  the description focuses on what the user cares about (e.g. "extract the
   *  visible text" vs "describe colors and composition"). */
  userPrompt?: string;
  /** Per-call provider override (the agent's vision_provider). When absent,
   *  falls back to the global config.vision.provider. 'openrouter' = Gemini
   *  pipeline, 'hermes' = Grok pipeline, 'voidai' = legacy gpt-4o. */
  provider?: string;
  /** Per-call model override. When absent, resolved per-provider. */
  model?: string;
  /** Agent name — telemetry only (vision_describe hive event). */
  agentName?: string;
  /** Resolved vision mode — telemetry only. */
  mode?: string;
}

/**
 * Emit one `vision_triage` hive row per triaged image.
 *
 * This is the point of shadow mode. Every row carries the decision, the
 * evidence behind it, and the provider actually used — so the escalation rate
 * on REAL traffic can be measured before anyone flips the mode to 'route'.
 * The thresholds currently in config were tuned on a sample where 112 of 278
 * images were agent avatars; this table is how that gets corrected.
 *
 * Best-effort throughout: telemetry must never break the vision path.
 */
function recordTriage(
  tri:      TriageResult | null,
  provider: string,
  model:    string,
  opts:     DescribeOptions,
  rerouted: boolean,
): void {
  if (!tri) return;   // no opinion — nothing worth recording
  try {
    logHive('vision_triage', `${tri.route}/${tri.reason}`, undefined, {
      agentName:     opts.agentName ?? null,
      mode:          config.vision.triage.mode,
      route:         tri.route,
      reason:        tri.reason,
      rerouted,                        // did the decision actually change the call?
      provider,                        // provider ultimately used
      model,
      boxesTotal:    tri.boxes_total   ?? null,
      boxesStrong:   tri.boxes_strong  ?? null,
      charsStrong:   tri.chars_strong  ?? null,
      textCoverage:  tri.text_coverage ?? null,
      maxConf:       tri.max_conf      ?? null,
      // Kinds only, never values — a critical hit is by definition something
      // sensitive (invite links, emails, IPs). Logging the kind is enough to
      // audit the rule; logging the value would leak user content into hive.
      criticalKinds: (tri.critical ?? []).map(c => c.kind),
      ocrMs:         tri.ms      ?? null,
      totalMs:       tri.totalMs ?? null,
    });
  } catch { /* telemetry is best-effort — never break the vision path */ }
}

/**
 * Emit one `vision_privacy_gate` hive row per gated image.
 *
 * Logs EVIDENCE, never CONTENT. The PII scan deliberately records only the
 * kinds that matched ('secret', 'iban', 'ssn') and never the matched strings:
 * a hit is by definition something that must not be copied into a telemetry
 * table. Likewise the face signal stores a count, not a crop.
 *
 * This is the point of shadow mode — the real-traffic verdict distribution and
 * the false-positive rate on ordinary screenshots have to be measurable before
 * anything is actually withheld from the cloud describer.
 */
function recordGate(v: GateVerdict | null, outcome: string, opts: DescribeOptions): void {
  if (!v) return;
  try {
    logHive('vision_privacy_gate', `${v.decision}/${v.reason}`, undefined, {
      agentName:   opts.agentName ?? null,
      mode:        config.vision.privacyGate.mode,
      decision:    v.decision,
      reason:      v.reason,
      outcome,                              // what actually happened to the call
      calibration: v.calibration,           // thresholds are only valid for this tag
      faces:       v.signals.faces,
      // Recorded so faceMinConf can be tuned from REAL traffic instead of the
      // 3-photo synthetic set. Corpus p50 was 0.712 and known photos 0.877-0.885.
      faceMaxConf: v.signals.faceMaxConf,
      // The drawn-vs-photographic pair. Recorded so drawnRealismMax and
      // drawnMinTags are tuned from REAL traffic rather than from the 11-photo /
      // 24-avatar measurement set they were derived on — and so a rise in
      // faceDeescalated with no matching rise in 'clean' is visible as the d1
      // tier shedding slots rather than as the feature working.
      realism:      v.signals.realism,
      realismTags:  v.signals.realismTags,
      realismMs:    v.signals.realismMs ?? null,
      realismError: v.signals.realismError ?? null,
      faceDeescalated: v.signals.faceDeescalated ?? false,
      d1Choice:    v.signals.d1Choice,
      d1Prob:      v.signals.d1Prob,
      piiKinds:    v.signals.piiKinds,      // kinds only — never values
      signalErrors: v.signals.errors,
      faceMs:      v.signals.faceMs ?? null,
      ocrMs:       v.signals.ocrMs  ?? null,
      d1Ms:        v.signals.d1Ms   ?? null,
      totalMs:     v.totalMs,
    });
  } catch { /* telemetry is best-effort — never break the vision path */ }
}

// ── Local describer slot ────────────────────────────────────────────────────
// The local VLM (LFM3-VL-2B-heretic via LiteLLM) is served by llama.cpp with a
// SINGLE slot. Measured 2026-11-19: four concurrent 384px calls completed at
// 5.2 / 9.9 / 14.6 / 19.4 s -- perfect serialisation, not parallelism. Since
// describeImages() fans out with Promise.all, an unbounded local lane turns an
// N-image message into N x the latency of a 1-image one.
//
// Rebuilt when the cap changes so an env edit takes effect on the next boot
// without a second, drifting copy of the limiter.
let localSem: { cap: number; sem: Semaphore } | null = null;
function getLocalSemaphore(): Semaphore {
  const cap = Math.max(1, config.vision.local.maxConcurrent);
  if (localSem?.cap === cap) return localSem.sem;
  localSem = { cap, sem: new Semaphore(cap) };
  return localSem.sem;
}

/**
 * Acquire the local describer slot, or give up after `timeoutMs`.
 *
 * Leak-safe by construction: Semaphore.acquire() has no timeout, so racing it
 * against a timer would leave a queued waiter that is later granted a permit
 * nobody releases -- one abandoned wait would retire the slot permanently. The
 * late-arrival branch hands the permit straight back instead. (Same hazard the
 * privacy gate's d1Acquire de-queues against; this cannot de-queue, so it
 * returns the permit.)
 */
export async function acquireLocalSlot(timeoutMs: number): Promise<AcquiredPermit | null> {
  const sem = getLocalSemaphore();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const permitP = sem.acquire().then((p): AcquiredPermit | null => {
    if (timedOut) { p.release(); return null; }   // arrived too late — hand it back
    if (timer) clearTimeout(timer);               // won the race — stop holding the loop
    return p;
  });
  const timerP = new Promise<null>(resolve => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, Math.max(0, timeoutMs));
  });
  return Promise.race([permitP, timerP]);
}

/**
 * Minimum useful description length, in chars, AFTER the prompt echo is removed.
 *
 * Deliberately small. The job here is to separate "the model answered with
 * nothing but our own filename line" from "the model wrote a short but real
 * description" (a solid-colour swatch or a 16x16 icon legitimately produces
 * very little). A high floor would discard those, and discarding a correct
 * description is worse than keeping a terse one -- the cloud fallback is not
 * free. Measured degenerate remainders were 0 chars; the shortest real local
 * description measured was 230.
 */
const MIN_DESCRIPTION_CHARS = 24;

/**
 * True when `content` is non-empty but carries no actual description.
 *
 * WHY A SEPARATE PREDICATE — the empty-content guard tests `!text.trim()`, so
 * it is structurally blind to a model that answers with something. The observed
 * failure (LFM3-VL-2B, 2026-11-19) echoes the request's own `Filename:` line
 * and stops: non-empty, finish=stop, usage reported, no error anywhere.
 *
 * Detection is ECHO-BASED, not length-based, on purpose. Thresholding raw
 * length alone would reject the legitimately-terse descriptions above. So the
 * prompt echo is stripped FIRST and only the remainder is measured, which means
 * a genuine description of any length survives: it has content beyond the
 * filename by definition.
 */
export function isDegenerateDescription(content: string, name?: string): boolean {
  const t = String(content ?? '').trim();
  if (!t) return true;                       // the empty guard owns this, but be total
  let rest = t;
  if (name) {
    // Strip a leading `Filename: <name>` however the model punctuated it, then
    // any separator it left behind (';', '.', ',', '-', ':' or whitespace).
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rest = rest.replace(new RegExp(`^\\s*filename\\s*:?\\s*${esc}`, 'i'), '');
    rest = rest.replace(/^[\s;.,:\-–—]+/, '');
  }
  return rest.trim().length < MIN_DESCRIPTION_CHARS;
}

/**
 * Describe an image as text. Returns a string suitable for inlining into
 * the agent's user message. On failure returns a short placeholder so the
 * agent at least sees "an image was attached but couldn't be processed"
 * instead of pretending nothing happened.
 */
export async function describeImage(att: ImageAttachment, opts: DescribeOptions = {}): Promise<string> {
  // Resolve the effective provider for THIS call. The per-call override (the
  // agent's vision_provider) wins; otherwise fall back to the global default.
  // `let`, not `const` — OCR triage may redirect this to the cheap local VLM
  // before the call is made (route mode only; see ocr-triage.ts).
  let provider = opts.provider ?? config.vision.provider;
  if (provider !== 'openrouter' && provider !== 'hermes') {
    // Name the REAL gate. A local describer is not selected by VISION_PROVIDER
    // -- it is reached only via a triage reroute (VISION_TRIAGE_LOCAL_*) or a
    // privacy-gate redirect (VISION_GATE_LOCAL_*). Saying "unknown provider"
    // without saying that is how a correct-looking env setting silently does
    // nothing.
    logger.warn('vision-service: VISION_PROVIDER must be openrouter|hermes, falling back to openrouter/gemini; a local describer is selected by VISION_TRIAGE_LOCAL_PROVIDER (route mode) or VISION_GATE_LOCAL_PROVIDER (enforce mode), not here', { provider });
  }
  // Per-provider model resolution. Hermes (grok via the xAI proxy) uses its own
  // model — used for the allowlist agents whose images Gemini refuses. Everything
  // else describes via OpenRouter/Gemini, the universal describer.
  let model =
    opts.model ??
    (provider === 'hermes' ? config.vision.hermesModel : config.vision.openrouterModel);
  const startedAt = Date.now();
  // Build the user-side instruction. If we know the user's actual question,
  // pass it through so the describer prioritizes the right aspects (e.g.
  // OCR text vs visual layout vs UI state).
  // The no-question branch MUST name the VISUAL task, not just transcription.
  // VISION_PROMPT is a forensic text-indexing instruction ("transcribe ALL
  // visible text verbatim ... no conversational text"), so a bare "transcribe
  // any visible text" focus line makes the whole request read as text-only. On
  // a TEXTLESS image a small local model then finds exactly one piece of text
  // in its input -- the `Filename:` line below -- echoes it, and stops.
  // Measured 2026-11-19 on LFM3-VL-2B via LiteLLM: 8/8 returned literally
  // "Filename: p.png" (15 chars, finish=stop, no error). Dropping EITHER the
  // system prompt, the filename line, or this bare focus line fixed it, and
  // Gemini was unaffected (945/880 chars) -- a small-model robustness gap, not
  // a prompt bug. This removes the trigger; isDegenerateDescription() below is
  // the fail-safe for whatever else trips it.
  const focusLine = opts.userPrompt && opts.userPrompt.trim().length > 0
    ? `The user is asking: "${opts.userPrompt.trim().slice(0, 600)}"\nWrite a description optimized for answering that question. Transcribe any visible text verbatim where relevant.`
    : 'Describe everything visible in this image in full detail, and transcribe any visible text verbatim. If the image contains no text at all, still describe the subject, appearance, pose, colours, layout and background.';
  try {
    // Downscale oversized inline images before sending. The hermes/xAI proxy
    // rejects request bodies over 1 MiB; a large base64 data URI overflows it
    // with a 413. shrinkDataUriIfLarge resizes + recompresses anything over the
    // cap (and is a no-op for small images and remote URLs).
    const imageUrl = await shrinkDataUriIfLarge(att.url);

    // ── OCR triage ────────────────────────────────────────────────────────
    // Classify BEFORE describing so the decision can redirect the call.
    // Triage runs on the already-shrunk image deliberately: detection caps the
    // longest edge at 1600 px anyway, so the downscale costs nothing in
    // accuracy and saves re-fetching a remote URL.
    //
    // shadow mode is DETACHED — it observes and logs without ever sitting in
    // the latency path, which is what makes it safe to leave on by default
    // while the real-traffic dataset accumulates. route mode must await,
    // because the answer decides where the request goes.
    const triageCfg = config.vision.triage;
    // Remembers what we redirected AWAY from, so a local outage can fall back.
    let reroutedTo: { from: { provider: string; model: string } } | null = null;

    // ── Privacy gate ──────────────────────────────────────────────────────
    // Runs BEFORE triage because it is the harder constraint: triage picks the
    // better model, the gate decides whether a third party may see the image at
    // all. A privacy veto is not negotiable by a cost heuristic, so when the
    // gate redirects we skip triage entirely rather than let it re-decide.
    const gateCfg = config.vision.privacyGate;
    // Distinct from reroutedTo: a privacy redirect must NEVER fall back to the
    // cloud provider on local failure. That fallback exists for triage, where a
    // reroute is an optimisation; here it would turn every local hiccup into a
    // silent leak of exactly the images we withheld.
    let privacyLocked = false;
    if (gateCfg.mode === 'shadow') {
      // DETACHED, exactly like shadow triage. Awaiting here would charge every
      // image 1 s (tier 1) to ~13 s (tier 1 + d1) for a verdict that by
      // definition changes nothing — which is how an observability mode gets
      // blamed for a latency regression and switched off before it has
      // produced the dataset that justifies enforcing.
      void privacyGate(imageUrl)
        .then(v => recordGate(v, 'observed', opts))
        .catch(() => { /* shadow telemetry must never surface an error */ });
    } else if (gateCfg.mode === 'enforce') {
      const verdict = await privacyGate(imageUrl);
      const gated   = applyGate(verdict);
      if (gated && 'withheld' in gated) {
        // Must stay local, but no local describer is configured. Returning a
        // cloud description here would make the gate decorative, so refuse.
        recordGate(verdict, 'withheld', opts);
        logger.warn('vision-service: image withheld by privacy gate, no local describer configured', {
          reason: verdict.reason, signals: verdict.signals.errors,
        });
        return '(image withheld: classified privacy-sensitive and no local describer is configured)';
      }
      if (gated) {
        provider      = gated.provider;
        model         = gated.model;
        privacyLocked = true;
      }
      recordGate(verdict, privacyLocked ? 'local' : verdict.decision, opts);
    }

    if (privacyLocked) {
      // skip triage — the gate already pinned the destination
    } else if (triageCfg.mode === 'route') {
      const tri    = await triageImage(imageUrl);
      const routed = applyRoute(tri, provider);
      if (routed && getLocalVisionClient()) {
        reroutedTo = { from: { provider, model } };
        provider   = routed.provider;
        model      = routed.model;
      }
      recordTriage(tri, provider, model, opts, reroutedTo !== null);
    } else if (triageCfg.mode === 'shadow') {
      void triageImage(imageUrl)
        .then(tri => recordTriage(tri, provider, model, opts, false))
        .catch(() => { /* shadow telemetry must never surface an error */ });
    }

    // ── Local slot + resolution clamp ─────────────────────────────────────
    // Only reachable when the destination is a LOCAL describer, i.e. a triage
    // reroute or a privacy-gate redirect. The cloud path is untouched.
    const localCfg   = config.vision.local;
    const isLocalDest = (p: string) =>
      (!!gateCfg.localProvider   && p === gateCfg.localProvider)
      || (!!triageCfg.localProvider && p === triageCfg.localProvider);

    // The URL actually sent to the describer. Distinct from imageUrl because
    // the local lane clamps resolution further, and a fallback to cloud must
    // send the UNCLAMPED image — otherwise one busy local slot would silently
    // degrade Gemini's input quality for the rest of the call.
    let callUrl = imageUrl;
    let permit: AcquiredPermit | null = null;

    if (isLocalDest(provider)) {
      // THREE cases, not two. An earlier binary split (privacyLocked vs
      // everything else) was wrong and was caught end-to-end: a three-image
      // fan-out logged "keeping cloud describer" twice and then described all
      // three LOCALLY in 34 s, because the shed branch only reverts when
      // reroutedTo is set. Without a cloud alternative it fell through and
      // called local WITHOUT A PERMIT — so the cap it exists to enforce was
      // bypassed, and the log asserted something false.
      //
      //   privacyLocked  CONSTRAINT  — wait, then WITHHOLD. Never cloud.
      //   reroutedTo     OPTIMISATION — shed fast, revert to the cloud provider
      //                  we came from; queueing is worse than paying Gemini.
      //   pinned local   NO ALTERNATIVE — agents.vision_provider (dashboard-
      //                  editable, read at alfred.ts:2046) or VISION_PROVIDER
      //                  names a local describer directly. There is nowhere to
      //                  shed to, so it WAITS like the gate. Proceeding
      //                  permit-less would be the silent-cap-bypass above.
      const hasCloudAlternative = !privacyLocked && !!reroutedTo;
      const waitMs = hasCloudAlternative ? localCfg.shedAfterMs : localCfg.privacyWaitMs;
      permit = await acquireLocalSlot(waitMs);
      if (!permit) {
        if (privacyLocked) {
          logger.warn('vision-service: local describer slot unavailable for gated image, NOT falling back to cloud', {
            provider, model, waitedMs: waitMs,
          });
          return '(image withheld: classified privacy-sensitive and the local describer is saturated)';
        }
        if (reroutedTo) {
          // Abandon the reroute and keep the cloud provider we came from.
          // reroutedTo is cleared so the error path below does not try to "fall
          // back" to a provider we are already using.
          logger.info('vision-service: local slot busy, keeping cloud describer', {
            localProvider: provider, revertedTo: reroutedTo.from.provider, waitedMs: waitMs,
          });
          provider = reroutedTo.from.provider;
          model    = reroutedTo.from.model;
          reroutedTo = null;
        } else {
          // Pinned to local with no alternative. Fail loudly rather than
          // silently ignore the cap — the catch below turns this into a
          // diagnostic placeholder naming the real cause.
          throw new Error(`local describer saturated after ${waitMs}ms (provider=${provider}, no cloud alternative configured)`);
        }
      } else {
        callUrl = await shrinkDataUriIfLarge(imageUrl, localCfg.maxEdge);
      }
    }

    // Route to the correct OpenAI-compatible client. Hermes uses its own proxy
    // client; a triage-selected local VLM uses the generic OpenAI-compatible
    // client; everything else uses the OpenRouter (Gemini) client.
    const pickClient = (p: string) =>
      (p === gateCfg.localProvider   && gateCfg.localProvider   ? getGateLocalClient()   : null)
      ?? (p === triageCfg.localProvider && triageCfg.localProvider ? getLocalVisionClient() : null)
      ?? (p === 'hermes' ? getHermesProxyClient() : getOpenRouterClient());

    const call = (p: string, m: string) =>
      pickClient(p).chat.completions.create({
        model: m,
        // 6000 tokens lets the model emit exhaustive descriptions for
        // text-heavy screenshots (Discord/IDE/web UIs) before the post-call
        // slice cap (VISION_MAX_DESCRIPTION_CHARS) cuts off any overflow.
        max_tokens: 6000,
        temperature: 0.2,
        messages: [
          { role: 'system', content: config.vision.prompt },
          {
            role:    'user',
            content: [
              { type: 'text', text: `${att.name ? `Filename: ${att.name}\n` : ''}${focusLine}` },
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              { type: 'image_url', image_url: { url: callUrl } } as any,
            ],
          },
        ],
      });

    let resp;
    try {
      try {
        resp = await call(provider, model);
      } finally {
        // Release BEFORE the cloud fallback runs. Holding the local slot across
        // a Gemini call would let one local failure stall every other image
        // behind a request that is no longer using the slot at all.
        permit?.release();
        permit = null;
      }
    } catch (err) {
      // A triage reroute is an OPTIMISATION, never a dependency. If the local
      // VLM is unreachable, every cheap image would otherwise degrade to the
      // "(failed to describe image ...)" placeholder — i.e. a local outage
      // silently blinds the agent on the majority of traffic. Verified: with a
      // dead endpoint this path turns a hard failure into a normal Gemini
      // description. Only retries when we actually rerouted, so the default
      // path keeps its existing single-attempt semantics.
      // A PRIVACY redirect is not an optimisation and must not be undone. If
      // the local describer is down for a gated image, the correct outcome is
      // no description — falling back to Gemini here would leak precisely the
      // images the gate withheld, and would do it only during an outage, i.e.
      // the moment nobody is watching.
      if (privacyLocked) {
        logger.warn('vision-service: local describer failed for gated image, NOT falling back to cloud', {
          provider, model, err: (err as Error).message,
        });
        return '(image withheld: classified privacy-sensitive and the local describer is unavailable)';
      }
      if (!reroutedTo) throw err;
      logger.warn('vision-service: local VLM failed, falling back', {
        from: provider, to: reroutedTo.from.provider, err: (err as Error).message,
      });
      provider = reroutedTo.from.provider;
      model    = reroutedTo.from.model;
      callUrl  = imageUrl;   // undo the local-lane clamp for the cloud retry
      resp     = await call(provider, model);
    }
    const text = resp.choices[0]?.message?.content ?? '';
    // ── Metering ──────────────────────────────────────────────────────────
    // Vision was the last unmetered paid path: this service has never written a
    // model_spend row, so the Gemini-3.5-Flash line on the OpenRouter invoice
    // had zero corresponding rows in the ledger. Same failure shape as the
    // background lane — instrumented everywhere except the path that costs
    // money. Logged from the single post-call point both the primary and the
    // triage-fallback attempt converge on, so a reroute can't slip past it.
    //
    // agent_id stays null deliberately: DescribeOptions only carries agentName,
    // and agent_id feeds the per-agent budget hard-stop (spendForAgentWindow) —
    // resolving a name to an id here would start charging preprocess vision
    // against that agent's cap, which is a behaviour change, not instrumentation.
    // The agent is still attributable via the vision_describe hive row below.
    try {
      const u = resp.usage;
      if (u) {
        logSpend({
          provider,
          model_id:      model,
          input_tokens:  u.prompt_tokens     ?? 0,
          output_tokens: u.completion_tokens ?? 0,
          // Gemini reports implicit prompt-cache hits here; absent on most
          // OpenAI-compatible proxies, hence the optional chain.
          cached_input_tokens:
            (u as { prompt_tokens_details?: { cached_tokens?: number } })
              .prompt_tokens_details?.cached_tokens ?? 0,
          caller:        'vision:describe',
        });
      }
    } catch { /* metering is best-effort — never break the vision path */ }

    // ── Empty-content guard ───────────────────────────────────────────────
    // LFM3-VL-2B-heretic is a REASONING model: it emits `reasoning_content`
    // alongside `content`, and the reasoning is charged against max_tokens.
    // Measured 2026-11-19 on one 384px image:
    //   max_tokens=400  -> finish=length, reasoning 1341 chars, content EMPTY
    //   max_tokens=1200 -> finish=length, reasoning 4001 chars, content EMPTY
    //   max_tokens=6000 -> finish=stop,   reasoning 16458 chars, content 412
    // So a budget squeeze does not shorten the answer, it ERASES it.
    //
    // Before this guard that outcome was reported as a SUCCESS: the final
    // return coerced '' to the literal '(empty description)', logged ok:true,
    // wrote a spend row, and -- critically -- never threw, so neither the
    // triage fallback nor the privacy-withhold path could see it. The agent was
    // blinded while telemetry said the describe worked. Throwing instead routes
    // it into the handlers that already exist: a reroute falls back to Gemini,
    // a gated image is withheld, and the default path returns a diagnostic
    // placeholder naming the real cause.
    //
    // Metering stays ABOVE this on purpose -- a cloud provider bills for an
    // empty completion, so the ledger must record it either way.
    if (!String(text).trim()) {
      const u2 = resp.usage;
      const reasoningChars =
        ((resp.choices[0]?.message as { reasoning_content?: string } | undefined)
          ?.reasoning_content ?? '').length;
      throw new Error(
        `describer returned empty content (finish=${resp.choices[0]?.finish_reason ?? 'none'}, `
        + `completion_tokens=${u2?.completion_tokens ?? '?'}, reasoning_chars=${reasoningChars})`,
      );
    }

    // ── Degenerate-echo guard ─────────────────────────────────────────────
    // The empty check above tests for '' and therefore CANNOT see the second
    // degenerate mode: non-empty content that carries no description. Measured
    // 2026-11-19, LFM3-VL-2B on a textless image with no user question: content
    // was literally "Filename: p.png" -- 15 chars, finish=stop, usage reported,
    // nothing thrown. Identical outcome to the empty case (agent blinded,
    // telemetry says ok) reached through a different door, so it gets the same
    // disposition rather than a new one.
    if (isDegenerateDescription(String(text), att.name)) {
      throw new Error(
        `describer returned a degenerate description (${String(text).trim().length} chars, `
        + `finish=${resp.choices[0]?.finish_reason ?? 'none'}): `
        + `${JSON.stringify(String(text).trim().slice(0, 80))}`,
      );
    }
    try {
      logHive('vision_describe', `${provider}/${model}`, undefined, {
        agentName: opts.agentName ?? null, provider, model,
        mode: opts.mode ?? null, latencyMs: Date.now() - startedAt, ok: true,
      });
    } catch { /* telemetry is best-effort — never break the vision path */ }
    // The '|| (empty description)' tail is now only reachable if maxChars is
    // misconfigured to 0 -- a genuinely empty completion throws above.
    return String(text).slice(0, config.vision.maxChars).trim() || '(empty description)';
  } catch (err) {
    logger.warn('vision-service: describeImage failed', { url: att.url.slice(0, 60), provider, model, err: (err as Error).message });
    try {
      logHive('vision_describe', `${provider}/${model} (failed)`, undefined, {
        agentName: opts.agentName ?? null, provider, model,
        mode: opts.mode ?? null, latencyMs: Date.now() - startedAt, ok: false,
      });
    } catch { /* telemetry is best-effort */ }
    return `(failed to describe image${att.name ? ` "${att.name}"` : ''}: ${(err as Error).message.slice(0, 120)})`;
  }
}

/** Describe a list of attachments concurrently. Results preserve input order. */
export async function describeImages(atts: ImageAttachment[], opts: DescribeOptions = {}): Promise<string[]> {
  if (!atts || atts.length === 0) return [];
  return Promise.all(atts.map(a => describeImage(a, opts)));
}

/**
 * Heuristic capability detection — does this (provider, model) combination
 * natively accept image inputs? Default conservative: when uncertain, return
 * false so 'auto' mode falls back to the always-works preprocess path.
 *
 * Update this list as new vision-capable models roll out.
 */
export function modelSupportsVision(provider: string | null | undefined, model: string | null | undefined): boolean {
  const m = (model ?? '').toLowerCase();
  const p = (provider ?? '').toLowerCase();

  // OpenAI-family vision: gpt-4o (and -mini), gpt-4-vision, gpt-4-turbo (current),
  // gpt-5 family. Excludes 3.5-turbo and old text-only davinci.
  if (p === 'openai' || p === 'voidai' || p === '') {
    if (/^gpt-(4o|4\.1|4\.5|5(\.\d+)?)/.test(m)) return true;
    if (/gpt-4-vision/.test(m))                  return true;
    if (/^gemini-(1\.5|2|2\.5|3)/.test(m))       return true;
    if (/^claude-(3|3\.5|3\.7|4)/.test(m))       return true;
    return false;
  }

  // Anthropic API path — Claude 3+ supports images natively. Even though we
  // ROUTE Anthropic through preprocess by default per project preference,
  // this returns true so callers that want native can opt in via vision_mode='native'.
  if (p === 'anthropic') {
    return /^claude-(3|3\.5|3\.7|4|sonnet-4|opus-4|haiku-4)/.test(m);
  }

  // Hermes / xAI proxy — Grok natively supports multi-modal.
  if (p === 'hermes') {
    return /^grok-4/.test(m);
  }

  // CLI providers have flaky multi-modal support in headless mode — keep them on
  // preprocess by default. Returning false here makes 'auto' resolve to
  // preprocess; users can override per-agent with vision_mode='native'.
  if (p === 'codex') return false;
  if (p === 'gemini') return false;

  // Gemini API (OpenAI-compatible endpoint) supports native vision for
  // compatible models via image_url blocks.
  if (p === 'gemini-api') {
    return /^gemini-(1\.5|2|2\.5|3)/.test(m);
  }

  return false;
}

export type VisionMode = 'auto' | 'native' | 'preprocess';

/**
 * Resolve the effective vision mode for an agent. Encapsulates the 'auto'
 * decision so chat paths don't each need to repeat the heuristic.
 */
export function resolveVisionMode(
  agent: { provider?: string | null; model?: string | null; vision_mode?: string | null } | null | undefined,
): 'native' | 'preprocess' {
  const declared = (agent?.vision_mode ?? 'auto') as VisionMode;
  if (declared === 'native')     return 'native';
  if (declared === 'preprocess') return 'preprocess';
  // auto: prefer native when supported, else preprocess
  return modelSupportsVision(agent?.provider ?? null, agent?.model ?? null) ? 'native' : 'preprocess';
}

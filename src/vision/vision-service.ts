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
    logger.warn('vision-service: unknown vision provider, falling back to openrouter/gemini', { provider });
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
  const focusLine = opts.userPrompt && opts.userPrompt.trim().length > 0
    ? `The user is asking: "${opts.userPrompt.trim().slice(0, 600)}"\nWrite a description optimized for answering that question. Transcribe any visible text verbatim where relevant.`
    : 'Describe this image, transcribing any visible text verbatim.';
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
              { type: 'image_url', image_url: { url: imageUrl } } as any,
            ],
          },
        ],
      });

    let resp;
    try {
      resp = await call(provider, model);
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
    try {
      logHive('vision_describe', `${provider}/${model}`, undefined, {
        agentName: opts.agentName ?? null, provider, model,
        mode: opts.mode ?? null, latencyMs: Date.now() - startedAt, ok: true,
      });
    } catch { /* telemetry is best-effort — never break the vision path */ }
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

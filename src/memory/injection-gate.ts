// ── Local-model relevance gate for the INJECTED memory block ────────────────
//
// WHAT THIS IS. A final, opt-in filter that runs AFTER retrieval, after the
// composite score floor, and after the exempt cap, asking a self-hosted model
// one question: of the memories we are about to paste into this agent's prompt,
// which actually bear on THIS turn? The ones that do not are dropped.
//
// WHY IT GOES HERE AND NOT IN RETRIEVAL. The existing defences are all
// SCORE-shaped — `MEMORY_PREINJECT_MIN_SCORE` gates a composite of relevance
// and a popularity baseline, and the measured problem with that is documented in
// memory-tools.ts: the composite is 0.6*relevance + 0.4*baseline, so a popular
// row's salience/importance/recency can carry an irrelevant match over the floor
// on its own. Raising the floor to catch those also starves legitimately-relevant
// low-salience rows; the gap between junk (0.584) and real (0.619) queries was
// measured as overlapping, which is why the recommended 0.43 floor was never
// shippable. A score cannot separate them because the signal is not scalar.
// Reading the memory against the question is a different kind of judgement, and
// it is the cheapest thing a small local model is actually good at.
//
// WHY A LOCAL MODEL IS THE RIGHT TOOL. This is a bounded classification over
// text that is already in hand: no tool calls, no long generation, output is a
// list of integers. That is the shape qwen3.5-9b was measured strong on (0 parse
// failures in 72 extraction calls). It is also per-turn and therefore the one
// workload where paying a cloud provider per call would be least defensible.
//
// ── THE FOUR SAFETY PROPERTIES, AND WHY EACH ONE IS LOAD-BEARING ────────────
//
// 1. FAILS OPEN, ALWAYS. Every failure path — gate disabled, lane
//    misconfigured, timeout, non-JSON, empty verdict, out-of-range indices —
//    returns the candidate list UNCHANGED. A gate that fails closed would empty
//    the memory block, and an empty block is byte-identical to "nothing
//    relevant was recalled". That is precisely the silent-success class this
//    codebase keeps paying for: retrieval would look healthy while injecting
//    nothing, with no error anywhere. Degradation must be visible as "the
//    filter did not run", never as "there was nothing to remember".
//
// 2. RANK 1 IS NEVER DROPPED. Same rule the MMR diversity pass already applies
//    for the same reason: the top hit is the one the retrieval stack is most
//    confident about, and a gate that can delete it converts a precision
//    improvement into a recall regression on exactly the queries that were
//    working. It bounds the worst case to "we kept one memory too many".
//
// 3. HARD WALL-CLOCK BOUND, SEPARATE FROM THE PROVIDER'S. The litellm client
//    carries `timeoutMs` 210s, sized for a cold llama-swap model load. That is
//    correct for a background task and catastrophic here: this runs during
//    prompt build, so it would hold the user's first token for three and a half
//    minutes. The gate takes its own much smaller bound and abandons the call.
//
// 4. CIRCUIT BREAKER, BECAUSE ABANDONING IS NOT FREE. litellm here fronts a
//    SINGLE-SEAT GPU behind Cloudflare, and the documented hazard (config.ts,
//    measured 2026-09-28) is that severing our connection does NOT stop the
//    origin: a 524'd probe's model was still resident and `state:"ready"`
//    afterwards. So a timed-out gate call keeps holding the one seat, and the
//    next turn queues behind it and also times out. Per-turn frequency makes
//    that a cascade generator rather than an isolated stall. After
//    `GATE_BREAKER_THRESHOLD` consecutive failures the gate stands down for a
//    cooldown instead of adding load to a backend that is already struggling.
//
// DEFAULT OFF. Same discipline as the local extract clamp: the flag ships
// disarmed so that enabling it is a measured decision rather than an accident of
// deployment order.

import { bgChatCompletion } from '../agent/openai-client';
import { logger } from '../utils/logger';

/** A candidate memory line, structurally compatible with the retrieval hits. */
export interface GateCandidate {
  type:    string;
  title:   string;
  summary: string;
}

/** Default wall-clock bound. Deliberately well under a cold model load. */
export const GATE_DEFAULT_TIMEOUT_MS = 6000;
/** Default survivor floor — see gateMinKeep() for the measurement behind 3. */
export const GATE_DEFAULT_MIN_KEEP = 3;
/** Consecutive failures before the gate stands down. */
export const GATE_BREAKER_THRESHOLD = 3;
/** How long the gate stays down once the breaker opens. */
export const GATE_BREAKER_COOLDOWN_MS = 120_000;
/**
 * Above this many candidates the gate is skipped entirely.
 *
 * Not a performance guard — a CORRECTNESS one. The prompt enumerates every
 * candidate, so an unbounded list is an unbounded prompt on a context-limited
 * local model, and the failure mode of overflowing it is silent truncation of
 * the TAIL: the model then returns indices for a list it only partly saw, and
 * the unseen entries all read as "not kept". That would drop real memories while
 * looking like a confident verdict. Blocks this large do not occur in practice
 * (the exempt cap and score floor land well below it), so this is a backstop.
 */
export const GATE_MAX_CANDIDATES = 40;

/**
 * Is the gate armed? Read per call rather than cached at module load, so the
 * config-watcher can flip it without a restart, and so tests can exercise both
 * states without reaching into module internals.
 */
export function isInjectionGateEnabled(): boolean {
  return (process.env.MEMORY_INJECT_GATE ?? '').trim().toLowerCase() === 'true';
}

/** The self-hosted model id serving the gate. Unset = gate cannot run. */
export function gateModel(): string | undefined {
  return process.env.MEMORY_INJECT_GATE_MODEL?.trim() || undefined;
}

export function gateTimeoutMs(): number {
  const raw = parseInt(process.env.MEMORY_INJECT_GATE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : GATE_DEFAULT_TIMEOUT_MS;
}

/**
 * Minimum survivors the gate may leave. Generalises the rank-1 floor from 1 to N.
 *
 * MEASURED, and the reason it is not 1. On a hand-labelled set the gate scored
 * perfectly — 6/6 must-keep retained, 13/13 should-drop removed, including all
 * four stale "Bumblebee 3060" PROPOSAL rows while keeping the correction that
 * had been losing to them in live retrieval. But those labels were written after
 * reading the gate's own output, so a HELD-OUT set was run with labels written
 * first, and it exposed real over-aggression: retention varied from 14/20 down
 * to 4/20, and the 4/20 case ("ssh into bumblebee and check llama swap") dropped
 * `Bumblebee llama-swap capacity caveat` — a row whose title is almost the query.
 *
 * BE PRECISE ABOUT WHAT THIS FIXES, because the obvious claim is wrong. The
 * floor does NOT repair the 4-of-20 case — 4 already exceeds 3, so that verdict
 * passes through untouched, genuine loss included. What it bounds is the
 * UNOBSERVED tail: rank 1 alone makes 1-of-20 a legal verdict, and a single
 * confidently-wrong parse or a terse model could produce it. So this is a
 * backstop against a failure that has not happened, not a correction for the one
 * that did.
 *
 * The observed over-aggression is therefore a KNOWN, UNFIXED limitation, and it
 * is why the gate ships disarmed: retention measured 20%-70% across queries,
 * with at least one drop a human would call a mistake. Raising this floor does
 * not make the gate smarter, it makes it do less — the honest remedies are a
 * better prompt or a larger model, both of which need their own measurement.
 */
export function gateMinKeep(): number {
  const raw = parseInt(process.env.MEMORY_INJECT_GATE_MIN_KEEP ?? '', 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : GATE_DEFAULT_MIN_KEEP;
}

// ── Circuit breaker state ───────────────────────────────────────────────────
let consecutiveFailures = 0;
let breakerOpenUntil    = 0;

/** Test seam. Also called by resetClient-style teardown paths. */
export function resetGateCircuit(): void {
  consecutiveFailures = 0;
  breakerOpenUntil    = 0;
}

export function isGateCircuitOpen(now: number = Date.now()): boolean {
  return now < breakerOpenUntil;
}

/**
 * Record an outcome. A success closes the breaker immediately rather than
 * decrementing: the failure mode being guarded is a saturated GPU seat, and one
 * clean completion is direct evidence the seat is free again. Decaying slowly
 * would keep the gate down while the backend was demonstrably healthy.
 */
export function recordGateOutcome(ok: boolean, now: number = Date.now()): void {
  if (ok) { resetGateCircuit(); return; }
  consecutiveFailures += 1;
  if (consecutiveFailures >= GATE_BREAKER_THRESHOLD) {
    breakerOpenUntil = now + GATE_BREAKER_COOLDOWN_MS;
    logger.warn('memory: injection gate breaker opened', {
      consecutiveFailures, cooldownMs: GATE_BREAKER_COOLDOWN_MS,
    });
  }
}

export const GATE_SYSTEM_PROMPT = [
  'You filter recalled memories for relevance to a user\'s current message.',
  'You are given the user message and a numbered list of stored memories.',
  'Return ONLY the numbers of memories that would genuinely help answer or act on THIS message.',
  'Drop memories about unrelated topics, and drop near-duplicates of a memory you already kept.',
  'A memory is relevant if it shares the subject, the system, or the task — not merely a word.',
  'Respond with JSON only, in the form {"keep":[1,3]}. Keep nothing by writing {"keep":[]}.',
  'Do not explain. Do not add any other field.',
].join('\n');

/**
 * Build the user half of the gate prompt.
 *
 * Numbering is 1-BASED in the prompt and converted on parse. Models are
 * markedly more reliable enumerating from 1, and the conversion is a single
 * place to get wrong rather than a convention spread across the prompt.
 *
 * Summaries are truncated to the SAME 160 chars the injected block itself uses,
 * deliberately: the gate must judge the text the agent will actually be shown,
 * not a longer version of it. Judging on more context than the consumer gets
 * would let the gate keep a row whose visible summary says nothing useful.
 */
export function buildGatePrompt(query: string, items: GateCandidate[]): string {
  const lines = items.map((h, i) =>
    `${i + 1}. [${h.type}] ${h.title} — ${(h.summary || '').slice(0, 160)}`);
  return `User message:\n${query}\n\nStored memories:\n${lines.join('\n')}`;
}

/**
 * Parse the verdict into zero-based indices, or null meaning FAIL OPEN.
 *
 * The null/[] distinction is the most important thing in this file. `null` means
 * "the gate produced nothing usable, keep everything"; `[]` means "the model
 * read the list and judged none of it relevant". Collapsing them would make a
 * broken gate silently empty the memory block, which is indistinguishable from
 * a working gate on an off-topic query.
 *
 * Unparseable, wrong-shaped, and wholly out-of-range verdicts are all null. A
 * verdict with SOME valid indices keeps those and ignores the rest — a model
 * emitting one stray number should not discard an otherwise good answer.
 */
export function parseGateVerdict(raw: string, n: number): number[] | null {
  if (!raw || n <= 0) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, ''));
  } catch {
    // Second chance: a bare array, or an object buried in prose. Cheap, and the
    // alternative is failing open on output that plainly carried a verdict.
    const m = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (!m) return null;
    try { obj = JSON.parse(m[0]); } catch { return null; }
  }
  const arr = Array.isArray(obj)
    ? obj
    : (obj && typeof obj === 'object' && Array.isArray((obj as { keep?: unknown }).keep))
      ? (obj as { keep: unknown[] }).keep
      : null;
  if (!arr) return null;

  const out = new Set<number>();
  let sawAnyNumber = false;
  for (const v of arr) {
    const k = typeof v === 'number' ? v : typeof v === 'string' ? parseInt(v, 10) : NaN;
    if (!Number.isFinite(k)) continue;
    sawAnyNumber = true;
    const idx = k - 1;
    if (idx >= 0 && idx < n) out.add(idx);
  }
  // An array of numbers that are ALL out of range is a model that misunderstood
  // the list, not a judgement that nothing is relevant — fail open. An empty
  // array is a real verdict and is returned as such.
  if (sawAnyNumber && out.size === 0) return null;
  return [...out].sort((a, b) => a - b);
}

/**
 * Apply a verdict, enforcing the rank-1 floor.
 *
 * `items` must be in retrieval rank order; index 0 is survivor rank 1. See
 * safety property 2.
 */
export function applyGateVerdict<T>(
  items: T[],
  keep: number[] | null,
  minKeep: number = gateMinKeep(),
): T[] {
  if (keep === null) return items;
  const set = new Set(keep);
  // Rank 1 unconditionally, THEN top up to the floor. Two guarantees, not one,
  // and the first was briefly dropped during development on the theory that a
  // score-derived row should not be immortal in the block — the gate exists
  // precisely because score cannot tell a stale proposal from a current fact.
  // Measured before deciding: across 6 queries the gate chose to keep rank 1
  // every single time (6/6), so the protection costs nothing observable here
  // while still bounding the one case it guards. Restored on that evidence,
  // not on preference.
  set.add(0);
  // Top up from rank order, which makes the floor ADDITIVE: the model's own
  // picks are never displaced, only supplemented with the best-ranked rows it
  // declined. Filling from the tail would let the floor inject the weakest
  // candidates in the block.
  //
  // No `Math.max(1, minKeep)` here, deliberately. It was present and a negative
  // control proved it DEAD: `set.add(0)` above already guarantees a non-empty
  // result, so a zero or negative floor cannot empty the block no matter what
  // this loop does. A clamp that cannot change an outcome reads like it is
  // carrying the non-empty guarantee when the line above is.
  for (let i = 0; i < items.length && set.size < minKeep; i++) set.add(i);
  return items.filter((_, i) => set.has(i));
}

/**
 * Run the gate. Returns a filtered copy of `items`, or `items` itself on any
 * failure. NEVER throws, and never returns an empty array when `items` was
 * non-empty (the rank-1 floor guarantees it).
 */
export async function gateInjectionCandidates<T extends GateCandidate>(
  query: string,
  items: T[],
): Promise<{ kept: T[]; ran: boolean; reason?: string }> {
  if (!isInjectionGateEnabled())    return { kept: items, ran: false, reason: 'disabled' };
  if (items.length < 2)             return { kept: items, ran: false, reason: 'too-few' };
  if (items.length > GATE_MAX_CANDIDATES)
    return { kept: items, ran: false, reason: 'too-many' };
  if (!query.trim())                return { kept: items, ran: false, reason: 'no-query' };
  const model = gateModel();
  if (!model)                       return { kept: items, ran: false, reason: 'no-model' };
  if (isGateCircuitOpen())          return { kept: items, ran: false, reason: 'breaker-open' };

  const timeoutMs = gateTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  try {
    // Promise.race, not an abort signal, and the asymmetry is deliberate: the
    // origin keeps working either way (see safety property 4), so cancelling
    // buys nothing the breaker does not already handle, while a race keeps the
    // bound honest even if the SDK swallows the signal.
    const call = bgChatCompletion({
      max_tokens:      200,
      temperature:     0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: GATE_SYSTEM_PROMPT },
        { role: 'user',   content: buildGatePrompt(query, items) },
      ],
    } as Parameters<typeof bgChatCompletion>[0], {
      label: 'memory-inject-gate',
      preferLocal: true,
      localModel: model,
      // NO fallbackToRemote, on purpose. This runs during prompt build on every
      // turn; degrading to a metered cloud call would put a paid network hop on
      // the user's critical path to decide what to DELETE. Failing open costs a
      // few extra memory lines, which is strictly the cheaper error.
      fallbackToRemote: false,
      suppressReasoning: true,
    });
    const raced = await Promise.race([
      call,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (raced === null) {
      recordGateOutcome(false);
      logger.warn('memory: injection gate timed out — injecting unfiltered', { timeoutMs, model });
      return { kept: items, ran: false, reason: 'timeout' };
    }
    const raw = raced.choices?.[0]?.message?.content ?? '';
    const verdict = parseGateVerdict(raw, items.length);
    if (verdict === null) {
      // Unusable OUTPUT from a healthy call. Not a breaker event: the backend
      // answered promptly, so standing the gate down would mistake a prompt or
      // parsing problem for an overloaded GPU and suppress the fix's own signal.
      recordGateOutcome(true);
      logger.warn('memory: injection gate verdict unusable — injecting unfiltered', {
        model, rawPreview: raw.slice(0, 120),
      });
      return { kept: items, ran: false, reason: 'unparseable' };
    }
    recordGateOutcome(true);
    return { kept: applyGateVerdict(items, verdict), ran: true };
  } catch (err) {
    recordGateOutcome(false);
    logger.warn('memory: injection gate failed — injecting unfiltered', {
      model, error: (err as Error)?.message ?? String(err),
    });
    return { kept: items, ran: false, reason: 'error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

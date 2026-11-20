// ── Kev-4B as a margin-gated SECOND OPINION on extracted memory type ────────
//
// WHY THIS EXISTS. The extractor's `type` answer arrives with no confidence
// attached. `normalizeExtractedType` can tell that an answer is off-contract,
// but nothing can tell that an on-contract answer was a GUESS. Two of the five
// offered types are decay-exempt, so a guessed `procedural` is a permanent row
// and the only extraction mistake this system cannot heal automatically.
//
// Kev-4B returns a probability vector, so it can say "I am not sure" in a way
// the extractor structurally cannot. That — not raw accuracy — is what this buys.
//
// MEASURED 2026-11-19 against the live /kev/ pool (22 fixtures x 3 trials):
//   exact type match                 90% / 92% (two fixture sets)
//   stability across trials          22/22 identical
//   false promotion to exempt        0/66
//   margin >= 0.5  -> correct         5/5
//   margin <  0.5  -> correct         6/7   (the single miss sat at margin 0.008)
//   latency                          0.65 s median
// So the existing cross-validated margin gate yields full precision on roughly
// 40% of cases and a clean abstain on the rest.
//
// THE FIXTURES AND LABELS WERE WRITTEN BY THE SAME AGENT. 22 is a small set and
// that is grading your own homework, so the design does NOT rely on the accuracy
// figure being right. It relies on the DIRECTION being safe — see the invariant
// below, which holds even if every number above is optimistic.
//
// ── THE INVARIANT: KEV MAY ONLY ACCELERATE DECAY ────────────────────────────
//
// Among the five offered types there are three permanence tiers:
//     full   (14-day half-life)   episodic, insight
//     slow   (90-day half-life)   semantic
//     exempt (never decays)       procedural, preference
//
// A change is APPLIED only when it moves the claim to a tier that decays at
// least as fast. `insight -> semantic` is REFUSED even though both are ordinary
// types, because it is a 14-day to 90-day retention increase. `procedural ->
// episodic` is applied, because that is the harm this whole line of work exists
// to fix.
//
// This asymmetry is the same one local-extract-clamp.ts documents and for the
// same reason: under-retention is recoverable (the user restates, the dream
// cycle re-promotes repeated episodes) while over-retention required a
// hand-written backfill and a human decision to clean up ten rows. A
// second-opinion model that can only reduce permanence cannot create the failure
// class it was built to reduce, no matter how badly it is calibrated.
//
// ── THE INVARIANT IS LOCAL, AND THAT IS A REAL LIMIT ────────────────────────
//
// Review finding (Rossweisse, 2026-11-19), and it qualifies the paragraph above
// rather than agreeing with it. The 25-pair proof covers THIS function. It does
// not cover the system: dream-cycle.ts promotes episodic -> procedural at three
// same-signature occurrences, that path is default-on, and it does not tag or
// check provenance. So a row this classifier demotes can be silently
// re-promoted to the immortal tier by repetition alone, and no amount of
// calibration here prevents it.
//
// That path is currently dormant (`memoriesPromoted` is zero across all nine
// logged runs), which is why this ships rather than being blocked on it. But it
// means the honest claim is "this cannot itself mint a permanent row", NOT "a
// demotion is durable". Arming is gated on resolving that interaction — see the
// flags below, which are off.
//
// SHADOW BY DEFAULT, TWO FLAGS. MEMORY_KEV_TYPE_ENABLED=true starts asking and
// logging; MEMORY_KEV_TYPE_ARMED=true starts applying. Enabling alone changes no
// stored row, so the corpus comparison can be gathered on live traffic before
// anything mutates — which is the step the self-authored labels above make
// mandatory.

import { decayClassFor, type DecayClass } from './memory-scorer';
import { askChoice, optionsTokenCost, KEV4B_MAX_OPTIONS_TOKENS, isKev4bEnabled } from '../system/kev4b-client';
import { logger } from '../utils/logger';
// TYPE-ONLY import, deliberately — the same constraint local-extract-clamp.ts
// and incomplete-turn.ts document. memory-extractor imports THIS module, so a
// value import closes a require cycle whose symptom is `Cannot access 'X' before
// initialization` at module load. `tsc --noEmit` reports that as clean, so it
// would have typechecked perfectly and taken memory extraction down at boot.
import type { ExtractedMemoryType } from './memory-extractor';

/**
 * The option menu. One line per type, mutually exclusive.
 *
 * The KEYS are literals here rather than derived from EXTRACTED_MEMORY_TYPES
 * because that would be the value import the cycle above forbids. That makes
 * this a second copy of a value, so the key set is asserted equal to the
 * extractor's union by a test in a third module that can import both at runtime.
 *
 * The three-way review the cognition worker asks ("correct / should-decay /
 * should-be-procedural") is NOT used: those options overlap, so a row that is
 * already procedural AND a genuine standing rule makes two of them true at once.
 * Fed exactly that, the endpoint picked `should-be-procedural` at 0.74 — which in
 * armed mode writes MORE permanence into a system whose problem is permanence.
 * Mutually exclusive options are what makes the probability vector meaningful.
 */
export const KEV_TYPE_CRITERIA: Record<string, string> = {
  episodic:   'something that happened: an incident, a fix performed, an event, anything in past tense',
  semantic:   'a durable fact about the world or the system that is simply true',
  procedural: 'a standing rule or repeatable procedure you would follow again next week',
  preference: 'a durable stated preference of the user',
  insight:    'a conclusion or lesson drawn from evidence',
};

export const KEV_TYPE_INSTRUCTIONS = 'Pick the single best memory type for this claim.';

/**
 * Permanence rank. Higher = retained longer. Derived from `decayClassFor`, never
 * listed per-type, for the reason local-extract-clamp.ts gives: the scorer marks
 * five types exempt and three of them sit outside the extractor's union, so any
 * second copy of that list drifts toward missing a permanent one.
 */
const PERMANENCE_RANK: Record<DecayClass, number> = { full: 0, slow: 1, exempt: 2 };

export function permanenceRank(type: string): number {
  return PERMANENCE_RANK[decayClassFor(type)] ?? 0;
}

/** Enabled = ask and log. Still does not change any stored type on its own. */
export function isKevTypeEnabled(): boolean {
  return (process.env.MEMORY_KEV_TYPE_ENABLED ?? '').trim().toLowerCase() === 'true';
}

/**
 * Armed = actually apply an accelerating change. Read per call, not cached at
 * module load, so the config-watcher can arm and disarm without a restart.
 */
export function isKevTypeArmed(): boolean {
  return (process.env.MEMORY_KEV_TYPE_ARMED ?? '').trim().toLowerCase() === 'true';
}

// ── Test seam ────────────────────────────────────────────────────────────────
// Same shape as the cognition worker's `setCognitionWorkerDeps`. Needed because
// the safety property worth proving is exhaustive — that NO (from, to) pair can
// raise permanence — and that is 25 cases against a shared single-GPU box. A
// live-endpoint-only suite would be slow, contended, and would conflate "the
// invariant holds" with "the box answered the way I hoped today".

export interface KevTypeDeps {
  askChoice?: typeof askChoice;
}

const deps: KevTypeDeps = {};
export function setKevTypeDeps(d: KevTypeDeps): void { Object.assign(deps, d); }
export function clearKevTypeDeps(): void {
  for (const k of Object.keys(deps)) delete (deps as Record<string, unknown>)[k];
}

export type KevTypeOutcome =
  | 'disabled'       // flag off, or Kev itself not configured
  | 'no-opinion'     // askChoice returned null: over budget, transport failure, malformed
  | 'indecisive'     // answered, but margin below the cross-validated gate
  | 'off-menu'       // answered a string outside the extractor's union
  | 'agree'          // same type the extractor chose
  | 'would-promote'  // decisive disagreement, but it would RAISE permanence — refused
  | 'shadow'         // decisive accelerating change, not applied because not armed
  | 'applied';       // decisive accelerating change, applied

export interface KevTypeVerdict {
  /** The type to use. Equals the extractor's type unless outcome is 'applied'. */
  type: ExtractedMemoryType;
  outcome: KevTypeOutcome;
  /** Kev's pick, when it answered at all. */
  kevChoice?: string;
  margin?: number;
  decisive?: boolean;
  /**
   * Whether an applied/shadowed change actually reduces retention
   * ('accelerated') or merely moves within the same decay tier ('lateral').
   *
   * Returned rather than only logged: a negative control proved that a
   * log-only field carries no assertable claim, so "always report accelerated"
   * was a mutation no test could catch — which is exactly how an inflated
   * impact number reaches a decision. Absent unless a disagreement was decisive.
   */
  effect?: 'accelerated' | 'lateral';
}

/**
 * Build the `state` string Kev judges.
 *
 * Title + summary ONLY, and never `content`. This is a budget constraint, not a
 * style choice: `optionsTokenCost` counts the state against
 * KEV4B_MAX_OPTIONS_TOKENS (360), and askChoice returns null — silently, as a
 * debug log — for anything over. Measured 2026-11-19 with the real cost
 * function: the rubric alone is 107 tokens, title(120)+summary(600) lands at 287
 * with 73 to spare, and passing `content` (4000 chars) costs 607 and would
 * disable the lane for EVERY call while looking perfectly healthy.
 *
 * That is the exact failure kev4b-client.ts warns about in `optionsTokenCost`'s
 * own docstring, so the fit is re-checked here against the real function and the
 * summary trimmed if a future cap raise would push it over. Trimming loses a
 * little evidence; silently never firing loses the whole feature.
 */
export function buildTypeState(
  title: string,
  summary: string,
  // Injectable ONLY so the trim path is reachable from a test. With the
  // production rubric the 600-char slice below already guarantees a fit (287 of
  // 360 tokens), so a trim loop keyed on the summary alone would be unreachable
  // dead code — a negative control proved exactly that, firing no test at all.
  // The real way this budget gets breached is the RUBRIC growing: a sixth type,
  // or a wordier description, raises the 107-token floor for every call at once.
  // So the guard is parameterised on the thing that can actually move.
  criteria: Record<string, string> = KEV_TYPE_CRITERIA,
): string {
  const t = String(title ?? '').slice(0, 120);
  let s = String(summary ?? '').slice(0, 600);
  const fits = (state: string) =>
    optionsTokenCost(state, KEV_TYPE_INSTRUCTIONS, criteria) <= KEV4B_MAX_OPTIONS_TOKENS;

  let state = `${t}\n${s}`;
  while (s.length > 0 && !fits(state)) {
    s = s.slice(0, Math.floor(s.length / 2));
    state = `${t}\n${s}`;
  }
  // Last resort: the rubric alone is over budget, so no summary can save it.
  // Trim the title too rather than hand askChoice a payload it will silently
  // reject — a dead lane is harder to notice than a terse one.
  let title2 = t;
  while (title2.length > 0 && !fits(state)) {
    title2 = title2.slice(0, Math.floor(title2.length / 2));
    state = `${title2}\n${s}`;
  }
  return state;
}

/**
 * Ask Kev for a second opinion on an extracted memory's type.
 *
 * NEVER throws and never returns a type the caller did not already have, unless
 * the outcome is 'applied'. Every failure mode — disabled, unreachable, over
 * budget, indecisive, off-menu, or permanence-raising — returns the extractor's
 * own type untouched.
 */
export async function classifyMemoryType(
  extractorType: ExtractedMemoryType,
  title: string,
  summary: string,
  meta: { agent_id?: string | null } = {},
): Promise<KevTypeVerdict> {
  if (!isKevTypeEnabled() || !isKev4bEnabled()) {
    return { type: extractorType, outcome: 'disabled' };
  }

  const state = buildTypeState(title, summary);
  const ask = deps.askChoice ?? askChoice;

  // The reason class is captured rather than discarded. Review finding
  // (Shinobu, 2026-11-19): every failure mode — timeout, HTTP error, malformed
  // body, over-budget — collapsed into the same silent null as "Kev agreed",
  // and askChoice's own per-skip logs are at debug, which is off in production.
  // So the stated plan of "read the disagreement rate off live traffic before
  // arming" did not work as written: a dead lane and unanimous agreement were
  // indistinguishable. That is the measurement-theater failure this codebase
  // keeps paying for, so the reason is logged at INFO here.
  let skipReason: string | undefined;
  let skipDetail: Record<string, unknown> | undefined;
  const answer = await ask(state, KEV_TYPE_INSTRUCTIONS, KEV_TYPE_CRITERIA, {
    label:  'memtype',
    onSkip: (reason, detail) => { skipReason = reason; skipDetail = detail; },
  });
  if (!answer) {
    logger.info('kev-memtype: no opinion', {
      reason: skipReason ?? 'unknown', ...(skipDetail ?? {}),
      type: extractorType, agent_id: meta.agent_id ?? undefined,
    });
    return { type: extractorType, outcome: 'no-opinion' };
  }

  const base = { kevChoice: answer.choice, margin: answer.margin, decisive: answer.decisive };

  // `decisive` is computed inside askChoice from the top-two MARGIN. Not
  // re-derived here, and deliberately NOT read off the endpoint's `confidence`
  // field: that figure is top minus the MEAN of the rest, which overstates
  // separation exactly when the runner-up is concentrated — the case that
  // matters. kev4b-client.ts carries the cross-validation for that choice.
  if (!answer.decisive) {
    logger.info('kev-memtype: indecisive, deferring to the extractor', {
      kevChoice: answer.choice, type: extractorType,
      margin: Number(answer.margin.toFixed(4)), agent_id: meta.agent_id ?? undefined,
    });
    return { type: extractorType, outcome: 'indecisive', ...base };
  }

  // askChoice already refuses an off-menu pick, so this cannot normally fire.
  // It is here because the unvalidated-cast bug this whole module descends from
  // was exactly an assumption that an upstream validator had already run.
  if (!Object.prototype.hasOwnProperty.call(KEV_TYPE_CRITERIA, answer.choice)) {
    return { type: extractorType, outcome: 'off-menu', ...base };
  }
  const kevType = answer.choice as ExtractedMemoryType;

  if (kevType === extractorType) {
    // Logged, not silent. Without an `agree` count there is no denominator, so
    // a disagreement rate cannot be computed and a lane that is answering
    // "agree" unanimously looks exactly like a lane that is not answering.
    logger.info('kev-memtype: agrees with the extractor', {
      type: extractorType, margin: Number(answer.margin.toFixed(4)),
      agent_id: meta.agent_id ?? undefined,
    });
    return { type: extractorType, outcome: 'agree', ...base };
  }

  // THE INVARIANT. Refuse anything that retains the claim longer.
  if (permanenceRank(kevType) > permanenceRank(extractorType)) {
    logger.info('kev-memtype: refused a permanence-raising change', {
      from: extractorType, to: kevType, margin: Number(answer.margin.toFixed(4)),
      title: String(title ?? '').slice(0, 80), agent_id: meta.agent_id ?? undefined,
    });
    return { type: extractorType, outcome: 'would-promote', ...base };
  }

  // 'accelerated' vs 'lateral' is recorded honestly rather than calling every
  // applied change an acceleration. Review finding (Shinobu, 2026-11-19): a
  // same-tier swap — procedural -> preference, or episodic -> insight — changes
  // retention by exactly nothing, and logging it as "accelerated decay" would
  // inflate the apparent impact of this feature in the one place anyone would
  // look to judge whether it was worth arming.
  const effect = permanenceRank(kevType) < permanenceRank(extractorType) ? 'accelerated' : 'lateral';
  const detail = {
    from: extractorType, to: kevType, effect,
    margin: Number(answer.margin.toFixed(4)),
    title: String(title ?? '').slice(0, 80), agent_id: meta.agent_id ?? undefined,
  };

  if (!isKevTypeArmed()) {
    // The shadow corpus. Logged at info with both types so the disagreement rate
    // can be read off live traffic before anything is armed.
    logger.info('kev-memtype: shadow disagreement (not applied)', detail);
    return { type: extractorType, outcome: 'shadow', effect, ...base };
  }

  logger.info('kev-memtype: applied a decisive disagreement', detail);
  return { type: kevType, outcome: 'applied', effect, ...base };
}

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
// ── WHY THIS ASKS A BINARY AND NOT "WHICH OF THE FIVE TYPES" ────────────────
//
// The first cut of this module offered Kev the extractor's whole five-type union
// and gated the answer on KEV4B_MARGIN_GATE (0.5). Measured against 40 real
// `memory_index` rows it produced ZERO actionable disagreements: 31 indecisive, 9
// decisive, and all 9 decisive ones were AGREEMENTS. Median margin 0.264.
//
// That is structural, not bad luck. `margin` is top minus runner-up, so on a
// 5-way menu clearing 0.5 needs the winner above ~0.6 with the runner-up under
// ~0.1 — which only happens when the claim is unambiguous, and unambiguous
// claims are exactly the ones the extractor already types correctly. The gate
// therefore SELECTS FOR AGREEMENT: it is anti-correlated with the value of a
// second opinion. Armed at 0.5 the five-way lane would have logged confident
// verdicts forever and changed nothing. (It also retires the 22-fixture accuracy
// figures this file used to quote: those were self-authored, were flagged as
// such in this very comment, and did not survive contact with real rows.)
//
// On a BINARY the same 0.5 gate means the winner must hold >= 0.75 of the mass —
// a sane bar that is actually reachable. And the binary asks the only question
// whose answer can produce an irreversible mistake: is this claim a standing rule
// (keep it permanent) or a record of a past event (let it decay)?
//
// MEASURED 2026-11-19, live /kev/ pool, 48 real rows drawn from memory_index —
// production data rather than fixtures, labelled by the rows' own stored types:
//   median margin, 30 procedural rows   5-way 0.157  ->  binary 0.593
//   decisive at the 0.5 gate            5-way 3/30   ->  binary 18/30
//   decisive DEMOTE, 30 procedural      1  ("Merge approved with strict gating",
//                                          margin 0.805 — one of the three
//                                          narration rows logged as immortal)
//   decisive KEEP, 30 procedural        17, none of them a misread rule
//   control: 10 episodic rows           9/10 decisive, 9/9 said past_event
//   control: 8 preference rows          3/8 decisive, 3/3 said standing_rule
//   decisive answers judged WRONG       0 of 30
//   latency                             0.37-0.60 s
//
// SO EXPECT A LOW-FIRING, HIGH-PRECISION GATE: roughly 1 in 30 procedural writes,
// about one row a day at current extraction volume. Worth having — the last
// cleanup of this exact failure was a hand-written backfill over ten rows and a
// human decision — but nobody should read it as a sweep.
//
// The design still does not rest on those numbers. It rests on the invariant.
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

export const KEV_STANDING_RULE = 'standing_rule';
export const KEV_PAST_EVENT = 'past_event';

/**
 * The option menu: two mutually exclusive options, so the probability vector has
 * something to separate.
 *
 * Mutual exclusivity is the point. The three-way review the cognition worker asks
 * ("correct / should-decay / should-be-procedural") OVERLAPS: a row that is
 * already procedural AND a genuine standing rule makes two options true at once.
 * Fed exactly that, the endpoint picked `should-be-procedural` at 0.74 — which in
 * armed mode writes MORE permanence into a system whose problem is permanence.
 *
 * The wording of `past_event` is deliberately wider than "an incident": the
 * production failure shape is narration in the agent's own voice — "the agent
 * conditionally approved the merge", "an exhaustive test confirmed" — which is a
 * report, not a rule, and was being typed `procedural` and thereby made immortal.
 */
export const KEV_PERMANENCE_CRITERIA: Record<string, string> = {
  [KEV_STANDING_RULE]: 'a standing rule, repeatable procedure, or durable preference you would follow again next week',
  [KEV_PAST_EVENT]:    'a record of something that already happened, or a one-off observation about a specific past situation',
};

export const KEV_PERMANENCE_INSTRUCTIONS = 'Is this claim a standing rule, or a record of a past event?';

/**
 * Where a decisive `past_event` sends the claim.
 *
 * `episodic` rather than `insight` even though some demoted rows read as
 * conclusions, because the two share the `full` decay class — so the choice
 * between them changes retention by exactly nothing and is not worth a second
 * GPU call on a shared box. This gate's job is retention, not taxonomy. The
 * accepted cost is that a demoted insight carries a slightly wrong label; the
 * benefit is that it stops being permanent.
 *
 * Asserted at runtime-import by the test module to be a member of the
 * extractor's union AND in the fastest-decaying class — the drift guard that
 * used to pin the five-key menu, retargeted at the one literal that remains.
 */
export const KEV_DEMOTION_TARGET = 'episodic' as ExtractedMemoryType;

/**
 * LANE-LOCAL separation floor, STRICTLY TIGHTER than KEV4B_MARGIN_GATE (0.5).
 *
 * WHY A SECOND GATE INSTEAD OF RAISING THE SHARED ONE. KEV4B_MARGIN_GATE is
 * shared with router.ts's agent/route selection and retry-vs-escalate, both
 * cross-validated at 100% AT 0.5. Raising it to fix this lane would re-tune two
 * validated lanes to fix a third, so this one narrows locally instead: a verdict
 * must clear the shared floor (`answer.decisive`) AND this one.
 *
 * ── WHY 0.5 WAS NOT ENOUGH, MEASURED 2026-11-23 ─────────────────────────────
 *
 * The binary redesign fixed the five-way lane's "selects for agreement" defect
 * (median margin 0.157 -> 0.593, decisive 3/30 -> 18/30) and the comment above
 * predicted a low-firing HIGH-PRECISION gate. The first half held. The second
 * did not, and only an independently-labelled set could show it.
 *
 * 14 distinct rows drawn from this lane's own live `shadow disagreement` log
 * lines (11/19-11/23) were labelled BLIND and INDEPENDENTLY by two agents other
 * than Oracle — the arming precondition in .env, exercised rather than assumed.
 * Kev's verdict and each labeller's answers were withheld from the other.
 *
 *   inter-annotator agreement        12/14 (86%)  -> the task IS labellable;
 *                                                   "the rows are ambiguous"
 *                                                   was tested and is FALSE
 *   Kev precision vs labeller A      7/14  (50%)
 *   Kev precision vs labeller B      9/14  (64%)
 *   Kev precision vs 12-row consensus 7/12 (58%)
 *
 * On a BINARY, 58% is barely above chance — and these are the DECISIVE verdicts,
 * the exact ones armed mode would apply. Arming at 0.5 would have stripped
 * permanence from roughly two in five genuine standing rules. For comparison,
 * Oracle's own non-blind read of the same 14 rows was 11/14; the independent
 * labels are the only reason that was caught, which is the whole point of the
 * precondition.
 *
 * ── WHY 0.75 SPECIFICALLY ───────────────────────────────────────────────────
 *
 * The errors are not scattered — they sit in a band just above 0.5, and the
 * consensus split cleanly on this set:
 *
 *   consensus-R rows Kev wrongly called past_event
 *     0.557  "Merge approval with logging and arm gates"
 *     0.5595 "Humanize tone rules and avoid instructor patterns"
 *     0.5631 "User prefers rambling philosophical discussions"
 *     0.5922 "Erina prefers mechanical fixes over voice changes"
 *     0.7481 "Fix lexical matcher scoring to include overlap"   <- highest error
 *   consensus-E rows Kev correctly called past_event
 *     0.7761 "Internal qbittorrent DNS via Technitium and NetBird"
 *     0.791  "Deploy VoidAI Sonar-Pro to Novel and Manga Sanctuaries"
 *     0.7967 "Fix lexical matcher with stopwords and overlap scoring"
 *     0.8077 "Fix proxy rotation using httpx in containers"
 *
 * 0.75 sits in the gap: it admits 4/4 correct and 0/5 errors on this set. It
 * also drops three correct-but-low verdicts (0.5347, 0.5984, 0.6274), which is
 * the intended trade — a missed demotion costs permanence this lane was already
 * failing to remove, while a wrong one destroys a rule the user has to restate.
 *
 * ── THIS NUMBER IS NOT YET ARMING EVIDENCE ──────────────────────────────────
 *
 * n=14 with five consensus-R rows, and a threshold that separates PERFECTLY on
 * the set it was chosen from is the textbook shape of an overfit. 0.75 is
 * therefore a SHADOW-TIGHTENING, not a clearance: it stops the lane logging
 * verdicts that are known-unsafe to apply, so the shadow corpus that accumulates
 * from here is one whose precision can honestly be re-measured. Arming still
 * needs (a) sustained precision on 0.75-filtered verdicts against labels authored
 * by someone other than Oracle, on rows NOT in this 14, and (b) the dream-cycle
 * re-promotion interaction resolved — unchanged, see .env.
 *
 * The error band also has a visible shape worth a future look: every wrong
 * verdict carries rule-language in the TITLE ("prefers", "tone rules", "approval
 * with ... gates", "the correct procedure is") over an event-shaped summary,
 * while every correct one is "Fix/Deploy X" narration throughout. That points
 * upstream at the extractor writing a rule-shaped title over an episodic
 * summary, which no threshold here can fix. Logged, not acted on.
 */
export const KEV_MEMTYPE_MARGIN_GATE = 0.75;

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

/**
 * Is this type in the never-decays tier — i.e. is a mistake here permanent?
 *
 * Derived from `decayClassFor` rather than compared against a literal
 * ['procedural','preference'], for the reason given above PERMANENCE_RANK: the
 * scorer marks five types exempt and three sit outside the extractor's union, so
 * every hand-written copy of that list drifts toward missing a permanent one.
 */
export function isExemptTier(type: string): boolean {
  return decayClassFor(type) === 'exempt';
}

/**
 * The invariant, as a pure predicate so it can be proven over the WHOLE domain.
 *
 * Exported and exhaustively tested across all 25 (from, to) pairs rather than
 * only exercised through `classifyMemoryType`, because production now passes a
 * single fixed target — so the guard in the flow below is a backstop that cannot
 * fire today, and a guard whose claim is never asserted is the kind that quietly
 * stops being true. The predicate is where the claim lives; the call site is
 * where it is enforced.
 */
export function wouldRaisePermanence(from: string, to: string): boolean {
  return permanenceRank(to) > permanenceRank(from);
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
  | 'not-exempt'     // extractor type already decays — nothing to accelerate, no call made
  | 'no-opinion'     // askChoice returned null: over budget, transport failure, malformed
  | 'indecisive'     // answered, but margin below the cross-validated gate
  | 'off-menu'       // answered a string outside the two-option menu
  | 'agree'          // decisive: it IS a standing rule, keep the exempt type
  | 'would-promote'  // decisive disagreement, but it would RAISE permanence — refused
  | 'shadow'         // decisive accelerating change, not applied because not armed
  | 'applied';       // decisive accelerating change, applied

export interface KevTypeVerdict {
  /** The type to use. Equals the extractor's type unless outcome is 'applied'. */
  type: ExtractedMemoryType;
  outcome: KevTypeOutcome;
  /**
   * Kev's pick, when it answered at all: KEV_STANDING_RULE or KEV_PAST_EVENT.
   * NOT a memory type — the menu is a permanence judgement, and the type that
   * follows from `past_event` is KEV_DEMOTION_TARGET.
   */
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
  criteria: Record<string, string> = KEV_PERMANENCE_CRITERIA,
): string {
  const t = String(title ?? '').slice(0, 120);
  let s = String(summary ?? '').slice(0, 600);
  const fits = (state: string) =>
    optionsTokenCost(state, KEV_PERMANENCE_INSTRUCTIONS, criteria) <= KEV4B_MAX_OPTIONS_TOKENS;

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

  // Only exempt-tier claims are asked about. Not an optimisation — a scope
  // decision, and it is the honest one: the binary question was measured on
  // exempt rows, and the irreversible failure class is exactly "a decaying claim
  // was typed permanent". A `semantic` row over-typed from `insight` costs 90
  // days instead of 14, which the dream cycle and a user restatement both heal.
  //
  // It also means the GPU is not asked about the ~60% of writes where the answer
  // could not change anything, which on a single-seat shared box is the
  // difference between this lane being free and it contending with the
  // injection gate.
  if (!isExemptTier(extractorType)) {
    return { type: extractorType, outcome: 'not-exempt' };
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
  const answer = await ask(state, KEV_PERMANENCE_INSTRUCTIONS, KEV_PERMANENCE_CRITERIA, {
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
  //
  // BOTH floors must clear: the shared one via `answer.decisive`, and this
  // lane's tighter KEV_MEMTYPE_MARGIN_GATE. The shared check is kept rather
  // than subsumed by the larger number so that a future change to
  // KEV4B_MARGIN_GATE cannot silently LOOSEN this lane — the effective gate is
  // the max of the two by construction, not by whichever constant happens to
  // be bigger today.
  //
  // `gate` is logged on every deferral. Without it the indecisive lines are
  // unattributable: a verdict at 0.61 reads identically whether it missed the
  // shared floor or this one, and the shadow corpus that arming depends on
  // would be impossible to re-segment if the number moves again.
  const belowLocalGate = answer.margin < KEV_MEMTYPE_MARGIN_GATE;
  if (!answer.decisive || belowLocalGate) {
    logger.info('kev-memtype: indecisive, deferring to the extractor', {
      kevChoice: answer.choice, type: extractorType,
      margin: Number(answer.margin.toFixed(4)),
      gate: KEV_MEMTYPE_MARGIN_GATE,
      // Which floor rejected it. 'lane' means it cleared the shared 0.5 and
      // would have been APPLIED under the pre-2026-11-23 gate — i.e. exactly
      // the population the independent labelling found to be ~58% precise.
      rejectedBy: !answer.decisive ? 'shared' : 'lane',
      agent_id: meta.agent_id ?? undefined,
    });
    return { type: extractorType, outcome: 'indecisive', ...base };
  }

  // askChoice already refuses an off-menu pick, so this cannot normally fire.
  // It is here because the unvalidated-cast bug this whole module descends from
  // was exactly an assumption that an upstream validator had already run.
  if (!Object.prototype.hasOwnProperty.call(KEV_PERMANENCE_CRITERIA, answer.choice)) {
    return { type: extractorType, outcome: 'off-menu', ...base };
  }

  if (answer.choice === KEV_STANDING_RULE) {
    // Logged, not silent. Without an `agree` count there is no denominator, so
    // a disagreement rate cannot be computed and a lane that is answering
    // "agree" unanimously looks exactly like a lane that is not answering.
    logger.info('kev-memtype: agrees the claim is a standing rule', {
      type: extractorType, margin: Number(answer.margin.toFixed(4)),
      agent_id: meta.agent_id ?? undefined,
    });
    return { type: extractorType, outcome: 'agree', ...base };
  }

  const kevType = KEV_DEMOTION_TARGET;

  // THE INVARIANT, enforced. With a fixed `episodic` target reached only from the
  // exempt tier this cannot fire today — the early return above guarantees
  // rank(from)=2 and rank(episodic)=0. It stays because the whole design rests on
  // the claim, both of its operands are derived from `decayClassFor` rather than
  // written down here, and a future target change must hit a guard rather than a
  // code review. The claim itself is proven exhaustively over all 25 pairs
  // against `wouldRaisePermanence`, which is why that predicate is exported.
  if (wouldRaisePermanence(extractorType, kevType)) {
    logger.info('kev-memtype: refused a permanence-raising change', {
      from: extractorType, to: kevType, margin: Number(answer.margin.toFixed(4)),
      title: String(title ?? '').slice(0, 80), agent_id: meta.agent_id ?? undefined,
    });
    return { type: extractorType, outcome: 'would-promote', ...base };
  }

  // 'accelerated' vs 'lateral' is recorded honestly rather than calling every
  // applied change an acceleration. Review finding (Shinobu, 2026-11-19): a
  // same-tier swap changes retention by exactly nothing, and logging it as
  // "accelerated decay" would inflate the apparent impact of this feature in the
  // one place anyone would look to judge whether it was worth arming. Computed
  // rather than hardcoded to 'accelerated' for the same reason: that hardcode was
  // a mutation no test could catch. With today's exempt -> episodic path it
  // always resolves to 'accelerated', so a 'lateral' count of zero in the logs is
  // the expected reading, not a finding.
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

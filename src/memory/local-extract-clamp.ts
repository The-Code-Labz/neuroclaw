// ── Decay-exempt clamp for LOCALLY-SERVED extraction ────────────────────────
//
// WHY THIS EXISTS. Routing memory extraction to a self-hosted model changes the
// blast radius of a type error, not just its rate. Two of the five types the
// extractor's prompt offers are decay-EXEMPT in memory-scorer (`procedural`,
// `preference`) — a row typed either one NEVER ages out. Every other extraction
// mistake is self-healing: a wrong `insight` or `episodic` fades on the 14-day
// half-life and stops being retrieved. An over-promoted exempt row does not.
//
// MEASURED, AND WHY THE EVIDENCE IS MIXED ON PURPOSE. The 2026-11-18 benchmark
// over 23 hand-labelled transcripts reports qwen3.5-9b deterministically typing
// insight-shaped content as `procedural` (3/3). A later 6-fixture probe could
// NOT reproduce it (3/3 correct on a rich insight fixture). Both results are
// kept because they disagree, and the clamp is what makes the disagreement
// cheap: with it, the worst case of the pessimistic reading is a procedure that
// decays and gets re-extracted. Without it, the worst case is a permanent wrong
// fact — which is not hypothetical here. The RTX-3080 incident traces to exactly
// one such row: `procedural`, decay 1.000, asserting hardware specs that were
// wrong, quoted back near-verbatim by an agent weeks later while the correction
// (typed `semantic`, decaying) had already faded beneath it.
//
// DIRECTION OF FAILURE IS THE WHOLE DESIGN. Under-retention is recoverable — a
// genuine procedure or preference is restated by the user and re-extracted, and
// the dream cycle's own promotion path exists to re-promote repeated episodes.
// Over-retention is not recoverable by any automatic mechanism in this system;
// it required a hand-written backfill script and a human decision to clean up
// ten rows. So the clamp accepts a known, bounded loss to remove an unbounded one.
//
// NOT A PROMPT FIX, DELIBERATELY. Two previous attempts to steer extraction type
// selection through prompt text (D1 2026-10-xx, and the contingent-premise gate
// 2026-11-16) each measured ZERO behavioural delta — procedural share of daily
// writes moved 41% -> 39% across the first, and the second produced identical
// 3/3 output against unmodified HEAD. Prompt-level type guidance is not what
// controls this, so the bound is enforced in code at the write boundary.

import { decayClassFor } from './memory-scorer';
// TYPE-ONLY import of memory-extractor, deliberately — same constraint
// incomplete-turn.ts documents. memory-extractor imports THIS module, so a
// value import closes a require cycle and the extractor's exports are still
// uninitialised when this file's top level runs. That fails at MODULE LOAD with
// `Cannot access 'X' before initialization`, which `tsc --noEmit` reports as
// clean — it is a runtime initialisation order fault, not a type error. A value
// import here would therefore have typechecked perfectly and taken memory
// extraction down at boot. Type imports are erased, so they are cycle-safe.
import type { ExtractedMemoryType } from './memory-extractor';

/**
 * Where a clamped type lands.
 *
 * MUST equal the extractor's EXTRACTED_TYPE_FALLBACK, and is a LITERAL here
 * rather than a re-export only because of the cycle above. That makes this a
 * second copy of a value, which is a real (if small) drift risk — so the
 * equality is asserted by test, from a third module that can import both at
 * runtime without closing the cycle. Same trade incomplete-turn.ts makes with
 * INCOMPLETE_TURN_FALLBACK_TYPE.
 *
 * Both constants answer the same question — "this type cannot be trusted, where
 * is it safe to put it" — and the answer must be a 'full'-decay type, since the
 * failure being guarded is over-retention. Also asserted by test.
 */
export const LOCAL_CLAMP_TARGET: ExtractedMemoryType = 'insight' as ExtractedMemoryType;

/**
 * Did the LOCAL lane actually serve this call?
 *
 * Reads the provider's ECHOED model, not our requested one, because
 * `bgChatCompletion({ preferLocal, fallbackToRemote })` can silently fall
 * through to a remote lane on a local failure — by design, so that a GPU outage
 * never stops populating memory. That fall-through is invisible to the caller,
 * so requesting the local lane is NOT evidence it served the call. Clamping on
 * the request instead of the echo would keep penalising a remote-served response
 * (needless under-retention) through an entire local outage, and would look like
 * the clamp "working" the whole time.
 *
 * Substring rather than equality: LiteLLM echoes the alias it was given, but
 * proxies are entitled to decorate it (`bumblebee/qwen3.5-9b` has also been seen
 * exposed as `bumblebee-openai/...` on the same gateway). An exact match would
 * fail OPEN — the dangerous direction — the first time the proxy renamed a route.
 */
export function isLocallyServed(
  servedModel: unknown,
  requestedLocalModel: string | undefined,
): boolean {
  if (!requestedLocalModel) return false;
  if (typeof servedModel !== 'string' || !servedModel) return false;
  const served = servedModel.toLowerCase();
  const asked  = requestedLocalModel.toLowerCase();
  if (served === asked) return true;
  // Compare on the bare model id, so gateway prefixes on either side still match.
  const bare = (s: string) => s.slice(s.lastIndexOf('/') + 1);
  return !!bare(asked) && bare(served) === bare(asked);
}

export interface ClampResult {
  type:    ExtractedMemoryType;
  clamped: boolean;
  /** The original type, when clamped — for telemetry. Absent otherwise. */
  from?:   ExtractedMemoryType;
}

/**
 * Clamp a decay-exempt type down to a decaying one when the extraction was
 * served locally. No-op on every remote lane, and no-op for types that already
 * decay.
 *
 * The exempt set is DERIVED from `decayClassFor`, never listed here. A previous
 * version of this guard hardcoded `['procedural','preference']` — the two names
 * in the extractor's union — and missed that the scorer marks FIVE types exempt,
 * three of which (`procedure`, `user_model`, `agent`) sit outside that union and
 * are reachable because the model's answer is a free string. A missed exempt type
 * is permanent; an over-covered one merely decays. So the asymmetry decides where
 * the duplicate truth is allowed to live: nowhere.
 */
export function clampLocalExtractType(
  type: ExtractedMemoryType,
  servedModel: unknown,
  requestedLocalModel: string | undefined,
): ClampResult {
  if (!isLocallyServed(servedModel, requestedLocalModel)) return { type, clamped: false };
  if (decayClassFor(type) !== 'exempt') return { type, clamped: false };
  return { type: LOCAL_CLAMP_TARGET, clamped: true, from: type };
}

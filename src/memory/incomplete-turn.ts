// Incomplete-turn provenance for memory extraction.
//
// THE BUG THIS EXISTS FOR
// -----------------------
// Every bail path in the system (claude-cli give-up, openai-agents-backbone
// turn cap, codex hard timeout, antigravity no-reply, the run-delivery
// interrupt notice) deliberately COMPLETES the turn rather than throwing: it
// appends a report-back note to whatever narration already streamed and
// returns normally. That is the right call for delivery — an error surfaces in
// Discord as "stream closed without a response" and loses the agent's progress.
//
// But it means the turn is indistinguishable from a successful one by the time
// it reaches memory extraction. `gaveUp` is a local in the provider generator
// and never escapes it, so providerSyncTurn hands the extractor a full turn of
// confident mid-investigation narration with no signal that the work was
// abandoned. Measured on 79,451 live rows (2026-10-16): 49 memories carry
// unambiguous give-up language, and 32 of those are typed `procedural` —
// which is decay-EXEMPT (see decayClassFor), i.e. permanent. Examples:
//   "Handle file modification errors in NeuroClaw" (procedural, 0.65)
//     -> "...The agent stopped early to report this blocker."
//   "Fix SQLite table creation error" (procedural, 0.575)
//     -> "...The agent stopped to report this blocker."
// Those are not procedures. A procedure is something you would do again; an
// abandoned attempt is an event. They were minted immortal and retrieved with
// procedural authority, teaching agents nothing but that something once failed.
//
// WHY THE EXTRACTOR CANNOT SEE THIS ITSELF
// ----------------------------------------
// extract() prompts on `assistant_text.slice(0, 6000)`. The bail note is
// APPENDED, so on any turn longer than 6k chars the LLM never sees it at all —
// it reads pure narration and types it by shape. Action-shaped narration reads
// as a procedure. So this is structural, not a prompt-tuning problem: detection
// has to happen outside the prompt, over the WHOLE text.
//
// WHY A TEXT MARKER AND NOT RUNTIME STATE
// ---------------------------------------
// The session-archiver (Curator) re-extracts persisted transcripts on a nightly
// sweep, days after the run object is gone. Runtime state is unavailable there
// by construction, so the persisted text is the ONLY signal present on both
// write paths. That is also why the archiver must pass `turn_incomplete`
// explicitly: it splits a long assistant message into 6000-char windows, and
// the marker lives in the LAST one, so a window-local check goes blind on the
// rest. Measured over all 12,223 stored assistant messages (2026-10-16): 156
// are bail turns, 4 of those exceed one window, and across their 14 windows the
// marker is invisible in 10. Largest real bail turn: 37,628 chars.
//
// (An earlier draft of this comment claimed "18 of 19 windows on a 113KB turn".
// That 113KB message is a USER message — the user pasting an agent transcript
// for review — not an agent's own bail. Corrected after measuring by role.
// Which is also the reason detection must stay keyed on the emitted marker and
// not on the topic: a user quoting a bail, or an agent discussing one, is a
// COMPLETE exchange and must not be demoted. All 3 undetected assistant
// candidates are exactly that — agent prose about stopping, no system marker.)
//
// WHY DEMOTE AND NOT SUPPRESS
// ---------------------------
// A 45-minute turn that bailed can still contain real findings — observed in
// the same scan: "Shared Kestra flow pattern for multi-app Supabase" (0.805)
// is a genuine architectural fact extracted from a turn that gave up. Dropping
// the exchange would lose those. Demotion keeps them while bounding the damage:
// anything from an unfinished turn decays on the normal 'full' schedule and
// ages out on its own if it was junk, or gets re-stated from a completed turn
// if it mattered. Importance is deliberately NOT damped — that is a threshold
// decision and would need its own measurement.

import type { ExtractedMemory, ExtractedMemoryType } from './memory-extractor';
import { decayClassFor } from './memory-scorer';

/**
 * Literal prefixes the bail/abort paths emit. Anchored on the emoji because
 * that is the stable part across every provider's wording — the prose after it
 * is parameterised with model names and minute counts.
 *
 * Deliberately NOT a loose match on '⚠️ That ': an agent can legitimately begin
 * a sentence that way. Each interrupt notice is listed in full instead.
 *
 * Sources (verified 2026-10-16):
 *   providers/claude-cli.ts            give-up: failures | repeat | idle | soft-timeout, ctx overflow
 *   providers/codex-cli.ts             hard timeout
 *   providers/claude-interactive.ts    no reply within N min
 *   agent/openai-agents-backbone.ts    failed-tool bail, runtime budget, turn ceiling, stall
 *   agent/alfred.ts                    antigravity no-reply, failed-turn notice
 *   system/run-delivery.ts             interrupt notice (+ discord-placeholder-monitor mirror)
 */
export const INCOMPLETE_TURN_MARKERS: readonly string[] = [
  '🛑 **Stopping',                            // Stopping early / Stopping — <reason>
  '🛑 **Stopped',                             // Stopped — exceeded its runtime budget
  '🛑 **No reply',                            // claude-interactive / antigravity
  '⚠️ That request got interrupted',
  '⚠️ That one got interrupted',
  '⚠️ That turn failed',
];

/**
 * Did this assistant turn end in a bail/abort rather than a real answer?
 *
 * MUST be given the WHOLE assistant message. The marker is appended, so a
 * truncated or windowed slice will report false on content that is in fact
 * incomplete — the exact failure mode this guard exists to prevent.
 */
export function isIncompleteTurnText(text?: string | null): boolean {
  if (!text) return false;
  return INCOMPLETE_TURN_MARKERS.some(m => text.includes(m));
}

/**
 * Is this type immortal? DERIVED from the scorer, never hardcoded here.
 *
 * I first wrote this as the literal ['procedural', 'preference'] — the two
 * types named in ExtractedMemoryType's union — and that was wrong. The scorer
 * classifies FIVE types as 'exempt': procedural, procedure, preference,
 * user_model, agent. And `extract()` does not validate the model's answer; it
 * casts `(parsed.type ?? 'episodic') as ExtractedMemoryType`, so a type outside
 * the union reaches the store verbatim. The live corpus proves both leak:
 * the 2026-10-16 scan found a `procedure` row and `user_model` rows carrying
 * give-up language.
 *
 * Deriving costs nothing and the asymmetry is brutal — a type this guard misses
 * is permanent, while one it over-covers merely decays on schedule. So ask the
 * single source of truth rather than maintaining a second copy of it.
 */
function isPermanentType(type: string): boolean {
  return decayClassFor(type) === 'exempt';
}

/** Where a demoted memory lands. 'full' decay — an abandoned attempt is an event. */
export const INCOMPLETE_TURN_FALLBACK_TYPE: ExtractedMemoryType = 'episodic' as ExtractedMemoryType;

/** Provenance tag, so these stay auditable (and cleanable) after the fact. */
export const INCOMPLETE_TURN_TAG = 'incomplete-turn';

/**
 * Bound what a memory extracted from an unfinished turn is allowed to become.
 *
 * Returns the memory unchanged when the turn was complete, or when its type is
 * already a decaying one — demotion only ever REMOVES immortality, it never
 * rewrites a judgement the extractor was entitled to make.
 *
 * The tag is PREPENDED before the 10-tag cap is reapplied, so provenance
 * survives a memory that already filled its tag budget; losing the model's
 * 10th topical tag is a cheaper trade than losing the reason this row decays.
 */
export function demoteIncompleteTurnMemory(
  memory: ExtractedMemory,
  incomplete: boolean,
): { memory: ExtractedMemory; demoted: boolean } {
  if (!incomplete) return { memory, demoted: false };

  const tags = [INCOMPLETE_TURN_TAG, ...memory.tags.filter(t => t !== INCOMPLETE_TURN_TAG)].slice(0, 10);
  const needsDemotion = isPermanentType(memory.type);

  return {
    memory: {
      ...memory,
      type: needsDemotion ? INCOMPLETE_TURN_FALLBACK_TYPE : memory.type,
      tags,
    },
    demoted: needsDemotion,
  };
}

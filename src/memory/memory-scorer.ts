// Pure scoring helpers used by the extractor and pipeline.
// Stateful evolution (decay scheduler, dedup, promotion to semantic/procedural)
// lands in P2d.

export function clamp01(x: number): number {
  if (Number.isNaN(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

/**
 * Combine the five signals from the extractor's importance components into a
 * single 0–1 score. Weighted sum so any one signal can't tip the balance alone.
 */
export interface ImportanceComponents {
  relevance?:        number;   // 0–1
  recurrence?:       number;   // 0–1 (caller boosts this when same-title-and-type already exists)
  usefulness?:       number;   // 0–1
  user_emphasis?:    number;   // 0–1 (boost when user explicitly says "remember this")
  correction_weight?: number;  // 0–1 (boost when assistant fixed a prior mistake)
}

export function combineImportance(c: ImportanceComponents): number {
  const r  = clamp01(c.relevance         ?? 0.5);
  const re = clamp01(c.recurrence        ?? 0);
  const u  = clamp01(c.usefulness        ?? 0.5);
  const e  = clamp01(c.user_emphasis     ?? 0);
  const co = clamp01(c.correction_weight ?? 0);
  // Weights sum to 1.0
  return clamp01(r * 0.30 + u * 0.30 + re * 0.15 + e * 0.15 + co * 0.10);
}

/**
 * Initial salience for a freshly extracted memory. Starts at importance, with a
 * small recency floor so brand-new memories aren't ranked below stale 0.3s.
 */
export function initialSalience(importance: number): number {
  return clamp01(Math.max(importance * 0.9, 0.4));
}

/**
 * ── Decay classes (A.S.A.G.I gate M2) ──────────────────────────────────────
 * Decay is NOT uniform across memory types. `memory-tools.ts` and
 * `prompt-builder.ts` explicitly instruct agents to "prefer reusing existing
 * procedures over re-deriving them" — so applying an episodic half-life to a
 * still-correct procedure would silently decay it into invisibility and force
 * agents to re-derive exactly what they were told to reuse. That is a quieter
 * regression traded for the one we are fixing.
 *
 * Tiers, derived from the measured live corpus (75k rows) and a live retrieval
 * repro of the reported symptom:
 *   exempt — time-invariant: how-to knowledge and stated preferences.
 *   slow   — knowledge that ages but is not event-bound. Measured: `semantic`
 *            is ~40% of retrieved hits and includes provably-stale tech facts
 *            (e.g. "Claude Sonnet 4.6 Context Window Size" — the fleet is on
 *            Sonnet 5). Exempting it would leave the reported symptom's own
 *            hit class ("LightLLM ... Routing Power") at full strength.
 *   full   — event-shaped, time-varying. Also the default for UNKNOWN types:
 *            the failure we are fixing is over-retention, so an unrecognised
 *            type must fail toward decay, not toward immortality.
 */
export type DecayClass = 'full' | 'slow' | 'exempt';

export const FULL_HALF_LIFE_DAYS = 14;
export const SLOW_HALF_LIFE_DAYS = 90;

const DECAY_CLASS_BY_TYPE: Readonly<Record<string, DecayClass>> = {
  // time-invariant
  procedural:      'exempt',
  procedure:       'exempt',
  preference:      'exempt',
  user_model:      'exempt',   // titles are [preference]/[goal] — preference-class
  agent:           'exempt',
  // ages, but not event-bound
  semantic:        'slow',
  project:         'slow',
  // event-shaped
  episodic:        'full',
  working:         'full',
  session_summary: 'full',
  insight:         'full',
  plan:            'full',
};

export function decayClassFor(type?: string | null): DecayClass {
  if (!type) return 'full';
  return DECAY_CLASS_BY_TYPE[type] ?? 'full';
}

/** Half-life in days, or null when the type is exempt from decay entirely. */
export function halfLifeDaysFor(type?: string | null): number | null {
  switch (decayClassFor(type)) {
    case 'exempt': return null;
    case 'slow':   return SLOW_HALF_LIFE_DAYS;
    default:       return FULL_HALF_LIFE_DAYS;
  }
}

// Observability: an unparseable created_at means we cannot determine age and
// decay falls back to 1.0 — which is EXACTLY the silent failure this change
// exists to fix (match_memories omitted created_at, so every row scored as
// brand new). Returning 1 is the safe direction, but it must never be silent
// again: `src/diagnostics/memory-check.ts` asserts on this counter (WARN) so a
// silent D1a regression is detectable. Note it is per-process and monotonic —
// it is a smoke-test signal, not a live gauge.
let _unresolvedAgeCount = 0;
export function getUnresolvedAgeCount(): number { return _unresolvedAgeCount; }
export function resetUnresolvedAgeCount(): void { _unresolvedAgeCount = 0; }

/**
 * Time-decay multiplier applied at retrieval time.
 *
 * Anchored on `created_at` ONLY (gate D2). It deliberately does NOT consider
 * `last_accessed`: `memory-retriever.ts` touches every returned hit, and that
 * retrieval is AUTOMATIC on every turn (preinject). So a `last_accessed` bump
 * is not evidence of usefulness — it only means the row was once semantically
 * near something. Anchoring on it made retrieval re-animate what it should
 * bury, so anything retrieved once stopped ageing and became immortal.
 *
 * A memory's age is a property of the memory. It must not be mutable by the
 * act of reading it.
 */
export function timeDecayMultiplier(createdAtIso: string | null, type?: string | null): number {
  const halfLife = halfLifeDaysFor(type);
  if (halfLife === null) return 1;                     // time-invariant type
  const ref = new Date(createdAtIso ?? '').getTime();
  if (!Number.isFinite(ref)) { _unresolvedAgeCount++; return 1; }
  const ageDays = (Date.now() - ref) / 86_400_000;
  if (ageDays <= 0) return 1;
  return Math.pow(0.5, ageDays / halfLife);
}

/**
 * Effective rank score combining stored salience/importance with decay.
 *
 * Decay is applied to BOTH terms (gate D6). Previously only `salience` decayed,
 * so `importance * 0.4` was time-invariant and a 3-month-old importance=0.9
 * memory kept 0.36 of its score forever even once decay worked.
 *
 * `last_accessed` is accepted for call-site compatibility and deliberately
 * ignored — see timeDecayMultiplier.
 */
export function rankScore(opts: {
  salience:       number;
  importance:     number;
  created_at:     string;
  last_accessed?: string | null;
  type?:          string | null;
}): number {
  const decay = timeDecayMultiplier(opts.created_at, opts.type);
  return clamp01(opts.salience * 0.6 * decay + opts.importance * 0.4 * decay);
}

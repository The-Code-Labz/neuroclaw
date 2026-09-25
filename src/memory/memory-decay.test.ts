/**
 * Guard: memory retrieval must actually apply time decay, must not let reading
 * a memory make it immortal, and must not decay time-invariant knowledge.
 *
 * Why this exists — three independent defects combined to remove time from
 * ranking entirely, so months-old memories competed with today's on pure
 * cosine. Symptom: agents attaching to conversations from weeks/months ago
 * (an agent discussing local LLMs pivoted to LiteRouter, a topic from a
 * different conversation months prior).
 *
 *   1. `match_memories` omitted `created_at` → toRow yielded '' → new Date('')
 *      is NaN → timeDecayMultiplier returned 1.0. (D1a)
 *   2. Decay was anchored on `last_accessed`, which `retrieve()` bumps on EVERY
 *      hit — and retrieval is automatic every turn. So anything retrieved once
 *      stopped ageing. Retrieval re-animated what it should bury. (D2)
 *   3. `importance * 0.4` was never decayed, so an old high-importance memory
 *      kept 0.36 of its score forever even once decay worked. (D6)
 *
 * These are silent-underspecification bugs: a test asserting "rankScore returns
 * a number" passes in the broken state. Every assertion below is therefore
 * written against the SPECIFIC broken behaviour, so it fails on the pre-fix
 * tree and passes after.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  rankScore, timeDecayMultiplier, decayClassFor, halfLifeDaysFor,
  getUnresolvedAgeCount, resetUnresolvedAgeCount,
  FULL_HALF_LIFE_DAYS, SLOW_HALF_LIFE_DAYS,
} from './memory-scorer';
import { affinityMultiplier, AGENT_AFFINITY_BOOST, SESSION_AFFINITY_BOOST } from './memory-retriever';

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

// ── D2: reading a memory must not make it immortal ───────────────────────────
test('D2: a stale memory touched today still decays (re-animation loop is dead)', () => {
  // PRE-FIX: decay anchored on `last_accessed ?? created_at`. retrieve() bumps
  // last_accessed on every hit, so this 90-day-old row scored as brand new.
  const score = rankScore({
    salience: 0.7, importance: 0.7,
    created_at: daysAgo(90),
    last_accessed: new Date().toISOString(),   // touched by automatic preinject
    type: 'episodic',
  });
  // decay at 90d/14d half-life ≈ 0.0116 → score ≈ 0.0116
  assert.ok(score < 0.10,
    `a 90-day-old episodic memory touched today must still decay, got ${score.toFixed(4)}`);
});

test('D2: last_accessed cannot raise the score of an old memory', () => {
  const common = { salience: 0.8, importance: 0.8, created_at: daysAgo(120), type: 'episodic' as const };
  const untouched = rankScore({ ...common, last_accessed: null });
  const touched   = rankScore({ ...common, last_accessed: new Date().toISOString() });
  assert.equal(touched, untouched,
    'last_accessed must have zero effect on rank — it is bumped by automatic retrieval');
});

// ── D6: importance must decay too ────────────────────────────────────────────
test('D6: importance decays — an ancient high-importance memory does not keep 0.36 forever', () => {
  // PRE-FIX: salience*0.6*decay + importance*0.4 → importance term time-invariant,
  // so this floored at 0.9*0.4 = 0.36 no matter how old.
  const score = rankScore({
    salience: 0.9, importance: 0.9,
    created_at: daysAgo(365), last_accessed: null, type: 'episodic',
  });
  assert.ok(score < 0.05,
    `a 1-year-old episodic memory must not retain an undecayed importance floor, got ${score.toFixed(4)}`);
});

// ── M2: decay must be type-aware ─────────────────────────────────────────────
test('M2: procedural knowledge is exempt — a year-old procedure keeps full weight', () => {
  // The system explicitly tells agents to "prefer reusing existing procedures
  // over re-deriving them". Decaying a still-correct procedure into invisibility
  // would be a quieter regression traded for the one being fixed.
  const score = rankScore({
    salience: 0.8, importance: 0.8,
    created_at: daysAgo(365), last_accessed: null, type: 'procedural',
  });
  assert.ok(score > 0.7,
    `procedural memory must not decay, got ${score.toFixed(4)}`);
  assert.equal(halfLifeDaysFor('procedural'), null);
  assert.equal(decayClassFor('procedure'), 'exempt');
  assert.equal(decayClassFor('preference'), 'exempt');
});

test('M2: semantic decays SLOWLY, not exempt and not at episodic speed', () => {
  // Measured: `semantic` is ~40% of retrieved hits and includes provably-stale
  // tech facts, so exempting it would leave the reported symptom's own hit class
  // at full strength. But it is not event-bound, so 14d is too aggressive.
  assert.equal(decayClassFor('semantic'), 'slow');
  assert.equal(halfLifeDaysFor('semantic'), SLOW_HALF_LIFE_DAYS);
  const atHalfLife = timeDecayMultiplier(daysAgo(SLOW_HALF_LIFE_DAYS), 'semantic');
  assert.ok(Math.abs(atHalfLife - 0.5) < 0.02,
    `semantic must be at ~0.5 after one 90d half-life, got ${atHalfLife.toFixed(4)}`);
  // and strictly slower than episodic at the same age
  const ep = timeDecayMultiplier(daysAgo(SLOW_HALF_LIFE_DAYS), 'episodic');
  assert.ok(atHalfLife > ep * 10, 'semantic must decay far slower than episodic');
});

test('M2: an UNKNOWN type fails toward decay, not toward immortality', () => {
  // The failure being fixed is over-retention, so an unrecognised type must
  // decay rather than silently become permanent.
  assert.equal(decayClassFor('some_future_type'), 'full');
  assert.equal(halfLifeDaysFor('some_future_type'), FULL_HALF_LIFE_DAYS);
  assert.equal(decayClassFor(null), 'full');
});

// ── D1a observability: an unresolved age must never be silent again ──────────
test('D1a: an unparseable created_at is counted, not silently treated as fresh', () => {
  resetUnresolvedAgeCount();
  const before = getUnresolvedAgeCount();
  const d = timeDecayMultiplier('', 'episodic');          // the exact pre-fix state
  assert.equal(d, 1, 'unknown age still falls back to 1.0 (safe direction)');
  assert.equal(getUnresolvedAgeCount(), before + 1,
    'but it MUST increment the counter so a D1a regression is detectable');
  // exempt types short-circuit before the parse and must not pollute the counter
  const c = getUnresolvedAgeCount();
  timeDecayMultiplier('', 'procedural');
  assert.equal(getUnresolvedAgeCount(), c, 'exempt types must not count as unresolved');
});

// ── D3: soft affinity, never a hard filter ───────────────────────────────────
test('D3: same-agent memories are boosted but foreign ones are NOT excluded', () => {
  const foreign = { agent_id: 'other', session_id: 'other-sess' };
  const own     = { agent_id: 'me',    session_id: 'my-sess' };
  const opts    = { agentId: 'me', sessionId: 'my-sess' };

  assert.equal(affinityMultiplier(foreign, opts), 1,
    'a foreign memory must be unpenalised — hard filtering would break shared procedures');
  assert.ok(affinityMultiplier(own, opts) > 1, 'own memory must be boosted');
  assert.equal(affinityMultiplier(own, opts), 1 + AGENT_AFFINITY_BOOST + SESSION_AFFINITY_BOOST);
  assert.equal(affinityMultiplier(own, undefined), 1, 'no scoping opts → no boost');
});

// ── fresh vs stale separation (the actual symptom) ───────────────────────────
test('symptom: a fresh memory outranks an equally-similar 90-day-old one', () => {
  const fresh = rankScore({ salience: 0.7, importance: 0.7, created_at: daysAgo(1),  last_accessed: null, type: 'insight' });
  const stale = rankScore({ salience: 0.7, importance: 0.7, created_at: daysAgo(90), last_accessed: null, type: 'insight' });
  assert.ok(fresh - stale > 0.5,
    `fresh must clearly outrank stale, got fresh=${fresh.toFixed(3)} stale=${stale.toFixed(3)}`);
});

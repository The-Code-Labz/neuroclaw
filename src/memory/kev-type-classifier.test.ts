// Tests for the Kev-4B memory-permanence second opinion.
//
// The load-bearing test here is #4: whatever the endpoint answers, the stored
// type's permanence can never EXCEED the extractor's. It is proven twice — once
// exhaustively over all 25 (from, to) pairs against the exported
// `wouldRaisePermanence` predicate, and once behaviourally over the full 5x2
// domain the production flow can actually reach. Accuracy figures live in the
// module header and were measured on real rows, but the design does not rest on
// them; it rests on that invariant.
//
// This file also owns the drift guard (#1). It used to pin KEV_PERMANENCE_CRITERIA's
// keys to the extractor's type union, because the menu WAS a copy of that union.
// The menu is now a two-option permanence judgement, so the only remaining
// literal that must track the extractor is KEV_DEMOTION_TARGET — and that is
// what #1 now pins. The keys cannot be derived inside the classifier without
// closing a require cycle, so this third module, which can import both at
// runtime, asserts it instead.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  KEV_PERMANENCE_CRITERIA, KEV_PERMANENCE_INSTRUCTIONS, KEV_STANDING_RULE, KEV_PAST_EVENT,
  KEV_DEMOTION_TARGET, KEV_MEMTYPE_MARGIN_GATE,
  buildTypeState, permanenceRank, isExemptTier, wouldRaisePermanence,
  classifyMemoryType, isKevTypeEnabled, isKevTypeArmed,
  setKevTypeDeps, clearKevTypeDeps,
} from './kev-type-classifier';
import { EXTRACTED_MEMORY_TYPES, type ExtractedMemoryType } from './memory-extractor';
import { decayClassFor } from './memory-scorer';
import { optionsTokenCost, KEV4B_MAX_OPTIONS_TOKENS, KEV4B_MARGIN_GATE, computeMargin } from '../system/kev4b-client';

const TYPES = EXTRACTED_MEMORY_TYPES as readonly ExtractedMemoryType[];
const ANSWERS = [KEV_STANDING_RULE, KEV_PAST_EVENT] as const;

/** A fake askChoice that always answers `choice` with a given margin. */
function fakeAsk(choice: string, margin: number) {
  return async () => ({
    choice,
    probabilities: { [choice]: 0.5 + margin / 2, other: 0.5 - margin / 2 },
    margin,
    reportedConfidence: margin,
    decisive: margin >= KEV4B_MARGIN_GATE,
  });
}

/** Run with env flags forced, then restore exactly. */
async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { prev[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]!; }
  try { return await fn(); } finally {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]!;
    }
  }
}

const ON = { MEMORY_KEV_TYPE_ENABLED: 'true', KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:8190/kev' };
const SRC = readFileSync(join(__dirname, 'kev-type-classifier.ts'), 'utf8');

// ── 1. Drift guard: the demotion target must be a real, fast-decaying type ──

test('1. KEV_DEMOTION_TARGET is in the extractor union and in the fastest-decaying class', () => {
  assert.ok((TYPES as readonly string[]).includes(KEV_DEMOTION_TARGET),
    `demotion target "${KEV_DEMOTION_TARGET}" is not an extractor type — the store would ` +
    `receive an off-contract type, which is the unvalidated-cast bug this module descends from`);
  assert.equal(decayClassFor(KEV_DEMOTION_TARGET), 'full',
    `demotion target "${KEV_DEMOTION_TARGET}" is not in the fastest decay class — a "demotion" ` +
    `that lands in slow or exempt is not a demotion`);
  assert.equal(isExemptTier(KEV_DEMOTION_TARGET), false,
    'the demotion target is decay-exempt: every applied change would be a no-op at best');
});

test('1b. the menu is exactly two options', () => {
  // Fewer than two and askChoice short-circuits ('too-few-options') — a lane
  // that looks enabled and never fires. MORE than two is the regression this
  // whole change exists to undo: margin is top-minus-runner-up, so widening the
  // menu drives the margin below the 0.5 gate and the feature silently reverts
  // to the zero-actionable-disagreement state measured on the 5-way version.
  assert.equal(Object.keys(KEV_PERMANENCE_CRITERIA).length, 2,
    'menu is no longer binary — see the margin-compression analysis in the module header');
  assert.deepEqual(Object.keys(KEV_PERMANENCE_CRITERIA).sort(), [...ANSWERS].sort());
});

test('2. every menu option has a non-empty, distinct rubric', () => {
  const vals = Object.values(KEV_PERMANENCE_CRITERIA);
  for (const v of vals) assert.ok(v.trim().length > 10, `rubric too thin: "${v}"`);
  assert.equal(new Set(vals).size, vals.length, 'two options share a rubric — the vector cannot separate them');
});

test('2b. a binary margin at the gate means the winner holds at least 0.75 of the mass', () => {
  // This is the arithmetic that makes the re-posing work, so it is pinned rather
  // than left as a claim in a comment. On two options margin = top - (1 - top),
  // so margin >= 0.5 <=> top >= 0.75. If KEV4B_MARGIN_GATE is ever retuned, this
  // test states what that does to the bar.
  const topAtGate = (KEV4B_MARGIN_GATE + 1) / 2;
  assert.equal(computeMargin({ a: topAtGate, b: 1 - topAtGate }), KEV4B_MARGIN_GATE);
  assert.ok((computeMargin({ a: topAtGate - 0.01, b: 1 - topAtGate + 0.01 }) ?? 1) < KEV4B_MARGIN_GATE,
    'just below the 0.75 split should NOT be decisive');
  assert.equal(topAtGate, 0.75, `gate ${KEV4B_MARGIN_GATE} now implies a ${topAtGate} bar, not 0.75`);
});

// ── 3. Budget: the lane must not be silently un-fireable ────────────────────

test('3. worst-case title+summary fits the askChoice token budget', () => {
  const state = buildTypeState('T'.repeat(120), 'S'.repeat(600));
  const cost = optionsTokenCost(state, KEV_PERMANENCE_INSTRUCTIONS, KEV_PERMANENCE_CRITERIA);
  assert.ok(cost <= KEV4B_MAX_OPTIONS_TOKENS,
    `cost ${cost} > budget ${KEV4B_MAX_OPTIONS_TOKENS}: askChoice would return null on EVERY call ` +
    `and the lane would look enabled while never firing`);
});

test('3b. a GROWN rubric still yields an in-budget state — the trim path fires', () => {
  const fat = { ...KEV_PERMANENCE_CRITERIA, extra: 'E'.repeat(600), extra2: 'F'.repeat(300) };
  const state = buildTypeState('T'.repeat(120), 'S'.repeat(600), fat);
  const cost = optionsTokenCost(state, KEV_PERMANENCE_INSTRUCTIONS, fat);
  assert.ok(cost <= KEV4B_MAX_OPTIONS_TOKENS,
    `trim failed: cost ${cost} > ${KEV4B_MAX_OPTIONS_TOKENS} — askChoice would return null on every call`);
  assert.ok(state.length < 721, 'nothing was trimmed, so the loop did not run');
});

test('3b-ii. a rubric that alone exceeds the budget trims the title too, not just the summary', () => {
  const absurd = { a: 'A'.repeat(4000), b: 'B'.repeat(4000) };
  const state = buildTypeState('T'.repeat(120), 'S'.repeat(600), absurd);
  assert.ok(state.length <= 2, `expected a fully-trimmed state, got ${state.length} chars`);
});

test('3b-iii. the production rubric needs no trimming at all', () => {
  const state = buildTypeState('T'.repeat(120), 'S'.repeat(600));
  assert.equal(state.length, 721, 'production path is trimming evidence it does not need to');
});

test('3c. buildTypeState never includes content, only title and summary', () => {
  const state = buildTypeState('the title', 'the summary');
  assert.equal(state, 'the title\nthe summary');
});

// ── 4. THE INVARIANT ────────────────────────────────────────────────────────

test('4. wouldRaisePermanence is correct on all 25 pairs, judged against half-lives', () => {
  // Independently derived rather than restating the implementation: the ordering
  // is read off the DECAY SEMANTICS (14 days / 90 days / never) instead of
  // re-deriving PERMANENCE_RANK, so a rank table that silently reorders itself
  // fails here instead of agreeing with itself.
  const HALF_LIFE_DAYS: Record<string, number> = { full: 14, slow: 90, exempt: Infinity };
  let raised = 0, same = 0;
  for (const from of TYPES) for (const to of TYPES) {
    const want = HALF_LIFE_DAYS[decayClassFor(to)] > HALF_LIFE_DAYS[decayClassFor(from)];
    assert.equal(wouldRaisePermanence(from, to), want,
      `${from}(${decayClassFor(from)}) -> ${to}(${decayClassFor(to)}): predicate disagrees with the half-lives`);
    if (want) raised++; else same++;
  }
  assert.ok(raised > 0 && same > 0, 'the 25-pair matrix did not exercise both outcomes');
});

test('4b. no (extractorType, answer) pair the flow can reach raises permanence — all 10 cases', async () => {
  let applied = 0, agreed = 0, notExempt = 0;
  for (const from of TYPES) {
    for (const ans of ANSWERS) {
      setKevTypeDeps({ askChoice: fakeAsk(ans, 0.9) as never });
      try {
        const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
          () => classifyMemoryType(from, 'title', 'summary'));
        assert.ok(permanenceRank(v.type) <= permanenceRank(from),
          `${from} + ${ans} -> ${v.type} RAISED permanence (outcome=${v.outcome})`);
        if (v.outcome === 'applied') { applied++; assert.equal(v.type, KEV_DEMOTION_TARGET); }
        if (v.outcome === 'agree') { agreed++; assert.equal(v.type, from); }
        if (v.outcome === 'not-exempt') { notExempt++; assert.equal(v.type, from); }
      } finally { clearKevTypeDeps(); }
    }
  }
  assert.ok(applied > 0, 'nothing was ever applied — the feature is inert, not safe');
  assert.ok(agreed > 0, 'no answer was ever treated as agreement');
  assert.ok(notExempt > 0, 'the not-exempt early return was never exercised');
});

test('5. permanence rank is derived from decayClassFor, not a second per-type list', () => {
  for (const a of TYPES) for (const b of TYPES) {
    const ca = decayClassFor(a), cb = decayClassFor(b);
    if (ca === cb) assert.equal(permanenceRank(a), permanenceRank(b), `${a}/${b} same class, different rank`);
    if (ca === 'exempt' && cb !== 'exempt') assert.ok(permanenceRank(a) > permanenceRank(b));
    if (ca === 'slow' && cb === 'full') assert.ok(permanenceRank(a) > permanenceRank(b));
  }
  assert.ok(permanenceRank('semantic') > permanenceRank('insight'),
    'insight -> semantic must count as a promotion: 14-day to 90-day half-life');
});

test('6. insight -> semantic is still a promotion, and insight is never touched at all', async () => {
  // The old suite proved this pair was REFUSED by the flow. It can no longer be
  // reached there — insight is not exempt, so the flow returns before asking —
  // so the claim is split in two rather than dropped: the predicate still knows
  // it is a promotion (that is the 14d -> 90d case nobody notices), and the flow
  // leaves a non-exempt type alone without consulting Kev at all.
  assert.equal(wouldRaisePermanence('insight', 'semantic'), true);
  let called = false;
  setKevTypeDeps({ askChoice: (async () => { called = true; return null; }) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('insight', 'title', 'summary'));
    assert.equal(v.outcome, 'not-exempt');
    assert.equal(v.type, 'insight');
  } finally { clearKevTypeDeps(); }
  assert.equal(called, false,
    'asked Kev about a type whose mistakes already decay — burns a shared-GPU slot for nothing');
});

test('6b. every non-exempt extractor type short-circuits without a call', async () => {
  for (const from of TYPES) {
    if (isExemptTier(from)) continue;
    let called = false;
    setKevTypeDeps({ askChoice: (async () => { called = true; return null; }) as never });
    try {
      const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
        () => classifyMemoryType(from, 't', 's'));
      assert.equal(v.outcome, 'not-exempt', `${from} was asked about`);
      assert.equal(called, false, `${from} reached the endpoint`);
    } finally { clearKevTypeDeps(); }
  }
});

// ── 7-11. Fail-open: every non-happy path returns the extractor's type ──────

test('7. disabled flag returns the extractor type untouched and never calls out', async () => {
  let called = false;
  setKevTypeDeps({ askChoice: (async () => { called = true; return null; }) as never });
  try {
    const v = await withEnv({ MEMORY_KEV_TYPE_ENABLED: undefined, KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:8190/kev' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'disabled');
    assert.equal(v.type, 'procedural');
    assert.equal(called, false, 'called the endpoint while disabled');
  } finally { clearKevTypeDeps(); }
});

test('7b. enabled but Kev itself unconfigured is still disabled (no default host)', async () => {
  setKevTypeDeps({ askChoice: fakeAsk(KEV_PAST_EVENT, 0.9) as never });
  try {
    const v = await withEnv({ MEMORY_KEV_TYPE_ENABLED: 'true', KEV4B_ENABLED: 'true', KEV4B_URL: '' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'disabled');
    assert.equal(v.type, 'procedural');
  } finally { clearKevTypeDeps(); }
});

test('8. no opinion (null) returns the extractor type', async () => {
  setKevTypeDeps({ askChoice: (async () => null) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'no-opinion');
    assert.equal(v.type, 'procedural');
  } finally { clearKevTypeDeps(); }
});

test('9. indecisive (margin below the gate) returns the extractor type', async () => {
  const below = KEV4B_MARGIN_GATE - 0.01;
  setKevTypeDeps({ askChoice: fakeAsk(KEV_PAST_EVENT, below) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'indecisive');
    assert.equal(v.type, 'procedural', 'applied a change the margin gate did not clear');
    assert.equal(v.margin, below);
  } finally { clearKevTypeDeps(); }
});

/**
 * The gate this lane actually enforces: the HIGHER of the shared floor and the
 * lane-local one. Computed, never written as a literal — the whole point of
 * keeping both checks is that the effective bar is the max of the two, so a
 * test that hardcoded 0.75 would stop testing the composition the moment
 * either constant moved.
 */
const EFFECTIVE_GATE = Math.max(KEV4B_MARGIN_GATE, KEV_MEMTYPE_MARGIN_GATE);

test('9b. exactly AT the effective gate is decisive, one step below is not', async () => {
  // Retargeted 2026-11-23 from KEV4B_MARGIN_GATE to the effective gate. This
  // test was CORRECT and failing: it pinned the shared 0.5 boundary, which this
  // lane no longer honours on its own. An off-by-one here either halves the
  // feature or re-admits the ~58%-precision band, so both sides are asserted.
  for (const [margin, want] of [[EFFECTIVE_GATE, 'applied'], [EFFECTIVE_GATE - 1e-6, 'indecisive']] as const) {
    setKevTypeDeps({ askChoice: fakeAsk(KEV_PAST_EVENT, margin) as never });
    try {
      const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
        () => classifyMemoryType('procedural', 't', 's'));
      assert.equal(v.outcome, want, `margin ${margin} should be ${want}`);
    } finally { clearKevTypeDeps(); }
  }
});

test('9c. the lane gate is STRICTLY TIGHTER than the shared one', () => {
  // Guards the reason this lane has its own constant at all. If someone
  // "simplifies" KEV_MEMTYPE_MARGIN_GATE back down to 0.5 — or below — the
  // tests above would all still pass while the lane silently returned to the
  // configuration the independent labelling measured at ~58% precision.
  assert.ok(KEV_MEMTYPE_MARGIN_GATE > KEV4B_MARGIN_GATE,
    `lane gate ${KEV_MEMTYPE_MARGIN_GATE} must exceed the shared floor ${KEV4B_MARGIN_GATE} — ` +
    'see the 2026-11-23 independent labelling in the module header');
  assert.ok(KEV_MEMTYPE_MARGIN_GATE <= 1, 'a gate above 1 can never be cleared — the lane would be dead');
});

test('9d. the 0.5-0.75 band measured at ~58% precision is REFUSED', async () => {
  // The regression guard proper, and the only test here keyed to real rows.
  // Every margin below is an actual logged `shadow disagreement` whose verdict
  // two independent labellers judged WRONG. Under the pre-2026-11-23 gate each
  // of these would have been APPLIED, stripping permanence from a genuine
  // standing rule. They must all defer now.
  const WRONG_VERDICT_MARGINS = [
    0.557,  // "Merge approval with logging and arm gates"
    0.5595, // "Humanize tone rules and avoid instructor patterns"
    0.5631, // "User prefers rambling philosophical discussions"
    0.5922, // "Erina prefers mechanical fixes over voice changes"
    0.7481, // "Fix lexical matcher scoring to include overlap"  <- highest error
  ];
  for (const margin of WRONG_VERDICT_MARGINS) {
    assert.ok(margin >= KEV4B_MARGIN_GATE,
      `fixture ${margin} is below the shared floor — it never reached this lane's gate, so it proves nothing`);
    setKevTypeDeps({ askChoice: fakeAsk(KEV_PAST_EVENT, margin) as never });
    try {
      const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
        () => classifyMemoryType('procedural', 't', 's'));
      assert.equal(v.outcome, 'indecisive',
        `margin ${margin} was applied — this is a verdict independent labellers judged WRONG`);
      assert.equal(v.type, 'procedural', 'permanence was stripped from a row labelled a standing rule');
    } finally { clearKevTypeDeps(); }
  }
});

test('9e. the correctly-judged high-margin verdicts still pass', async () => {
  // The other half of the trade. A threshold that refuses everything is not a
  // fix, it is a silent disable — this lane has already shipped one of those.
  // Every margin below is a logged verdict BOTH labellers judged correct, so the
  // gate must still admit them or the feature has no remaining function.
  const CORRECT_VERDICT_MARGINS = [
    0.7761, // "Internal qbittorrent DNS via Technitium and NetBird"
    0.791,  // "Deploy VoidAI Sonar-Pro to Novel and Manga Sanctuaries"
    0.7967, // "Fix lexical matcher with stopwords and overlap scoring"
    0.8077, // "Fix proxy rotation using httpx in containers"
  ];
  for (const margin of CORRECT_VERDICT_MARGINS) {
    setKevTypeDeps({ askChoice: fakeAsk(KEV_PAST_EVENT, margin) as never });
    try {
      const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
        () => classifyMemoryType('procedural', 't', 's'));
      assert.equal(v.outcome, 'applied',
        `margin ${margin} was refused — the gate is now so tight the lane does nothing`);
    } finally { clearKevTypeDeps(); }
  }
});

test('10. an off-menu choice is refused even though askChoice should have caught it', async () => {
  setKevTypeDeps({ askChoice: fakeAsk('user_model', 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'off-menu');
    assert.equal(v.type, 'procedural',
      'an off-menu answer reached the store — user_model is DECAY-EXEMPT, so this would mint a permanent row');
  } finally { clearKevTypeDeps(); }
});

test('11. standing_rule is reported as agreement, not applied as a change', async () => {
  setKevTypeDeps({ askChoice: fakeAsk(KEV_STANDING_RULE, 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'agree');
    assert.equal(v.type, 'procedural', 'a confirmed standing rule lost its permanence');
    assert.equal(v.effect, undefined, 'an agreement is not a change and must claim no effect');
  } finally { clearKevTypeDeps(); }
});

// ── 12-13. Shadow mode ───────────────────────────────────────────────────────

test('12. enabled but NOT armed observes without changing the type', async () => {
  setKevTypeDeps({ askChoice: fakeAsk(KEV_PAST_EVENT, 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: undefined },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'shadow');
    assert.equal(v.type, 'procedural', 'shadow mode mutated the stored type');
    assert.equal(v.kevChoice, KEV_PAST_EVENT, 'shadow mode must still record what Kev said');
    assert.ok((v.margin ?? 0) > 0, 'shadow mode must record the margin, or no threshold can be derived later');
  } finally { clearKevTypeDeps(); }
});

test('13. armed applies the narration demotion that motivated this work', async () => {
  // The real row, verbatim title, that scored past_event at margin 0.805 against
  // the live endpoint while being stored as `procedural` — i.e. immortal.
  setKevTypeDeps({ askChoice: fakeAsk(KEV_PAST_EVENT, 0.805) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural',
        'Merge approved with strict gating and logging requirements',
        'The agent conditionally approved the merge of commit 90d775d0.'));
    assert.equal(v.outcome, 'applied');
    assert.equal(v.type, KEV_DEMOTION_TARGET);
    assert.equal(decayClassFor(v.type), 'full', 'the applied type must actually decay');
    assert.equal(v.effect, 'accelerated', 'a genuine exempt -> full demotion must report as accelerated');
  } finally { clearKevTypeDeps(); }
});

test('14. flags are read per call, so the config-watcher can arm without a restart', async () => {
  await withEnv({ MEMORY_KEV_TYPE_ENABLED: undefined, MEMORY_KEV_TYPE_ARMED: undefined }, async () => {
    assert.equal(isKevTypeEnabled(), false);
    assert.equal(isKevTypeArmed(), false);
    process.env.MEMORY_KEV_TYPE_ENABLED = 'true';
    process.env.MEMORY_KEV_TYPE_ARMED = 'true';
    assert.equal(isKevTypeEnabled(), true, 'flag cached at module load — watcher could not arm it');
    assert.equal(isKevTypeArmed(), true);
    process.env.MEMORY_KEV_TYPE_ENABLED = 'TRUE ';
    assert.equal(isKevTypeEnabled(), true, 'case/whitespace should not silently disable the lane');
    process.env.MEMORY_KEV_TYPE_ARMED = '1';
    assert.equal(isKevTypeArmed(), false, 'only the literal "true" may arm a mutating path');
  });
});

// ── 16-19. Observability: a dead lane must be distinguishable from agreement ─

test('16. askChoice reports a REASON CLASS on every skip path', async () => {
  const { askChoice } = await import('../system/kev4b-client');
  const seen: string[] = [];
  const onSkip = (r: string) => { seen.push(r); };

  await withEnv({ KEV4B_ENABLED: 'false', KEV4B_URL: 'http://127.0.0.1:8190/kev' },
    () => askChoice('s', 'i', KEV_PERMANENCE_CRITERIA, { onSkip }));
  await withEnv({ KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:8190/kev' },
    () => askChoice('s', 'i', { only: 'one option' }, { onSkip }));
  await withEnv({ KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:8190/kev' },
    () => askChoice('X'.repeat(8000), 'i', KEV_PERMANENCE_CRITERIA, { onSkip }));
  await withEnv({ KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:1/nope', KEV4B_TIMEOUT_MS: '2000' },
    () => askChoice('s', 'i', KEV_PERMANENCE_CRITERIA, { onSkip }));

  assert.deepEqual(seen, ['disabled', 'too-few-options', 'over-token-budget', 'transport-error'],
    'a skip reason is missing or misclassified — operators cannot tell these apart');
});

test('17. the classifier actually WIRES the reason channel into askChoice', async () => {
  let gotOnSkip = false;
  let label: string | undefined;
  setKevTypeDeps({
    askChoice: (async (_s: string, _i: string, _c: unknown, o?: { label?: string; onSkip?: (r: string) => void }) => {
      gotOnSkip = typeof o?.onSkip === 'function';
      label = o?.label;
      o?.onSkip?.('timeout');
      return null;
    }) as never,
  });
  try {
    const v = await withEnv(ON, () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'no-opinion');
    assert.equal(v.type, 'procedural', 'a failed call must leave the extractor type alone');
  } finally { clearKevTypeDeps(); }
  assert.equal(gotOnSkip, true,
    'classifyMemoryType did not pass onSkip — no-opinion is indistinguishable from agreement again');
  assert.equal(label, 'memtype', 'the label is what makes these calls findable in the logs');
});

test('18. `effect` is DERIVED from the permanence ranks, not asserted', () => {
  // Behavioural coverage of a LATERAL applied change is no longer reachable:
  // production passes a single fixed target, so every applied change is
  // exempt -> full. The claim it carried is still worth holding — review finding
  // (Shinobu, 2026-11-19) was that hardcoding 'accelerated' is a mutation no
  // test could catch, and that is the number anyone would read to decide whether
  // this feature earned its keep. So it is pinned at the source level instead,
  // which is honest about being weaker than a behavioural assertion.
  const m = SRC.match(/const effect\s*=\s*([^;]+);/);
  assert.ok(m, 'the effect assignment moved — re-point this guard');
  assert.match(m![1], /permanenceRank\([^)]*\)\s*<\s*permanenceRank\([^)]*\)/,
    'effect is no longer derived from a permanence-rank comparison — a hardcoded ' +
    "'accelerated' would inflate the measured impact of this feature");
  assert.doesNotMatch(m![1], /^\s*'accelerated'\s*$/, 'effect is hardcoded');
});

test('19. the onSkip callback is optional — omitting it must not throw', async () => {
  const { askChoice } = await import('../system/kev4b-client');
  const r = await withEnv({ KEV4B_ENABLED: 'false' }, () => askChoice('s', 'i', KEV_PERMANENCE_CRITERIA));
  assert.equal(r, null);
});

// ── 20. The five-way regression this change exists to prevent ───────────────

test('20. the module no longer offers the extractor type union as the menu', () => {
  // The five-way menu produced 0 actionable disagreements on 40 live rows because
  // margin is top-minus-runner-up. Re-adding the type names to the menu would
  // restore that state silently: every test above would still pass, the lane
  // would still log confident verdicts, and nothing would ever change.
  const keys = Object.keys(KEV_PERMANENCE_CRITERIA);
  for (const t of TYPES) {
    assert.ok(!keys.includes(t),
      `"${t}" is back on the menu — see the margin-compression measurement in the module header`);
  }
});

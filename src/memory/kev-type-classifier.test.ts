// Tests for the Kev-4B memory-type second opinion.
//
// The load-bearing test here is #4, the exhaustive 25-pair matrix: whatever the
// endpoint answers, the stored type's permanence can never EXCEED the
// extractor's. The accuracy figures in kev-type-classifier.ts were measured on
// 22 self-authored fixtures, so the design does not rest on them — it rests on
// that invariant, and an invariant is worth proving over the whole domain rather
// than sampling it.
//
// This file also owns the drift guard between KEV_TYPE_CRITERIA's literal keys
// and the extractor's union (#1). The keys cannot be derived from
// EXTRACTED_MEMORY_TYPES in the classifier itself without closing a require
// cycle, so this third module — which can import both at runtime — asserts the
// equality instead.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  KEV_TYPE_CRITERIA, KEV_TYPE_INSTRUCTIONS, buildTypeState, permanenceRank,
  classifyMemoryType, isKevTypeEnabled, isKevTypeArmed,
  setKevTypeDeps, clearKevTypeDeps,
} from './kev-type-classifier';
import { EXTRACTED_MEMORY_TYPES, type ExtractedMemoryType } from './memory-extractor';
import { decayClassFor } from './memory-scorer';
import { optionsTokenCost, KEV4B_MAX_OPTIONS_TOKENS, KEV4B_MARGIN_GATE, computeMargin } from '../system/kev4b-client';

const TYPES = EXTRACTED_MEMORY_TYPES as readonly ExtractedMemoryType[];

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

// ── 1. Drift guard: the literal menu must equal the extractor's union ────────

test('1. KEV_TYPE_CRITERIA keys are exactly the extractor type union', () => {
  assert.deepEqual(Object.keys(KEV_TYPE_CRITERIA).sort(), [...TYPES].sort(),
    'menu drifted from EXTRACTED_MEMORY_TYPES — a missing key makes that type unreachable, ' +
    'an extra key lets Kev name a type the extractor never offers');
});

test('2. every menu option has a non-empty, distinct rubric', () => {
  const vals = Object.values(KEV_TYPE_CRITERIA);
  for (const v of vals) assert.ok(v.trim().length > 10, `rubric too thin: "${v}"`);
  assert.equal(new Set(vals).size, vals.length, 'two options share a rubric — the vector cannot separate them');
});

// ── 3. Budget: the lane must not be silently un-fireable ────────────────────

test('3. worst-case title+summary fits the askChoice token budget', () => {
  const state = buildTypeState('T'.repeat(120), 'S'.repeat(600));
  const cost = optionsTokenCost(state, KEV_TYPE_INSTRUCTIONS, KEV_TYPE_CRITERIA);
  assert.ok(cost <= KEV4B_MAX_OPTIONS_TOKENS,
    `cost ${cost} > budget ${KEV4B_MAX_OPTIONS_TOKENS}: askChoice would return null on EVERY call ` +
    `and the lane would look enabled while never firing`);
});

test('3b. a GROWN rubric still yields an in-budget state — the trim path fires', () => {
  // The rubric is what can actually breach this budget: it is paid on every
  // call. Simulate a sixth type / wordier descriptions and prove the state is
  // trimmed to fit rather than handed to askChoice to be silently rejected.
  const fat = { ...KEV_TYPE_CRITERIA, extra: 'E'.repeat(600), extra2: 'F'.repeat(300) };
  const state = buildTypeState('T'.repeat(120), 'S'.repeat(600), fat);
  const cost = optionsTokenCost(state, KEV_TYPE_INSTRUCTIONS, fat);
  assert.ok(cost <= KEV4B_MAX_OPTIONS_TOKENS,
    `trim failed: cost ${cost} > ${KEV4B_MAX_OPTIONS_TOKENS} — askChoice would return null on every call`);
  assert.ok(state.length < 721, 'nothing was trimmed, so the loop did not run');
});

test('3b-ii. a rubric that alone exceeds the budget trims the title too, not just the summary', () => {
  const absurd = { a: 'A'.repeat(4000), b: 'B'.repeat(4000) };
  const state = buildTypeState('T'.repeat(120), 'S'.repeat(600), absurd);
  // Cannot fit — but it must degrade to a minimal payload rather than loop or
  // return the full 721 chars.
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

// ── 4. THE INVARIANT: exhaustive over all 25 pairs ──────────────────────────

test('4. no (extractorType, kevChoice) pair can raise permanence — all 25 cases', async () => {
  let applied = 0, refused = 0;
  for (const from of TYPES) {
    for (const to of TYPES) {
      setKevTypeDeps({ askChoice: fakeAsk(to, 0.9) as never });
      try {
        const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
          () => classifyMemoryType(from, 'title', 'summary'));
        assert.ok(permanenceRank(v.type) <= permanenceRank(from),
          `${from} -> ${v.type} RAISED permanence (outcome=${v.outcome})`);
        if (v.outcome === 'applied') { applied++; assert.equal(v.type, to); }
        if (v.outcome === 'would-promote') { refused++; assert.equal(v.type, from); }
      } finally { clearKevTypeDeps(); }
    }
  }
  assert.ok(applied > 0, 'nothing was ever applied — the feature is inert, not safe');
  assert.ok(refused > 0, 'nothing was ever refused — the invariant is not being exercised');
});

test('5. permanence rank is derived from decayClassFor, not a second per-type list', () => {
  // exempt > slow > full, and the ranks must track the scorer's own classes.
  for (const a of TYPES) for (const b of TYPES) {
    const ca = decayClassFor(a), cb = decayClassFor(b);
    if (ca === cb) assert.equal(permanenceRank(a), permanenceRank(b), `${a}/${b} same class, different rank`);
    if (ca === 'exempt' && cb !== 'exempt') assert.ok(permanenceRank(a) > permanenceRank(b));
    if (ca === 'slow' && cb === 'full') assert.ok(permanenceRank(a) > permanenceRank(b));
  }
  // The specific pair that motivates ranking tiers rather than just exempt-vs-not:
  // insight(14d) -> semantic(90d) is a 6x retention increase with neither exempt.
  assert.ok(permanenceRank('semantic') > permanenceRank('insight'),
    'insight -> semantic must count as a promotion: 14-day to 90-day half-life');
});

test('6. insight -> semantic is refused even though neither type is exempt', async () => {
  setKevTypeDeps({ askChoice: fakeAsk('semantic', 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('insight', 'title', 'summary'));
    assert.equal(v.outcome, 'would-promote');
    assert.equal(v.type, 'insight');
  } finally { clearKevTypeDeps(); }
});

// ── 7-11. Fail-open: every non-happy path returns the extractor's type ──────

test('7. disabled flag returns the extractor type untouched and never calls out', async () => {
  let called = false;
  setKevTypeDeps({ askChoice: (async () => { called = true; return null; }) as never });
  try {
    const v = await withEnv({ MEMORY_KEV_TYPE_ENABLED: undefined, ...{ KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:8190/kev' } },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'disabled');
    assert.equal(v.type, 'procedural');
    assert.equal(called, false, 'called the endpoint while disabled');
  } finally { clearKevTypeDeps(); }
});

test('7b. enabled but Kev itself unconfigured is still disabled (no default host)', async () => {
  setKevTypeDeps({ askChoice: fakeAsk('episodic', 0.9) as never });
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
  setKevTypeDeps({ askChoice: fakeAsk('episodic', below) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'indecisive');
    assert.equal(v.type, 'procedural', 'applied a change the margin gate did not clear');
    assert.equal(v.margin, below);
  } finally { clearKevTypeDeps(); }
});

test('10. an off-menu choice is refused even though askChoice should have caught it', async () => {
  setKevTypeDeps({ askChoice: fakeAsk('user_model', 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('episodic', 't', 's'));
    assert.equal(v.outcome, 'off-menu');
    assert.equal(v.type, 'episodic',
      'an off-menu answer reached the store — user_model is DECAY-EXEMPT, so this would mint a permanent row');
  } finally { clearKevTypeDeps(); }
});

test('11. agreement is reported, not applied as a change', async () => {
  setKevTypeDeps({ askChoice: fakeAsk('episodic', 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('episodic', 't', 's'));
    assert.equal(v.outcome, 'agree');
    assert.equal(v.type, 'episodic');
  } finally { clearKevTypeDeps(); }
});

// ── 12-13. Shadow mode ───────────────────────────────────────────────────────

test('12. enabled but NOT armed observes without changing the type', async () => {
  setKevTypeDeps({ askChoice: fakeAsk('episodic', 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: undefined },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'shadow');
    assert.equal(v.type, 'procedural', 'shadow mode mutated the stored type');
    assert.equal(v.kevChoice, 'episodic', 'shadow mode must still record what Kev said');
    assert.ok((v.margin ?? 0) > 0, 'shadow mode must record the margin, or no threshold can be derived later');
  } finally { clearKevTypeDeps(); }
});

test('13. armed applies the cgroup-incident demotion that motivated this work', async () => {
  setKevTypeDeps({ askChoice: fakeAsk('episodic', 0.8) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural',
        'Re-embed job died at restart',
        'The detached job was killed because systemd KillMode=control-group reaped the whole cgroup.'));
    assert.equal(v.outcome, 'applied');
    assert.equal(v.type, 'episodic');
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
// Review condition (Shinobu, 2026-11-19). Without these, the "gather a shadow
// corpus on live traffic before arming" plan is unfalsifiable: timeout, HTTP
// error, malformed body and unanimous agreement all looked identical.

test('16. askChoice reports a REASON CLASS on every skip path', async () => {
  const { askChoice } = await import('../system/kev4b-client');
  const seen: string[] = [];
  const onSkip = (r: string) => { seen.push(r); };

  await withEnv({ KEV4B_ENABLED: 'false', KEV4B_URL: 'http://127.0.0.1:8190/kev' },
    () => askChoice('s', 'i', KEV_TYPE_CRITERIA, { onSkip }));
  await withEnv({ KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:8190/kev' },
    () => askChoice('s', 'i', { only: 'one option' }, { onSkip }));
  await withEnv({ KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:8190/kev' },
    () => askChoice('X'.repeat(8000), 'i', KEV_TYPE_CRITERIA, { onSkip }));
  // Unroutable port: a transport failure, not a silent agreement.
  await withEnv({ KEV4B_ENABLED: 'true', KEV4B_URL: 'http://127.0.0.1:1/nope', KEV4B_TIMEOUT_MS: '2000' },
    () => askChoice('s', 'i', KEV_TYPE_CRITERIA, { onSkip }));

  assert.deepEqual(seen, ['disabled', 'too-few-options', 'over-token-budget', 'transport-error'],
    'a skip reason is missing or misclassified — operators cannot tell these apart');
});

test('17. the classifier actually WIRES the reason channel into askChoice', async () => {
  // The claim is not "a reason exists" (test 16) but "this caller asks for it".
  // Dropping the onSkip argument here would compile, pass every other test, and
  // silently restore the indistinguishable-failure state.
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

test('18. a lateral same-tier change is not reported as accelerated decay', async () => {
  // procedural -> preference: both exempt, so retention is unchanged. Counting
  // it as an acceleration would inflate the measured impact of the feature.
  setKevTypeDeps({ askChoice: fakeAsk('preference', 0.9) as never });
  try {
    const v = await withEnv({ ...ON, MEMORY_KEV_TYPE_ARMED: 'true' },
      () => classifyMemoryType('procedural', 't', 's'));
    assert.equal(v.outcome, 'applied');
    assert.equal(permanenceRank(v.type), permanenceRank('procedural'),
      'a lateral swap must not change the permanence tier');
    assert.equal(v.effect, 'lateral',
      'a same-tier swap reported as accelerated — this is the number that would ' +
      'inflate the measured impact of the feature');
  } finally { clearKevTypeDeps(); }
});

test('19. the onSkip callback is optional — omitting it must not throw', async () => {
  const { askChoice } = await import('../system/kev4b-client');
  const r = await withEnv({ KEV4B_ENABLED: 'false' }, () => askChoice('s', 'i', KEV_TYPE_CRITERIA));
  assert.equal(r, null, 'the existing single-arg call site must keep working');
});

// ── 15. The margin arithmetic is not re-derived here ────────────────────────

test('15. gate uses the client margin, and margin is top-minus-runner-up', () => {
  assert.equal(computeMargin({ a: 0.6, b: 0.3, c: 0.1 }), 0.6 - 0.3);
  assert.equal(computeMargin({ a: 1 }), null, 'one option is not a decision');
  // The hazard this gate exists for: a high top probability with a concentrated
  // runner-up. confidence (top - mean of rest) reads 0.45 while the real
  // separation is only 0.05.
  const vec = { a: 0.5, b: 0.45, c: 0.05 };
  assert.ok((computeMargin(vec) ?? 1) < KEV4B_MARGIN_GATE,
    'a 0.05 separation must NOT clear the gate');
});

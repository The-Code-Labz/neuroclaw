/**
 * Guard: capability admission must not be able to regress a working install,
 * in EITHER direction, and must actually be wired to the probe.
 *
 * THE INVARIANT UNDER TEST
 * ------------------------
 * Two gates move in opposite directions, so a single posture would be wrong for
 * one of them:
 *
 *   litellm          CLOSED today (unlisted model hard-fails). A probe may only
 *                    OPEN it -> worst case is the same refusal, better message.
 *   ollama/localllm  OPEN today (no gate at all). A probe may only CLOSE it on a
 *                    MEASURED negative -> a flaky probe cannot take down a
 *                    working agent.
 *
 * So AMBIGUITY (`unknown`, or a cold cache) must resolve to the PRE-EXISTING
 * behaviour on both sides. That is the property that makes default-on safe, and
 * it is the one most likely to be "simplified" away by someone reading
 * `isSafeForAgenticTurn()` (native-only) and assuming this should match.
 *
 * Mutation-verified: see the report in the merge commit. Flipping the open-gate
 * ambiguity branch to refuse fails ONLY the no-regression assertions; flipping
 * the closed-gate ambiguity branch to admit fails ONLY the fabrication-safety
 * ones. Neither mutation can pass both halves, which is the point.
 *
 * Run: npm run test:backbone-admission
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  decideAdmission, postureFor, probeEnabledFromEnv, posturesFromEnv,
  type AdmissionPosture,
} from './backbone-admission';

const POSTURES: Map<string, AdmissionPosture> = new Map([
  ['litellm', 'closed'],
  ['ollama', 'open'],
  ['localllm', 'open'],
]);

const base = {
  model: 'some/model',
  allowlisted: false,
  probeVerdict: null as null,
  probeEnabled: true,
};

// ── posture mapping ─────────────────────────────────────────────────────────

test('postures: litellm closed, self-hosted open, everything else ungated', () => {
  const p = posturesFromEnv({} as NodeJS.ProcessEnv);
  assert.equal(postureFor('litellm', p), 'closed');
  assert.equal(postureFor('ollama', p), 'open');
  assert.equal(postureFor('localllm', p), 'open');
  // Managed cloud lanes must stay completely untouched by this feature.
  for (const k of ['openrouter', 'voidai', 'hermes', 'kimi-api', 'venice', 'abacus']) {
    assert.equal(postureFor(k, p), 'ungated', `${k} must not be capability-gated`);
  }
});

test('ungated providers are admitted without any probe', () => {
  for (const k of ['openrouter', 'voidai', 'hermes', 'venice']) {
    const d = decideAdmission({ ...base, providerKey: k }, POSTURES);
    assert.equal(d.admit, true);
    assert.equal(d.reason, 'ungated_provider');
    assert.equal(d.needsProbe, false,
      `${k} must not pay probe latency — capability is not in question on managed cloud`);
  }
});

// ── CLOSED gate (litellm): a probe may only OPEN it ─────────────────────────

test('closed gate: allowlist short-circuits, and costs no probe', () => {
  const d = decideAdmission({ ...base, providerKey: 'litellm', allowlisted: true }, POSTURES);
  assert.equal(d.admit, true);
  assert.equal(d.reason, 'allowlisted');
  assert.equal(d.needsProbe, false,
    'an allowlisted (already-working) model must not newly pay first-turn probe latency');
});

test('closed gate: unlisted model requests a probe rather than hard-failing blind', () => {
  const d = decideAdmission({ ...base, providerKey: 'litellm' }, POSTURES);
  assert.equal(d.needsProbe, true,
    'the whole point: an unlisted model must be MEASURED, not refused on absence from an env var');
});

test('closed gate: a native verdict ADMITS (removes the hand-edit barrier)', () => {
  const d = decideAdmission(
    { ...base, providerKey: 'litellm', probeVerdict: 'native' }, POSTURES);
  assert.equal(d.admit, true);
  assert.equal(d.reason, 'probe_native');
});

test('closed gate: drift and blind stay REFUSED (fabrication safety)', () => {
  for (const v of ['drift', 'blind'] as const) {
    const d = decideAdmission(
      { ...base, providerKey: 'litellm', probeVerdict: v }, POSTURES);
    assert.equal(d.admit, false, `${v} must never be admitted`);
    assert.match(d.detail, /fabricate/i,
      'the refusal must say WHY — without it the obvious "fix" is to allowlist the model, '
      + 'which is worse than refusing');
  }
});

test('closed gate: UNKNOWN stays refused — ambiguity preserves the closed default', () => {
  const d = decideAdmission(
    { ...base, providerKey: 'litellm', probeVerdict: 'unknown' }, POSTURES);
  assert.equal(d.admit, false,
    'an unreachable probe must not open a closed gate — that would route an unmeasured '
    + 'model, which is the silent-fabrication case');
  assert.match(d.detail, /could not reach/i, 'unknown must be diagnosed as unreachable, not as incapable');
});

// ── OPEN gate (self-hosted): a probe may only CLOSE it ──────────────────────

test('open gate: drift and blind are REFUSED — closes the silent-fabrication hole', () => {
  for (const key of ['ollama', 'localllm']) {
    for (const v of ['drift', 'blind'] as const) {
      const d = decideAdmission(
        { ...base, providerKey: key, probeVerdict: v }, POSTURES);
      assert.equal(d.admit, false, `${key}/${v} must be refused`);
      assert.equal(d.reason, 'local_probe_negative');
      assert.match(d.detail, /FABRICATE/,
        'a self-hosted refusal must name the actual consequence of routing anyway');
    }
  }
});

test('open gate: NO REGRESSION — unknown and cold-cache still pass', () => {
  // The load-bearing assertion. ollama is ungated today; if a probe timeout or a
  // cold box could refuse it, this change would newly break working local setups
  // — strictly worse than the hole it closes.
  const cold = decideAdmission({ ...base, providerKey: 'ollama', probeVerdict: null }, POSTURES);
  assert.equal(cold.admit, true, 'a cold cache must not refuse a lane that is open today');
  assert.equal(cold.needsProbe, true, 'but it should still ask to be measured');

  const unknown = decideAdmission({ ...base, providerKey: 'ollama', probeVerdict: 'unknown' }, POSTURES);
  assert.equal(unknown.admit, true,
    'a FAILED probe must not take down a working agent — unknown is not a negative');
  assert.equal(unknown.needsProbe, false, 'already probed; do not loop');
});

test('open gate: native passes cleanly', () => {
  const d = decideAdmission({ ...base, providerKey: 'ollama', probeVerdict: 'native' }, POSTURES);
  assert.equal(d.admit, true);
  assert.equal(d.reason, 'local_pass');
});

// ── master switch: off == exactly the pre-feature behaviour ─────────────────

test('probeEnabled=false reproduces the pre-feature behaviour exactly', () => {
  // litellm: unlisted hard-fails, allowlisted passes.
  const refused = decideAdmission(
    { ...base, providerKey: 'litellm', probeEnabled: false }, POSTURES);
  assert.equal(refused.admit, false);
  assert.equal(refused.reason, 'not_allowlisted_noprobe');
  assert.equal(refused.needsProbe, false, 'must not probe when disabled');

  const allowed = decideAdmission(
    { ...base, providerKey: 'litellm', allowlisted: true, probeEnabled: false }, POSTURES);
  assert.equal(allowed.admit, true);

  // self-hosted: ungated, as before.
  for (const v of ['drift', 'blind', 'unknown', null] as const) {
    const d = decideAdmission(
      { ...base, providerKey: 'ollama', probeVerdict: v, probeEnabled: false }, POSTURES);
    assert.equal(d.admit, true, `with probing off, ollama/${v} must pass as it does today`);
    assert.equal(d.needsProbe, false);
  }
});

test('probe defaults ON, and only the literal "false" disables it', () => {
  assert.equal(probeEnabledFromEnv({} as NodeJS.ProcessEnv), true);
  assert.equal(probeEnabledFromEnv({ BACKBONE_CAPABILITY_PROBE: 'false' } as never), false);
  assert.equal(probeEnabledFromEnv({ BACKBONE_CAPABILITY_PROBE: 'FALSE' } as never), false);
  assert.equal(probeEnabledFromEnv({ BACKBONE_CAPABILITY_PROBE: 'true' } as never), true);
  // A typo must not silently disable a safety gate.
  assert.equal(probeEnabledFromEnv({ BACKBONE_CAPABILITY_PROBE: 'no' } as never), true);
});

// ── WIRING: the module must actually be reachable from the dispatch path ────

test('admission is WIRED into the backbone gate, not merely importable', () => {
  // This repo has shipped correct-but-unwired code at least nine times, and
  // tool-capability-probe.ts itself sat fully built with ZERO production callers
  // until this change. A unit-green module that nothing calls is worth nothing,
  // so assert the call sites, not the import.
  const alfred = readFileSync('src/agent/alfred.ts', 'utf8');
  const code = alfred
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

  assert.match(code, /decideAdmission\s*\(/,
    'the gate no longer CALLS decideAdmission — capability admission is dead code');
  assert.match(code, /probeToolCapability\s*\(/,
    'nothing calls probeToolCapability — an unlisted model can never be measured, so the '
    + 'hand-edit barrier is back');
  // Pin the EXACT guard expression. Grepping for `needsProbe` anywhere is a
  // toothless proxy: `if (false && admission.needsProbe)` leaves every identifier
  // textually present while making the probe unreachable, and that mutation passed
  // the first version of this test. Same shape as the `isFabricatedMedia` stub that
  // shipped with its regex intact and its body returning false.
  assert.match(code, /if\s*\(admission\.needsProbe\)\s*\{/,
    'the probe branch is no longer guarded by exactly `admission.needsProbe` — an inverted or '
    + 'short-circuited condition keeps the call in the source while making it dead code');
  const gateStart = code.indexOf('const allowlisted =');
  assert.ok(gateStart > 0, 'capability gate not found in alfred — did it move?');
  const gateRegion = code.slice(gateStart, gateStart + 2600);
  assert.ok(!/\bfalse\s*&&|&&\s*false\b/.test(gateRegion),
    'the gate contains a constant-false short-circuit — some branch has been disabled in place '
    + 'rather than removed, which is invisible to a call-site grep');
  assert.match(gateRegion, /probeToolCapability\s*\(/,
    'probeToolCapability is called somewhere in alfred but NOT inside the gate region — the '
    + 'gate decides on a cold cache and the probe runs somewhere that cannot affect it');
  assert.match(code, /admission\.admit/,
    'the gate no longer READS the decision — it computes an admission and discards it');
  // The probe must run with the agent's real prompt: small local models are the
  // population whose tool reliability is most sensitive to scaffolding, so a bare
  // probe measures conditions we never actually ship.
  assert.match(code, /systemPrompt:\s*tiers\.stable/,
    'the probe is not given the real system prompt — it would measure a different '
    + 'configuration than the one being gated');
});

test('a contradicted allowlist entry is surfaced, not silently honoured', () => {
  // bumblebee/qwen-abliterated is allowlisted on the live deployment while
  // config.ts's own measurement block records it as BLIND. Operator intent still
  // wins (code must not silently reverse explicit config), but it has to be
  // VISIBLE or a fabricating model ships as configuration rather than as a bug.
  const alfred = readFileSync('src/agent/alfred.ts', 'utf8');
  assert.match(alfred, /allowlisted model contradicts its measured verdict/,
    'no warning when the allowlist disagrees with a measured verdict — a stale entry for a '
    + 'tool-blind model would fabricate results with nothing reporting it');
});

// CONTINGENT-PREMISE GATE + extractor type validation.
//
// ── What was measured (2026-10-18, live neuroclaw_kb.memory_index) ──────────
// Reported symptom: an agent confidently asserted hardware the user had already
// corrected. Traced to ONE row, and the provenance match is verbatim:
//
//   row  "Optimus stays Resolve-only, AI on Bumblebee"
//        type=procedural  decayClass=exempt  decay=1.000 (PERMANENT)
//        created 2026-10-01
//        "Optimus's RTX 3080 (10GB) is reserved for DaVinci Resolve. VoiceStudio
//         and AI/batch workloads belong on Bumblebee, which has equal-or-greater
//         VRAM and no latency-critical work."
//
//   agent "Last confirmed spec I have is Optimus running an RTX 3080 (10GB),
//          dedicated specifically to Resolve" ... "equal-or-better VRAM"
//
// The user's correction landed the SAME DAY — "Optimus vs Bumblebee hardware
// specs corrected", type=semantic, decayClass=slow, decay=0.878 and falling.
//
// So the asymmetry is the bug: the ERROR was minted permanent and the
// CORRECTION decays. The wrong rule outlives what invalidates it.
//
// WHY D1's existing gate did not catch it: D1 asks "would a DIFFERENT agent
// follow this as an instruction?" For this row the answer is genuinely YES — it
// IS phrased as a routing rule. D1 never asks whether the rule's PREMISE is
// contingent. A technique ("dump the host VBT and load it via i915.vbt_firmware")
// is time-invariant; a routing policy justified by which box holds which GPU is
// not, and 44 of the 145 live rows naming a 3080 are decay-exempt.
//
// ── HONESTY NOTE: the prompt half of this change is UNPROVEN ───────────────
// I ran the three cases below through the REAL classifier (majority-of-3) on
// both the post-change prompt AND on pre-change HEAD. The results were
// IDENTICAL, 3/3 unanimous on both sides:
//     routing-policy-with-premise -> semantic    (not procedural)  BOTH
//     technique-with-no-premise    -> procedural                   BOTH
//     not-yet-executed spec change -> episodic   (not semantic)    BOTH
// So the current prompt ALREADY routes these correctly and this guidance has NO
// measured behavioural delta. It is kept because the contingent-premise
// distinction is real and absent from the guide, not because it was shown to
// change an outcome. Do not cite it as the fix for the reported symptom.
//
// Corollary, measured: D1 — the PREVIOUS prompt fix, landed 2026-09-29 19:51 —
// also moved nothing. procedural share of daily writes was ~41% in the ten days
// before it (38-47%) and ~39% in the eighteen days after (33-45%). Two
// successive prompt edits, no rate change. Prompt-level type guidance is not
// what controls this outcome, and a third edit should not be expected to work
// either. The harmful row predates D1 only by two days, so the live residue is
// the EXISTING corpus (44 of 145 rows naming a 3080 are decay-exempt), not the
// current write path.
//
// Also checked and found DORMANT: dream-cycle.ts promotes episodic -> procedural
// at 3+ same-signature occurrences, which would mint immortal rows from mere
// repetition and is immune to any prompt change. `memoriesPromoted` is 0 on all
// nine logged dream runs, so it is a latent hazard, not the current source.
//
// What IS proven here is the second half: the type-validation tests below.
//
// ── What was REJECTED, and why (recorded so it is not retried) ──────────────
// The first recommendation was to add a `plan` type to the extractor's union.
// Measured against the live rows, it buys nothing:
//   * `plan`, `insight` and `episodic` are ALL decayClass 'full' (14d). Retyping
//     the proposal row to any of the three yields the IDENTICAL score, 0.6853.
//   * retrieval blends 0.6*similarity + 0.4*rankScore, so decay carries only 40%
//     of the weight. The proposal's similarity is 0.876 vs the correction's
//     0.616, so at 11 days old the proposal still outranks the correction after
//     retyping (0.6853 > 0.6653). It inverts at +7d and stays inverted.
//   * `vault-note-type.test.ts` already records a deliberate decision to keep
//     `plan` OUT of the agent-facing enum.
// Hence: no new type. Reshape the two definitions that actually mis-route, and
// close the unvalidated cast that let any string through.

import assert from 'node:assert';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SYSTEM_PROMPT,
  EXTRACTED_MEMORY_TYPES,
  EXTRACTED_TYPE_FALLBACK,
  EXTRACTED_TYPE_ABSENT_FALLBACK,
  normalizeExtractedType,
} from './memory-extractor';
import { decayClassFor } from './memory-scorer';

const SRC_DIR = __dirname;
const extractorSrc = readFileSync(join(SRC_DIR, 'memory-extractor.ts'), 'utf8');
const scorerSrc    = readFileSync(join(SRC_DIR, 'memory-scorer.ts'), 'utf8');

// ---------------------------------------------------------------------------
// Half 1 — prompt content (deterministic)
// ---------------------------------------------------------------------------

test('premise: semantic is reshaped to exclude proposals', () => {
  assert.ok(
    !SYSTEM_PROMPT.includes('- semantic     = a fact / piece of knowledge'),
    'the pre-fix bare "a fact" wording must be gone — it is what let a ' +
    'not-yet-executed hardware plan be stored as a durable fact at a 90d half-life',
  );
  assert.match(
    SYSTEM_PROMPT, /semantic\s+= an ESTABLISHED fact/,
    'semantic must require the fact to be ESTABLISHED',
  );
  for (const cue of ['proposal', 'projection', 'recommendation', 'not-yet-executed']) {
    assert.ok(
      SYSTEM_PROMPT.includes(cue),
      `"${cue}" must be named as NOT an established fact — these are the literal ` +
      'shapes found on mis-typed production rows',
    );
  }
});

test('premise: the second gate exists and is framed as insufficient-without', () => {
  assert.match(
    SYSTEM_PROMPT, /SECOND GATE — CONTINGENT PREMISE/,
    'the contingent-premise gate must be present',
  );
  // The whole reason D1 missed this row is that it PASSES D1. So the new gate
  // must be stated as additional, not alternative — otherwise a reader applies
  // whichever one the memory happens to satisfy.
  assert.match(
    SYSTEM_PROMPT, /necessary but not\s+sufficient/,
    'the gate must say passing the first test is NOT sufficient, or a row that ' +
    'satisfies D1 (as the reported row did) never reaches this gate',
  );
  assert.match(
    SYSTEM_PROMPT,
    /if the hardware, versions or capacities named here were\s+different tomorrow, would this instruction become WRONG\?/,
    'decision test 2 must be stated explicitly, as a question the model can apply',
  );
});

test('premise: both worked examples are present, one per side of the boundary', () => {
  // A one-sided example teaches suppression, not discrimination — the failure
  // mode the D1 scope guard was written to prevent. Both are real rows.
  assert.ok(
    SYSTEM_PROMPT.includes('i915.vbt_firmware'),
    'the KEEP-as-procedural example (a technique with no premise) must be present',
  );
  assert.ok(
    SYSTEM_PROMPT.includes("Optimus's RTX 3080 (10GB) is reserved for Resolve"),
    'the DEMOTE-to-semantic example must be present — it is the verbatim row that ' +
    'produced the reported symptom',
  );
  // And it must route to semantic, not be left ambiguous.
  const idx = SYSTEM_PROMPT.indexOf("Optimus's RTX 3080");
  assert.ok(idx > 0);
  assert.match(
    SYSTEM_PROMPT.slice(idx, idx + 320), /-> semantic/,
    'the demote example must name its target type',
  );
});

test('premise: the guide explains WHY an outlived rule is worse than no rule', () => {
  // Without the reason, "use semantic" is an unmotivated constraint the model
  // drifts from — the same lesson D1 recorded for `procedural`'s narrowness.
  assert.match(
    SYSTEM_PROMPT, /a\s+rule that outlives its own premise is worse than no rule/,
    'the guide must give the reason, not just the instruction',
  );
});

// ---------------------------------------------------------------------------
// Half 2 — extractor type validation (behavioural)
// ---------------------------------------------------------------------------

test('type validation: the five contract values pass through unchanged', () => {
  assert.strictEqual(EXTRACTED_MEMORY_TYPES.length, 5);
  for (const t of EXTRACTED_MEMORY_TYPES) {
    assert.strictEqual(normalizeExtractedType(t), t,
      `"${t}" is offered by the prompt and must survive validation untouched`);
  }
  // The runtime array must match the prompt's response schema exactly, or
  // validation rejects something the model was explicitly told to emit.
  for (const t of EXTRACTED_MEMORY_TYPES) {
    assert.ok(SYSTEM_PROMPT.includes(`"${t}"`),
      `"${t}" is accepted by validation but never offered in the prompt schema`);
  }
});

test('type validation: the nine unmapped production types are normalised', () => {
  // Exactly the values the 2026-09-30 corpus scan found reaching the store
  // verbatim through the bare cast.
  const observed = ['decision', 'correction', 'strategic', 'reference', 'conceptual',
                    'infrastructure', 'recommendation', 'advice', 'philosophical'];
  for (const t of observed) {
    assert.strictEqual(normalizeExtractedType(t), EXTRACTED_TYPE_FALLBACK,
      `off-contract type "${t}" must normalise, not reach the store verbatim`);
  }
});

test('type validation: NO off-contract value can ever land in an exempt class', () => {
  // THE invariant. A type this misses is PERMANENT; one it over-covers merely
  // decays on schedule. So the exempt set is DERIVED from the scorer's own map
  // rather than restated here — the lesson already recorded in
  // incomplete-turn.ts, where hardcoding ['procedural','preference'] missed
  // three further exempt types.
  const mapBody = scorerSrc.slice(
    scorerSrc.indexOf('DECAY_CLASS_BY_TYPE'),
    scorerSrc.indexOf('export function decayClassFor'),
  );
  const mapped = [...mapBody.matchAll(/^\s{2}([a-z_]+):\s*'(full|slow|exempt)'/gm)]
    .map(m => m[1]);
  assert.ok(mapped.length >= 12,
    `expected to parse the scorer's decay map, got ${mapped.length} entries — ` +
    'the parse broke, so this test would pass vacuously');

  const exempt = mapped.filter(t => decayClassFor(t) === 'exempt');
  // VACUITY GUARD: if the exempt set were empty this test asserts nothing. The
  // dangerous members are the three OUTSIDE the extractor's union.
  assert.ok(exempt.length >= 5,
    `expected >=5 exempt types, found ${exempt.length} — vacuous otherwise`);
  for (const t of ['procedure', 'user_model', 'agent']) {
    assert.ok(exempt.includes(t),
      `"${t}" is exempt and OUTSIDE the extractor's union — it is exactly what ` +
      'this test exists to keep out, so it must be in the fixture');
  }

  for (const t of exempt) {
    const out = normalizeExtractedType(t);
    if ((EXTRACTED_MEMORY_TYPES as readonly string[]).includes(t)) continue; // on-contract
    assert.notStrictEqual(decayClassFor(out), 'exempt',
      `"${t}" is exempt but NOT offered by the prompt — normalising it must never ` +
      'yield a permanent type, or the model can mint an immortal row by naming a ' +
      'type it was never given');
  }
});

test('type validation: both fallbacks are full-decay, and absent != invalid', () => {
  assert.strictEqual(decayClassFor(EXTRACTED_TYPE_FALLBACK), 'full',
    'the invalid-value fallback must decay — over-retention is the failure being fixed');
  assert.strictEqual(decayClassFor(EXTRACTED_TYPE_ABSENT_FALLBACK), 'full',
    'the absent-value fallback must decay too');

  // Absent keeps the PRE-EXISTING `?? 'episodic'` behaviour. Changing it would
  // be an unrequested behaviour change, so the two cases stay distinguishable.
  assert.strictEqual(EXTRACTED_TYPE_ABSENT_FALLBACK, 'episodic');
  assert.notStrictEqual(EXTRACTED_TYPE_FALLBACK, EXTRACTED_TYPE_ABSENT_FALLBACK,
    'silence and a wrong answer are different failures and must not collapse');

  for (const absent of [undefined, null, '']) {
    assert.strictEqual(normalizeExtractedType(absent), EXTRACTED_TYPE_ABSENT_FALLBACK,
      `absent type (${JSON.stringify(absent)}) must keep the pre-existing episodic default`);
  }
});

test('type validation: non-string junk cannot crash or leak', () => {
  for (const junk of [42, {}, [], true, { type: 'procedural' }, ['procedural']]) {
    const out = normalizeExtractedType(junk as unknown);
    assert.ok((EXTRACTED_MEMORY_TYPES as readonly string[]).includes(out),
      `junk input ${JSON.stringify(junk)} must yield a contract type, got ${out}`);
    assert.notStrictEqual(decayClassFor(out), 'exempt');
  }
});

// ---------------------------------------------------------------------------
// Half 3 — source guards (catch a revert that leaves the prompt looking right)
// ---------------------------------------------------------------------------

test('premise source: the bare unvalidated cast is gone', () => {
  // The specific defect: `(parsed.type ?? 'episodic') as ExtractedMemoryType`.
  // A regex on the prompt cannot see this — the prompt would still read fine
  // while every string the model emitted reached the store verbatim.
  assert.ok(
    !/parsed\.type\s*\?\?\s*'episodic'\s*\)\s*as\s+ExtractedMemoryType/.test(extractorSrc),
    'the bare cast must not return — it is the hole that let decay-exempt types ' +
    'the prompt never offered reach the store',
  );
  // RETARGETED 2026-11-18, not relaxed. The validated value used to be inlined
  // at the construction site; the local-lane decay-exempt clamp now sits between
  // validation and assignment, so the one-line form no longer exists. The
  // property being protected is unchanged — the model's answer must reach the
  // store only through validation — so this pins the whole CHAIN instead.
  // Asserting only `type: typeClamp.type` would have been the weakening: that
  // passes even if the clamp were fed the raw `parsed.type`.
  assert.match(
    extractorSrc,
    /clampLocalExtractType\(\s*\n?\s*normalizeExtractedType\(parsed\.type\)/,
    'the clamp must be fed the VALIDATED type, never the raw model answer',
  );
  // RETARGETED AGAIN 2026-11-19, and again not relaxed. A third link now sits
  // between the clamp and the assignment: the Kev-4B margin-gated second opinion
  // (kev-type-classifier.ts). The chain is validate -> clamp -> second opinion ->
  // assign, and every link is pinned rather than only the last. Asserting just
  // `type: kevType.type` would be exactly the weakening the note above warns
  // about: it passes even if the classifier were handed the raw `parsed.type`.
  assert.match(
    extractorSrc,
    /classifyMemoryType\(\s*\n?\s*typeClamp\.type/,
    'the Kev second opinion must be fed the VALIDATED+CLAMPED type, never the raw model answer',
  );
  assert.match(
    extractorSrc, /type:\s+kevType\.type/,
    'the construction site must take its type from the END of the validated chain',
  );
  // "Validated" now also has to mean "could not have been promoted". The
  // exhaustive 25-pair proof lives in kev-type-classifier.test.ts; this pins the
  // refusal itself, because this file is where the "nothing reaches the store
  // unvalidated" property is kept and a second opinion that can raise permanence
  // would reopen the hole the row quoted at the top of this file came through.
  //
  // The refusal used to be an inline rank comparison and is now the named
  // predicate `wouldRaisePermanence`, so this guard pins BOTH halves. Pinning
  // only the call site would pass against a predicate gutted to `return false`;
  // pinning only the definition would pass against a flow that never calls it.
  const classifierSrc = readFileSync(join(SRC_DIR, 'kev-type-classifier.ts'), 'utf8');
  assert.ok(
    /if\s*\(\s*wouldRaisePermanence\(\s*extractorType\s*,\s*kevType\s*\)\s*\)/.test(classifierSrc),
    'the permanence-raising refusal is no longer enforced in the classifier flow — ' +
    'the second opinion could now mint a decay-exempt row the extractor never chose',
  );
  assert.ok(
    /export function wouldRaisePermanence[^{]*\{\s*return\s+permanenceRank\(to\)\s*>\s*permanenceRank\(from\);/
      .test(classifierSrc),
    'wouldRaisePermanence no longer compares permanence ranks — the refusal is ' +
    'still called but can no longer refuse anything',
  );
});

test('premise source: validation derives its fallback safety, not asserts it', () => {
  // Guards against the inverse edit: someone "simplifying" the fallback to a
  // literal that happens to be exempt. The constant must stay in the union.
  assert.ok(
    (EXTRACTED_MEMORY_TYPES as readonly string[]).includes(EXTRACTED_TYPE_FALLBACK),
    'the fallback must itself be a contract type, or validation emits something ' +
    'downstream consumers of ExtractedMemoryType do not model',
  );
  // And it must NOT be gated on isKnownMemoryType, whose 14-type surface
  // includes three exempt values.
  assert.ok(
    !/normalizeExtractedType[\s\S]{0,400}isKnownMemoryType/.test(extractorSrc),
    'normalizeExtractedType must not gate on isKnownMemoryType — that helper ' +
    'admits procedure/user_model/agent, all decay-exempt',
  );
});

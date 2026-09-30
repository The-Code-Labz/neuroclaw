// Guards for the memory-extractor truncation diagnostics.
// Run with:
//   npx tsx --test src/memory/memory-extractor.diag.test.ts
//
// These exist because the extractor logged 143 truncations/day for weeks with a
// single undifferentiated message, so nobody could tell which of two unrelated
// faults was firing. Every case below is either an observed production signature
// or a specific way a refactor could silently restore that blindness.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  describeCompletion, classifyTruncation, isTransientCause,
  TransientExtractionError, isTransientExtractionError, reachedConfidence,
} from './memory-extractor';
import { readFileSync } from 'node:fs';
import { repairTruncatedJson } from '../utils/json-repair';
import { combineImportance } from './memory-scorer';

// Repo-relative: node:test runs from the repo root. Used only for the wiring
// invariants below, which cannot be reached behaviourally — the tier cascade is
// inline in extract() behind a live LLM call.
const extractorSrc = readFileSync('src/memory/memory-extractor.ts', 'utf8');

/**
 * Strip comments before asserting on source.
 *
 * Non-negotiable here: the tier-4 block is documented with a long comment that
 * NAMES the very identifiers these tests look for. Asserting on raw source
 * would match the prose explaining the fix instead of the fix, so the test
 * would pass with the code deleted — exactly the dead-assertion trap that has
 * already shipped twice in this repo (drift-wiring, dream prune scope).
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(l => !l.trim().startsWith('//'))
    .join('\n');
}
const extractorCode = stripComments(extractorSrc);

// ---------------------------------------------------------------------------
// describeCompletion — runs ON a failure branch, so it must never throw
// ---------------------------------------------------------------------------

test('describeCompletion survives every degenerate shape (it runs on a failure path)', () => {
  // If this ever throws it converts a survivable parse failure into an
  // exception inside a catch block — strictly worse than the bug it diagnoses.
  const shapes: unknown[] = [
    {},
    { choices: [] },
    { choices: [{}] },
    { usage: null },                                  // provider sends explicit null
    { usage: {} },
    { usage: { completion_tokens_details: null } },
    { choices: [{ finish_reason: null }] },
    null,
    undefined,
  ];
  for (const s of shapes) {
    assert.doesNotThrow(() => describeCompletion(s as never), `threw on ${JSON.stringify(s)}`);
    const out = describeCompletion(s as never);
    assert.equal(typeof out, 'object');
    assert.ok(out !== null);
  }
});

test('describeCompletion reads reasoning_tokens from the provider-extension path', () => {
  // completion_tokens_details.reasoning_tokens is NOT in the OpenAI SDK typings.
  // It is also the single most diagnostic field we collect: it is what separates
  // "thinking ate the budget" from "content ate the budget". A refactor that
  // tidies the cast away and reads usage.reasoning_tokens would read undefined
  // forever, and classifyTruncation would silently downgrade every reasoning
  // truncation to *_unknown while still looking healthy.
  const out = describeCompletion({
    model: 'google/gemini-3.5-flash',
    choices: [{ finish_reason: 'length' }],
    usage: {
      prompt_tokens: 1200,
      completion_tokens: 4000,
      completion_tokens_details: { reasoning_tokens: 3950 },
    },
  });
  assert.equal(out.reasoningTokens, 3950);
  assert.equal(out.finish, 'length');
  assert.equal(out.completionTokens, 4000);
});

test('describeCompletion reports the cap, not just the spend', () => {
  // A truncation is only interpretable relative to the ceiling it hit. Without
  // maxTokens the log says "spent 4000" and the reader cannot tell whether that
  // is the limit or a coincidence.
  const out = describeCompletion({ choices: [{ finish_reason: 'length' }] });
  assert.equal(typeof out.maxTokens, 'number');
  assert.ok((out.maxTokens as number) > 0);
});

test('describeCompletion distinguishes absent from zero', () => {
  // null means "provider did not report it"; 0 means "provider reported none".
  // Collapsing these is what makes classifyTruncation over-claim.
  const absent = describeCompletion({ choices: [{ finish_reason: 'length' }] });
  assert.equal(absent.reasoningTokens, null, 'omitted usage must be null, never 0');

  const zero = describeCompletion({
    choices: [{ finish_reason: 'length' }],
    usage: { completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 0 } },
  });
  assert.equal(zero.reasoningTokens, 0, 'explicit 0 must survive as 0, never null');
});

test('describeCompletion trusts the served model over local config', () => {
  // bgChatCompletion builds { ...args, model } with model AFTER the spread, so
  // opts.preferGemini overrides whatever this module passed. Reading config here
  // would mean debugging a model that never ran.
  const out = describeCompletion({ model: 'google/gemini-3.5-flash', choices: [{}] });
  assert.equal(out.servedModel, 'google/gemini-3.5-flash');
});

// ---------------------------------------------------------------------------
// classifyTruncation — the diagnosis that decides which fix applies
// ---------------------------------------------------------------------------

test('classifyTruncation separates the two faults that demand opposite fixes', () => {
  // The whole point of the instrumentation. These two produce an identical
  // unparseable body but are fixed in opposite directions.
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'length', reasoningTokens: 3950 }),
    'budget_exhausted_by_reasoning',
    'thinking ate the budget -> raise cap / disable thinking',
  );
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'stop', completionTokens: 3 }),
    'stopped_early',
    'provider declared the body COMPLETE -> the cap was never the constraint',
  );
});

test('classifyTruncation refuses to over-claim when reasoning_tokens is absent', () => {
  // THE anti-over-claim guard. A provider that omits reasoning_tokens is
  // indistinguishable from one that spent zero. Reporting the absent case as
  // budget_exhausted_by_content asserts "thinking was not involved" from a field
  // that is merely missing — a confidently wrong diagnosis, which is worse than
  // an honest unknown because it would send someone tuning the wrong knob.
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'length' }),
    'budget_exhausted_reasoning_unknown',
  );
  assert.notEqual(
    classifyTruncation({ transport: 'openrouter', finish: 'length' }),
    'budget_exhausted_by_content',
  );
  // explicit zero is a real observation and MAY be claimed
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'length', reasoningTokens: 0 }),
    'budget_exhausted_by_content',
  );
});

test('classifyTruncation marks the streaming transport as unable to report', () => {
  // antigravity streams yield no usage/finish_reason at all. Without this branch
  // it would fall through to no_finish_reason and read as a provider fault.
  assert.equal(
    classifyTruncation({ transport: 'antigravity-stream', servedModel: 'm', chunks: 4 }),
    'stream_no_usage',
  );
});

test('classifyTruncation never silently buckets an unknown finish_reason', () => {
  // A new finish_reason (content_filter, tool_calls, ...) must surface by name.
  // Folding it into an existing bucket would hide a brand-new failure mode
  // inside a count we already believe we understand.
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'content_filter' }),
    'finish_content_filter',
  );
  assert.equal(
    classifyTruncation({ transport: 'openrouter' }),
    'no_finish_reason',
  );
});

test('classifyTruncation is total — always returns a non-empty cause', () => {
  // It feeds a metric dimension. An undefined cause would create an
  // unqueryable bucket, reintroducing "counted but unexplained".
  const metas: Record<string, unknown>[] = [
    {},
    { transport: 'openrouter' },
    { finish: 'length' },
    { finish: null, reasoningTokens: null },
    { transport: 'unknown', finish: 'weird_value' },
  ];
  for (const m of metas) {
    const c = classifyTruncation(m);
    assert.equal(typeof c, 'string');
    assert.ok(c.length > 0, `empty cause for ${JSON.stringify(m)}`);
  }
});

test('observed production signatures classify correctly', () => {
  // The two real failures from the logs that motivated this work:
  //   rawLength: 14  -> '{\n  "memorable'
  //   rawLength: 55  -> '{... "title'
  // Both came back finish=stop against a 4000-token cap, i.e. NOT budget.
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'stop', completionTokens: 5, maxTokens: 4000 }),
    'stopped_early',
  );
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'stop', completionTokens: 18, maxTokens: 4000 }),
    'stopped_early',
  );
});

// ---------------------------------------------------------------------------
// Retry policy — which faults are worth another LLM call
//
// Before this, EVERY unrecoverable parse failure returned null, which the job
// layer reads as "nothing memorable here" -> job COMPLETE -> no retry. A
// recoverable provider abort therefore became permanent, silent data loss at
// ~12/day. These guard the two halves of the fix: transient faults must throw,
// deterministic ones must NOT (or a retry buys three paid calls and the same
// failure).
// ---------------------------------------------------------------------------

test('a provider ABORT is retryable — the case that was silently dropping memories', () => {
  // Production shape, n=55: finish=error with completionTokens exactly 0 at
  // both bounds, while rawLength varied 14..744. Bytes reached us; usage
  // reported nothing. That is a killed stream, and it is worth another call.
  const meta = { transport: 'openrouter', finish: 'error', completionTokens: 0,
                 reasoningTokens: 0, maxTokens: 4000 };
  assert.equal(classifyTruncation(meta), 'finish_error');
  assert.equal(isTransientCause('finish_error'), true);
});

test('stopped_early is NOT retryable — the model completed, so a retry repeats it', () => {
  // Guards an evidence-based exclusion that reads like a bug. classifyTruncation's
  // own neighbouring comment reasons from "finish=stop + LOW completionTokens ->
  // aborted stream", which invites someone to add this to the transient set.
  // Production disagrees: all 17 observed stopped_early rows generated 620..2704
  // completion tokens with reasoningTokens=0, i.e. a full body really was
  // produced. Retrying that is the "burn budget for the same result" case.
  assert.equal(
    classifyTruncation({ transport: 'openrouter', finish: 'stop', completionTokens: 786,
                         reasoningTokens: 0, maxTokens: 4000 }),
    'stopped_early',
  );
  assert.equal(isTransientCause('stopped_early'), false);
});

test('budget exhaustion is NOT retryable — the cap is the fix, not another call', () => {
  for (const c of ['budget_exhausted_by_content', 'budget_exhausted_by_reasoning',
                   'budget_exhausted_reasoning_unknown']) {
    assert.equal(isTransientCause(c), false, `${c} must not retry`);
  }
});

test('the transient set fails CLOSED for anything unrecognised', () => {
  // A new provider emitting an unfamiliar finish_reason must not silently opt
  // into retries; widening the set has to be a deliberate, evidenced edit.
  for (const c of ['no_finish_reason', 'stream_no_usage', 'finish_content_filter',
                   'finish_tool_calls', '', 'FINISH_ERROR']) {
    assert.equal(isTransientCause(c), false, `${c} must not retry`);
  }
});

test('TransientExtractionError keeps its diagnosis on a field Error does not own', () => {
  // ES2022 Error already defines `cause`; naming the field `cause` would have
  // it shadowed/overwritten and the log line would lose the reason.
  const e = new TransientExtractionError('finish_error', { rawLength: 744 });
  assert.equal(e.faultCause, 'finish_error');
  assert.equal((e.meta as Record<string, unknown>).rawLength, 744);
  assert.match(e.message, /finish_error/);
});

test('the transient guard is structural, not a bare instanceof', () => {
  // If this class is ever duplicated across two module instances, instanceof
  // returns false, the pipeline stops re-throwing, retries quietly stop
  // engaging, and NOTHING looks broken — the same silent degradation that let
  // tier-1 review rubber-stamp for weeks. The name check is the insurance.
  const duplicated = Object.assign(new Error('x'), { name: 'TransientExtractionError' });
  assert.equal(isTransientExtractionError(duplicated), true);
  assert.equal(isTransientExtractionError(new TransientExtractionError('finish_error', {})), true);
  // Must stay narrow: an ordinary failure still becomes {ok:false}, not a retry.
  assert.equal(isTransientExtractionError(new Error('boom')), false);
  assert.equal(isTransientExtractionError(null), false);
  assert.equal(isTransientExtractionError('finish_error'), false);
});


// ---------------------------------------------------------------------------
// TIER 4 — shape-agnostic truncation recovery
//
// Tier 3 (repairTruncatedTail) only understands a cut inside the two trailing
// arrays. Measured 2026-09-29: that recovered 12 truncations/day and discarded
// 27 whose cut landed elsewhere. These guard the replacement and, more
// importantly, the reason it is SAFE without an extra quality gate.
// ---------------------------------------------------------------------------

/** The production signature tier 3 could not express: cut mid-string inside
 *  `reasoning`, which is AFTER components/confidence in the prompt shape. */
const CUT_IN_REASONING =
  '{"memorable":true,"type":"procedural","title":"Piper TTS needs a voice file",'
  + '"summary":"Piper fails without an explicit voice path.",'
  + '"content":"Setting TTS_PROVIDER=piper alone is insufficient; the voice model must exist on disk.",'
  + '"tags":["piper","tts","config"],'
  + '"components":{"relevance":0.9,"recurrence":0.3,"usefulness":0.9,"user_emphasis":0.2,"correction_weight":0.4},'
  + '"confidence":0.85,'
  + '"reasoning":"The user hit a concrete failure and the fix genera';

test('tier 4 recovers the production shape tier 3 is structurally blind to', () => {
  // Tier 3 first, to prove the premise rather than assert it: its regex looks
  // for `,"entities":` / `,"relationships":`, neither of which is present, so
  // it cannot help here. If this ever starts passing, tier 4 is redundant.
  assert.equal(
    /,\s*"(entities|relationships)"\s*:/.test(CUT_IN_REASONING), false,
    'premise broken: this sample now contains a tier-3 cut point',
  );

  const r = repairTruncatedJson(CUT_IN_REASONING);
  assert.ok(r, 'tier 4 must recover this; discarding it is the 27/day bug');
  const v = r!.value as Record<string, unknown>;

  // Every substantive field survives — that is the whole value of the fix.
  assert.equal(v.memorable, true);
  assert.equal(v.type, 'procedural');
  assert.equal(v.title, 'Piper TTS needs a voice file');
  assert.match(String(v.summary), /explicit voice path/);
  assert.match(String(v.content), /must exist on disk/);
  assert.deepEqual(v.tags, ['piper', 'tts', 'config']);
  assert.equal(v.confidence, 0.85);
  assert.ok(v.components, 'components must survive or the importance gate drops it');

  // Only the truncated prose is lost, and it is never stored.
  assert.equal(v.reasoning, undefined);
});

test('a recovered prefix passes the importance gate ONLY via real components', () => {
  const r = repairTruncatedJson(CUT_IN_REASONING);
  const v = r!.value as { components?: Record<string, number> };
  // 0.9*.30 + 0.9*.30 + 0.3*.15 + 0.2*.15 + 0.4*.10 = 0.655
  assert.ok(
    combineImportance(v.components ?? {}) > 0.6,
    'a recovery carrying real components must clear even the 0.6 config default',
  );
});

test('a prefix that stops before `components` cannot become a husk memory', () => {
  // THE safety property. A title-only husk is strictly worse than the retry it
  // replaces, and this is the case that would produce one.
  const earlyCut =
    '{"memorable":true,"type":"insight","title":"Some half-written lesson",'
    + '"summary":"It started to say something.","content":"And then it stop';

  const r = repairTruncatedJson(earlyCut);
  assert.ok(r, 'it still parses — which is exactly why the gate has to catch it');
  const v = r!.value as Record<string, unknown>;
  assert.equal(v.title, 'Some half-written lesson');
  assert.equal(v.components, undefined, 'premise: the cut landed before components');

  // combineImportance defaults relevance/usefulness to 0.5 and the rest to 0,
  // so an absent components block scores exactly 0.30. Both shipped thresholds
  // (config default 0.6, .env 0.5) sit above it, so extract()'s existing
  // `importance < threshold` gate discards this with no tier-4-specific check.
  assert.equal(combineImportance({}), 0.3);
  assert.ok(combineImportance({}) < 0.5, 'husk must fall under the .env threshold');
  assert.ok(combineImportance({}) < 0.6, 'husk must fall under the config default');
});

test('SYSTEM_PROMPT keeps `components` after summary/content (tier 4 depends on it)', () => {
  // Load-bearing COUPLING, not style. Tier 4 ships no husk check because a
  // prefix reaching `components` necessarily already carries summary+content.
  // Hoisting `components` above them silently converts the recovery from
  // "salvages a complete memory" into "stores a body-less husk", and nothing
  // else in the system would report it.
  const shape = extractorSrc.slice(
    extractorSrc.indexOf('You MUST output a single JSON object'),
    extractorSrc.indexOf('Entity rules:'),
  );
  assert.ok(shape.length > 200, 'could not locate the prompt shape block');

  const at = (k: string) => {
    const i = shape.indexOf('"' + k + '"');
    assert.ok(i !== -1, `prompt shape no longer declares "${k}"`);
    return i;
  };
  assert.ok(at('summary') < at('components'), '"summary" must precede "components"');
  assert.ok(at('content') < at('components'), '"content" must precede "components"');
});

test('tier 4 is wired on `raw`, NOT composed with repairJson (that loses confidence)', () => {
  // repairJson slices to the LAST `}`, which in a truncated body is an inner
  // brace — the components object — so the composed form silently drops
  // `confidence` and anything after it. Both halves asserted: the right call
  // present AND the wrong one absent.
  assert.match(extractorCode, /repairTruncatedJson\(raw\)/,
    'tier 4 must be called on the untouched response');
  assert.ok(!/repairTruncatedJson\(\s*repairJson/.test(extractorCode),
    'composing with repairJson truncates at an inner brace and loses fields');
});

test('tier 4 was ADDED after tier 3, not substituted for it', () => {
  // Tier 3 already recovers 12/day. Replacing it would trade one population of
  // losses for another while looking like a pure win.
  //
  // Assert the INVOCATION, not the identifier. `/repairTruncatedTail\(/` alone
  // also matches the function DECLARATION 270 lines up, so deleting the call
  // left this test green — caught by mutation M3. Same dead-assertion class as
  // matching a comment: the test was reading a definition, not a usage.
  assert.match(
    extractorCode, /JSON\.parse\(repairTruncatedTail\(repairJson\(raw\)\)\)/,
    'the tier-3 call site must survive, not merely its declaration',
  );
  assert.match(
    extractorCode, /incrementMetric\('memory_extractor\.truncated\.recovered'/,
    'the tier-3 metric CALL must survive',
  );
});

test('the two recovery kinds stay separately countable', () => {
  // "cut in the trailing arrays" and "cut anywhere else" have different fixes
  // (tune the cap vs. provider-side). One shared counter hides which is growing
  // — the exact blindness classifyTruncation exists to undo.
  assert.match(extractorCode, /truncated\.recovered_structural/);
  assert.notEqual(
    extractorCode.indexOf("truncated.recovered'"),
    extractorCode.indexOf('truncated.recovered_structural'),
  );
});


// ---------------------------------------------------------------------------
// The retry-preserving completeness gate
//
// Measured: 60.6% of cut positions land BEFORE `components`. Accepting those
// sent them to `importance < threshold`, which RETURNS rather than throws, so
// the job completed and never retried -- reintroducing the permanent-silent-loss
// bug the TransientExtractionError throw exists to prevent. These pin the
// distinction, because both gates reject a husk and only one preserves a retry.
// ---------------------------------------------------------------------------

test('reachedConfidence accepts a finished body and rejects an early cut', () => {
  assert.equal(reachedConfidence({ title: 't', components: { relevance: 0.9 }, confidence: 0.8 }), true);
  assert.equal(reachedConfidence({ title: 't' }), false, 'no confidence -> unfinished');
  assert.equal(reachedConfidence({ title: 't', confidence: null }), false);
  // Non-numeric confidence cannot have come from a finished emit of the key.
  assert.equal(reachedConfidence({ title: 't', confidence: 'oops' }), false);
  // Total on junk: it runs on a failure branch, so it must never throw.
  for (const junk of [null, undefined, 0, '', 'x', [], true]) {
    assert.doesNotThrow(() => reachedConfidence(junk));
    assert.equal(reachedConfidence(junk), false, `accepted junk: ${JSON.stringify(junk)}`);
  }
  assert.equal(reachedConfidence({ confidence: 0 }), true, '0 is a real emitted value');
});

test('a cut INSIDE components is refused, so nothing is stored mis-scored', () => {
  // THE REGRESSION THIS GATE EXISTS FOR (A.S.A.G.I review, MAJOR 3).
  // The previous gate asked only whether `components` had STARTED, so it
  // accepted this. Only `relevance` survived the cut, and combineImportance
  // defaults every absent key to 0/0.5 -- it cannot tell "the model judged this
  // 0" from "the response was cut before this key existed". The result is a
  // systematically DEPRESSED score on a body that is complete.
  // Measured over every cut position of a realistic response: 55 memories
  // stored with a WRONG score, 17 good bodies discarded by the depressed score.
  // Gating on `confidence` instead: 0 mis-scored.
  const midComponents =
    '{"memorable":true,"type":"procedural","title":"Real lesson",'
    + '"summary":"A complete summary.","content":"A complete body.",'
    + '"tags":["a"],"components":{"relevance":0.9,"usefulness":0.8';
  // NB the trailing comma/second key matters: cutting mid-NUMBER (`...0.9` with
  // nothing after) makes the walker drop `components` wholesale, because an
  // unterminated number could have been 0.95. That conservatism is correct, but
  // it is NOT the dangerous case -- the dangerous case is a cut after a
  // COMPLETE value, where a partial object survives and looks scoreable.
  const r = repairTruncatedJson(midComponents);
  assert.ok(r, 'premise: it IS structurally recoverable');
  const v = r!.value as { components?: object; title?: string };
  assert.ok(v.components && typeof v.components === 'object',
    'premise: the OLD components gate would have accepted this');
  assert.ok(v.title, 'premise: the body really is complete, so this is not a husk');
  assert.equal(
    reachedConfidence(r!.value), false,
    'a cut inside components must be refused: its score would come from partial data',
  );
});

test('an unescaped quote cannot smuggle a truncated field past the gate', () => {
  // A.S.A.G.I raised this as a credible-but-unverified risk: a model emitting an
  // UNESCAPED quote inside a string. The walker sees it as CLOSING the string and
  // reinterprets the remainder as structure, so in principle it could land on a
  // document that parses, reaches the gate, and carries a silently truncated
  // earlier field -- undetectable downstream, and worse than discarding.
  //
  // It does not happen, and the reason is worth keeping: corruption makes the
  // last legal close position land EARLIER, not later, so the recovery stops
  // before `confidence` was ever emitted and the gate refuses.
  //
  // HONEST SCOPE, so nobody over-trusts this test: it does NOT discriminate
  // between the confidence gate and the older components one -- both refuse
  // these inputs, because corruption truncates before either key survives
  // (verified by mutation). What it catches is a gate that becomes PERMISSIVE
  // (verified: it goes red when reachedConfidence is stubbed to `true`). A
  // regression in the WALKER's string tracking is caught by test:json-repair
  // instead, which is where that invariant lives.
  const corrupted = [
    '{"title":"T","summary":"S","content":"he said "hello" to me","components":{"relevance":0.9},"confidence":0.8}',
    '{"title":"T","summary":"S","content":"he said "hello","components":{"relevance":0.9},"confidence":0.8',
    '{"title":"T","summary":"a "quoted" word","content":"body","components":{"relevance":0.9},"confidence":0.7',
  ];
  for (const raw of corrupted) {
    const r = repairTruncatedJson(raw);
    if (!r) continue; // refused outright is also safe
    assert.equal(
      reachedConfidence(r.value), false,
      `an unescaped quote reached the gate with a truncated body: ${JSON.stringify(r.value)}`,
    );
  }
});

test('an early-cut recovery keeps the retry instead of reporting success', () => {
  // The same husk sample as above: structurally recoverable, body incomplete.
  const earlyCut =
    '{"memorable":true,"type":"insight","title":"Half-written lesson",'
    + '"summary":"It began to say something.","content":"And then it stop';
  const r = repairTruncatedJson(earlyCut);
  assert.ok(r, 'premise: it IS structurally recoverable');
  assert.equal(
    reachedConfidence(r!.value), false,
    'must be refused here, where the fallthrough still throws for a transient cause',
  );
});

test('acceptance is gated on `usable`, not merely on a non-null recovery', () => {
  // `if (!rescue)` would accept every early cut and hand it to the importance
  // gate, whose FORCE_NULL silently completes the job.
  assert.match(extractorCode, /const usable = !!rescue && reachedConfidence\(rescue\.value\)/,
    'the completeness gate must be part of the acceptance predicate');
  assert.match(extractorCode, /if \(!usable\) \{/,
    'the fallthrough must branch on !usable, not !rescue');
  assert.ok(!/if \(!rescue\) \{/.test(extractorCode),
    'a bare !rescue branch would swallow the retry for 60.6% of cuts');
  // The weaker gate must not come back: it admitted mid-components cuts.
  assert.ok(!/reachedComponents\(/.test(extractorCode),
    'reachedComponents admitted cuts inside components -> mis-scored stores');
});

test('the unrecoverable signal distinguishes partial from structureless', () => {
  // Same disposition (retry), different diagnosis: a rising `partial` share
  // means responses die EARLY (provider) rather than run long (token cap).
  assert.match(extractorCode, /const partial = !!rescue;/);
  assert.match(extractorCode, /incrementMetric\('memory_extractor\.truncated\.unrecoverable', \{\s*\n?\s*cause, partial,/,
    'the unrecoverable metric must carry `partial`');
});

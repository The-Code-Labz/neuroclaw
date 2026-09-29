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
  TransientExtractionError, isTransientExtractionError,
} from './memory-extractor';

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

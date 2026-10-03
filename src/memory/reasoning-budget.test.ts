// Guards the MiniMax reasoning-budget suppressor and the dream token caps.
//
// WHY THIS FILE EXISTS
// MiniMax-M3 is a reasoning model whose thinking tokens come out of the SAME
// `max_tokens` budget as the answer. When thinking exhausts that budget the provider
// returns `finish_reason: 'length'` with an EMPTY body — HTTP 200, no error, nothing
// thrown. The job layer records a completed job and the exchange is dropped.
//
// MEASURED (production, first 48h after the memory callers moved onto MiniMax,
// 2026-10-01..03):
//
//   memory_extractor.truncated.unrecoverable   5x  of 395 calls  (1.3%)
//   dream_cycle.analysis.unparseable           2x  of  65 calls  (3.1%)
//   worst case: reasoningTokens 4000 / maxTokens 4000, rawLength 0
//
// This class did not exist on the previous provider. gemini-2.5-flash-lite does not
// reason, so `length` always meant real content was truncated and a partial body was
// there to salvage. The regression came from swapping a reasoning model in underneath
// a budget that had been sized for a non-reasoning one.
//
// WHY SOURCE GUARDS AS WELL AS UNIT TESTS
// Two separate invisibility problems, neither observable behaviourally:
//
//  1. WHICH KEY REACHES THE WIRE. OpenAI-compatible endpoints silently DROP
//     unrecognised parameters, so a typo'd, wrongly-nested, or proxy-stripped knob
//     still returns a perfectly normal completion. That exact shape already bit us:
//     `chat_template_kwargs` looked applied in a local probe and was being stripped
//     by LiteLLM before it reached the model. A test that only asserts "the call
//     succeeded" cannot tell suppression from no suppression.
//
//  2. WHICH VALUE. Measured against api.minimax.io on 2026-10-03, same prompt at
//     max_tokens 300:
//
//       control                      reasoningTokens 111  -> <think> emitted
//       reasoning_effort: 'low'      reasoningTokens 156  -> <think> emitted (WORSE)
//       reasoning_effort: 'minimal'  reasoningTokens 108  -> <think> emitted
//       chat_template_kwargs         reasoningTokens  42  -> <think> emitted
//       reasoning_effort: 'none'     reasoningTokens   0  -> clean JSON
//       thinking: {type:'disabled'}  reasoningTokens   0  -> fields came back EMPTY
//
//     Only 'none' works. 'low' is the value a reader would reach for — it is in the
//     SDK's type union while 'none' is not — and it makes things worse. And
//     `thinking:{type:'disabled'}` zeroes reasoning but degraded the answer to
//     `{"memorable":false,"type":"","title":""}`: a plausible-shaped empty result no
//     parser would reject, which is worse than the bug it fixes.
//
// WHY THE TWO CALLERS GET DIFFERENT FIXES
// Suppressing reasoning is not free. On an 11.4k-token transcript it cut analytical
// yield from 11 findings to 8. The extractor renders ONE verdict, so suppression is
// safe there (6/6 on the keep/refuse rubric, with and without). dream:analyze exists
// to find as much as it can, so it keeps its reasoning and gets budget headroom
// instead. These guards pin that asymmetry as deliberate — otherwise the next reader
// "harmonises" the two callers and silently costs dream a third of its findings.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { minimaxCreateParams, type BgChatOpts } from '../agent/openai-client';
import type OpenAI from 'openai';

// __dirname-anchored: these must resolve from the test file's own location, not the
// shell's cwd, or the guards pass vacuously when run from a different directory.
const SRC = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

/**
 * Strip comments before matching.
 *
 * Without this, a guard matches the PROSE that explains the rule as readily as code
 * that breaks it — so documenting "deliberately does NOT suppressReasoning" fails the
 * very test asserting that. A guard that fires on its own explanation trains the next
 * reader to delete the guard.
 */
const CODE = (rel: string) => SRC(rel)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

type Params = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

function baseArgs(): Params {
  return {
    model: 'placeholder-overridden-by-lane',
    max_tokens: 4000,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'USER' },
    ],
  } as Params;
}

const asRec = (p: Params) => p as unknown as Record<string, unknown>;

// ---------------------------------------------------------------- behaviour

test('suppressReasoning puts reasoning_effort=none on the wire', () => {
  const p = minimaxCreateParams(baseArgs(), 'MiniMax-M3', { suppressReasoning: true });
  assert.equal(asRec(p).reasoning_effort, 'none',
    'the suppressor must reach the provider as reasoning_effort:"none"');
});

test('the value is exactly "none" — "low" and "minimal" measurably do NOT suppress', () => {
  const p = asRec(minimaxCreateParams(baseArgs(), 'MiniMax-M3', { suppressReasoning: true }));
  assert.notEqual(p.reasoning_effort, 'low',
    "'low' RAISED reasoning tokens 111 -> 156 in measurement; it is not a safe substitute");
  assert.notEqual(p.reasoning_effort, 'minimal', "'minimal' still emitted a <think> block");
  assert.equal(p.reasoning_effort, 'none');
});

test('it is a TOP-LEVEL param, not nested under thinking/chat_template_kwargs', () => {
  // Nesting is the failure mode that already cost us a turn: a wrongly-nested knob is
  // dropped by the proxy and the call still returns 200.
  const p = asRec(minimaxCreateParams(baseArgs(), 'MiniMax-M3', { suppressReasoning: true }));
  assert.ok(!('chat_template_kwargs' in p),
    'chat_template_kwargs was measured to be stripped by the LiteLLM proxy');
  assert.ok(!('thinking' in p),
    'thinking:{type:"disabled"} zeroes reasoning but returns EMPTY fields — worse than the bug');
});

test('omitting the flag sends NO reasoning key at all', () => {
  // Must be absent, not null/false: eight other callers share this lane and were never
  // asked about having their reasoning suppressed.
  for (const opts of [{}, { preferMinimax: true }, { suppressReasoning: false }] as BgChatOpts[]) {
    const p = asRec(minimaxCreateParams(baseArgs(), 'MiniMax-M3', opts));
    assert.ok(!('reasoning_effort' in p),
      `reasoning_effort must be absent for opts ${JSON.stringify(opts)}, not present-and-falsy`);
  }
});

test('the lane model always wins over args.model, suppressed or not', () => {
  for (const suppress of [true, false]) {
    const p = minimaxCreateParams(baseArgs(), 'MiniMax-M3', { suppressReasoning: suppress });
    assert.equal(p.model, 'MiniMax-M3');
  }
});

test('caller args survive untouched, and streaming stays off', () => {
  const p = asRec(minimaxCreateParams(baseArgs(), 'MiniMax-M3', { suppressReasoning: true }));
  assert.equal(p.max_tokens, 4000, 'the budget must not be rewritten by the suppressor');
  assert.equal(p.temperature, 0.2);
  assert.deepEqual(p.response_format, { type: 'json_object' });
  assert.equal((p.messages as unknown[]).length, 2);
  assert.equal(p.stream, false, 'bgChatCompletion is the NON-streaming path');
});

test('the input object is not mutated', () => {
  // Shared-object mutation would leak the suppressor onto a retry or a fallback call.
  const args = baseArgs();
  minimaxCreateParams(args, 'MiniMax-M3', { suppressReasoning: true });
  assert.ok(!('reasoning_effort' in asRec(args)), 'caller args must be treated as immutable');
  assert.equal(args.model, 'placeholder-overridden-by-lane');
});

// ------------------------------------------------------------- source guards

test('suppression is applied on the MiniMax lane ONLY, never the gemini fallback', () => {
  const src = CODE('../agent/openai-client.ts');
  // Anchored explicitly: slice(-1) on a missing match yields a 1-char string, so a
  // `length > 0` check would pass vacuously after geminiLane is renamed.
  const at = src.indexOf('function geminiLane');
  assert.notEqual(at, -1,
    'geminiLane not found — rename it here too, or this guard silently stops checking');
  const gemini = src.slice(at);
  assert.ok(!/reasoning_effort/.test(gemini),
    'flash-lite has no reasoning phase; forwarding a knob it ignores is how a dead ' +
    'parameter gets mistaken for a working one (cf. MEMORY_EXTRACT_MODEL)');
});

test('both memory-extractor call sites carry suppressReasoning', () => {
  const src = CODE('./memory-extractor.ts');
  const sites = src.match(/label:\s*'memory-extractor'/g) ?? [];
  assert.equal(sites.length, 2, 'expected exactly 2 extractor bg call sites');
  // Count rather than spot-check: the fallback site is the one a reader forgets, and a
  // reasoning overrun there loses the memory just as permanently.
  const flagged = src.match(/suppressReasoning:\s*true/g) ?? [];
  assert.equal(flagged.length, 2,
    'every memory-extractor call site must suppress reasoning, including the ' +
    'antigravity-failure fallback path');
});

test('dream:analyze deliberately does NOT suppress reasoning', () => {
  const src = CODE('./dream-cycle.ts');
  assert.ok(!/suppressReasoning/.test(src),
    'suppressing thinking cut dream yield 11 findings -> 8 on an 11.4k transcript. ' +
    'dream buys budget safety with headroom (ANALYSIS_MAX_TOKENS), not with silence. ' +
    'If you are adding it here to match the extractor, re-measure yield first.');
});

test('dream caps exceed the worst reasoning spend actually observed', () => {
  const src = CODE('./dream-cycle.ts');
  const analysis = Number(/const ANALYSIS_MAX_TOKENS = (\d+)/.exec(src)?.[1]);
  const plan     = Number(/const PLAN_MAX_TOKENS = (\d+)/.exec(src)?.[1]);
  // 4000 was the observed reasoning spend that left rawLength 0 — and it was CAPPED
  // there, so the true requirement is unknown and >= 4000. A cap at or below that
  // value cannot fit reasoning plus a body.
  assert.ok(analysis > 4000,
    `ANALYSIS_MAX_TOKENS=${analysis} must exceed the 4000 reasoning tokens that ` +
    'produced an empty body in production');
  assert.ok(plan > 3000,
    `PLAN_MAX_TOKENS=${plan} must exceed the 3000 cap that was 79% consumed by reasoning`);
  assert.notEqual(analysis, plan,
    'kept distinct so a truncation log reports the budget the call actually requested');
});

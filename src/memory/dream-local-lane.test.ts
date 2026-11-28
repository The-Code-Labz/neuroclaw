// Dream-cycle LOCAL lane — wiring + anti-repetition wire shape.
//
// WHY THESE GUARDS EXIST
//
// 1. WIRE SHAPE IS UNTESTABLE BEHAVIOURALLY. The point of `localCreateParams` is
//    WHICH key reaches the LiteLLM proxy. An unrecognised or wrongly-nested
//    sampling parameter is silently dropped by most OpenAI-compatible endpoints,
//    so a request carrying a typo returns a perfectly normal completion and a
//    green behavioural test. That shape already cost this deployment a turn:
//    `chat_template_kwargs` looked applied in a local probe and LiteLLM was
//    stripping it before it reached the GPU.
//
//    `frequency_penalty` was verified ON THE WIRE 2026-11-26 against
//    bumblebee/qwen3.5-9b, temperature 0, prompt chosen to invite repetition:
//        absent   -> 20 repeats of the same token, sha 548c2ad25d912f5d
//        0.0      -> 20 repeats, sha 548c2ad25d912f5d  (IDENTICAL => true no-op)
//        2.0      ->  5 repeats, sha b97fcf340562a538  (different => honored)
//    So the proxy does NOT strip it, and 0 is behaviourally absent. That is why
//    omitting on 0 is safe, and why the penalty is a real mitigation here rather
//    than a decorative knob.
//
// 2. WHY THE LANE NEEDS ANTI-REPETITION AT ALL. 2026-11-18:
//    litellm/bumblebee/qwen3.5-9b degenerated inside a SINGLE completion —
//    step_count=1, 10,216 output tokens over 259s, the same half-dozen sentences
//    repeated ~80 times. The Agents SDK plane was given maxTokensLitellm +
//    frequencyPenaltyLitellm for exactly that failure; bgChatCompletion's local
//    lane spread `args` verbatim and inherited neither. dream:analyze runs at an
//    8000-token budget, where a degenerate response is both expensive and
//    unparseable — the same lost-analysis outcome as the reasoning overrun that
//    ANALYSIS_MAX_TOKENS was raised to fix, from a different cause.
//
// 3. WHY IT IS LANE-SCOPED, NOT AN `args` FIELD. The local lane spreads `args`
//    and, on failure with `fallbackToRemote`, THE SAME `args` continue into the
//    remote lane. A penalty set by the caller would therefore also be applied to
//    MiniMax/Gemini — stacks not observed to degenerate, where damping a
//    thinking-heavy model's distribution is an unmeasured quality change. Same
//    reasoning and same shape as `suppressReasoning` living inside
//    `minimaxCreateParams`.
//
// 4. WHY DREAM_LOCAL_MODEL IS A NEW NAME. DREAM_MODEL is live-but-INERT in
//    production (set to a gpt-4.1-mini id, reaches nothing, because
//    bgChatCompletion ignores args.model on every lane). Repurposing it would
//    start routing an existing deployment on a value nobody chose for this
//    purpose — and at a model that is not registered on the local proxy at all.
//    Exactly the precedent MEMORY_EXTRACT_LOCAL_MODEL set next to the equally
//    dead MEMORY_EXTRACT_MODEL.
//
// MEASURED YIELD (2026-11-26), real exported ANALYSIS_SYSTEM, real 64,000-char
// transcript (17,937 prompt tokens — the TRANSCRIPT_BUDGET_CHARS worst case):
//        local 9b, no penalty  -> finish=stop, 1454/8000 tok, JSON ok, 26 findings
//        local 9b, penalty 0.4 -> finish=stop, 1351/8000 tok, JSON ok, 24 findings
//    Against the 11-findings baseline this file's sibling (reasoning-budget)
//    records for the remote lane. n=1 per arm, so the 26-vs-24 delta is NOT
//    established as a real cost — do not cite it as one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localCreateParams, type BgChatOpts } from '../agent/openai-client';
import type OpenAI from 'openai';

// __dirname-anchored: these must resolve from the test file's own location, not
// the shell's cwd, or the guards pass vacuously when run from another directory.
const SRC = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

/**
 * Strip comments before matching.
 *
 * Without this a guard matches the PROSE explaining the rule as readily as code
 * that breaks it — so this file's own header, which quotes `frequency_penalty`
 * and `transport: 'minimax'` while explaining them, would satisfy or trip its
 * own assertions. Line-based for the `//` form rather than a regex that treats
 * `/*` inside a string literal as a comment opener.
 */
const CODE = (rel: string) => SRC(rel)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

type Params = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

function baseArgs(extra: Partial<Params> = {}): Params {
  return {
    model: 'placeholder-overridden-by-lane',
    max_tokens: 8000,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'USER' },
    ],
    ...extra,
  } as Params;
}

const asRec = (p: Params) => p as unknown as Record<string, unknown>;

// ---------------------------------------------------------------- behaviour

test('localFrequencyPenalty puts frequency_penalty on the wire', () => {
  const p = asRec(localCreateParams(baseArgs(), 'bumblebee/qwen3.5-9b',
    { localFrequencyPenalty: 0.4 }));
  assert.equal(p.frequency_penalty, 0.4,
    'the mitigation must reach the proxy as a TOP-LEVEL frequency_penalty');
});

test('it is top-level, not nested under a provider-specific wrapper', () => {
  // Nesting is the failure mode that already cost a turn: a wrongly-nested knob
  // is dropped by the proxy and the call still returns 200.
  const p = asRec(localCreateParams(baseArgs(), 'bumblebee/qwen3.5-9b',
    { localFrequencyPenalty: 0.4 }));
  assert.ok(!('chat_template_kwargs' in p),
    'chat_template_kwargs was MEASURED to be stripped by the LiteLLM proxy');
  assert.ok(!('extra_body' in p), 'extra_body is a client-side convention, not a wire key here');
  assert.ok(!('sampling' in p), 'there is no nested sampling object in the OpenAI-compat schema');
});

test('absent / zero / NaN send NO frequency_penalty key at all', () => {
  // Must be ABSENT, not present-and-zero. Verified on the wire that 0 is a true
  // no-op for this proxy, but some OpenAI-compatible upstreams treat a
  // present-but-zero sampling knob differently from an absent one, and this lane
  // is shared with the memory extractor — which has run 5 days at zero failures
  // with no penalty and was never asked to acquire one.
  const cases: BgChatOpts[] = [
    {},
    { preferLocal: true },
    { localFrequencyPenalty: 0 },
    { localFrequencyPenalty: Number.NaN },   // parseFloat on a typo'd env value
    { localFrequencyPenalty: undefined },
  ];
  for (const opts of cases) {
    const p = asRec(localCreateParams(baseArgs(), 'bumblebee/qwen3.5-9b', opts));
    assert.ok(!('frequency_penalty' in p),
      `frequency_penalty must be absent for opts ${JSON.stringify(opts)}, ` +
      'not present-and-falsy — a NaN would serialise as null');
  }
});

test('a caller that set its own frequency_penalty WINS over the lane default', () => {
  // The injected value is a lane DEFAULT, not an override. Silently replacing a
  // deliberate per-prompt setting with a global default is how a tuned call
  // quietly stops being tuned.
  const p = asRec(localCreateParams(baseArgs({ frequency_penalty: 1.1 }),
    'bumblebee/qwen3.5-9b', { localFrequencyPenalty: 0.4 }));
  assert.equal(p.frequency_penalty, 1.1, "the caller's explicit value must survive");
});

test('an explicit caller ZERO is honored as opting OUT, not treated as unset', () => {
  // 0 from a caller is a decision ("I measured this and want no damping"); 0 from
  // config is "feature off". Conflating them would re-apply the default to a
  // caller that deliberately disabled it.
  const p = asRec(localCreateParams(baseArgs({ frequency_penalty: 0 }),
    'bumblebee/qwen3.5-9b', { localFrequencyPenalty: 0.4 }));
  assert.equal(p.frequency_penalty, 0,
    'an explicit 0 is an opt-out and must not be overwritten by the lane default');
});

test('the lane model always wins over args.model', () => {
  for (const fp of [undefined, 0.4]) {
    const p = localCreateParams(baseArgs(), 'bumblebee/qwen3.5-9b',
      { localFrequencyPenalty: fp });
    assert.equal(p.model, 'bumblebee/qwen3.5-9b',
      'args.model is ignored on EVERY bgChatCompletion lane (openai-client.ts)');
  }
});

test('caller args survive untouched, and streaming stays off', () => {
  const p = asRec(localCreateParams(baseArgs(), 'bumblebee/qwen3.5-9b',
    { localFrequencyPenalty: 0.4 }));
  assert.equal(p.max_tokens, 8000, 'the budget must not be rewritten by the mitigation');
  assert.equal(p.temperature, 0.2);
  assert.deepEqual(p.response_format, { type: 'json_object' });
  assert.equal((p.messages as unknown[]).length, 2);
  assert.equal(p.stream, false, 'bgChatCompletion is the NON-streaming path');
});

test('the input object is not mutated', () => {
  // Shared-object mutation would leak the penalty onto the REMOTE fallback call,
  // which reuses the same `args` by design — the exact cross-lane contamination
  // this function exists to prevent.
  const args = baseArgs();
  localCreateParams(args, 'bumblebee/qwen3.5-9b', { localFrequencyPenalty: 0.4 });
  assert.ok(!('frequency_penalty' in asRec(args)), 'caller args must be treated as immutable');
  assert.equal(args.model, 'placeholder-overridden-by-lane');
});

// ------------------------------------------------------------- source guards

test('the local lane CALLS localCreateParams — it must not spread args directly', () => {
  // The regression this catches is silent: reverting to `{ ...args, model }`
  // drops the penalty while every behavioural test above still passes, because
  // they call localCreateParams directly rather than through the lane.
  const src = CODE('../agent/openai-client.ts');
  const at = src.indexOf('if (opts.preferLocal)');
  assert.notEqual(at, -1,
    'preferLocal branch not found — rename it here too, or this guard stops checking');
  // Bounded to the local branch: the next lane check terminates it, so a later
  // lane's own spread cannot satisfy this assertion.
  const end = src.indexOf('if (opts.preferMinimax)', at);
  assert.notEqual(end, -1, 'preferMinimax branch not found — the slice below would be unbounded');
  const lane = src.slice(at, end);
  assert.ok(/localCreateParams\(/.test(lane),
    'the local lane must build its params through localCreateParams, or the ' +
    'anti-repetition mitigation is silently dropped');
  assert.ok(!/\{\s*\.\.\.args,\s*model,\s*stream:/.test(lane),
    'a raw args spread here bypasses the mitigation while all behavioural tests stay green');
});

test('the penalty is applied on the LOCAL lane ONLY, never minimax or gemini', () => {
  const src = CODE('../agent/openai-client.ts');
  for (const fn of ['function geminiLane', 'export function minimaxCreateParams']) {
    const at = src.indexOf(fn);
    // Anchored explicitly: slice(-1) on a missing match yields a 1-char string,
    // so a bare truthiness check would pass vacuously after a rename.
    assert.notEqual(at, -1, `${fn} not found — rename it here too, or this guard stops checking`);
    const body = src.slice(at, at + 1200);
    assert.ok(!/frequency_penalty/.test(body),
      `${fn} must not carry frequency_penalty: those stacks are not observed to ` +
      'degenerate, and damping a thinking-heavy model is an unmeasured quality change');
  }
});

test('both dream bg call sites carry the full local-lane triple', () => {
  const src = CODE('./dream-cycle.ts');
  const sites = src.match(/label:\s*'dream:(analyze|plan)'/g) ?? [];
  assert.equal(sites.length, 2, 'expected exactly 2 dream bg call sites');
  // Counted rather than spot-checked: dream:plan is the one a reader forgets,
  // and it is the site with the WORSE failure profile — one call per night, so a
  // single loss costs a whole day's consolidation plan.
  for (const [key, re] of [
    ['preferLocal',      /preferLocal:\s*!!localModel/g],
    ['fallbackToRemote', /fallbackToRemote:\s*!!localModel/g],
    ['localFrequencyPenalty', /localFrequencyPenalty:\s*config\.dream\.localFrequencyPenalty/g],
  ] as const) {
    assert.equal((src.match(re) ?? []).length, 2,
      `every dream call site must pass ${key}, including dream:plan`);
  }
});

test('neither dream call site hardcodes transport:minimax any more', () => {
  const src = CODE('./dream-cycle.ts');
  assert.ok(!/transport:\s*'minimax'\s*,/.test(src),
    "a hardcoded 'minimax' label files every local-lane failure under minimax in " +
    'the dream_cycle.* metrics — and the local/remote split is exactly what anyone ' +
    'evaluating this lane would query');
  assert.equal((src.match(/transport:\s*localModel\s*\?\s*'litellm'\s*:\s*'minimax'/g) ?? []).length, 2,
    'both sites must label the lane they actually requested');
});

test('DREAM_LOCAL_MODEL is a distinct env var, not a repurposed DREAM_MODEL', () => {
  const src = CODE('../config.ts');
  assert.ok(/localModel:\s*process\.env\.DREAM_LOCAL_MODEL/.test(src),
    'the local lane must read its OWN env var');
  // DREAM_MODEL must still exist and still be read into `model` — it is dead on
  // this path, and keeping it visibly dead is what makes it diagnosable rather
  // than quietly acquiring a second meaning.
  assert.ok(/model:\s*process\.env\.DREAM_MODEL/.test(src),
    'DREAM_MODEL must remain mapped to `model`, not be silently retargeted');
});

test('unset DREAM_LOCAL_MODEL means the local lane is OFF, not a bare-true preferLocal', () => {
  const src = CODE('./dream-cycle.ts');
  // `preferLocal: true` with no model throws a MISCONFIGURATION error inside
  // bgChatCompletion (deliberately — it must not be laundered into a silent
  // remote call). Hardcoding true would therefore break every nightly run on a
  // deployment that never set the var.
  assert.ok(!/preferLocal:\s*true/.test(src),
    'preferLocal must be derived from localModel: a bare `true` with no model ' +
    'throws by design and would break every deployment that has not opted in');
  assert.equal((src.match(/const localModel = config\.dream\.localModel/g) ?? []).length, 2,
    'both call sites must resolve localModel from config, not from args.model');
});

test('the misconfiguration guard in bgChatCompletion is still unconditional', () => {
  // This is what makes `fallbackToRemote` safe to set here: a BAD CONFIG must
  // throw, never degrade. If it ever learns to fall back, a typo'd
  // DREAM_LOCAL_MODEL silently serves every nightly analysis from the cloud
  // while the logs report a healthy local pilot.
  const src = CODE('../agent/openai-client.ts');
  const at  = src.indexOf('if (opts.preferLocal)');
  const end = src.indexOf('if (opts.preferMinimax)', at);
  const lane = src.slice(at, end);
  assert.ok(/if\s*\(!config\.litellm\.enabled\s*\|\|\s*!model\)/.test(lane),
    'the enabled/model precondition must remain');
  assert.ok(/throw new Error\(/.test(lane),
    'bad config must THROW, not degrade — a silent remote substitution is how a ' +
    'local pilot is believed to work while every call is served from the cloud');
});

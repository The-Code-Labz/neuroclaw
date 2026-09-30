// MiniMax → gemini fallback on the background lane (2026-09-30).
//
// WHY: memory-extractor and dream:analyze were moved off OpenRouter gemini onto
// MiniMax-M3, which is a flat-fee SUBSCRIPTION with finite usage windows rather
// than metered capacity. Those two callers populate long-term memory, so an
// outage or a quota trip must degrade, not silently stop writing memories.
//
// Two properties are load-bearing and neither is visible from a happy-path test:
//   1. The fallback must NOT leak to the seven pre-existing `preferMinimax`
//      callers, whose hard failure is a correct and deliberate signal.
//   2. A client-side ABORT must never fall back — that would resurrect a call
//      the user cancelled and bill it to a second provider.
//
// Run with:  npx tsx --test src/agent/minimax-fallback.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shouldPreemptMinimax, shouldFallbackAfterMinimaxError } from './openai-client';

const SRC = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

describe('shouldPreemptMinimax — quota/health pre-check', () => {
  it('diverts to gemini when minimax is in cooldown and the caller opted in', () => {
    assert.equal(shouldPreemptMinimax({ fallbackToGemini: true }, false), true);
  });

  it('calls minimax normally when it is healthy', () => {
    assert.equal(shouldPreemptMinimax({ fallbackToGemini: true }, true), false);
  });

  // A caller with no fallback target must still ATTEMPT the call: a soft health
  // signal can be stale, and failing on it would turn an advisory into an outage.
  it('never pre-empts a caller that did not opt in, even in cooldown', () => {
    assert.equal(shouldPreemptMinimax({}, false), false);
    assert.equal(shouldPreemptMinimax({ preferMinimax: true }, false), false);
  });
});

describe('shouldFallbackAfterMinimaxError — post-error decision', () => {
  const serverErr = Object.assign(new Error('503 upstream unavailable'), { status: 503 });
  const quotaErr  = Object.assign(new Error('429 quota exceeded'),        { status: 429 });
  const badReq    = Object.assign(new Error('400 invalid params'),        { status: 400 });

  it('falls back on provider-side failures when opted in', () => {
    for (const err of [serverErr, quotaErr, badReq]) {
      assert.equal(shouldFallbackAfterMinimaxError({ fallbackToGemini: true }, err), true,
        `expected fallback for: ${(err as Error).message}`);
    }
  });

  it('rethrows for callers that did not opt in — no silent widening', () => {
    for (const err of [serverErr, quotaErr, badReq]) {
      assert.equal(shouldFallbackAfterMinimaxError({}, err), false);
      assert.equal(shouldFallbackAfterMinimaxError({ preferMinimax: true }, err), false);
    }
  });

  it('rethrows client-side aborts even when opted in', () => {
    const aborts: unknown[] = [
      Object.assign(new Error('Request was aborted.'), { name: 'AbortError' }),
      Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }),
      new Error('The operation was aborted'),
    ];
    for (const err of aborts) {
      assert.equal(shouldFallbackAfterMinimaxError({ fallbackToGemini: true }, err), false,
        `abort must not fall back: ${(err as Error).message}`);
    }
  });

  it('treats a non-Error rejection as a provider failure, not an abort', () => {
    assert.equal(shouldFallbackAfterMinimaxError({ fallbackToGemini: true }, 'socket hang up'), true);
    assert.equal(shouldFallbackAfterMinimaxError({ fallbackToGemini: true }, undefined), true);
  });
});

describe('lane wiring — the two memory callers', () => {
  // Source-level, because this is the property that cannot be asserted
  // behaviourally without a live provider: these two callers must carry BOTH
  // flags. `preferMinimax` alone would route them to a subscription provider
  // with no degradation path, which is strictly worse than where they started.
  const CALLERS: Array<[string, string]> = [
    ['../memory/memory-extractor.ts', 'memory-extractor'],
    ['../memory/dream-cycle.ts',      'dream:analyze'],
  ];

  for (const [rel, label] of CALLERS) {
    it(`${label} rides preferMinimax WITH fallbackToGemini`, () => {
      const src = SRC(rel);
      const sites = [...src.matchAll(/bgChatCompletion\([\s\S]*?\}\s*,\s*(\{[\s\S]*?\})\s*\)/g)]
        .map(m => m[1])
        .filter(o => o.includes(`'${label}'`));

      assert.ok(sites.length > 0, `no bgChatCompletion call site labelled '${label}' found in ${rel}`);
      for (const opts of sites) {
        assert.match(opts, /preferMinimax:\s*true/,
          `${label} is no longer on the minimax lane — re-evaluate the fallback`);
        assert.match(opts, /fallbackToGemini:\s*true/,
          `${label} is on minimax with NO fallback: a quota trip would silently stop memory writes`);
      }
    });
  }

  it('the fallback stays opt-in — bgChatCompletion must not default it on', () => {
    const src = SRC('./openai-client.ts');
    assert.doesNotMatch(src, /fallbackToGemini\s*[?]{2}\s*true/,
      'fallbackToGemini defaults to true — that silently changes failure semantics for 7 other callers');
    assert.doesNotMatch(src, /fallbackToGemini\s*=\s*true/,
      'fallbackToGemini is being defaulted on rather than passed by the caller');
  });

  it('the gemini lane has no fallback of its own — no cascade loops', () => {
    const src = SRC('./openai-client.ts');
    const lane = src.slice(src.indexOf('function geminiLane'));
    assert.doesNotMatch(lane.slice(0, 900), /getSubAgentMinimaxClient|preferMinimax/,
      'geminiLane routes back toward minimax — a failure could ping-pong between lanes');
  });
});

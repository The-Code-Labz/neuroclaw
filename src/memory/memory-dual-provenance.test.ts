// Guards the DUAL-PROVENANCE merge rule in searchStore().
//
// WHY THIS FILE EXISTS
// searchStore runs two passes — vector then lexical — and merges them into one
// map keyed by memory id. For a row BOTH passes return, it used to do:
//
//     if (merged.has(r.id)) continue;
//
// i.e. keep the vector blend, throw the lexical one away. Both blends share the
// same 0.6/0.4 shape over the same baseline (pinned in memory-lexical-rank.test.ts),
// so that reduces to always preferring `similarity` over `lexRel` — not because
// it is better evidence, but purely because the vector pass happens to run first.
// A keyword-strong row found at moderate cosine was demoted BY the pass that
// corroborated it.
//
// MEASURED (27 ground-truth probes, live 81k corpus, 2026-10-01): restoring the
// vector pass in 6ace468a moved recall@20 0.852 -> 0.889 but recall@1
// 0.407 -> 0.296, because targets that had ranked #1 on their lexical score were
// overwritten by their own weaker vector score. Query "Bumblebee GPU hardware
// specs": a lexical hit at 0.7619 outranked the correct hardware memory, whose
// vector blend was 0.7054.
//
// WHY A SOURCE GUARD AS WELL AS A UNIT TEST: whichever way this rule resolves,
// searchStore still returns a full, correctly-sorted list of real memories. No
// empty result, no throw, no log line. The only symptom is the right answer
// sitting a few places lower — which is precisely how the discard survived a
// green suite. There is no end-to-end assertion that can tell the two apart,
// so the rule is pinned directly and the discard shape is banned at source.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { combineProvenance, type RetrievalHit } from './memory-retriever';

const RETRIEVER = readFileSync(join(__dirname, 'memory-retriever.ts'), 'utf8');
const stripComments = (s: string) =>
  s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

const vectorHit = (score: number): RetrievalHit => ({
  source: 'supabase',
  type: 'semantic',
  title: 'Optimus vs Bumblebee hardware specs corrected',
  summary: 'Bumblebee is a GTX 1060 6GB / 16GB DDR4.',
  score,
  agent_id: 'oracle',
  memory_id: 'c1b313c3',
});

// ── The rule ────────────────────────────────────────────────────────────────

test('keeps the STRONGER of the two passes, not whichever ran first', () => {
  // The real inversion: lexical evidence beat vector evidence and was discarded.
  const out = combineProvenance(vectorHit(0.7054), 0.7619);
  assert.equal(out.score, 0.7619,
    'the stronger lexical score was discarded — this is the recall@1 regression');
});

test('does NOT downgrade when the prior pass scored higher', () => {
  const out = combineProvenance(vectorHit(0.9), 0.3);
  assert.equal(out.score, 0.9,
    'a weak lexical match must never pull down a strong semantic one');
});

test('ties leave the prior hit untouched (no churn)', () => {
  const prior = vectorHit(0.5);
  assert.equal(combineProvenance(prior, 0.5), prior, 'equal scores should not rebuild the hit');
});

test('max(), not average — corroboration must not penalise a strong match', () => {
  // Averaging is the tempting "blend both signals" alternative. It is worse
  // than the bug in the other direction: 0.9 semantic + 0.3 keyword -> 0.6,
  // actively demoting the best match in the set for also matching keywords.
  const out = combineProvenance(vectorHit(0.9), 0.3);
  assert.notEqual(out.score, 0.6, 'scores are being averaged, not maxed');
  assert.equal(out.score, 0.9);
});

test('bounded by the stronger pass — corroboration cannot invent a higher score', () => {
  const out = combineProvenance(vectorHit(0.4), 0.6);
  assert.ok(out.score <= Math.max(0.4, 0.6) + Number.EPSILON,
    'a dual-provenance bonus was added on top; score is no longer comparable with single-pass hits');
});

// ── The silent-drop risk ────────────────────────────────────────────────────

test('preserves every non-score field of the prior hit', () => {
  const prior = vectorHit(0.1);
  const out   = combineProvenance(prior, 0.9);
  for (const k of Object.keys(prior) as Array<keyof RetrievalHit>) {
    if (k === 'score') continue;
    assert.deepEqual(out[k], prior[k], `field "${k}" was dropped when the score was raised`);
  }
});

test('never mutates the prior hit', () => {
  const prior = vectorHit(0.2);
  combineProvenance(prior, 0.95);
  assert.equal(prior.score, 0.2, 'prior was mutated in place — the map entry would alias it');
});

// ── Source guards ───────────────────────────────────────────────────────────

test('the bare discard shape is gone from the lexical loop', () => {
  const code = stripComments(RETRIEVER);
  assert.equal(
    /if\s*\(\s*merged\.has\(\s*r\.id\s*\)\s*\)\s*continue\s*;/.test(code), false,
    'searchStore discards the lexical score for dual-provenance rows again. That keeps the ' +
    'vector blend purely because the vector pass runs first, and regresses recall@1 ' +
    '(measured 0.407 -> 0.296 on 27 probes). Use combineProvenance().',
  );
});

test('the lexical loop actually routes dual-provenance rows through combineProvenance', () => {
  const code  = stripComments(RETRIEVER);
  const loop  = code.indexOf('for (const r of lexical)');
  const call  = code.indexOf('combineProvenance(', loop);
  assert.ok(loop > -1, 'lexical loop not found');
  assert.ok(call > -1, 'combineProvenance is never called inside the lexical loop — ' +
    'the rule is defined and tested but unreachable from the retrieval path');
});

test('combineProvenance keeps prior and overrides only score (not rebuilt from the lexical row)', () => {
  // Strip FIRST, then locate — an index taken from the unstripped source does
  // not survive comment removal.
  const code = stripComments(RETRIEVER);
  const at   = code.indexOf('export function combineProvenance');
  assert.ok(at > -1, 'combineProvenance is no longer exported from memory-retriever.ts');
  const impl = code.slice(at, code.indexOf('\n}', at));
  assert.ok(/\.\.\.prior/.test(impl),
    'combineProvenance no longer spreads `prior`. Rebuilding the hit from the lexical row ' +
    'silently drops `similarity`, which only the vector-pass row carries.');
});

test('the lexical blend is computed BEFORE the dual-provenance branch', () => {
  // Ordering is load-bearing and separately breakable: an early-exit hoisted
  // back above `const scored` leaves combineProvenance exported, called, and
  // correct — with nothing meaningful to pass it. Every other guard in this
  // file still passes in that state.
  const code  = stripComments(RETRIEVER);
  const loop  = code.indexOf('for (const r of lexical)');
  const end   = code.indexOf('return Array.from(merged.values())', loop);
  const body  = code.slice(loop, end);
  const blend = body.indexOf('const scored');
  const branch = body.indexOf('const prior');
  assert.ok(blend > -1 && branch > -1, 'expected both `scored` and `prior` bindings in the lexical loop');
  assert.ok(
    blend < branch,
    'the dual-provenance branch runs before the lexical blend is computed — ' +
    'the stronger score cannot win because it does not exist yet',
  );
});

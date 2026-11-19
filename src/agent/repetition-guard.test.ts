// src/agent/repetition-guard.test.ts
//
// MEASURED 2026-11-18 (demo, litellm -> bumblebee/qwen3.5-9b): a turn cycled
// ~12 stock sentences for several minutes into a 49KB wall of text with
// nothing watching the CONTENT for a loop (only silence/wall-clock were
// covered). These tests pin isRepeatingDegeneration against a synthetic
// version of that shape and against normal, non-repeating prose so the
// breaker cannot regress into a false positive on legitimate long replies.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isRepeatingDegeneration } from './repetition-guard';

const STOCK_SENTENCES = [
  'The image should display inline above.',
  'If it does not show up, try refreshing the page.',
  'Let me know if you would like a different approach.',
];

test('isRepeatingDegeneration flags a synthetic repeating-sentence stream', () => {
  // Round-robin the stock sentences the way the real incident did — never the
  // SAME sentence twice in a row, but each one recurring across the turn.
  let text = '';
  for (let i = 0; i < 20; i++) text += STOCK_SENTENCES[i % STOCK_SENTENCES.length] + ' ';
  assert.equal(isRepeatingDegeneration(text), true);
});

test('isRepeatingDegeneration does NOT flag a normal non-repeating reply', () => {
  const text = [
    'Sure, here is the plan for tomorrow.',
    'First, we will review the open pull requests and merge the ones that pass CI.',
    'Then I will walk through the migration script against a staging database copy.',
    'After that, we can schedule the production rollout for the afternoon window.',
    'I will post an update here once the staging run finishes.',
  ].join(' ');
  assert.equal(isRepeatingDegeneration(text), false);
});

test('isRepeatingDegeneration does not false-positive on a short legitimate recap (<4 repeats)', () => {
  // A real recap/summary pattern might restate one phrase two or three times —
  // that must stay under the threshold.
  const text =
    'Step 1: run the migration. Step 2: verify the row counts match. ' +
    'To confirm: run the migration first. Then: verify the row counts match. ' +
    'Reminder: run the migration before anything else.';
  assert.equal(isRepeatingDegeneration(text), false);
});

test('isRepeatingDegeneration ignores case, punctuation and whitespace differences between repeats', () => {
  let text = '';
  const variants = [
    'The image should display inline above.',
    'THE IMAGE SHOULD DISPLAY INLINE ABOVE!!',
    'the image should display inline above',
    '  The   image should display inline above.  ',
  ];
  for (const v of variants) text += v + '\n';
  assert.equal(isRepeatingDegeneration(text), true);
});

test('isRepeatingDegeneration ignores short filler sentences entirely', () => {
  // Below MIN_SENTENCE_CHARS — must never count toward the threshold no matter
  // how many times it recurs, or ordinary chit-chat ("Okay." x10) would trip it.
  const text = 'Okay. '.repeat(20) + 'Sure. '.repeat(20);
  assert.equal(isRepeatingDegeneration(text), false);
});

test('isRepeatingDegeneration handles null/undefined/empty input', () => {
  assert.equal(isRepeatingDegeneration(null), false);
  assert.equal(isRepeatingDegeneration(undefined), false);
  assert.equal(isRepeatingDegeneration(''), false);
});

test('isRepeatingDegeneration ignores repeated content inside code blocks', () => {
  const block = '```\nconst x = 1;\nconst x = 1;\nconst x = 1;\nconst x = 1;\nconst x = 1;\n```';
  assert.equal(isRepeatingDegeneration(block), false);
});

// Wiring invariant, same rationale as fabrication-guard-wiring.test.ts: a
// correct detector is worthless if the hot loop never calls it. Source-
// structure assertion, deliberately brittle to a refactor that moves the
// check — that should force a look at this file. Repo-relative path matches
// that file's convention (npm scripts run from repo root).
test('wiring: the main stream loop actually calls isRepeatingDegeneration and aborts on it', () => {
  const backbone = readFileSync('src/agent/openai-agents-backbone.ts', 'utf8');
  assert.match(
    backbone, /import \{ isRepeatingDegeneration \} from '\.\/repetition-guard'/,
    'backbone: isRepeatingDegeneration must be imported from repetition-guard',
  );
  assert.match(
    backbone, /isRepeatingDegeneration\(acc\)/,
    'backbone: the breaker must be checked against the turn\'s accumulated text',
  );
  assert.match(
    backbone, /repeatAborted = true;\s*abort\.abort\(\);/,
    'backbone: a detected loop must actually abort the stream, not just log',
  );
  // And the terminal check sites must treat it as a real bail reason, not a
  // flag nobody reads — the exact failure mode the fabrication-guard header
  // comment warns about ("shipped ten correct-but-unwired features").
  const sites = backbone.match(/gaveUp \|\| idleAborted \|\| absAborted \|\| extAborted(?: \|\| repeatAborted)?\) return bailReportBack\(\);/g) ?? [];
  assert.ok(sites.length >= 1, 'backbone: no bail-check sites found at all — did the pattern change?');
  for (const site of sites) {
    assert.match(site, /\|\| repeatAborted\)/, `bail-check site missing repeatAborted: ${site}`);
  }
});

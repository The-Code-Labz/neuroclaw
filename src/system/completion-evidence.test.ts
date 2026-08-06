// Tests for the false-done evidence gate.
// Run with:
//   npx tsx --test src/system/completion-evidence.test.ts
//
// Cases are drawn from the three REAL false-done incidents that motivated the
// gate, so a regression reproduces the actual bug rather than a synthetic one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';

import {
  assessCompletionEvidence,
  extractCommitClaims,
  findPhantomCommits,
} from './completion-evidence';

/** A commit that genuinely exists in this repo (HEAD), for the positive case. */
const realSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();

// ── Incident 1 + 3: marked done with an EMPTY output field ────────────────────

test('empty output is blocked', () => {
  const r = assessCompletionEvidence(null);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'empty_output');
  assert.match(r.reason, /EMPTY output field/);
});

test('whitespace-only output is blocked', () => {
  assert.equal(assessCompletionEvidence('   \n\t ').code, 'empty_output');
});

test('bare status words are blocked as non-artifacts', () => {
  for (const noise of ['done', 'OK', 'complete', 'finished.', 'Done — success']) {
    const r = assessCompletionEvidence(noise);
    assert.equal(r.ok, false, `expected "${noise}" to be blocked`);
    assert.equal(r.code, 'non_artifact_output');
  }
});

// ── Incident 2: ASAGI task b752dd4a — full writeup, fabricated commit hash ────

test('a cited commit that does not exist is blocked as fabricated', () => {
  const asagiStyleOutput =
    'Implemented tool-calling enforcement for Yui/Grok: added promissory-narration ' +
    'detection and tool_choice coercion. tsc-clean. Committed as a1b2c3d4e5f6a7b8 ' +
    'and moved the task to review.';
  const r = assessCompletionEvidence(asagiStyleOutput, ['b752dd4a']);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'phantom_commit');
  assert.deepEqual(r.phantomHashes, ['a1b2c3d4e5f6a7b8']);
});

test('a cited commit that DOES exist passes', () => {
  const r = assessCompletionEvidence(
    `Fixed the tool-calling enforcement path and landed it as commit ${realSha}. tsc-clean.`,
  );
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.citedHashes, [realSha.toLowerCase()]);
  assert.deepEqual(r.phantomHashes, []);
});

// ── False-positive guards (the gate must not strand legitimate work) ──────────

test('the task id itself is not mistaken for a commit hash', () => {
  // Task ids are 8 hex chars — an unanchored hash regex would flag every task
  // that quotes its own id. This is the single most likely false positive.
  const r = assessCompletionEvidence(
    'Reviewed the pipeline for task b752dd4a and confirmed the hooks are wired correctly.',
    ['b752dd4a'],
  );
  assert.equal(r.ok, true, r.reason);
});

test('prose/research output citing no hashes passes untouched', () => {
  const r = assessCompletionEvidence(
    'Audited all six provider adapters. No code change required — the retry path already ' +
    'handles 429s correctly. Recommend revisiting if the rate limit drops below 60 rpm.',
  );
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.citedHashes, []);
});

test('an explicit no-change report passes', () => {
  const r = assessCompletionEvidence(
    'Nothing needed to change: the hooks were already present and committed earlier. ' +
    'Left main untouched intentionally.',
  );
  assert.equal(r.ok, true, r.reason);
});

test('hex-looking tokens without commit vocabulary are not treated as claims', () => {
  assert.deepEqual(
    extractCommitClaims('Set the accent colour to #ffaa00 and the fallback to deadbeef.'),
    [],
  );
});

test('all-digit tokens are not treated as commit hashes', () => {
  assert.deepEqual(extractCommitClaims('Merged 12345678 records into the table.'), []);
});

// ── Fail-open contract ───────────────────────────────────────────────────────

test('findPhantomCommits returns null (fail-open) outside a git repo', () => {
  assert.equal(findPhantomCommits(['a1b2c3d4'], '/'), null);
});

test('no hashes cited → no git call needed, returns empty', () => {
  assert.deepEqual(findPhantomCommits([]), []);
});

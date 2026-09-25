// Wiring invariants for tool-call drift detection. Run with:
//   npx tsx --test src/agent/drift-wiring.test.ts
//
// SCOPE — be honest about what this can and cannot prove. The DETECTOR's
// behaviour is covered by tool-drift-sniffer.test.ts. What is untestable by
// normal unit means is the WIRING: runOpenAiAgentsBackbone calls runOnce
// directly (not injectable) and runOnce needs a live OpenAI client, so there is
// no seam to fake a turn through. These are therefore source-structure
// assertions. They are brittle to refactors BY DESIGN — a refactor that moves
// this wiring should have to look at this file.
//
// They exist because the bug they guard was invisible for exactly as long as it
// took someone to read the gating: detection was inside alfred's
// finalizeBackboneTurn, which BOTH call sites wrap in `if (result.ok)`. Text
// streams to the user DURING a run, so any drift that also tripped a
// provider-error path was already on screen and never logged — the detector
// silently covered only the happy path. (ASAGI review 2026-09-24, finding C.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Repo-relative, matching prompt-tool-names.test.ts: the npm scripts run from
// the repo root. A wrong cwd throws here rather than silently passing on an
// empty string — which would make every assertion below vacuously true.
const backbone = readFileSync('src/agent/openai-agents-backbone.ts', 'utf8');
const alfred   = readFileSync('src/agent/alfred.ts', 'utf8');

/** Body of `export async function runOpenAiAgentsBackbone(...)` up to its column-0 close. */
function wrapperBody(): string {
  const start = backbone.indexOf('export async function runOpenAiAgentsBackbone');
  assert.notEqual(start, -1, 'runOpenAiAgentsBackbone not found — did it get renamed?');
  const end = backbone.indexOf('\n}', start);
  assert.notEqual(end, -1, 'could not find the end of runOpenAiAgentsBackbone');
  return backbone.slice(start, end);
}

test('every ok:false return carries the sent-tool payload', () => {
  // The catch path returns `text: acc` — REAL streamed model text, the single
  // most likely place to find drift. Omitting sentToolNames there left the
  // name-membership gate with no list, so it fell back to ungated matching on
  // exactly the path that matters most.
  const returns = backbone.match(/return \{[^}]*ok:\s*false[^}]*\}/g) ?? [];
  assert.ok(returns.length >= 2, `expected >=2 ok:false returns, found ${returns.length}`);
  for (const r of returns) {
    assert.ok(r.includes('sentToolNames'), `ok:false return missing sentToolNames: ${r}`);
    assert.ok(r.includes('sentToolCount'), `ok:false return missing sentToolCount: ${r}`);
  }
});

test('drift detection runs at the backbone wrapper (the one choke point)', () => {
  assert.ok(
    wrapperBody().includes('checkToolCallDrift'),
    'runOpenAiAgentsBackbone must call checkToolCallDrift — it is the only point ' +
    'every return path from runOnce crosses exactly once, regardless of ok.',
  );
});

test('the wrapper does NOT gate detection on success', () => {
  // Strip comments first: the wrapper's own docstring QUOTES the old
  // `if (result.ok)` gate to explain why it was removed, and an assertion that
  // cannot tell code from prose is worse than none — it would have failed here
  // while the code was correct, and could equally pass on a gate hidden in a
  // trailing comment.
  const body = wrapperBody()
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const gate = /if\s*\(\s*!?\s*result\.ok\s*\)|result\.ok\s*&&|\bok\s*\?/;
  assert.equal(
    gate.test(body), false,
    'detection must not be gated on result.ok — that gate IS the bug this fixes.',
  );
});

test('detection is NOT also in finalizeBackboneTurn (no double-log)', () => {
  // finalizeBackboneTurn is reached only on success. Re-adding the check there
  // would double-log every clean turn while still missing the ok:false paths.
  const start = alfred.indexOf('function finalizeBackboneTurn');
  assert.notEqual(start, -1, 'finalizeBackboneTurn not found — did it get renamed?');
  // The signature is `finalizeBackboneTurn(opts: { ...many fields... }): void {`,
  // so the naive `indexOf('\n}', start)` lands on the end of the PARAMETER
  // object, not the body — a mutation run proved that version inspected 342
  // chars of type declarations and could never catch a re-add. Seek past the
  // parameter close to the real body first.
  const bodyStart = alfred.indexOf('}): void {', start);
  assert.notEqual(bodyStart, -1, 'could not locate the finalizeBackboneTurn body');
  const end = alfred.indexOf('\n}', bodyStart + 1);
  assert.notEqual(end, -1, 'could not locate the end of finalizeBackboneTurn');
  const body = alfred.slice(bodyStart, end);
  assert.ok(body.includes('logSpend('), 'body slice looks wrong — logSpend not found in it');
  assert.equal(
    body.includes('checkToolCallDrift('), false,
    'checkToolCallDrift was re-added to finalizeBackboneTurn — it would double-log ' +
    'successful turns and still miss every ok:false path. It belongs in the backbone wrapper.',
  );
});

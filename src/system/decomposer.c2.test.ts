/**
 * C2 structural invariants for the two-stage decomposer.
 *
 * These are deliberately source-level / config-level rather than behavioural:
 * the behaviours they protect are only observable through a live LLM call, and
 * the regressions they catch are silent (a wrong number, or a line moved above
 * another line). Both have already happened once in this file's history.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';

const SRC = fs.readFileSync(path.join(__dirname, 'decomposer.ts'), 'utf8');

// ── The dead-`??` regression ───────────────────────────────────────────────
// C1 "fixed" the yes/no budget from 32 → 256 by editing a `?? 256` fallback at
// the call site. That fallback is unreachable: config.decomposer always returns
// a number, so the effective value stayed 32 and the gate stayed structurally
// always-false. A budget that cannot fit a reasoning preamble + an answer is
// not a tuning choice, it is an outage.
test('yes/no budget can fit a <think> preamble plus an answer', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = (config as any).decomposer;
  assert.ok(d, 'config.decomposer must exist');
  assert.ok(
    d.retryMaxTokens >= 256,
    `retryMaxTokens=${d.retryMaxTokens} — measured floor is 256; 32 emitted zero answer for EVERY input`,
  );
});

test('plan-generation budget is large enough for a 4-step plan', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = (config as any).decomposer;
  assert.ok(
    d.maxTokens >= 1500,
    `maxTokens=${d.maxTokens} — 900 truncated verbose plans mid-\`steps\`, demoting multi-agent tasks`,
  );
});

// ── Stage 1 must stay roster-free ──────────────────────────────────────────
// The entire point of C2 is that the ~5k-token agent roster (74 agents ≈ 4,957
// tokens, measured 2026-09-23) is not paid on the common simple path. Building
// the roster before the gate, or referencing it inside the gate, silently
// reinstates that cost with no test failure and no behaviour change.
test('the complexity gate runs before the roster is built', () => {
  const gateCall = SRC.indexOf('await complexityGate(');
  const rosterBuild = SRC.indexOf('const agentList =');
  assert.ok(gateCall > 0, 'complexityGate call not found');
  assert.ok(rosterBuild > 0, 'agentList construction not found');
  assert.ok(
    gateCall < rosterBuild,
    'agentList is built before the gate — the simple path would pay ~4,957 wasted tokens',
  );
});

test('complexityGate never references the roster', () => {
  const start = SRC.indexOf('async function complexityGate');
  const end = SRC.indexOf('export interface TaskStep');
  assert.ok(start > 0 && end > start, 'complexityGate body not found');
  const body = SRC.slice(start, end);
  for (const forbidden of ['agentList', 'eligible', 'formatAgentCapabilities']) {
    assert.ok(
      !body.includes(forbidden),
      `complexityGate references \`${forbidden}\` — Stage 1 must carry the user message only`,
    );
  }
});

// ── The predicate must stay an extraction ──────────────────────────────────
// `answer.startsWith('yes')` was unreachable while <think> preambles went
// unstripped, and stays brittle afterwards ("Based on the above, yes").
test('no startsWith-based yes/no predicate remains', () => {
  assert.ok(
    !/startsWith\(\s*['"]yes/i.test(SRC),
    'a startsWith("yes") predicate reappeared — use extractYesNo',
  );
});

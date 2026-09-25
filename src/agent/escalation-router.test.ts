/**
 * escalation-router.test.ts — policy correctness for the hybrid lane router.
 *
 * MUTATION-VERIFIED. Every assertion here was checked by reintroducing the bug it
 * guards and confirming the suite goes red. That step is not ceremony: two of the
 * four drift-wiring tests in this codebase passed while being structurally
 * incapable of failing (one matched a code comment, one inspected a function's
 * parameter list instead of its body). A green suite proves nothing until you
 * have watched it go red.
 *
 * The bias throughout: this router decides whether user-visible work runs on a
 * model that may silently mangle it. Every "safe" answer must be earned.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluatePreflight,
  evaluatePostflight,
  evaluateReturn,
  isRetrySafe,
  isDegenerateOutput,
  classifyTrigger,
  isSticky,
  peekLane,
  resetSessionRoute,
  _clearAllRoutes,
  getStallAlarmTurns,
} from './escalation-router';

// ─── harness ────────────────────────────────────────────────────────────────

function withRouter<T>(fn: () => T): T {
  const prev = process.env.HYBRID_ROUTER_ENABLED;
  const prevDwell = process.env.HYBRID_DWELL_TURNS;
  process.env.HYBRID_ROUTER_ENABLED = 'true';
  process.env.HYBRID_DWELL_TURNS = '2';
  _clearAllRoutes();
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.HYBRID_ROUTER_ENABLED;
    else process.env.HYBRID_ROUTER_ENABLED = prev;
    if (prevDwell === undefined) delete process.env.HYBRID_DWELL_TURNS;
    else process.env.HYBRID_DWELL_TURNS = prevDwell;
    _clearAllRoutes();
  }
}

const AG = 'agent-1';
const SS = 'sess-1';

const pre = (o: Partial<Parameters<typeof evaluatePreflight>[0]> = {}) =>
  evaluatePreflight({
    agentId: AG, sessionId: SS,
    localModel: 'qwen3:1.7b',
    localWindow: 8000,
    projectedTokens: 1000,
    ...o,
  });

const post = (o: Partial<Parameters<typeof evaluatePostflight>[0]> = {}) =>
  evaluatePostflight({
    agentId: AG, sessionId: SS,
    localModel: 'qwen3:1.7b',
    ranOn: 'local',
    toolCalls: 0,
    text: 'a real answer',
    ...o,
  });

const ret = (o: Partial<Parameters<typeof evaluateReturn>[0]> = {}) =>
  evaluateReturn({
    agentId: AG, sessionId: SS,
    localModel: 'qwen3:1.7b',
    ...o,
  });

// ─── SAFETY PROPERTY 1 — single-model agents are untouched ──────────────────

test('P1: a single-model agent never enters router state (router ABSENT, not off)', () => {
  withRouter(() => {
    const v = pre({ localModel: null, projectedTokens: 999_999 });
    assert.equal(v.lane, 'cloud', 'single-model agents run their one lane');
    assert.equal(v.explain.changed, false);
    // The real assertion: no state was created. A dwell counter ticking for an
    // agent with no local lane is a latent bug and a slow leak.
    assert.equal(peekLane(SS, AG), null, 'no route entry may be created');
  });
});

test('P1: single-model postflight/return are inert even with drift present', () => {
  withRouter(() => {
    const p = post({ localModel: null, driftDetected: true, toolCalls: 0 });
    assert.equal(p.escalate, false);
    assert.equal(p.retrySafe, false);
    const r = ret({ localModel: null });
    assert.equal(r.returnToLocal, false);
    assert.equal(peekLane(SS, AG), null);
  });
});

// ─── SAFETY PROPERTY 2 — the flag is a total no-op ──────────────────────────

test('P2: flag off is a total no-op across all three phases', () => {
  const prev = process.env.HYBRID_ROUTER_ENABLED;
  delete process.env.HYBRID_ROUTER_ENABLED;
  _clearAllRoutes();
  try {
    assert.equal(pre({ projectedTokens: 999_999 }).lane, 'cloud');
    assert.equal(post({ driftDetected: true }).escalate, false);
    assert.equal(ret({}).returnToLocal, false);
    assert.equal(peekLane(SS, AG), null, 'flag off must not create state');
  } finally {
    if (prev !== undefined) process.env.HYBRID_ROUTER_ENABLED = prev;
    _clearAllRoutes();
  }
});

// ─── SAFETY PROPERTY 3 — the side-effect gate (ASAGI FATAL) ─────────────────

test('P3: isRetrySafe fails CLOSED on unknown tool-call counts', () => {
  assert.equal(isRetrySafe(0), true, 'zero calls is the only safe case');
  assert.equal(isRetrySafe(1), false);
  assert.equal(isRetrySafe(7), false);
  // The whole point of the FATAL: absent data is "unknown", never "none".
  assert.equal(isRetrySafe(undefined), false, 'undefined must NOT be read as zero');
  assert.equal(isRetrySafe(NaN), false);
  assert.equal(isRetrySafe(-1), false);
});

test('P3: drift after real tool calls escalates but REFUSES the re-run', () => {
  withRouter(() => {
    const v = post({ driftDetected: true, toolCalls: 3 });
    assert.equal(v.escalate, true, 'next turn goes to cloud');
    assert.equal(v.retrySafe, false, 'this turn must not be re-executed');
    assert.match(v.explain.reason, /duplicate|refusing re-run/i);
  });
});

test('P3: drift with zero tool calls is the pure-drift case and IS re-runnable', () => {
  withRouter(() => {
    const v = post({ driftDetected: true, toolCalls: 0 });
    assert.equal(v.escalate, true);
    assert.equal(v.retrySafe, true, 'nothing happened, so nothing can be duplicated');
  });
});

test('P3: drift with an ABSENT tool-call count refuses the re-run', () => {
  withRouter(() => {
    const v = post({ driftDetected: true, toolCalls: undefined });
    assert.equal(v.escalate, true);
    assert.equal(v.retrySafe, false, 'unknown side effects must block the retry');
  });
});

// ─── Pre-flight triggers ────────────────────────────────────────────────────

test('preflight: clean payload stays local', () => {
  withRouter(() => {
    const v = pre({ projectedTokens: 1000, localWindow: 8000 });
    assert.equal(v.lane, 'local');
    assert.equal(v.explain.trigger, undefined);
  });
});

test('preflight P1: projected overflow escalates, and the SAFETY FACTOR is applied', () => {
  withRouter(() => {
    // 7000 < 8000 raw window, but > 6400 usable at the 0.8 factor. A router that
    // compared against the raw window would leave zero room for the answer.
    const v = pre({ projectedTokens: 7000, localWindow: 8000 });
    assert.equal(v.lane, 'cloud');
    assert.equal(v.explain.trigger, 'P1_projected_overflow');
    assert.equal(v.explain.class, 'size');
  });
});

test('preflight P2: an unhealthy box escalates and is classed AVAILABILITY, not size', () => {
  withRouter(() => {
    const v = pre({ localHealthy: false, projectedTokens: 100 });
    assert.equal(v.lane, 'cloud');
    assert.equal(v.explain.trigger, 'P2_local_unhealthy');
    assert.equal(v.explain.class, 'availability');
  });
});

test('preflight: an UNCHECKED health field does not escalate', () => {
  withRouter(() => {
    // undefined means "we did not look". Escalating on that would send every
    // turn to cloud the moment a probe is slow or omitted.
    const v = pre({ localHealthy: undefined, projectedTokens: 100 });
    assert.equal(v.lane, 'local');
  });
});

test('preflight: a DOWN box overflowing is attributed to the box, not the payload', () => {
  withRouter(() => {
    // Attribution decides the return condition. Calling this `size` would make
    // the session wait for a smaller payload when it should wait for recovery.
    const v = pre({ localHealthy: false, projectedTokens: 999_999, localWindow: 8000 });
    assert.equal(v.explain.trigger, 'P2_local_unhealthy');
    assert.equal(v.explain.class, 'availability');
  });
});

test('preflight P3: tool count over the MEASURED threshold escalates', () => {
  withRouter(() => {
    const v = pre({ toolCount: 32, toolThreshold: 5 });
    assert.equal(v.lane, 'cloud');
    assert.equal(v.explain.trigger, 'P3_tool_count_over_threshold');
    assert.equal(v.explain.class, 'capability');
  });
});

test('preflight P3: an UNPROBED model cannot fail a threshold that was never measured', () => {
  withRouter(() => {
    const v = pre({ toolCount: 32, toolThreshold: undefined });
    assert.equal(v.lane, 'local');
  });
});

test('preflight: once on cloud, dwell accumulates and preflight never returns home', () => {
  withRouter(() => {
    pre({ localHealthy: false });                 // escalate (availability)
    const a = pre({ localHealthy: true });        // healthy again...
    assert.equal(a.lane, 'cloud', 'preflight must not silently bring an agent home');
    assert.equal(a.explain.turnsOnCloud, 1);
    const b = pre({ localHealthy: true });
    assert.equal(b.explain.turnsOnCloud, 2);
  });
});

// ─── Post-flight triggers ───────────────────────────────────────────────────

test('postflight: a clean local turn stays local', () => {
  withRouter(() => {
    const v = post({ text: 'fine', toolCalls: 2 });
    assert.equal(v.escalate, false);
    assert.equal(peekLane(SS, AG), null, 'a clean turn must not create route state');
  });
});

test('postflight: a turn that RAN ON CLOUD has nothing to escalate to', () => {
  withRouter(() => {
    const v = post({ ranOn: 'cloud', driftDetected: true });
    assert.equal(v.escalate, false);
  });
});

test('postflight D2: a tool-grammar failure is a capability escalation', () => {
  withRouter(() => {
    const v = post({ grammarFailure: true, toolCalls: 0 });
    assert.equal(v.explain.trigger, 'D2_tool_grammar_failure');
    assert.equal(v.explain.class, 'capability');
  });
});

test('postflight D3: empty output with no tool calls is degenerate', () => {
  withRouter(() => {
    const v = post({ text: '   ', toolCalls: 0 });
    assert.equal(v.explain.trigger, 'D3_degenerate_output');
  });
});

test('postflight D3: a turn that DID work is not degenerate merely for being silent', () => {
  // A tool-only turn legitimately produces no prose. Escalating on that would
  // punish the most normal agentic shape there is.
  assert.equal(isDegenerateOutput('', 3), false);
  assert.equal(isDegenerateOutput('', 0), true);
  assert.equal(isDegenerateOutput(undefined, 0), true);
});

test('postflight D4: latency past budget is SIZE (returnable), not capability', () => {
  withRouter(() => {
    const v = post({ latencyMs: 200_000, latencyBudgetMs: 120_000, toolCalls: 0 });
    assert.equal(v.explain.trigger, 'D4_latency_ceiling');
    assert.equal(v.explain.class, 'size');
  });
});

test('postflight: drift outranks every other trigger', () => {
  withRouter(() => {
    // Danger ordering, not convenience: drift is silent by construction and
    // ships broken work as a finished answer. It must win attribution.
    const v = post({ driftDetected: true, grammarFailure: true, text: '', toolCalls: 0 });
    assert.equal(v.explain.trigger, 'D1_tool_call_drift');
  });
});

// ─── Return policy ──────────────────────────────────────────────────────────

test('return: a CAPABILITY escalation pins the session to cloud permanently', () => {
  withRouter(() => {
    post({ driftDetected: true, toolCalls: 0 });
    // Satisfy dwell, be healthy, and present a tiny payload — all irrelevant.
    for (let i = 0; i < 10; i++) pre({});
    const v = ret({ projectedTokens: 10, localWindow: 8000, localHealthy: true });
    assert.equal(v.returnToLocal, false, 'a smaller payload does not restore a missing capability');
    assert.match(v.explain.reason, /pinned/i);
  });
});

test('return: DWELL blocks an otherwise-valid return (hysteresis)', () => {
  withRouter(() => {
    pre({ projectedTokens: 7000, localWindow: 8000 });   // P1, size
    // dwell is 2 in this harness; we have not taken any cloud turns yet.
    const v = ret({ projectedTokens: 100, localWindow: 8000 });
    assert.equal(v.returnToLocal, false);
    assert.match(v.explain.reason, /dwell/i);
  });
});

test('return: a SIZE escalation refuses without a fresh measurement', () => {
  withRouter(() => {
    pre({ projectedTokens: 7000, localWindow: 8000 });
    pre({}); pre({});                                     // satisfy dwell
    const v = ret({ offloadedToSubAgent: true });         // claim, but no numbers
    assert.equal(v.returnToLocal, false, '"we offloaded" is not "it now fits"');
    assert.match(v.explain.reason, /measurement/i);
  });
});

test('return: a SIZE escalation refuses if the payload STILL overflows', () => {
  withRouter(() => {
    pre({ projectedTokens: 7000, localWindow: 8000 });
    pre({}); pre({});
    const v = ret({ projectedTokens: 7000, localWindow: 8000 });
    assert.equal(v.returnToLocal, false, 'returning here would re-overflow immediately — a flap');
  });
});

test('return: a SIZE escalation returns once the payload MEASURABLY fits', () => {
  withRouter(() => {
    pre({ projectedTokens: 7000, localWindow: 8000 });
    pre({}); pre({});
    const v = ret({ projectedTokens: 900, localWindow: 8000, offloadedToSubAgent: true });
    assert.equal(v.returnToLocal, true);
    assert.equal(peekLane(SS, AG), 'local');
  });
});

test('return: an AVAILABILITY escalation needs a POSITIVE health re-confirmation', () => {
  withRouter(() => {
    pre({ localHealthy: false });
    pre({}); pre({});
    assert.equal(ret({}).returnToLocal, false, 'unchecked health is not recovered health');
    assert.equal(ret({ localHealthy: false }).returnToLocal, false);
    const ok = ret({ localHealthy: true });
    assert.equal(ok.returnToLocal, true);
    assert.equal(peekLane(SS, AG), 'local');
  });
});

test('return: an availability escalation does NOT demand a token measurement', () => {
  withRouter(() => {
    // A box coming back up has nothing to do with payload size. Requiring a
    // token measurement here would strand the agent on cloud forever — the exact
    // gap in the original spec, which defined return only as context reduction.
    pre({ localHealthy: false });
    pre({}); pre({});
    assert.equal(ret({ localHealthy: true }).returnToLocal, true);
  });
});

test('return: no route state means nothing to return from', () => {
  withRouter(() => {
    const v = ret({ localHealthy: true });
    assert.equal(v.returnToLocal, false);
  });
});

test('R3: a session boundary starts local by construction', () => {
  withRouter(() => {
    post({ driftDetected: true, toolCalls: 0 });      // pin to cloud
    assert.equal(peekLane(SS, AG), 'cloud');
    resetSessionRoute(SS, AG);
    assert.equal(peekLane(SS, AG), null);
    assert.equal(pre({}).lane, 'local', 'a fresh session must not inherit a pin');
  });
});

// ─── Taxonomy ───────────────────────────────────────────────────────────────

test('taxonomy: every trigger maps to a class, and only capability is sticky', () => {
  const caps = ['P3_tool_count_over_threshold', 'D1_tool_call_drift',
                'D2_tool_grammar_failure', 'D3_degenerate_output'] as const;
  for (const t of caps) {
    assert.equal(classifyTrigger(t), 'capability', t);
    assert.equal(isSticky(classifyTrigger(t)), true, t);
  }
  assert.equal(classifyTrigger('P1_projected_overflow'), 'size');
  assert.equal(classifyTrigger('D4_latency_ceiling'), 'size');
  assert.equal(classifyTrigger('P2_local_unhealthy'), 'availability');
  assert.equal(isSticky('size'), false);
  assert.equal(isSticky('availability'), false);
});

// ─── Telemetry (H7 — ships WITH the router) ─────────────────────────────────

test('H7: every verdict carries a reconstructable explain record', () => {
  withRouter(() => {
    for (const v of [pre({}), pre({ projectedTokens: 7000, localWindow: 8000 })]) {
      assert.ok(v.explain.reason.length > 0, 'reason is populated even for no-ops');
      assert.equal(v.explain.phase, 'preflight');
      assert.equal(v.explain.agentId, AG);
      assert.equal(v.explain.sessionId, SS);
    }
    const p = post({ driftDetected: true, toolCalls: 4 });
    assert.equal(p.explain.phase, 'postflight');
    assert.equal(p.explain.trigger, 'D1_tool_call_drift');
    assert.equal(p.explain.retrySafe, false);
    assert.ok(p.explain.reason.includes('4'), 'the blocking tool-call count is in the record');
  });
});

// ─── Isolation ──────────────────────────────────────────────────────────────

test('state is keyed per (session, agent) — no cross-contamination', () => {
  withRouter(() => {
    evaluatePostflight({
      agentId: 'agent-A', sessionId: 'sess-X', localModel: 'm',
      ranOn: 'local', driftDetected: true, toolCalls: 0, text: 'x',
    });
    assert.equal(peekLane('sess-X', 'agent-A'), 'cloud');
    assert.equal(peekLane('sess-X', 'agent-B'), null, 'a sibling agent is unaffected');
    assert.equal(peekLane('sess-Y', 'agent-A'), null, 'the same agent in another session is unaffected');
  });
});

// ─── The caller-discipline gap [ASAGI · MAJOR] ──────────────────────────────
//
// These tests do not assert that the module is correct. They make its ONE
// unsurfaceable failure mode visible in the suite, so it is found here rather
// than in production: a session parked on cloud forever because the dispatch
// caller never asks it to come home.

test('GAP: a returnable session stays on cloud INDEFINITELY if evaluateReturn is never called', () => {
  withRouter(() => {
    pre({ projectedTokens: 7000, localWindow: 8000 });      // P1, size, returnable
    // Dwell satisfied many times over, payload now trivially small — none of it
    // matters, because nothing is asking.
    for (let i = 0; i < 50; i++) pre({ projectedTokens: 10, localWindow: 8000 });
    assert.equal(peekLane(SS, AG), 'cloud',
      'this is the documented gap: preflight alone can never bring an agent home');
    // And the fix is available the moment the caller does its job:
    const v = ret({ projectedTokens: 10, localWindow: 8000 });
    assert.equal(v.returnToLocal, true, 'one evaluateReturn call releases it immediately');
  });
});

test('ALARM: parking on cloud without ever calling evaluateReturn raises a warning', () => {
  withRouter(() => {
    const warnings: string[] = [];
    // logger.warn writes to process.stderr (logger.ts:149-155), NOT console.warn.
    // Capturing the wrong sink is how an alarm test passes while the alarm is dead.
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as NodeJS.WriteStream).write =
      ((c: string | Uint8Array) => { warnings.push(String(c)); return true; }) as typeof process.stderr.write;
    try {
      pre({ projectedTokens: 7000, localWindow: 8000 });
      for (let i = 0; i < getStallAlarmTurns() + 2; i++) pre({ projectedTokens: 10, localWindow: 8000 });
    } finally { (process.stderr as NodeJS.WriteStream).write = orig; }
    const hits = warnings.filter(w => /NEVER been called/i.test(w));
    assert.equal(hits.length, 1, 'fires exactly once — an alarm every turn is an alarm nobody reads');
  });
});

test('ALARM: does NOT fire when the caller IS asking and merely being refused', () => {
  withRouter(() => {
    const warnings: string[] = [];
    // logger.warn writes to process.stderr (logger.ts:149-155), NOT console.warn.
    // Capturing the wrong sink is how an alarm test passes while the alarm is dead.
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as NodeJS.WriteStream).write =
      ((c: string | Uint8Array) => { warnings.push(String(c)); return true; }) as typeof process.stderr.write;
    try {
      pre({ projectedTokens: 7000, localWindow: 8000 });
      for (let i = 0; i < getStallAlarmTurns() + 2; i++) {
        pre({ projectedTokens: 7000, localWindow: 8000 });
        ret({ projectedTokens: 7000, localWindow: 8000 });   // asked, correctly refused
      }
    } finally { (process.stderr as NodeJS.WriteStream).write = orig; }
    assert.equal(warnings.filter(w => /NEVER been called/i.test(w)).length, 0,
      'a caller doing its job but being refused is correct behaviour, not a stall');
  });
});

test('ALARM: does NOT fire for a capability pin, where cloud is the CORRECT terminal state', () => {
  withRouter(() => {
    const warnings: string[] = [];
    // logger.warn writes to process.stderr (logger.ts:149-155), NOT console.warn.
    // Capturing the wrong sink is how an alarm test passes while the alarm is dead.
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as NodeJS.WriteStream).write =
      ((c: string | Uint8Array) => { warnings.push(String(c)); return true; }) as typeof process.stderr.write;
    try {
      post({ driftDetected: true, toolCalls: 0 });           // capability -> pinned
      for (let i = 0; i < getStallAlarmTurns() + 2; i++) pre({});
    } finally { (process.stderr as NodeJS.WriteStream).write = orig; }
    assert.equal(warnings.filter(w => /NEVER been called/i.test(w)).length, 0,
      'warning about a deliberate pin trains operators to ignore the alarm');
  });
});

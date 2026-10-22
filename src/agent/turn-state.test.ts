// Self-contained tests for turn-state. Run with:
//   npx tsx --test src/agent/turn-state.test.ts
// (Node 20+ has `--test` baked in; tsx handles the TS.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  startTurn, markTurnDone, isTurnFinished, getTurnState,
  updateActivity, bumpTurn, clearTurn, _resetAllTurns,
  isCompactionSafe, markCompactionGateUsed,
} from './turn-state';

test('no entry → isTurnFinished returns true (compactor-safe default)', () => {
  _resetAllTurns();
  assert.equal(isTurnFinished('s-1'), true);
});

test('startTurn registers an active turn, isTurnFinished is false', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-1', runId: 'r-1', agentId: 'a-1' });
  assert.equal(isTurnFinished('s-1'), false);
  const s = getTurnState('s-1');
  assert.ok(s);
  assert.equal(s.runId, 'r-1');
  assert.equal(s.agentId, 'a-1');
  assert.equal(s.signal, null);
  assert.equal(s.turnNumber, 0);
  assert.equal(s.currentActivity, 'thinking');
});

test('markTurnDone sets signal and flips isTurnFinished to true', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-2', runId: 'r-2', agentId: 'a-2' });
  markTurnDone('s-2', 'done', 'no_tool_calls');
  assert.equal(isTurnFinished('s-2'), true);
  const s = getTurnState('s-2');
  assert.equal(s?.signal, 'done');
  assert.equal(s?.reason, 'no_tool_calls');
});

test('updateActivity changes currentActivity, no-op without entry', () => {
  _resetAllTurns();
  updateActivity('missing', 'tool: foo');           // must not throw
  startTurn({ sessionId: 's-3', runId: 'r-3', agentId: 'a-3' });
  updateActivity('s-3', 'tool: search_memory');
  assert.equal(getTurnState('s-3')?.currentActivity, 'tool: search_memory');
});

test('bumpTurn increments turnNumber', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-4', runId: 'r-4', agentId: 'a-4' });
  bumpTurn('s-4');
  bumpTurn('s-4');
  bumpTurn('s-4');
  assert.equal(getTurnState('s-4')?.turnNumber, 3);
});

test('clearTurn removes the entry → isTurnFinished true again', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-5', runId: 'r-5', agentId: 'a-5' });
  clearTurn('s-5');
  assert.equal(isTurnFinished('s-5'), true);
  assert.equal(getTurnState('s-5'), undefined);
});

test('multiple parallel sessions are independent', () => {
  _resetAllTurns();
  startTurn({ sessionId: 'a', runId: 'r-a', agentId: 'agent-a' });
  startTurn({ sessionId: 'b', runId: 'r-b', agentId: 'agent-b' });
  markTurnDone('a', 'done');
  assert.equal(isTurnFinished('a'), true);
  assert.equal(isTurnFinished('b'), false);
  bumpTurn('b');
  assert.equal(getTurnState('a')?.turnNumber, 0);
  assert.equal(getTurnState('b')?.turnNumber, 1);
});

test('startTurn replaces any stale entry for the same session', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-6', runId: 'r-old', agentId: 'a-1', turnNumber: 12 });
  startTurn({ sessionId: 's-6', runId: 'r-new', agentId: 'a-2' });
  const s = getTurnState('s-6');
  assert.equal(s?.runId, 'r-new');
  assert.equal(s?.turnNumber, 0);
});

test('all three signals are accepted and surfaced', () => {
  _resetAllTurns();
  for (const sig of ['done', 'paused', 'stopped'] as const) {
    startTurn({ sessionId: `s-${sig}`, runId: 'r', agentId: 'a' });
    markTurnDone(`s-${sig}`, sig, `reason-${sig}`);
    assert.equal(getTurnState(`s-${sig}`)?.signal, sig);
    assert.equal(isTurnFinished(`s-${sig}`), true);
  }
});

// ── isCompactionSafe: the pre-loop deadlock fix ────────────────────────────
// Regression guard. The old gate used isTurnFinished(), which is false the
// entire time a turn is registered — including the pre-loop moment the
// compactor actually runs. That made production compaction unreachable.

test('REGRESSION: running turn permits the first (pre-loop) compaction', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-c1', runId: 'r-1', agentId: 'a-1' });
  // The exact state the compactor sees in production: turn registered,
  // signal still null. The old isTurnFinished() gate refused here.
  assert.equal(isTurnFinished('s-c1'), false, 'precondition: turn is unfinished');
  assert.equal(isCompactionSafe('s-c1'), true, 'pre-loop compaction must be allowed');
});

test('second compaction in the same turn is refused (the real hazard)', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-c2', runId: 'r-1', agentId: 'a-1' });
  assert.equal(isCompactionSafe('s-c2'), true);
  markCompactionGateUsed('s-c2');
  assert.equal(isCompactionSafe('s-c2'), false, 'mid-loop re-entry must be blocked');
});

test('a finished turn is always safe, even after the budget was spent', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-c3', runId: 'r-1', agentId: 'a-1' });
  markCompactionGateUsed('s-c3');
  assert.equal(isCompactionSafe('s-c3'), false);
  markTurnDone('s-c3', 'done', 'no_tool_calls');
  assert.equal(isCompactionSafe('s-c3'), true, 'post-turn callback path must stay open');
});

test('no registered turn → safe (Discord / diagnostics / post-clear paths)', () => {
  _resetAllTurns();
  assert.equal(isCompactionSafe('s-none'), true);
  markCompactionGateUsed('s-none');            // must not throw, must not create state
  assert.equal(getTurnState('s-none'), undefined);
  assert.equal(isCompactionSafe('s-none'), true);
});

test('a fresh turn resets the budget (next user message compacts again)', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-c4', runId: 'r-1', agentId: 'a-1' });
  markCompactionGateUsed('s-c4');
  assert.equal(isCompactionSafe('s-c4'), false);
  startTurn({ sessionId: 's-c4', runId: 'r-2', agentId: 'a-1' });
  assert.equal(isCompactionSafe('s-c4'), true);
  assert.equal(getTurnState('s-c4')?.compactionGateUsedAt, undefined);
});

test('clearTurn drops the budget with the entry', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-c5', runId: 'r-1', agentId: 'a-1' });
  markCompactionGateUsed('s-c5');
  clearTurn('s-c5', 'r-1');
  assert.equal(isCompactionSafe('s-c5'), true);
});

test('budget is per-session, not global', () => {
  _resetAllTurns();
  startTurn({ sessionId: 's-a', runId: 'r-1', agentId: 'a-1' });
  startTurn({ sessionId: 's-b', runId: 'r-2', agentId: 'a-1' });
  markCompactionGateUsed('s-a');
  assert.equal(isCompactionSafe('s-a'), false);
  assert.equal(isCompactionSafe('s-b'), true, 'parallel session must be unaffected');
});

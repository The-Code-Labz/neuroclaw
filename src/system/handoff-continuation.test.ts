// Tests for late hand-off delivery + the parent-cascade orphan fix.
// Run with:
//   npx tsx --test src/system/handoff-continuation.test.ts

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';

process.env.DB_PATH = ':memory:';

import { getDb, createSession, getSessionMessages, wasHandoffDelivered } from '../db';
import { deliverLateHandoff } from './handoff-continuation';

function mkAgent(id: string, name: string): void {
  getDb().prepare(`INSERT OR IGNORE INTO agents (id, name, status) VALUES (?, ?, 'active')`).run(id, name);
}

// Deliberately NOT registering the caller agent in most tests: fireContinuation
// bails on an unknown agent, which lets us assert the persist/ledger half in
// isolation without booting chatStream and the entire agent stack.
before(() => {
  mkAgent('peer-1', 'Rei Miyamoto');
  mkAgent('caller-1', 'Angelina');
});

// createSession is nullable. A null here means the fixture failed to build, not a
// scenario under test — fail loudly rather than assert against an empty session.
function mustCreateSession(): string {
  const id = createSession('caller-1', 'caller session');
  if (!id) throw new Error('test setup: createSession returned null');
  return id;
}

function mkInput(over: Partial<Parameters<typeof deliverLateHandoff>[0]> = {}) {
  return {
    messageId:       randomUUID(),
    callerSessionId: mustCreateSession(),
    callerAgentId:   'no-such-agent',
    callerRunId:     null,
    peerAgentId:     'peer-1',
    peerName:        'Rei Miyamoto',
    response:        'Here is the full DNS trace you asked for, with the resolver chain and TTLs.',
    ok:              true,
    ...over,
  } as Parameters<typeof deliverLateHandoff>[0] & { callerSessionId: string };
}

test('persists the late answer into the caller session', async () => {
  const input = mkInput();
  await deliverLateHandoff(input);

  const msgs = getSessionMessages(input.callerSessionId);
  assert.equal(msgs.length, 1, 'late answer should be saved to the caller session');
  assert.match(msgs[0].content, /Late hand-off result from Rei Miyamoto/);
  assert.match(msgs[0].content, /resolver chain/);
});

test('is idempotent — a second delivery of the same messageId is a no-op', async () => {
  const input = mkInput();
  await deliverLateHandoff(input);
  await deliverLateHandoff(input);

  const msgs = getSessionMessages(input.callerSessionId);
  assert.equal(msgs.length, 1, 'duplicate settle must not double-write the transcript');
});

test('claims the shared handoff_deliveries ledger so handoff-recovery cannot re-deliver', async () => {
  const input = mkInput();
  await deliverLateHandoff(input);
  assert.ok(
    wasHandoffDelivered(`late-handoff:${input.messageId}`, input.callerSessionId),
    'ledger row must exist under the namespaced key',
  );
});

test('a failed hand-off is STILL persisted — silence is what makes the caller re-ask', async () => {
  const input = mkInput({ ok: false, response: 'Angelina could not complete the hand-off: model timeout' });
  await deliverLateHandoff(input);

  const msgs = getSessionMessages(input.callerSessionId);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].content, /Hand-off to Rei Miyamoto failed/);
});

test('no caller session — nothing to repair, and no ledger row is burned', async () => {
  const input = mkInput({ callerSessionId: null as unknown as string });
  await deliverLateHandoff(input);
  assert.ok(!wasHandoffDelivered(`late-handoff:${input.messageId}`, ''),
    'must not consume the idempotency key when it could not deliver');
});

test('an empty response is dropped rather than written as a blank turn', async () => {
  const input = mkInput({ response: '   ' });
  await deliverLateHandoff(input);
  assert.equal(getSessionMessages(input.callerSessionId).length, 0);
});

// ── Source-level guards ───────────────────────────────────────────────────
// These pin invariants that are structural rather than behavioural, so a
// future edit that quietly reverts them fails here instead of in production.

test('registry only late-delivers when the await actually gave up', () => {
  const src = readFileSync('src/tools/registry.ts', 'utf8');
  // The flag must flip inside the timer callback. If it were set in the
  // `winner === TIMEOUT` branch instead, a peer that settled in the
  // intervening microtask would be seen as "await won" and its answer dropped
  // — after the caller had already been told it timed out.
  assert.match(src, /setTimeout\(\(\)\s*=>\s*\{\s*awaitGaveUp\s*=\s*true;\s*resolve\(TIMEOUT\)/,
    'awaitGaveUp must be set inside the timeout callback, before the race resolves');
  assert.match(src, /if\s*\(!awaitGaveUp\s*\|\|\s*!msgRecord\)\s*return;/,
    'late delivery must no-op when the synchronous await already returned the answer');
});

test('subtask-continuation releases its inFlight guard in a finally', () => {
  const src = readFileSync('src/system/subtask-continuation.ts', 'utf8');
  assert.match(src, /inFlight\.add\(sessionId\);\s*\n\s*try\s*\{[\s\S]{0,200}?\}\s*finally\s*\{\s*\n?\s*inFlight\.delete\(sessionId\);/,
    'the guard must be released in a finally — a leaked entry silences the session permanently');
  // The has-check must stay outside the try, else a caller that bailed because
  // someone else held the claim would release that other invocation's claim.
  assert.match(src, /if\s*\(inFlight\.has\(sessionId\)\)\s*return;\s*\n\s*inFlight\.add\(sessionId\);/,
    'has-check must precede add, both outside the try');
});

test('handoff-recovery does not inherit the child orphan verdict', () => {
  const src = readFileSync('src/system/handoff-recovery.ts', 'utf8')
    .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.match(src, /const parentIsOrphan = parentHarvest === null \? isOrphan : false;/,
    "a parent with its own output is not an orphan just because its child was");
  assert.match(src, /deliverRecoveredResult\(parent, parentResponse, parentIsOrphan, staleAfterMs\)/,
    'the cascade must pass the parent verdict, not the child one');
  assert.ok(!/deliverRecoveredResult\(parent, parentResponse, isOrphan,/.test(src),
    'the old inherited-verdict call must be gone');
  // Both terminal paths must write the SAME status word, or handoff_recovery
  // and agent_messages disagree about the same hand-off.
  assert.match(src, /if \(parentIsOrphan\) orphanHandoffRecord\(parent\.id, parentResponse\);/,
    'cascade orphan must use the shared orphan marker, not failHandoffRecord');
});

test('the message_agent ceiling clears the measured 10-15m completion band', () => {
  const src = readFileSync('src/config.ts', 'utf8');
  const m = src.match(/MESSAGE_AGENT_TIMEOUT_MS \?\? '(\d+)'/);
  assert.ok(m, 'timeout default must be present');
  const ms = parseInt(m![1], 10);
  // 14 of 166 completed hand-offs landed in 10-15m; the old 600000 ceiling sat
  // on the shoulder of that curve and converted them into false timeouts.
  assert.ok(ms >= 900_000, `ceiling ${ms}ms must clear the 10-15 minute band`);
});

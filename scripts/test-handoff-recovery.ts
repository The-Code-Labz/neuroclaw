// Idempotency test for durable synchronous agent hand-off recovery.
//
// This script uses a temporary SQLite database so it does not touch the live
// NeuroClaw DB. It proves two things:
//   1. Recovery ignores terminal (already-completed) hand-off records.
//   2. A stale running hand-off is recovered exactly once; a second recovery
//      pass finds nothing new to do (no duplicate messages, no second turn).
//
// Run with: tsx scripts/test-handoff-recovery.ts

process.env.DB_PATH = `/tmp/handoff-recovery-test-${Date.now()}.sqlite`;

import {
  getDb,
  createSession,
  saveMessage,
} from '../src/db';
import {
  startHandoffRecord,
  completeHandoffRecord,
  recoverStuckHandoffs,
} from '../src/system/handoff-recovery';

function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error('❌', message);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  getDb();

  // Seed Alfred as a stand-in for both caller and target.
  const alfred = getDb()
    .prepare("SELECT id FROM agents WHERE name = 'Alfred'")
    .get() as { id: string } | undefined;
  assert(alfred != null, 'Alfred agent must be seeded');
  const agentId = alfred!.id;

  const callerSession = createSession(agentId, 'Test caller session', 'comms');
  const targetSession = createSession(agentId, 'Test target session', 'comms');

  // ── Test 1: terminal records are not re-recovered ──────────────────────────
  const doneHandoff = startHandoffRecord({
    callerSessionId: callerSession,
    callerAgentId: agentId,
    targetAgentId: agentId,
    targetSessionId: targetSession,
    message: 'ping',
    source: 'message_agent',
  });
  saveMessage(targetSession, 'assistant', 'pong', agentId);
  completeHandoffRecord(doneHandoff, 'pong');

  // Force a stale heartbeat on the already-done record.
  getDb()
    .prepare('UPDATE handoff_recovery SET heartbeat_at = ? WHERE id = ?')
    .run(Date.now() - 120_000, doneHandoff);

  const messagesBefore = getDb()
    .prepare('SELECT COUNT(*) as c FROM messages WHERE session_id = ?')
    .get(callerSession) as { c: number };

  const recoveredDone = recoverStuckHandoffs(60_000);
  assert(recoveredDone === 0, `terminal record should not be recovered, got ${recoveredDone}`);

  const messagesAfterDone = getDb()
    .prepare('SELECT COUNT(*) as c FROM messages WHERE session_id = ?')
    .get(callerSession) as { c: number };
  assert(
    messagesAfterDone.c === messagesBefore.c,
    `recovery of a terminal record must not write new messages (${messagesAfterDone.c} vs ${messagesBefore.c})`,
  );

  // ── Test 2: a stale running hand-off is recovered exactly once ─────────────
  const callerSession2 = createSession(agentId, 'Test caller session 2', 'comms');
  const targetSession2 = createSession(agentId, 'Test target session 2', 'comms');

  const runningHandoff = startHandoffRecord({
    callerSessionId: callerSession2,
    callerAgentId: agentId,
    targetAgentId: agentId,
    targetSessionId: targetSession2,
    message: 'ping',
    source: 'message_agent',
  });

  // Simulate the peer turn completing in the child session before the crash.
  saveMessage(targetSession2, 'assistant', 'peer output', agentId);

  // Force stale heartbeat.
  getDb()
    .prepare('UPDATE handoff_recovery SET heartbeat_at = ? WHERE id = ?')
    .run(Date.now() - 120_000, runningHandoff);

  const before2 = getDb()
    .prepare('SELECT COUNT(*) as c FROM messages WHERE session_id = ?')
    .get(callerSession2) as { c: number };

  const first = recoverStuckHandoffs(60_000);
  assert(first === 1, `first recovery should find 1 hand-off, got ${first}`);

  const afterFirst = getDb()
    .prepare('SELECT COUNT(*) as c FROM messages WHERE session_id = ?')
    .get(callerSession2) as { c: number };
  assert(
    afterFirst.c === before2.c + 1,
    `recovery should deliver exactly one message (${afterFirst.c} vs ${before2.c + 1})`,
  );

  // The hand-off row is now terminal; a second pass must be a no-op.
  const second = recoverStuckHandoffs(60_000);
  assert(second === 0, `second recovery should be idempotent (0), got ${second}`);

  const afterSecond = getDb()
    .prepare('SELECT COUNT(*) as c FROM messages WHERE session_id = ?')
    .get(callerSession2) as { c: number };
  assert(
    afterSecond.c === afterFirst.c,
    `second recovery must not add more messages (${afterSecond.c} vs ${afterFirst.c})`,
  );

  // Verify the recovered response is what the peer produced.
  const recoveredText = getDb()
    .prepare('SELECT response FROM handoff_recovery WHERE id = ?')
    .get(runningHandoff) as { response: string };
  assert(recoveredText.response === 'peer output', `recovered response mismatch: ${recoveredText.response}`);

  console.log('✅ handoff-recovery idempotency tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

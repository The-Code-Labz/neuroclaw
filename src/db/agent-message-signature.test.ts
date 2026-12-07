/**
 * P1 trust boundary — agent_messages origin envelope (Nightwing 2026-12-06,
 * task 43227898 review).
 *
 * Guards the four properties the incident proved we need:
 *   1. createAgentMessage() stamps an HMAC origin envelope at the write choke
 *      point — no caller-supplied field influences what is signed.
 *   2. A stored row altered post-write FAILS verification (signature_mismatch).
 *   3. A pre-signing (unsigned) row reports 'unsigned' — an honest unknown,
 *      never a false 'signature_mismatch' (the false-positive class that made
 *      fail-closed agents report colleagues as attackers).
 *   4. A claimed sender that disagrees with the authoritative record is
 *      flagged, and the verdict NEVER returns message content/response.
 *
 * Runs against a throwaway DB — same unconditional-DB_PATH + hard-refusal
 * pattern as db-run-step-count.test.ts.
 */
process.env.DB_PATH = '/tmp/agent-message-signature.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `agent-message-signature.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}.`,
  );
}
// Deterministic 32-byte key for the HMAC envelope. Set BEFORE any import so
// src/system/message-auth.ts's lazy loader picks it up via NC_BROKER_HMAC_KEY
// and never touches the real .nc-broker-hmac-key.
process.env.NC_BROKER_HMAC_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import {
  getDb, createAgentMessage, verifyAgentMessageOrigin, createAgentRecord,
} from '../db';

for (const f of ['', '-wal', '-shm']) {
  try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
}

const sender = createAgentRecord(`MsgSigSender-${Date.now()}`, { provider: 'anthropic' });
const recipient = createAgentRecord(`MsgSigRecipient-${Date.now()}`, { provider: 'anthropic' });

test('WIRED: migration adds agent_messages.signature', () => {
  const cols = (getDb().prepare('PRAGMA table_info(agent_messages)').all() as Array<{ name: string }>)
    .map(c => c.name);
  assert.ok(cols.includes('signature'), 'column missing — signing is unreachable');
});

test('a message written through createAgentMessage verifies as signed', () => {
  const rec = createAgentMessage(sender.id, sender.name, recipient.id, recipient.name, 'deploy the thing', 'sess-1');
  assert.ok(rec.signature, 'signature must be stamped at write time');

  const verdict = verifyAgentMessageOrigin(rec.id, sender.name);
  assert.equal(verdict.found, true);
  assert.equal(verdict.envelope, 'signed');
  assert.equal(verdict.signature_valid, true);
  assert.equal(verdict.from_agent_id, sender.id);
  assert.equal(verdict.claimed_sender_match, true);
});

test('tampering with a stored row breaks verification', () => {
  const rec = createAgentMessage(sender.id, sender.name, recipient.id, recipient.name, 'commit this');
  // Simulate an attacker with write access flipping the attribution post-write.
  getDb().prepare("UPDATE agent_messages SET from_name = 'Nightwing' WHERE id = ?").run(rec.id);

  const verdict = verifyAgentMessageOrigin(rec.id, 'Nightwing');
  assert.equal(verdict.envelope, 'signature_mismatch');
  assert.equal(verdict.signature_valid, false);
  // Even the tampered claim is caught against the STORED (mismatched) record —
  // the point is that verification FAILS, not which reason fires.
  assert.ok(verdict.reasons.length > 0);
});

test('a pre-signing (unsigned) row reports unsigned — honest unknown, not mismatch', () => {
  const rec = createAgentMessage(sender.id, sender.name, recipient.id, recipient.name, 'legacy message');
  getDb().prepare('UPDATE agent_messages SET signature = NULL WHERE id = ?').run(rec.id);

  const verdict = verifyAgentMessageOrigin(rec.id);
  assert.equal(verdict.envelope, 'unsigned');
  assert.equal(verdict.signature_valid, false);
  assert.ok(verdict.reasons.some(r => r.includes('no origin signature')));
});

test('a claimed sender that disagrees with the record is flagged', () => {
  const rec = createAgentMessage(sender.id, sender.name, recipient.id, recipient.name, 'rotate the credential');
  const verdict = verifyAgentMessageOrigin(rec.id, 'Oracle');
  assert.equal(verdict.signature_valid, true, 'envelope itself is intact');
  assert.equal(verdict.claimed_sender_match, false, 'but the claim does not match the authoritative record');
});

test('an unknown message id fails closed with a fabrication-aware reason', () => {
  const verdict = verifyAgentMessageOrigin('00000000-0000-0000-0000-000000000000');
  assert.equal(verdict.found, false);
  assert.ok(verdict.reasons.some(r => r.includes('fabricated')));
});

test('the verdict surface never carries message content or response', () => {
  const rec = createAgentMessage(sender.id, sender.name, recipient.id, recipient.name, 'SECRET-BODY-12345');
  const verdict = verifyAgentMessageOrigin(rec.id);
  assert.equal(JSON.stringify(verdict).includes('SECRET-BODY-12345'), false,
    'verification must return names/ids/timestamps only — never bodies (task 62ed6f17)');
});

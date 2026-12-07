/**
 * ssh_audit attribution guard (task b6983d88, 2026-12-06).
 *
 * Finding: dashboard/script-originated SSH calls (session_id 'backlot',
 * 'operator', etc.) wrote ssh_audit rows with NULL agent_id and no other
 * actor identity — 4,113 fleet-wide, untraceable to any principal.
 *
 * Contract under test: insertSshAudit must REJECT a row that names neither
 * an agent_id nor an explicit non-agent principal, and ACCEPT a row carrying
 * either one.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';

// Scratch DB — must be set before the module graph pulls in db.ts.
process.env.DB_PATH = path.join(os.tmpdir(), `ssh-audit-attr-test-${process.pid}.db`);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { insertSshAudit, querySshAudit } = require('../db');

test('rejects a row with neither agent_id nor principal', () => {
  assert.throws(
    () => insertSshAudit({ session_id: 'backlot', outcome: 'success', host: '10.0.0.1' }),
    /unattributed/,
  );
});

test('rejects empty-string attribution too', () => {
  assert.throws(
    () => insertSshAudit({ agent_id: '  ', principal: '', outcome: 'success' }),
    /unattributed/,
  );
});

test('accepts an agent-attributed row', () => {
  const id = insertSshAudit({ agent_id: 'agent-1', outcome: 'success', host: '10.0.0.1' });
  const row = querySshAudit({ limit: 1000 }).find((r: { id: string }) => r.id === id);
  assert.ok(row, 'row persisted');
  assert.strictEqual(row.agent_id, 'agent-1');
  assert.strictEqual(row.principal, null);
});

test('accepts an explicit non-agent principal', () => {
  const id = insertSshAudit({ principal: 'dashboard:backlot', session_id: 'backlot', outcome: 'success' });
  const row = querySshAudit({ limit: 1000 }).find((r: { id: string }) => r.id === id);
  assert.ok(row, 'row persisted');
  assert.strictEqual(row.agent_id, null);
  assert.strictEqual(row.principal, 'dashboard:backlot');
});

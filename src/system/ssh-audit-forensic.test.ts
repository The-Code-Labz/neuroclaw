/**
 * ssh_audit forensic hardening tests (task b6983d88, Nightwing requirement).
 *
 * Covers the three render-node incident defects:
 *   1. tool column — dispatch-layer ALS stamp composes correctly (tool name +
 *      delegation chain survive nested dispatch; chain extends per delegation).
 *   2. command cap — scrubCommandForAudit caps at 8000 and hashes the FULL
 *      pre-cap scrubbed text, so truncation is provable and hash-verifiable.
 *   3. secret_names — rows persist the column; shape-redaction strips
 *      secret-shaped values from the audited command.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

// Scratch DB — must be set before the module graph pulls in db.ts.
process.env.DB_PATH = path.join(os.tmpdir(), `ssh-audit-forensic-test-${process.pid}.db`);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { insertSshAudit, querySshAudit } = require('../db');
import { runWithTool, runWithDelegation, getDispatchContext } from '../tools/dispatch-context';
import { scrubCommandForAudit } from './ssh-connect';
import { redactSecretShapes } from '../utils/secret-shape-redact';

test('ALS: tool stamp preserves ambient delegation chain', () => {
  const seen = runWithDelegation('Alfred', () =>
    runWithTool('ssh_run', () => getDispatchContext()));
  assert.strictEqual(seen.tool, 'ssh_run');
  assert.strictEqual(seen.delegationChain, 'Alfred');
});

test('ALS: nested delegation extends the chain oldest-first', () => {
  const seen = runWithDelegation('Alfred', () =>
    runWithDelegation('Joker', () =>
      runWithTool('openmontage_exec', () => getDispatchContext())));
  assert.strictEqual(seen.tool, 'openmontage_exec');
  assert.strictEqual(seen.delegationChain, 'Alfred>Joker');
});

test('ALS: outside any dispatch, context is empty (top-level turn)', () => {
  const seen = getDispatchContext();
  assert.strictEqual(seen.tool, null);
  assert.strictEqual(seen.delegationChain, null);
});

test('ALS: tool stamp does not leak across sibling async scopes', () => {
  runWithTool('ssh_run', () => { /* sibling */ });
  assert.strictEqual(getDispatchContext().tool, null);
});

test('scrubCommandForAudit: hash covers the FULL pre-cap command', () => {
  const long = 'echo ' + 'a'.repeat(12_000);
  const { text, hash } = scrubCommandForAudit(long);
  assert.ok(text.length <= 8_000, 'capped');
  // Recompute the hash over the full scrubbed input: proves the capped row is
  // verifiable against a candidate full command (hash-recoverable).
  assert.strictEqual(hash, createHash('sha256').update(redactSecretShapes(long)).digest('hex'));
});

test('scrubCommandForAudit: secret-shaped values never reach the audited text', () => {
  const { text, hash } = scrubCommandForAudit('curl -H "Authorization: Bearer abcdef0123456789abcdef" https://x');
  assert.ok(!text.includes('abcdef0123456789abcdef'), 'bearer token redacted');
  assert.ok(text.includes('***REDACTED***'));
  // Hash is of the redacted text — the raw value is not recoverable from it either.
  assert.strictEqual(hash, createHash('sha256').update(redactSecretShapes('curl -H "Authorization: Bearer abcdef0123456789abcdef" https://x')).digest('hex'));
});

test('insertSshAudit: persists tool, command_hash, secret_names', () => {
  const id = insertSshAudit({
    agent_id: 'agent-1',
    outcome: 'success',
    host: '10.0.0.1',
    tool: 'openmontage_exec',
    delegation_chain: 'Alfred',
    command_hash: 'deadbeef',
    secret_names: JSON.stringify(['SSH/RENDER_KEY', 'VOIDAI/BG_KEY']),
    command_scrubbed: 'echo ok',
  });
  const row = querySshAudit({ limit: 1000 }).find((r: { id: string }) => r.id === id);
  assert.ok(row, 'row persisted');
  assert.strictEqual(row.tool, 'openmontage_exec');
  assert.strictEqual(row.delegation_chain, 'Alfred');
  assert.strictEqual(row.command_hash, 'deadbeef');
  assert.deepStrictEqual(JSON.parse(row.secret_names), ['SSH/RENDER_KEY', 'VOIDAI/BG_KEY']);
});

test('insertSshAudit: new columns default to NULL for legacy-shaped rows', () => {
  const id = insertSshAudit({ agent_id: 'agent-2', outcome: 'success', host: '10.0.0.1' });
  const row = querySshAudit({ limit: 1000 }).find((r: { id: string }) => r.id === id);
  assert.ok(row);
  assert.strictEqual(row.tool, null);
  assert.strictEqual(row.command_hash, null);
  assert.strictEqual(row.secret_names, null);
});

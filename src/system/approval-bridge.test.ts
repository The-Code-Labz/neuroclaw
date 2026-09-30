// Tests for the Claude CLI permission bridge (docs/specs/claude-cli-permission-bridge.md §9).
// Run with:
//   npx tsx --test src/system/approval-bridge.test.ts
//
// Covers: buildAutoAllowMatcher classification, requestApproval event
// correlation, timeout denial, and idempotent late-resolve (settled guard).

process.env.DB_PATH = '/tmp/approval-bridge.test.db';

// Refuse to run against anything that is not a throwaway path. This test
// unlinks its DB file, so a wrong path here is unrecoverable data loss.
// NEVER make the assignment above conditional (see dual-model-db.test.ts
// for the production-DB deletion incident that pattern caused).
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `approval-bridge.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';

import { buildAutoAllowMatcher, requestApproval } from './approval-bridge';
import { approvalEvents } from './approval-events';

const mounted = ['neuroclaw', 'filesystem'];

function emitResolved(id: string, status: 'approved' | 'denied', reason: string | null = null) {
  approvalEvents.emit('resolved', { id, status, reason });
}

// ── buildAutoAllowMatcher ─────────────────────────────────────────────────────

test('matcher: mounted MCP tools auto-allow, unmounted ones prompt', () => {
  const auto = buildAutoAllowMatcher(mounted);
  assert.equal(auto('mcp__neuroclaw__list_uploads'), true);
  assert.equal(auto('mcp__filesystem__fs_read'), true);
  assert.equal(auto('mcp__unmounted__anything'), false);
});

test('matcher: read-only built-ins auto-allow', () => {
  const auto = buildAutoAllowMatcher(mounted);
  for (const t of ['Read', 'Grep', 'Glob']) {
    assert.equal(auto(t), true, `expected ${t} to auto-allow`);
  }
});

test('matcher: Bash/Write/Edit never auto-allow by default', () => {
  const auto = buildAutoAllowMatcher(mounted);
  for (const t of ['Bash', 'Write', 'Edit']) {
    assert.equal(auto(t), false, `expected ${t} to prompt`);
  }
});

test('matcher: other builtins prompt', () => {
  const auto = buildAutoAllowMatcher(mounted);
  assert.equal(auto('WebFetch'), false);
  assert.equal(auto('Task'), false);
});

test('matcher: operator globs can admit a gated tool', () => {
  process.env.APPROVAL_AUTO_ALLOW = 'Bash(git status*)';
  try {
    const auto = buildAutoAllowMatcher(mounted);
    assert.equal(auto('Bash(git status)'), true, 'operator glob should admit git status');
    assert.equal(auto('Bash(rm -rf /)'), false, 'non-matching Bash must still prompt');
  } finally {
    delete process.env.APPROVAL_AUTO_ALLOW;
  }
});

test('matcher: operator globs support exact names and lists', () => {
  process.env.APPROVAL_AUTO_ALLOW = 'NotebookEdit, WebFetch';
  try {
    const auto = buildAutoAllowMatcher(mounted);
    assert.equal(auto('NotebookEdit'), true);
    assert.equal(auto('WebFetch'), true);
    assert.equal(auto('WebSearch'), false);
  } finally {
    delete process.env.APPROVAL_AUTO_ALLOW;
  }
});

// ── requestApproval ───────────────────────────────────────────────────────────

before(() => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
});

function req(toolName = 'Bash') {
  return {
    agentId: 'agent-test', agentName: 'Test Agent', sessionId: 'sess-test',
    toolName, toolInput: { command: 'git status' },
  };
}

/** Attach the 'pending' listener BEFORE calling requestApproval — the bridge
 *  emits 'pending' synchronously inside the call. */
function pendingRecord() {
  return new Promise<any>((r) => approvalEvents.once('pending', r));
}

test('requestApproval: resolves allow on matching approved event', async () => {
  const recordP = pendingRecord();
  const p = requestApproval(req());
  emitResolved((await recordP).id, 'approved');
  const d = await p;
  assert.deepEqual(d, { behavior: 'allow' });
});

test('requestApproval: ignores non-matching ids, then settles on its own id', async () => {
  const settled: string[] = [];
  const recordP = pendingRecord();
  const p = requestApproval(req()).then(d => { settled.push(d.behavior); return d; });
  const record = await recordP;

  emitResolved('somebody-elses-id', 'approved');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(settled, [], 'must not settle on a foreign id');

  emitResolved(record.id, 'denied', 'nope');
  const d = await p;
  assert.equal(d.behavior, 'deny');
  assert.equal((d as { message: string }).message, 'nope');
});

test('requestApproval: denied without reason falls back to a default message', async () => {
  const recordP = pendingRecord();
  const p = requestApproval(req());
  emitResolved((await recordP).id, 'denied');
  const d = await p;
  assert.equal(d.behavior, 'deny');
  assert.match((d as { message: string }).message, /Denied by user/);
});

test('requestApproval: timeout denies', async () => {
  process.env.APPROVAL_WAIT_MS = '80';
  try {
    pendingRecord();                            // drain the 'pending' emit
    const d = await requestApproval(req('Write'));
    assert.equal(d.behavior, 'deny');
    assert.match((d as { message: string }).message, /timed out/);
  } finally {
    delete process.env.APPROVAL_WAIT_MS;
  }
});

test('requestApproval: late resolve after timeout is ignored (settled guard)', async () => {
  process.env.APPROVAL_WAIT_MS = '80';
  try {
    const recordP = pendingRecord();
    const p = requestApproval(req());
    const record = await recordP;

    const d = await p;                        // denied on timeout
    assert.equal(d.behavior, 'deny');

    // Late approval arrives after the deny — must not throw, must not flip.
    emitResolved(record.id, 'approved');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(d.behavior, 'deny');
  } finally {
    delete process.env.APPROVAL_WAIT_MS;
  }
});

test('requestApproval: first resolution wins (idempotent finish)', async () => {
  const recordP = pendingRecord();
  const p = requestApproval(req());
  const record = await recordP;
  emitResolved(record.id, 'approved');
  emitResolved(record.id, 'denied', 'changed my mind');   // swallowed by settled guard
  const d = await p;
  assert.equal(d.behavior, 'allow');
});

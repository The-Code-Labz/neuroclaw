/**
 * ssh_run storm-breaker false-positive fixes (2026-10-14).
 *
 * A) A clean SSH connection whose remote command exits non-zero
 *    (errorType 'command') must NOT feed the storm-breaker.
 * B) Storm signatures are scoped per target (machine) — one dead host must
 *    not suppress failures on healthy hosts.
 * C) The suppression message must not imply a timed cooldown that does not
 *    exist ("Try again shortly.") — it states the per-run nature instead.
 *
 * Runs against a throwaway DB — same hard-refusal pattern as run-steps.test.ts.
 */
process.env.DB_PATH = '/tmp/ssh-breaker.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`ssh-breaker.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}
// Arm the live (non-shadow) breaker at a low threshold for the test.
process.env.SELF_HEAL_SHADOW = 'false';
process.env.SELF_HEAL_ENABLED = 'true';
process.env.SELF_HEAL_STORM_THRESHOLD = '3';

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

type MiddlewareMod = typeof import('../../tools/tool-middleware');

let mw: MiddlewareMod;

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  const db = await import('../../db');
  db.getDb(); // force init
  mw = await import('../../tools/tool-middleware');
});

function fakeCtx(runId: string) {
  return { runId, sessionId: 'sess-ssh-breaker', agentId: null } as import('../../tools/context').ToolContext;
}

const CMD_FAILURE = { ok: false, machine: 'megatron', exitCode: 1, stdout: '', stderr: 'no match', errorType: 'command' };
const connFailure = (machine: string) => ({
  ok: false, machine, exitCode: null, stdout: '', stderr: '', errorType: 'connection',
  error: `no route to host (${machine})`,
});

test('A: non-zero remote exit codes never feed the storm-breaker', async () => {
  const runId = randomUUID();
  for (let i = 0; i < 6; i++) {
    const out = await mw.invokeTool({
      name: 'ssh_run',
      args: { machine: 'megatron', command: 'grep needle /etc/hosts' },
      ctx: fakeCtx(runId),
      run: async () => ({ ...CMD_FAILURE }),
    }) as { ok: boolean; exitCode?: number; error?: string };
    assert.equal(out.ok, false);
    assert.equal(out.exitCode, 1, 'real command result must pass through');
    assert.ok(!out.error || !/storm-breaker/i.test(out.error), `call ${i + 1} must not be breaker-suppressed`);
  }
});

test('B: storm on one machine does not suppress failures on another', async () => {
  const runId = randomUUID();
  let last: { ok: boolean; error?: string } | undefined;
  for (let i = 0; i < 3; i++) {
    last = await mw.invokeTool({
      name: 'ssh_run',
      args: { machine: 'megatron', command: 'uptime' },
      ctx: fakeCtx(runId),
      run: async () => connFailure('megatron'),
    }) as { ok: boolean; error?: string };
  }
  assert.ok(last && /storm-breaker/i.test(last.error ?? ''), 'megatron should be suppressed at threshold');
  assert.ok(/'megatron'/.test(last!.error!), 'suppression message names the scoped machine');

  // Same run, different machine: NOT suppressed, real error surfaces.
  const other = await mw.invokeTool({
    name: 'ssh_run',
    args: { machine: 'kubuntu', command: 'uptime' },
    ctx: fakeCtx(runId),
    run: async () => connFailure('kubuntu'),
  }) as { ok: boolean; error?: string };
  assert.equal(other.ok, false);
  assert.ok(!/storm-breaker/i.test(other.error ?? ''), 'kubuntu must not inherit megatron\'s storm');
  assert.ok(/kubuntu/.test(other.error ?? ''), 'kubuntu\'s real error must pass through');
});

test('C: suppression message does not imply a timed cooldown', async () => {
  const runId = randomUUID();
  let last: { ok: boolean; error?: string } | undefined;
  for (let i = 0; i < 3; i++) {
    last = await mw.invokeTool({
      name: 'ssh_run',
      args: { machine: 'starscream', command: 'uptime' },
      ctx: fakeCtx(runId),
      run: async () => connFailure('starscream'),
    }) as { ok: boolean; error?: string };
  }
  const msg = last!.error!;
  assert.ok(/storm-breaker/i.test(msg), 'expected suppression at threshold');
  assert.ok(!/try again shortly/i.test(msg), 'must not imply a timed cooldown');
  assert.ok(/no timed cooldown/i.test(msg) && /new run starts at zero/i.test(msg), 'must state the per-run nature of the guard');
});

// Regression for the ':'-delimiter trap: extractModuleIdent (failure-event.ts)
// strips /:\d+.*$/ from artifactRef, so 'ssh_run:10.0.0.5' or 'ssh_run:12345'
// would collapse back to bare 'ssh_run' — re-creating the host-blind signature
// for exactly the numeric-shaped targets. The '#' delimiter never collides.
test('D: numeric targets (IP, pure-digit id) stay scoped per machine', async () => {
  const runId = randomUUID();

  // Storm out an IP-shaped target.
  let last: { ok: boolean; error?: string } | undefined;
  for (let i = 0; i < 3; i++) {
    last = await mw.invokeTool({
      name: 'ssh_run',
      args: { machine: '10.0.0.5', command: 'uptime' },
      ctx: fakeCtx(runId),
      run: async () => connFailure('10.0.0.5'),
    }) as { ok: boolean; error?: string };
  }
  assert.ok(/storm-breaker/i.test(last!.error!), 'IP target should be suppressed at threshold');
  assert.ok(/'10\.0\.0\.5'/.test(last!.error!), 'suppression message names the IP');

  // A healthy host in the SAME run must not inherit the IP's storm — with a
  // ':' delimiter both would share the bare 'ssh_run' signature and this
  // call would be wrongly suppressed.
  const healthy = await mw.invokeTool({
    name: 'ssh_run',
    args: { machine: 'kubuntu', command: 'uptime' },
    ctx: fakeCtx(runId),
    run: async () => connFailure('kubuntu'),
  }) as { ok: boolean; error?: string };
  assert.ok(!/storm-breaker/i.test(healthy.error ?? ''), 'healthy host must not inherit the IP storm');

  // Pure-digit target: storm it out, confirm suppression names it.
  for (let i = 0; i < 3; i++) {
    last = await mw.invokeTool({
      name: 'ssh_run',
      args: { machine: '12345', command: 'uptime' },
      ctx: fakeCtx(runId),
      run: async () => connFailure('12345'),
    }) as { ok: boolean; error?: string };
  }
  assert.ok(/storm-breaker/i.test(last!.error!), 'pure-digit target should be suppressed at threshold');
  assert.ok(/'12345'/.test(last!.error!), 'suppression message names the pure-digit target');

  // And a third host is still unaffected.
  const third = await mw.invokeTool({
    name: 'ssh_run',
    args: { machine: 'optimus', command: 'uptime' },
    ctx: fakeCtx(runId),
    run: async () => connFailure('optimus'),
  }) as { ok: boolean; error?: string };
  assert.ok(!/storm-breaker/i.test(third.error ?? ''), 'third host must not inherit the pure-digit storm');
});

// ── E/F: policy refusals vs real faults (2026-11-27) ────────────────────────
// bash_run's guards (deploy-tree deps guard, hard-deny denylist) return
// ok:false before anything runs. classifyOutcome reads that as 'permanent', so
// each refusal used to count toward the breaker and three probes near a guarded
// path disabled the shell for the rest of the run. errorType 'policy' marks a
// refusal as a decision about ONE argument, not a fault in the tool.

const POLICY_REFUSAL = {
  ok: false, exit_code: null, signal: null, stdout: '',
  stderr: "Refused: 'node_modules' resolves to the deploy tree's dependency directory.",
  duration_ms: 0, truncated: false, command: 'rm -rf node_modules', cwd: '/home/neuroclaw-v1',
  errorType: 'policy',
};

test('E: policy refusals never feed the storm-breaker', async () => {
  const runId = randomUUID();
  for (let i = 0; i < 6; i++) {
    const out = await mw.invokeTool({
      name: 'bash_run',
      args: { command: 'rm -rf node_modules' },
      ctx: fakeCtx(runId),
      run: async () => ({ ...POLICY_REFUSAL }),
    }) as { ok: boolean; stderr?: string; error?: string };
    assert.equal(out.ok, false);
    assert.match(out.stderr ?? '', /Refused/, 'the real refusal reason must pass through');
    assert.ok(!out.error || !/storm-breaker/i.test(out.error),
      `refusal ${i + 1} must not be breaker-suppressed`);
  }
});

// Negative control: without this, test E would also pass if the breaker were
// simply broken for bash_run. A genuine fault must still trip it.
test('F: a genuine bash_run fault still trips the breaker', async () => {
  const runId = randomUUID();
  let last: { ok: boolean; error?: string } | undefined;
  for (let i = 0; i < 3; i++) {
    last = await mw.invokeTool({
      name: 'bash_run',
      args: { command: 'uptime' },
      ctx: fakeCtx(runId),
      // No errorType: a spawn failure, which is a real tool fault.
      run: async () => ({ ok: false, error: 'spawn ENOENT: /bin/bash not found' }),
    }) as { ok: boolean; error?: string };
  }
  assert.ok(/storm-breaker/i.test(last?.error ?? ''),
    'real faults must still suppress at threshold — otherwise test E proves nothing');
});

test('E: success immediately after a suppression passes through (rewriter, not gate)', async () => {
  const runId = randomUUID();
  for (let i = 0; i < 3; i++) {
    await mw.invokeTool({
      name: 'ssh_run', args: { machine: 'megatron', command: 'uptime' },
      ctx: fakeCtx(runId), run: async () => connFailure('megatron'),
    });
  }
  const ok = await mw.invokeTool({
    name: 'ssh_run', args: { machine: 'megatron', command: 'uptime' },
    ctx: fakeCtx(runId), run: async () => ({ ok: true, exitCode: 0, stdout: 'up', stderr: '' }),
  }) as { ok: boolean; exitCode?: number };
  assert.equal(ok.ok, true);
  assert.equal(ok.exitCode, 0);
});

const brokerFailure = { ok: false, error: 'infisical_login_timeout', errorType: 'timeout' };

test('F: broker fault is scoped to broker, real error leads, no false remedy', async () => {
  const runId = randomUUID();
  let last: { ok: boolean; error?: string } | undefined;
  for (let i = 0; i < 3; i++) {
    last = await mw.invokeTool({
      name: 'ssh_run', args: { machine: 'netbird', command: 'uptime' },
      ctx: fakeCtx(runId), run: async () => ({ ...brokerFailure }),
    }) as { ok: boolean; error?: string };
  }
  const msg = last!.error!;
  assert.ok(msg.startsWith('infisical_login_timeout'), 'real error must lead');
  assert.ok(/scope 'broker'/.test(msg), 'scoped to the failing module');
  assert.ok(!/netbird.*(locked|storm)/i.test(msg.split('\n')[1] ?? ''), 'must not blame the requested host');
  assert.ok(!/end the turn and start fresh|lifts on the next run/i.test(msg), 'no false remedy');
});

test('G: runId-less turns do not share a bucket across agents', async () => {
  const ctxFor = (agentId: string) =>
    ({ runId: undefined, sessionId: 's', agentId } as unknown as import('../../tools/context').ToolContext);
  const call = (agentId: string) => mw.invokeTool({
    name: 'ssh_run', args: { machine: 'megatron', command: 'uptime' },
    ctx: ctxFor(agentId), run: async () => connFailure('megatron'),
  }) as Promise<{ error?: string }>;
  await call('agent-a'); await call('agent-a');
  const b = await call('agent-b');
  assert.ok(!/storm-breaker/i.test(b.error ?? ''), 'agent-b must not inherit agent-a count');
  const a3 = await call('agent-a');
  assert.ok(/storm-breaker/i.test(a3.error ?? ''), 'agent-a trips on its own third failure');
  assert.ok(/NOT reset by ending the turn/.test(a3.error!), 'runId-less text describes real semantics');
});

/**
 * Live progress events for the native (Claude Agent SDK) plane, and the
 * heartbeat label they drive.
 *
 * Both modules under test are pure — no DB, no throwaway-DB guard needed.
 *
 * The structural guards at the end exist because the two highest-value
 * properties here are not expressible as unit assertions:
 *   1. the event dedup rule must be the INVERSE of native-trace.ts's, and
 *   2. updateActivity must be called with the SAME sessionId startTurn()
 *      registered — a mismatched key is a silent no-op, which is exactly the
 *      failure mode that left currentActivity constant for 10,256 heartbeats.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { NativeToolEventTracker, eventServerFor } from './native-tool-events';
import { ActivityLabeler, IDLE_LABEL } from '../agent/activity-label';
import { TRACED_PLANE_SKIP_PREFIX, shouldTraceNativeTool } from './native-trace';

// `import.meta` is unavailable under this repo's CJS transform (tsx --test);
// __dirname is the established convention in sibling suites.
const SRC = path.resolve(__dirname, '..');
const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8');

/** Strip comments LINE-WISE. A regex-based block stripper eats real code here:
 *  routes.ts registers paths containing `/*`, which a naive stripper reads as a
 *  comment opener and swallows the rest of the file (burned on this 2026-10-03). */
const codeLines = (src: string): string =>
  src.split('\n')
     .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
     .join('\n');

// ── 1. THE DEDUP INVERSION — the single most important property ─────────────

test('event tracker emits for mcp__neuroclaw__* even though the TRACER skips them', () => {
  const tool = `${TRACED_PLANE_SKIP_PREFIX}write_vault_note`;
  // Precondition: this really is a tool the span tracer declines.
  assert.equal(shouldTraceNativeTool(tool), false,
    'fixture invalid — native-trace is supposed to SKIP this tool');
  const t = new NativeToolEventTracker();
  const started = t.open('id-1', tool);
  assert.ok(started, 'reusing the tracer skip-list here would blank the live feed for the tools agents use most');
  assert.equal(started!.type, 'mcp_call_start');
  assert.equal((started as { tool: string }).tool, tool, 'raw name is emitted; prettyToolName formats at the consumer');
  assert.ok(t.settle('id-1'), 'the matching done edge must also fire');
});

test('native tools emit too — both planes feed one log', () => {
  const t = new NativeToolEventTracker();
  assert.ok(t.open('b1', 'Bash'), 'Bash is the single most common native call');
  assert.ok(t.settle('b1'));
});

// ── 2. CORRELATION — parallel calls must not cross-settle ──────────────────

test('parallel calls settle against their OWN id, out of order', () => {
  const t = new NativeToolEventTracker();
  t.open('a', 'Bash');
  t.open('b', 'Read');
  t.open('c', 'Grep');
  assert.equal(t.openCount, 3);
  // Middle one returns first — a single "pending tool" slot would mis-name this.
  const done = t.settle('b');
  assert.equal((done as { tool: string }).tool, 'Read');
  assert.equal(t.openCount, 2);
  assert.equal((t.settle('c') as { tool: string }).tool, 'Grep');
  assert.equal((t.settle('a') as { tool: string }).tool, 'Bash');
  assert.equal(t.openCount, 0, 'settled entries must be released, so the map cannot grow with turn length');
});

test('unknown / empty ids produce no event — an unmatched done corrupts the tally', () => {
  const t = new NativeToolEventTracker();
  assert.equal(t.settle('never-opened'), null);
  assert.equal(t.settle(''), null);
  assert.equal(t.open('', 'Bash'), null);
  assert.equal(t.open('x', ''), null);
});

test('a duplicate open for one id does not double-count', () => {
  const t = new NativeToolEventTracker();
  assert.ok(t.open('dup', 'Bash'));
  assert.equal(t.open('dup', 'Bash'), null, 'second open would increment the running count twice');
  assert.equal(t.openCount, 1);
});

// ── 3. ABORT — a spinner must not outlive its work ─────────────────────────

test('settleAll resolves every abandoned call, oldest first', () => {
  const t = new NativeToolEventTracker();
  t.open('1', 'Bash');
  t.open('2', 'Read');
  const out = t.settleAll();
  assert.equal(out.length, 2, 'every bail path (give-up, timeout, break) ends without a tool_result');
  assert.deepEqual(out.map(e => (e as { tool: string }).tool), ['Bash', 'Read']);
  assert.ok(out.every(e => e.type === 'mcp_call_done'));
  assert.equal(t.openCount, 0);
  assert.deepEqual(t.settleAll(), [], 'second call must be a no-op, not a replay');
});

test('server field distinguishes in-process from native without affecting .tool', () => {
  assert.equal(eventServerFor('mcp__neuroclaw__search_memory'), 'neuroclaw');
  assert.equal(eventServerFor('mcp__perplexity__perplexity_search'), 'perplexity');
  assert.equal(eventServerFor('Bash'), 'native');
});

// ── 4. THE HEARTBEAT LABEL ─────────────────────────────────────────────────

test('label leaves the thinking default on the first tool and strips the mcp prefix', () => {
  const l = new ActivityLabeler();
  assert.equal(l.label(), IDLE_LABEL, 'a fresh turn is thinking');
  assert.equal(l.start('mcp__neuroclaw__search_memory'), 'tool: search_memory',
    'the label is rendered to a human inside "Working on it… [..]"');
  assert.equal(l.done('mcp__neuroclaw__search_memory'), IDLE_LABEL);
});

test('a completion reveals what is still running — never a premature "thinking"', () => {
  const l = new ActivityLabeler();
  l.start('Bash');
  l.start('Read');
  assert.equal(l.depth, 2);
  // The OLDER call returns first — deliberately, so a blind `pop()` is also
  // caught here, not just a bare depth counter. A depth counter would have to
  // report 'thinking'; a pop would wrongly name Bash, the call that finished.
  // At a 10s heartbeat interval either wrong label IS the user's whole view.
  assert.equal(l.done('Bash'), 'tool: Read', 'must name the call still in flight');
  assert.equal(l.done('Read'), IDLE_LABEL, 'only now is nothing running');
});

test('the same tool twice concurrently decrements once per completion', () => {
  const l = new ActivityLabeler();
  l.start('Bash');
  l.start('Bash');
  assert.equal(l.done('Bash'), 'tool: Bash', 'one of the two is still running');
  assert.equal(l.depth, 1);
  assert.equal(l.done('Bash'), IDLE_LABEL);
});

test('an unmatched done cannot pop an unrelated running tool', () => {
  const l = new ActivityLabeler();
  l.start('Bash');
  assert.equal(l.done('NeverStarted'), 'tool: Bash',
    'popping blind would name a tool that had already finished');
  assert.equal(l.depth, 1);
});

test('label state cannot grow unboundedly on a runaway turn', () => {
  const l = new ActivityLabeler();
  for (let i = 0; i < 500; i++) l.start('Bash');
  assert.ok(l.depth <= 64, `tracked set must be capped, got ${l.depth}`);
  assert.equal(l.label(), 'tool: Bash');
});

// ── 5. STRUCTURAL GUARDS ───────────────────────────────────────────────────

test('GUARD: claude-cli emits both edges and settles the abort path', () => {
  const code = codeLines(read('providers/claude-cli.ts'));
  assert.match(code, /nativeEvents\.open\(/, 'the tool_use edge must emit a start');
  assert.match(code, /nativeEvents\.settle\(/, 'the tool_result edge must emit a done');
  assert.match(code, /nativeEvents\.settleAll\(\)/,
    'without the abort sweep, a bail leaves the Discord feed pinned at "running" forever');
  // The abort sweep belongs in the finally, next to the span sweep — not on a
  // happy path, which would miss every give-up / timeout / break.
  const fin = code.slice(code.indexOf('} finally {'));
  assert.match(fin, /nativeEvents\.settleAll\(\)/, 'settleAll must live in the finally block');
});

test('GUARD: claude-cli never awaits onMeta from the SDK message loop', () => {
  const code = codeLines(read('providers/claude-cli.ts'));
  assert.doesNotMatch(code, /await\s+opts\.onMeta/,
    'trackActivity runs before extractTextChunk — awaiting a stalling consumer would stall the whole output stream');
  assert.match(code, /emitMeta\s*=\s*\(/, 'emits go through the non-throwing fire-and-forget helper');
});

test('GUARD: the tracer skip-list is NOT reused for event emission', () => {
  const ev = codeLines(read('providers/native-tool-events.ts'));
  assert.doesNotMatch(ev, /TRACED_PLANE_SKIP_PREFIX|shouldTraceNativeTool/,
    'inheriting the span tracer\'s skip would hide every mcp__neuroclaw__* tool from the live feed');
});

test('GUARD: updateActivity is wired on BOTH meta edges, keyed to the registered session', () => {
  const code = codeLines(read('dashboard/routes.ts'));
  assert.match(code, /updateActivity\(sessionId,\s*labeler\.start\(/,
    'mcp_call_start must move the label off its thinking default');
  assert.match(code, /updateActivity\(sessionId,\s*labeler\.done\(/,
    'without the done edge the label would name a finished tool for the rest of the turn');
  // The key must be the very `sessionId` startTurn() registered; any other
  // identifier makes updateActivity a silent no-op.
  assert.match(code, /startTurn\(\{\s*sessionId,/,
    'turn-state is registered under the bare `sessionId` this sink closes over');
  assert.doesNotMatch(code, /updateActivity\(\s*(capturedSessionId|runId)\b/,
    'labelling under a run id or a captured id would never match the turn-state map');
});

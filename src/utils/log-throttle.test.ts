// Run with: npx tsx --test src/utils/log-throttle.test.ts
//
// Regression suite for repeated-line throttling.
//
// Context: 1,186,089 lines (54.5%) of a 351 MB neuroclaw.log were ONE repeated
// WARN from the 2026-08-28..09-01 Discord gateway incident, 735,233 of them on
// 2026-08-31 alone. Each copy cost a sync file append, a stdout write, an SSE
// broadcast and an analytics insert.
//
// The two cases that actually decide whether this works:
//   * the signature must EXCLUDE the data blob (the real storm's botId varies
//     per line, so keying on data collapses nothing), and
//   * the burst allowance must re-arm on a QUIET GAP, not on a clock tick — a
//     window that re-arms on a tick caps a signature at BURST_LIMIT/window
//     forever, which measured out at 1.72x on the real storm.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  throttle, drainThrottleSummaries, trackedSignatureCount,
  _resetThrottleForTests, QUIET_GAP_MS, BURST_LIMIT, FLUSH_EVERY, MAX_SIGNATURES,
} from './log-throttle';

// ── throttle: the signature decision that makes or breaks it ────────────────

test('the storm collapses: identical message, VARYING data, still throttles', () => {
  // This is the real 1.18M-line shape. Keying the signature on `data` would
  // make every line unique and collapse nothing.
  _resetThrottleForTests();
  const msg = 'discord-bot: shard WebSocket error';
  let emitted = 0;
  for (let i = 0; i < 1000; i++) {
    // data varies per line (botId) — deliberately NOT passed to throttle()
    const v = throttle('warn', msg, 1_000_000);
    if (v.emit) emitted++;
  }
  assert.equal(emitted, BURST_LIMIT, `only the first ${BURST_LIMIT} get through`);
});

test('a long storm still reports itself: a summary every FLUSH_EVERY suppressed', () => {
  _resetThrottleForTests();
  const msg = 'discord-bot: shard WebSocket error';
  const summaries: string[] = [];
  const total = BURST_LIMIT + FLUSH_EVERY * 3;
  for (let i = 0; i < total; i++) {
    const v = throttle('warn', msg, 1_000_000);
    if (v.summary) summaries.push(v.summary);
  }
  assert.equal(summaries.length, 3, 'one summary per FLUSH_EVERY suppressed');
  for (const s of summaries) {
    assert.match(s, new RegExp(`suppressed ${FLUSH_EVERY} repeat`));
    assert.match(s, /\[WARN\] discord-bot: shard WebSocket error/, 'names the collapsed line');
  }
});

test('a CONTINUOUS storm never re-arms its burst allowance', () => {
  // THE CASE THE FROZEN-CLOCK TESTS COULD NOT SEE. An earlier version reset the
  // allowance on a fixed 10s window tick, which caps a signature at
  // BURST_LIMIT per window FOREVER — 172,800 lines/day, a 1.72x reduction on
  // the measured 1,186,089-line storm. Every other throttle test here passes
  // against that version, because they replay at a single timestamp and so
  // never advance past a window boundary.
  _resetThrottleForTests();
  const msg = 'discord-bot: shard WebSocket error';
  const RATE_MS = 118; // the measured storm rate, ~8.5 lines/sec
  const lines = 100_000;

  let t = 1_000_000;
  let emitted = 0, summaries = 0;
  for (let i = 0; i < lines; i++) {
    const v = throttle('warn', msg, t);
    if (v.emit) emitted++;
    if (v.summary) summaries++;
    t += RATE_MS;
  }

  assert.equal(emitted, BURST_LIMIT, 'full lines must NOT scale with storm length');
  const written = emitted + summaries;
  assert.ok(
    lines / written > 100,
    `expected >100x reduction, got ${(lines / written).toFixed(1)}x (${written} lines written)`,
  );
});

test('a periodic job still logs every tick — throttling must not silence heartbeats', () => {
  // The stale-run sweeper accounts for 183,303 lines by logging once per 60s
  // tick. That is a volume problem to be fixed by log LEVEL, not by throttling:
  // silently dropping a periodic heartbeat would hide an outage.
  _resetThrottleForTests();
  const msg = 'stale-run-sweeper: sweep complete';
  let t = 1_000_000;
  for (let i = 0; i < 500; i++) {
    assert.equal(throttle('info', msg, t).emit, true, `tick ${i} must pass`);
    t += 60_000;
  }
});

test('distinct messages do not throttle each other', () => {
  _resetThrottleForTests();
  for (let i = 0; i < 200; i++) {
    assert.equal(throttle('info', `unique message ${i}`, 1_000_000).emit, true);
  }
});

test('different levels of the same text are tracked separately', () => {
  _resetThrottleForTests();
  const msg = 'same text';
  for (let i = 0; i < BURST_LIMIT; i++) throttle('warn', msg, 1_000_000);
  assert.equal(throttle('warn',  msg, 1_000_000).emit, false, 'warn is now throttled');
  assert.equal(throttle('error', msg, 1_000_000).emit, true,  'error is a separate signature');
});

test('when the burst ends, the next line carries the outstanding count', () => {
  _resetThrottleForTests();
  const msg = 'discord-bot: shard WebSocket error';
  const t0 = 1_000_000;
  for (let i = 0; i < BURST_LIMIT + 7; i++) throttle('warn', msg, t0);

  const after = throttle('warn', msg, t0 + QUIET_GAP_MS + 1);
  assert.equal(after.emit, true, 'first line after the storm is emitted');
  assert.match(String(after.summary), /suppressed 7 repeat/, 'settles the tally');

  // And the tally is not double-reported.
  const next = throttle('warn', msg, t0 + QUIET_GAP_MS + 2);
  assert.equal(next.summary, null);
});

test('a slow repeat that never exceeds the window is never throttled', () => {
  _resetThrottleForTests();
  const msg = 'stale-run-sweeper: sweep complete';
  let t = 1_000_000;
  for (let i = 0; i < 50; i++) {
    assert.equal(throttle('info', msg, t).emit, true, `tick ${i} must pass`);
    t += QUIET_GAP_MS + 1; // one per window, like a 60s interval job
  }
});

test('tracked signatures stay bounded under a high-cardinality flood', () => {
  _resetThrottleForTests();
  let t = 1_000_000;
  for (let i = 0; i < MAX_SIGNATURES * 4; i++) {
    throttle('info', `flood ${i}`, t);
    t += QUIET_GAP_MS + 1; // each lapses, so eviction is reachable
  }
  assert.ok(
    trackedSignatureCount() <= MAX_SIGNATURES,
    `expected <= ${MAX_SIGNATURES}, got ${trackedSignatureCount()}`,
  );
});

test('drainThrottleSummaries reports outstanding counts and clears them', () => {
  _resetThrottleForTests();
  const msg = 'discord-bot: shard WebSocket error';
  for (let i = 0; i < BURST_LIMIT + 5; i++) throttle('warn', msg, 1_000_000);

  const drained = drainThrottleSummaries();
  assert.equal(drained.length, 1);
  assert.match(drained[0], /suppressed 5 repeat/);
  assert.deepEqual(drainThrottleSummaries(), [], 'nothing owed after a drain');
});

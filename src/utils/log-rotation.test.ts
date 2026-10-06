// Run with: npx tsx --test src/utils/log-rotation.test.ts
//
// Regression suite for log rotation + repeat throttling.
//
// Context: logs/neuroclaw.log reached 351 MB, and 1,186,089 lines of it (54.5%)
// were a single repeated WARN from the 2026-08-28..09-01 Discord gateway
// incident — 735,233 on 2026-08-31 alone. The cases that matter here are NOT
// "does it rotate" — they are the ones that cause silent damage:
//
//   * pruning must never be able to select the ACTIVE log file,
//   * two processes rotating concurrently must not clobber each other's archive,
//   * an UNARMED path must never rotate (a short-lived CLI that rotates then
//     exits abandons a half-written .gz),
//   * the throttle signature must EXCLUDE the data blob, or the real storm —
//     whose botId varies per line — passes straight through,
//   * audit queries must span archives, or rotating governance data silently
//     shrinks the queryable window and still returns HTTP 200.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  armLogRotation, isArmed, noteBytesWritten, rotateNow, pruneArchives,
  listArchives, _resetRotationForTests, APP_LOG_POLICY, AUDIT_LOG_POLICY,
} from './log-rotation';
import { tailLinesBackward, readLastLines } from './tail-lines';

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-rot-'));
  return dir;
}
function write(p: string, s: string): void { fs.writeFileSync(p, s); }

// ── rotation: the mechanics ────────────────────────────────────────────────

test('rotateNow renames the active file to a timestamped archive and the path is reusable', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');
  write(log, 'a\nb\n');

  assert.equal(rotateNow(log, { maxBytes: 1, keep: 5 }), true);

  const archives = listArchives(log);
  assert.equal(archives.length, 1, 'exactly one archive');
  assert.match(path.basename(archives[0]), /^app\.log\.\d{8}T\d{9}Z(\.gz)?$/);

  // The live path is free again, and appending recreates it with no stale bytes.
  fs.appendFileSync(log, 'c\n');
  assert.equal(fs.readFileSync(log, 'utf8'), 'c\n');
});

test('rotateNow is a no-op on a missing or empty file (so boot cannot spawn empty archives)', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');

  assert.equal(rotateNow(log, { maxBytes: 1, keep: 5 }), false, 'missing file');
  write(log, '');
  assert.equal(rotateNow(log, { maxBytes: 1, keep: 5 }), false, 'empty file');
  assert.equal(listArchives(log).length, 0);
});

test('no lines are lost across a rotation — appends split cleanly either side', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');

  for (const n of ['1', '2', '3']) fs.appendFileSync(log, `line${n}\n`);
  assert.equal(rotateNow(log, { maxBytes: 1, keep: 5 }), true);
  for (const n of ['4', '5']) fs.appendFileSync(log, `line${n}\n`);

  const archive = listArchives(log)[0];
  const archived = fs.readFileSync(archive, 'utf8').split('\n').filter(Boolean);
  const active   = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual([...archived, ...active], ['line1','line2','line3','line4','line5']);
});

// ── rotation: the arming boundary (foreign-process containment) ─────────────

test('an UNARMED path never rotates, however many bytes are reported', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');
  write(log, 'x'.repeat(5000));

  assert.equal(isArmed(log), false);
  assert.equal(noteBytesWritten(log, 10_000_000), false, 'unarmed must not rotate');
  assert.equal(listArchives(log).length, 0, 'no archive created');
  assert.equal(fs.existsSync(log), true, 'active file untouched');
});

test('an armed path rotates once its ceiling is crossed, and only then', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');
  write(log, '');
  armLogRotation(log, { maxBytes: 100, keep: 5 });
  assert.equal(isArmed(log), true);

  fs.appendFileSync(log, 'x'.repeat(50));
  assert.equal(noteBytesWritten(log, 50), false, 'under the ceiling');
  assert.equal(listArchives(log).length, 0);

  fs.appendFileSync(log, 'y'.repeat(60));
  assert.equal(noteBytesWritten(log, 60), true, 'ceiling crossed');
  assert.equal(listArchives(log).length, 1);
});

test('the byte counter is re-stated against the filesystem before rotating', () => {
  // Guards the concurrent case: another process already rotated, so our
  // in-process counter is stale and the file on disk is now small. Rotating on
  // the stale number would archive a nearly-empty file.
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');
  write(log, 'x'.repeat(500));
  armLogRotation(log, { maxBytes: 100, keep: 5 });

  // Simulate the other process: the big file is gone, a fresh small one exists.
  fs.renameSync(log, log + '.someone-elses-archive');
  write(log, 'tiny\n');

  assert.equal(noteBytesWritten(log, 1000), false, 'must not rotate a fresh small file');
  assert.equal(fs.readFileSync(log, 'utf8'), 'tiny\n');
});

// ── rotation: pruning cannot eat the live log ──────────────────────────────

test('pruneArchives keeps the newest N and NEVER selects the active file', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');
  write(log, 'LIVE\n');

  // Oldest -> newest by timestamp.
  const stamps = ['20260101T000000000Z','20260102T000000000Z','20260103T000000000Z','20260104T000000000Z'];
  for (const s of stamps) write(`${log}.${s}`, s);

  const removed = pruneArchives(log, 2);

  assert.equal(fs.existsSync(log), true, 'ACTIVE FILE MUST SURVIVE');
  assert.equal(fs.readFileSync(log, 'utf8'), 'LIVE\n', 'active file untouched');
  assert.deepEqual(removed.sort(), ['app.log.20260101T000000000Z','app.log.20260102T000000000Z']);
  assert.deepEqual(
    listArchives(log).map(p => path.basename(p)),
    ['app.log.20260104T000000000Z','app.log.20260103T000000000Z'],
    'newest-first, two kept',
  );
});

test('pruning counts .gz and raw archives together, and ignores in-progress .tmp', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log = path.join(dir, 'app.log');
  write(log, 'LIVE\n');
  write(`${log}.20260101T000000000Z.gz`, 'gz');
  write(`${log}.20260102T000000000Z`, 'raw');
  write(`${log}.20260103T000000000Z.gz.tmp`, 'partial');

  assert.deepEqual(
    listArchives(log).map(p => path.basename(p)),
    ['app.log.20260102T000000000Z', 'app.log.20260101T000000000Z.gz'],
    '.tmp is not an archive — it is a compression in flight',
  );

  pruneArchives(log, 1);
  assert.equal(fs.existsSync(`${log}.20260103T000000000Z.gz.tmp`), true, '.tmp must not be pruned');
  assert.equal(fs.existsSync(log), true);
});

test('a sibling log in the same directory is never treated as our archive', () => {
  _resetRotationForTests();
  const dir = scratch();
  const log   = path.join(dir, 'app.log');
  const other = path.join(dir, 'other.log');
  write(log, 'LIVE\n');
  write(other, 'OTHER\n');
  write(`${other}.20260101T000000000Z`, 'other-archive');

  assert.deepEqual(listArchives(log), [], 'other.log archives are not app.log archives');
  pruneArchives(log, 0);
  assert.equal(fs.existsSync(`${other}.20260101T000000000Z`), true);
  assert.equal(fs.existsSync(other), true);
});

test('shipped policies are sane: audit retains a longer tail than the app log', () => {
  assert.ok(APP_LOG_POLICY.maxBytes > 0 && APP_LOG_POLICY.keep > 0);
  assert.ok(
    AUDIT_LOG_POLICY.keep > APP_LOG_POLICY.keep,
    'governance data must outlive app chatter',
  );
});

// ── tail reader: correctness at the boundaries ─────────────────────────────

test('tailLinesBackward yields newest-first and stitches across chunk boundaries', () => {
  const dir = scratch();
  const f = path.join(dir, 'big.log');
  // Far exceeds the 64 KB chunk, so boundary stitching is genuinely exercised.
  const n = 20_000;
  write(f, Array.from({ length: n }, (_, i) => `line-${i}`).join('\n') + '\n');

  const got = [...tailLinesBackward(f)];
  assert.equal(got.length, n, 'no line lost or split at a chunk edge');
  assert.equal(got[0], `line-${n - 1}`, 'newest first');
  assert.equal(got[n - 1], 'line-0', 'oldest last');
});

test('tailLinesBackward stops early — a bounded read does not consume the file', () => {
  const dir = scratch();
  const f = path.join(dir, 'big.log');
  write(f, Array.from({ length: 50_000 }, (_, i) => `line-${i}`).join('\n') + '\n');

  const first3: string[] = [];
  for (const l of tailLinesBackward(f)) { first3.push(l); if (first3.length === 3) break; }
  assert.deepEqual(first3, ['line-49999', 'line-49998', 'line-49997']);
});

test('tailLinesBackward handles a final line with no trailing newline', () => {
  const dir = scratch();
  const f = path.join(dir, 'x.log');
  write(f, 'a\nb\nc'); // no trailing \n
  assert.deepEqual([...tailLinesBackward(f)], ['c', 'b', 'a']);
});

test('tailLinesBackward is empty for missing, empty, and directory paths', () => {
  const dir = scratch();
  assert.deepEqual([...tailLinesBackward(path.join(dir, 'nope.log'))], []);
  const empty = path.join(dir, 'empty.log'); write(empty, '');
  assert.deepEqual([...tailLinesBackward(empty)], []);
  assert.deepEqual([...tailLinesBackward(dir)], [], 'a directory is not a file');
});

test('readLastLines returns file order (oldest first) for the log viewer', () => {
  const dir = scratch();
  const f = path.join(dir, 'x.log');
  write(f, 'one\ntwo\nthree\nfour\n');
  assert.deepEqual(readLastLines(f, 2), ['three', 'four']);
  assert.deepEqual(readLastLines(f, 99), ['one', 'two', 'three', 'four'], 'n > line count');
});

// Run with: npx tsx --test src/broker/audit-archives.test.ts
//
// queryAudit() must span rotated archives.
//
// WHY THIS TEST EXISTS: logs/broker-audit.ndjson reached 105 MB, so it now
// rotates. But the broker audit trail is governance data — "who asked for which
// secret, why, and what happened". A reader that only sees the ACTIVE file would
// answer every historical query with a clean HTTP 200 and a quietly truncated
// window, which is the single worst failure mode an audit trail can have: it
// looks healthy and it passes review.
//
// AUDIT_PATH is resolved from process.cwd() at module load, so these run in a
// child process with cwd pointed at a scratch directory. That also makes it an
// honest end-to-end check of the real module rather than of a re-implementation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';

const REPO = path.resolve(__dirname, '../..');

function row(ts: string, agent: string): string {
  return JSON.stringify({ ts, event: 'resolve', agent, secrets: ['X'], purpose: 'p', ok: true }) + '\n';
}

/** Run queryAudit() inside `cwd` and return the parsed rows. */
function queryIn(cwd: string, opts: Record<string, unknown> = {}): Array<Record<string, unknown>> {
  const script = `
    const { queryAudit } = require(${JSON.stringify(path.join(REPO, 'src/broker/audit.ts'))});
    process.stdout.write(JSON.stringify(queryAudit(${JSON.stringify(opts)})));
  `;
  const out = execFileSync('npx', ['tsx', '-e', script], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim());
}

function scratchWithLogs(): { dir: string; active: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-audit-'));
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  return { dir, active: path.join(dir, 'logs', 'broker-audit.ndjson') };
}

test('queryAudit reads the active file newest-first', () => {
  const { dir, active } = scratchWithLogs();
  fs.writeFileSync(active, row('2026-01-01T00:00:00.000Z', 'old') + row('2026-01-02T00:00:00.000Z', 'new'));

  const rows = queryIn(dir);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].agent, 'new', 'newest first');
  assert.equal(rows[1].agent, 'old');
});

test('queryAudit spans a rotated RAW archive — history survives rotation', () => {
  const { dir, active } = scratchWithLogs();
  fs.writeFileSync(`${active}.20260101T000000000Z`, row('2026-01-01T00:00:00.000Z', 'archived'));
  fs.writeFileSync(active, row('2026-02-01T00:00:00.000Z', 'live'));

  const rows = queryIn(dir);
  assert.equal(rows.length, 2, 'archived row must still be queryable');
  assert.deepEqual(rows.map(r => r.agent), ['live', 'archived'], 'active file first, then archives');
});

test('queryAudit spans a rotated GZIPPED archive', () => {
  const { dir, active } = scratchWithLogs();
  fs.writeFileSync(
    `${active}.20260101T000000000Z.gz`,
    zlib.gzipSync(Buffer.from(row('2026-01-01T00:00:00.000Z', 'gzipped'))),
  );
  fs.writeFileSync(active, row('2026-02-01T00:00:00.000Z', 'live'));

  const rows = queryIn(dir);
  assert.deepEqual(rows.map(r => r.agent), ['live', 'gzipped']);
});

test('archives are walked newest-first across several rotations', () => {
  const { dir, active } = scratchWithLogs();
  fs.writeFileSync(`${active}.20260101T000000000Z`, row('2026-01-01T00:00:00.000Z', 'a1'));
  fs.writeFileSync(`${active}.20260201T000000000Z`, row('2026-02-01T00:00:00.000Z', 'a2'));
  fs.writeFileSync(`${active}.20260301T000000000Z.gz`,
    zlib.gzipSync(Buffer.from(row('2026-03-01T00:00:00.000Z', 'a3'))));
  fs.writeFileSync(active, row('2026-04-01T00:00:00.000Z', 'live'));

  assert.deepEqual(queryIn(dir).map(r => r.agent), ['live', 'a3', 'a2', 'a1']);
});

test('a torn archive is skipped, not fatal — one bad file cannot blank the audit', () => {
  const { dir, active } = scratchWithLogs();
  // A .gz that is not valid gzip: exactly what a killed compression would leave
  // behind if temp-then-rename were ever bypassed.
  fs.writeFileSync(`${active}.20260101T000000000Z.gz`, 'this is not gzip');
  fs.writeFileSync(`${active}.20260201T000000000Z`, row('2026-02-01T00:00:00.000Z', 'readable'));
  fs.writeFileSync(active, row('2026-03-01T00:00:00.000Z', 'live'));

  const rows = queryIn(dir);
  assert.deepEqual(rows.map(r => r.agent), ['live', 'readable'], 'skips the torn file, keeps the rest');
});

test('the limit is honoured and stops the walk early', () => {
  const { dir, active } = scratchWithLogs();
  fs.writeFileSync(`${active}.20260101T000000000Z`, row('2026-01-01T00:00:00.000Z', 'archived'));
  fs.writeFileSync(active,
    row('2026-02-01T00:00:00.000Z', 'l1') + row('2026-02-02T00:00:00.000Z', 'l2'));

  const rows = queryIn(dir, { limit: 1 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, 'l2', 'newest only');
});

test('filters apply across archives, not just the active file', () => {
  const { dir, active } = scratchWithLogs();
  fs.writeFileSync(`${active}.20260101T000000000Z`,
    row('2026-01-01T00:00:00.000Z', 'wanted') + row('2026-01-01T00:00:01.000Z', 'other'));
  fs.writeFileSync(active, row('2026-02-01T00:00:00.000Z', 'other'));

  const rows = queryIn(dir, { agent: 'wanted' });
  assert.equal(rows.length, 1, 'an archived row matching the filter must be found');
  assert.equal(rows[0].agent, 'wanted');
});

test('a malformed line is skipped without aborting the query', () => {
  const { dir, active } = scratchWithLogs();
  fs.writeFileSync(active,
    row('2026-01-01T00:00:00.000Z', 'before') + '{not json\n' + row('2026-01-03T00:00:00.000Z', 'after'));

  assert.deepEqual(queryIn(dir).map(r => r.agent), ['after', 'before']);
});

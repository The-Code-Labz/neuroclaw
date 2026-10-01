/**
 * Retention-sweep timestamp-format guard + audio_cache disablement.
 *
 * TWO defects are covered here, both found 2026-10-01 on the live DB.
 *
 * ── 1. The retention sweeps silently ran long ──────────────────────────────
 * Timestamp columns in this schema are written in two different formats:
 *   ISO-8601  `new Date().toISOString()` → `2026-10-01T14:25:17.963Z`
 *             (audio_cache, tts_deliveries, debug_logs)
 *   SQLite    `datetime('now')`          → `2026-10-01 14:25:17`
 *             (analytics_events, model_spend, hive_mind)
 *
 * Every sweep compared `created_at < datetime('now', '-N day')` as a STRING. For
 * the SQLite-format tables that is correct. For the ISO tables it is wrong, and
 * wrong in one direction only: at offset 10 the ISO form holds 'T' (0x54) and
 * the cutoff holds ' ' (0x20), so EVERY ISO row sharing the cutoff's calendar
 * day sorts as NEWER than the cutoff and survives — the whole cutoff day leaks
 * regardless of clock time. Nothing throws; the retention window just runs long.
 *
 * Measured: audio_cache's 1-day TTL matched 0 of 177 rows; the julianday()
 * predicate matched 124 — ~430 MB of blobs past TTL and still resident.
 *
 * Why these tests and not a fixture asserting a row count: a wrong date
 * predicate still returns a perfectly plausible number, so any fixture asserting
 * "N rows deleted" just encodes whatever the author believed. The behavioural
 * test below therefore pins the OLD predicate's failure as well as the new one's
 * success — it would pass vacuously if it only checked the fix.
 *
 * ── 2. audio_cache is write-only ──────────────────────────────────────────
 * 577 rows sampled over two days, SUM(hit_count) = 0. Two independent causes:
 *   a. No repeated input: keys hash a 1500-char chunk of an agent reply, and
 *      COUNT(DISTINCT text_hash) == COUNT(*) on every sample.
 *   b. Read/write key asymmetry: the model segment is read as the literal
 *      'default' but written as the resolved model, so a lookup can never match.
 * At ~3.2 MB/row and ~600 MB/day — multiplied ~7x by backup rotation — the
 * cache is pure write amplification, so it is now OFF by default.
 *
 * Cause (b) is deliberately NOT fixed (see the note at the lookup site in
 * job-worker.ts). That makes the default-off assertion load-bearing: if the flag
 * ever flips to on while the key is still asymmetric, the cache pays full write
 * cost for a guaranteed 0% hit rate. The test below fails if that happens.
 *
 * No DB_PATH redirect here, deliberately. These tests use an in-memory SQLite
 * for SQL semantics and plain file reads for the wiring guards, so there is no
 * path at which the production database can be opened — let alone unlinked, as
 * happened in dual-model-db.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const SRC = join(__dirname, '..');

// ── 1. SQL semantics ───────────────────────────────────────────────────────

function seed(): InstanceType<typeof Database> {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE t (id INTEGER, created_at TEXT, note TEXT);`);
  const ins = db.prepare('INSERT INTO t VALUES (?, ?, ?)');
  // Rows 1-3 are ISO; row 4 is SQLite-format. All four are >1 day old by the
  // time they are compared, so a correct 1-day sweep must take all four.
  ins.run(1, isoAgo(25), 'ISO, 25h old — same calendar day as the cutoff');
  ins.run(2, isoAgo(49), 'ISO, 49h old — a different calendar day');
  ins.run(3, isoAgo(26), 'ISO, 26h old');
  ins.run(4, sqliteAgo(25), 'SQLite-format, 25h old');
  // Row 5 is NOT old enough and must survive any correct sweep.
  ins.run(5, isoAgo(1), 'ISO, 1h old — inside the window');
  return db;
}

function isoAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}
function sqliteAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString().replace('T', ' ').slice(0, 19);
}

test('the OLD string comparison spares ISO rows that share the cutoff calendar day', () => {
  const db = seed();
  const survivors = db
    .prepare(`SELECT id, note FROM t WHERE NOT (created_at < datetime('now', ?)) ORDER BY id`)
    .all('-1 day') as Array<{ id: number; note: string }>;
  const ids = survivors.map(r => r.id);

  // Row 5 legitimately survives. Row 1 (25h old, ISO) must NOT — but under the
  // old predicate it does, because its 'T' outsorts the cutoff's space. This is
  // the bug, pinned so the fix below cannot pass vacuously.
  assert.ok(ids.includes(1), `expected the old predicate to wrongly spare row 1; survivors=${JSON.stringify(ids)}`);
  assert.ok(ids.includes(5), 'row 5 is inside the window and must survive');
  // Rows 2 and 4 were always handled correctly: row 2 differs in the day field,
  // row 4 is already in SQLite format.
  assert.ok(!ids.includes(2), 'row 2 (different calendar day) was never affected by the bug');
  assert.ok(!ids.includes(4), 'row 4 (SQLite format) was never affected by the bug');
  db.close();
});

test('olderThanClause() catches ISO and SQLite timestamps alike', () => {
  const db = seed();
  // Mirrors olderThanClause('created_at') exactly. Asserting against the
  // literal SQL rather than importing it would let the two drift; the source
  // guard below ties this string to the real implementation.
  const deleted = db.prepare(`DELETE FROM t WHERE julianday(created_at) < julianday('now', ?)`).run('-1 day').changes;
  assert.equal(deleted, 4, 'all four >1-day-old rows must be deleted, in either format');

  const left = db.prepare('SELECT id FROM t').all() as Array<{ id: number }>;
  assert.deepEqual(left.map(r => r.id), [5], 'only the in-window row may survive');
  db.close();
});

test('olderThanClause() never reaps a row whose age cannot be established', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE t (id INTEGER, created_at TEXT);`);
  db.prepare('INSERT INTO t VALUES (?, ?)').run(1, null);
  db.prepare('INSERT INTO t VALUES (?, ?)').run(2, 'not-a-timestamp');
  const deleted = db.prepare(`DELETE FROM t WHERE julianday(created_at) < julianday('now', ?)`).run('-1 day').changes;
  // julianday() yields NULL for both, and `NULL < x` is NULL, not true. An age
  // sweep must not delete rows of unknown age — documented intent, pinned here
  // so a future "fix" for NULL handling has to argue with this test first.
  assert.equal(deleted, 0, 'NULL/unparseable timestamps must be left alone, not swept');
  db.close();
});

test('olderThanClause() emits the julianday form and defaults to created_at', () => {
  const src = readFileSync(join(SRC, 'db.ts'), 'utf8');
  const m = /export function olderThanClause\(column = 'created_at'\): string \{\s*return `([^`]+)`;/.exec(src);
  assert.ok(m, 'could not locate olderThanClause() — did it move or change shape?');
  const body = m![1];
  assert.ok(body.includes('julianday('), 'olderThanClause must compare via julianday()');
  assert.ok(!/datetime\('now'/.test(body), 'olderThanClause must not string-compare against datetime()');
});

// ── 2. Every ISO-format table's sweep uses the clause ──────────────────────

// Tables whose created_at is written with toISOString(). Verified against the
// live DB 2026-10-01 by reading MAX(created_at) per table: these three carry a
// 'T' separator, the other sweep targets do not.
const ISO_TABLES = ['audio_cache', 'tts_deliveries', 'debug_logs'];

test('no DELETE against an ISO-timestamp table string-compares datetime()', () => {
  const files = [
    join(SRC, 'db.ts'),
    join(SRC, 'system/session-cleanup.ts'),
    join(SRC, 'system/cleanup.ts'),
  ];
  const offenders: string[] = [];

  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const table of ISO_TABLES) {
      // Grab each DELETE statement for this table and inspect its predicate.
      const re = new RegExp(`DELETE\\s+FROM\\s+${table}\\b([\\s\\S]{0,240}?)\`\\)`, 'gi');
      let hit: RegExpExecArray | null;
      while ((hit = re.exec(src)) !== null) {
        if (/datetime\s*\(\s*'now'/i.test(hit[1])) {
          const line = src.slice(0, hit.index).split('\n').length;
          offenders.push(`${file.replace(SRC, 'src')}:${line} DELETE FROM ${table} compares datetime('now') as a string`);
        }
      }
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `ISO-timestamp tables must sweep via olderThanClause(); offenders:\n  ${offenders.join('\n  ')}`,
  );
});

test('the ISO-table sweeps are actually wired to olderThanClause (guard is not vacuous)', () => {
  // The guard above passes if a DELETE disappears entirely. Require the real
  // call sites to exist AND use the clause, so deletion of a sweep is caught too.
  const dbSrc      = readFileSync(join(SRC, 'db.ts'), 'utf8');
  const sessionSrc = readFileSync(join(SRC, 'system/session-cleanup.ts'), 'utf8');
  const cleanupSrc = readFileSync(join(SRC, 'system/cleanup.ts'), 'utf8');

  assert.match(dbSrc,      /DELETE FROM audio_cache\s*\n\s*WHERE \$\{olderThanClause\(\)\}/,
    'pruneAudioCache must sweep audio_cache via olderThanClause()');
  assert.match(sessionSrc, /DELETE FROM tts_deliveries\s*\n\s*WHERE \$\{olderThanClause\(\)\}/,
    'pruneOldAnalyticsData must sweep tts_deliveries via olderThanClause()');
  assert.match(cleanupSrc, /DELETE FROM debug_logs WHERE \$\{olderThanClause\(\)\}/,
    'purgeOldDebugLogs must sweep debug_logs via olderThanClause()');
});

test('the SQLite-format sweeps are left on the plain comparison', () => {
  // Converting these would be harmless but needless, and would cost the index.
  // Pinned so a blanket find-and-replace does not quietly sweep them in.
  const src = readFileSync(join(SRC, 'system/session-cleanup.ts'), 'utf8');
  for (const table of ['analytics_events', 'model_spend', 'hive_mind']) {
    const re = new RegExp(`DELETE FROM ${table}\\s*\\n\\s*WHERE created_at < datetime\\('now'`);
    assert.match(src, re, `${table} stores SQLite-format timestamps; its plain comparison is correct`);
  }
});

// ── 3. audio_cache stays disabled while the key is asymmetric ─────────────

test('AUDIO_CACHE_ENABLED defaults to off', () => {
  const src = readFileSync(join(SRC, 'config.ts'), 'utf8');
  const m = /cacheTtsAudio:\s*\(process\.env\.AUDIO_CACHE_ENABLED \?\? '([^']*)'\)/.exec(src);
  assert.ok(m, 'could not locate the cacheTtsAudio config default');
  assert.equal(
    m![1], 'false',
    'audio_cache must default OFF: the read key passes the literal \'default\' for the model ' +
    'segment while the write passes the resolved model, so enabling it buys a guaranteed 0% hit ' +
    'rate at ~600 MB/day. Fix the key asymmetry in job-worker.ts before flipping this.',
  );
});

test('the TTS path gates BOTH the cache read and the cache write on the flag', () => {
  const src = readFileSync(join(SRC, 'system/job-worker.ts'), 'utf8');

  // Read side: a disabled cache must not even look, or hit_count/metrics lie.
  assert.match(src, /const cacheEnabled = config\.audio\.cacheTtsAudio;/,
    'job-worker must read the cacheTtsAudio flag');
  assert.match(src, /cacheEnabled \? getCachedAudio\(cacheKey\) : null/,
    'the cache lookup must be gated on cacheEnabled');

  // Write side is the one that actually costs disk — gating only the read would
  // leave the 600 MB/day write amplification fully intact.
  const save = /if \(cacheEnabled\) \{\s*\n\s*saveAudioCache\(/.test(src);
  assert.ok(save, 'saveAudioCache() must be gated on cacheEnabled — the write is the expensive half');
});

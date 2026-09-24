/**
 * Guards for the shared metric counters.
 *
 * Two of these protect findings that were discovered by a failing test rather
 * than by reading the code, and both fail SILENTLY in production:
 *
 *  1. `analytics_events.created_at` is stored in two different formats depending
 *     on when the database was created ("2026-09-24 14:26:30" via datetime('now')
 *     vs "2026-09-24T14:26:09Z" via strftime). A raw string comparison across
 *     them returns plausible-but-wrong counts because 'T' (84) > ' ' (32).
 *  2. incrementMetric() is called from review-service's fail-open path, whose
 *     whole contract is that nothing propagates. logAnalytics() is an unguarded
 *     sqlite write and throws when the DB is busy.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Scratch DB — must be set before the module graph pulls in db.ts.
const SCRATCH = path.join(os.tmpdir(), `metrics-test-${process.pid}.db`);
process.env.DB_PATH = SCRATCH;

const SRC        = fs.readFileSync(path.join(__dirname, 'metrics.ts'), 'utf8');
const REVIEW_SRC = fs.readFileSync(path.join(__dirname, 'review-service.ts'), 'utf8');
const DECOMP_SRC = fs.readFileSync(path.join(__dirname, 'decomposer.ts'), 'utf8');

const spaceFmt = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const isoFmt   = (ms: number) => new Date(ms).toISOString().slice(0, 19) + 'Z';

test('sinceIso comparison is normalised through datetime() on BOTH sides', () => {
  // Source-level, because the behavioural failure is silent and the tempting
  // "optimisation" (drop datetime() so the created_at index applies) reintroduces
  // it without breaking anything visible.
  const countQuery = SRC.match(/SELECT COUNT\(\*\)[\s\S]*?\)\.get\(/);
  assert.ok(countQuery, 'readMetricCount query not found');
  assert.match(countQuery![0], /datetime\(created_at\)\s*>=\s*datetime\(\?\)/,
    'timestamp filter must normalise BOTH sides — a raw string compare silently ' +
    'mis-counts across the two stored created_at formats');

  const groupQuery = SRC.match(/GROUP BY event_type[\s\S]{0,40}/);
  assert.ok(groupQuery, 'readMetricCounts query not found');
  assert.match(SRC, /LIKE \? AND datetime\(created_at\) >= datetime\(\?\)/,
    'readMetricCounts must normalise timestamps too');
});

test('incrementMetric is guarded — a persist failure cannot propagate', () => {
  // The logAnalytics call must sit inside a try/catch. Without it, instrumenting
  // review-service converts a survivable fail-open into a thrown exception.
  const fn = SRC.match(/export function incrementMetric[\s\S]*?\n}/);
  assert.ok(fn, 'incrementMetric not found');
  assert.match(fn![0], /try\s*{[\s\S]*logAnalytics[\s\S]*}\s*catch/,
    'logAnalytics() must be wrapped in try/catch — it is an unguarded sqlite write');
});

test('review fail-open is counted at the single choke point, not per call site', () => {
  const fn = REVIEW_SRC.match(/function failOpen\([\s\S]*?\n}/);
  assert.ok(fn, 'failOpen not found');
  assert.match(fn![0], /incrementMetric\(/,
    'instrument inside failOpen() so future fail-open paths are counted automatically');

  // 'review disabled' is config, not a grading failure. Counting it would pin the
  // gate above zero forever on a non-problem.
  assert.match(REVIEW_SRC, /review disabled', 'disabled'\)/,
    "the disabled path must pass kind='disabled' so it stays out of the tier1 counter");
});

test('decomposer uses the shared counter, not a private stub', () => {
  assert.match(DECOMP_SRC, /import \{ incrementMetric \} from '\.\/metrics'/,
    'decomposer must import the shared metric helper');
  assert.doesNotMatch(DECOMP_SRC, /function incrementMetric\(/,
    'the local incrementMetric stub must be gone — local copies are how drift starts');
});

test('behavioural: counts are format-agnostic and reads never throw', async () => {
  const { incrementMetric, readMetricCount, readMetricCounts } =
    await import('./metrics');

  const key = `test.fmt.${process.pid}`;
  incrementMetric(key);
  incrementMetric(key);

  assert.equal(readMetricCount(key), 2, 'exact-key count');

  const future = Date.now() + 60_000;
  const past   = Date.now() - 86_400_000;

  // The core guard: identical answers regardless of threshold format.
  assert.equal(readMetricCount(key, spaceFmt(future)), 0, 'future / space format');
  assert.equal(readMetricCount(key, isoFmt(future)),   0, 'future / ISO T-Z format');
  assert.equal(readMetricCount(key, spaceFmt(past)),   2, 'past / space format');
  assert.equal(readMetricCount(key, isoFmt(past)),     2, 'past / ISO T-Z format');

  assert.equal(readMetricCounts(`test.fmt.${process.pid}`)[key], 2, 'prefix aggregate');
  assert.equal(readMetricCount('test.definitely.absent'), 0, 'unknown key → 0, not throw');

  try { fs.unlinkSync(SCRATCH); } catch { /* best effort */ }
});

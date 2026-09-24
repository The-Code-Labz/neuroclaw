// Shared metric counters — persistent and queryable.
//
// WHY THIS EXISTS
// ───────────────
// `incrementMetric` previously lived as a private stub inside decomposer.ts:
//
//     function incrementMetric(key: string) { logger.info('metric', { key }); }
//
// That is a log line, not a counter. It has no aggregation and no read path, so
// any gate phrased as "counter reads 0 across a real sample" was unmeasurable
// except by grepping a multi-hundred-MB rotating log — and any other module that
// wanted a counter had to reinvent the stub. That is the same local-copy drift
// the central <think> strip was introduced to end.
//
// Counters are mirrored into `analytics_events`, which is already persistent and
// indexed on BOTH (event_type, created_at) — exactly the shape a
// "zero occurrences since <timestamp>" query needs, and it survives restarts. An
// in-memory counter would reset on every deploy, which is useless for a gate
// measured in days.
//
// HARD INVARIANT: incrementMetric() NEVER throws.
// One caller is review-service's fail-open path, whose entire contract is that no
// failure can propagate. `logAnalytics` is an unguarded better-sqlite3 write and
// WILL throw if the database is busy/locked. Letting that escape would mean
// instrumentation converts a survivable review failure into an exception — the
// precise class of bug that left tier-1 review rubber-stamping.

import { getDb, logAnalytics } from '../db';
import { logger } from '../utils/logger';

/** Namespace applied to every metric row so they are separable from real events. */
export const METRIC_EVENT_PREFIX = 'metric.';

/**
 * Record one occurrence of `key`.
 *
 * Emits the historical `logger.info('metric', …)` line (preserving grep-based
 * inspection and any existing log tooling) AND a persistent analytics row.
 *
 * Never throws — see the module header.
 */
export function incrementMetric(key: string, data?: Record<string, unknown>): void {
  try {
    logger.info('metric', { key, ts: Date.now() });
  } catch {
    /* a logger failure must not break a caller either */
  }
  try {
    logAnalytics(`${METRIC_EVENT_PREFIX}${key}`, data);
  } catch (err) {
    // Non-fatal by design. The log line above still recorded the occurrence, so
    // the signal degrades to grep rather than disappearing.
    try {
      logger.warn('metric: persist failed (non-fatal)', { key, error: (err as Error).message });
    } catch { /* ignore */ }
  }
}

/**
 * Count occurrences of an exact metric key, optionally since a timestamp.
 *
 * `sinceIso` is FORMAT-AGNOSTIC by design — both sides are normalised through
 * SQLite `datetime()`. This is not defensive padding: `analytics_events.created_at`
 * genuinely differs between deployments. The default here is `datetime('now')`
 * ("2026-09-24 14:26:30") while a freshly-migrated database uses
 * `strftime('%Y-%m-%dT%H:%M:%SZ','now')` ("2026-09-24T14:26:09Z"). A raw string
 * comparison across those two silently returns PLAUSIBLE BUT WRONG counts rather
 * than erroring, because 'T' (84) sorts above ' ' (32) — so every ISO-format row
 * reads as "later" than a space-format threshold on the same day. A gate reading
 * "0 occurrences this week" off that comparison would be fiction.
 *
 * Normalising costs the created_at index, but every query here also filters on
 * the indexed `event_type`, which carries it.
 *
 * This is the read path a telemetry gate actually evaluates. Returns 0 rather
 * than throwing on any error, so a gate check can never crash a caller — but
 * note a DB failure is therefore indistinguishable from a genuine zero. Callers
 * that treat 0 as "safe to delete a safety net" must also confirm the table is
 * reachable (see readMetricCounts, which returns {} for an empty namespace).
 */
export function readMetricCount(key: string, sinceIso?: string): number {
  try {
    const row = sinceIso
      ? getDb().prepare(
          `SELECT COUNT(*) AS n FROM analytics_events
            WHERE event_type = ? AND datetime(created_at) >= datetime(?)`,
        ).get(`${METRIC_EVENT_PREFIX}${key}`, sinceIso) as { n: number } | undefined
      : getDb().prepare(
          `SELECT COUNT(*) AS n FROM analytics_events WHERE event_type = ?`,
        ).get(`${METRIC_EVENT_PREFIX}${key}`) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch (err) {
    logger.warn('metric: read failed', { key, error: (err as Error).message });
    return 0;
  }
}

/**
 * Aggregate every metric under `prefix` (e.g. 'decomposer.parse_failure.'),
 * keyed by the metric name with the namespace stripped.
 *
 * Returns {} on error or when nothing matched.
 */
export function readMetricCounts(prefix: string, sinceIso?: string): Record<string, number> {
  try {
    const like = `${METRIC_EVENT_PREFIX}${prefix}%`;
    const rows = (sinceIso
      ? getDb().prepare(
          `SELECT event_type AS k, COUNT(*) AS n FROM analytics_events
            WHERE event_type LIKE ? AND datetime(created_at) >= datetime(?) GROUP BY event_type`,
        ).all(like, sinceIso)
      : getDb().prepare(
          `SELECT event_type AS k, COUNT(*) AS n FROM analytics_events
            WHERE event_type LIKE ? GROUP BY event_type`,
        ).all(like)) as Array<{ k: string; n: number }>;

    const out: Record<string, number> = {};
    for (const r of rows) out[r.k.slice(METRIC_EVENT_PREFIX.length)] = r.n;
    return out;
  } catch (err) {
    logger.warn('metric: read failed', { prefix, error: (err as Error).message });
    return {};
  }
}

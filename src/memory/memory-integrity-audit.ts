/**
 * memory-integrity-audit.ts — change 4 of the vault integrity P0 spec: weekly
 * re-confirmation of the decay-exempt tier.
 *
 * THE HOLE THIS CLOSES. `procedural` and `preference` rows never decay. That is
 * correct for a true standing procedure and catastrophic for a false one: the
 * LiteRouter confabulation produced decay-exempt rows that would have outlived
 * every true memory in the vault. The Type Guard stops NEW unverifiable claims
 * from entering that tier; this job handles the other direction — claims that
 * were genuinely verifiable when written and have since been refactored away.
 *
 * A row whose source stops resolving is NOT immediately wrong, which is why a
 * single failure does nothing. Three consecutive weekly failures is the signal:
 * one failure can be a transient read, a renamed file mid-rebase, or a `.env`
 * that happened not to be readable. Three is a pattern.
 *
 * MASS DEGRADATION is treated as a DIFFERENT event, not as N individual
 * failures. When a refactor lands, hundreds of true procedures lose their paths
 * at once, and silently decaying all of them would destroy real knowledge while
 * looking like the system working. Above the threshold the job alerts and
 * REFUSES to downgrade — a human batch-updates the vault instead.
 *
 * Read-mostly and idempotent, so it is a plain timer rather than a job_queue
 * row (spec: "new lightweight runner, not job_queue").
 */

import { randomUUID } from 'crypto';
import { getDb } from '../db';
import { config } from '../config';
import { logger } from '../utils/logger';
import { logHive } from '../system/hive-mind';
import { getMemoryStore } from './memory-store';
import { enqueueAuditConfirm } from './cognition/enqueue';
import type { MemoryStore } from './memory-store';
import type { MemoryIndexRow } from './memory-service';
import {
  verifySource, isImmortalType, truthy, isSuperseded, normalizeClaimIds,
  resetIntegrityCaches, type SourceRef, type SourceKind,
} from './memory-integrity';

/* ------------------------------------------------------- integrity log (local) */

export type IntegrityStatus = 'pass' | 'fail' | 'downgraded' | 'promoted';

/**
 * Append one check result.
 *
 * Writes to the LOCAL sqlite db even when MEMORY_BACKEND=supabase. This is
 * operational telemetry about the audit — not memory content — and it is read
 * back by the same process that writes it (the 3-strike counter), so routing it
 * through the memory store would buy nothing and would add two more methods to
 * an interface that already grew by four in this change.
 */
export function logIntegrityCheck(rowId: string, status: IntegrityStatus, detail?: string): void {
  try {
    getDb().prepare(`
      INSERT INTO memory_integrity_log (id, row_id, status, detail) VALUES (?, ?, ?, ?)
    `).run(randomUUID(), rowId, status, detail ?? null);
  } catch (err) {
    // Telemetry must never be the reason the audit stops auditing.
    logger.warn('memory-integrity-audit: log write failed', { rowId, err: (err as Error).message });
  }
}

/**
 * How many consecutive FAILS immediately precede now for this row?
 *
 * Reads newest-first and stops at the first non-fail, which is what makes the
 * counter CONSECUTIVE rather than cumulative. A row that failed twice, passed
 * once (someone restored the file), then failed again is at ONE strike, not
 * three — the pass legitimately resets it, and a cumulative count would
 * eventually downgrade every long-lived row that ever had a flaky week.
 */
export function consecutiveFailures(rowId: string, lookback = 12): number {
  try {
    // `rowid DESC` is NOT decoration — it is the correctness guarantee.
    // `check_at` has second resolution, so two entries written in the same
    // second TIE, and SQLite then returns them in physical (insertion) order —
    // i.e. OLDEST first, the exact inverse of what this query asks for. The
    // counter would read its own history backwards and, on a run that writes
    // 'fail' and then 'downgraded' in the same second, count a downgrade that
    // already happened as another pending strike. rowid is monotonic with
    // insertion, so it breaks the tie in the true direction.
    const rows = getDb().prepare(`
      SELECT status FROM memory_integrity_log
      WHERE row_id = ? ORDER BY check_at DESC, rowid DESC LIMIT ?
    `).all(rowId, lookback) as Array<{ status: string }>;
    let n = 0;
    for (const r of rows) {
      if (r.status === 'fail') n++;
      else break;
    }
    return n;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------ source recheck */

/**
 * Parse a stored `verified_source` stamp back into a ref.
 *
 * Format is `kind:value` as written by the Type Guard. `value` may itself
 * contain colons, so this splits on the FIRST colon only — a path like
 * `code_path:src/a:b.ts` must not be truncated.
 */
export function parseVerifiedSource(stamp: string | null | undefined): SourceRef | null {
  if (!stamp) return null;
  const i = stamp.indexOf(':');
  if (i <= 0) return null;
  const kind = stamp.slice(0, i) as SourceKind;
  const value = stamp.slice(i + 1);
  if (!value) return null;
  if (kind !== 'config_key' && kind !== 'code_path' && kind !== 'commit_sha') return null;
  return { kind, value };
}

/**
 * The type the author originally asked for, recovered from the Type Guard's
 * `degraded_reason` stamp. Null when the row was not downgraded by the guard
 * (so there is nothing to promote it back TO).
 */
export function requestedTypeFromReason(reason: string | null | undefined): string | null {
  const m = /requested\s+(procedural|preference)\b/.exec(reason ?? '');
  return m ? m[1] : null;
}

/* ------------------------------------------------------------------- the run */

export interface AuditResult {
  checked:        number;
  passed:         number;
  failed:         number;
  downgraded:     number;
  promoted:       number;
  skipped:        number;
  massDegradation: boolean;
  enforced:       boolean;
  durationMs:     number;
}

function ageDays(createdAt: string | null | undefined): number {
  const t = Date.parse(createdAt ?? '');
  if (!Number.isFinite(t)) return Number.POSITIVE_INFINITY;   // unknown age → eligible
  return (Date.now() - t) / 86_400_000;
}

/** Is a flagged row now backed by a verifiable source on a RELATED claim? */
async function promotableSource(
  store: Awaited<ReturnType<typeof getMemoryStore>>,
  row: MemoryIndexRow,
): Promise<string | null> {
  const related = normalizeClaimIds(row.related_claim_ids);
  if (related.length === 0) return null;
  // Bounded: related_claim_ids holds at most `dedupNeighbors` entries (5), so
  // this is a handful of primary-key lookups per flagged row, not a scan.
  for (const id of related.slice(0, 10)) {
    const peer = await store.getMemoryIndexById(id);
    if (!peer) continue;
    const ref = parseVerifiedSource(peer.verified_source);
    if (ref && verifySource(ref)) return `${ref.kind}:${ref.value}`;
  }
  return null;
}

export async function runIntegrityAudit(
  /**
   * Store override. Injectable ONLY so the tests can drive the audit against
   * fixture rows — the module's real export is a getter, so it cannot be
   * monkey-patched, and the alternative is a test that asserts on nothing.
   * Same test-seam precedent as `expectedMethods` on withMemoryDefense.
   * Production callers must never pass this.
   */
  storeOverride?: MemoryStore,
): Promise<AuditResult> {
  const t0 = Date.now();
  const cfg = config.memoryIntegrity;
  const res: AuditResult = {
    checked: 0, passed: 0, failed: 0, downgraded: 0, promoted: 0, skipped: 0,
    massDegradation: false, enforced: cfg.auditEnforce, durationMs: 0,
  };

  // Drop the cached `.env`/repo resolution before a run. The whole point of
  // this job is to notice that the live tree has CHANGED since the row was
  // written, and a process that has been up for a week would otherwise be
  // re-checking against a week-old snapshot of `.env` and happily passing keys
  // that have since been deleted.
  resetIntegrityCaches();

  const store = storeOverride ?? await getMemoryStore();
  const rows = await store.listIntegrityAuditRows(cfg.auditMaxRows);

  // ── Pass 1: classify every candidate, mutate nothing ──────────────────────
  //
  // Two passes, because the mass-degradation decision is a property of the
  // WHOLE run and has to be known before the first downgrade is written. A
  // single streaming pass would have already degraded the first few hundred
  // rows by the time it discovered it was in the middle of a refactor event.
  const failures: Array<{ row: MemoryIndexRow; detail: string }> = [];
  const promotions: Array<{ row: MemoryIndexRow; source: string; toType: string }> = [];

  for (const row of rows) {
    if (isSuperseded(row)) { res.skipped++; continue; }

    const flagged = truthy(row.unverified_architecture_claim);

    // Flagged rows are re-checked from day 1 (spec change 4); everything else
    // waits out the grace period.
    if (!flagged && ageDays(row.created_at) < cfg.auditMinAgeDays) { res.skipped++; continue; }

    if (flagged) {
      // Promotion path: did a later, verifiable claim link to this one?
      const source = await promotableSource(store, row);
      const toType = requestedTypeFromReason(row.degraded_reason);
      if (source && toType) {
        promotions.push({ row, source, toType });
      } else {
        res.skipped++;
      }
      continue;
    }

    // Decay-exempt rows with NO stamped source are out of scope here: they
    // predate the Type Guard, and mass-downgrading the entire historical
    // permanent tier is a backfill decision for a human, not a side effect of
    // turning on a weekly job. The spec scopes this sweep to rows "with
    // verified_source set" for exactly that reason.
    const ref = parseVerifiedSource(row.verified_source);
    if (!isImmortalType(row.type) || !ref) { res.skipped++; continue; }

    res.checked++;
    if (verifySource(ref)) {
      res.passed++;
      logIntegrityCheck(row.id, 'pass', `${ref.kind}:${ref.value}`);
    } else {
      res.failed++;
      failures.push({ row, detail: `${ref.kind}:${ref.value} no longer resolves` });
    }
  }

  // ── Mass-degradation gate ─────────────────────────────────────────────────
  const ratio = res.checked > 0 ? res.failed / res.checked : 0;
  res.massDegradation = res.failed >= cfg.massDegradationMin && ratio >= cfg.massDegradationRatio;

  // ── Pass 2: record failures, and downgrade only if allowed ────────────────
  for (const f of failures) {
    logIntegrityCheck(f.row.id, 'fail', f.detail);
    // Cognition worker (spec §4.4): a semantic reader for rows the audit
    // flags. Fail-soft and self-gating — enqueueAuditConfirm no-ops unless
    // MEMORY_COGNITION_ENABLED and never throws, so judgment telemetry can
    // never break the audit pass or the mass-degradation gate below it.
    try {
      enqueueAuditConfirm({
        memory_id:      f.row.id,
        claim_summary:  f.row.summary ?? f.row.title ?? '',
        cited_source:   f.row.verified_source ?? null,
        agent_id:       f.row.agent_id ?? null,
      });
    } catch { /* best-effort — §6.11 */ }
  }

  if (res.massDegradation) {
    const msg = `memory-integrity: MASS DEGRADATION — ${res.failed}/${res.checked} decay-exempt rows failed source re-check (${(ratio * 100).toFixed(1)}%). Downgrades SUPPRESSED; a refactor most likely landed. Batch-update the vault instead of letting these decay.`;
    logger.error(msg, { failed: res.failed, checked: res.checked, ratio });
    try {
      logHive('memory_integrity_mass_degradation', msg, undefined, {
        failed: res.failed, checked: res.checked, ratio,
        threshold_ratio: cfg.massDegradationRatio, threshold_min: cfg.massDegradationMin,
      });
    } catch { /* best-effort */ }
  } else if (cfg.auditEnforce) {
    for (const f of failures) {
      // The fail for THIS run is already logged above, so it is included in the
      // count — `auditStrikes` consecutive fails including the current one.
      const strikes = consecutiveFailures(f.row.id);
      if (strikes < cfg.auditStrikes) continue;
      const reason = `audit: ${f.detail} (${strikes} consecutive weekly failures)`;
      // 'semantic', not 'insight': semantic is the decaying type for a durable
      // FACT about the system, which is what a procedure whose source vanished
      // has become. Per spec change 4.
      await store.markDegraded(f.row.id, reason, 'semantic');
      res.downgraded++;
      logIntegrityCheck(f.row.id, 'downgraded', reason);
      try {
        logHive('memory_integrity_downgraded',
          `memory-integrity: ${f.row.type} → semantic after ${strikes} failed re-checks`,
          f.row.agent_id ?? undefined,
          { memory_id: f.row.id, title: f.row.title, strikes, detail: f.detail });
      } catch { /* best-effort */ }
    }
  }

  // ── Promotions ────────────────────────────────────────────────────────────
  // Not gated by the mass-degradation switch: that gate protects against mass
  // LOSS of permanent knowledge, and a promotion is the opposite direction.
  if (cfg.auditEnforce) {
    for (const p of promotions) {
      await store.markDegraded(p.row.id, `audit: promoted — verifiable source found via related claim (${p.source})`, p.toType);
      res.promoted++;
      logIntegrityCheck(p.row.id, 'promoted', `${p.toType} via ${p.source}`);
    }
  } else {
    for (const p of promotions) {
      logIntegrityCheck(p.row.id, 'pass', `would promote to ${p.toType} via ${p.source} (log-only)`);
    }
  }

  res.durationMs = Date.now() - t0;
  logger.info('memory-integrity-audit: run complete', { ...res });
  try {
    logHive('memory_integrity_audit', `memory-integrity: audit checked ${res.checked}, failed ${res.failed}, downgraded ${res.downgraded}, promoted ${res.promoted}`, undefined, { ...res });
  } catch { /* best-effort */ }
  return res;
}

/* ----------------------------------------------------------------- scheduler */

let timer: NodeJS.Timeout | null = null;

/**
 * ms until the next `dayOfWeek` at `HH:MM` local time. Exported for the test —
 * a scheduler whose arithmetic is only exercised by waiting a week is a
 * scheduler nobody has tested.
 */
export function msUntilNextWeekly(dayOfWeek: number, timeOfDay: string, from = new Date()): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay);
  const hour = m ? Math.max(0, Math.min(23, parseInt(m[1], 10))) : 3;
  const min  = m ? Math.max(0, Math.min(59, parseInt(m[2], 10))) : 0;

  const next = new Date(from);
  next.setHours(hour, min, 0, 0);
  const deltaDays = (dayOfWeek - next.getDay() + 7) % 7;
  next.setDate(next.getDate() + deltaDays);
  // Same weekday but the time already passed today → next week, not 0ms (which
  // would re-fire in a tight loop for the rest of the minute).
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 7);
  return next.getTime() - from.getTime();
}

function scheduleNext(): void {
  const cfg = config.memoryIntegrity;
  const ms = msUntilNextWeekly(cfg.auditDayOfWeek, cfg.auditRunTime);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    runIntegrityAudit().catch((err) => {
      logger.warn('memory-integrity-audit: run failed', { err: (err as Error).message });
    }).finally(() => {
      // Reschedule in `finally`, never only on success: an audit that throws
      // would otherwise unschedule itself permanently and go quiet, which on a
      // weekly job nobody would notice for months.
      scheduleNext();
    });
  }, ms);
  logger.info('memory-integrity-audit: scheduled next run', {
    dayOfWeek: cfg.auditDayOfWeek, time: cfg.auditRunTime,
    inHours: Math.round(ms / 3_600_000), enforcing: cfg.auditEnforce,
  });
}

export function startIntegrityAuditScheduler(): void {
  if (!config.memoryIntegrity.auditEnabled) {
    logger.info('memory-integrity-audit: disabled (MEMORY_INTEGRITY_AUDIT_ENABLED=false)');
    return;
  }
  scheduleNext();
}

/** Test seam. */
export function stopIntegrityAuditScheduler(): void {
  if (timer) { clearTimeout(timer); timer = null; }
}

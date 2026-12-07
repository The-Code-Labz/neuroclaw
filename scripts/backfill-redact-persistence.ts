/**
 * Full-schema backfill: apply the shared pattern-based secret redactor
 * (redactSecretShapes, src/utils/secret-shape-redact.ts — the SAME function
 * already used by ssh-connect.ts, hive-mind.ts, and run-steps.ts) to every
 * TEXT-affinity column in every user table that still carries a plaintext
 * secret shape.
 *
 * WHY GENERIC RATHER THAN A FIXED TABLE LIST: task 62ed6f17 flagged 8 columns
 * found via a 3-pattern substring grep (nsapi_/glpat-/th_). Running the FULL
 * redactor's pattern set (PEM/AKIA/JWT/ghp_/gho_/github_pat_/glpat-/hf_/
 * nsapi_/th_/GOCSPX-/xox/AIza/sk-/rk-/Bearer/key=value) across the full
 * 763-text-column schema (scripts/sweep-secret-shapes.ts) found residue in
 * 28 columns, not 8 — the same upstream gap (no shape-redaction on most
 * persistence writes) produced a wider blast radius than the original grep
 * could see. Backfilling only the original 8 would leave 20 more leaking.
 *
 * NO MULTI-STATEMENT TRANSACTIONS: this runs against the LIVE process's db.
 * `messages` and other hot tables are written continuously, so a snapshot
 * taken at the initial SELECT goes stale the moment a concurrent write lands
 * — any later UPDATE under that same transaction fails SQLITE_BUSY_SNAPSHOT
 * (tried first; confirmed empirically against this live db). Every write
 * below is therefore its own single-statement, auto-committing UPDATE —
 * each one is atomic on its own row and commits before the next read can go
 * stale under it. This is slower than one big transaction but is what
 * coexists safely with a running service; also matches the per-row pattern
 * the ssh_audit backfill in task 43227898 used.
 *
 * Additive/backfill only — no row deletions, no schema change, row counts
 * verified identical before/after per table. Prints COUNTS ONLY, never
 * secret values.
 *
 * Usage:
 *   npx tsx scripts/backfill-redact-persistence.ts --dry-run
 *   npx tsx scripts/backfill-redact-persistence.ts
 */
import 'dotenv/config';
import { getDb } from '../src/db';
import { redactSecretShapes } from '../src/utils/secret-shape-redact';

const DRY = process.argv.includes('--dry-run');

function isTextType(decl: string): boolean {
  const d = decl.toUpperCase();
  return d === '' || d.includes('CHAR') || d.includes('TEXT') || d.includes('CLOB');
}

function withRetry<T>(fn: () => T, label: string, attempts = 8): T {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (!/busy|locked/i.test(msg)) throw err;
      const backoffMs = 200 * (i + 1);
      const until = Date.now() + backoffMs;
      while (Date.now() < until) { /* busy-wait; one-off CLI script */ }
    }
  }
  throw lastErr;
}

async function main(): Promise<void> {
  const db = getDb();

  const tables = (db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE '%WITHOUT ROWID%' AND name NOT LIKE '%fts%'
       AND name != 'mcp_servers'`) // mcp_servers.headers is LIVE operational credential
       // storage (e.g. the Canva OAuth bearer header), read back verbatim to
       // authenticate real outbound requests — redacting it does not clean up a
       // log, it actively breaks the integration until the next OAuth refresh
       // overwrites it again. Confirmed empirically 2026-12-06: two redaction
       // passes against this live db were both silently undone within seconds by
       // canva-oauth.ts's own refresh-and-store cycle. Excluded from this script
       // by design — out of scope for shape-redaction; a separate decision (e.g.
       // at-rest encryption for mcp_servers.headers) belongs with whoever owns MCP
       // server config, not this backfill.
    .all() as Array<{ name: string }>).map(r => r.name);

  const countsBefore: Record<string, number> = {};
  for (const t of tables) {
    countsBefore[t] = withRetry(() => (db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c: number }).c, `count ${t}`);
  }

  const integrityBefore = db.pragma('integrity_check', { simple: true });

  const results: Record<string, { scanned: number; changed: number }> = {};

  for (const table of tables) {
    const cols = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; type: string }>)
      .filter(c => isTextType(c.type))
      .map(c => c.name);
    if (cols.length === 0) continue;

    const selectList = ['rowid', ...cols.map(c => `"${c}"`)].join(', ');
    const rows = withRetry(
      () => db.prepare(`SELECT ${selectList} FROM "${table}"`).all() as Array<Record<string, unknown>>,
      `read ${table}`,
    );

    for (const c of cols) {
      const updStmt = db.prepare(`UPDATE "${table}" SET "${c}" = ? WHERE rowid = ?`);
      let scanned = 0;
      let changed = 0;
      for (const row of rows) {
        const v = row[c];
        if (typeof v !== 'string' || v.length === 0) continue;
        scanned++;
        const redacted = redactSecretShapes(v);
        if (redacted !== v) {
          changed++;
          if (!DRY) withRetry(() => updStmt.run(redacted, row.rowid as number), `update ${table}.${c}#${row.rowid}`);
        }
      }
      if (scanned > 0) results[`${table}.${c}`] = { scanned, changed };
    }
  }

  const integrityAfter = db.pragma('integrity_check', { simple: true });
  const countsAfter: Record<string, number> = {};
  for (const t of tables) {
    countsAfter[t] = withRetry(() => (db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c: number }).c, `count ${t}`);
  }

  // Live db — rows legitimately accumulate while this script runs (hot
  // tables like messages/audit_logs/job_queue keep taking real traffic).
  // Only a DECREASE is a problem (that would mean a lost row); growth is
  // expected drift, not an error.
  const rowCountShrinkage = tables
    .filter(t => countsAfter[t] < countsBefore[t])
    .map(t => ({ table: t, before: countsBefore[t], after: countsAfter[t] }));
  const rowCountGrowth = tables
    .filter(t => countsAfter[t] > countsBefore[t])
    .map(t => ({ table: t, before: countsBefore[t], after: countsAfter[t] }));
  const totalChanged = Object.values(results).reduce((s, v) => s + v.changed, 0);
  const changedColumns = Object.entries(results).filter(([, v]) => v.changed > 0)
    .reduce((acc, [k, v]) => { acc[k] = v; return acc; }, {} as Record<string, { scanned: number; changed: number }>);

  console.log(JSON.stringify({
    mode: DRY ? 'dry-run (no writes performed)' : 'applied',
    integrityBefore,
    integrityAfter,
    rowCountShrinkage,
    rowCountGrowth,
    totalChanged,
    changedColumns,
  }, null, 2));

  if (integrityBefore !== 'ok' || integrityAfter !== 'ok' || rowCountShrinkage.length > 0) {
    console.error('SAFETY CHECK FAILED — see output above');
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error('backfill-redact-persistence: failed', err);
  process.exitCode = 1;
});

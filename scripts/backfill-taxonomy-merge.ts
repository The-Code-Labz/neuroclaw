/**
 * One-time backfill: merge the legacy `procedure` taxonomy label into
 * `procedural`. Phase 2, step 2.3 — runs FIRST in the pinned sequence
 * (2.3 taxonomy merge -> 2.1 null-embedding disposition -> 2.2 exact-title
 * dedup -> 2.4 reindex), because 2.2 groups duplicates by (type, title_key):
 * run 2.2 before this and any procedure/procedural row pair sharing a title
 * is invisible to it — they are "the same memory" in every sense except a
 * dead type label, and 2.2 would simply never see the collision.
 *
 * WHY THIS IS SAFE — grounded in the live code, not assumed
 * -------------------------------------------------------------------------
 * `procedure` is a pure legacy alias with no live write path: the vault-note
 * tool's type enum (src/tools/schemas.ts writeVaultNoteShape) only offers
 * 'procedural'; nothing in the codebase constructs a MemoryIndexInput with
 * type: 'procedure' outside of imported/historical rows. Everywhere the two
 * are READ, they are already treated identically:
 *   - decay:        memory-scorer.ts DECAY_CLASS_BY_TYPE maps both to 'exempt'
 *   - categorization: memory-retriever.ts categorize() cases them together
 *     ('procedural' | 'procedure' -> procedures bucket)
 * So this is a pure relabeling of a dead synonym, not a behavior change for
 * any row — the only effect is making 2.2's exact-title grouping see the
 * whole procedural-tier population instead of two disjoint halves of it.
 *
 * WHY "PLAIN UPDATE" AND NOT THE JS insertAndJudge/archiveForDelete MACHINERY
 * -------------------------------------------------------------------------
 * This is a type-column relabel on rows that already exist, with no row
 * created or destroyed and no dedup/embedding decision attached to it — the
 * store-layer decorators (defense scrub, integrity dedup probe, cognition
 * enqueue) exist to govern NEW content and DELETIONS, neither of which is
 * happening here. A single `UPDATE memory_index SET type = 'procedural'
 * WHERE type = 'procedure'` says exactly what happens and nothing more.
 *
 * WRITE PATH — CORRECTED 2026-11-23 after the first apply attempt failed
 * -------------------------------------------------------------------------
 * This section previously claimed the mutation should go through the Supabase
 * service-role REST client, on the reasoning that PostgREST executes
 * `.update().eq()` as a single atomic UPDATE. The atomicity claim was true.
 * The claim that it would COMPLETE was not: PostgREST runs every request as
 * the `authenticator` role, which on this instance carries
 * `statement_timeout=8s`. A 47-row UPDATE that also rewrites 11 indexes
 * (including a 688 MB HNSW index on `embedding`) does not reliably finish in
 * eight seconds, so the statement was cancelled server-side. Selection had
 * been validated on `memory_ro`'s 600s budget; the write ran on 8s.
 * `service_role` cannot be used to escape this — it has `rolcanlogin=f` and
 * is only reachable via `SET ROLE` from `authenticator`, inheriting the cap.
 *
 * The mutation now runs over a dedicated least-privilege role (`memory_rw`,
 * statement_timeout=600s) via scripts/lib/memory-write-pool.ts. Selection and
 * the pre/post COUNT(*) checks stay on MEMORY_PG_READONLY_URL, which remains
 * `default_transaction_read_only=on` and structurally unable to write — the
 * write path is a deliberately separate second connection.
 *
 * This remains a SINGLE atomic UPDATE, so there is no batching here: Jibril's
 * ≤250-rows-per-transaction rule applies to multi-row write LOOPS (2.1's
 * per-row embedding updates), not to one set-based statement that the server
 * already applies atomically.
 *
 * GATES — same pattern as 2.2
 * -------------------------------------------------------------------------
 *  - Dry run by default. Pass --apply to write anything.
 *  - --apply ALONE is not enough: --jibril-signoff=<note> is REQUIRED.
 *  - Pre-check and post-check both use a live `select count(*)`, never
 *    pg_class/pg_stat estimates — those lag and would misreport.
 *
 *   npx tsx scripts/backfill-taxonomy-merge.ts                                   # plan only
 *   npx tsx scripts/backfill-taxonomy-merge.ts --apply --jibril-signoff="2026-11-xx review"  # execute
 */
import { Pool } from 'pg';
// Side-effect import: src/config.ts runs dotenv.config() at module load. This
// script no longer imports anything else from src/, so without this the
// MEMORY_PG_* vars would be unset under a bare `tsx` invocation.
import '../src/config';
import { withTx, closeWritePool, affected } from './lib/memory-write-pool';

const APPLY = process.argv.includes('--apply');
const SIGNOFF = process.argv.find(a => a.startsWith('--jibril-signoff='))?.slice('--jibril-signoff='.length);

const FROM_TYPE = 'procedure';
const TO_TYPE = 'procedural';

/** Live `count(*)`, never catalog stats — opened fresh each call so pre- and
 * post-checks can't be fooled by a stale connection-level snapshot. */
async function liveCount(connStr: string, type: string): Promise<number> {
  const pool = new Pool({
    connectionString: connStr,
    options: '-c default_transaction_read_only=on',
    max: 2,
  });
  try {
    const { rows } = await pool.query<{ n: string }>(
      'select count(*)::text as n from memory_index where type = $1',
      [type],
    );
    return Number(rows[0].n);
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  if (APPLY && !SIGNOFF) {
    console.error('Refusing --apply without --jibril-signoff="<note>". This gate is intentional — see file header.');
    process.exit(1);
  }

  const connStr = process.env.MEMORY_PG_READONLY_URL;
  if (!connStr) {
    console.error(
      'MEMORY_PG_READONLY_URL is not set. Point it at a role with SELECT-only ' +
      'grants on memory_index (NOT the Supabase service-role URL) — see .env.example.',
    );
    process.exit(1);
  }

  console.log('Live pre-check (COUNT(*), not catalog stats)...');
  const before = await liveCount(connStr, FROM_TYPE);
  console.log(`type='${FROM_TYPE}' rows: ${before}`);
  console.log(`mode: ${APPLY ? `APPLY (merging into '${TO_TYPE}', signed off: "${SIGNOFF}")` : 'DRY RUN (no writes)'}\n`);

  if (before === 0) {
    console.log('Nothing to merge.');
    return;
  }

  if (!APPLY) {
    console.log(`Would run: UPDATE memory_index SET type = '${TO_TYPE}' WHERE type = '${FROM_TYPE}'; -- ${before} rows`);
    console.log('\nDry run — re-run with --apply --jibril-signoff="<note>" to execute.');
    return;
  }

  console.log('Applying merge (single atomic UPDATE via dedicated write role)...');
  const merged = await withTx(async c => affected(
    await c.query('update memory_index set type = $1 where type = $2', [TO_TYPE, FROM_TYPE]),
  ));
  console.log(`UPDATE affected ${merged} row(s) (pre-check saw ${before}).`);
  if (merged !== before) {
    // Not necessarily wrong — the corpus gains rows continuously — but it must
    // never pass silently, because "fewer than expected" is also what a
    // cancelled statement looks like.
    console.log(
      `  note: affected (${merged}) != pre-check (${before}). Expected only if rows ` +
      'were written between the two reads; the post-check below is authoritative.',
    );
  }

  console.log('\nVerifying — live re-count on the read-only role (not trusting the write call alone)...');
  const after = await liveCount(connStr, FROM_TYPE);
  console.log(`type='${FROM_TYPE}' rows remaining: ${after}`);
  if (after !== 0) {
    console.error(`! ${after} rows are still typed '${FROM_TYPE}' after apply — investigate before trusting this merge.`);
    process.exit(1);
  }
  console.log(`merged: ${before} rows (${FROM_TYPE} -> ${TO_TYPE})`);
}

main()
  .then(closeWritePool)
  .catch(async err => {
    await closeWritePool().catch(() => {});
    console.error(err);
    process.exit(1);
  });

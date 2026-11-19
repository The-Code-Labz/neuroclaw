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
 * WRITE PATH — the only writable connection to memory_index in this codebase
 * -------------------------------------------------------------------------
 * There is no writable raw-Postgres connection string anywhere in this repo
 * (checked: .env.example, package.json, every `new Pool(` call) — the store
 * layer writes exclusively through the Supabase service-role REST client
 * (getSupabase()). MEMORY_PG_READONLY_URL is READ-ONLY, enforced at the
 * connection level (`default_transaction_read_only=on`), same as
 * backfill-exempt-tier-dedup.ts — it is used here ONLY for the live
 * COUNT(*) pre/post-check, never for the mutation itself.
 * The mutation is therefore one Supabase `.update().eq()` call, which
 * PostgREST executes as a single UPDATE statement — already one atomic
 * Postgres transaction by default. There is no multi-statement sequence
 * here to additionally wrap in an explicit BEGIN/COMMIT.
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
import { getSupabase } from '../src/db/supabase';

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

  console.log('Applying merge (single UPDATE via Supabase service-role client)...');
  const { error } = await getSupabase()
    .from('memory_index')
    .update({ type: TO_TYPE })
    .eq('type', FROM_TYPE);
  if (error) {
    console.error(`merge failed: ${error.message}`);
    process.exit(1);
  }

  console.log('\nVerifying — live re-count (not trusting the client call alone)...');
  const after = await liveCount(connStr, FROM_TYPE);
  console.log(`type='${FROM_TYPE}' rows remaining: ${after}`);
  if (after !== 0) {
    console.error(`! ${after} rows are still typed '${FROM_TYPE}' after apply — investigate before trusting this merge.`);
    process.exit(1);
  }
  console.log(`merged: ${before} rows (${FROM_TYPE} -> ${TO_TYPE})`);
}

main().catch(err => { console.error(err); process.exit(1); });

/**
 * One-time backfill: collapse exact-duplicate memory_index rows that the
 * nightly dedupe sweep structurally cannot reach because they fall outside
 * its scanLimit window on a table this size (80k+ rows).
 *
 * WHY A SEPARATE SELECTION PATH (see .claude/skills/full-table-dedupe-selection)
 * -------------------------------------------------------------------------
 * `store.listMemoryIndex()` is ordered + limited for the live chat path, where
 * bounding the scan is correct. For THIS job that same limit is a correctness
 * boundary, not a tuning knob: duplicates whose rows are more than `limit`
 * apart in the ordering are simply never compared. Raising the limit only
 * moves the blind spot to a larger threshold instead of removing it. So
 * selection here bypasses the store abstraction entirely and groups the FULL
 * table with one SQL aggregate query.
 *
 * READ-ONLY, STRUCTURALLY — not by convention
 * -------------------------------------------------------------------------
 * This is the only module in the codebase that opens a raw `pg` connection.
 * Per review: the mutation path stays on the proven `archiveForDelete` ->
 * `deleteMemory` JS pair, which carries the fail-closed guarantee (an
 * unrecordable row is a row we refuse to delete). The raw connection must
 * never become a second, unaudited way to delete rows.
 *
 * Enforced two ways, not one:
 *   1. `default_transaction_read_only=on` is set in the Pool's connection
 *      options, so Postgres itself rejects any DELETE/UPDATE/INSERT issued
 *      over this pool with "cannot execute ... in a read-only transaction" —
 *      this holds even if a future edit to this file adds a careless write
 *      call, because the enforcement lives in the connection, not the call site.
 *   2. This module exports exactly one function, `selectDuplicateGroups()`,
 *      and it issues exactly one SELECT. There is no write method to misuse.
 *
 * Ideal follow-up (not a blocker to shipping this script): have Oracle
 * provision an actual least-privilege DB role (SELECT-only grant on
 * memory_index) for MEMORY_PG_READONLY_URL, so the restriction also survives
 * someone pointing the env var at a different, unrestricted connection string.
 * Until that exists, the transaction-level guard above is the enforcement.
 *
 * SURVIVOR RULE — pinned by Jibril, 2026-11-15 (supersedes the earlier
 * last_accessed-first draft, which was a stale premise never implemented)
 * -------------------------------------------------------------------------
 * ORDER BY (salience + importance) DESC, created_at DESC, id ASC — first row
 * per duplicate group survives. `last_accessed` is excluded entirely; it was
 * dropped because this query's array_agg never fetched it, so the original
 * last_accessed-first tiebreak was unimplementable as written, and the final
 * pinned rule doesn't need it. This exactly matches the nightly dream-cycle
 * sweep's own keep-rule shape, which is the point: this backfill must not
 * diverge from what the sweep would pick on its own, or repeated runs could
 * select different survivors. The `id ASC` tier is a harmless deterministic
 * extension for the (score, created_at) double-tie case, which the nightly
 * sweep itself leaves unspecified.
 *
 * DUPLICATE KEY — exact match only
 * -------------------------------------------------------------------------
 * Grouped on (type, lower(trim(regexp_replace(title, '\s+', ' ', 'g')))).
 * This mirrors dream-cycle.ts's `dedupBlockKey()` exactly: trim, lowercase,
 * collapse internal whitespace runs to a single space. A plain
 * lower(trim(title)) (no whitespace collapse) would under-match — e.g. two
 * rows whose titles differ only by a double space or embedded tab would
 * block separately under the naive key but together under dedupBlockKey,
 * so the backfill must use the full normalization to track the nightly
 * sweep's own notion of "same title." Fuzzy/Jaccard near-dupes are NOT in scope
 * here — those still go through the nightly sweep's windowed pass, which can
 * afford the pairwise comparison. Full-table pairwise Jaccard is not a SQL
 * aggregate and is out of scope for a selection-only backfill.
 *
 * Untitled rows are explicitly excluded (`where title is not null and
 * trim(title) <> ''`), matching dream-cycle.ts's `dedupBlockKey()` guard
 * (`if (!k) continue;`). Without this, every blank-title row in a type
 * collapses into one `''`-keyed "duplicate group" and would be archived as
 * a false positive — rows with nothing in common but a missing title.
 *
 * Scoped to `type in ('procedural','procedure','preference','user_model',
 * 'agent')` — the decay-exempt set per memory-scorer.ts's DECAY_CLASS map.
 * This is "exempt-tier dedup," not general-corpus dedup: non-exempt types
 * already get swept by nightly decay/prune, so they are not this job's
 * problem and including them would make the row count incomparable to the
 * number this script has been scoped against.
 *
 * GATES
 * -------------------------------------------------------------------------
 *  - Dry run by default. Pass --apply to delete anything.
 *  - --apply ALONE is not enough: --jibril-signoff=<note> is REQUIRED for
 *    --apply to run. This is the code-level enforcement of the project gate
 *    ("no DML before Jibril signs off on row-targeting/embedding"), not just
 *    a policy reminder. The note is recorded in every archive record's
 *    `detail` field, so the archive log itself shows who/what authorized it.
 *
 *   npx tsx scripts/backfill-exempt-tier-dedup.ts                                   # plan only
 *   npx tsx scripts/backfill-exempt-tier-dedup.ts --apply --jibril-signoff="2026-11-xx review"  # execute
 */
import { Pool } from 'pg';
import { getMemoryStore } from '../src/memory/memory-store';
import { archiveForDelete } from '../src/memory/memory-archive';
import type { MemoryIndexRow } from '../src/memory/memory-service';

const APPLY = process.argv.includes('--apply');
const SIGNOFF = process.argv.find(a => a.startsWith('--jibril-signoff='))?.slice('--jibril-signoff='.length);

// Deletes per run, mirroring the nightly sweep's own per-run cap philosophy —
// a backfill that deletes everything in one unbounded pass is a backfill with
// no checkpoint to resume from if it's interrupted partway.
const BATCH_CAP = Number(process.env.BACKFILL_DEDUP_BATCH_CAP ?? 2000);

interface DupRow {
  id:         string;
  created_at: string;
  salience:   number;
  importance: number;
}
interface DupGroup {
  type:    string;
  title:   string;
  members: DupRow[];
}

/**
 * The ONLY function this module exports that touches the database, and the
 * ONLY statement it issues is a SELECT. See file header for why this
 * connection is read-only at the transaction level, not just by convention.
 */
async function selectDuplicateGroups(connStr: string): Promise<DupGroup[]> {
  const pool = new Pool({
    connectionString: connStr,
    // Belt-and-suspenders: Postgres rejects any write statement on every
    // connection drawn from this pool, regardless of what gets added here later.
    options: '-c default_transaction_read_only=on',
    max: 4,
  });
  try {
    const { rows } = await pool.query<{
      type: string; title_key: string; ids: string[]; created_ats: string[];
      saliences: number[]; importances: number[];
    }>(`
      select
        type,
        lower(trim(regexp_replace(title, '\\s+', ' ', 'g'))) as title_key,
        array_agg(id order by created_at)           as ids,
        array_agg(created_at::text order by created_at) as created_ats,
        array_agg(coalesce(salience, 0) order by created_at)   as saliences,
        array_agg(coalesce(importance, 0) order by created_at) as importances
      from memory_index
      where title is not null and trim(title) <> ''
        and type in ('procedural', 'procedure', 'preference', 'user_model', 'agent')
      group by type, lower(trim(regexp_replace(title, '\\s+', ' ', 'g')))
      having count(*) > 1
    `);

    return rows.map(r => ({
      type:  r.type,
      title: r.title_key,
      members: r.ids.map((id, i) => ({
        id,
        created_at: r.created_ats[i],
        salience:   Number(r.saliences[i]),
        importance: Number(r.importances[i]),
      })),
    }));
  } finally {
    await pool.end();
  }
}

/**
 * Pinned rule (Jibril, 2026-11-15): (salience + importance) DESC,
 * created_at DESC, id ASC. Matches the nightly sweep's keep-rule shape;
 * id is a harmless deterministic extension for the double-tie case.
 */
function pickSurvivor(members: DupRow[]): { keep: DupRow; drop: DupRow[] } {
  const sorted = [...members].sort((a, b) => {
    const scoreA = a.salience + a.importance;
    const scoreB = b.salience + b.importance;
    if (scoreA !== scoreB) return scoreB - scoreA;              // higher score first
    const createdDiff = Date.parse(b.created_at) - Date.parse(a.created_at);
    if (createdDiff !== 0) return createdDiff;                  // newer first on tie
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;               // id ascending, final tiebreak
  });
  return { keep: sorted[0], drop: sorted.slice(1) };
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

  console.log('Selecting duplicate groups (full-table, read-only connection)...');
  const groups = await selectDuplicateGroups(connStr);
  const redundant = groups.reduce((a, g) => a + g.members.length - 1, 0);

  console.log(`duplicate groups:   ${groups.length}`);
  console.log(`redundant rows:     ${redundant}`);
  console.log(`mode:               ${APPLY ? `APPLY (deleting, signed off: "${SIGNOFF}")` : 'DRY RUN (no writes)'}\n`);

  if (!groups.length) { console.log('Nothing to collapse.'); return; }

  const store = await getMemoryStore();
  let deleted = 0, skipped = 0, batched = 0;

  for (const group of groups) {
    if (batched >= BATCH_CAP) {
      console.log(`\nBatch cap (${BATCH_CAP}) reached — re-run to continue with the remaining groups.`);
      break;
    }
    const { keep, drop } = pickSurvivor(group.members);
    console.log(`[${group.type}] "${group.title.slice(0, 60)}" — ${group.members.length} rows -> keep ${keep.id.slice(0, 8)}, drop ${drop.length}`);

    for (const row of drop) {
      if (batched >= BATCH_CAP) break;
      batched++;
      if (!APPLY) { deleted++; continue; }

      // Fail closed — identical contract to the nightly sweep and the
      // compactor backfill: a row we cannot record is a row we must not delete.
      if (!await archiveForDelete(row as unknown as MemoryIndexRow, 'backfill', `exempt-tier dedup, superseded by ${keep.id}; signoff: ${SIGNOFF}`)) {
        console.log(`  ! archive refused ${row.id.slice(0, 8)} — NOT deleted`);
        skipped++;
        continue;
      }
      if (await store.deleteMemory(row.id)) deleted++;
      else { console.log(`  ! delete failed ${row.id.slice(0, 8)}`); skipped++; }
    }
  }

  console.log(`\n${APPLY ? 'deleted' : 'would delete'}: ${deleted}`);
  if (skipped) console.log(`skipped (archive/delete failed): ${skipped}`);
  if (!APPLY) { console.log('\nDry run — re-run with --apply --jibril-signoff="<note>" to execute.'); return; }

  // Step 8 of the skill: verify afterward, don't just trust the tally.
  console.log('\nVerifying — re-running selection to confirm the drop...');
  const after = await selectDuplicateGroups(connStr);
  const afterRedundant = after.reduce((a, g) => a + g.members.length - 1, 0);
  console.log(`duplicate groups remaining: ${after.length}`);
  console.log(`redundant rows remaining:   ${afterRedundant}`);
}

main().catch(err => { console.error(err); process.exit(1); });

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
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';

/**
 * Both `--jibril-signoff` and `--expect-manifest-sha` are parsed ONLY in
 * `--flag=value` form. Passed as two separate argv elements
 * (`--jibril-signoff "<note>"`) instead, `.find(startsWith('--flag='))` finds
 * nothing and the const below is silently `undefined`.
 *
 * For `--jibril-signoff` that is merely confusing (the `!SIGNOFF` apply-gate
 * below still refuses to run, just with a message that looks like the flag
 * was never passed at all). For `--expect-manifest-sha` it is NOT merely
 * confusing: that check is `if (APPLY && EXPECT_SHA && ...)`, so an
 * `undefined` EXPECT_SHA makes the entire hard gate a no-op — confirmed live,
 * a dry run with an all-zeros sha "passed" with no complaint. Catch the
 * malformed form explicitly, for both flags, before either one is used, so a
 * space instead of a `=` fails loudly instead of silently disabling a gate.
 */
function assertNoSpaceSeparatedFlag(flag: string): void {
  if (process.argv.includes(flag)) {
    console.error(
      `Refusing to run: '${flag}' was passed without '=' (space-separated form). ` +
      `This flag is only parsed as '${flag}=<value>' — a bare '${flag} <value>' ` +
      `is silently ignored, which would no-op its gate. Re-run with '${flag}=<value>'.`,
    );
    process.exit(1);
  }
}
assertNoSpaceSeparatedFlag('--jibril-signoff');
assertNoSpaceSeparatedFlag('--expect-manifest-sha');

const APPLY = process.argv.includes('--apply');
const SIGNOFF = process.argv.find(a => a.startsWith('--jibril-signoff='))?.slice('--jibril-signoff='.length);

// Deletes per run, mirroring the nightly sweep's own per-run cap philosophy —
// a backfill that deletes everything in one unbounded pass is a backfill with
// no checkpoint to resume from if it's interrupted partway.
const BATCH_CAP = Number(process.env.BACKFILL_DEDUP_BATCH_CAP ?? 500);
/** Expected redundant-row count from the reviewed dry run. 0 disables the check. */
const EXPECTED  = Number(process.env.BACKFILL_DEDUP_EXPECTED ?? 0);
/** sha256 of the candidate manifest that was actually reviewed and signed off. */
const EXPECT_SHA = process.argv.find(a => a.startsWith('--expect-manifest-sha='))?.slice('--expect-manifest-sha='.length);

interface DupRow {
  id:         string;
  created_at: string;
  salience:   number;
  importance: number;
  /**
   * The COMPLETE row as jsonb (minus `embedding`), captured in the same SELECT.
   *
   * WHY THIS FIELD EXISTS
   * ---------------------
   * archiveForDelete() takes `row: unknown` and serialises whatever it is handed
   * WITHOUT validating completeness. This script used to pass the 4 scalar
   * fields above via `as unknown as MemoryIndexRow` -- and that double cast
   * silenced the only compiler signal that would have caught it.
   *
   * The consequence was not a crash, which is what makes it dangerous: a stub
   * serialises fine, so archiveForDelete returned TRUE, the delete proceeded,
   * and the archive record carried no title, no summary, no tags, no type and
   * no vault linkage. 3,951 rows would have been deleted behind an archive that
   * REPORTS success and can restore nothing.
   *
   * That is the exact failure class memory-archive.ts's own header warns about:
   * "it manufactures the belief that rows are recoverable while quietly not
   * recording them". The nightly callers (dream-cycle.ts:677 dedupe, :1025
   * prune) pass full row objects and produce 14-field records; this backfill
   * produced 4.
   *
   * `to_jsonb(memory_index) - 'embedding'` matches the nightly record shape
   * (which carries embedding_model, never the 1536-dim vector itself, so the
   * archive does not balloon) and picks up columns added later without this
   * script needing to know they exist.
   */
  full:       Record<string, unknown>;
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
      saliences: number[]; importances: number[]; rows_json: Record<string, unknown>[];
    }>(`
      select
        type,
        lower(trim(regexp_replace(title, '\\s+', ' ', 'g'))) as title_key,
        array_agg(id order by created_at)           as ids,
        array_agg(created_at::text order by created_at) as created_ats,
        array_agg(coalesce(salience, 0) order by created_at)   as saliences,
        array_agg(coalesce(importance, 0) order by created_at) as importances,
        -- All THREE vector columns are stripped, not just the live one. Measured
        -- on the exempt scope: keeping embedding_openai_archive + embedding_shadow
        -- costs 37,666 bytes/row vs 1,224 trimmed -- 142 MB vs 4.6 MB for this
        -- run, a 31x bloat. Both are reconstructible (one is itself a rollback
        -- copy of the retired OpenAI space, the other a shadow experiment) and a
        -- restore has to re-embed regardless, since the live embedding column is gone
        -- too. The scalar provenance columns (embedding_model, embedding_source)
        -- are kept, so a restored row still says which space it came from.
        array_agg(
          to_jsonb(memory_index) - 'embedding' - 'embedding_openai_archive' - 'embedding_shadow'
          order by created_at
        ) as rows_json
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
        full:       r.rows_json[i],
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

  // Scope lock (Jibril signoff condition): the reviewed candidate count is the
  // contract. A corpus that has drifted more than 2% is no longer the thing that
  // was signed off, so it must stop rather than delete a set nobody reviewed.
  if (EXPECTED > 0) {
    const drift = Math.abs(redundant - EXPECTED) / EXPECTED;
    console.log(`scope drift:        ${(drift * 100).toFixed(2)}% vs reviewed ${EXPECTED}`);
    if (drift > 0.02) {
      console.error(
        `Refusing: scope drift exceeds the signed-off +/-2% band ` +
        `(reviewed ${EXPECTED}, found ${redundant}). Re-review before applying.`,
      );
      process.exit(1);
    }
  }
  console.log(`mode:               ${APPLY ? `APPLY (deleting, signed off: "${SIGNOFF}")` : 'DRY RUN (no writes)'}\n`);

  if (!groups.length) { console.log('Nothing to collapse.'); return; }

  // ---- Pre-delete candidate manifest --------------------------------------
  // Written on EVERY run, dry or apply, before a single row is touched.
  // This is distinct from memory-archive.ts: that archive is the RECOVERY path
  // written during deletion, row by row. This manifest is the REVIEW artefact
  // written beforehand, so the exact candidate set can be inspected and hashed
  // independently of whether the run then proceeds.
  //
  // Ordering is deterministic on (type, title_key) -- the GROUP BY key, so it
  // is unique per group -- which is what makes the sha256 a stable identity for
  // "the set that was reviewed" rather than an artefact of row arrival order.
  const plan = groups
    .map(g => {
      const { keep, drop } = pickSurvivor(g.members);
      return { type: g.type, title: g.title, keep: keep.id, drop: drop.map(d => d.id) };
    })
    .sort((a, b) => {
      const ka = `${a.type}\u0000${a.title}`, kb = `${b.type}\u0000${b.title}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

  const manifestBody = plan.map(p => JSON.stringify(p)).join('\n') + '\n';
  const manifestSha  = createHash('sha256').update(manifestBody).digest('hex');
  const manifestPath = path.join(
    process.cwd(), 'backups', 'memory-deletions', 'manifests',
    `exempt-dedup-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  );
  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.writeFile(manifestPath, manifestBody, 'utf8');
  console.log(`manifest:           ${manifestPath}`);
  console.log(`manifest sha256:    ${manifestSha}`);

  // Applying against a candidate set that has changed since review defeats the
  // point of reviewing it, so the approved hash is a hard gate, not a warning.
  if (APPLY && EXPECT_SHA && EXPECT_SHA !== manifestSha) {
    console.error(
      `Refusing --apply: candidate set changed since review.\n` +
      `  approved: ${EXPECT_SHA}\n  current:  ${manifestSha}`,
    );
    process.exit(1);
  }
  console.log('');

  const store = await getMemoryStore();
  let deleted = 0, skipped = 0, batched = 0;
  // Stop-on-error (Jibril signoff condition): an archive refusal or a failed
  // delete means the safety property is not holding right now. Continuing would
  // keep deleting rows under a guarantee that has already been observed to fail.
  let halted = false;

  for (const group of groups) {
    if (halted) break;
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
      if (!await archiveForDelete(row.full, 'backfill', `exempt-tier dedup, superseded by ${keep.id}; signoff: ${SIGNOFF}`)) {
        console.log(`  ! archive refused ${row.id.slice(0, 8)} — NOT deleted`);
        skipped++;
        halted = true;
        break;
      }
      if (await store.deleteMemory(row.id)) deleted++;
      else {
        console.error(`  ! delete failed ${row.id.slice(0, 8)}. STOPPING.`);
        skipped++;
        halted = true;
        break;
      }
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

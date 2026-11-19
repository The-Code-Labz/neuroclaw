/**
 * One-time backfill: dispose of memory_index rows with a NULL `embedding`
 * vector. Phase 2, step 2.1 — runs SECOND in the pinned sequence (2.3
 * taxonomy merge -> 2.1 null-embedding disposition -> 2.2 exact-title dedup
 * -> 2.4 reindex), after 2.3 so the `procedure` rows in this population are
 * already relabeled `procedural` before anything here reads `type`.
 *
 * DISPOSITION RULE — this is NOT a flat importance>=0.7 split
 * -------------------------------------------------------------------------
 * The flat rule ("re-embed importance>=0.7, archive-delete the rest") was the
 * starting instruction for this script, but it collides with two findings
 * this same Phase 2 review already pinned and that this script must not
 * silently re-break:
 *   - "Triage missing embeddings and unused memories" (pinned procedure):
 *     re-embed rows whose importance is >= 0.7 OR whose decay exemption
 *     applies — not importance alone.
 *   - "Repair NULL embeddings without deleting data" / "Archiving malformed
 *     embeddings can hide pipeline defects" (pinned): user_model rows must
 *     stay LIVE, never archived, because most NULL embeddings there are
 *     valid-but-short summaries hitting MEMORY_EMBEDDING_MIN_CHARS=30, not
 *     bad data — archiving them would delete real user state to paper over
 *     a threshold problem.
 * So each row is bucketed in two stages:
 *   1. RE-EMBED ATTEMPT if importance >= 0.7 OR decayClassFor(type) ===
 *      'exempt' (procedural/procedure/preference/user_model/agent — the
 *      type is permanent either way, so it deserves a working vector
 *      regardless of its importance score).
 *   2. Everything else -> ARCHIVE-DELETE CANDIDATE, via the existing
 *      archiveForDelete -> store.deleteMemory pair (same fail-closed
 *      contract as backfill-exempt-tier-dedup.ts).
 *
 * CLASSIFY BEFORE REMEDIATING — "Classify null embeddings before
 * remediation" / "Silent failures lead to misclassification" (pinned)
 * -------------------------------------------------------------------------
 * embedText()/embedKbText() return null for THREE different reasons
 * (embeddings disabled globally, input under MEMORY_EMBEDDING_MIN_CHARS, or
 * a live API failure) and the caller cannot tell them apart from the return
 * value alone. Treating all three as "permanently unembeddable, archive it"
 * would be exactly the misclassification those findings warn about. This
 * script separates them BEFORE calling the embedder:
 *   - config.embeddings.enabled checked once at startup; refuses to run
 *     disabled, rather than silently classifying every row as structural.
 *   - embed source is built as `[title, summary].filter(Boolean).join(' ')`
 *     (title+summary, not summary-only like the live write path) per the
 *     pinned fix's second remediation option, then measured against
 *     MEMORY_EMBEDDING_MIN_CHARS *before* calling the embedder — if it's
 *     still under the floor, that is a STRUCTURAL failure, classified
 *     without ever touching the API.
 *   - Only a row whose combined source clears the floor AND still gets null
 *     back from embedKbText is counted as a TRANSIENT/API failure — logged,
 *     left untouched, safe to retry on a re-run. It is never routed to
 *     archive-delete; a failing third-party call is not evidence a row is
 *     junk.
 *
 * WRITE PATHS
 * -------------------------------------------------------------------------
 *  - Re-embed success: ONE Supabase `.update({ embedding, embedding_model })
 *    .eq('id', ...)` per row — the same shape job-worker.ts's
 *    `_runEmbeddingJob` writes for target='memory', just invoked
 *    synchronously here instead of via the async job queue, so this script
 *    can verify the write immediately rather than fire-and-forget. One
 *    UPDATE statement is one Postgres transaction by default.
 *  - Archive-delete: identical fail-closed pair to 2.2 —
 *    `archiveForDelete(row, ...)` must succeed before `store.deleteMemory`
 *    is even attempted; a row that cannot be durably recorded is not deleted.
 *  - Structural/transient-failure rows: NO write at all. That is the point —
 *    see the user_model finding above.
 *
 * SELECTION — full-table, bypassing store scanLimit, same rationale as 2.2
 * (see that file's header): a live-only, read-only connection
 * (MEMORY_PG_READONLY_URL, default_transaction_read_only=on) is the only
 * thing that touches the DB for selection and for the live COUNT(*)
 * pre/post-check. Mutations go exclusively through the JS paths above.
 *
 * GATES — same pattern as 2.2
 * -------------------------------------------------------------------------
 *  - Dry run by default. Pass --apply to write anything.
 *  - --apply ALONE is not enough: --jibril-signoff=<note> is REQUIRED.
 *  - Batched with a resumable cap, same as 2.2 (BACKFILL_NULL_EMBED_BATCH_CAP).
 *
 *   npx tsx scripts/backfill-null-embedding-disposition.ts                                   # plan only
 *   npx tsx scripts/backfill-null-embedding-disposition.ts --apply --jibril-signoff="2026-11-xx review"  # execute
 */
import { Pool } from 'pg';
import { config } from '../src/config';
import { getSupabase } from '../src/db/supabase';
import { getMemoryStore } from '../src/memory/memory-store';
import { archiveForDelete } from '../src/memory/memory-archive';
import { decayClassFor } from '../src/memory/memory-scorer';
import { embedKbText } from '../src/kb/kb-embeddings';
import type { MemoryIndexRow } from '../src/memory/memory-service';

const APPLY = process.argv.includes('--apply');
const SIGNOFF = process.argv.find(a => a.startsWith('--jibril-signoff='))?.slice('--jibril-signoff='.length);

// Same per-run checkpoint philosophy as 2.2 — an unbounded single pass has
// no resume point if interrupted partway.
const BATCH_CAP = Number(process.env.BACKFILL_NULL_EMBED_BATCH_CAP ?? 2000);

interface NullEmbedRow {
  id:         string;
  type:       string;
  title:      string | null;
  summary:    string | null;
  importance: number;
  salience:   number;
  created_at: string;
}

/** The ONLY function that touches the DB for selection — one SELECT, over a
 * connection that is read-only at the transaction level (see 2.2's header
 * for why that enforcement lives in the connection, not the call site). */
async function selectNullEmbeddingRows(connStr: string): Promise<NullEmbedRow[]> {
  const pool = new Pool({
    connectionString: connStr,
    options: '-c default_transaction_read_only=on',
    max: 4,
  });
  try {
    const { rows } = await pool.query<NullEmbedRow>(`
      select id, type, title, summary, coalesce(importance, 0) as importance,
             coalesce(salience, 0) as salience, created_at::text as created_at
      from memory_index
      where embedding is null
    `);
    return rows;
  } finally {
    await pool.end();
  }
}

/** Live count of remaining nulls, for the pre-check and the post-apply
 * verification — never pg_class/pg_stat estimates. */
async function liveNullCount(connStr: string): Promise<number> {
  const pool = new Pool({
    connectionString: connStr,
    options: '-c default_transaction_read_only=on',
    max: 2,
  });
  try {
    const { rows } = await pool.query<{ n: string }>(
      'select count(*)::text as n from memory_index where embedding is null',
    );
    return Number(rows[0].n);
  } finally {
    await pool.end();
  }
}

const RE_EMBED_IMPORTANCE_FLOOR = 0.7;

function wantsReEmbed(row: NullEmbedRow): boolean {
  return row.importance >= RE_EMBED_IMPORTANCE_FLOOR || decayClassFor(row.type) === 'exempt';
}

type Disposition =
  | { kind: 're-embedded' }
  | { kind: 'structural' }   // combined title+summary still under the floor — never attempted
  | { kind: 'api-failed' }   // cleared the floor, embedder still returned null — transient, retry later
  | { kind: 'archived' }
  | { kind: 'archive-refused' | 'delete-failed' };

async function tryReEmbed(row: NullEmbedRow): Promise<Disposition> {
  const source = [row.title, row.summary].filter(Boolean).join(' ').trim();
  if (source.length < config.embeddings.minChars) {
    return { kind: 'structural' };
  }
  const vector = await embedKbText(source);
  if (!vector) {
    return { kind: 'api-failed' };
  }
  const { error } = await getSupabase()
    .from('memory_index')
    // Same shape job-worker.ts's _runEmbeddingJob writes for target='memory'.
    .update({ embedding: vector, embedding_model: config.embeddings.model })
    .eq('id', row.id);
  if (error) {
    console.log(`  ! embedding write failed ${row.id.slice(0, 8)}: ${error.message}`);
    return { kind: 'api-failed' };
  }
  return { kind: 're-embedded' };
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

  if (!config.embeddings.enabled) {
    console.error(
      'config.embeddings.enabled is false. Refusing to run — with embeddings disabled ' +
      'globally, embedKbText() returns null for every row, which this script would otherwise ' +
      'misreport as "structural" for the whole population (see file header: classify before remediating).',
    );
    process.exit(1);
  }

  console.log('Live pre-check (COUNT(*), not catalog stats)...');
  const preCount = await liveNullCount(connStr);
  console.log(`rows with embedding IS NULL: ${preCount}`);
  console.log(`mode: ${APPLY ? `APPLY (signed off: "${SIGNOFF}")` : 'DRY RUN (no writes)'}\n`);

  if (preCount === 0) {
    console.log('Nothing to disposition.');
    return;
  }

  console.log('Selecting (full-table, read-only connection)...');
  const rows = await selectNullEmbeddingRows(connStr);

  const reEmbedCandidates = rows.filter(wantsReEmbed);
  const archiveCandidates = rows.filter(r => !wantsReEmbed(r));
  console.log(`re-embed candidates (importance>=${RE_EMBED_IMPORTANCE_FLOOR} OR decay-exempt type): ${reEmbedCandidates.length}`);
  console.log(`archive-delete candidates (everything else):                     ${archiveCandidates.length}\n`);

  const tally: Record<string, number> = {};
  const bump = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; };

  let batched = 0;
  const store = await getMemoryStore();

  for (const row of reEmbedCandidates) {
    if (batched >= BATCH_CAP) break;
    batched++;
    if (!APPLY) {
      // Dry-run classification only — predict the bucket without calling the
      // embedder or writing anything.
      const source = [row.title, row.summary].filter(Boolean).join(' ').trim();
      bump(source.length < config.embeddings.minChars ? 'structural (dry-run predicted)' : 're-embed (dry-run predicted)');
      continue;
    }
    const disp = await tryReEmbed(row);
    bump(disp.kind);
    if (disp.kind === 'structural') console.log(`  - structural, left null ${row.id.slice(0, 8)} [${row.type}]`);
    if (disp.kind === 'api-failed') console.log(`  - api/transient failure, left null ${row.id.slice(0, 8)} [${row.type}] — retry on re-run`);
  }

  for (const row of archiveCandidates) {
    if (batched >= BATCH_CAP) break;
    batched++;
    if (!APPLY) { bump('would archive-delete'); continue; }

    if (!await archiveForDelete(
      row as unknown as MemoryIndexRow,
      'backfill',
      `null-embedding disposition: importance=${row.importance} type=${row.type}, below re-embed floor; signoff: ${SIGNOFF}`,
    )) {
      console.log(`  ! archive refused ${row.id.slice(0, 8)} — NOT deleted`);
      bump('archive-refused');
      continue;
    }
    if (await store.deleteMemory(row.id)) bump('archived');
    else { console.log(`  ! delete failed ${row.id.slice(0, 8)}`); bump('delete-failed'); }
  }

  if (batched >= BATCH_CAP && batched < rows.length) {
    console.log(`\nBatch cap (${BATCH_CAP}) reached — re-run to continue with the remaining rows.`);
  }

  console.log('\n--- tally ---');
  for (const [k, v] of Object.entries(tally)) console.log(`${k}: ${v}`);

  if (!APPLY) {
    console.log('\nDry run — re-run with --apply --jibril-signoff="<note>" to execute.');
    return;
  }

  console.log('\nVerifying — live re-count...');
  const postCount = await liveNullCount(connStr);
  console.log(`rows with embedding IS NULL remaining: ${postCount} (was ${preCount})`);
}

main().catch(err => { console.error(err); process.exit(1); });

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
 * embedText()/embedMemoryText() return null for FOUR different reasons
 * (embeddings disabled globally, input under MEMORY_EMBEDDING_MIN_CHARS, a
 * live API failure, or a vector from a metric space the corpus is not in)
 * and the caller cannot tell them apart from the return value alone. Treating all three as "permanently unembeddable, archive it"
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
 *     back from embedMemoryText is counted as a TRANSIENT/API failure — logged,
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
import { withTx, closeWritePool, affected, toVectorLiteral, TX_BATCH_MAX } from './lib/memory-write-pool';
import { getMemoryStore } from '../src/memory/memory-store';
import { archiveForDelete } from '../src/memory/memory-archive';
import { decayClassFor } from '../src/memory/memory-scorer';
import { embedMemoryText } from '../src/kb/kb-embeddings';
import type { MemoryIndexRow } from '../src/memory/memory-service';

const APPLY = process.argv.includes('--apply');
/**
 * The irreversible half of this script, gated SEPARATELY from --apply.
 *
 * 2.1 does two very different things: ~1,497 embedding UPDATEs (reversible —
 * re-embedding is idempotent and destroys nothing) and a handful of
 * archive-deletes (unrecoverable). Signoff stringency scales with
 * irreversibility, so those should not share one switch: without this flag,
 * --apply performs the re-embeds and REPORTS the delete candidates without
 * touching them. The delete bucket is also small and drifts with the corpus
 * (it was 6 at review time and 7 a week later), so a signed-off count must be
 * re-confirmed against the live number rather than ride along on a re-run.
 */
const INCLUDE_ARCHIVE_DELETES = process.argv.includes('--include-archive-deletes');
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

/**
 * WRITE PATH — CORRECTED 2026-11-23 (see scripts/lib/memory-write-pool.ts)
 * -------------------------------------------------------------------------
 * The embedding UPDATEs previously went through `getSupabase()`. PostgREST
 * executes every request as `authenticator`, which carries
 * `statement_timeout=8s` on this instance — and each of these UPDATEs rewrites
 * a 1536-dim vector plus its entry in a 688 MB HNSW index, so the per-row cost
 * is not negligible and the ceiling is real. They now run over the dedicated
 * least-privilege role (`memory_rw`, 600s) in batched transactions.
 *
 * WHY EMBED AND FLUSH ARE SEPARATE PHASES — a constraint, not a style choice
 * -------------------------------------------------------------------------
 * The obvious reading of "batch the UPDATEs, <=250 per transaction" is to open
 * a transaction and loop embed+update inside it. That cannot work here:
 * `embedMemoryText()` is a network round-trip to the embedding provider, and
 * `memory_rw` carries `idle_in_transaction_session_timeout=120s`. A transaction
 * held open across ~250 embedding requests sits idle between them and gets
 * killed server-side mid-batch. So embedding happens with NO transaction held,
 * and the resulting vectors are flushed afterwards in short transactions that
 * do nothing but write.
 */
async function computeVector(row: NullEmbedRow): Promise<
  | { kind: 'ready'; vector: number[]; model: string; source: string }
  | { kind: 'structural' }
  | { kind: 'api-failed' }
> {
  const text = [row.title, row.summary].filter(Boolean).join(' ').trim();
  if (text.length < config.embeddings.minChars) {
    return { kind: 'structural' };
  }
  // embedMemoryText, NOT embedKbText — these are two independent corpora in two
  // different metric spaces. Memory is on the local lane (gte-Qwen2-1.5B-instruct);
  // the KB is still pinned to text-embedding-3-small. embedKbText enforces the KB's
  // pinned model and returns null for anything else, so calling it here made EVERY
  // memory row look like a transient API failure: measured 2026-11-24, 1590/1590
  // rows reported "api/transient failure" and not one vector was written, with no
  // error surfaced anywhere. kb-embeddings.ts's own header documents this exact
  // trap — embedMemoryText exists because of it, and it additionally enforces the
  // corpus-space interlock (refuses a vector from a space the corpus is not in).
  const res = await embedMemoryText(text);
  if (!res) {
    return { kind: 'api-failed' };
  }
  return { kind: 'ready', vector: res.vector, model: res.model, source: res.source };
}

/**
 * Flush up to TX_BATCH_MAX embedding updates in ONE transaction, asserting the
 * affected row count matches the batch size. A mismatch throws, and `withTx`
 * rolls the batch back — so "half of batch 3 landed" is not a state this can
 * end in. Same shape job-worker.ts's _runEmbeddingJob writes for target='memory'
 * (embedding + embedding_model + embedding_source together — all three, see
 * job-worker.ts:670), just over a raw connection, which requires the explicit
 * `::vector` cast PostgREST would have done server-side.
 *
 * model/source come from the embedder's own response, NEVER from
 * config.embeddings.model. The config value is the *configured* model, not
 * necessarily the one that served the call (a fallback event can change the
 * lane mid-run), and stamping it on someone else's vector would make
 * provenance lie. That matters concretely: match_memories filters only
 * `where embedding is not null` with no source predicate, so embedding_source
 * is the ONLY way to audit which metric space a row actually sits in.
 */
async function flushBatch(
  batch: Array<{ id: string; vector: number[]; model: string; source: string }>,
): Promise<number> {
  return withTx(async c => {
    let n = 0;
    for (const { id, vector, model, source } of batch) {
      n += affected(await c.query(
        'update memory_index set embedding = $1::vector, embedding_model = $2, embedding_source = $3 where id = $4',
        [toVectorLiteral(vector), model, source, id],
      ));
    }
    if (n !== batch.length) {
      throw new Error(
        `batch row-count mismatch: expected ${batch.length}, affected ${n} — rolling back this batch`,
      );
    }
    return n;
  });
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
      'globally, embedMemoryText() returns null for every row, which this script would otherwise ' +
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

  // PHASE A — embed only. No transaction is held across these calls; see the
  // header on computeVector for why that is mandatory and not cosmetic.
  const pending: Array<{ id: string; vector: number[]; model: string; source: string }> = [];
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
    const res = await computeVector(row);
    if (res.kind === 'structural') {
      bump('structural');
      console.log(`  - structural, left null ${row.id.slice(0, 8)} [${row.type}]`);
      continue;
    }
    if (res.kind === 'api-failed') {
      bump('api-failed');
      console.log(`  - api/transient failure, left null ${row.id.slice(0, 8)} [${row.type}] — retry on re-run`);
      continue;
    }
    pending.push({ id: row.id, vector: res.vector, model: res.model, source: res.source });
  }

  // PHASE B — flush, <=TX_BATCH_MAX rows per transaction. This is checkpointing:
  // a failure during batch k leaves batches 1..k-1 committed, batch k rolled
  // back whole, and the remaining rows still NULL — so a re-run resumes exactly
  // where this stopped with no bookkeeping to reconcile.
  if (APPLY && pending.length) {
    console.log(`\nFlushing ${pending.length} embedding update(s) in batches of <=${TX_BATCH_MAX}...`);
    for (let i = 0; i < pending.length; i += TX_BATCH_MAX) {
      const chunk = pending.slice(i, i + TX_BATCH_MAX);
      const n = await flushBatch(chunk);
      for (let k = 0; k < n; k++) bump('re-embedded');
      console.log(`  batch ${Math.floor(i / TX_BATCH_MAX) + 1}: ${n} row(s) committed`);
    }
  }

  for (const row of archiveCandidates) {
    if (batched >= BATCH_CAP) break;
    batched++;
    if (!APPLY) { bump('would archive-delete'); continue; }
    if (!INCLUDE_ARCHIVE_DELETES) {
      bump('HELD (irreversible — pass --include-archive-deletes)');
      console.log(
        `  held ${row.id.slice(0, 8)} [${row.type}] importance=${row.importance} ` +
        `"${(row.title ?? '').slice(0, 48)}" — NOT deleted`,
      );
      continue;
    }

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

main()
  .then(closeWritePool)
  .catch(async err => {
    await closeWritePool().catch(() => {});
    console.error(err);
    process.exit(1);
  });

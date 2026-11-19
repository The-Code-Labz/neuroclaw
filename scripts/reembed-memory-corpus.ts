/**
 * Re-embed the memory corpus into a new embedding space, via the shadow column.
 *
 *   tsx scripts/reembed-memory-corpus.ts --status
 *   tsx scripts/reembed-memory-corpus.ts --limit 200        # small canary
 *   tsx scripts/reembed-memory-corpus.ts                    # full run (~12-16h)
 *
 * Writes ONLY embedding_shadow / embedding_shadow_source. `embedding` stays
 * authoritative the whole time, so retrieval is never served from a half-
 * migrated, mixed-space table. Promote separately once coverage is complete.
 *
 * Safe to interrupt and re-run: it selects on `embedding_shadow is null`, so a
 * restart resumes exactly where it stopped.
 *
 * ON THE ETA, WHICH HAS NOW BEEN WRONG TWICE.
 * This header first said ~2.4h, from "102.5 ms/row at batch 64" — the EMBED
 * cost only, and not an end-to-end figure, because the shadow column did not
 * exist until 2026-11-19 so no full-pipeline run had ever happened. I then
 * corrected it to ~5h from component measurements, and THAT was wrong too,
 * because both components had been measured on the wrong inputs:
 *
 *   embed, 64 x a short warmup string ->  ~48 ms/row   (what I measured)
 *   embed, 64 REAL rows (308 chars avg) -> ~117 ms/row  (what the job does)
 *   write, one short TEXT column        -> ~164 ms/row  (what I measured)
 *   write, a 1536-float vector (~20 KB) -> ~330 ms/row  (what the job does)
 *
 * The real number is the one the job reports about itself: 1.5-1.9 rows/s
 * sustained, i.e. ~12-16h for 86,887 rows. Quote THAT, not a sum of parts —
 * an operator told 2.4h would reasonably conclude a 13-hour run had hung and
 * kill it halfway, which is the only way this job can actually hurt anything.
 *
 * AND PARALLELISM DOES NOT RESCUE IT. Measured: 8 concurrent single-row
 * updates give only a 1.5x write speedup (330 -> 226 ms/row), because the cost
 * is the server-side row rewrite plus pgvector index insert, not round-trip
 * latency. Concurrency just queues on the database. 2.5 saved hours is not
 * worth the extra load and the harder failure semantics.
 *
 * Collapsing the 64 round trips into one `.upsert()` would help more, and is
 * deliberately NOT done: on a PostgREST upsert, a row whose id vanished
 * between the select and the write is INSERTED rather than skipped, minting a
 * memory row holding a vector and nothing else. Hours are not worth a corrupt
 * row in permanent memory, especially when this run is restartable and
 * `embedding` stays authoritative throughout, so there is no outage to race.
 */
import { config } from '../src/config';

const BATCH = 64;          // measured sweet spot for the EMBED call on Preceptor
const PAGE  = 256;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const statusOnly = process.argv.includes('--status');
  const limit = parseInt(arg('--limit') ?? '0', 10);

  const { embedTextBatch, EMBED_SOURCE, EMBED_DIM, memoryEmbedSource } = await import('../src/memory/embeddings');
  const { getSupabase } = await import('../src/db/supabase');
  const sb = getSupabase();

  // The lane that will produce the new space must actually be the primary, or
  // this would cheerfully backfill the shadow column with the space we are
  // trying to migrate AWAY from.
  if (config.embeddings.primary !== 'local') {
    throw new Error(
      `refusing to run: MEMORY_EMBEDDING_PRIMARY is "${config.embeddings.primary}", not "local". ` +
      `The shadow column would be filled with the OLD space.`,
    );
  }
  const targetSource = EMBED_SOURCE.preceptor;

  const count = async (q: string) => {
    const { count: n, error } = await sb.from('memory_index')
      .select('id', { count: 'exact', head: true })
      .or(q);
    if (error) throw new Error(error.message);
    return n ?? 0;
  };

  const { count: total } = await sb.from('memory_index')
    .select('id', { count: 'exact', head: true }).not('embedding', 'is', null);
  const { count: done } = await sb.from('memory_index')
    .select('id', { count: 'exact', head: true }).not('embedding_shadow', 'is', null);

  console.log(`corpus: ${total} embedded rows | shadow filled: ${done} | remaining: ${(total ?? 0) - (done ?? 0)}`);
  console.log(`target space: ${targetSource}  (lane: ${config.embeddings.local.baseURL})`);
  if (statusOnly) return;

  // ── Warm the lane, and PROVE it before processing a single row.
  //
  // WHY (measured 2026-11-19): the local lane is served with `-np 1`, so the
  // first request of a run can pay a model load and/or queue behind whatever
  // else holds the single slot. Observed 3.1s warm for a 64-input batch but a
  // hard timeout on the first one — the batch budget (max(6000, 1500+200n) =
  // 14.3s at n=64) is smaller than a cold start.
  //
  // That timeout trips the local breaker for 60s. The per-batch source guard
  // below then correctly refuses to write, so nothing is corrupted — but the
  // run spends a full minute logging skips and advancing nothing, which reads
  // like the migration is broken rather than merely cold. Worse, on a short
  // `--limit` canary the breaker window can outlast the whole run, so the
  // operator sees 0 processed and no obvious cause.
  //
  // So: pay the cold start once, on one row, with retries; then clear the
  // breaker so a warmup stumble is not inherited. If the lane still will not
  // produce the target space, REFUSE to start — an abort with a reason beats a
  // run that does nothing for reasons buried in warn lines.
  const { _resetEmbedBreakers } = await import('../src/memory/embeddings');
  let warm = false;
  for (let attempt = 1; attempt <= 3 && !warm; attempt++) {
    _resetEmbedBreakers();
    const probe = await embedTextBatch(['Warmup probe for the memory re-embedding migration lane.'], 1);
    if (probe.source === targetSource && probe.vectors[0]?.length === EMBED_DIM) {
      warm = true;
      console.log(`lane warm (attempt ${attempt}): ${probe.source}`);
    } else {
      console.warn(`  warmup attempt ${attempt}: got source=${probe.source ?? 'none'} — retrying`);
    }
  }
  _resetEmbedBreakers();
  if (!warm) {
    throw new Error(
      `refusing to run: the local lane did not return ${targetSource} after 3 warmup attempts. ` +
      `Check ${config.embeddings.local.baseURL} is up and not busy. Starting anyway would skip ` +
      `every batch for the 60s breaker window and report zero progress.`,
    );
  }

  let processed = 0, failed = 0;
  const started = Date.now();

  for (;;) {
    if (limit && processed >= limit) break;

    // Resume-safe selection: anything embedded but not yet shadowed.
    const { data: rows, error } = await sb.from('memory_index')
      .select('id, title, summary')
      .not('embedding', 'is', null)
      .is('embedding_shadow', null)
      .limit(Math.min(PAGE, limit ? limit - processed : PAGE));
    if (error) throw new Error(`page fetch: ${error.message}`);
    if (!rows || rows.length === 0) break;

    for (let i = 0; i < rows.length; i += BATCH) {
      const slice = rows.slice(i, i + BATCH);
      // Embed the SAME text the original pipeline embeds, or the new vectors
      // will not be comparable to new writes even within the same space.
      //
      // Via the SHARED helper, not a local `${title}\n${summary}`.trim().
      //
      // This is anti-drift insurance, NOT a bug fix, and the distinction is
      // worth keeping straight. Measured 2026-11-19 over the newest 12,000
      // rows: the two forms produce IDENTICAL text on every one (0 divergent).
      // They only differ when a field carries interior-adjacent whitespace —
      // title "a " + summary " b" gives "a\nb" from the helper and "a \n b"
      // inline — and no live row looks like that.
      //
      // The reason to share it anyway is that this script and the write paths
      // must embed the same string FOREVER, not just today; a migration that
      // builds text differently from the pipeline it feeds produces vectors
      // that are subtly incomparable within their own space, with nothing to
      // observe. canonicalEmbedModel was a local copy once, and that drift
      // blinded the entire skill index with no error at all (2026-11-11).
      const texts = slice.map(r => memoryEmbedSource(r.title, r.summary));

      const res = await embedTextBatch(texts, 1);
      if (res.source !== targetSource) {
        // A fallback fired mid-migration. Writing OpenAI vectors into the
        // shadow column would silently poison the very space being built.
        failed += slice.length;
        console.warn(`  !! lane returned ${res.source}, expected ${targetSource} — skipping ${slice.length} rows (will retry on re-run)`);
        continue;
      }

      for (let j = 0; j < slice.length; j++) {
        const vec = res.vectors[j];
        if (!vec || vec.length !== EMBED_DIM) { failed++; continue; }
        const { error: uerr } = await sb.from('memory_index')
          .update({ embedding_shadow: Array.from(vec), embedding_shadow_source: targetSource })
          .eq('id', slice[j].id);
        if (uerr) { failed++; console.warn(`  !! update ${slice[j].id}: ${uerr.message}`); continue; }
        processed++;
      }

      const rate = processed / ((Date.now() - started) / 1000);
      process.stdout.write(`\r  ${processed} done, ${failed} failed, ${rate.toFixed(1)} rows/s, eta ${(((total ?? 0) - (done ?? 0) - processed) / Math.max(rate, 0.01) / 60).toFixed(0)}min   `);
    }
  }

  console.log(`\ndone: ${processed} embedded, ${failed} failed in ${((Date.now() - started) / 60000).toFixed(1)}min`);
  console.log('Next: verify coverage, then promote with sql/2026-11-12-embedding-promote.sql');
}

main().catch(e => { console.error('FATAL', e.message); process.exit(1); });

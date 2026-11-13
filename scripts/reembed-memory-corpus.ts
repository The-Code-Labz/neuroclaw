/**
 * Re-embed the memory corpus into a new embedding space, via the shadow column.
 *
 *   tsx scripts/reembed-memory-corpus.ts --status
 *   tsx scripts/reembed-memory-corpus.ts --limit 200        # small canary
 *   tsx scripts/reembed-memory-corpus.ts                    # full run (~2.4h)
 *
 * Writes ONLY embedding_shadow / embedding_shadow_source. `embedding` stays
 * authoritative the whole time, so retrieval is never served from a half-
 * migrated, mixed-space table. Promote separately once coverage is complete.
 *
 * Safe to interrupt and re-run: it selects on `embedding_shadow is null`, so a
 * restart resumes exactly where it stopped.
 */
import { config } from '../src/config';

const BATCH = 64;          // measured sweet spot on Preceptor: 102.5 ms/row
const PAGE  = 256;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const statusOnly = process.argv.includes('--status');
  const limit = parseInt(arg('--limit') ?? '0', 10);

  const { embedTextBatch, EMBED_SOURCE, EMBED_DIM } = await import('../src/memory/embeddings');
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
      const texts = slice.map(r => `${r.title ?? ''}\n${r.summary ?? ''}`.trim());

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

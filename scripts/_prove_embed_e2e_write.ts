/**
 * End-to-end write proof: lane -> source guard -> memory_index row.
 *
 * Creates ONE disposable memory_index row, embeds it through the real
 * embedMemoryText() path, writes exactly what job-worker writes, verifies what
 * landed, then deletes the row. Touches no existing memory.
 */
import { config } from '../src/config';

const TEST_ID = `__oracle_failover_probe_${Date.now()}`;

async function main() {
  const { embedMemoryText } = await import('../src/kb/kb-embeddings');
  const { getSupabase } = await import('../src/db/supabase');
  const sb = getSupabase();

  const text = 'Oracle end-to-end failover probe row: Preceptor primary embedding lane with OpenAI fallback.';

  console.log(`primary=${config.embeddings.primary}  corpus=${config.embeddings.corpusSource}  localURL=${config.embeddings.local.baseURL || '(unset)'}`);

  // 1. insert the disposable row
  const ins = await sb.from('memory_index').insert({
    id: TEST_ID, type: 'insight', title: 'oracle failover probe', summary: text,
    tags: [], importance: 0.1, salience: 0.1,
  });
  if (ins.error) throw new Error(`insert failed: ${ins.error.message}`);
  console.log('row inserted:', TEST_ID);

  try {
    // 2. embed through the real path
    const t0 = Date.now();
    const res = await embedMemoryText(text);
    const ms = Date.now() - t0;

    if (!res) {
      console.log(`embed  : ${ms}ms -> REFUSED (source guard rejected the vector)`);
    } else {
      console.log(`embed  : ${ms}ms -> source=${res.source} model=${res.model} dim=${res.vector.length}`);
      // 3. write exactly what job-worker writes
      const upd = await sb.from('memory_index')
        .update({ embedding: res.vector, embedding_model: res.model, embedding_source: res.source })
        .eq('id', TEST_ID);
      if (upd.error) throw new Error(`update failed: ${upd.error.message}`);
      console.log('write  : ok');
    }

    // 4. read back what actually landed
    const { data, error } = await sb.from('memory_index')
      .select('id, title, embedding_model, embedding_source')
      .eq('id', TEST_ID).single();
    if (error) throw new Error(`readback failed: ${error.message}`);
    console.log('readback:', JSON.stringify({
      embedding_model: data!.embedding_model, embedding_source: data!.embedding_source,
    }));

    console.log('ROW_SURVIVED ' + JSON.stringify({
      row_written: true,
      vector_written: !!res,
      source: (data as Record<string, unknown>).embedding_source ?? null,
    }));
  } finally {
    // 5. always clean up
    const del = await sb.from('memory_index').delete().eq('id', TEST_ID);
    console.log('cleanup:', del.error ? `FAILED ${del.error.message}` : 'row deleted');
  }
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });

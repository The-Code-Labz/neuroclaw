/**
 * Live failover proof for the Preceptor-primary embedding lane.
 *
 * Exercises the REAL embedText()/embedTextBatch() implementation (not a
 * reimplementation) against four conditions:
 *
 *   1  local primary, Preceptor healthy      -> preceptor vector
 *   2  local primary, Preceptor UNREACHABLE  -> OpenAI vector, fast
 *   3  local primary, Preceptor BUSY/stalled -> OpenAI vector, bounded by timeout
 *   4  breaker behaviour after a failure     -> no repeated timeout tax
 *
 * Run with the env for each condition supplied by the caller; this script only
 * reports what the lane actually did.
 */
import { config } from '../src/config';

async function main() {
  const { embedText, embedTextBatch, _resetEmbedBreakers, activeEmbedSource } =
    await import('../src/memory/embeddings');

  const TEXT = 'Oracle failover probe: Preceptor gte-Qwen2 primary with OpenAI fallback for the memory system.';

  console.log('── config as seen by the app ──');
  console.log('  enabled       :', config.embeddings.enabled);
  console.log('  primary lane  :', config.embeddings.primary);
  console.log('  local baseURL :', config.embeddings.local.baseURL || '(unset)');
  console.log('  local model   :', config.embeddings.local.model);
  console.log('  local timeout :', config.embeddings.local.timeoutMs, 'ms');
  console.log('  corpus source :', config.embeddings.corpusSource);
  console.log('  active source :', activeEmbedSource());
  console.log('  fallback model:', config.embeddings.model);
  console.log();

  _resetEmbedBreakers();

  // ── single embed ──────────────────────────────────────────────────────────
  const t0 = Date.now();
  const r1 = await embedText(TEXT);
  const d1 = Date.now() - t0;
  console.log(`single  : ${d1}ms  ->`, r1
    ? `source=${r1.source} model=${r1.model} dim=${r1.vector.length}`
    : 'NULL (no vector)');

  // ── second embed: shows the breaker effect when the first one failed over ──
  const t1 = Date.now();
  const r2 = await embedText(TEXT + ' second call');
  const d2 = Date.now() - t1;
  console.log(`single#2: ${d2}ms  ->`, r2
    ? `source=${r2.source} model=${r2.model} dim=${r2.vector.length}`
    : 'NULL (no vector)');
  console.log(`          breaker effect: call#2 was ${d1 - d2}ms faster than call#1`);

  // ── batch embed ───────────────────────────────────────────────────────────
  _resetEmbedBreakers();
  const texts = Array.from({ length: 8 }, (_, i) => `${TEXT} variant ${i} with enough length to clear the floor.`);
  const t2 = Date.now();
  const rb = await embedTextBatch(texts);
  const d3 = Date.now() - t2;
  const got = rb.vectors.filter(Boolean).length;
  console.log(`batch(8): ${d3}ms  -> source=${rb.source} model=${rb.model} vectors=${got}/8 tokens=${rb.tokens}`);

  // Every returned vector must come from ONE lane. A batch that mixes spaces is
  // the specific corruption the private-buffer fix exists to prevent.
  const dims = new Set(rb.vectors.filter(Boolean).map(v => v!.length));
  console.log(`          dim set = {${[...dims].join(',')}} (must be a single value)`);

  console.log('\nRESULT_JSON ' + JSON.stringify({
    primary: config.embeddings.primary,
    single:  { ms: d1, source: r1?.source ?? null, dim: r1?.vector.length ?? null },
    single2: { ms: d2, source: r2?.source ?? null },
    batch:   { ms: d3, source: rb.source, vectors: got },
  }));
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });

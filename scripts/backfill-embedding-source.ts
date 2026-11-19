/**
 * One-time backfill of `memory_index.embedding_source` for rows that carry a
 * vector but no space label.
 *
 * WHY THE GAP EXISTS
 * ------------------
 * sql/2026-11-12-embedding-provenance.sql was applied to Supabase on
 * 2026-11-12 and back-labelled everything then present. The CODE that writes
 * the label on new rows (job-worker's embedding_source write) stayed unmerged
 * until 2026-11-19. So every vector written in between landed unlabelled.
 * Measured 2026-11-19: 2,193 rows, window 2026-11-13T05:02Z .. now.
 *
 * WHY IT MATTERS, AND WHY NOT JUST LEAVE THEM NULL
 * ------------------------------------------------
 * The label is the cutover instrument. reembed-memory-corpus.ts selects on
 * `embedding_shadow is null`, and the promote step refuses a partial
 * migration; a NULL source is not itself skipped. The real hazard is the
 * reverse one: post-cutover, NULL means "space unknown", and an unknown space
 * is indistinguishable from a foreign one. match_memories has no source
 * predicate on the 2-arg path, so an unlabelled foreign-space row is ranked
 * against the query like any other and the failure is silent — the exact
 * shape measured on 2026-11-19 (local query vs openai corpus: 0 of 20 rows
 * past the 0.30 floor, max similarity 0.086, nothing logged).
 *
 * WHY THE LABEL IS PROVEN, NOT ASSERTED
 * -------------------------------------
 * The obvious argument is "the local lane did not exist in deployed code
 * during that window, therefore every vector is OpenAI's". That is sound, but
 * a WRONG label here is worse than no label: reembed/promote treat a labelled
 * row as known-good, so a mislabelled row would be permanently stranded in a
 * space nobody re-embeds, and it would look correct while being unretrievable.
 *
 * So the script measures instead. It samples rows, re-embeds each row's own
 * text through BOTH lanes, and compares the stored vector against both. A
 * stored OpenAI vector matches the OpenAI re-embed closely and the Preceptor
 * one at ~0 (identical-text cross-space cosine measured at -0.0263). Every
 * sampled row must come out OpenAI-side by a wide margin or the run aborts.
 *
 * The verification is NOT a flat "is it closer to openai" vote. A row whose
 * text drifted (summary edited after embedding) can match its own re-embed
 * weakly in BOTH spaces, and a 0.31-vs-0.29 win is not evidence of anything.
 * Both an absolute floor on the OpenAI side and a margin over Preceptor are
 * required, so an ambiguous row fails the check rather than passing it thinly.
 *
 * Idempotent: the predicate is `embedding_source is null`, so a second run is
 * a no-op. Label-only UPDATE — no vector is touched, nothing is deleted, so
 * there is nothing to archive and rollback is the same predicate inverted.
 *
 * Usage:  npx tsx scripts/backfill-embedding-source.ts [--apply] [--sample N]
 *         (dry-run by default — this writes to permanent memory)
 */
import { config } from '../src/config';

/** Rows must match their OWN re-embed at least this well to count as verified. */
const MIN_SELF_COSINE = 0.80;
/** ...and must beat the other space by at least this much. */
const MIN_MARGIN = 0.50;

function cosine(a: Float32Array | number[], b: Float32Array | number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d === 0 ? 0 : dot / d;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const sampleN = parseInt(arg('--sample') ?? '25', 10);

  const { getSupabase } = await import('../src/db/supabase');
  const { embedText, memoryEmbedSource, EMBED_SOURCE, EMBED_DIM } = await import('../src/memory/embeddings');
  const sb = getSupabase();

  const TARGET = EMBED_SOURCE.openai;

  const { count: gap, error: cErr } = await sb.from('memory_index')
    .select('id', { count: 'exact', head: true })
    .not('embedding', 'is', null).is('embedding_source', null);
  if (cErr) throw new Error(`count: ${cErr.message}`);
  console.log(`unlabelled rows with a vector: ${gap ?? 0}`);
  if (!gap) { console.log('nothing to do'); return; }

  // ── Stage 0: warm the local lane before sampling.
  //
  // The verification needs one vector from EACH space per row. The local box
  // is single-slot and its first request of a run can pay a model load that
  // exceeds the 6s lane timeout; that trips the local breaker for 60s, and
  // every row sampled inside that window comes back un-comparable. Measured
  // on the first dry run: 10 of 24 samples wasted exactly that way.
  //
  // This is a sample-efficiency fix, NOT a safety fix. The guard below already
  // refuses to count a one-sided comparison, so a cold lane produced a smaller
  // honest sample rather than a false verification. Warming simply stops us
  // throwing away 40% of the evidence.
  const { _resetEmbedBreakers } = await import('../src/memory/embeddings');
  for (let attempt = 1; attempt <= 3; attempt++) {
    _resetEmbedBreakers();
    process.env.MEMORY_EMBEDDING_PRIMARY = 'local';
    const probe = await embedText('Warmup probe for the embedding source label backfill.', 1);
    process.env.MEMORY_EMBEDDING_PRIMARY = 'openai';
    if ((probe as { source?: string } | null)?.source === EMBED_SOURCE.preceptor) {
      console.log(`local lane warm (attempt ${attempt})`);
      break;
    }
    console.warn(`  warmup attempt ${attempt}: local lane not answering yet`);
  }
  _resetEmbedBreakers();

  // ── Stage 1: prove the space on a sample, through the real lanes.
  //
  // Ordered by created_at ASC and DESC and merged, so the sample spans the
  // whole gap window rather than clustering at one end. An unordered range
  // query on postgres has no stable order at all (that cost 37% of a corpus
  // scan on 2026-11-13), so the order is explicit.
  const half = Math.max(1, Math.floor(sampleN / 2));
  const pick = async (asc: boolean) => {
    const { data, error } = await sb.from('memory_index')
      .select('id, title, summary, embedding')
      .not('embedding', 'is', null).is('embedding_source', null)
      .order('created_at', { ascending: asc }).limit(half);
    if (error) throw new Error(`sample: ${error.message}`);
    return (data ?? []) as Array<{ id: string; title: string | null; summary: string | null; embedding: string }>;
  };
  const byId = new Map<string, Awaited<ReturnType<typeof pick>>[number]>();
  for (const r of [...await pick(true), ...await pick(false)]) byId.set(r.id, r);
  const sample = [...byId.values()];

  console.log(`\nverifying ${sample.length} sampled rows against both lanes...`);
  let verified = 0, ambiguous = 0, wrongSpace = 0, skippedShort = 0;

  for (const row of sample) {
    const text = memoryEmbedSource(row.title, row.summary);
    const stored = new Float32Array(JSON.parse(row.embedding) as number[]);
    if (stored.length !== EMBED_DIM) {
      console.log(`  ${row.id}  stored dim ${stored.length} != ${EMBED_DIM} — not verifiable`);
      ambiguous++;
      continue;
    }

    process.env.MEMORY_EMBEDDING_PRIMARY = 'openai';
    const oai = await embedText(text, 1);
    process.env.MEMORY_EMBEDDING_PRIMARY = 'local';
    const loc = await embedText(text, 1);
    process.env.MEMORY_EMBEDDING_PRIMARY = 'openai';

    // A lane that silently fell back returns the OTHER space's vector, which
    // would make this comparison meaningless. Trust the reported source, not
    // the request.
    const oaiOk = oai && (oai as { source?: string }).source === EMBED_SOURCE.openai;
    const locOk = loc && (loc as { source?: string }).source === EMBED_SOURCE.preceptor;
    if (!oaiOk || !locOk) {
      skippedShort++;
      continue;   // cannot compare two spaces without one vector from each
    }

    const cOai = cosine(stored, oai!.vector);
    const cLoc = cosine(stored, loc!.vector);
    if (cOai >= MIN_SELF_COSINE && cOai - cLoc >= MIN_MARGIN) verified++;
    else if (cLoc > cOai) { wrongSpace++; console.log(`  ${row.id}  LOCAL-side! oai=${cOai.toFixed(3)} loc=${cLoc.toFixed(3)}`); }
    else { ambiguous++; console.log(`  ${row.id}  ambiguous oai=${cOai.toFixed(3)} loc=${cLoc.toFixed(3)}`); }
  }

  console.log(`\nverified openai-space: ${verified}  ambiguous: ${ambiguous}  local-side: ${wrongSpace}  uncomparable: ${skippedShort}`);

  // Any row on the local side falsifies the premise outright — stop.
  if (wrongSpace > 0) {
    throw new Error(
      `refusing to label: ${wrongSpace} sampled row(s) are closer to the PRECEPTOR space. ` +
      `The premise (no local lane was deployed during the gap) is wrong, and a blanket ` +
      `"${TARGET}" label would strand them in a space nothing re-embeds.`,
    );
  }
  const comparable = verified + ambiguous;
  if (comparable === 0) {
    throw new Error('refusing to label: no sampled row could be compared across both lanes.');
  }
  // Ambiguity is tolerated in small amounts (text drifts after a write), but a
  // mostly-ambiguous sample is not evidence of anything.
  if (verified / comparable < 0.8) {
    throw new Error(
      `refusing to label: only ${verified}/${comparable} comparable rows verified as ${TARGET} ` +
      `(need 80%). That is too weak to label 2k rows on.`,
    );
  }

  if (!apply) {
    console.log(`\nDRY RUN — would set embedding_source='${TARGET}' on ${gap} rows. Re-run with --apply.`);
    return;
  }

  // ── Stage 2: label. Paged, and re-reads the predicate each page so a
  // concurrent writer that labels a row itself is not clobbered.
  //
  // THE PAGE SIZE IS BOUNDED BY TWO DIFFERENT LIMITS, AND THE TIGHTER ONE IS
  // NOT THE OBVIOUS ONE.
  //
  // 1. URI length. `.in('id', ids)` serialises every id into the PostgREST
  //    query STRING, so the page size is really a request-line length: 36-char
  //    uuids plus quoting/comma ≈ 40 bytes each. Measured on this instance
  //    2026-11-19 with the same .in() URL shape:
  //       200 ids (~8 KB) -> ok        250 ids (~10 KB) -> URI too long
  //    The original 500 (~20 KB) died on page 1 of the first --apply run.
  //
  // 2. Statement timeout — and this binds much tighter. Every UPDATE to this
  //    table rewrites the whole row under MVCC, and the row carries a 1536-dim
  //    vector (~6 KB) plus an entry in the pgvector index. So a label-only
  //    write is NOT cheap. Measured 2026-11-19:
  //       1 row -> 394ms    25 rows -> 1.9–4.7s    50 rows -> 6.2s
  //       100 rows -> canceling statement due to statement timeout
  //
  // So 100 cleared the URI ceiling and still failed. BOTH of these failed only
  // on --apply, never on the dry run, which returns before Stage 2 ever runs.
  //
  // WHY ADAPTIVE RATHER THAN A SMALLER CONSTANT.
  // The per-row cost above varies ~2.5x (1.9s to 4.7s for the same 25 rows)
  // because it competes with live traffic. Any constant is therefore a bet on
  // load at the moment someone happens to run this, and losing the bet aborts
  // the run partway. Halving on timeout costs eight lines and makes the script
  // finish unattended instead. Safe to do bluntly because the operation is
  // idempotent: the predicate is re-read every page, so a page that timed out
  // halfway simply yields fewer rows next time round.
  let page = 25;                    // ~2-5s observed, comfortably inside both limits
  let labelled = 0;
  for (;;) {
    const { data, error } = await sb.from('memory_index')
      .select('id').not('embedding', 'is', null).is('embedding_source', null)
      .order('created_at', { ascending: true }).limit(page);
    if (error) throw new Error(`page: ${error.message}`);
    const ids = (data ?? []).map(r => (r as { id: string }).id);
    if (ids.length === 0) break;
    const { error: uErr } = await sb.from('memory_index')
      .update({ embedding_source: TARGET })
      .in('id', ids).is('embedding_source', null);   // predicate repeated: never overwrite a real label
    if (uErr) {
      // Only a size-dependent failure is worth shrinking for. Anything else
      // (auth, permissions, a dropped column) fails identically at page 1, so
      // retrying smaller would just burn through 25 pointless round trips
      // before reporting the same error with a misleading page size attached.
      const sizeBound = /statement timeout|URI too long|canceling statement/i.test(uErr.message);
      if (sizeBound && page > 1) { page = Math.max(1, Math.floor(page / 2)); console.warn(`\n  page too large (${uErr.message}) — retrying at ${page}`); continue; }
      throw new Error(`update: ${uErr.message}`);
    }
    labelled += ids.length;
    process.stdout.write(`\r  labelled ${labelled}/${gap} (page ${page})   `);
  }

  const { count: left } = await sb.from('memory_index')
    .select('id', { count: 'exact', head: true })
    .not('embedding', 'is', null).is('embedding_source', null);
  console.log(`\ndone: ${labelled} labelled '${TARGET}', ${left ?? 0} still unlabelled`);
  console.log(`corpus source config is '${config.embeddings.corpusSource}'`);
}

main().catch(e => { console.error('FATAL', (e as Error).message); process.exit(1); });

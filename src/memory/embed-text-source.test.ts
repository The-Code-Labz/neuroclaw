/**
 * Regression tests for the MEMORY EMBED-TEXT SOURCE defect.
 *
 * THE DEFECT
 * ----------
 * All four store write paths (sqlite insert/update, supabase insert/update)
 * built the embedding input as:
 *
 *     const embedSource = (input.summary ?? input.title ?? '').trim();
 *
 * `??` returns the LEFT operand whenever it is non-nullish, so a row with a
 * summary was embedded from the summary ALONE and its title was discarded.
 * Two silent consequences, both measured on the live corpus 2026-11-19:
 *
 * 1. HAVING A SUMMARY MADE A ROW LESS LIKELY TO BE EMBEDDED AT ALL.
 *    The user-profiler writes title="[domain] AI models", summary="AI models".
 *    embedSource was the 9-char summary, under MEMORY_EMBEDDING_MIN_CHARS (30),
 *    so embedText() returned null and no vector was ever stored. Live counts:
 *      user_model rows        3,195
 *      with an embedding      1,681   (52.6%)
 *      unembedded             1,514
 *    1,454 of the 1,546 null-embedding rows corpus-wide clear 30 chars on
 *    title+summary. They are reachable by keyword only — and `user_model` is
 *    decay-EXEMPT, so they are permanently half-retrievable.
 *
 * 2. RETRIEVAL SCORED A DIFFERENT STRING THAN IT INDEXED.
 *    rerankMemoryPool hands the cross-encoder `${h.title}\n${h.summary}`
 *    (memory-retriever.ts). So the recall stage was blind to the title the
 *    precision stage depended on.
 *
 * EVIDENCE FOR THE FIX (not reasoning — measured)
 * -----------------------------------------------
 * 1,200 newest rows, 8 queries, candidate pools of 50 rescored by the live
 * ms-marco-MiniLM cross-encoder @100.89.249.230:8001, rows kept at logit >= -8
 * (the production RAG_RERANK_MEMORY_MINSCORE):
 *
 *   rule                  rerank-approved rows surfaced
 *   summary ?? title                111   (production)
 *   title + "\n" + summary          123   (111%)
 *
 * The gain is concentrated exactly where the title carries the discriminator:
 *   "what domains does the user work in"     4 -> 16
 *   "how does the memory dedupe budget..."   5 ->  6
 *   "what GPU does Bumblebee have"          31 -> 32
 *   "ssh into bumblebee and check llama..." 32 -> 30   (one loss, -2)
 * And 34 of 1,200 rows cleared the min-chars floor that previously did not.
 *
 * WHY THIS IS NOT A METRIC-SPACE CHANGE
 * -------------------------------------
 * Same model, same 1536 dims. An old summary-only vector and a new
 * title+summary vector are in the SAME space — merely computed over slightly
 * different text. Mixing is degraded, not meaningless, unlike the genuine
 * cross-model hazard documented on canonicalEmbedModel(). A re-embed resolves
 * the residual asymmetry; nothing breaks before one runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { memoryEmbedSource } from './embeddings';

const SRC = (f: string) => readFileSync(join(__dirname, f), 'utf8');

/* ───────────────────────── behaviour: the join rule ───────────────────────── */

test('1. both fields present — title and summary are BOTH embedded', () => {
  const out = memoryEmbedSource('[domain] AI models', 'AI models');
  assert.equal(out, '[domain] AI models\nAI models');
  // The whole point: the title is no longer discarded.
  assert.ok(out.includes('[domain]'), 'title must survive');
  assert.ok(out.includes('AI models'), 'summary must survive');
});

test('2. THE DEFECT — a short summary no longer suppresses the row', () => {
  // Verbatim live row (null embedding, 2026-11-19). Old rule produced the
  // 23-char summary, under MEMORY_EMBEDDING_MIN_CHARS (30), so embedText()
  // returned null and the row was never vectorised.
  const title = '[preference] anime style images only';
  const summary = 'anime style images only';
  const oldRule = (summary ?? title ?? '').trim();
  const newRule = memoryEmbedSource(title, summary);
  assert.ok(oldRule.length < 30, `old rule must be below the floor, got ${oldRule.length}`);
  assert.ok(newRule.length >= 30, `new rule must clear the floor, got ${newRule.length}`);
});

test('2b. HONEST LIMIT — the fix does not rescue every row, and must not pretend to', () => {
  // Also verbatim live ("[domain] AI models" / "AI models"): 18 + 1 + 9 = 28,
  // still under the floor. Measured corpus-wide, title+summary clears 30 for
  // 1,454 of the 1,546 null-embedding rows — the other 92 stay unembedded by
  // DESIGN, because a 28-char stub produces confident cosine nonsense. This
  // test exists so the claim in the header stays "1,454", never "all".
  const out = memoryEmbedSource('[domain] AI models', 'AI models');
  assert.equal(out.length, 28);
  assert.ok(out.length < 30, 'sub-floor rows remain correctly skipped');
});

test('3. summary-only — no leading newline (must equal the bare field)', () => {
  // A stray '\n' prefix would embed a DIFFERENT string than the field it
  // represents, silently changing the vector for every summary-only row.
  assert.equal(memoryEmbedSource(null, 'just a summary'), 'just a summary');
  assert.equal(memoryEmbedSource(undefined, 'just a summary'), 'just a summary');
  assert.equal(memoryEmbedSource('', 'just a summary'), 'just a summary');
});

test('4. title-only — no trailing newline (must equal the bare field)', () => {
  assert.equal(memoryEmbedSource('just a title', null), 'just a title');
  assert.equal(memoryEmbedSource('just a title', undefined), 'just a title');
  assert.equal(memoryEmbedSource('just a title', ''), 'just a title');
  assert.equal(memoryEmbedSource('just a title', '   '), 'just a title');
});

test('5. neither field — empty string, so the caller skips the enqueue', () => {
  // All four call sites guard on `if (embedSource)`, so '' must be returned
  // rather than '\n' — a truthy '\n' would enqueue a job that embeds nothing.
  assert.equal(memoryEmbedSource(null, null), '');
  assert.equal(memoryEmbedSource('', ''), '');
  assert.equal(memoryEmbedSource('  ', '\t\n '), '');
  assert.ok(!memoryEmbedSource(null, null), 'must be falsy so callers skip');
});

test('6. each field is trimmed independently', () => {
  assert.equal(memoryEmbedSource('  padded title  ', '  padded summary  '),
    'padded title\npadded summary');
});

test('7. parity with the cross-encoder input shape', () => {
  // rerankMemoryPool sends `${h.title}\n${h.summary}`. For the both-present
  // case — which is the overwhelming majority of rows — the indexed text and
  // the rescored text must be byte-identical, or recall and precision are
  // judging different documents.
  const title = 'Bumblebee GPU inventory', summary = 'Verified by SSH: GTX 1060 6GB.';
  assert.equal(memoryEmbedSource(title, summary), `${title}\n${summary}`);
});

test('8. order is title-then-summary, not summary-then-title', () => {
  const out = memoryEmbedSource('TTT', 'SSS');
  assert.ok(out.indexOf('TTT') < out.indexOf('SSS'), 'title must come first (rerank parity)');
});

/* ─────────────── source guards: all four write paths are converted ───────── */

test('9. WIRED — sqlite insert + update both use memoryEmbedSource', () => {
  const s = SRC('memory-store-sqlite.ts');
  assert.ok(s.includes("memoryEmbedSource } from './embeddings'")
         || /import \{[^}]*memoryEmbedSource[^}]*\} from '\.\/embeddings'/.test(s),
    'must import the shared helper');
  const calls = s.match(/memoryEmbedSource\(/g) ?? [];
  assert.equal(calls.length, 2, `sqlite has 2 embed sites (insert, update), found ${calls.length}`);
});

test('10. WIRED — supabase insert + update both use memoryEmbedSource', () => {
  const s = SRC('memory-store-supabase.ts');
  assert.ok(/import \{[^}]*memoryEmbedSource[^}]*\} from '\.\/embeddings'/.test(s),
    'must import the shared helper');
  const calls = s.match(/memoryEmbedSource\(/g) ?? [];
  assert.equal(calls.length, 2, `supabase has 2 embed sites (insert, update), found ${calls.length}`);
});

test('11. NO RESIDUAL — the `summary ?? title` embed rule is gone from both stores', () => {
  // The defect itself. A single surviving call site leaves the corpus
  // permanently mixed, and nothing would error.
  for (const f of ['memory-store-sqlite.ts', 'memory-store-supabase.ts']) {
    const s = SRC(f);
    assert.ok(!/const embedSource = \((?:input|row\??)\.summary \?\?/.test(s),
      `${f} still derives embedSource from summary ?? title`);
  }
});

test('12. the title is actually reachable — helper is not a pass-through', () => {
  // Guards against a "fix" that imports the helper but returns summary only.
  // This is the mutation a presence-only test cannot see.
  const out = memoryEmbedSource('UNIQUE_TITLE_TOKEN', 'UNIQUE_SUMMARY_TOKEN');
  assert.ok(out.includes('UNIQUE_TITLE_TOKEN'),
    'helper must not collapse back to the summary');
  assert.notEqual(out, 'UNIQUE_SUMMARY_TOKEN');
  assert.notEqual(out, 'UNIQUE_TITLE_TOKEN');
});

test('13. update paths still re-embed when EITHER field changes', () => {
  // With a title+summary source, a title-only patch invalidates the vector
  // just as much as a summary-only patch. The pre-existing guard already
  // covers both; pin it so a later narrowing to summary-only is caught.
  for (const f of ['memory-store-sqlite.ts', 'memory-store-supabase.ts']) {
    const s = SRC(f);
    assert.ok(s.includes('if (patch.summary === undefined && patch.title === undefined) return;'),
      `${f} must skip re-embed ONLY when neither text field is patched`);
  }
});

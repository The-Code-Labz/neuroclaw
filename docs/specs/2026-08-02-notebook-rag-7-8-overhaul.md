# Notebook RAG 7–8/10 Overhaul

**Owner:** Jibril  
**Status:** implementation plan  
**Goal:** push native notebook RAG from 6/10 to 7–8/10 vs. NotebookLM by implementing every quality lever except the cross-encoder reranker (already live).

## 1. Scope

Implement these seven improvements:

1. Hierarchical chunking + chunk-level metadata
2. Query expansion / HyDE
3. Source-level deduplication + cleanup
4. Citation page numbers
5. Retrieval evaluation harness
6. Source summaries
7. Strict source scoping

The live cross-encoder reranker is out of scope — it already works.

## 2. Non-goals

- New embedding model (still `text-embedding-3-small` / 1536-dim)
- UI/dashboard changes (backend + tools only)
- Multi-tenant access control

## 3. Schema changes

### 3.1 Supabase `neuroclaw_kb.doc_chunks`

Add a nullable `metadata` JSONB column:

```sql
ALTER TABLE neuroclaw_kb.doc_chunks
  ADD COLUMN IF NOT EXISTS metadata JSONB;
```

Shape written by ingestion:

```ts
interface ChunkMetadata {
  headers: string[];      // header chain, e.g. ["# Own the Day", "## Chapter 13"]
  section?: string;       // nearest header text (leaf of chain)
  level?: number;         // markdown header level (1-6)
  page_start?: number;    // estimated PDF page for the chunk start
  page_end?: number;      // estimated PDF page for the chunk end
  position?: number;      // 0..1 normalized position through the doc
}
```

Update RPCs to return `metadata`:
- `doc_chunks_search`
- `doc_chunks_search_notebook`
- `doc_chunks_search_hybrid`
- `doc_chunks_search_notebook_hybrid`

The column is nullable, so old rows without metadata keep working.

### 3.2 Supabase `neuroclaw_kb.doc_notebook_sources`

Add nullable `summary` TEXT:

```sql
ALTER TABLE neuroclaw_kb.doc_notebook_sources
  ADD COLUMN IF NOT EXISTS summary TEXT;
```

Generated once per source after successful embed. Stored denormalized so citations can show it even if the attachment row is pruned.

### 3.3 SQLite `chat_attachments`

Add `parsed_summary TEXT` and `total_pages INTEGER` for cached parse metadata.

### 3.4 SQLite eval tables

```sql
CREATE TABLE IF NOT EXISTS doc_notebook_eval_sets (
  id TEXT PRIMARY KEY,
  notebook_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS doc_notebook_eval_questions (
  id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL,
  question TEXT NOT NULL,
  expected_attachment_id TEXT,          -- optional
  expected_chunk_indices TEXT,          -- JSON array of int
  expected_answer_contains TEXT,        -- semicolon-separated substrings
  notes TEXT
);

CREATE TABLE IF NOT EXISTS doc_notebook_eval_runs (
  id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL,
  config TEXT NOT NULL,                 -- JSON
  ran_at TEXT NOT NULL,
  recall_at_5 REAL,
  mrr REAL,
  mean_score REAL,
  total_questions INTEGER,
  report TEXT
);
```

## 4. Chunker changes

`kb-chunker.ts` gains a new function that returns structured units:

```ts
export interface ChunkUnit {
  content: string;
  metadata: ChunkMetadata;
}

export function chunkMarkdownV3(md: string, options?: ChunkOptions): ChunkUnit[];
```

Rules:
- Preserve the header chain in every chunk's `headers`.
- Never split a sentence.
- Keep paragraph groups together when they fit.
- Estimate `page_start` / `page_end` from:
  - explicit page markers in markdown if present (`<!-- page N -->`, `\f`, `----- Page N -----`)
  - else linear interpolation using `totalPages` from the parser stats
- `position` = chunk_index / total_chunks.

`chunkMarkdownV2` stays unchanged for backward compatibility; `doc-rag` switches to V3 when `RAG_CHUNK_V3_ENABLED=true` (requires `DOC_NOTEBOOKS_V2_ENABLED=true`).

## 5. Ingestion changes

`doc-rag.chunkAndEmbedDocument()`:
- Use V3 chunker when enabled.
- Store `metadata` JSONB per row.
- Maintain idempotency: compare existing row count to new chunk count; on mismatch, delete + re-insert.
- After successful embed, trigger source-summary generation (fire-and-forget, async-safe).

`doc-notebooks.addNotebookSource()`:
- Persist `total_pages` and `parsed_summary` on the attachment row when available.
- Write `summary` into `doc_notebook_sources` after embed.

Async worker (`notebook-ingest-worker.ts`):
- Generate summary during the `summarizing` stage.
- Update job progress accordingly.

## 6. Retrieval changes

### 6.1 Metadata in hits

```ts
export interface DocSearchHit {
  attachmentId: string;
  chunkIndex: number;
  content: string;
  tokenCount: number;
  score: number;
  vecScore?: number;
  metadata?: ChunkMetadata;
}
```

### 6.2 HyDE

New env: `RAG_HYDE_ENABLED=true`.

Flow:
1. For the original query `q`, ask the LLM to generate a 2–3 sentence hypothetical answer that *would* appear in the source documents.
2. Embed both `q` and the hypothetical answer.
3. Final query vector = `normalize(α * q_vector + (1-α) * hyde_vector)` with `α = 0.7`.
4. Run retrieval with the blended vector.

Gated: only when `RAG_HYDE_ENABLED=true` and query looks ambiguous/short (heuristic: < 12 words or contains "what/why/how"). Never blocks the simple path.

### 6.3 Source deduplication

When a notebook contains multiple formats of the same content (e.g. PDF + markdown of the same book):
- `doc_notebook_sources.source_hash` identifies the content group.
- During retrieval, after rerank/floor, collapse hits by `source_hash`, keeping only the highest-scoring hit per group.
- This prevents double-retrieval of the same passage.

### 6.4 Strict source scoping

After initial retrieval + rerank:
1. Compute per-source max cosine score.
2. Drop any source whose max score is below `NOTEBOOK_SOURCE_MIN_SCORE` (default 0.25, env override).
3. Re-run diversity cap on the remaining hits.

This filters out sources like the irrelevant *Building a Second Brain* chunk that leaked into the Chapter 13 query.

## 7. Ask changes

`doc-notebooks.askNotebook()`:
- Accept optional `hyde`, `min_source_score` overrides.
- Inject source summaries at the top of the context block:
  ```
  Source summaries:
  - "Own the Day, Own Your Life" (PDF): one-paragraph overview...
  - "Building a Second Brain" (PDF): one-paragraph overview...
  ```
- Build cited context block with section/page metadata:
  ```
  [Excerpt 1 | Source: "Own the Day..." | Section: "Chapter 13 — More, Better Sex" | p. 187 | chunk: 42 | score: 0.58]
  <content>
  ```
- Citations array includes `section` and `pages`.

## 8. Citation page numbers

Priority:
1. Use explicit page markers in markdown if docuflow inserted them.
2. Else use `total_pages` from parse stats + chunk position to estimate.
3. Else omit page numbers rather than guess wildly.

Page numbers are best-effort; the UI/tool returns them as `pages: "187–189"` or `null`.

## 9. Eval harness

New tool: `notebook_eval_run`.

Input:
- `notebook_id`
- `eval_set_id` or `questions` (inline array)
- `top_k` (default 5)
- `hyde` / `min_source_score` overrides

Process:
1. For each question, run `searchNotebook`.
2. Measure:
   - **Recall@K**: did any retrieved chunk belong to `expected_attachment_id` / `expected_chunk_indices`?
   - **MRR**: rank of the first correct chunk (1 / rank).
3. Persist run + return report.

New tools:
- `notebook_eval_create_set`
- `notebook_eval_add_question`
- `notebook_eval_list_sets`
- `notebook_eval_get_run`

## 10. Flags / env

| Env | Default | Meaning |
|---|---|---|
| `RAG_CHUNK_V3_ENABLED` | `false` | Use hierarchical metadata chunker |
| `RAG_HYDE_ENABLED` | `false` | Hypothetical answer embedding |
| `RAG_HYDE_ALPHA` | `0.7` | Blend weight for original query vector |
| `NOTEBOOK_SOURCE_MIN_SCORE` | `0.25` | Per-source relevance floor |
| `NOTEBOOK_SUMMARY_ENABLED` | `true` | Auto-generate source summaries |
| `NOTEBOOK_EVAL_ENABLED` | `true` | Expose eval tools |

All features are gated; default off for chunking/HyDE so existing behavior is unchanged until explicitly enabled.

## 11. Migration files

- `docs/specs/migrations/2026-08-02-doc-chunks-metadata.sql`
- `docs/specs/migrations/2026-08-02-doc-notebook-sources-summary.sql`
- `docs/specs/migrations/2026-08-02-chat-attachments-summary-pages.sql`

## 12. Success metrics

After enablement + re-ingest of the `test` notebook:
- Chapter 1 query returns the full Morning Mineral Cocktail prescription.
- Chapter 13 query returns no *Building a Second Brain* chunks.
- Eval harness on 20 questions shows Recall@5 ≥ 0.75 and MRR ≥ 0.65.

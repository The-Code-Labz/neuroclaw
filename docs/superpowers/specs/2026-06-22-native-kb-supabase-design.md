# Native Supabase Knowledge Base — Archon RAG replacement

**Date:** 2026-06-22
**Status:** Design approved, pending spec review
**Branch:** `agent/native-kb-supabase`
**Supersedes:** the **knowledge-base portion** of `.planning/phases/001-supabase-memory-rag/001-SPEC.md` (2026-06-04, never implemented). The memory-migration portion of 001 is explicitly **deferred** (see Relationship to 001 below).

## Problem

Task management has already split from Archon (tasks route to SQLite via
`archon-task-bridge.ts`). The remaining reason NeuroClaw still depends on Archon
is its **RAG knowledge base**: crawled documentation sources, chunked pages, code
examples, and the `rag_search_knowledge_base` / `rag_search_code_examples` /
`rag_get_available_sources` MCP tools.

We want to make that knowledge base **native to NeuroClaw**, backed by Supabase
pgvector, grown by our **existing crawl4ai sidecar**, and seeded with the data
Archon has already crawled — so Archon can be **fully decommissioned**.

## Key finding that shapes this design

NeuroClaw **already has a working hybrid RAG engine** — `memory_index` (SQLite)
with real OpenAI/VoidAI embeddings (`text-embedding-3-small`, 1536-dim) + cosine
similarity blended with an FTS5 lexical pass (`src/memory/`). The retrieval
machinery Archon's RAG provides already exists — it's just pointed at
conversation memories, not crawled docs. This work adds a **document/source KB
layer** plus a **crawl→chunk→embed→index pipeline**, and reuses the existing
embeddings infrastructure.

## Decisions (locked)

| Decision | Choice | Rationale |
|---|---|---|
| Datastore | **Supabase pgvector**, in Archon's existing Supabase project | One Supabase; lets us import Archon's data server-side; gives real ANN search. |
| KB tables | **Fresh `kb_sources` / `kb_pages` / `kb_code_examples`** (we own the schema) | Clean schema we control with HNSW + hybrid search; per 001 spec design. |
| Existing crawl data | **One-time `INSERT…SELECT` import** `archon_* → kb_*` | Keep everything Archon already crawled; embeddings are same model/dims, so vectors copy directly. No re-crawl, no re-embed cost. |
| Memory system | **`memory_index` stays SQLite, untouched** | Conversation memory is a separate concern; migrating 17k irreplaceable rows is out of scope and higher-risk. |
| Connection | **`@supabase/supabase-js` + our own `match_*` RPCs** | pgvector `<=>` + HNSW via RPC; service-role key. |
| Ingestion | **crawl4ai sidecar (port 7105) → chunk → embed → `kb_pages`**, async embed via existing **`job_queue`** | Reuse the working job queue; do NOT take on Inngest Phase 2 (blocked + out of scope). |
| Capabilities | doc search + code-example search + list sources + crawl-ingest + raw-text-ingest | User selected "all of the above." |
| Cutover | **Full decommission** of Archon after verification | User goal: "don't need Archon." |

## Relationship to 001 spec

`.planning/phases/001-supabase-memory-rag/001-SPEC.md` bundled two things: (a) a
full memory migration SQLite→Supabase, and (b) a KB layer. It was never built.

- **This spec implements (b)** — the KB layer — adopting 001's fresh-table design
  (`kb_sources`/`kb_pages`/`kb_code_examples`, HNSW `m=16, ef_construction=64`,
  tsvector hybrid search, `≤500-token` chunks).
- **This spec defers (a)** — the memory migration. `memory_index` stays SQLite.
  001 remains on record as the future home for that work if ever wanted.
- **Divergence from 001's KB plan:** 001 drove the pipeline through new Inngest v4
  functions (`kb_crawl`/`kb_embed`). This spec instead uses the **existing
  `job_queue`** for async embedding, because Inngest Phase 2 is a separate,
  currently-blocked undertaking. Tool names follow 001 (`crawl_and_index`,
  `search_knowledge_base`, `index_content`) plus two additions for parity with
  Archon (`search_code_examples`, `list_knowledge_sources`).

## Architecture

### Boundaries
Two cleanly separated systems after this work:

- **`memory_index` (SQLite)** — unchanged. Conversation/episodic memory.
- **Knowledge Base (Supabase, NEW)** — document/source RAG. NeuroClaw reads **and**
  grows it. New code lives in `src/kb/`, mirroring `src/memory/`.

### Supabase schema (new tables, in Archon's existing project)

- **`kb_sources`** — source metadata: `source_id` (PK, e.g. domain/label),
  `title`, `summary`, `total_words`, `created_at`, `updated_at`.
- **`kb_pages`** — chunked content: `id`, `source_id` (FK → `kb_sources`,
  ON DELETE CASCADE), `url`, `chunk_number`, `content`, `metadata` (jsonb),
  `embedding vector(1536)`, `content_search_vector tsvector`;
  `UNIQUE(url, chunk_number)`; HNSW index
  `USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`;
  GIN index on `content_search_vector`.
- **`kb_code_examples`** — `id`, `source_id` (FK), `url`, `chunk_number`, `content`
  (code), `summary`, `metadata`, `embedding vector(1536)`; same unique + HNSW.
- **RPCs:** `match_pages(query_embedding, match_count, filter_source)` and
  `match_code_examples(...)` — pgvector cosine + optional source filter; hybrid
  variant blends `content_search_vector` rank when a text query is provided.

### Components

| Unit | Purpose | Depends on |
|---|---|---|
| `src/db/supabase.ts` | Lazy `@supabase/supabase-js` client (service-role key). **No module-scope construction** (dotenv ordering — same rule as `openai-client.ts`). | config |
| `src/kb/kb-embeddings.ts` | Thin wrapper over `src/memory/embeddings.ts`, pinned to `text-embedding-3-small` (1536) so KB vectors match imported Archon vectors. | embeddings, config |
| `src/kb/kb-chunker.ts` | Header/size-aware chunking, ≤500 tokens (~2,000 chars) per chunk. | — |
| `src/kb/kb-search.ts` | `searchKnowledgeBase()`, `searchCodeExamples()`, `listSources()` via `.rpc()`. | supabase, kb-embeddings |
| `src/kb/kb-ingest.ts` | `ingestKbContent(text, sourceId, url, chunkNumber)` (shared) + `crawlAndIndex(url, opts)` (crawl4ai → chunk → ingest). Async embed enqueued on `job_queue`. | supabase, chunker, kb-embeddings, crawl4ai sidecar, job_queue |
| `src/tools/` entries + adapters | Register `search_knowledge_base`, `search_code_examples`, `list_knowledge_sources`, `crawl_and_index`, `index_content` in the unified registry → both planes (OpenAI Agents SDK + Claude SDK). | registry |
| Config getters (`src/config.ts`) | `KB_ENABLED`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `KB_EMBEDDING_MODEL`, chunk size, crawl4ai endpoint. Getter-based (live `process.env`). | — |
| `scripts/migrate-archon-kb.ts` | One-time `INSERT…SELECT` import `archon_* → kb_*` with pre/post count verification. | supabase |
| Job type extension (`db.ts`) | Add `'kb_embed'` to the `JobType` union + worker handler that embeds a `kb_pages`/`kb_code_examples` row and writes its vector. | job_queue |

### Data flow

**Search:** agent calls `search_knowledge_base(query, source?)` → `kb-embeddings`
embeds the query → `.rpc('match_pages', …)` → ranked chunks with source
attribution returned as the tool result.

**Ingest (crawl):** `crawl_and_index(url, {deep?})` → crawl4ai sidecar
(`crawl_page`/`deep_crawl`, port 7105) → markdown → `kb-chunker` (≤500 tok) →
`ingestKbContent` upserts `kb_sources` + inserts `kb_pages` rows (content first,
`embedding` null) → enqueues one `kb_embed` job per chunk → worker embeds and
writes the vector. Searchable once embedded.

**Ingest (raw text):** `index_content(text, label, url?)` → `ingestKbContent`
directly (no crawl job). Same embed-via-job path.

## De-risking move (first implementation task)

Before writing KB code, **introspect Archon's live Supabase**:
- Dump DDL of `archon_sources`, `archon_crawled_pages`, `archon_code_examples`
  (for the import column mapping).
- Confirm Archon's stored embedding model is `text-embedding-3-small`/1536 (from
  its `archon_settings`/credentials table). If it differs, the import is invalid —
  STOP and reconcile before importing.
- Capture `SUPABASE_URL` / `SUPABASE_SERVICE_KEY` from Archon's deployment
  (`/home/lina/templates/Archon/compose/.env` or the live container env) into
  NeuroClaw's `.env`.

Write findings to `docs/superpowers/specs/2026-06-22-archon-supabase-schema.md`.
The import maps verified reality, not recollection.

## Error handling

- **Fail-soft tools:** KB tools return empty results + an error note, never throw —
  a Supabase outage can't crash an agent turn (mirrors memory-system behavior).
- **Embedding-model guard:** boot/first-call check that `KB_EMBEDDING_MODEL` matches
  the model used for imported rows; loud warning on mismatch (incomparable vectors).
- **Lazy client:** never construct the Supabase client at module scope.
- **Crawl failures:** `crawl_and_index` reports per-URL failures without aborting a
  multi-page deep crawl; partial ingestion is allowed and reported.
- **Import safety:** `migrate-archon-kb.ts` verifies post-import `COUNT(*)` equals
  source `COUNT(*)` per table; it does not delete or alter `archon_*` tables.

## Cutover (full decommission)

1. Build KB tables + RPCs; run `migrate-archon-kb.ts`; verify counts.
2. Build + verify native KB tools against the imported data.
3. Remove the `archon` MCP server registration from the MCP registry.
4. Drop Archon RAG references from Alfred's system prompt and `CLAUDE.md`; point
   agents at the new tools.
5. Keep `archon-task-bridge.ts` (tasks already route to SQLite; independent).
6. Shut down the Archon container. `archon_*` tables can be dropped later once the
   import is confirmed stable (kept intact through cutover as a rollback anchor).

## Testing

`npx tsc --noEmit` is the primary gate. Plus a smoke script:
- `migrate-archon-kb.ts` import counts match source counts.
- `list_knowledge_sources` returns the imported Archon sources.
- `search_knowledge_base` returns hits on known imported content.
- `search_code_examples` returns hits if `kb_code_examples` is populated.
- `crawl_and_index` ingests a small page that becomes searchable.
- `index_content` produces a `kb_pages` row with no crawl job, embedded via `kb_embed`.

E2E verification after a server restart (matches existing project pattern).

## Out of scope (YAGNI)

- Migrating `memory_index` / graph tables to Supabase (deferred; see 001).
- Inngest Phase 2 functions (use the existing `job_queue` instead).
- Re-crawling Archon's existing sources (imported as-is).
- A dashboard UI for the KB (agents use tools; UI is a later phase).
- Contextual-embedding / reranking beyond the `match_*` RPCs.
- Per-agent or per-session KB scoping — KB is global.

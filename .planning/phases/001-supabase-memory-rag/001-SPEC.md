# Phase 1: Supabase Memory Migration + Knowledge Base RAG — Specification

**Created:** 2026-06-04
**Ambiguity score:** 0.175 (gate: ≤ 0.20)
**Requirements:** 12 locked

## Goal

Migrate NeuroClaw's 17k+ agent memories from SQLite Float32 BLOBs to Supabase pgvector, and build a persistent knowledge base RAG layer so agents can crawl, index, and retrieve external content — all backed by Supabase and driven by Inngest Phase 2 real functions.

## Background

NeuroClaw stores agent memories in `memory_index` (SQLite), with embeddings as 6 KB Float32 BLOB columns. Vector search is O(n) with a hard cap of 400 rows sampled by recency/salience — meaning semantically relevant but older memories are already invisible at 17k rows. At the current growth rate of ~332 memories/day the system hits the acknowledged 50k scaling wall in ~99 days.

Beyond the scaling problem, two structural issues compound it: the dream cycle dedup only covers the top 1,000 rows (leaving 16k+ memories outside the dedup window), and the prune threshold (importance < 0.4 AND salience < 0.2) almost never fires given the average importance of 0.72+ across all memory types. The corpus only grows.

Additionally, `audio_cache` (525 MB, 61% of the entire DB) has no TTL sweep and will blow up the database before the memory scaling does.

No knowledge base layer exists. Agents have no way to permanently index crawled web pages, PDFs, documents, or search results — that knowledge exists only in context windows and is lost when sessions end.

Inngest Phase 1 (event stubs) is complete. All Inngest functions are stubs that log events and do nothing. Phase 2 — replacing stubs with real execution logic — has not been written.

## Requirements

1. **Supabase memory schema**: Supabase contains a `memory_index` table with full pgvector support replacing the SQLite equivalent.
   - Current: `memory_index` lives in SQLite with embeddings as Float32 BLOBs; no vector index; in-process cosine search
   - Target: `memory_index` in Supabase with `embedding vector(1536)`, HNSW index (`lists=100`), `content_search_vector tsvector`, all original metadata columns preserved; pgvector extension enabled
   - Acceptance: `SELECT COUNT(*) FROM memory_index` in Supabase returns the correct row count post-migration; `SELECT * FROM match_memories($1, 10, 0.3)` RPC executes without error and returns ranked results

2. **One-time memory migration**: All 17k+ SQLite memories migrated to Supabase with no data loss.
   - Current: 17,087 memories in SQLite `memory_index`; once SQLite is deleted they cannot be regenerated
   - Target: CLI script `npm run migrate:memories` reads all SQLite rows in batches, upserts to Supabase, then prints a verification report (pre/post counts + 10 random spot-checked rows); SQLite table is only dropped after verification passes
   - Acceptance: Post-migration Supabase `COUNT(*)` exactly equals pre-migration SQLite `COUNT(*)`; 10 randomly sampled rows have matching `title`, `type`, `content`, and non-null `embedding`; script exits non-zero and does NOT drop SQLite table if counts differ

3. **Memory service on Supabase**: All memory CRUD (`indexMemory`, `getMemory`, `updateMemory`, `deleteMemory`, `searchMemoryIndex`) reads and writes Supabase, not SQLite.
   - Current: `memory-service.ts` + `db.ts` issue all memory queries against SQLite; `memory-retriever.ts` loads top-400 rows into JS for cosine scoring
   - Target: All memory reads/writes use the Supabase client; `memory-retriever.ts` calls `match_memories` RPC (Supabase-side pgvector `<=>` operator + HNSW) with no row cap; FTS fallback uses Supabase `to_tsquery`
   - Acceptance: After migration, writing a memory via a chat turn causes a new row in Supabase `memory_index` (not SQLite); `search_memory("test query")` returns results without a 400-row cap; latency ≤ 500 ms for a search against the full 17k+ corpus

4. **SQLite memory_index removed**: The SQLite `memory_index` table, FTS5 virtual table, and all Float32 BLOB serialization code are deleted.
   - Current: `memory_index` and `memory_index_fts` tables in SQLite schema; `packVector`, `unpackVector`, `cosine` functions in `src/memory/embeddings.ts`; `memory_entities` and `memory_relationships` also in SQLite
   - Target: `memory_index`, `memory_index_fts`, `memory_entities`, `memory_relationships` removed from SQLite schema in `db.ts`; `packVector`, `unpackVector`, `cosine` functions deleted; no import of those functions anywhere in `src/`
   - Acceptance: `grep -r "packVector\|unpackVector\|memory_index_fts" src/` returns zero results; SQLite `.tables` shows no `memory_index` or `memory_index_fts`

5. **Inngest Phase 2 — memory_extract + embedding_generate**: Real Inngest functions replace the stubs for memory extraction and embedding generation.
   - Current: `memoryExtractFn` and `embeddingGenerateFn` in `inngest-functions.ts` are stubs that log the event and return `{ stub: true }`
   - Target: `memoryExtractFn` runs the full memory pipeline (same logic as `job-worker.ts` `memory_extract` case) on `memory/extract.requested`; `embeddingGenerateFn` calls `embedText()`, upserts the vector to Supabase on `embedding/generate.requested`; both retry up to 3 times on transient failure via Inngest's built-in retry
   - Acceptance: After a chat turn, the Inngest dashboard shows `neuroclaw/memory-extract` and `neuroclaw/embedding-generate` as completed (not stub); the resulting memory row appears in Supabase with a non-null embedding vector; job_queue still receives events (dual-write) but the Inngest path is the authoritative execution path

6. **Knowledge base Supabase schema**: Three tables (`kb_sources`, `kb_pages`, `kb_code_examples`) exist in Supabase with pgvector + hybrid search support.
   - Current: No knowledge base tables exist anywhere
   - Target: `kb_sources` (source metadata), `kb_pages` (chunked content + `embedding vector(1536)` + `content_search_vector tsvector`), `kb_code_examples` (extracted code chunks + summaries + embedding); HNSW indexes on embedding columns; cascading deletes from source → pages; `UNIQUE(url, chunk_number)` on pages
   - Acceptance: Tables exist in Supabase; `INSERT INTO kb_sources` + child `INSERT INTO kb_pages` succeeds; `DELETE FROM kb_sources` cascades to kb_pages; `UNIQUE(url, chunk_number)` violation is rejected; `match_pages` RPC executes and returns ranked results

7. **Knowledge base indexing pipeline**: Agents can index any content (web URL, PDF output, raw text, search results) into `kb_pages` via a shared pipeline.
   - Current: No indexing pipeline exists; crawled/parsed content lives only in context windows
   - Target: A shared `ingestKbContent(text, sourceId, url, chunkNumber)` internal function handles chunk → embed → upsert to Supabase; called by four entry points: crawl4ai web crawler, PDF/document parser post-processing, raw text input, external search result storage
   - Acceptance: Calling `ingestKbContent` with test content produces a row in `kb_pages` with non-null `content`; after `kb_embed` Inngest job fires, the same row has a non-null `embedding` vector

8. **Inngest Phase 2 — kb_crawl + kb_embed**: Two new Inngest job types handle async crawling and embedding for the knowledge base.
   - Current: No `kb_crawl` or `kb_embed` job types exist in `job_queue` or `inngest-functions.ts`
   - Target: `kb_crawl` event (`kb/crawl.requested`): crawl4ai fetches the URL, extracts text, chunks into ≤500-token pieces, upserts each chunk to `kb_pages` (no embedding yet), enqueues one `kb_embed` Inngest event per chunk. `kb_embed` event (`kb/embed.requested`): calls `embedText(chunk)`, upserts vector to `kb_pages.embedding`; retries up to 3 times on embedding failure
   - Acceptance: Calling `crawl_and_index("https://example.com")` causes a `kb_crawl` event in Inngest dashboard; after completion, `kb_pages` rows exist for that URL; `kb_embed` events fire for each chunk; all chunks have non-null embedding vectors within 60 seconds

9. **New agent tools — crawl_and_index, search_knowledge_base, index_content**: Three tools registered in the tool registry and available to all agents.
   - Current: No knowledge base tools exist in `src/tools/`
   - Target: `crawl_and_index(url: string, label?: string)` enqueues a `kb_crawl` Inngest event and returns the `source_id`; `search_knowledge_base(query: string, limit?: number)` calls Supabase `match_pages` RPC and returns ranked text chunks with source metadata; `index_content(text: string, label: string, source_url?: string)` indexes raw text directly without crawling
   - Acceptance: All three tools appear in `buildOpenAiTools(ctx)`; `search_knowledge_base("supabase pgvector")` returns relevant chunks after a relevant URL has been crawled and embedded; `index_content` produces a kb_pages row without a crawl job

10. **audio_cache TTL sweep**: A nightly maintenance job deletes audio blobs older than a configurable TTL.
    - Current: `audio_cache` table is 525 MB with no deletion logic; no TTL sweep in any maintenance job
    - Target: Nightly maintenance job (Inngest or `cleanup.ts`) deletes `audio_cache` rows where `created_at < NOW() - INTERVAL '${AUDIO_CACHE_TTL_DAYS} days'`; `AUDIO_CACHE_TTL_DAYS` env var with default 7
    - Acceptance: Running the maintenance job with `AUDIO_CACHE_TTL_DAYS=0` empties `audio_cache`; `ls -lh neuroclaw.db` shows DB size reduction; cron or Inngest schedule fires it nightly

11. **Dream cycle dedup + prune on Supabase**: Dream cycle deduplication covers all memories (not just top 1,000), and pruning fires meaningfully.
    - Current: `listMemoryIndex({ limit: 1000 })` means only the most recent 1,000 rows are deduped; prune threshold `importance < 0.4 AND salience < 0.2` matches almost nothing (avg importance 0.72)
    - Target: Dream cycle dedup queries Supabase directly with no row cap (Supabase handles pagination); prune threshold relaxed to `importance < 0.55 OR salience < 0.35 AND created_at < NOW() - INTERVAL '14 days'`
    - Acceptance: After a dream cycle run, the Inngest/job log shows dedup comparisons against more than 1,000 rows; at least one prune DELETE is executed against the current 17k corpus

12. **Memory graph tables on Supabase**: `memory_entities` and `memory_relationships` migrated to Supabase alongside `memory_index`.
    - Current: `memory_entities` (46,452 rows) and `memory_relationships` (9,818 rows) in SQLite; foreign-keyed to `memory_index.id`
    - Target: Both tables created in Supabase with the same schema + foreign key to Supabase `memory_index.id`; existing rows migrated as part of the one-time migration script; SQLite tables dropped after verification
    - Acceptance: Post-migration Supabase counts for `memory_entities` and `memory_relationships` match pre-migration SQLite counts; a new chat turn that produces graph entities creates rows in Supabase (not SQLite)

## Boundaries

**In scope:**
- Supabase direct client (`src/db/supabase.ts`) + connection config (`SUPABASE_URL`, `SUPABASE_SERVICE_KEY`)
- Supabase schema: `memory_index`, `memory_entities`, `memory_relationships` (migrated), `kb_sources`, `kb_pages`, `kb_code_examples` (new)
- HNSW vector indexes + tsvector hybrid search on all embedding tables
- One-time migration CLI script (`npm run migrate:memories`) with verification gate before SQLite drop
- Rewrite of `memory-service.ts`, `memory-retriever.ts`, `memory-pipeline.ts` to use Supabase
- Removal of SQLite `memory_index` table, FTS5 virtual table, Float32 BLOB serialization code
- Inngest Phase 2 real functions: `memory_extract`, `embedding_generate`, `kb_crawl`, `kb_embed`
- New agent tools: `crawl_and_index`, `search_knowledge_base`, `index_content`
- Knowledge base indexing from four sources: web crawl (crawl4ai), PDF parser output, raw text, search results
- `audio_cache` TTL sweep (nightly, `AUDIO_CACHE_TTL_DAYS` env var)
- Dream cycle dedup expanded to full corpus (no 1,000-row cap); prune threshold relaxed

**Out of scope:**
- NeuroVault MCP — stays as-is; this phase does not replace or modify the NeuroVault vault system
- Dashboard UI for knowledge base browsing/management — agents get tools; no new UI this phase
- Migrating hive_mind, audit_logs, analytics_events, or any other operational tables to Supabase — only memory and knowledge base tables move
- Per-agent or per-session knowledge base scoping — KB is global; all agents share `kb_pages`
- Inngest Phase 2 for `background_agent`, `agent_task`, `tts_synthesize`, `workflow_run`, `dream_cycle`, `maintenance`, `cron_run` — only the memory and KB job types are completed this phase
- Incremental crawling / sitemap-aware re-crawl scheduling — `crawl_and_index` does a full crawl per call; delta crawling is a future feature
- Knowledge base UI (search, source management, browse by source) — future phase

## Constraints

- **Zero memory loss**: The migration script MUST verify Supabase COUNT equals SQLite COUNT before dropping the SQLite table. If counts differ, the script exits non-zero and leaves SQLite intact. There is no recovery path for lost memories.
- **Supabase as a hard dependency**: After this phase, memory reads/writes require Supabase. Agents that cannot reach Supabase cannot remember or search. This is an accepted tradeoff — NeuroClaw already depends on external services (OpenRouter, VoidAI, NeuroVault). Implement a clear error message when Supabase is unreachable rather than silent failure.
- **Embedding model consistency**: All new embeddings use `text-embedding-3-small` (1536 dimensions), matching the 17k migrated memories. Do not change the embedding model in this phase — dimension mismatch corrupts similarity search.
- **Inngest dual-write during transition**: `job_queue` dual-write stays active during Phase 2 rollout. Inngest is the authoritative execution path; job_queue is the fallback. Both run the same logic — do not remove job_queue execution until Phase 3.
- **Chunk size**: kb_pages chunks must be ≤ 500 tokens (approximately 2,000 characters). Oversized chunks degrade retrieval precision.
- **Crawl4ai availability**: `crawl_and_index` requires crawl4ai to be running. If unavailable, the tool returns an error message — it does not fall back to a plain HTTP fetch.

## Acceptance Criteria

- [ ] `npm run migrate:memories` completes and Supabase `memory_index` COUNT equals pre-migration SQLite COUNT
- [ ] 10 randomly sampled migrated memories have matching title, type, and non-null embedding vector in Supabase
- [ ] SQLite `memory_index` table does not exist after migration (verified by `.tables` query)
- [ ] `grep -r "packVector\|unpackVector" src/` returns zero results
- [ ] After a chat turn, a new memory row appears in Supabase `memory_index` (not SQLite)
- [ ] `search_memory("test query")` returns results with no 400-row cap error in logs; p95 latency ≤ 500 ms
- [ ] Inngest dashboard shows `neuroclaw/memory-extract` and `neuroclaw/embedding-generate` as completed (not stub) after a chat turn
- [ ] `kb_sources`, `kb_pages`, `kb_code_examples` tables exist in Supabase with HNSW indexes
- [ ] `crawl_and_index("https://example.com")` produces `kb_pages` rows in Supabase with non-null embeddings within 60 seconds
- [ ] `search_knowledge_base("relevant query")` returns chunks from a previously crawled URL
- [ ] `index_content("test text", "manual")` produces a `kb_pages` row without a crawl job
- [ ] Running audio_cache TTL maintenance job with TTL=0 empties the `audio_cache` table
- [ ] Dream cycle dedup log shows more than 1,000 rows compared (not capped at 1,000)
- [ ] At least one memory row is deleted by the prune step against the current corpus

## Ambiguity Report

| Dimension           | Score | Min  | Status | Notes                                                          |
|---------------------|-------|------|--------|----------------------------------------------------------------|
| Goal Clarity        | 0.88  | 0.75 | ✓      | One phase: migration + KB + Inngest Phase 2                   |
| Boundary Clarity    | 0.82  | 0.70 | ✓      | NeuroVault stays, no UI, no other table migrations            |
| Constraint Clarity  | 0.78  | 0.65 | ✓      | Zero-loss migration, hard dependency accepted, 1536 dims fixed |
| Acceptance Criteria | 0.78  | 0.70 | ✓      | 14 pass/fail checkboxes, migration safety is the top priority |
| **Ambiguity**       | 0.175 | ≤0.20| ✓      | Gate passed after round 4                                     |

## Interview Log

| Round | Perspective      | Question summary                               | Decision locked                                                                 |
|-------|------------------|------------------------------------------------|---------------------------------------------------------------------------------|
| 1     | Researcher       | One phase or two?                              | One phase — shared Supabase client setup makes split wasteful                  |
| 1     | Researcher       | What happens to SQLite memory_index?           | Delete it entirely after migration — clean break, no dual-source complexity     |
| 1     | Researcher       | Does this include Inngest Phase 2?             | Yes — KB pipeline needs kb_crawl/kb_embed anyway                                |
| 2     | Simplifier       | Which memory fixes are in scope?               | All four: audio_cache TTL, dedup window, prune threshold, 400-row cap removal  |
| 2     | Simplifier       | Which KB source types?                         | All four: web crawl, PDF parser, raw text, search results — same pipeline       |
| 3     | Boundary Keeper  | Migration strategy?                            | One-time script with verification gate — no dual-write complexity               |
| 3     | Boundary Keeper  | What is explicitly out of scope?               | NeuroVault replacement, dashboard UI, other table migrations, per-agent KB      |
| 4     | Failure Analyst  | What makes this rejected as "not done"?        | Agents unable to remember/search, or any memories lost during migration         |
| 4     | Failure Analyst  | Biggest risk?                                  | Migration data loss — memories cannot be regenerated; verification gate is critical |

---

*Phase: 001-supabase-memory-rag*
*Spec created: 2026-06-04*
*Next step: /gsd-discuss-phase — implementation decisions (Supabase client pattern, migration batching, crawl4ai integration, pgvector RPC design)*

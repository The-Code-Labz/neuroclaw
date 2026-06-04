# Phase 1: Supabase Memory Migration + Knowledge Base RAG — Specification

**Created:** 2026-06-04
**Revised:** 2026-06-04 (review corrections applied — 3 bugs, 5 design gaps, 2 blockers, 2 advisories)
**Ambiguity score:** 0.175 (gate: ≤ 0.20)
**Requirements:** 12 locked

## Goal

Migrate NeuroClaw's 17k+ agent memories from SQLite Float32 BLOBs to Supabase pgvector, and build a persistent knowledge base RAG layer so agents can crawl, index, and retrieve external content — all backed by Supabase and driven by Inngest Phase 2 real functions.

## Background

NeuroClaw stores agent memories in `memory_index` (SQLite), with embeddings as 6 KB Float32 BLOB columns. Vector search is O(n) with a hard cap of 400 rows sampled by recency/salience — meaning semantically relevant but older memories are already invisible at 17k rows. At the current growth rate of ~332 memories/day the system hits the acknowledged 50k scaling wall in ~99 days.

Beyond the scaling problem, two structural issues compound it: the dream cycle dedup calls `listMemoryIndex({ limit: 1000 })` in two places (transform and dedupe steps), leaving 16k+ memories outside both windows; and the prune threshold (`importance < 0.4 AND salience < 0.2`) almost never fires given the average importance of 0.72+ across all memory types. The corpus only grows.

Additionally, `audio_cache` (525 MB, 61% of the entire DB) has a `pruneAudioCache(maxAgeDays, minHits)` function that exists but is hardcoded to `pruneAudioCache(30, 1)` in the maintenance job — the TTL is not configurable and the `minHits = 1` guard preserves frequently-played entries regardless of age.

No knowledge base layer exists. Agents have no way to permanently index crawled web pages, PDFs, documents, or search results — that knowledge lives only in context windows and is lost when sessions end.

Inngest Phase 1 (event stubs) is complete. All Inngest functions are stubs. Phase 2 — replacing stubs with real execution logic — has not been written. The codebase is on **Inngest v4** (`^4.5.0`); all new functions must use the v4 `createFunction(options, handler)` form with `triggers: [...]` inside options, not the v3 two-argument form.

`@supabase/supabase-js` is not installed and `config.ts` has no Supabase section. Both are prerequisites before any implementation begins.

## Pre-Implementation Prerequisites

These must be completed before any requirement work begins:

1. `npm install @supabase/supabase-js` — package does not exist in `package.json`
2. Add `supabase` section to `config.ts` with getter properties for `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`
3. Create `src/db/supabase.ts` exporting the configured Supabase client
4. Extend `JobType` union in `db.ts` to include `'kb_crawl' | 'kb_embed'` — passing these to `enqueueJob` is currently a TypeScript compile error
5. Add `kb_crawl: 'kb/crawl.requested'` and `kb_embed: 'kb/embed.requested'` entries to `JOB_TYPE_TO_EVENT` in `inngest-functions.ts`

## Requirements

1. **Supabase memory schema**: Supabase contains a `memory_index` table with full pgvector support replacing the SQLite equivalent.
   - Current: `memory_index` in SQLite with Float32 BLOBs; no vector index; in-process O(n) cosine search
   - Target: `memory_index` in Supabase with `embedding vector(1536)`, HNSW index created as `CREATE INDEX ON memory_index USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`, `content_search_vector tsvector`, all original metadata columns preserved; pgvector extension enabled
   - Acceptance: `SELECT COUNT(*) FROM memory_index` in Supabase returns the correct row count post-migration; `SELECT * FROM match_memories($1, 10, 0.3)` RPC executes without error and returns ranked results

2. **One-time memory migration**: All 17k+ SQLite memories and graph tables migrated to Supabase with no data loss.
   - Current: 17,087 memories, 46,452 entities, 9,818 relationships in SQLite; once deleted they cannot be regenerated
   - Target: CLI script `npm run migrate:memories` migrates in strict table order — (a) upsert all `memory_index` rows in batches and verify count, (b) only then upsert `memory_entities` and `memory_relationships` (FK constraint requires parent rows committed first); script prints verification report (pre/post counts + 10 spot-checked rows); SQLite tables dropped only after verification passes
   - Acceptance: Post-migration Supabase `COUNT(*)` for all three tables exactly equals pre-migration SQLite counts; 10 randomly sampled memory rows have matching `title`, `type`, `content`, and non-null `embedding`; script exits non-zero and does NOT drop SQLite tables if any count differs

3. **Memory service on Supabase**: All memory CRUD and helper functions read and write Supabase, not SQLite.
   - Current: `memory-service.ts` + `db.ts` issue all memory queries against SQLite; `memory-retriever.ts` loads top-400 rows into JS; `isDuplicateMemory()` and `vaultMirrorAllowed()` in `memory-pipeline.ts` issue raw SQLite queries; `touchMemoryAccess()` in `memory-retriever.ts` issues `UPDATE memory_index SET last_accessed` against SQLite
   - Target: All of the following migrated to Supabase client calls: `indexMemory`, `getMemory`, `updateMemory`, `deleteMemory`, `searchMemoryIndex`, `isDuplicateMemory`, `vaultMirrorAllowed`, `touchMemoryAccess`; `memory-retriever.ts` calls `match_memories` RPC (pgvector `<=>` + HNSW) with no row cap; FTS fallback uses Supabase `to_tsquery`
   - Acceptance: After migration, writing a memory via a chat turn produces a new row in Supabase (not SQLite); `search_memory("test query")` returns results with no 400-row cap; p95 latency ≤ 500 ms against the full corpus; vault mirror caps enforce correctly after `vaultMirrorAllowed` migration

4. **SQLite memory tables removed**: The SQLite `memory_index` table, FTS5 virtual table, graph tables, and all Float32 BLOB serialization code are deleted.
   - Current: `memory_index`, `memory_index_fts`, `memory_entities`, `memory_relationships` in SQLite schema; `packVector`, `unpackVector`, `cosine` functions in `src/memory/embeddings.ts`
   - Target: All four tables removed from SQLite schema in `db.ts`; `packVector`, `unpackVector`, `cosine` functions deleted; no imports of those functions anywhere in `src/`
   - Acceptance: `grep -r "packVector\|unpackVector\|memory_index_fts" src/` returns zero results; SQLite `.tables` shows none of the four removed tables

5. **Inngest Phase 2 — memory_extract + embedding_generate**: Real Inngest v4 functions replace the stubs for memory extraction and embedding generation; dual-write wired in `ingestExchangeAsync`.
   - Current: Both functions are stubs returning `{ stub: true }`; `ingestExchangeAsync()` calls `enqueueJob('memory_extract', ...)` only — no Inngest event is sent, so `memoryExtractFn` never fires
   - Target: `memoryExtractFn` runs the full memory pipeline on `memory/extract.requested` using v4 form `inngest.createFunction({ id, retries: 3, triggers: [{ event: 'memory/extract.requested' }] }, handler)`; `embeddingGenerateFn` calls `embedText()` and upserts vector to Supabase on `embedding/generate.requested`; `ingestExchangeAsync()` sends `inngest.send('memory/extract.requested', ...)` alongside `enqueueJob` so both paths fire
   - Acceptance: After a chat turn, Inngest dashboard shows `neuroclaw/memory-extract` and `neuroclaw/embedding-generate` as completed (not stub); resulting memory row appears in Supabase with non-null embedding; `job_queue` still receives the event (dual-write confirmed)

6. **Knowledge base Supabase schema**: Three tables (`kb_sources`, `kb_pages`, `kb_code_examples`) exist in Supabase with pgvector + hybrid search support.
   - Current: No knowledge base tables exist anywhere
   - Target: `kb_sources` (source metadata), `kb_pages` (chunked content + `embedding vector(1536)` + `content_search_vector tsvector`), `kb_code_examples` (code chunks + summaries + embedding); HNSW indexes on all embedding columns using `WITH (m = 16, ef_construction = 64)`; cascading deletes from source → pages; `UNIQUE(url, chunk_number)` on pages and code_examples
   - Acceptance: Tables exist in Supabase; `INSERT INTO kb_sources` + child `INSERT INTO kb_pages` succeeds; `DELETE FROM kb_sources` cascades to kb_pages; `UNIQUE(url, chunk_number)` violation is rejected; `match_pages` RPC executes and returns ranked results

7. **Knowledge base indexing pipeline**: Agents can index any content (web URL, PDF output, raw text, search results) into `kb_pages` via a shared internal pipeline.
   - Current: No indexing pipeline exists; crawled/parsed content lives only in context windows
   - Target: Shared `ingestKbContent(text, sourceId, url, chunkNumber)` function handles chunk → upsert to `kb_pages` (content only) → enqueue `kb_embed` Inngest event; called by four entry points: crawl4ai web crawler, PDF/document parser post-processing, raw text input, external search result storage
   - Acceptance: Calling `ingestKbContent` with test content produces a row in `kb_pages` with non-null `content` and null `embedding`; after `kb_embed` Inngest job fires, the same row has a non-null `embedding` vector

8. **Inngest Phase 2 — kb_crawl + kb_embed**: Two new Inngest v4 job types handle async crawling and embedding for the knowledge base.
   - Current: `'kb_crawl'` and `'kb_embed'` do not exist in the `JobType` union or `JOB_TYPE_TO_EVENT` map (addressed in Prerequisites)
   - Target: `kbCrawlFn` using `inngest.createFunction({ id: 'neuroclaw/kb-crawl', retries: 2, triggers: [{ event: 'kb/crawl.requested' }] }, handler)`: crawl4ai fetches URL, extracts text, chunks into ≤500-token pieces, upserts each chunk to `kb_pages` via `ingestKbContent`, enqueues one `kb/embed.requested` event per chunk. `kbEmbedFn` using same v4 form on `kb/embed.requested`: calls `embedText(chunk)`, upserts vector to `kb_pages.embedding`; retries up to 3 times on embedding failure
   - Acceptance: `crawl_and_index("https://example.com")` fires a `kb/crawl.requested` event visible in Inngest dashboard; after completion, `kb_pages` rows exist for that URL; all chunks have non-null embedding vectors within 60 seconds; both functions use v4 `createFunction` form (TypeScript compiles without error)

9. **New agent tools — crawl_and_index, search_knowledge_base, index_content**: Three tools registered in the tool registry and available to all agents.
   - Current: No knowledge base tools exist in `src/tools/`
   - Target: `crawl_and_index(url, label?)` sends `kb/crawl.requested` Inngest event and returns `source_id`; `search_knowledge_base(query, limit?)` calls Supabase `match_pages` RPC and returns ranked chunks with source metadata; `index_content(text, label, source_url?)` indexes raw text directly via `ingestKbContent` without a crawl job; all three appear in `buildOpenAiTools(ctx)`
   - Acceptance: All three tools present in `buildOpenAiTools` output; `search_knowledge_base` returns relevant chunks after a URL has been crawled and embedded; `index_content` produces a `kb_pages` row without triggering a `kb/crawl.requested` event

10. **audio_cache TTL sweep**: The maintenance job's `pruneAudioCache` call reads `AUDIO_CACHE_TTL_DAYS` from env and uses pure age-based deletion (no `minHits` guard).
    - Current: `_runMaintenanceJob` hardcodes `pruneAudioCache(30, 1)`; TTL not configurable; `minHits = 1` preserves entries with ≥1 play regardless of age
    - Target: `_runMaintenanceJob` calls `pruneAudioCache(ttlDays, 0)` where `ttlDays = parseInt(process.env.AUDIO_CACHE_TTL_DAYS ?? '7', 10)`; the `minHits` parameter is passed as `0` to make the sweep purely age-based — any entry older than TTL is deleted regardless of hit count; `AUDIO_CACHE_TTL_DAYS` added to `.env.example` with default `7`
    - Acceptance: Running maintenance with `AUDIO_CACHE_TTL_DAYS=0` empties `audio_cache` entirely (all rows deleted regardless of hit count); DB file size decreases after the sweep; the env var is documented in `.env.example`

11. **Dream cycle dedup + prune on Supabase**: Both `listMemoryIndex` calls in dream cycle migrated to Supabase with no row cap; prune threshold fires meaningfully.
    - Current: `dream-cycle.ts` calls `listMemoryIndex({ limit: 1000 })` in **two** separate places — one feeding `transform()` and one feeding `dedupe()`; both are capped; prune threshold `importance < 0.4 AND salience < 0.2` matches almost nothing at avg importance 0.72
    - Target: Both calls replaced with paginated Supabase queries (no row cap) — transform and dedupe both operate on the full corpus; prune threshold relaxed to `importance < 0.55 OR (salience < 0.35 AND created_at < NOW() - INTERVAL '14 days')`; per-write dedup window in `isDuplicateMemory` (7-day exact-match check) is unchanged — only dream cycle dedup is expanded
    - Acceptance: Dream cycle log shows both transform and dedupe steps processing more than 1,000 rows; at least one memory row deleted by prune step against the current 17k corpus; `isDuplicateMemory` still uses its 7-day window (no regression)

12. **Memory graph tables on Supabase**: `memory_entities` and `memory_relationships` migrated to Supabase alongside `memory_index`.
    - Current: `memory_entities` (46,452 rows) and `memory_relationships` (9,818 rows) in SQLite with FK to `memory_index.id`
    - Target: Both tables in Supabase with same schema + FK to Supabase `memory_index.id`; migrated by `npm run migrate:memories` after `memory_index` is fully committed (FK order enforced); SQLite tables dropped after count verification
    - Acceptance: Post-migration Supabase counts match pre-migration SQLite counts for both tables; a new chat turn that produces graph entities creates rows in Supabase (not SQLite); FK constraint rejects a `memory_entities` insert with a non-existent `memory_id`

## Boundaries

**In scope:**
- `@supabase/supabase-js` installation + `src/db/supabase.ts` client + `config.ts` Supabase section
- `JobType` union extension (`kb_crawl`, `kb_embed`) + `JOB_TYPE_TO_EVENT` entries
- Supabase schema: `memory_index`, `memory_entities`, `memory_relationships` (migrated), `kb_sources`, `kb_pages`, `kb_code_examples` (new)
- HNSW indexes (`m=16, ef_construction=64`) + tsvector hybrid search on all embedding tables
- One-time migration CLI (`npm run migrate:memories`) with FK-ordered batching and verification gate
- Full rewrite of `memory-service.ts`, `memory-retriever.ts`, `memory-pipeline.ts` including `isDuplicateMemory`, `vaultMirrorAllowed`, `touchMemoryAccess`
- Removal of SQLite `memory_index`, `memory_index_fts`, `memory_entities`, `memory_relationships` tables and Float32 BLOB code
- Inngest Phase 2 real functions (v4 form): `memory_extract`, `embedding_generate`, `kb_crawl`, `kb_embed`
- Dual-write wired in `ingestExchangeAsync` (Inngest send + job_queue enqueue)
- New agent tools: `crawl_and_index`, `search_knowledge_base`, `index_content`
- Knowledge base indexing from four sources: web crawl, PDF parser output, raw text, search results
- `audio_cache` TTL sweep via `AUDIO_CACHE_TTL_DAYS` env var, pure age-based (no minHits guard)
- Dream cycle both `listMemoryIndex` calls expanded to full Supabase corpus; prune threshold relaxed

**Out of scope:**
- NeuroVault MCP — stays as-is; not replaced or modified
- Dashboard UI for knowledge base — no new UI this phase
- Migrating `hive_mind`, `audit_logs`, `analytics_events`, or any operational tables to Supabase
- Per-agent or per-session knowledge base scoping — KB is global
- Inngest Phase 2 for `background_agent`, `agent_task`, `tts_synthesize`, `workflow_run`, `dream_cycle`, `maintenance`, `cron_run` — only memory and KB job types completed this phase
- Incremental / sitemap-aware re-crawl — `crawl_and_index` does a full crawl per call
- Knowledge base dashboard UI — future phase
- Per-write `isDuplicateMemory` 7-day window change — explicitly unchanged

## Constraints

- **Zero memory loss**: Migration script MUST verify Supabase COUNT equals SQLite COUNT for all three tables before dropping any SQLite table. Script exits non-zero and leaves SQLite intact if counts differ. No recovery path exists for lost memories.
- **FK batch ordering**: `memory_index` rows must be fully committed to Supabase before `memory_entities` or `memory_relationships` rows are upserted. Violating this order triggers FK constraint failures.
- **HNSW index syntax**: Use `WITH (m = 16, ef_construction = 64)` — not `lists=100` which is the IVFFlat parameter and will fail or be silently ignored on HNSW indexes.
- **Inngest v4 required**: All new and rewritten functions must use `inngest.createFunction(options, handler)` with `triggers: [{ event: '...' }]` inside `options`. The v3 two-argument form throws at runtime on `^4.5.0`.
- **Supabase as a hard dependency**: After this phase, memory reads/writes require Supabase. Implement clear error messages on connection failure — no silent fallback to SQLite.
- **Embedding model consistency**: All embeddings use `text-embedding-3-small` (1536 dimensions). Do not change the model — dimension mismatch corrupts all similarity search.
- **Inngest dual-write during transition**: `job_queue` dual-write stays active. Inngest is the authoritative path; `job_queue` is the fallback. Do not remove `job_queue` execution until Phase 3.
- **Chunk size**: `kb_pages` chunks must be ≤ 500 tokens (~2,000 characters). Oversized chunks degrade retrieval precision.
- **Crawl4ai availability**: `crawl_and_index` requires crawl4ai running. Returns a clear error if unavailable — no fallback to plain HTTP fetch.

## Acceptance Criteria

- [ ] `npm run migrate:memories` completes; Supabase `memory_index` COUNT equals pre-migration SQLite COUNT
- [ ] `memory_entities` and `memory_relationships` Supabase counts match SQLite pre-migration counts
- [ ] Migration script exits non-zero and leaves SQLite intact when counts differ (tested with a simulated mismatch)
- [ ] SQLite `memory_index` table absent after migration (`.tables` query confirms)
- [ ] `grep -r "packVector\|unpackVector\|memory_index_fts" src/` returns zero results
- [ ] After a chat turn, new memory row appears in Supabase (not SQLite); `isDuplicateMemory` and `vaultMirrorAllowed` function correctly post-migration
- [ ] `search_memory("test query")` returns results with no 400-row cap; p95 latency ≤ 500 ms
- [ ] Inngest dashboard shows `neuroclaw/memory-extract` and `neuroclaw/embedding-generate` completed (not stub) after a chat turn; `job_queue` also receives the event (dual-write)
- [ ] `kb_sources`, `kb_pages`, `kb_code_examples` tables exist in Supabase with HNSW indexes using `m=16`
- [ ] `crawl_and_index("https://example.com")` produces `kb_pages` rows in Supabase with non-null embeddings within 60 seconds
- [ ] `search_knowledge_base("relevant query")` returns chunks from a previously crawled URL
- [ ] `index_content("test text", "manual")` produces a `kb_pages` row without a `kb/crawl.requested` event
- [ ] Maintenance job with `AUDIO_CACHE_TTL_DAYS=0` empties `audio_cache` entirely regardless of hit count
- [ ] Dream cycle log shows both transform and dedupe steps processing > 1,000 rows; at least one prune DELETE executes

## Ambiguity Report

| Dimension           | Score | Min  | Status | Notes                                                           |
|---------------------|-------|------|--------|-----------------------------------------------------------------|
| Goal Clarity        | 0.88  | 0.75 | ✓      | One phase: migration + KB + Inngest Phase 2                    |
| Boundary Clarity    | 0.85  | 0.70 | ✓      | Per-write dedup window explicitly unchanged; NeuroVault stays  |
| Constraint Clarity  | 0.85  | 0.65 | ✓      | HNSW syntax fixed, FK ordering, v4 form, dual-write specified  |
| Acceptance Criteria | 0.84  | 0.70 | ✓      | 14 pass/fail checkboxes; migration safety and dual-write tested |
| **Ambiguity**       | 0.146 | ≤0.20| ✓      | Improved from 0.175 after review corrections                   |

## Review Corrections Applied

| Finding | Type | Resolution |
|---|---|---|
| `pruneAudioCache` exists with conflicting `minHits` guard | 🔴 Bug | TTL sweep uses `minHits=0` (pure age-based); `_runMaintenanceJob` reads `AUDIO_CACHE_TTL_DAYS` env var |
| Inngest v3 form would fail on v4 codebase | 🔴 Bug | All functions specified with v4 `createFunction(opts, handler)` + `triggers` in opts |
| `kb_crawl`/`kb_embed` missing from `JobType` union | 🔴 Bug | Added to Prerequisites; union extension required before any implementation |
| `@supabase/supabase-js` not installed, no `config.ts` section | 🟡 Gap | Added to Prerequisites block |
| Dream cycle has two `listMemoryIndex` calls — spec only fixed one | 🟡 Gap | Req 11 explicitly names both transform and dedupe calls |
| `isDuplicateMemory`, `vaultMirrorAllowed` issue raw SQLite queries | 🟡 Gap | Added explicitly to Req 3 target list |
| `touchMemoryAccess` issues SQLite UPDATE in `memory-retriever.ts` | 🟡 Gap | Added explicitly to Req 3 target list |
| Per-write 7-day dedup window ambiguous vs dream cycle dedup change | 🟡 Gap | Req 11 explicitly marks it unchanged; added to out-of-scope |
| `memory_entities` FK constraint fails if upserted before parent rows | 🚨 Blocker | Req 2 specifies strict table order: `memory_index` fully committed first |
| `lists=100` is IVFFlat parameter, not HNSW | 🚨 Blocker | Fixed to `WITH (m = 16, ef_construction = 64)` in Req 1, 6, and Constraints |
| TTL=0 acceptance criterion fails with `minHits=1` guard | ℹ️ Advisory | Fixed by resolving Bug 1 — pure age-based sweep makes criterion valid |
| `ingestExchangeAsync` never sends Inngest event — `memoryExtractFn` never fires | ℹ️ Advisory | Added to Req 5 target and acceptance criterion |

## Interview Log

| Round | Perspective      | Question summary                               | Decision locked                                                                  |
|-------|------------------|------------------------------------------------|----------------------------------------------------------------------------------|
| 1     | Researcher       | One phase or two?                              | One phase — shared Supabase client setup makes split wasteful                   |
| 1     | Researcher       | What happens to SQLite memory_index?           | Delete it entirely after migration — clean break, no dual-source complexity      |
| 1     | Researcher       | Does this include Inngest Phase 2?             | Yes — KB pipeline needs kb_crawl/kb_embed anyway                                 |
| 2     | Simplifier       | Which memory fixes are in scope?               | All four: audio_cache TTL, dedup window, prune threshold, 400-row cap removal   |
| 2     | Simplifier       | Which KB source types?                         | All four: web crawl, PDF parser, raw text, search results — same pipeline        |
| 3     | Boundary Keeper  | Migration strategy?                            | One-time script with verification gate — no dual-write complexity                |
| 3     | Boundary Keeper  | What is explicitly out of scope?               | NeuroVault replacement, dashboard UI, other table migrations, per-agent KB       |
| 4     | Failure Analyst  | What makes this rejected as "not done"?        | Agents unable to remember/search, or any memories lost during migration          |
| 4     | Failure Analyst  | Biggest risk?                                  | Migration data loss — memories cannot be regenerated; verification gate critical |

---

*Phase: 001-supabase-memory-rag*
*Spec created: 2026-06-04 | Revised: 2026-06-04*
*Next step: /gsd-discuss-phase — implementation decisions (Supabase client pattern, migration batching, crawl4ai integration, pgvector RPC design)*

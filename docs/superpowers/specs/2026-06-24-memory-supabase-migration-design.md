# Memory → Supabase Migration — Design Spec

**Date:** 2026-06-24
**Status:** Draft for approval
**Supersedes:** the memory half of the never-built `001-supabase-memory-rag` (the KB half shipped as [native-kb-supabase]).
**Related:** `project_native_kb_supabase` (KB already on Supabase pgvector — this reuses its patterns), `project_memory_supabase_migration` (audit + vault cut).

## Goal

Move NeuroClaw's long-term memory (`memory_index` + `memory_entities` + `memory_relationships`) from local SQLite into the self-hosted Supabase pgvector backend that already holds the KB — making Supabase the single durable store for both RAG and memory — and remove the now-dead Obsidian/VaultMind vault code in the same pass.

## Why

- **Consolidation:** RAG/KB is already on Supabase (`neuroclaw_kb`). Memory is the last big store still SQLite-local with no real backup (the repo has no remote; only `db-backup` snapshots).
- **Durability + queryability:** Supabase gives durable storage, server-side vector search (HNSW/ivfflat), and Postgres FTS, versus today's "fetch ≤400 rows to JS and cosine-loop."
- **The vault is gone:** the audit ([[project_memory_supabase_migration]]) confirmed the vault was a redundant best-effort mirror; it's already runtime-disabled. Its code is removed here.

## Current state (audited)

- **SQLite `memory_index`:** 19,567 rows, 19,531 embedded (`text-embedding-3-small`, 1536-dim, stored as a Float32 BLOB via `packVector`). Columns: `id, type, title, summary, tags, importance, salience, agent_id, session_id, vault_note_id, vault_path, created_at, last_accessed, embedding, embedding_model`.
- **`memory_entities`** (id, memory_id FK, name, entity_type, created_at) and **`memory_relationships`** (id, memory_id FK, subject, verb, object, confidence, valid_from, valid_to, created_at) — graph-lite, gated by `MEMORY_GRAPH_EXTRACT_ENABLED`.
- **`memory_index_fts`** — FTS5 BM25 mirror kept in sync by triggers.
- **DAO layer:** `src/memory/memory-service.ts` is the single CRUD module (`indexMemory`, `searchMemoryIndex`, `listEmbeddedMemoryIndex`, `attachMemoryGraph`, `findMemoriesByEntity`, `findRelationshipsForEntity`, `topEntities`, `getMemoryIndexById`, `touchMemoryAccess`, `listMemoryIndex`). **All currently synchronous.**
- **Hot recall path:** `memory-retriever.ts` `retrieve()` → `searchSqlite()` (vector pass: embed query, cosine over ≤400 embedded rows ≥0.30, blend 60% cosine + 40% baseline; lexical pass: FTS5 BM25) → categorize → inject as `## Relevant long-term memory` (45s `prefetchMemoryContext` cache). Runs on **every agent turn.**
- **Lifecycle:** Curator (02:00 archive), Dream Cycle (03:00 — promote episodic→semantic→procedural via `UPDATE`, dedupe by Jaccard via merge+`DELETE`, prune via `DELETE`).
- **14 files** touch the memory tables (full list in the plan's rewire inventory).

## Key design decisions

### D1 — Supabase is canonical; SQLite is retained only as a rollback anchor (RECOMMENDED)
Memory becomes Supabase-first, like the KB. The old SQLite tables are **kept but frozen** (not deleted) so a flag-flip reverts instantly. Rejected alternatives: (a) **dual-write SQLite+Supabase forever** — that's exactly the redundant-mirror pattern we just killed with the vault; (b) **hybrid SQLite-operational + Supabase-replica** — reintroduces sync complexity and a second source of truth.

### D2 — Backend selected by one flag: `MEMORY_BACKEND=sqlite|supabase` (default `sqlite` until cutover)
A single switch in the DAO routes every memory read/write to one backend. This is the cutover mechanism AND the instant rollback. No per-call-site conditionals.

### D3 — `memory-service.ts` becomes a pure async DELEGATOR; the SQLite backend OWNS the SQL
Supabase calls are async, so every DAO function returns a Promise and call sites gain `await`. **Critically (review fix #1):** the raw prepared statements move OUT of `memory-service.ts` INTO `memory-store-sqlite.ts`; `memory-service` exports then delegate to `getMemoryStore()` and hold no SQL. This avoids the recursion trap where a delegating export calls the store, which calls back into the export. Two distinct kinds of call sites exist and need different handling: (a) **DAO callers** (use `indexMemory`, `searchMemoryIndex`, …) just gain `await`; (b) **raw-`memory_index`-SQL sites** (dashboard stats/listing, `session-cleanup`, the dedup check, `user-profiler`) bypass the DAO entirely and MUST be routed through new store methods (`getStats`, `countByType`, `detachSession`, `findDuplicateId`) — otherwise they silently keep hitting the frozen SQLite copy after cutover (split-brain). `memory-consolidator.ts` is an unimplemented stub (no live SQL).

### D4 — Reuse the already-exposed `neuroclaw_kb` schema and the existing `getSupabase()` client (no `MEM_DB_SCHEMA`)
Exposing a new schema cost 3 painful server-side iterations for the KB (PGRST_DB_SCHEMAS + restart + grants). Memory tables (`memory_index`, `memory_entities`, `memory_relationships`) live in the **same** `neuroclaw_kb` schema — already exposed, already granted — so **no new PostgREST exposure step**, and the existing `getSupabase()` (which targets `config.kb.dbSchema = neuroclaw_kb`) serves both. **Review fix M2:** an earlier draft added a `MEM_DB_SCHEMA` env var, but nothing reads it into a client (`getSupabase` is hardwired to the KB schema), so it was decorative — dropped. If memory ever needs a different schema, that's a separate client, decided then.

### D5 — Recall stays a JS-blended two-pass, but sourced from Supabase
`match_memories` RPC does the vector pass server-side (`operator(extensions.<=>)` — the KB gotcha); a Postgres-FTS query (`websearch_to_tsquery` over a `content_search` tsvector) does the lexical pass. Results blend in JS exactly as today (preserves salience/importance/decay ranking, which depends on mutable `salience` + `last_accessed`). One fast RPC + one FTS query per uncached recall, behind the existing 45s cache — far cheaper than the multi-second n8n vault we removed, and cheaper than fetching 400 rows to JS.

### D6 — Embeddings: reuse `embedding_generate` job with a new `target: 'memory'` Supabase write
Mirror the KB's `target` extension (`kb_pages`/`kb_code_examples`). Add `target: 'memory'` + `rowId` (the memory id, text) that writes the vector to Supabase `memory_index.embedding`. The one-time import copies the 19,531 existing Float32 BLOB vectors directly (same model/dims — no re-embedding).

### D7 — Vault code removed in this migration
`vault-client.ts`, `searchVault`/`includeVault` in the retriever, `mirrorMemoryToVault` in the pipeline, `attachVaultNote`, and the 3 dead tools (`get_context_pack`, `log_handoff`, `create_checkpoint`) plus `search_vault` are deleted. `write_vault_note`/`save_session_summary` tools stay but become SQLite/Supabase-only (drop their vault branch). The `vault_note_id`/`vault_path` columns are dropped from the Supabase schema (not carried over).

## Non-goals

- Not changing the extraction LLM, ranking formula, dream-cycle/curator logic, or the memory graph model — only the storage backend.
- Not migrating other SQLite tables (sessions, messages, tasks, jobs, hive_mind stay SQLite).
- Not building a memory browser UI (the RAG Docs tab is KB-only; a memory tab is out of scope here).

## Hard prerequisites / risks

- **Embedding parity gate:** Supabase memory vectors MUST be `text-embedding-3-small`/1536 (matches existing BLOBs and the live embedder). De-risk gate in Phase 0.
- **`MEMORY_EMBEDDINGS_ENABLED=true`** required (already on).
- **Recall latency:** the hot path moves from local to one Supabase RPC. Acceptable (KB search proves ~100-200ms) but must be measured at cutover; the 45s prefetch cache absorbs most.
- **Async ripple:** converting the DAO to async touches ~14 files; tsc is the safety net for missed `await`s.
- **Server-side action:** applying the memory schema SQL on the Supabase host (user-run, like the KB). No PGRST exposure needed (reuses `neuroclaw_kb`).
- **Rollback:** `MEMORY_BACKEND=sqlite` + the frozen SQLite tables = instant revert at any point before the SQLite tables are dropped (Phase 8, deferred).

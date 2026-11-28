-- ── HNSW ef_search: raise the vector candidate ceiling on every match RPC ─────
--
-- WHY THIS EXISTS
-- pgvector's HNSW index obeys `hnsw.ef_search` (default 40). That is NOT a
-- performance knob — it is a hard CAP on how many candidates the graph
-- traversal will ever return. A query asking for 50 rows against an
-- HNSW-planned scan silently receives 40. No error, no log line, nothing in
-- telemetry: you get 40 perfectly well-ordered rows and the keyword/lexical
-- pass covers for the shortfall. Measured on memory_index (87k rows) 2026-11-24:
--   request 20 -> 20   request 40 -> 40   request 50 -> 40   request 100 -> 40
-- while src/memory/memory-retriever.ts computes its pool as
-- max(limit, 3*limit, RERANK_FLOOR=50) and therefore ALWAYS asks for >= 50.
-- So the reranker's "pool of 50" had never once actually been 50.
--
-- WHY FUNCTION SCOPE (not role, not database)
-- `ALTER FUNCTION ... SET` writes only pg_proc.proconfig. It survives
-- PostgREST's per-request sessions (a `SET LOCAL` would not), and it does not
-- touch any other query on the box the way a role-level or database-level
-- change would. It also leaves ownership and grants untouched — verified: the
-- PUBLIC execute grant that `authenticator` relies on is unaffected.
--
-- WHY IT IS A NO-OP ON THE SMALL TABLES TODAY (and still worth setting)
-- ef_search only applies when the planner actually CHOOSES the HNSW index.
-- Measured 2026-11-24:
--   memory_index  87k rows  -> Index Scan using HNSW   (cap WAS binding)
--   doc_chunks   4.7k rows  -> Seq Scan + top-N sort   (exact search, no cap)
--   kb_pages       71 rows  -> Seq Scan + sort         (exact search, no cap)
-- Forcing the index on doc_chunks costs 21244 vs 1008 for the seq scan, so the
-- planner will not flip until that table grows roughly 20x. The flip is
-- SILENT when it comes — nobody gets an alert when the planner switches to
-- HNSW, and the recall drop looks exactly like a healthy result set. Setting
-- ef_search now is inert until the index is used and correct the moment it is.
-- That is the whole point: this is insurance against a silent planner flip,
-- NOT a fix for a live cap on the small tables.
--
-- DURABILITY HAZARD — READ BEFORE EDITING ANY SCHEMA FILE
-- `CREATE OR REPLACE FUNCTION` RESETS proconfig to NULL unless the new
-- definition itself carries a SET clause. Verified empirically 2026-11-24:
--   alter function f() set hnsw.ef_search = 100;  -> {hnsw.ef_search=100}
--   create or replace function f() ...            -> NULL
-- So re-applying a schema file that recreates one of these functions without
-- an inline `set hnsw.ef_search` SILENTLY reverts the cap to 40. That is why
-- sql/kb-schema.sql now carries the clause inline in the function bodies, and
-- why this file exists as the idempotent catch-up for anything already live.
--
-- Idempotent: ALTER FUNCTION ... SET is last-writer-wins, safe to re-run.
-- Rollback: replace `set` with `reset` on any line below.
-- Apply as the function OWNER (supabase_admin). `postgres` is NOT superuser on
-- this instance and does NOT own neuroclaw_kb — it fails with "must be owner".

-- memory retrieval (87k rows; this is the one where the cap was actually biting)
alter function neuroclaw_kb.match_memories(vector, int, text)
  set hnsw.ef_search = 100;

-- crawled-docs knowledge base
alter function neuroclaw_kb.match_pages(vector, int, text)
  set hnsw.ef_search = 100;
alter function neuroclaw_kb.match_code_examples(vector, int, text)
  set hnsw.ef_search = 100;

-- doc-RAG / notebooks. NOTE: these four carry a load-bearing
-- `search_path=neuroclaw_kb, extensions, public` in proconfig already. SET
-- APPENDS per-parameter rather than replacing the array — verified 2026-11-24 —
-- so search_path survives. Do not rewrite proconfig wholesale.
alter function neuroclaw_kb.doc_chunks_search(vector, text, text, int, numeric)
  set hnsw.ef_search = 100;
alter function neuroclaw_kb.doc_chunks_search_hybrid(vector, text, text, text, int, numeric)
  set hnsw.ef_search = 100;
alter function neuroclaw_kb.doc_chunks_search_notebook(vector, text, int, numeric)
  set hnsw.ef_search = 100;
alter function neuroclaw_kb.doc_chunks_search_notebook_hybrid(vector, text, text, int, numeric)
  set hnsw.ef_search = 100;

-- Verify (expect 7 rows, every one carrying hnsw.ef_search=100, and the four
-- doc_chunks_* rows ALSO still carrying their search_path):
--   select p.proname, p.proconfig
--     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--    where n.nspname = 'neuroclaw_kb'
--      and (p.proname like 'match%' or p.proname like 'doc_chunks_search%')
--    order by p.proname;

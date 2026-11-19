-- Promote the shadow vectors to authoritative. Oracle, 2026-11-12.
--
-- RUN ONLY AFTER:
--   1. scripts/reembed-memory-corpus.ts reports full coverage, AND
--   2. the coverage assertion below passes.
--
-- Then, in the SAME maintenance step, set in .env:
--   MEMORY_EMBEDDING_PRIMARY=local
--   MEMORY_EMBEDDING_CORPUS_SOURCE=preceptor-gte-qwen2
-- and restart. The boot interlock in assertMemoryEmbeddingHealthy() will refuse
-- to start if those two disagree with what is actually in the table.

begin;

-- Refuse to promote a partial migration. Promoting with gaps would leave rows
-- in the old space while retrieval queries the new one — silent blindness for
-- exactly the rows that were missed.
do $$
declare missing bigint;
begin
  select count(*) into missing
    from neuroclaw_kb.memory_index
   where embedding is not null
     and embedding_shadow is null;
  if missing > 0 then
    raise exception 'refusing to promote: % embedded rows have no shadow vector yet', missing;
  end if;
end $$;

-- Keep the old vectors recoverable rather than destroying them. Re-embedding
-- 84k rows costs 2.4h; a column rename costs nothing.
alter table neuroclaw_kb.memory_index
  add column if not exists embedding_openai_archive vector(1536);

update neuroclaw_kb.memory_index
   set embedding_openai_archive = embedding
 where embedding is not null
   and embedding_openai_archive is null;

update neuroclaw_kb.memory_index
   set embedding        = embedding_shadow,
       embedding_source = embedding_shadow_source,
       embedding_model  = 'gte-Qwen2-1.5B-instruct'
 where embedding_shadow is not null;

commit;

-- ─────────────────────────────────────────────────────────────────────────────
-- STEP 2, SEPARATE AND OPTIONAL: rebuild the HNSW graph, CONCURRENTLY.
--
-- This file used to end with `reindex table neuroclaw_kb.memory_index;` inside
-- the transaction above. Measured against this instance 2026-11-19, that one
-- line was the single most dangerous statement in the whole cutover:
--
--   * memory_index carries an HNSW index on `embedding` that is 677 MB
--     (hnsw, vector_cosine_ops, m=16, ef_construction=64) on a 1,616 MB table.
--   * `reindex table` (non-CONCURRENTLY) takes ACCESS EXCLUSIVE on the table
--     for the whole rebuild, and rebuilds all ELEVEN indexes, not just that one.
--   * the PostgREST role `authenticator` is configured with lock_timeout=8s.
--     So memory reads do not merely slow down during the rebuild — every single
--     one HARD FAILS after 8 seconds, for the entire duration.
--   * maintenance_work_mem on this server is 64 MB. The HNSW graph for 86,887
--     x 1536-dim vectors needs roughly 600 MB to build in memory; below that
--     pgvector falls back to on-disk construction, which is far slower. So the
--     "entire duration" above is plausibly HOURS, not minutes.
--
-- AND IT IS NOT REQUIRED FOR CORRECTNESS. An UPDATE to a vector column is
-- maintained incrementally by the HNSW index: the old graph entry is removed
-- and the new vector inserted. After the swap above the index is therefore
-- VALID, just built by incremental insertion rather than a bulk build, which
-- costs some recall quality and nothing else. The swap itself only takes ROW
-- EXCLUSIVE, which does not block SELECT, so retrieval stays up throughout.
--
-- So the rebuild is a quality optimisation, it belongs OUTSIDE the transaction,
-- and it must be CONCURRENTLY. Run it when convenient, as supabase_admin
-- (statement_timeout=0 for that role; the 8s limit is authenticator's only):
--
--   set maintenance_work_mem = '4GB';   -- 21 GB free, graph needs ~600 MB
--   reindex index concurrently neuroclaw_kb.memory_index_embedding_idx;
--
-- CONCURRENTLY cannot run inside a transaction block, which is exactly why it
-- cannot be pasted above. If it fails it leaves an INVALID index behind; drop
-- that and retry rather than leaving it, since the planner will ignore it:
--   select indexrelid::regclass from pg_index where not indisvalid;

-- Post-promotion sanity: every embedded row should now report the new space.
-- select embedding_source, count(*) from neuroclaw_kb.memory_index
--  where embedding is not null group by 1;

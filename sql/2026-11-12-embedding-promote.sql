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

-- pgvector ANN indexes are built against the old vectors; rebuild so the
-- planner is not navigating a graph that describes a space that no longer
-- exists in this column.
reindex table neuroclaw_kb.memory_index;

commit;

-- Post-promotion sanity: every embedded row should now report the new space.
-- select embedding_source, count(*) from neuroclaw_kb.memory_index
--  where embedding is not null group by 1;

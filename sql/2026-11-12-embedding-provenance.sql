-- ─────────────────────────────────────────────────────────────────────────────
-- Embedding provenance + metric-space guard for neuroclaw_kb.memory_index
-- Oracle, 2026-11-12. Paired with src/memory/embeddings.ts (EMBED_SOURCE).
--
-- WHY
-- A second 1536-dim embedding provider (Preceptor / gte-Qwen2-1.5B-instruct)
-- is being introduced alongside OpenAI text-embedding-3-small. Equal WIDTH is
-- not equal GEOMETRY. Measured live on 60 real memory rows:
--
--   openai q    -> openai docs      recall@1 90.0%   MRR 0.940
--   preceptor q -> preceptor docs   recall@1 88.3%   MRR 0.933
--   preceptor q -> OPENAI docs      recall@1  0.0%   MRR 0.067  (= chance)
--
-- and cos(preceptor(x), openai(x)) for the SAME text averages -0.0007.
--
-- match_memories previously filtered only `where embedding is not null`, so a
-- query vector from the wrong space produced no error and no empty result — it
-- returned 20 confidently-ranked rows off a meaningless score. These two
-- changes make that condition representable (embedding_source) and then
-- excludable (p_source filter).
-- ─────────────────────────────────────────────────────────────────────────────

begin;

-- 1. Provenance column: which PROVIDER/SPACE produced the vector.
--    Distinct from embedding_model, which records the reported model NAME and
--    has already drifted once (prefixed vs bare) without changing the space.
alter table neuroclaw_kb.memory_index
  add column if not exists embedding_source text;

comment on column neuroclaw_kb.memory_index.embedding_source is
  'Embedding metric space that produced this vector: openai-3-small | preceptor-gte-qwen2. '
  'Vectors from different sources are NOT comparable by cosine even at identical dimensionality. '
  'Readers that rank by distance must restrict to a single source.';

-- 2. Backfill. Verified before running: every embedded row is 1536-dim and
--    OpenAI text-embedding-3-small (84,682 bare label + 4 carrying the
--    'openai/' OpenRouter wire name — same upstream model, same space).
update neuroclaw_kb.memory_index
   set embedding_source = 'openai-3-small'
 where embedding is not null
   and embedding_source is null;

-- 3. Normalise the 4 legacy wire-name labels. Same model, same space, but a
--    reader filtering `embedding_model = 'text-embedding-3-small'` silently
--    misses them — the 2026-11-11 label-drift bug, in stored form.
update neuroclaw_kb.memory_index
   set embedding_model = 'text-embedding-3-small'
 where embedding_model = 'openai/text-embedding-3-small';

-- 4. Support filtering by source cheaply.
create index if not exists memory_index_embedding_source_idx
  on neuroclaw_kb.memory_index (embedding_source)
  where embedding is not null;

-- 5. match_memories gains an OPTIONAL source filter.
--
--    The old 2-arg function is dropped rather than left in place: adding a
--    defaulted third parameter via `create or replace` would CREATE A SECOND
--    OVERLOAD, and every existing 2-arg caller would then fail with "function
--    is not unique". Drop + create inside one transaction keeps it atomic —
--    concurrent callers block on the DDL lock instead of seeing a missing
--    function.
--
--    p_source null  => legacy behaviour (no filter), so the currently deployed
--                      2-arg caller is unaffected.
--    p_source given => restrict to that metric space.
drop function if exists neuroclaw_kb.match_memories(vector, int);

create function neuroclaw_kb.match_memories(
  query_embedding vector(1536),
  match_count     int default 20,
  p_source        text default null
) returns table (
  id text, type text, title text, summary text, tags jsonb,
  importance real, salience real, agent_id text, session_id text,
  last_accessed timestamptz, similarity float
) language plpgsql stable as $$
begin
  return query
  select m.id, m.type, m.title, m.summary, m.tags, m.importance, m.salience,
         m.agent_id, m.session_id, m.last_accessed,
         1 - (m.embedding operator(extensions.<=>) query_embedding) as similarity
  from neuroclaw_kb.memory_index m
  where m.embedding is not null
    and (p_source is null or m.embedding_source = p_source)
  order by m.embedding operator(extensions.<=>) query_embedding
  limit match_count;
end;
$$;

commit;

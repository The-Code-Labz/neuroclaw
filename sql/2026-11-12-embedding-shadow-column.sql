-- Shadow column for a ZERO-DOWNTIME embedding-space migration.
-- Oracle, 2026-11-12. Apply before running scripts/reembed-memory-corpus.ts.
--
-- WHY A SHADOW COLUMN RATHER THAN RE-EMBEDDING IN PLACE
-- Re-embedding 84,687 rows on Preceptor takes ~5h end to end (measured
-- 2026-11-19: ~48ms/row to embed at batch 64, plus ~164ms/row to WRITE, since
-- every UPDATE rewrites a row carrying a 1536-dim vector and its pgvector
-- index entry). The earlier ~2.4h here counted the embed cost only.
-- Rewriting `embedding` in place would leave the table
-- in a MIXED metric space for that entire window, and the deployed caller uses
-- the unfiltered 2-arg match_memories — so every query for ~5h would rank
-- across two orthogonal spaces and return effectively random memories.
--
-- Writing to a shadow column instead keeps `embedding` authoritative and
-- untouched throughout. The migration is restartable, verifiable before it
-- matters, and the cutover is a single transaction at the end.

begin;

alter table neuroclaw_kb.memory_index
  add column if not exists embedding_shadow vector(1536);

alter table neuroclaw_kb.memory_index
  add column if not exists embedding_shadow_source text;

comment on column neuroclaw_kb.memory_index.embedding_shadow is
  'Staging vector for an embedding-space migration. NOT read by retrieval. '
  'Promoted into `embedding` only once coverage is complete — see '
  'sql/2026-11-12-embedding-promote.sql.';

create index if not exists memory_index_embedding_shadow_pending_idx
  on neuroclaw_kb.memory_index (id)
  where embedding is not null and embedding_shadow is null;

commit;

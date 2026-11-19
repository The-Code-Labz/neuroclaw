-- Shadow column for a ZERO-DOWNTIME embedding-space migration.
-- Oracle, 2026-11-12. Apply before running scripts/reembed-memory-corpus.ts.
--
-- WHY A SHADOW COLUMN RATHER THAN RE-EMBEDDING IN PLACE
-- Re-embedding 86,887 rows on Preceptor takes ~12-16h end to end -- measured
-- from the job's own sustained rate on 2026-11-19 (1.5-1.9 rows/s), not from a
-- sum of components. Both earlier figures here were wrong: ~2.4h counted the
-- embed cost only, and ~5h summed components measured on the wrong inputs (a
-- short warmup string instead of real 308-char rows; a text column instead of
-- a 1536-float vector). Every UPDATE rewrites a row carrying that vector plus
-- its pgvector index entry, so the write side dominates at ~330ms/row, and 8x
-- concurrency only buys 1.5x because the cost is server-side, not latency.
-- Rewriting `embedding` in place would leave the table
-- in a MIXED metric space for that entire window, and the deployed caller uses
-- the unfiltered 2-arg match_memories — so every query for ~13h would rank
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

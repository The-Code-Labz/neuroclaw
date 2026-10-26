-- ============================================================================
-- NeuroClaw Memory Vault Integrity — P0 structural fixes
-- Spec:   docs/specs/2026-10-25-memory-vault-integrity-p0.md
-- Target: self-hosted Supabase (supabase.neurolearninglabs.com), schema
--         `neuroclaw_kb`. Companion to sql/mem-schema.sql.
--
-- APPLY BY HAND in the Supabase SQL editor. This project exposes no
-- exec_sql/migration RPC (same constraint documented on hydrateCreatedAt in
-- src/memory/memory-store-supabase.ts), which is why the application code is
-- written to tolerate this file NOT having been applied yet — see
-- `_integrityColumns` in that adapter. Writes continue unstamped and recall is
-- merely un-filtered until this lands; nothing breaks, nothing goes dark.
--
-- Idempotent: safe to re-run. Zero-downtime — additive `alter table` only.
--
-- ONE consolidated pass, not three staggered ones (review finding 4).
-- ============================================================================

set search_path to neuroclaw_kb, public, extensions;

-- ── Change 3 columns + changes 1/2 stamps ───────────────────────────────────
--
-- !! TYPE CORRECTION vs. the spec text !!
-- The spec wrote `supersedes_id uuid references memory_index(id)` and
-- `related_claim_ids uuid[]`. Both are WRONG against the live schema:
-- `memory_index.id` is **text primary key** (sql/mem-schema.sql:27 — the ids
-- are UUID-shaped strings carried over from SQLite, but the COLUMN is text).
-- A `uuid` column cannot reference a `text` primary key; postgres rejects it
-- with "foreign key constraint cannot be implemented / key columns have
-- incompatible types". These are therefore `text` and `text[]`.
--
-- Verified against the live tree before writing, not assumed.

alter table neuroclaw_kb.memory_index
  add column if not exists supersedes_id    text references neuroclaw_kb.memory_index(id),
  add column if not exists superseded_by_id text references neuroclaw_kb.memory_index(id),
  add column if not exists verified_source  text,
  add column if not exists verified_at      timestamptz,
  add column if not exists access_count     integer not null default 0,
  add column if not exists related_claim_ids text[],
  add column if not exists unverified_architecture_claim boolean not null default false,
  add column if not exists degraded_reason  text;

-- ── Change 4: append-only audit trail ───────────────────────────────────────
-- Mirrors the sqlite table created in src/db.ts. The weekly runner writes to
-- whichever db is local to it; this exists so a supabase-backed deployment can
-- be queried for degradation storms by Felicity/LogAnalyst.
--
-- No FK to memory_index deliberately: the log must OUTLIVE a row that later
-- gets pruned, and "this row failed its source check three weeks running, then
-- was deleted" is exactly the history an incident review needs to keep.

create table if not exists neuroclaw_kb.memory_integrity_log (
  id       text primary key,
  row_id   text not null,
  check_at timestamptz not null default now(),
  status   text not null,          -- 'pass' | 'fail' | 'downgraded' | 'promoted'
  detail   text
);

-- ── match_memories is INTENTIONALLY NOT REDEFINED ───────────────────────────
--
-- The spec called for appending an `include_superseded boolean default false`
-- parameter and filtering inside the RPC. That was dropped during
-- implementation, deliberately, for two reasons:
--
--  1. NOT SUFFICIENT. The RPC only serves the supabase backend, and
--     MEMORY_BACKEND defaults to sqlite (src/config.ts:316). Supersede
--     exclusion needs an application-side filter either way, so the RPC change
--     would have been duplicative rather than load-bearing.
--  2. ACTIVELY HAZARDOUS. `matchByVector` is fail-SOFT: it catches RPC errors
--     and returns []. Any mismatch between the deployed caller and the
--     hand-pasted function signature would therefore present as memory recall
--     silently going dark, not as an error anyone would see. Coupling recall
--     availability to the ordering of a manual SQL paste is not a trade worth
--     making for a redundant filter.
--
-- Exclusion is instead done once, application-side, over BOTH backends and
-- BOTH recall passes, via `listSupersededIds()` + the filter in
-- src/memory/memory-retriever.ts. That path fails OPEN (un-filtered recall, one
-- log line) rather than dark. See the doc comment on `listSupersededIds` in
-- src/memory/memory-store.ts for the full argument.

-- ── Privileges (before indexes, matching sql/mem-schema.sql's ordering so an
--    index failure cannot leave the role read-only on the new table) ─────────
grant all on all tables    in schema neuroclaw_kb to service_role;
grant execute on all functions in schema neuroclaw_kb to service_role;

-- ── Indexes ─────────────────────────────────────────────────────────────────
-- Partial index: superseded rows are a tiny minority and the only query is
-- "which ids are superseded", so indexing the null case would be dead weight.
create index if not exists memory_index_superseded_idx
  on neuroclaw_kb.memory_index (superseded_by_id)
  where superseded_by_id is not null;

create index if not exists memory_index_unverified_idx
  on neuroclaw_kb.memory_index (unverified_architecture_claim)
  where unverified_architecture_claim;

-- Supports the decay-exempt audit sweep (type IN (procedural, preference)
-- ordered oldest-first).
create index if not exists memory_index_type_created_idx
  on neuroclaw_kb.memory_index (type, created_at);

-- (row_id, check_at desc) is the exact shape of the 3-strike lookup.
create index if not exists memory_integrity_log_row_idx
  on neuroclaw_kb.memory_integrity_log (row_id, check_at desc);
create index if not exists memory_integrity_log_at_idx
  on neuroclaw_kb.memory_integrity_log (check_at desc);

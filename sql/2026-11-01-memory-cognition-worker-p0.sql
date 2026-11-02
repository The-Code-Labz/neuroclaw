-- ─────────────────────────────────────────────────────────────────────────────
-- Memory Cognition Worker P0 (2026-11-01) — supabase half of the migration.
-- Spec: docs/specs/2026-11-01-memory-cognition-worker-p0.md
-- The sqlite half lives in src/db.ts (runMigrations). KEEP THE TWO IN STEP.
--
-- SECURITY (Nightwing sign-off, conditions C1–C8): these tables hold SCRUBBED
-- vault prose — every payload field passes memory-defense scrubForEgress
-- before insert (C1b). payload_json is purged once a job is terminal and older
-- than MEMORY_COGNITION_PAYLOAD_RETENTION_DAYS (C3); verdict_json carries
-- verdict + ids, never an echoed copy of the claim text (C4); last_error is
-- truncated ~512 chars and scrubbed before write (C5) — a judge 400 echoes the
-- request body, so the error path is a quiet channel for full payload prose.
-- No FK to memory_index: the referenced row may live in the local sqlite
-- backend entirely (same treatment as memory_integrity_log).
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists neuroclaw_kb.memory_cognition_jobs (
  id            text primary key,
  -- backfill_verdict (v1.1, §4.6): same judge pass as extraction_judge, run
  -- over legacy verdict-less rows. Separate type so the nightly budget and the
  -- idempotency check can be scoped without touching the live insert path.
  job_type      text not null check (job_type in ('extraction_judge','dedup_arbitrate','audit_confirm','backfill_verdict')),
  payload_json  text not null,
  status        text not null default 'pending' check (status in ('pending','running','done','failed')),
  shadow        boolean not null default true,
  attempt_count integer not null default 0,
  last_error    text,
  result_json   text,
  created_at    timestamptz not null default now(),
  completed_at  timestamptz
);

create index if not exists idx_cognition_pending
  on neuroclaw_kb.memory_cognition_jobs (status, job_type);

-- C3 purge index: finds terminal jobs whose payload retention has expired.
create index if not exists idx_cognition_purge
  on neuroclaw_kb.memory_cognition_jobs (status, completed_at)
  where completed_at is not null;

create table if not exists neuroclaw_kb.memory_cognition_results (
  id           text primary key,
  job_id       text not null,
  job_type     text not null,
  memory_id    text,
  arm_state    boolean not null,
  status       text not null check (status in ('judged','failed','skipped')),
  verdict_json jsonb not null,
  created_at   timestamptz not null default now()
);

create index if not exists idx_cognition_results_memory
  on neuroclaw_kb.memory_cognition_results (memory_id, created_at desc);

-- ─────────────────────────────────────────────────────────────────────────────
-- Change 4 (spec §4.6) — injection verdict cache.
--
-- A SEPARATE TABLE, deliberately, not a column on the hot 78k-row
-- memory_index: (a) no migration on the hot table; (b) cognition output lives
-- in cognition tables — the §4.5 separation principle applied to our own
-- output; (c) AN ABSENT ROW IS THE FAIL-OPEN STATE, for free, which is the
-- property the filter's safety rests on.
--
-- C4 discipline: typed values and ids only — no claim prose. preinject reading
-- this table therefore adds zero leak surface beyond what the row's own
-- injection would already carry. No FK to memory_index (same reasoning as the
-- jobs table above: the referenced row may live only in the local sqlite
-- backend). KEEP IN STEP with the sqlite half in src/db.ts (runMigrations).
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists neuroclaw_kb.memory_cognition_verdicts (
  memory_id       text primary key,
  inject_value    text not null check (inject_value in ('worth_injecting','context_only','never_inject')),
  confidence      real not null,
  -- §4.4: the inject_contexts rubric is STORED ONLY in P0 — calibration data
  -- for a future per-family injection router. Never read by the filter.
  inject_contexts text,
  judge_backend   text not null,
  result_id       text,
  judged_at       timestamptz not null default now()
);

create index if not exists idx_cognition_verdicts_judged
  on neuroclaw_kb.memory_cognition_verdicts (judged_at);

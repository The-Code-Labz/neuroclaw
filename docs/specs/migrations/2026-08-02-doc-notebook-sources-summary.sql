-- Migration: add source summary to doc_notebook_sources
-- Apply via Supabase SQL Editor (neuroclaw_kb schema).
-- Idempotent: safe to re-run.

SET search_path TO neuroclaw_kb, public, extensions;

ALTER TABLE neuroclaw_kb.doc_notebook_sources
  ADD COLUMN IF NOT EXISTS summary TEXT;

COMMENT ON COLUMN neuroclaw_kb.doc_notebook_sources.summary
  IS 'One-paragraph LLM summary of the source, generated after embed for richer context injection.';

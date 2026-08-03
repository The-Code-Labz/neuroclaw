-- Migration: add hierarchical metadata to doc_chunks + return it from RPCs
-- Apply via Supabase SQL Editor (neuroclaw_kb schema).
-- Idempotent: safe to re-run.

SET search_path TO neuroclaw_kb, public, extensions;

-- 1. Add metadata JSONB column to doc_chunks.
ALTER TABLE neuroclaw_kb.doc_chunks
  ADD COLUMN IF NOT EXISTS metadata JSONB;

COMMENT ON COLUMN neuroclaw_kb.doc_chunks.metadata
  IS 'Hierarchical chunk metadata: headers[], section, level, page_start, page_end, position.';

-- Drop existing RPCs so we can change their OUT row types.
DROP FUNCTION IF EXISTS neuroclaw_kb.doc_chunks_search_notebook_hybrid(vector, text, text, integer, numeric) CASCADE;
DROP FUNCTION IF EXISTS neuroclaw_kb.doc_chunks_search_hybrid(vector, text, text, text, integer, numeric) CASCADE;
DROP FUNCTION IF EXISTS neuroclaw_kb.doc_chunks_search_notebook(vector, text, integer, numeric) CASCADE;
DROP FUNCTION IF EXISTS neuroclaw_kb.doc_chunks_search(vector, text, text, integer, numeric) CASCADE;

-- 2. Update the single-doc cosine-KNN RPC to return metadata.
CREATE OR REPLACE FUNCTION neuroclaw_kb.doc_chunks_search(
  q_embedding  vector(1536),
  q_attachment text       DEFAULT NULL,
  q_session    text       DEFAULT NULL,
  q_topk       integer    DEFAULT 6,
  q_minscore   numeric    DEFAULT 0.30
)
RETURNS TABLE (
  attachment_id text,
  chunk_index   integer,
  content       text,
  token_count   integer,
  score         numeric,
  vec_score     numeric,
  metadata      jsonb
)
LANGUAGE sql STABLE
SET search_path = neuroclaw_kb, extensions, public
AS $$
  SELECT
    dc.attachment_id,
    dc.chunk_index,
    dc.content,
    dc.token_count,
    (1 - (dc.embedding <=> q_embedding))::numeric AS score,
    (1 - (dc.embedding <=> q_embedding))::numeric AS vec_score,
    dc.metadata
  FROM neuroclaw_kb.doc_chunks dc
  WHERE
    (q_attachment IS NULL OR dc.attachment_id = q_attachment)
    AND
    (q_session    IS NULL OR dc.session_id    = q_session)
    AND (1 - (dc.embedding <=> q_embedding)) >= q_minscore
  ORDER BY dc.embedding <=> q_embedding ASC
  LIMIT q_topk;
$$;

-- 3. Update the notebook-scoped cosine-KNN RPC to return metadata.
CREATE OR REPLACE FUNCTION neuroclaw_kb.doc_chunks_search_notebook(
  q_embedding  vector(1536),
  q_notebook_id text,
  q_topk       integer DEFAULT 10,
  q_minscore   numeric DEFAULT 0.30
)
RETURNS TABLE (
  attachment_id text,
  chunk_index   integer,
  content       text,
  token_count   integer,
  score         numeric,
  vec_score     numeric,
  metadata      jsonb
)
LANGUAGE sql STABLE
SET search_path = neuroclaw_kb, extensions, public
AS $$
  SELECT
    dc.attachment_id,
    dc.chunk_index,
    dc.content,
    dc.token_count,
    (1 - (dc.embedding <=> q_embedding))::numeric AS score,
    (1 - (dc.embedding <=> q_embedding))::numeric AS vec_score,
    dc.metadata
  FROM neuroclaw_kb.doc_chunks dc
  JOIN neuroclaw_kb.doc_notebook_sources nsrc
    ON nsrc.attachment_id = dc.attachment_id
  WHERE nsrc.notebook_id = q_notebook_id
    AND (1 - (dc.embedding <=> q_embedding)) >= q_minscore
  ORDER BY dc.embedding <=> q_embedding ASC
  LIMIT q_topk;
$$;

-- 4. Hybrid RRF single-doc RPC (create if missing; update if present).
CREATE OR REPLACE FUNCTION neuroclaw_kb.doc_chunks_search_hybrid(
  q_embedding  vector(1536),
  q_text       text,
  q_attachment text       DEFAULT NULL,
  q_session    text       DEFAULT NULL,
  q_topk       integer    DEFAULT 6,
  q_minscore   numeric    DEFAULT 0.30
)
RETURNS TABLE (
  attachment_id text,
  chunk_index   integer,
  content       text,
  token_count   integer,
  score         numeric,
  vec_score     numeric,
  metadata      jsonb
)
LANGUAGE sql STABLE
SET search_path = neuroclaw_kb, extensions, public
AS $$
  WITH vector_hits AS (
    SELECT
      dc.attachment_id,
      dc.chunk_index,
      dc.content,
      dc.token_count,
      dc.metadata,
      (1 - (dc.embedding <=> q_embedding))::numeric AS vscore,
      row_number() OVER (ORDER BY dc.embedding <=> q_embedding ASC) AS vrank
    FROM neuroclaw_kb.doc_chunks dc
    WHERE
      (q_attachment IS NULL OR dc.attachment_id = q_attachment)
      AND (q_session    IS NULL OR dc.session_id    = q_session)
      AND (1 - (dc.embedding <=> q_embedding)) >= q_minscore
  ),
  text_hits AS (
    SELECT
      dc.attachment_id,
      dc.chunk_index,
      dc.content,
      dc.token_count,
      dc.metadata,
      ts_rank(to_tsvector('english', dc.content), plainto_tsquery('english', q_text))::numeric AS tscore,
      row_number() OVER (ORDER BY ts_rank(to_tsvector('english', dc.content), plainto_tsquery('english', q_text)) DESC) AS trank
    FROM neuroclaw_kb.doc_chunks dc
    WHERE
      (q_attachment IS NULL OR dc.attachment_id = q_attachment)
      AND (q_session    IS NULL OR dc.session_id    = q_session)
      AND to_tsvector('english', dc.content) @@ plainto_tsquery('english', q_text)
  ),
  combined AS (
    SELECT attachment_id, chunk_index, content, token_count, metadata, vscore, vrank, NULL::bigint AS trank
    FROM vector_hits
    UNION ALL
    SELECT attachment_id, chunk_index, content, token_count, metadata, NULL::numeric AS vscore, NULL::bigint AS vrank, trank
    FROM text_hits
  )
  SELECT
    attachment_id,
    chunk_index,
    max(content) AS content,
    max(token_count) AS token_count,
    (coalesce(1.0 / (60 + min(vrank)), 0) + coalesce(1.0 / (60 + min(trank)), 0))::numeric AS score,
    coalesce(max(vscore), 0) AS vec_score,
    (array_agg(metadata) FILTER (WHERE metadata IS NOT NULL))[1] AS metadata
  FROM combined
  GROUP BY attachment_id, chunk_index
  ORDER BY score DESC
  LIMIT q_topk;
$$;

-- 5. Hybrid RRF notebook RPC (create if missing; update if present).
CREATE OR REPLACE FUNCTION neuroclaw_kb.doc_chunks_search_notebook_hybrid(
  q_embedding   vector(1536),
  q_text        text,
  q_notebook_id text,
  q_topk        integer DEFAULT 10,
  q_minscore    numeric DEFAULT 0.30
)
RETURNS TABLE (
  attachment_id text,
  chunk_index   integer,
  content       text,
  token_count   integer,
  score         numeric,
  vec_score     numeric,
  metadata      jsonb
)
LANGUAGE sql STABLE
SET search_path = neuroclaw_kb, extensions, public
AS $$
  WITH vector_hits AS (
    SELECT
      dc.attachment_id,
      dc.chunk_index,
      dc.content,
      dc.token_count,
      dc.metadata,
      (1 - (dc.embedding <=> q_embedding))::numeric AS vscore,
      row_number() OVER (ORDER BY dc.embedding <=> q_embedding ASC) AS vrank
    FROM neuroclaw_kb.doc_chunks dc
    JOIN neuroclaw_kb.doc_notebook_sources nsrc
      ON nsrc.attachment_id = dc.attachment_id
    WHERE nsrc.notebook_id = q_notebook_id
      AND (1 - (dc.embedding <=> q_embedding)) >= q_minscore
  ),
  text_hits AS (
    SELECT
      dc.attachment_id,
      dc.chunk_index,
      dc.content,
      dc.token_count,
      dc.metadata,
      ts_rank(to_tsvector('english', dc.content), plainto_tsquery('english', q_text))::numeric AS tscore,
      row_number() OVER (ORDER BY ts_rank(to_tsvector('english', dc.content), plainto_tsquery('english', q_text)) DESC) AS trank
    FROM neuroclaw_kb.doc_chunks dc
    JOIN neuroclaw_kb.doc_notebook_sources nsrc
      ON nsrc.attachment_id = dc.attachment_id
    WHERE nsrc.notebook_id = q_notebook_id
      AND to_tsvector('english', dc.content) @@ plainto_tsquery('english', q_text)
  ),
  combined AS (
    SELECT attachment_id, chunk_index, content, token_count, metadata, vscore, vrank, NULL::bigint AS trank
    FROM vector_hits
    UNION ALL
    SELECT attachment_id, chunk_index, content, token_count, metadata, NULL::numeric AS vscore, NULL::bigint AS vrank, trank
    FROM text_hits
  )
  SELECT
    attachment_id,
    chunk_index,
    max(content) AS content,
    max(token_count) AS token_count,
    (coalesce(1.0 / (60 + min(vrank)), 0) + coalesce(1.0 / (60 + min(trank)), 0))::numeric AS score,
    coalesce(max(vscore), 0) AS vec_score,
    (array_agg(metadata) FILTER (WHERE metadata IS NOT NULL))[1] AS metadata
  FROM combined
  GROUP BY attachment_id, chunk_index
  ORDER BY score DESC
  LIMIT q_topk;
$$;

-- 6. Grants for new/updated RPCs.
GRANT EXECUTE ON FUNCTION neuroclaw_kb.doc_chunks_search(vector, text, text, integer, numeric)
  TO service_role;
GRANT EXECUTE ON FUNCTION neuroclaw_kb.doc_chunks_search_notebook(vector, text, integer, numeric)
  TO service_role;
GRANT EXECUTE ON FUNCTION neuroclaw_kb.doc_chunks_search_hybrid(vector, text, text, text, integer, numeric)
  TO service_role;
GRANT EXECUTE ON FUNCTION neuroclaw_kb.doc_chunks_search_notebook_hybrid(vector, text, text, integer, numeric)
  TO service_role;

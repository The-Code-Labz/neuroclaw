-- ============================================================================
-- library-schema.sql  —  DOCUMENT LIBRARY (verbatim storage layer)
-- Owner: Oracle · apply via Supabase SQL editor (no CLI egress).
-- Target: neuroclaw_kb (custom schema, service_role gated).
-- Idempotent: safe to re-paste.
--
-- WHY THIS IS NOT NOTEBOOKS:
--   Notebooks are a RAG layer: chunk -> embed -> vector search -> synthesized
--   answers with citations. Lossy by design, optimized for "find the relevant
--   bit and summarize".
--
--   The Library is a STORAGE layer: raw file in the bucket, full text pulled
--   on demand through DocuFlow. Verbatim by design, optimized for "give me
--   exactly what the document says".
--
--   They share zero tables. A document can live in the Library without ever
--   being chunked or embedded, and pays none of the RAG cost.
--
-- INVARIANTS:
--   • NO TTL. Library documents are permanent until explicitly deleted.
--     (chat_attachments raw objects expire in 24h — that is the opposite of
--      what a library is for. Do not add an expiry column here.)
--   • NO doc_chunks writes. Nothing here is embedded.
--   • parsed_markdown is a CACHE, not the source of truth. The raw object in
--     the bucket is authoritative and can always be re-parsed byte-exact.
-- ============================================================================

SET search_path TO neuroclaw_kb, public, extensions;

CREATE TABLE IF NOT EXISTS neuroclaw_kb.library_documents (
    id              TEXT PRIMARY KEY,               -- TS-generated UUID
    session_id      TEXT NOT NULL,                  -- provenance stamp (not authz)
    filename        TEXT NOT NULL,
    title           TEXT,                           -- human label; defaults to filename
    mime            TEXT,
    size_bytes      BIGINT,
    content_hash    TEXT NOT NULL,                  -- sha256 of raw bytes; dedupe key

    storage_bucket  TEXT NOT NULL,                  -- 'chat-docs'
    storage_path    TEXT NOT NULL,                  -- library/<hash>.<ext>

    parsed_markdown TEXT,                           -- CACHE of the DocuFlow parse
    parse_status    TEXT NOT NULL DEFAULT 'pending' -- pending | done | failed
                    CHECK (parse_status IN ('pending','done','failed')),
    parse_error     TEXT,
    char_count      BIGINT,                         -- length(parsed_markdown), for listing

    tags            TEXT[] NOT NULL DEFAULT '{}',
    source_kind     TEXT NOT NULL DEFAULT 'file'
                    CHECK (source_kind IN ('file','url')),
    source_url      TEXT,                           -- populated when source_kind='url'

    -- Soft delete. The Library is a shared corpus with no per-row ACL, so an
    -- irreversible cross-principal delete is a real risk (Nightwing gate #5).
    -- deleteLibraryDocument() sets this; a hard purge is an operator action.
    deleted_at      TIMESTAMPTZ,

    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Forward-compatibility guards. CREATE TABLE IF NOT EXISTS above is a no-op if
-- an EARLIER draft of this file was already applied, which would leave newer
-- columns missing and make the deleted_at index below fail with 42703. These
-- make the "safe to re-paste" claim in the header actually true rather than
-- true-only-on-a-virgin-database.
ALTER TABLE neuroclaw_kb.library_documents ADD COLUMN IF NOT EXISTS deleted_at  TIMESTAMPTZ;
ALTER TABLE neuroclaw_kb.library_documents ADD COLUMN IF NOT EXISTS source_url  TEXT;
ALTER TABLE neuroclaw_kb.library_documents ADD COLUMN IF NOT EXISTS char_count  BIGINT;

-- Dedupe: same bytes uploaded twice is the same library document. NOT filtered
-- on deleted_at — a soft-deleted row must still collide so re-adding the same
-- bytes resurrects it instead of creating an orphan duplicate.
CREATE UNIQUE INDEX IF NOT EXISTS library_documents_hash_idx
    ON neuroclaw_kb.library_documents (content_hash);

CREATE INDEX IF NOT EXISTS library_documents_created_idx
    ON neuroclaw_kb.library_documents (created_at DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS library_documents_tags_idx
    ON neuroclaw_kb.library_documents USING GIN (tags);

-- Plain full-text search over the cached markdown. This is deliberately
-- lexical (tsvector), NOT vector search — the Library answers "where does this
-- document literally say X", not "what is semantically similar to X".
CREATE INDEX IF NOT EXISTS library_documents_fts_idx
    ON neuroclaw_kb.library_documents
    USING GIN (to_tsvector('english', coalesce(parsed_markdown, '')));

COMMENT ON TABLE neuroclaw_kb.library_documents
  IS 'Permanent document library. Raw file in bucket + cached full text. No chunking, no embeddings, no TTL. Distinct from doc_notebooks (RAG).';
COMMENT ON COLUMN neuroclaw_kb.library_documents.parsed_markdown
  IS 'CACHE of the DocuFlow parse. The bucket object is authoritative; this can always be regenerated.';

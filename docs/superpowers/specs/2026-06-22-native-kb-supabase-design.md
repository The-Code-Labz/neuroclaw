# Native Supabase Knowledge Base — Archon RAG replacement

**Date:** 2026-06-22
**Status:** Design approved + peer-reviewed (A.S.A.G.I, all findings folded in), pending final spec review
**Branch:** `agent/native-kb-supabase`
**Supersedes:** the **knowledge-base portion** of `.planning/phases/001-supabase-memory-rag/001-SPEC.md` (2026-06-04, never implemented). The memory-migration portion of 001 is explicitly **deferred** (see Relationship to 001 below).

## Problem

Task management has already split from Archon (tasks route to SQLite via
`archon-task-bridge.ts`). The remaining reason NeuroClaw still depends on Archon
is its **RAG knowledge base**: crawled documentation sources, chunked pages, code
examples, and the `rag_search_knowledge_base` / `rag_search_code_examples` /
`rag_get_available_sources` MCP tools.

We want to make that knowledge base **native to NeuroClaw**, backed by Supabase
pgvector, grown by our **existing crawl4ai sidecar**, and seeded with the data
Archon has already crawled — so Archon can be **fully decommissioned**.

## Key finding that shapes this design

NeuroClaw **already has a working hybrid RAG engine** — `memory_index` (SQLite)
with real OpenAI/VoidAI embeddings (`text-embedding-3-small`, 1536-dim) + cosine
similarity blended with an FTS5 lexical pass (`src/memory/`). The retrieval
machinery Archon's RAG provides already exists — it's just pointed at
conversation memories, not crawled docs. This work adds a **document/source KB
layer** plus a **crawl→chunk→embed→index pipeline**, and reuses the existing
embeddings + job-queue + MCP-client infrastructure rather than building new plumbing.

**Reused infrastructure (confirmed against live code):**
- `src/memory/embeddings.ts` — `embedText()`, `text-embedding-3-small`/1536, OpenRouter fallback.
- `src/system/job-worker.ts:469` `_runEmbeddingJob` — already does the exact embed-then-`UPDATE … SET embedding` shape, returns `{ok:false, reason:'embedder_disabled'}` when embedder is null. We **extend** it, not duplicate it.
- `src/mcp/mcp-client.ts` — `callTool()` over StreamableHTTP (+SSE fallback). crawl4ai is reached through this, not raw `fetch()`.
- `openai-client.ts` lazy-client rule — Supabase client mirrors it (no module-scope construction).

## Decisions (locked)

| Decision | Choice | Rationale |
|---|---|---|
| Datastore | **Self-hosted Supabase pgvector on a separate server** (same instance Archon uses) | One Supabase; lets us import Archon's data server-side; real ANN search. Endpoint is their Kong/PostgREST gateway, not `*.supabase.co`. |
| DB schema | **All KB objects live in a dedicated Postgres schema** (default `neuroclaw_kb`, configurable via `KB_DB_SCHEMA`), **not `public`** | User requirement. Schema must be exposed via PostgREST `PGRST_DB_SCHEMAS` + granted to `service_role`; the supabase-js client targets it via `db.schema`. |
| KB tables | **Fresh `neuroclaw_kb.kb_sources` / `kb_pages` / `kb_code_examples`** (we own the schema) | Clean schema with HNSW + hybrid search; per 001 spec design. |
| Existing crawl data | **One-time `INSERT…SELECT` import** `archon_* → neuroclaw_kb.kb_*` (cross-schema, raw SQL) — **⏸️ DEFERRED per user (2026-06-22)** | When run: keeps everything Archon crawled; same model/dims → vectors copy directly. Deferred for now; KB starts empty and grows via crawl. |
| Memory system | **`memory_index` stays SQLite, untouched** | Separate concern; migrating 17k irreplaceable rows is out of scope/higher-risk. |
| Connection | **`@supabase/supabase-js` (new dep) with `db: { schema: KB_DB_SCHEMA }` + our own `match_*` RPCs (in that schema)** | pgvector `<=>` + HNSW via RPC; self-hosted `service_role` key. One client targets one schema; RPCs must live in `neuroclaw_kb` and be exposed. |
| Async embed | **Reuse the existing `embedding_generate` job** (extended with a `target`), **NOT** a new `kb_embed` type | A new job type would need the TS union **and both SQL CHECK constraints** (`db.ts:376`, `db.ts:1123`) **and** a new worker case; reusing `embedding_generate` needs none of that. |
| Crawl transport | **crawl4ai via `src/mcp/mcp-client.ts` `callTool('http://127.0.0.1:7105/mcp', …)`** | The sidecar is a Streamable-HTTP **MCP** server, not REST. Result markdown is unwrapped from the MCP `content[].text` envelope. |
| Capabilities | doc search + code-example search + list sources + crawl-ingest + raw-text-ingest | User selected "all of the above." |
| Cutover | **Coexist now, full decommission later** — build native KB alongside Archon; decommission only after the import runs (or re-crawl is accepted) | Import deferred (2026-06-22); shutting Archon down before then would strand its crawled data. End goal still "don't need Archon." |

## Relationship to 001 spec

`.planning/phases/001-supabase-memory-rag/001-SPEC.md` bundled (a) a full memory
migration SQLite→Supabase and (b) a KB layer. Never built.

- **This spec implements (b)** — adopting 001's fresh-table design
  (`kb_sources`/`kb_pages`/`kb_code_examples`, HNSW `m=16, ef_construction=64`,
  tsvector hybrid, `≤500-token` chunks).
- **This spec defers (a)** — `memory_index` stays SQLite.
- **Divergence from 001's KB plan:** 001 drove the pipeline through new Inngest v4
  functions (`kb_crawl`/`kb_embed`). This spec uses the **existing `job_queue` +
  `embedding_generate`** instead (Inngest Phase 2 is separate + currently blocked).

## Prerequisites (must be done before implementation; verified during de-risk)

1. **`npm install @supabase/supabase-js`** — absent from `package.json` today. Pin
   the version, audit the transitive tree (pulls `@supabase/*` + `node-fetch`/`ws`),
   and confirm `npx tsc --noEmit` still builds under the current Node.
2. **`MEMORY_EMBEDDINGS_ENABLED=true`** — defaults to `false` (`config.ts:576`).
   With it off, `embedText()` returns null and every KB embed no-ops, producing
   **silently unsearchable** rows. Required for new ingests to work. Documented in
   `.env.example`; enforced by the boot guard (Error handling).
3. **`SUPABASE_URL` + `SUPABASE_SERVICE_KEY`** — self-hosted, on a **separate
   server**. The URL is that host's Kong/PostgREST gateway (e.g.
   `http://<host>:8000`); the `service_role` JWT comes from that server's Supabase
   `.env` (`SERVICE_ROLE_KEY`), not Archon's compose `.env`. Placed into
   NeuroClaw's `.env`. **Network reachability** from the NeuroClaw host to that
   server:port is a hard prerequisite (verified in de-risk).
4. **Custom schema exposed to PostgREST** — on the self-hosted Supabase server, add
   `neuroclaw_kb` to `PGRST_DB_SCHEMAS` (comma-separated) and **restart the
   PostgREST/`rest` service** so the schema is reachable over the API; without this
   every `.from()`/`.rpc()` call 404s. Plus `GRANT USAGE ON SCHEMA neuroclaw_kb`
   and table/function privileges to `service_role`.

## Architecture

### Boundaries
- **`memory_index` (SQLite)** — unchanged. Conversation/episodic memory.
- **Knowledge Base (Supabase, NEW)** — document/source RAG, read **and** grown by
  NeuroClaw. New code in `src/kb/`, mirroring `src/memory/`.

### Supabase schema (new tables, in the dedicated `neuroclaw_kb` schema)

All objects below are created **inside `neuroclaw_kb`** (schema-qualified), and the
schema is exposed via `PGRST_DB_SCHEMAS` + granted to `service_role`. The
supabase-js client sets `db.schema = 'neuroclaw_kb'`, so `.from('kb_pages')` /
`.rpc('match_pages')` resolve unqualified against that schema.

- **`kb_sources`** — `source_id` (PK), `title`, `summary`, `total_words`,
  `created_at`, `updated_at`.
- **`kb_pages`** — `id`, `source_id` (FK → `kb_sources`, ON DELETE CASCADE),
  `url`, `chunk_number`, `content`, `metadata` (jsonb), `embedding vector(1536)`,
  `content_search_vector tsvector`; `UNIQUE(url, chunk_number)`;
  `hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`;
  GIN index on `content_search_vector`.
- **`kb_code_examples`** — `id`, `source_id` (FK), `url`, `chunk_number`,
  `content` (code), `summary`, `metadata`, `embedding vector(1536)`; same unique + HNSW.
- **RPCs:** `match_pages(query_embedding, match_count, filter_source)` and
  `match_code_examples(...)` — pgvector cosine + optional source filter; hybrid
  variant blends `content_search_vector` rank when a text query is provided.

### Components

| Unit | Purpose | Depends on |
|---|---|---|
| `src/db/supabase.ts` | Lazy `@supabase/supabase-js` client (self-hosted `service_role` key), **targeting the custom schema** via `createClient(url, key, { db: { schema: config.kb.dbSchema } })`. **No module-scope construction** (dotenv ordering, per `openai-client.ts:37`). | config |
| `src/kb/kb-embeddings.ts` | `embedKbText(text)` — embeds with an **explicitly pinned** `model: 'text-embedding-3-small'`, **not** the `MEMORY_EMBEDDING_MODEL`-derived value, so KB vectors always match imported Archon vectors. | embeddings client, config |
| `src/kb/kb-chunker.ts` | Header/size-aware chunking, ≤500 tokens (~2,000 chars). | — |
| `src/kb/kb-search.ts` | `searchKnowledgeBase()`, `searchCodeExamples()`, `listSources()` via `.rpc()`. | supabase, kb-embeddings |
| `src/kb/kb-ingest.ts` | `ingestKbContent(text, sourceId, url, chunkNumber)` (shared) + `crawlAndIndex(url, opts)` — calls crawl4ai via `mcp-client.callTool('http://127.0.0.1:7105/mcp', 'crawl_page'/'deep_crawl', {url})`, **unwraps `content[].text`**, chunks, upserts `kb_sources` + inserts `kb_pages` (embedding null), then enqueues `embedding_generate` jobs. **Logs every ingest to `hive_mind`** (source URL + caller agent). | supabase, chunker, kb-embeddings, mcp-client, job_queue, hive-mind |
| `embedding_generate` job extension (`job-worker.ts`) | Payload gains `target: 'memory' \| 'kb_pages' \| 'kb_code_examples'` + row id. `_runEmbeddingJob` branches the `UPDATE` target accordingly. Default/absent `target` = existing memory behavior (back-compat). **No `JobType`/CHECK/new-case changes.** | embeddings |
| `src/tools/` entries + adapters | Register `search_knowledge_base`, `search_code_examples`, `list_knowledge_sources`, `crawl_and_index`, `index_content` in the unified registry → both runtime planes (OpenAI Agents SDK + Claude SDK). | registry |
| Config getters (`src/config.ts`) | `KB_ENABLED`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `KB_EMBEDDING_MODEL` (default `text-embedding-3-small`), chunk size, crawl4ai MCP URL. Getter-based. | — |
| `scripts/migrate-archon-kb.ts` | One-time `archon_* → kb_*` import with explicit `source_id` key derivation + row-level embedding verification (see De-risking). | supabase |

### Data flow

**Search:** `search_knowledge_base(query, source?)` → `embedKbText(query)` →
`.rpc('match_pages', …)` → ranked chunks with source attribution.

**Ingest (crawl):** `crawl_and_index(url, {deep?})` → `mcp-client.callTool(crawl4ai /mcp, …)`
→ unwrap `content[].text` markdown → `kb-chunker` (≤500 tok) → `ingestKbContent`
upserts `kb_sources` + inserts `kb_pages` (content first, `embedding` null) →
enqueues one `embedding_generate` job (`target:'kb_pages'`, row id) per chunk →
worker embeds (`embedKbText`) and writes the vector. Logs ingest to `hive_mind`.

**Ingest (raw text):** `index_content(text, label, url?)` → `ingestKbContent`
directly (no crawl). Same embed-via-job path + hive log.

## De-risking (first implementation task — introspect Archon's LIVE Supabase)

0. **Reachability + creds:** locate the self-hosted Supabase host:port and
   `service_role` key on the other server; confirm the NeuroClaw host can reach the
   gateway (a simple authenticated REST/`psql` call succeeds). Note **which schema
   Archon's tables live in** — they may be in `public` or their own schema, which
   determines the cross-schema source for the import. Prefer **`psql`/SQL** for
   introspection + import since one supabase-js client targets a single schema.
1. **Install + audit** `@supabase/supabase-js`; pin version; confirm `tsc` builds.
2. **Embedding parity (hard gate):** dump `archon_settings`/credentials to confirm
   Archon's model is `text-embedding-3-small`. **Row-level**, not just declared
   type: assert a sample `archon_crawled_pages.embedding` is actually 1536-dim and
   non-null, and that `COUNT(embedding) = COUNT(*)` per source table. **STOP and
   reconcile** on any mismatch — imported rows that can never match are worse than
   no import.
3. **Schema + key mapping:** dump DDL of `archon_sources` / `archon_crawled_pages`
   / `archon_code_examples`. Spell out the `source_id` derivation in the import
   script (if Archon uses a UUID PK but `kb_sources.source_id` is a domain/label,
   derive a deterministic key and use the **same** derived key for the
   `kb_pages.source_id` FK so FKs resolve).
4. **Post-import assertion:** per table, `COUNT(*)` AND `COUNT(embedding)` in `kb_*`
   equal the source `archon_*` counts. The script never alters/deletes `archon_*`.

Write findings to `docs/superpowers/specs/2026-06-22-archon-supabase-schema.md`.

## Consumer/plane verification (GATES decommission — do before Archon shutdown)

Archon RAG is **not** referenced anywhere in `src/`; today's RAG consumers are
configured on planes the unified registry does **not** automatically feed:
- `.claude/settings.local.json` allow-list → the **claude-interactive** plane.
- `agy-proxy config.json` → the **agy/antigravity** plane.
- (possibly) a `mcp_servers` DB row → confirm.

The new KB tools register in the unified registry → **OpenAI Agents SDK + Claude
SDK** runtime planes. **Before cutover:** (a) identify which planes/agents actually
invoke Archon RAG today, and (b) confirm the new registry tools surface to those
same planes (via adapters; interactive/agy planes are configured separately and may
need explicit wiring). Decommissioning before this is confirmed risks silently
removing RAG from whichever plane was using it. This is the single most important
pre-shutdown check.

## Error handling

- **Fail-soft tools:** KB tools return empty + error note, never throw — a Supabase
  outage can't crash an agent turn (mirrors memory-system behavior).
- **Boot guard (fail loud):** if `KB_ENABLED=true` while `MEMORY_EMBEDDINGS_ENABLED`
  is false → loud startup error (KB would silently produce unsearchable rows).
- **Embedding-model guard (no false positives):** compare by **dimension (1536)**
  or normalized/suffix model name — **not raw string equality**. The OpenRouter
  fallback returns `openai/text-embedding-3-small` (prefixed) for the same model;
  raw-string comparison would scream mismatch on healthy fallback embeddings.
- **Lazy client:** never construct the Supabase client at module scope.
- **Crawl failures:** `crawl_and_index` reports per-URL failures without aborting a
  deep crawl; partial ingestion allowed + reported.
- **Import safety:** `migrate-archon-kb.ts` verifies counts (incl. `COUNT(embedding)`);
  never deletes/alters `archon_*` tables.

## Security — KB is a global, agent-writable store (poisoning surface)

`crawl_and_index` / `index_content` let an agent ingest attacker-controlled crawled
content that later ranks into another agent's context. Mitigations:
- **Log every ingest to `hive_mind`** with source URL + caller agent id.
- **v1: gate `crawl_and_index` to non-sub-agent callers** (depth 0), per the
  existing sub-agent tool-lockdown precedent. Revisit broader exposure later.

## Cutover (full decommission)

1. Build `kb_*` tables + RPCs; run `migrate-archon-kb.ts`; verify counts + embeddings.
2. Build + verify native KB tools against imported data.
3. **Remove only the Archon RAG/server connection** — drop the `archon` RAG entries
   from `.claude/settings.local.json` and `agy-proxy config.json` (and the
   `mcp_servers` row if present). **PRESERVE the `mcp__archon__manage_task` /
   `mcp__archon__find_tasks` name interceptors in `mcp-registry-adapter.ts:61/84`**
   — task routing to SQLite depends on those names. Do not rip out the bridge.
4. Drop Archon RAG references from Alfred's prompt + `CLAUDE.md`; point agents at
   the new tools (only after the consumer/plane verification above passes).
5. Keep `archon-task-bridge.ts` (independent; tasks already SQLite).
6. Shut down the Archon container. Keep `archon_*` tables as a rollback anchor;
   drop later once the import is confirmed stable.

## Testing

`npx tsc --noEmit` is the primary gate. Smoke script:
- `migrate-archon-kb.ts`: `kb_*` `COUNT(*)` **and** `COUNT(embedding)` match `archon_*`.
- `list_knowledge_sources` returns imported Archon sources.
- `search_knowledge_base` hits known imported content.
- `search_code_examples` hits if `kb_code_examples` populated.
- `crawl_and_index` ingests a small page that becomes searchable (proves MCP-client
  path + `content[].text` unwrap + `embedding_generate(target:'kb_pages')`).
- `index_content` produces a `kb_pages` row (no crawl), embedded via the job.
- Boot guard: `KB_ENABLED=true` + embeddings disabled → loud failure.

E2E verification after a server restart.

## Out of scope (YAGNI)

- Migrating `memory_index` / graph tables to Supabase (deferred; see 001).
- Inngest Phase 2 functions (use existing `job_queue` + `embedding_generate`).
- Re-crawling Archon's sources (imported as-is).
- A dashboard UI for the KB (later phase).
- Contextual-embedding / reranking beyond the `match_*` RPCs.
- Per-agent / per-session KB scoping — KB is global.

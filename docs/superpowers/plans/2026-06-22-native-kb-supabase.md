# Native Supabase Knowledge Base Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Archon's RAG with a native NeuroClaw knowledge base backed by Supabase pgvector — reusing existing embeddings/job-queue/MCP-client infra, grown by the crawl4ai sidecar, seeded by a one-time import of Archon's crawled data — then decommission Archon.

**Architecture:** New `src/kb/` module mirrors `src/memory/`. Fresh `kb_sources`/`kb_pages`/`kb_code_examples` tables live in Archon's existing Supabase project. Async embedding reuses the existing `embedding_generate` job (extended with a `target`), not a new job type. crawl4ai is reached over MCP via `src/mcp/mcp-client.ts`. Five tools register in the unified registry. `memory_index` (SQLite) is untouched.

**Tech Stack:** TypeScript, `@supabase/supabase-js` (new), `better-sqlite3` (existing), `@modelcontextprotocol/sdk` (existing), `zod`, `tsx`. No unit-test framework — `npx tsc --noEmit` + runnable `tsx` smoke scripts are the correctness gates (matches repo convention).

## Global Constraints

- **Embedding model is locked to `text-embedding-3-small` (1536 dims).** Imported Archon vectors are immutable; the live KB embedder MUST match or cosine is meaningless. Compare by dimension/normalized name, never raw string (OpenRouter fallback returns the prefixed `openai/text-embedding-3-small`).
- **`MEMORY_EMBEDDINGS_ENABLED=true` is required** for the KB to work (default is `false`; with it off every embed no-ops and KB rows are silently unsearchable).
- **No new `kb_embed` job type.** A new `JobType` would need the TS union AND both SQL `CHECK` constraints (`db.ts:376` and `db.ts:1123`) AND a new worker case. Reuse `embedding_generate` with a `target` field instead.
- **crawl4ai is a Streamable-HTTP MCP server** at `http://127.0.0.1:7105/mcp` — call it via `mcp-client.callTool(...)`, never `fetch()`.
- **Lazy Supabase client** — never construct it at module scope (dotenv ordering, per `openai-client.ts:37`).
- **Self-hosted Supabase on a separate server.** `SUPABASE_URL` is that host's Kong/PostgREST gateway (e.g. `http://<host>:8000`), not `*.supabase.co`; the `service_role` key is from that server's Supabase `.env` (`SERVICE_ROLE_KEY`). Network reachability from the NeuroClaw host is a hard prerequisite.
- **All KB objects live in a dedicated schema `neuroclaw_kb` (configurable `KB_DB_SCHEMA`), never `public`.** The schema must be added to PostgREST's `PGRST_DB_SCHEMAS` and the service restarted, plus `GRANT USAGE`/privileges to `service_role`, or every `.from()`/`.rpc()` 404s. The supabase-js client targets it via `db: { schema }`, so in-code calls stay unqualified (`.from('kb_pages')`).
- **KB tools fail soft** — return `{ ok:false, error }`, never throw, so a Supabase outage can't crash an agent turn.
- **The `mcp__archon__manage_task` / `mcp__archon__find_tasks` interceptors in `mcp-registry-adapter.ts` MUST survive decommission** — task routing to SQLite depends on those tool names.
- **Worktree discipline:** all work happens on branch `agent/native-kb-supabase` in `/home/nclaw-worktrees/native-kb-supabase`. `git add <specific files>` only — never `git add -A`.

---

### Task 1: Dependency install + live Archon Supabase introspection (de-risk gate)

This task is a HARD GATE. If embedding model or dimensions don't match, STOP and reconcile before any further task.

**Files:**
- Modify: `package.json` (add `@supabase/supabase-js`)
- Create: `scripts/introspect-archon.ts`
- Create: `docs/superpowers/specs/2026-06-22-archon-supabase-schema.md` (findings output)
- Modify: `.env` (local only, not committed — `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`)

**Interfaces:**
- Produces: confirmed `SUPABASE_URL`/`SUPABASE_SERVICE_KEY` in `.env`; verified table names + `source_id` PK type + embedding model/dim; the findings doc.

- [ ] **Step 1: Install and pin the Supabase client**

Run:
```bash
cd /home/nclaw-worktrees/native-kb-supabase
npm install @supabase/supabase-js@2
```
Expected: `package.json` gains `"@supabase/supabase-js": "^2.x"` under dependencies; install completes without peer-dep errors.

- [ ] **Step 2: Confirm it builds under current tsc**

Run: `npx tsc --noEmit`
Expected: PASS (same pre-existing `vision-service.ts` error as baseline is acceptable; no NEW errors).

- [ ] **Step 3: Put the self-hosted Supabase credentials into `.env` + confirm reachability**

The Supabase instance is **self-hosted on a separate server**. `SUPABASE_URL` is that host's Kong/PostgREST gateway (e.g. `http://<host>:8000` or an internal/VPN hostname); `SUPABASE_SERVICE_KEY` is the `SERVICE_ROLE_KEY` from that server's Supabase `.env`. Ask the user for these (and the `ARCHON_DB_SCHEMA` — the schema Archon's tables live in, often `public`). Add to `/home/neuroclaw-v1/.env`:
```
SUPABASE_URL=http://<host>:8000
SUPABASE_SERVICE_KEY=<self-hosted service_role JWT>
ARCHON_DB_SCHEMA=public            # the schema holding archon_* tables (confirm in Step 5)
```
Then confirm the NeuroClaw host can reach it:
```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$SUPABASE_URL/rest/v1/" -H "apikey: $SUPABASE_SERVICE_KEY"
```
Expected: `200`. A timeout/connection-refused means a firewall/VPN/route issue — STOP and resolve network access before proceeding (nothing downstream works without it).

- [ ] **Step 4: Write the introspection script**

Create `scripts/introspect-archon.ts`:
```ts
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_KEY;
if (!url || !key) { console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_KEY'); process.exit(1); }

// Archon's tables may live in a custom schema; target it so .from() resolves.
const archonSchema = process.env.ARCHON_DB_SCHEMA?.trim() || 'public';
const sb = createClient(url, key, { auth: { persistSession: false }, db: { schema: archonSchema } });

async function count(table: string, embeddingCol?: string) {
  const total = await sb.from(table).select('*', { count: 'exact', head: true });
  let withEmb: number | null = null;
  if (embeddingCol) {
    const r = await sb.from(table).select('*', { count: 'exact', head: true }).not(embeddingCol, 'is', null);
    withEmb = r.count ?? null;
  }
  return { total: total.count ?? null, withEmb, error: total.error?.message ?? null };
}

(async () => {
  // Archon table names vary by version; probe the common ones.
  for (const t of ['archon_sources', 'archon_crawled_pages', 'archon_code_examples', 'sources', 'crawled_pages', 'code_examples']) {
    console.log(t, await count(t, t.includes('page') || t.includes('example') ? 'embedding' : undefined));
  }
  // Embedding model + a sample row's vector length.
  const settings = await sb.from('archon_settings').select('*').limit(50);
  console.log('archon_settings:', settings.error ? settings.error.message : JSON.stringify(settings.data));
  const sample = await sb.from('archon_crawled_pages').select('id, source_id, url, embedding').limit(1);
  if (!sample.error && sample.data?.[0]) {
    const emb = sample.data[0].embedding as unknown;
    const dim = Array.isArray(emb) ? emb.length : (typeof emb === 'string' ? JSON.parse(emb).length : 'unknown');
    console.log('sample source_id:', sample.data[0].source_id, 'embedding dim:', dim);
  } else {
    console.log('sample crawled_pages error:', sample.error?.message);
  }
})();
```

- [ ] **Step 5: Run introspection and verify the embedding contract**

Run: `npx tsx scripts/introspect-archon.ts`
Expected output establishes, and you MUST confirm:
- The real table names (e.g. `archon_crawled_pages` vs `crawled_pages`).
- Embedding model is `text-embedding-3-small` (from `archon_settings`).
- Sample `embedding dim: 1536`.
- For pages/code tables, `withEmb === total` (every row has a vector).

**HARD GATE:** if the model is not `text-embedding-3-small`, or dim ≠ 1536, or `withEmb !== total`, STOP. Record the discrepancy in the findings doc and surface it to the user before proceeding.

- [ ] **Step 6: Record findings**

Create `docs/superpowers/specs/2026-06-22-archon-supabase-schema.md` documenting: confirmed table names, `source_id` column type (UUID vs text/domain), embedding model + dim, row counts, and the column list of each `archon_*` table (needed for the import in Task 10).

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json scripts/introspect-archon.ts
git add -f docs/superpowers/specs/2026-06-22-archon-supabase-schema.md
git commit -m "feat(kb): add supabase client + Archon Supabase introspection (de-risk gate)"
```

---

### Task 2: Config section + lazy Supabase client

**Files:**
- Modify: `src/config.ts` (add `get kb()` after the `embeddings` getter ~line 585)
- Create: `src/db/supabase.ts`
- Create: `scripts/kb-smoke-connect.ts`

**Interfaces:**
- Produces: `config.kb` → `{ enabled, supabaseUrl, supabaseServiceKey, embeddingModel, chunkMaxChars, crawl4aiUrl, matchCount }`; `getSupabase(): SupabaseClient` (lazy singleton).

- [ ] **Step 1: Add the `kb` config getter**

In `src/config.ts`, immediately after the `get embeddings()` block (ends ~line 585), add:
```ts
  get kb() {
    return {
      enabled:            (process.env.KB_ENABLED ?? 'false').trim().toLowerCase() === 'true',
      supabaseUrl:        process.env.SUPABASE_URL?.trim() || '',
      supabaseServiceKey: process.env.SUPABASE_SERVICE_KEY?.trim() || '',
      // Dedicated schema for all KB objects (must be exposed via PGRST_DB_SCHEMAS).
      dbSchema:           process.env.KB_DB_SCHEMA?.trim() || 'neuroclaw_kb',
      // Locked: must match the model used for imported Archon vectors.
      embeddingModel:     process.env.KB_EMBEDDING_MODEL?.trim() || 'text-embedding-3-small',
      chunkMaxChars:      parseInt(process.env.KB_CHUNK_MAX_CHARS ?? '2000', 10), // ~500 tokens
      crawl4aiUrl:        process.env.KB_CRAWL4AI_URL?.trim() || 'http://127.0.0.1:7105/mcp',
      matchCount:         parseInt(process.env.KB_MATCH_COUNT ?? '5', 10),
    };
  },
```

- [ ] **Step 2: Create the lazy Supabase client**

Create `src/db/supabase.ts`:
```ts
// Lazy Supabase client for the knowledge base. MUST stay lazy so dotenv loads
// before we read env vars (same rule as agent/openai-client.ts).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { config } from '../config';

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (!client) {
    const { supabaseUrl, supabaseServiceKey } = config.kb;
    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error('kb: SUPABASE_URL / SUPABASE_SERVICE_KEY not configured');
    }
    client = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      // Target the dedicated KB schema so .from()/.rpc() resolve unqualified.
      db: { schema: config.kb.dbSchema },
    });
  }
  return client;
}

/** Test seam: drop the cached client (e.g. after a config hot-reload). */
export function resetSupabase(): void { client = null; }
```

- [ ] **Step 3: Write a connectivity smoke script**

The client targets `neuroclaw_kb`, which doesn't exist until Task 3 — so this proves only that the gateway is reachable AND auth is valid. A structured PostgREST error (e.g. PGRST106 "schema must be one of…") still proves connectivity; a thrown network error or a 401 is the real failure.

Create `scripts/kb-smoke-connect.ts`:
```ts
import 'dotenv/config';
import { getSupabase } from '../src/db/supabase';

(async () => {
  try {
    const sb = getSupabase();
    const r = await sb.from('kb_sources').select('*', { count: 'exact', head: true });
    if (r.error) {
      // Reached PostgREST with valid auth, but schema/table not set up yet — expected pre-Task-3.
      console.log('REACHABLE (auth ok), PostgREST says:', r.error.code, r.error.message);
      process.exit(0);
    }
    console.log('OK: connected + schema exposed, kb_sources count =', r.count);
  } catch (err) {
    console.error('FAIL (network/auth):', (err as Error).message);
    process.exit(1);
  }
})();
```

- [ ] **Step 4: Run smoke + tsc**

Run: `KB_ENABLED=true npx tsx scripts/kb-smoke-connect.ts && npx tsc --noEmit`
Expected: `REACHABLE (auth ok) …` (pre-Task-3) or `OK: connected + schema exposed …` (post-Task-3); tsc passes. A `FAIL (network/auth)` means the URL/key/route is wrong — fix before continuing.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/db/supabase.ts scripts/kb-smoke-connect.ts
git commit -m "feat(kb): config.kb getter + lazy supabase client"
```

---

### Task 3: Supabase KB schema + match RPCs

**Files:**
- Create: `sql/kb-schema.sql`

**Interfaces:**
- Produces (in Supabase): tables `kb_sources`, `kb_pages`, `kb_code_examples`; RPCs `match_pages(query_embedding, match_count, filter_source)` and `match_code_examples(query_embedding, match_count, filter_source)`.

- [ ] **Step 1: Write the schema SQL**

Create `sql/kb-schema.sql`. All objects are created in the dedicated `neuroclaw_kb` schema via `search_path` (the `vector` type resolves from Supabase's `extensions` schema, which is on the default search_path in self-hosted Supabase):
```sql
create schema if not exists neuroclaw_kb;
create extension if not exists vector with schema extensions;
set search_path to neuroclaw_kb, public, extensions;

create table if not exists kb_sources (
  source_id   text primary key,
  title       text,
  summary     text,
  total_words integer default 0,
  created_at  timestamptz default now(),
  updated_at  timestamptz default now()
);

create table if not exists kb_pages (
  id                   bigint generated by default as identity primary key,
  source_id            text not null references kb_sources(source_id) on delete cascade,
  url                  text not null,
  chunk_number         integer not null,
  content              text not null,
  metadata             jsonb default '{}'::jsonb,
  embedding            vector(1536),
  content_search_vector tsvector generated always as (to_tsvector('english', content)) stored,
  created_at           timestamptz default now(),
  unique(url, chunk_number)
);

create table if not exists kb_code_examples (
  id           bigint generated by default as identity primary key,
  source_id    text not null references kb_sources(source_id) on delete cascade,
  url          text not null,
  chunk_number integer not null,
  content      text not null,
  summary      text,
  metadata     jsonb default '{}'::jsonb,
  embedding    vector(1536),
  created_at   timestamptz default now(),
  unique(url, chunk_number)
);

create index if not exists kb_pages_embedding_idx
  on kb_pages using hnsw (embedding vector_cosine_ops) with (m = 16, ef_construction = 64);
create index if not exists kb_pages_fts_idx
  on kb_pages using gin (content_search_vector);
create index if not exists kb_code_embedding_idx
  on kb_code_examples using hnsw (embedding vector_cosine_ops) with (m = 16, ef_construction = 64);

create or replace function match_pages(
  query_embedding vector(1536),
  match_count int default 5,
  filter_source text default null
) returns table (
  id bigint, source_id text, url text, chunk_number int,
  content text, metadata jsonb, similarity float
) language plpgsql as $$
begin
  return query
  select p.id, p.source_id, p.url, p.chunk_number, p.content, p.metadata,
         1 - (p.embedding <=> query_embedding) as similarity
  from kb_pages p
  where p.embedding is not null
    and (filter_source is null or p.source_id = filter_source)
  order by p.embedding <=> query_embedding
  limit match_count;
end; $$;

create or replace function match_code_examples(
  query_embedding vector(1536),
  match_count int default 5,
  filter_source text default null
) returns table (
  id bigint, source_id text, url text, chunk_number int,
  content text, summary text, metadata jsonb, similarity float
) language plpgsql as $$
begin
  return query
  select c.id, c.source_id, c.url, c.chunk_number, c.content, c.summary, c.metadata,
         1 - (c.embedding <=> query_embedding) as similarity
  from kb_code_examples c
  where c.embedding is not null
    and (filter_source is null or c.source_id = filter_source)
  order by c.embedding <=> query_embedding
  limit match_count;
end; $$;

-- Privileges: the self-hosted service_role must use + read/write the schema + run RPCs.
grant usage on schema neuroclaw_kb to service_role;
grant all on all tables in schema neuroclaw_kb to service_role;
grant all on all sequences in schema neuroclaw_kb to service_role;
grant execute on all functions in schema neuroclaw_kb to service_role;
alter default privileges in schema neuroclaw_kb grant all on tables to service_role;
alter default privileges in schema neuroclaw_kb grant execute on functions to service_role;
```

- [ ] **Step 2: Apply the schema on the self-hosted server**

Run the SQL against the self-hosted Postgres — via the Studio SQL editor or `psql` (e.g. `psql "$SUPABASE_DB_URL" -f sql/kb-schema.sql`). This is on the separate server; ask the user to run it (or to give DB access) if you can't reach Postgres directly.

- [ ] **Step 3: Expose the `neuroclaw_kb` schema to PostgREST**

On the self-hosted Supabase server, add the schema to PostgREST's exposed schemas and restart the service (per the `configure-postgrest-new-schema` procedure):
- Edit the `rest`/PostgREST env: `PGRST_DB_SCHEMAS=public,storage,graphql_public,neuroclaw_kb` (append `,neuroclaw_kb` to the existing comma-separated list — do not drop existing entries).
- Restart: `docker compose restart rest` (or restart the whole Supabase stack).

This is a config change on the other server — ask the user to do it if you lack access. Without it, the client gets PGRST106 "schema must be one of…".

- [ ] **Step 4: Verify tables + RPCs are reachable through the API**

Run: `KB_ENABLED=true npx tsx -e "import 'dotenv/config'; import('./src/db/supabase').then(async ({getSupabase})=>{const sb=getSupabase(); for(const t of ['kb_sources','kb_pages','kb_code_examples']){const r=await sb.from(t).select('*',{count:'exact',head:true}); console.log(t, r.error?.message ?? 'ok count='+r.count);}})"`
Expected: each table prints `ok count=0`. A PGRST106 error here means the schema isn't exposed yet (redo Step 3); a "permission denied" means grants didn't apply (re-run the grant block).

- [ ] **Step 5: Commit**

```bash
git add sql/kb-schema.sql
git commit -m "feat(kb): supabase kb schema (neuroclaw_kb) + match RPCs + grants"
```

---

### Task 4: KB embeddings wrapper (pinned model + health guard)

**Files:**
- Create: `src/kb/kb-embeddings.ts`
- Create: `scripts/kb-smoke-embed.ts`

**Interfaces:**
- Consumes: `embedText` from `src/memory/embeddings.ts`; `config.kb`, `config.embeddings`.
- Produces: `embedKbText(text: string): Promise<number[] | null>` (returns a plain `number[]` ready for the pgvector RPC, or null); `assertKbEmbeddingHealthy(): void` (throws on misconfig).

- [ ] **Step 1: Implement the wrapper**

Create `src/kb/kb-embeddings.ts`:
```ts
// KB embeddings. Reuses memory/embeddings.embedText but enforces the locked
// model + dimension so KB vectors stay comparable to imported Archon vectors.
import { embedText } from '../memory/embeddings';
import { config } from '../config';
import { logger } from '../utils/logger';

const EXPECTED_DIM = 1536;

/** Normalize "openai/text-embedding-3-small" → "text-embedding-3-small". */
function normalizeModel(m: string): string {
  return m.includes('/') ? m.split('/').pop()! : m;
}

/**
 * Fail-loud config check. Call once at boot when KB is enabled.
 * Guards against the two silent-failure modes: embeddings globally disabled,
 * and a live model that won't match imported Archon vectors.
 */
export function assertKbEmbeddingHealthy(): void {
  if (!config.kb.enabled) return;
  if (!config.embeddings.enabled) {
    throw new Error('kb: KB_ENABLED=true but MEMORY_EMBEDDINGS_ENABLED is false — KB rows would never get embeddings. Enable embeddings or disable KB.');
  }
  if (normalizeModel(config.embeddings.model) !== normalizeModel(config.kb.embeddingModel)) {
    throw new Error(`kb: live embedding model "${config.embeddings.model}" != KB model "${config.kb.embeddingModel}". New vectors would not match imported Archon vectors.`);
  }
}

/** Embed text for the KB. Returns a number[] for the pgvector RPC, or null. */
export async function embedKbText(text: string): Promise<number[] | null> {
  const res = await embedText(text);
  if (!res) return null;
  if (res.vector.length !== EXPECTED_DIM) {
    logger.warn('kb: unexpected embedding dim', { got: res.vector.length, expected: EXPECTED_DIM });
    return null;
  }
  if (normalizeModel(res.model) !== normalizeModel(config.kb.embeddingModel)) {
    logger.warn('kb: embedding model mismatch at runtime', { got: res.model, expected: config.kb.embeddingModel });
    return null;
  }
  return Array.from(res.vector);
}
```

- [ ] **Step 2: Smoke test the embedder**

Create `scripts/kb-smoke-embed.ts`:
```ts
import 'dotenv/config';
import { embedKbText, assertKbEmbeddingHealthy } from '../src/kb/kb-embeddings';

(async () => {
  assertKbEmbeddingHealthy();
  const v = await embedKbText('NeuroClaw knowledge base smoke test sentence.');
  if (!v) { console.error('FAIL: null embedding (embeddings disabled or API error)'); process.exit(1); }
  console.log('OK: dim =', v.length, 'first =', v[0]);
})();
```

- [ ] **Step 3: Run smoke + tsc**

Run: `KB_ENABLED=true MEMORY_EMBEDDINGS_ENABLED=true npx tsx scripts/kb-smoke-embed.ts && npx tsc --noEmit`
Expected: `OK: dim = 1536 ...`; tsc passes.

- [ ] **Step 4: Verify the guard fails loud**

Run: `KB_ENABLED=true MEMORY_EMBEDDINGS_ENABLED=false npx tsx scripts/kb-smoke-embed.ts; echo "exit=$?"`
Expected: throws "MEMORY_EMBEDDINGS_ENABLED is false"; `exit=1`.

- [ ] **Step 5: Commit**

```bash
git add src/kb/kb-embeddings.ts scripts/kb-smoke-embed.ts
git commit -m "feat(kb): pinned-model embeddings wrapper + fail-loud health guard"
```

---

### Task 5: Markdown chunker

**Files:**
- Create: `src/kb/kb-chunker.ts`
- Create: `scripts/kb-smoke-chunk.ts`

**Interfaces:**
- Consumes: `config.kb.chunkMaxChars`.
- Produces: `chunkMarkdown(md: string, maxChars?: number): string[]` — splits on headers/paragraph boundaries, never exceeds `maxChars`, drops empty chunks.

- [ ] **Step 1: Implement the chunker**

Create `src/kb/kb-chunker.ts`:
```ts
// Header/size-aware markdown chunking. Keeps chunks <= maxChars (~500 tokens)
// and prefers splitting on markdown headers, then blank lines, then hard length.
import { config } from '../config';

export function chunkMarkdown(md: string, maxChars = config.kb.chunkMaxChars): string[] {
  const text = (md ?? '').trim();
  if (!text) return [];
  // Split into blocks on headers (keep the header with its section) and blank lines.
  const blocks = text.split(/\n(?=#{1,6}\s)/g).flatMap(sec => sec.split(/\n{2,}/g));
  const chunks: string[] = [];
  let cur = '';
  const push = () => { const t = cur.trim(); if (t) chunks.push(t); cur = ''; };

  for (const block of blocks) {
    const b = block.trim();
    if (!b) continue;
    if (b.length > maxChars) {
      push();
      // Hard-split an oversized block on whitespace.
      for (let i = 0; i < b.length; i += maxChars) chunks.push(b.slice(i, i + maxChars).trim());
      continue;
    }
    if (cur.length + b.length + 2 > maxChars) push();
    cur += (cur ? '\n\n' : '') + b;
  }
  push();
  return chunks.filter(Boolean);
}
```

- [ ] **Step 2: Smoke test chunk bounds**

Create `scripts/kb-smoke-chunk.ts`:
```ts
import { chunkMarkdown } from '../src/kb/kb-chunker';

const md = '# Title\n\n' + 'word '.repeat(800) + '\n\n## Section\n\nShort para.';
const chunks = chunkMarkdown(md, 500);
const tooBig = chunks.filter(c => c.length > 500);
if (chunks.length < 2) { console.error('FAIL: expected multiple chunks, got', chunks.length); process.exit(1); }
if (tooBig.length) { console.error('FAIL: chunk exceeds maxChars', tooBig.map(c => c.length)); process.exit(1); }
console.log('OK: chunks =', chunks.length, 'max len =', Math.max(...chunks.map(c => c.length)));
```

- [ ] **Step 3: Run smoke + tsc**

Run: `npx tsx scripts/kb-smoke-chunk.ts && npx tsc --noEmit`
Expected: `OK: chunks = <n> max len <= 500`; tsc passes.

- [ ] **Step 4: Commit**

```bash
git add src/kb/kb-chunker.ts scripts/kb-smoke-chunk.ts
git commit -m "feat(kb): header/size-aware markdown chunker"
```

---

### Task 6: Extend `embedding_generate` job for KB targets

**Files:**
- Modify: `src/db.ts` (`EmbeddingGeneratePayload`, ~line 4100)
- Modify: `src/system/job-worker.ts` (`_runEmbeddingJob`, ~line 469)

**Interfaces:**
- Consumes: existing `enqueueJob('embedding_generate', payload)`.
- Produces: `EmbeddingGeneratePayload` now `{ memoryIndexId?: string; text: string; target?: 'memory' | 'kb_pages' | 'kb_code_examples'; rowId?: number }`. Absent `target` ⇒ existing memory behavior (back-compat). KB targets write the vector to Supabase.

- [ ] **Step 1: Extend the payload type**

In `src/db.ts`, replace the `EmbeddingGeneratePayload` interface (~4100):
```ts
export interface EmbeddingGeneratePayload {
  /** Memory path (existing behavior). Required when target is 'memory'/absent. */
  memoryIndexId?: string;
  text:           string;
  /** KB path. When set, the vector is written to Supabase instead of SQLite. */
  target?:        'memory' | 'kb_pages' | 'kb_code_examples';
  /** Supabase row id for KB targets. */
  rowId?:         number;
}
```

- [ ] **Step 2: Branch the worker on target**

In `src/system/job-worker.ts`, replace `_runEmbeddingJob` (~469):
```ts
async function _runEmbeddingJob(payload: EmbeddingGeneratePayload): Promise<string> {
  // KB targets write to Supabase; default/'memory' keeps the original SQLite path.
  if (payload.target === 'kb_pages' || payload.target === 'kb_code_examples') {
    const { embedKbText } = await import('../kb/kb-embeddings');
    const vector = await embedKbText(payload.text);
    if (!vector) return JSON.stringify({ ok: false, reason: 'embedder_disabled' });
    const { getSupabase } = await import('../db/supabase');
    const { error } = await getSupabase()
      .from(payload.target)
      .update({ embedding: vector })
      .eq('id', payload.rowId!);
    if (error) throw new Error(`kb embed: ${error.message}`);
    return JSON.stringify({ ok: true, target: payload.target, rowId: payload.rowId });
  }

  const { embedText, packVector } = await import('../memory/embeddings');
  const result = await embedText(payload.text);
  if (!result) return JSON.stringify({ ok: false, reason: 'embedder_disabled' });

  const { getDb } = await import('../db');
  getDb().prepare('UPDATE memory_index SET embedding = ?, embedding_model = ? WHERE id = ?')
    .run(packVector(result.vector), result.model, payload.memoryIndexId);
  return JSON.stringify({ ok: true, model: result.model });
}
```

- [ ] **Step 3: tsc**

Run: `npx tsc --noEmit`
Expected: PASS. (Confirms `memoryIndexId` becoming optional didn't break the existing memory enqueue call sites — they always pass it.)

- [ ] **Step 4: Commit**

```bash
git add src/db.ts src/system/job-worker.ts
git commit -m "feat(kb): reuse embedding_generate job for kb_pages/kb_code_examples targets"
```

---

### Task 7: KB ingest (raw text + crawl4ai) + hive action

**Files:**
- Modify: `src/system/hive-mind.ts` (add `'kb_ingested'` to `HiveAction`, ~line 29)
- Create: `src/kb/kb-ingest.ts`
- Create: `scripts/kb-smoke-ingest.ts`

**Interfaces:**
- Consumes: `getSupabase`, `chunkMarkdown`, `enqueueJob`, `mcp-client.callTool`, `logHive`, `config.kb`.
- Produces:
  - `ingestKbContent(opts: { text: string; sourceId: string; url: string; title?: string; callerAgentId?: string | null; kind?: 'page' | 'code'; summary?: string }): Promise<{ ok: boolean; chunks: number; error?: string }>`
  - `crawlAndIndex(opts: { url: string; deep?: boolean; callerAgentId?: string | null }): Promise<{ ok: boolean; sourceId: string; pages: number; chunks: number; error?: string }>`

- [ ] **Step 1: Add the hive action**

In `src/system/hive-mind.ts`, add to the `HiveAction` union (after `'skill_created'` or any existing entry):
```ts
  | 'kb_ingested'
```

- [ ] **Step 2: Implement ingest**

Create `src/kb/kb-ingest.ts`:
```ts
// KB ingestion: raw text and crawl4ai-driven. Writes content rows to Supabase,
// then enqueues embedding_generate jobs (target = kb_pages/kb_code_examples).
import { getSupabase } from '../db/supabase';
import { chunkMarkdown } from './kb-chunker';
import { enqueueJob } from '../db';
import { callTool } from '../mcp/mcp-client';
import { logHive } from '../system/hive-mind';
import { config } from '../config';
import { logger } from '../utils/logger';

/** Derive a stable text source_id from a URL host (matches kb_sources PK = text). */
export function deriveSourceId(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

export async function ingestKbContent(opts: {
  text: string; sourceId: string; url: string; title?: string;
  callerAgentId?: string | null; kind?: 'page' | 'code'; summary?: string;
}): Promise<{ ok: boolean; chunks: number; error?: string }> {
  const sb = getSupabase();
  const table = opts.kind === 'code' ? 'kb_code_examples' : 'kb_pages';
  try {
    // Upsert the source row.
    const { error: srcErr } = await sb.from('kb_sources')
      .upsert({ source_id: opts.sourceId, title: opts.title ?? opts.sourceId, updated_at: new Date().toISOString() },
              { onConflict: 'source_id' });
    if (srcErr) return { ok: false, chunks: 0, error: srcErr.message };

    const chunks = chunkMarkdown(opts.text);
    if (!chunks.length) return { ok: true, chunks: 0 };

    const rows = chunks.map((content, i) => ({
      source_id: opts.sourceId, url: opts.url, chunk_number: i, content,
      ...(opts.kind === 'code' && opts.summary ? { summary: opts.summary } : {}),
    }));
    const { data, error } = await sb.from(table)
      .upsert(rows, { onConflict: 'url,chunk_number' })
      .select('id, content');
    if (error) return { ok: false, chunks: 0, error: error.message };

    for (const r of data ?? []) {
      enqueueJob('embedding_generate', { text: r.content as string, target: table, rowId: r.id as number });
    }
    logHive('kb_ingested', `kb: ingested ${rows.length} chunk(s) from ${opts.url}`, opts.callerAgentId ?? undefined,
            { url: opts.url, sourceId: opts.sourceId, table, chunks: rows.length });
    return { ok: true, chunks: rows.length };
  } catch (err) {
    logger.warn('kb: ingestKbContent failed', { url: opts.url, err: (err as Error).message });
    return { ok: false, chunks: 0, error: (err as Error).message };
  }
}

export async function crawlAndIndex(opts: {
  url: string; deep?: boolean; callerAgentId?: string | null;
}): Promise<{ ok: boolean; sourceId: string; pages: number; chunks: number; error?: string }> {
  const sourceId = deriveSourceId(opts.url);
  try {
    const toolName = opts.deep ? 'deep_crawl' : 'crawl_page';
    const args = opts.deep ? { url: opts.url } : { url: opts.url, format: 'markdown' };
    // callTool unwraps content[].text; crawl_page returns a markdown string.
    const result = await callTool(config.kb.crawl4aiUrl, toolName, args);
    const markdown = typeof result === 'string' ? result
      : (result && typeof result === 'object' && 'markdown' in result ? String((result as Record<string, unknown>).markdown)
      : JSON.stringify(result));
    if (!markdown || !markdown.trim()) return { ok: false, sourceId, pages: 0, chunks: 0, error: 'empty crawl result' };

    const res = await ingestKbContent({ text: markdown, sourceId, url: opts.url, title: sourceId, callerAgentId: opts.callerAgentId, kind: 'page' });
    return { ok: res.ok, sourceId, pages: 1, chunks: res.chunks, error: res.error };
  } catch (err) {
    logger.warn('kb: crawlAndIndex failed', { url: opts.url, err: (err as Error).message });
    return { ok: false, sourceId, pages: 0, chunks: 0, error: (err as Error).message };
  }
}
```

- [ ] **Step 3: Smoke test raw-text ingest end to end**

Create `scripts/kb-smoke-ingest.ts`:
```ts
import 'dotenv/config';
import { ingestKbContent } from '../src/kb/kb-ingest';
import { claimNextJob } from '../src/db';
import { runJob } from '../src/system/job-worker'; // if not exported, inline _runEmbeddingJob via enqueue + worker tick

(async () => {
  const r = await ingestKbContent({
    text: '# Smoke\n\n' + 'NeuroClaw KB ingest smoke paragraph. '.repeat(20),
    sourceId: 'smoke.local', url: 'https://smoke.local/test', title: 'Smoke',
  });
  console.log('ingest:', r);
  if (!r.ok || r.chunks < 1) process.exit(1);
  console.log('OK: enqueued embedding jobs for', r.chunks, 'chunk(s).');
})();
```
(If `runJob` is not exported from job-worker, drop that import — this smoke only needs to prove rows + jobs are created; embedding is verified in Task 8's search smoke after the worker runs.)

- [ ] **Step 4: Run smoke + tsc**

Run: `KB_ENABLED=true MEMORY_EMBEDDINGS_ENABLED=true npx tsx scripts/kb-smoke-ingest.ts && npx tsc --noEmit`
Expected: `ingest: { ok: true, chunks: >=1 }`; tsc passes. Confirm in Supabase that `kb_pages` has rows for `https://smoke.local/test`.

- [ ] **Step 5: Commit**

```bash
git add src/system/hive-mind.ts src/kb/kb-ingest.ts scripts/kb-smoke-ingest.ts
git commit -m "feat(kb): ingest (raw text + crawl4ai via mcp-client) + kb_ingested hive action"
```

---

### Task 8: KB search (semantic docs, code, list sources)

**Files:**
- Create: `src/kb/kb-search.ts`
- Create: `scripts/kb-smoke-search.ts`

**Interfaces:**
- Consumes: `getSupabase`, `embedKbText`, `config.kb`.
- Produces:
  - `searchKnowledgeBase(query: string, opts?: { source?: string; limit?: number }): Promise<{ ok: boolean; results: Array<{ url: string; source_id: string; content: string; similarity: number }>; error?: string }>`
  - `searchCodeExamples(query, opts?)` — same shape, with `summary`.
  - `listSources(): Promise<{ ok: boolean; sources: Array<{ source_id: string; title: string; summary: string | null }>; error?: string }>`

- [ ] **Step 1: Implement search**

Create `src/kb/kb-search.ts`:
```ts
import { getSupabase } from '../db/supabase';
import { embedKbText } from './kb-embeddings';
import { config } from '../config';
import { logger } from '../utils/logger';

export async function searchKnowledgeBase(query: string, opts?: { source?: string; limit?: number }) {
  try {
    const embedding = await embedKbText(query);
    if (!embedding) return { ok: false, results: [], error: 'embedding unavailable' };
    const { data, error } = await getSupabase().rpc('match_pages', {
      query_embedding: embedding,
      match_count: opts?.limit ?? config.kb.matchCount,
      filter_source: opts?.source ?? null,
    });
    if (error) return { ok: false, results: [], error: error.message };
    return { ok: true, results: (data ?? []) as Array<{ url: string; source_id: string; content: string; similarity: number }> };
  } catch (err) {
    logger.warn('kb: searchKnowledgeBase failed', { err: (err as Error).message });
    return { ok: false, results: [], error: (err as Error).message };
  }
}

export async function searchCodeExamples(query: string, opts?: { source?: string; limit?: number }) {
  try {
    const embedding = await embedKbText(query);
    if (!embedding) return { ok: false, results: [], error: 'embedding unavailable' };
    const { data, error } = await getSupabase().rpc('match_code_examples', {
      query_embedding: embedding,
      match_count: opts?.limit ?? config.kb.matchCount,
      filter_source: opts?.source ?? null,
    });
    if (error) return { ok: false, results: [], error: error.message };
    return { ok: true, results: (data ?? []) as Array<{ url: string; source_id: string; content: string; summary: string; similarity: number }> };
  } catch (err) {
    logger.warn('kb: searchCodeExamples failed', { err: (err as Error).message });
    return { ok: false, results: [], error: (err as Error).message };
  }
}

export async function listSources() {
  try {
    const { data, error } = await getSupabase().from('kb_sources')
      .select('source_id, title, summary').order('source_id');
    if (error) return { ok: false, sources: [], error: error.message };
    return { ok: true, sources: (data ?? []) as Array<{ source_id: string; title: string; summary: string | null }> };
  } catch (err) {
    logger.warn('kb: listSources failed', { err: (err as Error).message });
    return { ok: false, sources: [], error: (err as Error).message };
  }
}
```

- [ ] **Step 2: Smoke test search (requires the Task 7 smoke row to be embedded)**

First run the job worker so the smoke row gets its vector, or enqueue+process inline. Then create `scripts/kb-smoke-search.ts`:
```ts
import 'dotenv/config';
import { searchKnowledgeBase, listSources } from '../src/kb/kb-search';

(async () => {
  console.log('sources:', await listSources());
  const r = await searchKnowledgeBase('KB ingest smoke paragraph', { limit: 3 });
  console.log('search:', JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
  console.log('OK: results =', r.results.length);
})();
```

- [ ] **Step 3: Run smoke + tsc**

Run: `KB_ENABLED=true MEMORY_EMBEDDINGS_ENABLED=true npx tsx scripts/kb-smoke-search.ts && npx tsc --noEmit`
Expected: `listSources` includes `smoke.local`; `search` returns ≥1 result with a `similarity` near 1 for the smoke text; tsc passes. (If 0 results, the embedding job for the smoke row hasn't run — start the server/worker once, or process the job, then re-run.)

- [ ] **Step 4: Commit**

```bash
git add src/kb/kb-search.ts scripts/kb-smoke-search.ts
git commit -m "feat(kb): semantic doc/code search + list sources over supabase RPCs"
```

---

### Task 9: Register the five KB tools

**Files:**
- Modify: `src/tools/schemas.ts` (add KB schemas)
- Modify: `src/tools/registry.ts` (add `gateKb` + 5 tools)
- Modify: `src/tools/__snapshots__/tool-schemas.baseline.json` (regenerate)

**Interfaces:**
- Consumes: `kb-search` + `kb-ingest` functions; `ToolContext`.
- Produces: tools `search_knowledge_base`, `search_code_examples`, `list_knowledge_sources`, `crawl_and_index`, `index_content` in `registry`. Write tools gated to depth-0 callers.

- [ ] **Step 1: Add schemas**

Append to `src/tools/schemas.ts`:
```ts
export const kbSearchShape = {
  query:  z.string().describe('Natural-language query to search the knowledge base.'),
  source: z.string().optional().describe('Restrict to a single source_id (from list_knowledge_sources).'),
  limit:  z.number().int().min(1).max(20).optional().describe('Max results (default 5).'),
};
export const kbSearchSchema = z.object(kbSearchShape);

export const kbCrawlShape = {
  url:  z.string().describe('URL to crawl and index into the knowledge base.'),
  deep: z.boolean().optional().describe('Multi-page BFS crawl instead of a single page.'),
};
export const kbCrawlSchema = z.object(kbCrawlShape);

export const kbIndexContentShape = {
  text:  z.string().describe('Raw text/markdown to index directly (no crawl).'),
  label: z.string().describe('Source label/id to group this content under.'),
  url:   z.string().optional().describe('Optional origin URL for attribution.'),
};
export const kbIndexContentSchema = z.object(kbIndexContentShape);

export const kbListSourcesShape = {} as const;
export const kbListSourcesSchema = z.object(kbListSourcesShape);
```

- [ ] **Step 2: Add the gate + tools**

In `src/tools/registry.ts`, add a gate helper next to the others (~after `gateSubAgent`, line 142):
```ts
function gateKb(_ctx: ToolContext): GateResult {
  return config.kb.enabled ? ALLOW : { allowed: false, reason: 'knowledge base disabled (KB_ENABLED=false)' };
}
// Write path: KB is global + agent-writable (poisoning surface). v1 = depth-0 only.
function gateKbWrite(ctx: ToolContext): GateResult {
  const base = gateKb(ctx);
  if (!base.allowed) return base;
  if ((ctx.spawnDepth ?? 0) >= 1) return { allowed: false, reason: 'KB ingest is not available to sub-agents (depth limit)' };
  return ALLOW;
}
```
Add an import near the top imports block:
```ts
import { searchKnowledgeBase, searchCodeExamples, listSources } from '../kb/kb-search';
import { crawlAndIndex, ingestKbContent } from '../kb/kb-ingest';
```
Then add these five entries inside the `registry` array (e.g. after the memory/vault block, ~line 326):
```ts
  // ── knowledge base (Supabase RAG) ────────────────────────────────────────
  {
    name:        'search_knowledge_base',
    core:        true,
    externalSurface: true,
    description: 'Semantic search over the crawled documentation knowledge base. Use BEFORE answering questions about external libraries/docs the team has indexed.',
    schema:      S.kbSearchSchema,
    shape:       S.kbSearchShape,
    gate:        gateKb,
    handler: async (args) => searchKnowledgeBase(args.query, { source: args.source, limit: args.limit }),
  },
  {
    name:        'search_code_examples',
    description: 'Semantic search over indexed code examples in the knowledge base.',
    schema:      S.kbSearchSchema,
    shape:       S.kbSearchShape,
    gate:        gateKb,
    handler: async (args) => searchCodeExamples(args.query, { source: args.source, limit: args.limit }),
  },
  {
    name:        'list_knowledge_sources',
    description: 'List the sources currently indexed in the knowledge base (source_id, title, summary).',
    schema:      S.kbListSourcesSchema,
    shape:       S.kbListSourcesShape,
    gate:        gateKb,
    handler: async () => listSources(),
  },
  {
    name:        'crawl_and_index',
    description: 'Crawl a URL with crawl4ai and index it into the knowledge base for future semantic search.',
    schema:      S.kbCrawlSchema,
    shape:       S.kbCrawlShape,
    gate:        gateKbWrite,
    handler: async (args, ctx) => crawlAndIndex({ url: args.url, deep: args.deep, callerAgentId: ctx.agentId ?? null }),
  },
  {
    name:        'index_content',
    description: 'Index raw text/markdown directly into the knowledge base (no crawl).',
    schema:      S.kbIndexContentSchema,
    shape:       S.kbIndexContentShape,
    gate:        gateKbWrite,
    handler: async (args, ctx) => ingestKbContent({
      text: args.text, sourceId: args.label, url: args.url ?? `manual://${args.label}`,
      title: args.label, callerAgentId: ctx.agentId ?? null, kind: 'page',
    }),
  },
```

- [ ] **Step 3: tsc**

Run: `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 4: Regenerate the tool-schema baseline (the tool set changed)**

Run: `npx tsx src/tools/__snapshots__/write-baseline.ts`
Then verify: `npm run test:snapshot`
Expected: snapshot test PASSES (baseline now includes the 5 new tools).

- [ ] **Step 5: Commit**

```bash
git add src/tools/schemas.ts src/tools/registry.ts src/tools/__snapshots__/tool-schemas.baseline.json
git commit -m "feat(kb): register 5 KB tools (search/code/list/crawl/index) with sub-agent write gate"
```

---

### Task 10: One-time import of Archon data → kb_* tables  — ⏸️ DEFERRED (per user, 2026-06-22)

> Skipped for now. The KB starts empty and is populated via `crawl_and_index` /
> `index_content`. Run this task later if/when you want Archon's existing crawled
> data; until then the embedding-parity hard gate in Task 1 is informational only
> (no imported vectors to stay comparable with). Keep Archon running in the
> meantime (see Task 11).

**Files:**
- Create: `sql/kb-import-archon.sql`
- Create: `scripts/verify-kb-import.ts`

**Interfaces:**
- Consumes: confirmed table/column names + `source_id` derivation from Task 1's findings doc.
- Produces: `kb_*` rows mirroring `archon_*`, with verified `COUNT(*)` and `COUNT(embedding)`.

- [ ] **Step 1: Write the import SQL (adapt column names to Task 1 findings)**

Create `sql/kb-import-archon.sql`. This assumes Task 1 confirmed `archon_sources(source_id text, …)`, `archon_crawled_pages(source_id, url, chunk_number, content, metadata, embedding)`, `archon_code_examples(…, summary)`. **Adjust names/derivation to the real schema before running.**
Cross-schema, run as raw SQL on the server (both schemas are visible there; the schema-targeted client can't span schemas). Replace `public` below with the real `ARCHON_DB_SCHEMA` from Task 1 if different.
```sql
-- Sources  (public.archon_* -> neuroclaw_kb.kb_*)
insert into neuroclaw_kb.kb_sources (source_id, title, summary, total_words, created_at)
select source_id::text,
       coalesce(title, source_id::text),
       summary,
       coalesce(total_words, 0),
       coalesce(created_at, now())
from public.archon_sources
on conflict (source_id) do nothing;

-- Pages (embedding copies directly: same model + 1536 dims)
insert into neuroclaw_kb.kb_pages (source_id, url, chunk_number, content, metadata, embedding)
select source_id::text, url, chunk_number, content,
       coalesce(metadata, '{}'::jsonb), embedding
from public.archon_crawled_pages
on conflict (url, chunk_number) do nothing;

-- Code examples
insert into neuroclaw_kb.kb_code_examples (source_id, url, chunk_number, content, summary, metadata, embedding)
select source_id::text, url, chunk_number, content, summary,
       coalesce(metadata, '{}'::jsonb), embedding
from public.archon_code_examples
on conflict (url, chunk_number) do nothing;
```
**`source_id` mapping note:** if Archon's `source_id` is a UUID but `kb_sources.source_id` is text, `::text` preserves a deterministic key and the page/code FKs use the same cast — FKs resolve. If Task 1 found a different relationship (e.g. pages reference a numeric `sources.id`), rewrite the join accordingly and document it.

- [ ] **Step 2: Run the import in Supabase**

Run `sql/kb-import-archon.sql` in the Supabase SQL editor (same project, so the `INSERT…SELECT` is server-side and fast). Ask the user to run it if you lack access.

- [ ] **Step 3: Write the verification script**

Create `scripts/verify-kb-import.ts`:
```ts
import 'dotenv/config';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabase } from '../src/db/supabase';

// archon_* live in Archon's schema; kb_* live in neuroclaw_kb. Two clients.
const archon = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, {
  auth: { persistSession: false },
  db: { schema: process.env.ARCHON_DB_SCHEMA?.trim() || 'public' },
});
const kb = getSupabase(); // targets neuroclaw_kb

const PAIRS: Array<[string, string, boolean]> = [
  ['archon_sources', 'kb_sources', false],
  ['archon_crawled_pages', 'kb_pages', true],
  ['archon_code_examples', 'kb_code_examples', true],
];

async function counts(sb: SupabaseClient, table: string, emb: boolean) {
  const total = (await sb.from(table).select('*', { count: 'exact', head: true })).count ?? 0;
  const withEmb = emb ? ((await sb.from(table).select('*', { count: 'exact', head: true }).not('embedding', 'is', null)).count ?? 0) : null;
  return { total, withEmb };
}

(async () => {
  let failed = false;
  for (const [src, dst, emb] of PAIRS) {
    const a = await counts(archon, src, emb);
    const b = await counts(kb, dst, emb);
    const okTotal = a.total === b.total;
    const okEmb = !emb || (b.withEmb === b.total && a.withEmb === b.withEmb);
    console.log(`${src} -> ${dst}: total ${a.total}=${b.total} ${okTotal ? 'OK' : 'MISMATCH'}; emb ${a.withEmb}/${b.withEmb} ${okEmb ? 'OK' : 'MISMATCH'}`);
    if (!okTotal || !okEmb) failed = true;
  }
  process.exit(failed ? 1 : 0);
})();
```

- [ ] **Step 4: Run verification**

Run: `npx tsx scripts/verify-kb-import.ts; echo "exit=$?"`
Expected: every line `OK`; `exit=0`. If any `MISMATCH`, do NOT proceed to cutover — investigate (wrong column mapping, partial import, or null embeddings in source).

- [ ] **Step 5: Commit**

```bash
git add sql/kb-import-archon.sql scripts/verify-kb-import.ts
git commit -m "feat(kb): one-time archon_* -> kb_* import + count/embedding verification"
```

---

### Task 11: Cutover + Archon decommission

> **⏸️ COEXIST MODE (per user, 2026-06-22):** with the import (Task 10) deferred,
> Archon's crawled data still lives only in Archon. So do the SAFE parts of this
> task now — add the boot guard (Step 2), document env (Step 3), make the new KB
> tools available — but **do NOT remove Archon RAG registration (Step 5) or shut
> down the container (Step 7)** until the import is run or you accept re-crawling.
> The native KB runs *alongside* Archon until then.

Do NOT start the decommission steps until Task 10 has run (or you've decided to re-crawl) and the consumer/plane check (Step 1) passes.

**Files:**
- Modify: `src/agent/alfred.ts` (drop Archon RAG mentions from the orchestrator prompt; keep task tooling)
- Modify: `CLAUDE.md` (RAG workflow section → native KB tools)
- Modify: `.env.example` (document new vars)
- Modify (config-managed, not code): `.claude/settings.local.json`, `agy-proxy config.json`, `mcp_servers` row — Archon RAG only
- Possibly call boot guard: `src/index.ts` / boot path (call `assertKbEmbeddingHealthy()`)

**Interfaces:**
- Consumes: everything above.
- Produces: Archon RAG fully replaced; container shut down; task bridge intact.

- [ ] **Step 1: Identify and verify the real Archon RAG consumers (GATE)**

Run:
```bash
grep -rn "rag_search\|rag_get_available\|archon" .claude/settings.local.json 2>/dev/null
grep -rln "archon" /home/pydantic-compose/agy-proxy/ 2>/dev/null
npx tsx -e "import('./src/db').then(({getDb})=>{const r=getDb().prepare(\"select name,url,enabled from mcp_servers where name like '%archon%'\").all(); console.log(r);})"
```
Confirm which planes (claude-interactive via `.claude/settings.local.json`, agy via `agy-proxy`, runtime via `mcp_servers`) actually expose Archon RAG today. For each such plane, confirm the new registry tools (`search_knowledge_base` etc.) are reachable there — the unified registry feeds the OpenAI Agents SDK + Claude SDK planes via adapters; the interactive/agy planes are configured separately and may need the new tools wired in explicitly. **If a consumer plane would lose RAG, wire the new tools there before continuing.**

- [ ] **Step 2: Wire the boot guard**

In the server boot path (`src/index.ts` and/or `src/dashboard/server.ts`, wherever startup runs), add early:
```ts
import { assertKbEmbeddingHealthy } from './kb/kb-embeddings';
assertKbEmbeddingHealthy(); // throws loud if KB_ENABLED && embeddings off/mismatched
```

- [ ] **Step 3: Document env vars**

Add to `.env.example`:
```
# ── Knowledge Base (Supabase RAG) ─────────────────────────────────────────
KB_ENABLED=false                 # turn on the native knowledge base tools
SUPABASE_URL=                    # self-hosted Supabase gateway, e.g. http://<host>:8000
SUPABASE_SERVICE_KEY=            # self-hosted service_role JWT (SERVICE_ROLE_KEY)
KB_DB_SCHEMA=neuroclaw_kb        # dedicated schema; must be in PGRST_DB_SCHEMAS on the server
ARCHON_DB_SCHEMA=public          # schema holding the source archon_* tables (import only)
KB_EMBEDDING_MODEL=text-embedding-3-small  # MUST match imported Archon vectors
KB_CHUNK_MAX_CHARS=2000          # ~500 tokens per chunk
KB_CRAWL4AI_URL=http://127.0.0.1:7105/mcp
KB_MATCH_COUNT=5
# NOTE: KB requires MEMORY_EMBEDDINGS_ENABLED=true (boot fails loud otherwise).
# NOTE: the neuroclaw_kb schema must be exposed via PGRST_DB_SCHEMAS + restart on the Supabase server.
```

- [ ] **Step 4: Update prompts/docs to point at native tools**

In `src/agent/alfred.ts`, remove Archon RAG references from the orchestrator prompt and mention `search_knowledge_base` / `crawl_and_index`. In `CLAUDE.md`, replace the "RAG Workflow" section's Archon `rag_*` calls with the native tools. **Do NOT touch** the `mcp__archon__manage_task` / `find_tasks` task workflow text — task routing still uses those names.

- [ ] **Step 5: Remove Archon RAG registration — preserve task interceptors**

Remove the Archon RAG/server entries from `.claude/settings.local.json`, `agy-proxy config.json`, and the `mcp_servers` row (if any), e.g.:
```bash
npx tsx -e "import('./src/db').then(({getDb})=>{const i=getDb().prepare(\"update mcp_servers set enabled=0 where name like '%archon%'\").run(); console.log('disabled', i.changes);})"
```
**Verify the interceptors survive:** confirm `mcp-registry-adapter.ts` still routes `mcp__archon__manage_task` / `mcp__archon__find_tasks` to the SQLite bridge (those are code, not config — they stay). Run a quick task create/find to prove task routing still works:
```bash
npx tsx -e "import('./src/system/task-manager').then(async ({createTask,getTasks})=>{await createTask({title:'kb-cutover smoke',description:'x'}); console.log('tasks:', getTasks().length);})"
```
Expected: task count increments (SQLite path intact).

- [ ] **Step 6: tsc + full smoke + restart E2E**

Run: `npx tsc --noEmit && npm run test:snapshot`
Then restart the server (per project convention) with `KB_ENABLED=true` + `MEMORY_EMBEDDINGS_ENABLED=true` and verify via a real chat turn that an agent can call `list_knowledge_sources` (returns imported Archon sources) and `search_knowledge_base` (returns hits). Confirm `crawl_and_index` on a small URL becomes searchable.

- [ ] **Step 7: Shut down Archon (keep tables as rollback anchor)**

Once E2E passes, stop the Archon container:
```bash
cd /home/lina/templates/Archon/compose && docker compose down
```
Leave the `archon_*` Supabase tables intact for now (rollback anchor); drop them later once stable.

- [ ] **Step 8: Commit**

```bash
git add src/agent/alfred.ts CLAUDE.md .env.example src/index.ts
git commit -m "feat(kb): cutover — native KB tools replace Archon RAG; decommission Archon (task bridge preserved)"
```

---

## Self-Review

**Spec coverage:** Every spec section maps to a task — Supabase datastore + lazy client (T2), fresh `kb_*` schema + RPCs (T3), pinned embeddings + guards (T4), chunker (T5), `embedding_generate` reuse / no-`kb_embed` (T6), crawl4ai-via-MCP + raw-text ingest + hive logging + sub-agent gate (T7, T9), search/code/list (T8), five tools (T9), `archon_*→kb_*` import with `COUNT(embedding)` verification (T10), de-risk introspection + dependency install (T1), consumer/plane verification + interceptor preservation + decommission (T11). Out-of-scope items (memory migration, Inngest, KB UI) are not tasked, as intended.

**Type consistency:** `embedKbText → number[] | null` is consumed identically in T6 (worker), T8 (search). `EmbeddingGeneratePayload.target` values (`'kb_pages'|'kb_code_examples'`) match the table names used in T7 ingest and T6 worker `.from(payload.target)`. `ingestKbContent` / `crawlAndIndex` signatures in T7 match their T9 tool handlers. `source_id` is `text` everywhere (schema T3, ingest T7 `deriveSourceId`, import T10 `::text`). RPC names `match_pages` / `match_code_examples` match between T3 (definition) and T8 (call).

**Placeholder scan:** No TBD/TODO; every code step has full code; the only "adapt to findings" notes (T10 column names, T1 table names) are inherent to introspecting a live external DB and are explicitly gated by Task 1.

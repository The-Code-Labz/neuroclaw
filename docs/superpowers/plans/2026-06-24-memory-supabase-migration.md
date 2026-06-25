# Memory → Supabase Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move `memory_index` + `memory_entities` + `memory_relationships` from local SQLite into the existing Supabase `neuroclaw_kb` pgvector schema, selectable by a `MEMORY_BACKEND` flag, and remove the dead Obsidian/VaultMind vault code.

**Architecture:** A new async memory store interface backs onto either SQLite (existing behavior, wrapped async) or Supabase (new). `memory-service.ts` becomes the async DAO that delegates to the selected backend. Embeddings reuse the `embedding_generate` job with a new `target: 'memory'`. Recall stays a JS-blended vector+FTS two-pass, sourced from a `match_memories` RPC + Postgres FTS. Memory tables live in the already-exposed `neuroclaw_kb` schema (no new PostgREST exposure). SQLite tables are frozen as a rollback anchor, not dropped.

**Tech Stack:** TypeScript, `@supabase/supabase-js` (already installed), `better-sqlite3` (existing), `zod`, `tsx`. No unit-test framework — `npx tsc --noEmit` + runnable `tsx` smoke scripts are the correctness gates (matches repo convention; same as the KB migration).

## Global Constraints

- **Embedding model locked to `text-embedding-3-small` (1536 dims).** Existing SQLite BLOB vectors are copied directly; the live embedder MUST match or cosine is meaningless. Compare by dimension/normalized name (OpenRouter fallback returns prefixed `openai/text-embedding-3-small`). Reuse `embedKbText`'s normalization approach.
- **`MEMORY_EMBEDDINGS_ENABLED=true` required** (already on) or memory rows never get vectors.
- **Reuse the lazy `getSupabase()` client** from `src/db/supabase.ts` (targets `neuroclaw_kb`). Never construct a client at module scope (dotenv ordering).
- **Memory tables go in `neuroclaw_kb`** (configurable `MEM_DB_SCHEMA`, default `neuroclaw_kb`) — already exposed + granted, so NO `PGRST_DB_SCHEMAS` change. If `MEM_DB_SCHEMA` ever differs from the KB schema, a second client is needed; default keeps them shared.
- **Supabase RPCs must schema-qualify the pgvector operator:** `p.embedding operator(extensions.<=>) query_embedding` — the `extensions` schema is not on PostgREST's RPC `search_path` (learned in the KB migration).
- **`MEMORY_BACKEND` defaults to `sqlite`** through the entire plan until the explicit cutover task. Nothing changes behavior for users until Task 9.
- **DAO functions become async** — every caller gains `await`. tsc is the safety net; a missed `await` is a type error (Promise vs value).
- **Worktree discipline:** all work on branch `agent/native-kb-supabase` in `/home/nclaw-worktrees/native-kb-supabase` (already holds the KB + RAG-tab work). `git add <specific files>` only. `docs/superpowers/**` is gitignored → commit with `git add -f`.
- **SQLite memory tables are NEVER dropped in this plan** — Task 10 (drop) is explicitly deferred. They are the rollback anchor.

---

### Task 0: De-risk gate — introspect current memory + confirm embedding parity

This is a HARD GATE. If embedding model/dims don't match, STOP.

**Files:**
- Create: `scripts/introspect-memory.ts`
- Create: `docs/superpowers/specs/2026-06-24-memory-current-state.md` (findings)

**Interfaces:**
- Produces: confirmed row counts, embedded count, distinct `embedding_model` values, sample vector length, distinct `type` values, max title/summary length.

- [ ] **Step 1: Write the introspection script**

Create `scripts/introspect-memory.ts`:
```ts
import 'dotenv/config';
import { getDb } from '../src/db';
import { unpackVector } from '../src/memory/embeddings';
const db = getDb();
const n = (q: string) => (db.prepare(q).get() as any).n;
console.log('total:', n('select count(*) n from memory_index'));
console.log('embedded:', n("select count(*) n from memory_index where embedding is not null"));
console.log('models:', JSON.stringify(db.prepare('select embedding_model, count(*) n from memory_index group by embedding_model').all()));
console.log('types:', JSON.stringify(db.prepare('select type, count(*) n from memory_index group by type').all()));
console.log('entities:', n('select count(*) n from memory_entities'), '| relationships:', n('select count(*) n from memory_relationships'));
const row = db.prepare("select embedding from memory_index where embedding is not null limit 1").get() as any;
const vec = unpackVector(row?.embedding);
console.log('sample vector dim:', vec?.length);
```

- [ ] **Step 2: Run + verify**

Run: `npx tsx scripts/introspect-memory.ts`
Expected: `embedded` ≈ total; `models` is `text-embedding-3-small` (and/or `openai/text-embedding-3-small`); `sample vector dim: 1536`.
**HARD GATE:** if dim ≠ 1536 or a foreign model appears, STOP and record in the findings doc before any further task.

- [ ] **Step 3: Record findings**

Create `docs/superpowers/specs/2026-06-24-memory-current-state.md` with the counts, model breakdown, type distribution, and vector dim.

- [ ] **Step 4: Commit**

```bash
git add scripts/introspect-memory.ts
git add -f docs/superpowers/specs/2026-06-24-memory-current-state.md
git commit -m "feat(mem): memory introspection + embedding-parity de-risk gate"
```

---

### Task 1: Supabase memory schema + match RPC (in `neuroclaw_kb`)

**Files:**
- Create: `sql/mem-schema.sql`

**Interfaces:**
- Produces (in Supabase `neuroclaw_kb`): tables `memory_index`, `memory_entities`, `memory_relationships`; RPC `match_memories(query_embedding, match_count, filter_agent)`.

- [ ] **Step 1: Write the schema SQL**

Create `sql/mem-schema.sql`. Mirrors `sql/kb-schema.sql` ordering (tables → RPC → grants → indexes, vector index non-fatal). `id` stays `text` (existing UUIDs). No `vault_*` columns (vault is removed).
```sql
set search_path to neuroclaw_kb, public, extensions;

create table if not exists neuroclaw_kb.memory_index (
  id              text primary key,
  type            text not null,
  title           text not null,
  summary         text,
  tags            jsonb default '[]'::jsonb,
  importance      real default 0.5,
  salience        real default 0.5,
  agent_id        text,
  session_id      text,
  embedding       vector(1536),
  embedding_model text,
  content_search  tsvector generated always as
                    (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(summary,''))) stored,
  created_at      timestamptz default now(),
  last_accessed   timestamptz
);

create table if not exists neuroclaw_kb.memory_entities (
  id          text primary key,
  memory_id   text not null references neuroclaw_kb.memory_index(id) on delete cascade,
  name        text not null,
  entity_type text,
  created_at  timestamptz default now()
);

create table if not exists neuroclaw_kb.memory_relationships (
  id          text primary key,
  memory_id   text not null references neuroclaw_kb.memory_index(id) on delete cascade,
  subject     text not null,
  verb        text not null,
  object      text not null,
  confidence  real default 0.7,
  valid_from  timestamptz default now(),
  valid_to    timestamptz,
  created_at  timestamptz default now()
);

create or replace function neuroclaw_kb.match_memories(
  query_embedding vector(1536),
  match_count     int  default 20,
  filter_agent    text default null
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
    and (filter_agent is null or m.agent_id = filter_agent or m.agent_id is null)
  order by m.embedding operator(extensions.<=>) query_embedding
  limit match_count;
end;
$$;

grant all on all tables    in schema neuroclaw_kb to service_role;
grant execute on all functions in schema neuroclaw_kb to service_role;

create index if not exists memory_index_fts_idx  on neuroclaw_kb.memory_index using gin (content_search);
create index if not exists memory_index_agent_idx on neuroclaw_kb.memory_index (agent_id);
create index if not exists memory_entities_name_idx on neuroclaw_kb.memory_entities (lower(name));
create index if not exists memory_rel_subject_idx on neuroclaw_kb.memory_relationships (lower(subject));
create index if not exists memory_rel_object_idx  on neuroclaw_kb.memory_relationships (lower(object));

do $$ begin
  begin
    create index if not exists memory_index_embedding_idx
      on neuroclaw_kb.memory_index using hnsw (embedding vector_cosine_ops) with (m = 16, ef_construction = 64);
  exception when others then
    begin
      create index if not exists memory_index_embedding_idx
        on neuroclaw_kb.memory_index using ivfflat (embedding vector_cosine_ops) with (lists = 100);
    exception when others then
      raise notice 'mem: no vector index (%); seq scan used', sqlerrm;
    end;
  end;
end $$;
```

- [ ] **Step 2: Apply on the Supabase host (USER ACTION)**

Run `sql/mem-schema.sql` in the Studio SQL editor. No PostgREST restart needed — `neuroclaw_kb` is already exposed; new tables/functions appear in the schema cache immediately.

- [ ] **Step 3: Verify reachable**

Run: `KB_ENABLED=true npx tsx -e "import 'dotenv/config'; import('./src/db/supabase').then(async ({getSupabase})=>{const sb=getSupabase(); for(const t of ['memory_index','memory_entities','memory_relationships']){const r=await sb.from(t).select('*',{count:'exact',head:true}); console.log(t, r.error?.message ?? 'ok count='+r.count);} const z=new Array(1536).fill(0); const m=await sb.rpc('match_memories',{query_embedding:z,match_count:1,filter_agent:null}); console.log('match_memories', m.error?.message ?? 'ok');})"`
Expected: each table `ok count=0`; `match_memories ok`.

- [ ] **Step 4: Commit**

```bash
git add sql/mem-schema.sql
git commit -m "feat(mem): supabase memory schema (neuroclaw_kb) + match_memories RPC + grants"
```

---

### Task 2: Config + `MEMORY_BACKEND` flag + memory store interface

**Files:**
- Modify: `src/config.ts` (extend `config.memory` / add `backend` + `memDbSchema`)
- Create: `src/memory/memory-store.ts` (the async backend interface + selector)
- Modify: `.env.example`

**Interfaces:**
- Produces: `config.memory.backend` (`'sqlite' | 'supabase'`), `config.memory.dbSchema`; `MemoryStore` interface + `getMemoryStore(): MemoryStore`.

- [ ] **Step 1: Add config**

In `src/config.ts`, add a `get memory()` getter (or extend the existing memory config block):
```ts
  get memory() {
    return {
      backend:  (process.env.MEMORY_BACKEND ?? 'sqlite').trim().toLowerCase() === 'supabase' ? 'supabase' as const : 'sqlite' as const,
      dbSchema: process.env.MEM_DB_SCHEMA?.trim() || 'neuroclaw_kb',
    };
  },
```

- [ ] **Step 2: Define the store interface**

Create `src/memory/memory-store.ts`. This is the async contract both backends implement — modeled on the existing `memory-service.ts` exports:
```ts
import type { MemoryIndexRow, MemoryIndexInput, AttachGraphInput, MemoryRelationshipRow } from './memory-service';

export interface MemoryStore {
  indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow>;
  getMemoryIndexById(id: string): Promise<MemoryIndexRow | null>;
  searchMemoryIndex(query: string, limit: number): Promise<MemoryIndexRow[]>;        // lexical/FTS
  listEmbeddedMemoryIndex(opts: { limit: number }): Promise<Array<MemoryIndexRow & { embedding: number[] }>>;
  listMemoryIndex(opts: { limit?: number; type?: string; sessionId?: string }): Promise<MemoryIndexRow[]>;
  touchMemoryAccess(id: string): Promise<void>;
  updateMemory(id: string, patch: Partial<Pick<MemoryIndexRow,'type'|'title'|'summary'|'salience'|'importance'>>): Promise<void>;
  deleteMemory(id: string): Promise<void>;
  attachMemoryGraph(input: AttachGraphInput): Promise<{ entities: number; relationships: number }>;
  findMemoriesByEntity(name: string, limit: number): Promise<MemoryIndexRow[]>;
  findRelationshipsForEntity(name: string, limit: number): Promise<MemoryRelationshipRow[]>;
  topEntities(limit: number): Promise<Array<{ name: string; mentions: number; last_seen: string }>>;
  // Vector recall: returns rows with a `similarity` field (supabase: match RPC; sqlite: cosine in JS).
  matchByVector(queryVector: number[], limit: number, filterAgent: string | null): Promise<Array<MemoryIndexRow & { similarity: number }>>;
}

let cached: MemoryStore | null = null;
export async function getMemoryStore(): Promise<MemoryStore> {
  if (cached) return cached;
  const { config } = await import('../config');
  cached = config.memory.backend === 'supabase'
    ? (await import('./memory-store-supabase')).supabaseStore
    : (await import('./memory-store-sqlite')).sqliteStore;
  return cached;
}
export function resetMemoryStore(): void { cached = null; } // test seam / config hot-reload
```

- [ ] **Step 3: Document env**

Add to `.env.example`:
```
# Memory store backend: sqlite (local, default) or supabase (neuroclaw_kb pgvector).
MEMORY_BACKEND=sqlite
MEM_DB_SCHEMA=neuroclaw_kb        # memory tables live in the already-exposed KB schema
```

- [ ] **Step 4: tsc + commit**

Run: `npx tsc --noEmit` (expect: errors only for the not-yet-created backend imports — acceptable mid-task; OR stub the two backend modules with `throw new Error('not implemented')` exports to keep tsc green). Prefer stubbing so tsc stays clean.
```bash
git add src/config.ts src/memory/memory-store.ts .env.example
git commit -m "feat(mem): MEMORY_BACKEND flag + async MemoryStore interface + selector"
```

---

### Task 3: SQLite backend (wrap existing logic async)

**Files:**
- Create: `src/memory/memory-store-sqlite.ts`

**Interfaces:**
- Consumes: existing sync functions in `memory-service.ts`.
- Produces: `sqliteStore: MemoryStore` — thin async wrappers preserving today's behavior exactly.

- [ ] **Step 1: Implement the SQLite store**

Create `src/memory/memory-store-sqlite.ts`. Each method `await`s nothing real — it wraps the current sync `memory-service` functions, plus the cosine-in-JS recall currently in `memory-retriever.searchSqlite`. Move the existing cosine logic here as `matchByVector`. Example shape:
```ts
import type { MemoryStore } from './memory-store';
import * as svc from './memory-service';
import { embedText, unpackVector } from './embeddings';
import { cosine } from './memory-retriever'; // export cosine if not already

export const sqliteStore: MemoryStore = {
  async indexMemory(input)            { return svc.indexMemory(input); },
  async getMemoryIndexById(id)        { return svc.getMemoryIndexById(id); },
  async searchMemoryIndex(q, limit)   { return svc.searchMemoryIndex(q, limit); },
  async listEmbeddedMemoryIndex(o)    { return svc.listEmbeddedMemoryIndex(o).map(r => ({ ...r, embedding: Array.from(unpackVector(r.embedding as any)!) })); },
  async listMemoryIndex(o)            { return svc.listMemoryIndex(o); },
  async touchMemoryAccess(id)         { svc.touchMemoryAccess(id); },
  async updateMemory(id, patch)       { /* existing UPDATE prepared stmts */ },
  async deleteMemory(id)              { /* DELETE FROM memory_index WHERE id=? */ },
  async attachMemoryGraph(input)      { return svc.attachMemoryGraph(input); },
  async findMemoriesByEntity(n, l)    { return svc.findMemoriesByEntity(n, l); },
  async findRelationshipsForEntity(n,l){ return svc.findRelationshipsForEntity(n, l); },
  async topEntities(l)                { return svc.topEntities(l); },
  async matchByVector(vec, limit, _a) {
    // the current searchSqlite vector pass, extracted: cosine ≥0.30 over listEmbeddedMemoryIndex
    const rows = svc.listEmbeddedMemoryIndex({ limit: 400 });
    const scored = rows.map(r => ({ row: r, sim: cosine(vec, Array.from(unpackVector(r.embedding as any)!)) }))
      .filter(x => x.sim >= 0.30).sort((a,b)=>b.sim-a.sim).slice(0, limit);
    return scored.map(x => ({ ...x.row, similarity: x.sim }));
  },
};
```
(The `updateMemory`/`deleteMemory` bodies use the same prepared statements dream-cycle currently inlines; centralize them here.)

- [ ] **Step 2: Smoke (backend=sqlite, behavior unchanged)**

Create `scripts/mem-smoke-sqlite.ts` that calls `getMemoryStore()` (backend sqlite), runs `searchMemoryIndex('test')` + `matchByVector` on an embedded query, and prints counts. Run: `npx tsx scripts/mem-smoke-sqlite.ts`. Expected: returns existing memories.

- [ ] **Step 3: tsc + commit**

Run: `npx tsc --noEmit`.
```bash
git add src/memory/memory-store-sqlite.ts src/memory/memory-retriever.ts scripts/mem-smoke-sqlite.ts
git commit -m "feat(mem): sqlite MemoryStore backend (wraps existing sync logic async)"
```

---

### Task 4: Supabase backend

**Files:**
- Create: `src/memory/memory-store-supabase.ts`

**Interfaces:**
- Consumes: `getSupabase()` (`src/db/supabase.ts`), `embedText`.
- Produces: `supabaseStore: MemoryStore`.

- [ ] **Step 1: Implement the Supabase store**

Create `src/memory/memory-store-supabase.ts`. Mirrors the KB's `kb-ingest`/`kb-search` style (fail-soft, `getSupabase().from('memory_index')`). `tags` is `jsonb` (array). `indexMemory` inserts the row then enqueues `embedding_generate` with `target:'memory'` (Task 5). `matchByVector` calls `match_memories` RPC. `searchMemoryIndex` (lexical) uses `.textSearch('content_search', query, { type:'websearch' })`. Full method set per the `MemoryStore` interface, all wrapped in try/catch returning empty/no-op on error (fail-soft like KB tools).
```ts
import type { MemoryStore } from './memory-store';
import { getSupabase } from '../db/supabase';
import { randomUUID } from 'crypto';
// ... each method maps to a supabase-js call; matchByVector → rpc('match_memories', {...});
//     searchMemoryIndex → from('memory_index').select(...).textSearch('content_search', q, {type:'websearch'}).limit(limit)
//     indexMemory → insert row (embedding null) then enqueueJob('embedding_generate',{ target:'memory', rowId:id, text })
//     findMemoriesByEntity → from('memory_entities').select('memory_id').ilike('name', name) then fetch those memories
```
(Write each method out fully when implementing — no placeholders. Row shape returned must match `MemoryIndexRow` exactly; convert `tags` jsonb→the row's expected type, `last_accessed`/`created_at` timestamptz→string.)

- [ ] **Step 2: Smoke (requires Task 1 schema live; Task 5 not yet — embedding stays null)**

Create `scripts/mem-smoke-supabase.ts`: `MEMORY_BACKEND=supabase` → `indexMemory` a test row → `getMemoryIndexById` → `searchMemoryIndex` (lexical, should hit by title) → cleanup. Run: `MEMORY_BACKEND=supabase KB_ENABLED=true npx tsx scripts/mem-smoke-supabase.ts`. Expected: insert ok, lexical search returns the row.

- [ ] **Step 3: tsc + commit**

```bash
git add src/memory/memory-store-supabase.ts scripts/mem-smoke-supabase.ts
git commit -m "feat(mem): supabase MemoryStore backend (match_memories + Postgres FTS)"
```

---

### Task 5: Extend `embedding_generate` job for `target: 'memory'`

**Files:**
- Modify: `src/db.ts` (`EmbeddingGeneratePayload` — add `'memory'` to `target` union)
- Modify: `src/system/job-worker.ts` (`_runEmbeddingJob` — handle `target:'memory'`)

**Interfaces:**
- Consumes: existing `enqueueJob('embedding_generate', ...)`.
- Produces: when `target:'memory'`, the vector is written to Supabase `neuroclaw_kb.memory_index.embedding` for `rowId`.

- [ ] **Step 1: Extend the payload type**

In `src/db.ts`, widen `EmbeddingGeneratePayload.target` to `'memory' | 'kb_pages' | 'kb_code_examples'` (keep `rowId?: number` AND allow `rowId?: string` for memory ids — change to `rowId?: number | string`). Keep `memoryIndexId?` for the legacy SQLite path.

- [ ] **Step 2: Branch the worker**

In `_runEmbeddingJob`, add a branch before the existing memory/kb logic:
```ts
if (payload.target === 'memory') {
  const { embedText } = await import('../memory/embeddings');
  const res = await embedText(payload.text);
  if (!res) return JSON.stringify({ ok: false, reason: 'embedder_disabled' });
  const { getSupabase } = await import('../db/supabase');
  const { error } = await getSupabase().from('memory_index')
    .update({ embedding: Array.from(res.vector), embedding_model: res.model })
    .eq('id', payload.rowId);
  if (error) throw new Error(`mem embed: ${error.message}`);
  return JSON.stringify({ ok: true, target: 'memory', rowId: payload.rowId });
}
```

- [ ] **Step 3: tsc + commit**

```bash
git add src/db.ts src/system/job-worker.ts
git commit -m "feat(mem): embedding_generate target=memory writes vectors to supabase"
```

---

### Task 6: Convert `memory-service.ts` DAO to delegate to the store (async)

**Files:**
- Modify: `src/memory/memory-service.ts` (functions become async, delegate to `getMemoryStore()`)
- Modify: every caller to add `await` (see rewire inventory below)

**Rewire inventory (files calling memory-service functions):** `src/memory/memory-pipeline.ts`, `src/memory/memory-retriever.ts`, `src/memory/dream-cycle.ts`, `src/memory/memory-consolidator.ts`, `src/system/user-profiler.ts`, `src/system/session-cleanup.ts`, `src/broker/memoryScrub.ts`, `src/dashboard/routes.ts`, `src/tools/registry.ts`, `src/diagnostics/memory-check.ts`.

**Interfaces:**
- Produces: `memory-service` exports return `Promise<...>`; the SQLite-direct prepared statements live only in `memory-store-sqlite.ts`.

- [ ] **Step 1: Make DAO functions async delegators**

Rewrite each `memory-service.ts` export to `async` and delegate, e.g.:
```ts
export async function indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow> {
  return (await getMemoryStore()).indexMemory(input);
}
export async function searchMemoryIndex(query: string, limit = 50): Promise<MemoryIndexRow[]> {
  return (await getMemoryStore()).searchMemoryIndex(query, limit);
}
// …same for getMemoryIndexById, listEmbeddedMemoryIndex, listMemoryIndex, touchMemoryAccess,
//   attachMemoryGraph, findMemoriesByEntity, findRelationshipsForEntity, topEntities.
```
Keep `MemoryIndexInput`/`MemoryIndexRow`/etc. type exports (the store imports them). `saveMemory`/`getMemories`/`searchMemories` (legacy generic `memories` table, NOT `memory_index`) stay sync — they're a different table; leave untouched.

- [ ] **Step 2: Add `await` at every call site**

Run `npx tsc --noEmit` and fix each "Promise is not assignable" / "property X does not exist on Promise" error by adding `await` (and making the enclosing function async where needed). Work file-by-file through the rewire inventory. The dream-cycle's inline `UPDATE`/`DELETE`/merge statements move to `store.updateMemory`/`store.deleteMemory`.

- [ ] **Step 3: tsc clean**

Run: `npx tsc --noEmit`. Expected: clean (only the pre-existing `vision-service.ts`→`image-utils.ts` worktree gotcha). This is the gate that catches every missed `await`.

- [ ] **Step 4: Smoke (backend still sqlite — behavior identical)**

Run `scripts/mem-smoke-sqlite.ts` again + a recall via `retrieve()`. Expected: identical results to pre-refactor. The whole DAO is now async but still SQLite.

- [ ] **Step 5: Commit**

```bash
git add src/memory/memory-service.ts src/memory/memory-pipeline.ts src/memory/memory-retriever.ts src/memory/dream-cycle.ts src/memory/memory-consolidator.ts src/system/user-profiler.ts src/system/session-cleanup.ts src/broker/memoryScrub.ts src/dashboard/routes.ts src/tools/registry.ts src/diagnostics/memory-check.ts
git commit -m "refactor(mem): memory-service becomes async DAO over MemoryStore (sqlite backend, behavior unchanged)"
```

---

### Task 7: Rewire recall path to use the store's `matchByVector`

**Files:**
- Modify: `src/memory/memory-retriever.ts` (`searchSqlite` → backend-agnostic `searchStore`; drop `searchVault`/`includeVault`)

**Interfaces:**
- Produces: `retrieve()` blends `store.matchByVector` (vector) + `store.searchMemoryIndex` (lexical) — same JS blend/ranking as today, vault removed.

- [ ] **Step 1: Replace the vector pass + remove vault**

In `memory-retriever.ts`: rename `searchSqlite`→`searchStore`; its vector pass calls `(await getMemoryStore()).matchByVector(queryVec, limit, agentId)`; its lexical pass calls `store.searchMemoryIndex`. Delete `searchVault`, the `includeVault` option/branch, and the `vaultSearch` import. The blend/decay/`rankScore` logic is unchanged.

- [ ] **Step 2: Smoke recall on BOTH backends**

Run `retrieve('<known topic>')` with `MEMORY_BACKEND=sqlite` then `MEMORY_BACKEND=supabase` (after Task 8 import) — both should return ranked hits. Pre-import, supabase returns lexical-only (no vectors yet) — acceptable here.

- [ ] **Step 3: tsc + commit**

```bash
git add src/memory/memory-retriever.ts
git commit -m "refactor(mem): recall uses MemoryStore.matchByVector; remove vault from retrieval"
```

---

### Task 8: One-time import SQLite memory → Supabase (with embeddings)

**Files:**
- Create: `scripts/import-memory-to-supabase.ts`
- Create: `scripts/verify-memory-import.ts`

**Interfaces:**
- Consumes: SQLite `memory_index`/`memory_entities`/`memory_relationships`, `unpackVector`.
- Produces: Supabase rows mirroring SQLite, embeddings copied directly (BLOB→float[]).

- [ ] **Step 1: Write the importer**

Create `scripts/import-memory-to-supabase.ts`: read SQLite rows in batches; for each `memory_index` row, upsert to Supabase with `embedding: Array.from(unpackVector(blob))` when present (NO re-embedding), `tags: JSON.parse(tags||'[]')`, drop `vault_*`. Then import entities + relationships (FK order: memory_index first). Batch upserts (~200/req), log progress.

- [ ] **Step 2: Run the import**

Run: `KB_ENABLED=true npx tsx scripts/import-memory-to-supabase.ts`
Expected: ~19.5k memory rows + entities + relationships imported; progress to completion.

- [ ] **Step 3: Verify counts + embedding parity**

Create `scripts/verify-memory-import.ts` comparing SQLite vs Supabase `count(*)` and `count(embedding)` for all three tables. Run it. Expected: totals match; Supabase embedded count == SQLite embedded count. **GATE:** any mismatch → investigate before cutover.

- [ ] **Step 4: Commit**

```bash
git add scripts/import-memory-to-supabase.ts scripts/verify-memory-import.ts
git commit -m "feat(mem): one-time SQLite→Supabase memory import + count/embedding verification"
```

---

### Task 9: Cutover + remove dead vault code

**Files:**
- Modify: `.env` (`MEMORY_BACKEND=supabase`) — local, not committed
- Delete/modify: `src/memory/vault-client.ts` (delete), `src/memory/memory-pipeline.ts` (drop `mirrorMemoryToVault`), `src/memory/memory-tools.ts` (drop vault branch from `writeVaultNoteTool`/`saveSessionSummaryTool`; remove `searchVaultTool`), `src/memory/memory-service.ts` (remove `attachVaultNote`), `src/tools/registry.ts` (remove `search_vault`, `get_context_pack`, `log_handoff`, `create_checkpoint`; regenerate tool baseline)
- Modify: `src/tools/__snapshots__/tool-schemas.baseline.json`

**Interfaces:**
- Produces: memory fully on Supabase; vault code gone; tool surface reduced by 4.

- [ ] **Step 1: Remove vault code**

Delete `vault-client.ts`. Remove `mirrorMemoryToVault` + its call in `memory-pipeline.ts`. In `memory-tools.ts`, strip the vault-mirror branch from `writeVaultNoteTool`/`saveSessionSummaryTool` (keep the SQLite/store write), delete `searchVaultTool`. Remove `attachVaultNote` from `memory-service.ts`. Remove the 4 tools from `registry.ts` + their imports.

- [ ] **Step 2: Regenerate tool baseline**

Run: `KB_ENABLED=true npx tsx src/tools/__snapshots__/write-baseline.ts` then `npm run test:snapshot`. Expected: snapshot passes (4 fewer tools). (Reminder: copy untracked `/home/neuroclaw-v1/src/vision/image-utils.ts` into the worktree first so registry.ts imports resolve — do NOT commit it.)

- [ ] **Step 3: tsc + flip backend + restart E2E**

Run: `npx tsc --noEmit && npm run test:snapshot`. Set `MEMORY_BACKEND=supabase` in `/home/neuroclaw-v1/.env`. Restart the systemd service. Verify a real chat turn recalls memory (Supabase), and that a new message creates a memory that lands in Supabase with an embedding (check via `match_memories`). Measure recall latency (expect one fast RPC, well under the old vault).

- [ ] **Step 4: Commit**

```bash
git add src/memory/memory-pipeline.ts src/memory/memory-tools.ts src/memory/memory-service.ts src/tools/registry.ts src/tools/__snapshots__/tool-schemas.baseline.json
git rm src/memory/vault-client.ts
git commit -m "feat(mem): cutover to supabase backend + remove dead vault code (mirror/search/3 dead tools)"
```

---

### Task 10: Retire SQLite memory tables — ⏸️ DEFERRED (rollback anchor)

> Do NOT run until the Supabase backend has been stable in production for a chosen soak period. The SQLite `memory_index`/`memory_entities`/`memory_relationships` tables + their FTS triggers stay as the instant-rollback anchor (`MEMORY_BACKEND=sqlite` reverts). When confident: drop the FTS triggers + tables in a migration, remove `memory-store-sqlite.ts` and the `MEMORY_BACKEND` flag, and delete the import scripts. Tracked, not executed here.

---

## Self-Review

**Spec coverage:** D1 (canonical Supabase + frozen SQLite) → Tasks 8/9 + deferred 10. D2 (`MEMORY_BACKEND` flag) → Task 2. D3 (async DAO) → Tasks 2/3/6. D4 (reuse `neuroclaw_kb`) → Task 1 (no PGRST step). D5 (JS-blended recall from Supabase) → Tasks 4/7 (`match_memories` + Postgres FTS). D6 (`embedding_generate target=memory`) → Task 5. D7 (remove vault) → Task 9. Embedding-parity gate → Task 0. Import → Task 8. Out-of-scope (other tables, memory UI, ranking changes) correctly untasked.

**Placeholder scan:** Tasks 3 and 4 say "write each method out fully when implementing" for the store bodies — these are large mechanical mappings of an explicit interface (Task 2) to a known backend; the interface, the SQL (Task 1), the embedding path (Task 5), and the blend logic (Task 7) are fully specified, so the implementer has every signature and query shape. No TBD/TODO logic gaps remain.

**Type consistency:** `MemoryStore` (Task 2) is implemented identically by `sqliteStore` (Task 3) and `supabaseStore` (Task 4); `memory-service` (Task 6) delegates to it; `matchByVector` returns `MemoryIndexRow & { similarity }` consumed by `retrieve()` (Task 7). `embedding_generate.target` adds `'memory'` (Task 5) matching the worker branch and `supabaseStore.indexMemory` enqueue. `MemoryIndexRow`/`MemoryIndexInput`/`AttachGraphInput`/`MemoryRelationshipRow` are defined once in `memory-service.ts` and imported everywhere.

# Memory → Supabase Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Rev 2 (2026-06-24)** — incorporates A.S.A.G.I review: fixes the store↔service recursion (the SQLite backend OWNS the SQL; `memory-service` becomes a pure delegator), splits the rewire inventory into DAO-callers vs raw-`memory_index`-SQL sites (which otherwise desync after cutover), pins the new-memory embedder, drops the divergent agent filter, fixes the `listEmbeddedMemoryIndex` return type, and drops the decorative `MEM_DB_SCHEMA`.

**Goal:** Move `memory_index` + `memory_entities` + `memory_relationships` from local SQLite into the existing Supabase `neuroclaw_kb` pgvector schema, selectable by a `MEMORY_BACKEND` flag, and remove the dead Obsidian/VaultMind vault code.

**Architecture:** A new async `MemoryStore` interface has two implementations: `memory-store-sqlite.ts` (which **owns** the raw prepared statements, moved out of `memory-service.ts`) and `memory-store-supabase.ts` (new, pgvector). `memory-service.ts` becomes a thin async **delegator** to the selected store — it holds NO SQL of its own, so the store never recurses back into it. Embeddings reuse the `embedding_generate` job with `target: 'memory'`. Recall is a JS-blended vector+FTS two-pass sourced from a `match_memories` RPC + Postgres FTS. Memory tables live in the already-exposed `neuroclaw_kb` schema (no new PostgREST exposure). SQLite tables are frozen as a rollback anchor, not dropped.

**Tech Stack:** TypeScript, `@supabase/supabase-js` (installed), `better-sqlite3` (existing), `zod`, `tsx`. No unit-test framework — `npx tsc --noEmit` + runnable `tsx` smoke scripts are the gates (repo convention; same as the KB migration).

## Global Constraints

- **Embedding model locked to `text-embedding-3-small` (1536 dims).** Existing SQLite BLOB vectors are copied directly; the live re-embed path for NEW memories MUST match or cosine degrades. New-memory embedding goes through a **pinned** path (Task 5) that validates `dim===1536` and normalized model `=== text-embedding-3-small`, returning null on mismatch — same guard `embedKbText` uses. Plus a boot assertion when `MEMORY_BACKEND=supabase`.
- **`MEMORY_EMBEDDINGS_ENABLED=true` required** (already on).
- **Reuse the lazy `getSupabase()` client** (`src/db/supabase.ts`) — it already targets `config.kb.dbSchema = neuroclaw_kb`. Memory tables share that schema, so the **same client** serves both. (No separate memory client, no `MEM_DB_SCHEMA` — see decision M2.)
- **Memory tables go in `neuroclaw_kb`** — already exposed + granted, so NO `PGRST_DB_SCHEMAS` change.
- **Supabase RPC schema-qualifies the operator:** `m.embedding operator(extensions.<=>) query_embedding` (KB lesson).
- **No agent filter on the vector pass.** Today's `searchSqlite` does NOT filter the vector recall by `agent_id`; both backends must match that, or recall changes behavior and the two backends diverge. The RPC takes no `filter_agent`.
- **`MEMORY_BACKEND` defaults to `sqlite`** through the whole plan until Task 9 (cutover). Nothing changes for users until then.
- **`memory-service.ts` holds NO SQL after Task 6** — all `memory_index`/entities/relationships SQL lives in `memory-store-sqlite.ts`. This is what prevents the delegator↔store recursion.
- **Every raw-`memory_index`-SQL site outside the DAO must route through a store method** (Task 7), or it silently operates on the frozen SQLite copy after cutover (split-brain).
- **Worktree discipline:** branch `agent/native-kb-supabase` in `/home/nclaw-worktrees/native-kb-supabase`. `git add <specific files>` only. `docs/superpowers/**` is gitignored → `git add -f`.
- **SQLite memory tables are NEVER dropped here** — Task 10 (drop) is deferred; they're the rollback anchor.

---

### Task 0: De-risk gate — introspect current memory + confirm embedding parity

This is a HARD GATE. If embedding model/dims don't match, STOP.

**Files:** Create `scripts/introspect-memory.ts`; Create `docs/superpowers/specs/2026-06-24-memory-current-state.md`.

**Interfaces:** Produces confirmed counts, embedded count, distinct `embedding_model`, sample vector length, type distribution.

- [ ] **Step 1: Write the introspection script**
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
console.log('sample vector dim:', unpackVector(row?.embedding)?.length);
```

- [ ] **Step 2: Run + verify.** Run: `npx tsx scripts/introspect-memory.ts`. Expected: `embedded` ≈ total; `models` = `text-embedding-3-small` (and/or `openai/text-embedding-3-small`); `sample vector dim: 1536`. **HARD GATE:** dim ≠ 1536 or foreign model → STOP, record, surface.

- [ ] **Step 3: Record findings** in `docs/superpowers/specs/2026-06-24-memory-current-state.md`.

- [ ] **Step 4: Commit**
```bash
git add scripts/introspect-memory.ts
git add -f docs/superpowers/specs/2026-06-24-memory-current-state.md
git commit -m "feat(mem): memory introspection + embedding-parity de-risk gate"
```

---

### Task 1: Supabase memory schema + match RPC (in `neuroclaw_kb`)

**Files:** Create `sql/mem-schema.sql`.

**Interfaces:** Produces (in Supabase `neuroclaw_kb`): `memory_index`, `memory_entities`, `memory_relationships`; RPC `match_memories(query_embedding, match_count)` — **no agent filter** (matches current recall).

- [ ] **Step 1: Write the schema SQL.** Mirrors `sql/kb-schema.sql` (tables → RPC → grants → indexes; vector index non-fatal). `id` is `text` (existing UUIDs). No `vault_*` columns.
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
  id text primary key,
  memory_id text not null references neuroclaw_kb.memory_index(id) on delete cascade,
  name text not null, entity_type text, created_at timestamptz default now()
);

create table if not exists neuroclaw_kb.memory_relationships (
  id text primary key,
  memory_id text not null references neuroclaw_kb.memory_index(id) on delete cascade,
  subject text not null, verb text not null, object text not null,
  confidence real default 0.7, valid_from timestamptz default now(),
  valid_to timestamptz, created_at timestamptz default now()
);

create or replace function neuroclaw_kb.match_memories(
  query_embedding vector(1536),
  match_count     int default 20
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
  order by m.embedding operator(extensions.<=>) query_embedding
  limit match_count;
end;
$$;

grant all on all tables in schema neuroclaw_kb to service_role;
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
    exception when others then raise notice 'mem: no vector index (%); seq scan', sqlerrm; end;
  end;
end $$;
```

- [ ] **Step 2: Apply on the Supabase host (USER ACTION).** Run in Studio SQL editor. No PostgREST restart — `neuroclaw_kb` already exposed.

- [ ] **Step 3: Verify reachable.** Run: `KB_ENABLED=true npx tsx -e "import 'dotenv/config'; import('./src/db/supabase').then(async ({getSupabase})=>{const sb=getSupabase(); for(const t of ['memory_index','memory_entities','memory_relationships']){const r=await sb.from(t).select('*',{count:'exact',head:true}); console.log(t, r.error?.message ?? 'ok '+r.count);} const m=await sb.rpc('match_memories',{query_embedding:new Array(1536).fill(0),match_count:1}); console.log('match_memories', m.error?.message ?? 'ok');})"`. Expected: tables `ok 0`; `match_memories ok`.

- [ ] **Step 4: Commit**
```bash
git add sql/mem-schema.sql
git commit -m "feat(mem): supabase memory schema (neuroclaw_kb) + match_memories RPC + grants"
```

---

### Task 2: Config flag + async `MemoryStore` interface + selector

**Files:** Modify `src/config.ts`; Create `src/memory/memory-store.ts`; Modify `.env.example`.

**Interfaces:** Produces `config.memory.backend` (`'sqlite'|'supabase'`); `MemoryStore` interface + `getMemoryStore(): Promise<MemoryStore>`.

- [ ] **Step 1: Add config** (no `MEM_DB_SCHEMA` — memory shares the KB client/schema):
```ts
  get memory() {
    return { backend: (process.env.MEMORY_BACKEND ?? 'sqlite').trim().toLowerCase() === 'supabase' ? 'supabase' as const : 'sqlite' as const };
  },
```

- [ ] **Step 2: Define the interface.** Create `src/memory/memory-store.ts`. NOTE the corrected `listEmbeddedMemoryIndex` return type (`MemoryIndexRow.embedding` is `Buffer|null`, so we `Omit` it), and the extra methods the raw-SQL sites (Task 7) need (`getStats`, `countByType`, `detachSession`, `findDuplicateId`):
```ts
import type { MemoryIndexRow, MemoryIndexInput, AttachGraphInput, MemoryRelationshipRow } from './memory-service';

export type EmbeddedMemoryRow = Omit<MemoryIndexRow, 'embedding'> & { embedding: number[] };
export interface MemoryStats { total: number; lastHour: number; lastDay: number; }

export interface MemoryStore {
  indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow>;
  getMemoryIndexById(id: string): Promise<MemoryIndexRow | null>;
  searchMemoryIndex(query: string, limit: number): Promise<MemoryIndexRow[]>;     // lexical/FTS
  listEmbeddedMemoryIndex(opts: { limit: number }): Promise<EmbeddedMemoryRow[]>;
  listMemoryIndex(opts: { limit?: number; type?: string; sessionId?: string }): Promise<MemoryIndexRow[]>;
  matchByVector(queryVector: number[], limit: number): Promise<Array<MemoryIndexRow & { similarity: number }>>;
  touchMemoryAccess(id: string): Promise<void>;
  updateMemory(id: string, patch: Partial<Pick<MemoryIndexRow,'type'|'title'|'summary'|'salience'|'importance'>>): Promise<void>;
  deleteMemory(id: string): Promise<void>;
  detachSession(sessionId: string): Promise<void>;                                // session-cleanup
  findDuplicateId(opts: { type: string; title: string; agentId: string | null; withinHours: number }): Promise<string | null>; // dedup
  getStats(): Promise<MemoryStats>;                                               // dashboard
  countByType(): Promise<Array<{ type: string; n: number }>>;                     // dashboard
  attachMemoryGraph(input: AttachGraphInput): Promise<{ entities: number; relationships: number }>;
  findMemoriesByEntity(name: string, limit: number): Promise<MemoryIndexRow[]>;
  findRelationshipsForEntity(name: string, limit: number): Promise<MemoryRelationshipRow[]>;
  topEntities(limit: number): Promise<Array<{ name: string; mentions: number; last_seen: string }>>;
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
export function resetMemoryStore(): void { cached = null; }
```

- [ ] **Step 3: Document env** in `.env.example`:
```
# Memory store backend: sqlite (local, default) or supabase (neuroclaw_kb pgvector,
# same schema/client as the KB). Memory requires MEMORY_EMBEDDINGS_ENABLED=true.
MEMORY_BACKEND=sqlite
```

- [ ] **Step 4: tsc + commit.** Stub `memory-store-sqlite.ts`/`memory-store-supabase.ts` with `export const sqliteStore = {} as any` temporarily so tsc resolves, OR create them in Tasks 3/4 and accept the unresolved import until then. Prefer creating Task 3 next.
```bash
git add src/config.ts src/memory/memory-store.ts .env.example
git commit -m "feat(mem): MEMORY_BACKEND flag + async MemoryStore interface + selector"
```

---

### Task 3: SQLite backend — OWNS the raw SQL (extracted from memory-service)

> **This is the recursion fix.** The store holds the prepared statements; it does NOT call `memory-service` (which becomes a delegator in Task 6). Move the SQL bodies out of `memory-service.ts` into here.

**Files:** Create `src/memory/memory-store-sqlite.ts`; Modify `src/memory/memory-retriever.ts` (export `cosine` for reuse).

**Interfaces:** Consumes `getDb()`, `embedText`/`unpackVector`, `cosine`. Produces `sqliteStore: MemoryStore`.

- [ ] **Step 1: Implement the SQLite store with the actual SQL.** Copy the prepared-statement bodies currently in `memory-service.ts` (`indexMemory` INSERT + the `embedding_generate` enqueue, `getMemoryIndexById`, `searchMemoryIndex` FTS5, `listEmbeddedMemoryIndex`, `listMemoryIndex`, `touchMemoryAccess`, `attachMemoryGraph`, `findMemoriesByEntity`, `findRelationshipsForEntity`, `topEntities`) into store methods. Add the new methods with direct SQL: `updateMemory` (`UPDATE memory_index SET ...`), `deleteMemory` (`DELETE FROM memory_index WHERE id=?` — FTS trigger + FK cascade handle the rest), `detachSession` (`UPDATE memory_index SET session_id=NULL WHERE session_id=?`), `findDuplicateId` (`SELECT id FROM memory_index WHERE type=? AND title=? AND (agent_id IS ? ) AND created_at > datetime('now', ?) LIMIT 1`), `getStats` (the three COUNT(*) queries — total / last hour / last day), `countByType` (`GROUP BY type`). `matchByVector` is the current `searchSqlite` vector pass extracted: cosine ≥0.30 over `listEmbeddedMemoryIndex({limit:400})`, sorted, sliced to `limit`, **no agent filter**. `listEmbeddedMemoryIndex` unpacks the BLOB to `number[]` to satisfy `EmbeddedMemoryRow`.
```ts
import type { MemoryStore, EmbeddedMemoryRow, MemoryStats } from './memory-store';
import { getDb, enqueueJob } from '../db';
import { unpackVector } from './embeddings';
import { cosine } from './memory-retriever';
import { randomUUID } from 'crypto';
// ... full bodies; e.g.:
export const sqliteStore: MemoryStore = {
  async matchByVector(vec, limit) {
    const rows = (await sqliteStore.listEmbeddedMemoryIndex({ limit: 400 }));
    return rows.map(r => ({ row: r, sim: cosine(vec, r.embedding) }))
      .filter(x => x.sim >= 0.30).sort((a,b)=>b.sim-a.sim).slice(0, limit)
      .map(x => ({ ...(x.row as any), similarity: x.sim }));
  },
  // …all other methods with their prepared statements (written out in full on implementation).
};
```

- [ ] **Step 2: Smoke (backend sqlite, behavior unchanged).** Create `scripts/mem-smoke-sqlite.ts`: `getMemoryStore()` → `getStats()`, `searchMemoryIndex('test')`, and `matchByVector(embedText('<topic>'))`. Run: `MEMORY_EMBEDDINGS_ENABLED=true npx tsx scripts/mem-smoke-sqlite.ts`. Expected: returns existing memories; stats match Task 0 counts.

- [ ] **Step 3: tsc + commit**
```bash
git add src/memory/memory-store-sqlite.ts src/memory/memory-retriever.ts scripts/mem-smoke-sqlite.ts
git commit -m "feat(mem): sqlite MemoryStore backend owns the prepared-statement SQL"
```

---

### Task 4: Supabase backend

**Files:** Create `src/memory/memory-store-supabase.ts`.

**Interfaces:** Consumes `getSupabase()`, the pinned embedder (Task 5). Produces `supabaseStore: MemoryStore`.

- [ ] **Step 1: Implement the Supabase store.** Each method maps to a `getSupabase().from('memory_index')...` call, fail-soft (try/catch → empty/no-op, like KB tools). Specifics:
  - `indexMemory`: `randomUUID()` → `insert` row (`tags` as the JS array → jsonb; embedding null) → `enqueueJob('embedding_generate', { target:'memory', rowId:id, text: summary??title })` → return the row. **It does its own insert+enqueue — it does NOT call `memory-service.indexMemory`** (avoids the double-enqueue/recursion).
  - `matchByVector`: `rpc('match_memories', { query_embedding: vec, match_count: limit })`, map rows to `MemoryIndexRow & {similarity}`.
  - `searchMemoryIndex`: `.select('*').textSearch('content_search', query, { type: 'websearch' }).limit(limit)`.
  - `findDuplicateId`: `.select('id').eq('type',...).eq('title',...).gte('created_at', cutoffISO)` (+ agent eq/null) `.limit(1)`.
  - `getStats`/`countByType`: head `count:'exact'` queries with `.gte('created_at', ...)`; group-by via an RPC or client-side over a capped select (small).
  - `findMemoriesByEntity`: `from('memory_entities').select('memory_id').ilike('name', name)` then fetch those `memory_index` rows.
  - **`tags` coercion:** the column is `jsonb`; `MemoryIndexRow.tags` is typed `string | null` (a JSON string). On READ, `JSON.stringify(row.tags ?? [])` before returning so the row matches its declared type. On WRITE, parse the incoming `tags` string to an array for jsonb. (Silent footgun if skipped — an array leaks where a string is typed.)
  - `last_accessed`/`created_at`: timestamptz → return as ISO string.

- [ ] **Step 2: Smoke (Task 1 schema live; embeddings null pre-Task-5/8).** Create `scripts/mem-smoke-supabase.ts`: `MEMORY_BACKEND=supabase` → `indexMemory` test row → `getMemoryIndexById` → `searchMemoryIndex` (lexical hit by title) → `getStats` → cleanup. Run: `MEMORY_BACKEND=supabase KB_ENABLED=true MEMORY_EMBEDDINGS_ENABLED=true npx tsx scripts/mem-smoke-supabase.ts`. Expected: insert ok, lexical search returns the row, stats count it.

- [ ] **Step 3: tsc + commit**
```bash
git add src/memory/memory-store-supabase.ts scripts/mem-smoke-supabase.ts
git commit -m "feat(mem): supabase MemoryStore backend (match_memories + Postgres FTS, tags jsonb coercion)"
```

---

### Task 5: Pinned new-memory embedding via `embedding_generate target='memory'`

> The union already contains `'memory'` (db.ts:4221) — the real work is the `rowId` type + the worker branch + **pinning the model** (the Global Constraint).

**Files:** Modify `src/db.ts` (`rowId`); Modify `src/system/job-worker.ts` (worker branch); Modify `src/memory/kb-embeddings.ts` or add a shared pinned helper; Modify the boot path for an assertion.

**Interfaces:** Produces: `target:'memory'` writes a **pinned** (1536/text-embedding-3-small) vector to Supabase `memory_index.embedding`.

- [ ] **Step 1: Widen `rowId`.** In `src/db.ts` `EmbeddingGeneratePayload`, change `rowId?: number;` → `rowId?: number | string;` (memory ids are text UUIDs). The `target` union already includes `'memory'` — no change there.

- [ ] **Step 2: Worker branch with a pinned embedder.** Reuse the KB's pin guard. In `src/kb/kb-embeddings.ts` add an exported generic pin (or reuse `embedKbText` since both lock to 1536/text-embedding-3-small):
```ts
// already exists: embedKbText returns number[]|null, guarding dim===1536 + normalized model.
```
In `_runEmbeddingJob`, add before the kb branches:
```ts
if (payload.target === 'memory') {
  const { embedKbText } = await import('../kb/kb-embeddings'); // pinned 1536 + model-normalized
  const vector = await embedKbText(payload.text);
  if (!vector) return JSON.stringify({ ok: false, reason: 'embedder_unavailable_or_model_mismatch' });
  const { getSupabase } = await import('../db/supabase');
  const { error } = await getSupabase().from('memory_index')
    .update({ embedding: vector, embedding_model: 'text-embedding-3-small' })
    .eq('id', payload.rowId);
  if (error) throw new Error(`mem embed: ${error.message}`);
  return JSON.stringify({ ok: true, target: 'memory', rowId: payload.rowId });
}
```
(If `KB_EMBEDDING_MODEL` and `MEMORY_EMBEDDING_MODEL` could differ in this deployment, instead factor a `embedPinned(text, 'text-embedding-3-small')` and use it in both KB and memory branches. They are both `text-embedding-3-small` today, so `embedKbText` is correct and DRY.)

- [ ] **Step 3: Boot assertion.** Add `assertMemoryEmbeddingHealthy()` (mirror `assertKbEmbeddingHealthy`): when `config.memory.backend === 'supabase'`, throw if `!config.embeddings.enabled` or `normalizeModel(config.embeddings.model) !== 'text-embedding-3-small'`. Call it next to `assertKbEmbeddingHealthy()` in `src/dashboard/server.ts`.

- [ ] **Step 4: tsc + commit**
```bash
git add src/db.ts src/system/job-worker.ts src/kb/kb-embeddings.ts src/dashboard/server.ts
git commit -m "feat(mem): pinned embedding_generate target=memory + boot parity guard"
```

---

### Task 6: `memory-service.ts` becomes a pure async delegator

> **Recursion fix, part 2.** After Task 3 moved the SQL into `memory-store-sqlite.ts`, the `memory-service` exports now delegate to `getMemoryStore()` and hold NO SQL. The store no longer calls these exports, so there is no loop.

**Files:** Modify `src/memory/memory-service.ts`.

**Interfaces:** Produces async `memory-service` exports that delegate to the store; type exports (`MemoryIndexRow` etc.) unchanged.

- [ ] **Step 1: Replace each `memory_index`/entities/relationships function body with a delegator.** e.g.:
```ts
export async function indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow> { return (await getMemoryStore()).indexMemory(input); }
export async function searchMemoryIndex(q: string, limit = 50): Promise<MemoryIndexRow[]> { return (await getMemoryStore()).searchMemoryIndex(q, limit); }
// …getMemoryIndexById, listEmbeddedMemoryIndex, listMemoryIndex, touchMemoryAccess,
//   attachMemoryGraph, findMemoriesByEntity, findRelationshipsForEntity, topEntities — all delegators.
```
Keep `saveMemory`/`getMemories`/`searchMemories` (the legacy generic `memories` table, NOT `memory_index`) **sync and untouched** — different table. `attachVaultNote` is removed in Task 9.

- [ ] **Step 2: tsc — fix `await` at DAO call sites.** This is the async ripple. Run `npx tsc --noEmit` and add `await` (make callers async as needed) for every DAO caller: `memory-pipeline.ts`, `memory-retriever.ts`, `dream-cycle.ts`, `user-profiler.ts`, `diagnostics/memory-check.ts`. (These call DAO functions; they are NOT the raw-SQL sites — those are Task 7.)

- [ ] **Step 3: tsc clean.** Expected: clean except the pre-existing `vision-service.ts`→`image-utils.ts` worktree gotcha. tsc is the safety net for missed awaits.

- [ ] **Step 4: Smoke (backend sqlite — identical behavior).** Re-run `scripts/mem-smoke-sqlite.ts` + a `retrieve('<topic>')`. Expected: identical to pre-refactor.

- [ ] **Step 5: Commit**
```bash
git add src/memory/memory-service.ts src/memory/memory-pipeline.ts src/memory/memory-retriever.ts src/memory/dream-cycle.ts src/system/user-profiler.ts src/diagnostics/memory-check.ts
git commit -m "refactor(mem): memory-service is a pure async delegator over MemoryStore (no SQL, no recursion)"
```

---

### Task 7: Route raw-`memory_index` SQL through the store + rewire recall

> **Split-brain fix.** Several sites bypass the DAO and hit `memory_index` with raw `db.prepare`. After cutover they'd read/write the frozen SQLite copy. Each must go through a store method.

**Raw-SQL inventory (audited):**
| Site | Current raw SQL | Fix |
|---|---|---|
| `memory-retriever.ts` searchSqlite vector+lexical | (already moved to store in T3/T6) | rename `searchSqlite`→`searchStore`, call `store.matchByVector` + `store.searchMemoryIndex`; **delete `searchVault`/`includeVault`/`vaultSearch`** |
| `memory-pipeline.ts:101` dedup `SELECT id` | raw | `store.findDuplicateId(...)` |
| `memory-pipeline.ts:23,31` vault cap counts | raw | **deleted with `mirrorMemoryToVault`** (Task 9) |
| `session-cleanup.ts:100` `UPDATE … session_id=NULL` | raw | `store.detachSession(sessionId)` |
| `routes.ts:681-682` stats counts | raw | `store.getStats()` |
| `routes.ts:683` promoted = `vault_path NOT NULL` | raw, dead column | **remove the "promoted" stat** (vault gone; no replacement) |
| `routes.ts:1750-1772` listing + type breakdown + stats | raw | `store.listMemoryIndex` + `store.countByType` + `store.getStats` |
| `routes.ts:2175` `WHERE vault_path = ?` lookup | raw, dead column | **remove** (vault gone — Task 9) |
| `user-profiler.ts:109` `SELECT title,summary` | raw | `store.searchMemoryIndex` or `store.listMemoryIndex` (pick by intent) |
| `memory-consolidator.ts` | **unimplemented stub** (`throw 'not implemented'`) | add a note: when implemented, use `store.*` only |

**Files:** Modify `src/memory/memory-retriever.ts`, `src/memory/memory-pipeline.ts`, `src/system/session-cleanup.ts`, `src/dashboard/routes.ts`, `src/system/user-profiler.ts`; add a comment in `src/memory/memory-consolidator.ts`.

- [ ] **Step 1: Rewire recall.** In `memory-retriever.ts`: `searchStore` calls `store.matchByVector` (vector) + `store.searchMemoryIndex` (lexical); same JS blend/decay/`rankScore`. Delete `searchVault`, `includeVault`, the `vaultSearch` import.

- [ ] **Step 2: Route the writers/readers** through the new store methods per the table (dedup → `findDuplicateId`; session-cleanup → `detachSession`; routes stats/listing → `getStats`/`countByType`/`listMemoryIndex`; user-profiler → `searchMemoryIndex`). Remove the two vault_path-referencing raw queries (routes 683, 2175) — these are dead once the vault is gone (Task 9 also removes them; doing it here is fine).

- [ ] **Step 3: tsc clean + smoke both backends.** Run `npx tsc --noEmit`. Then `retrieve('<topic>')` with `MEMORY_BACKEND=sqlite` and (after Task 8) `=supabase` — both return ranked hits. Confirm the dashboard `/api/status` + memory listing endpoints return numbers from `getStats`/`countByType`.

- [ ] **Step 4: Commit**
```bash
git add src/memory/memory-retriever.ts src/memory/memory-pipeline.ts src/system/session-cleanup.ts src/dashboard/routes.ts src/system/user-profiler.ts src/memory/memory-consolidator.ts
git commit -m "fix(mem): route all raw memory_index SQL through MemoryStore (no split-brain after cutover); recall via store"
```

---

### Task 8: One-time import SQLite memory → Supabase (with embeddings)

**Files:** Create `scripts/import-memory-to-supabase.ts`; Create `scripts/verify-memory-import.ts`.

**Interfaces:** Produces Supabase rows mirroring SQLite, embeddings copied directly (BLOB→`number[]`, no re-embed).

- [ ] **Step 1: Write the importer.** Read SQLite rows in batches; upsert to Supabase `memory_index` with `embedding: Array.from(unpackVector(blob))` when present, `embedding_model`, `tags: JSON.parse(tags||'[]')` (→ jsonb), dropping `vault_*`. Then `memory_entities` + `memory_relationships` (memory_index first for FK). Batch ~200/req; log progress.

- [ ] **Step 2: Run.** `KB_ENABLED=true npx tsx scripts/import-memory-to-supabase.ts`. Expected: ~19.5k memories + entities + relationships imported.

- [ ] **Step 3: Verify.** `scripts/verify-memory-import.ts` compares SQLite vs Supabase `count(*)` and `count(embedding)` per table. Run it. Expected: totals match; embedded counts match. **GATE:** mismatch → investigate before cutover.

- [ ] **Step 4: Commit**
```bash
git add scripts/import-memory-to-supabase.ts scripts/verify-memory-import.ts
git commit -m "feat(mem): one-time SQLite→Supabase memory import + count/embedding verification"
```

---

### Task 9: Cutover + remove dead vault code

**Files:** Modify `.env` (`MEMORY_BACKEND=supabase`, local); Delete `src/memory/vault-client.ts`; Modify `src/memory/memory-pipeline.ts` (drop `mirrorMemoryToVault` + cap-count SQL), `src/memory/memory-tools.ts` (drop vault branch from `writeVaultNoteTool`/`saveSessionSummaryTool`; remove `searchVaultTool`), `src/memory/memory-service.ts` (remove `attachVaultNote`), `src/tools/registry.ts` (remove `search_vault`, `get_context_pack`, `log_handoff`, `create_checkpoint`); regenerate `src/tools/__snapshots__/tool-schemas.baseline.json`.

- [ ] **Step 1: Remove vault code** per the file list (anything routes.ts still references via `vault_path` was already removed in Task 7).

- [ ] **Step 2: Regenerate tool baseline.** Copy untracked `/home/neuroclaw-v1/src/vision/image-utils.ts` into the worktree first (do NOT commit it). Run `KB_ENABLED=true npx tsx src/tools/__snapshots__/write-baseline.ts` then `npm run test:snapshot`. Expected: passes (4 fewer tools).

- [ ] **Step 3: tsc + flip + restart E2E.** `npx tsc --noEmit && npm run test:snapshot`. Set `MEMORY_BACKEND=supabase` in `/home/neuroclaw-v1/.env`. Restart systemd. Verify: a chat turn recalls memory from Supabase; a new message creates a memory that lands in Supabase WITH an embedding (check via `match_memories`); measure recall latency (one RPC, well under the old vault).

- [ ] **Step 4: Commit**
```bash
git add src/memory/memory-pipeline.ts src/memory/memory-tools.ts src/memory/memory-service.ts src/tools/registry.ts src/tools/__snapshots__/tool-schemas.baseline.json
git rm src/memory/vault-client.ts
git commit -m "feat(mem): cutover to supabase backend + remove dead vault code (mirror/search/3 dead tools)"
```

---

### Task 10: Retire SQLite memory tables — ⏸️ DEFERRED (rollback anchor)

> Do NOT run until the Supabase backend has been stable for a chosen soak period. The SQLite `memory_index`/`memory_entities`/`memory_relationships` + FTS triggers stay as the instant-rollback anchor (`MEMORY_BACKEND=sqlite` reverts). When confident: drop the FTS triggers + tables, remove `memory-store-sqlite.ts` + the `MEMORY_BACKEND` flag + import scripts. Tracked, not executed here.

---

## Self-Review

**Spec coverage:** Supabase-canonical + frozen-SQLite (D1) → T8/T9 + deferred T10. `MEMORY_BACKEND` flag (D2) → T2. Async DAO (D3) → T2/T3/T6. Reuse `neuroclaw_kb` (D4, M2) → T1 (no PGRST, no `MEM_DB_SCHEMA`). JS-blended recall from Supabase (D5) → T4/T7. `embedding_generate target=memory` pinned (D6, fix #3) → T5. Remove vault (D7) → T7 (read path) + T9 (code). Embedding-parity gate → T0. Import-not-re-embed → T8.

**Review fixes verified present:** (#1 recursion) T3 store owns SQL + T6 service delegates — no svc↔store loop, stated in Global Constraints + both task headers. (#2 raw-SQL split-brain) T7 has the audited raw-SQL inventory table with a store-method fix per site (incl. `memory-pipeline:101` dedup and `user-profiler:109` the reviewer's list plus two more I found; `memory-consolidator` correctly noted as a stub, not live SQL). (#3 pinned embed) T5 uses `embedKbText`/pinned path + boot assertion. (#4 return type) `EmbeddedMemoryRow = Omit<MemoryIndexRow,'embedding'> & { embedding: number[] }` in T2. (#5 agent filter) RPC + `matchByVector` take no agent arg (T1/T2/T3/T4). (M1) T5 Step 1 notes the union already has `'memory'`. (M2) `MEM_DB_SCHEMA` dropped; shares KB client. (M3) tags jsonb↔string coercion called out at T4 Step 1; double-enqueue avoided by T4 `indexMemory` owning its insert+enqueue (not calling svc).

**Type consistency:** `MemoryStore` (T2) implemented identically by `sqliteStore` (T3) + `supabaseStore` (T4); `memory-service` (T6) delegates; `matchByVector` returns `MemoryIndexRow & {similarity}` consumed by `retrieve()` (T7). `EmbeddedMemoryRow` used by `listEmbeddedMemoryIndex` + `matchByVector`'s sqlite cosine. `embedding_generate.target` already `'memory'`; `rowId: number|string` (T5). Types `MemoryIndexRow`/`MemoryIndexInput`/`AttachGraphInput`/`MemoryRelationshipRow` defined once in `memory-service.ts`.

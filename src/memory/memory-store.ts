// Memory storage backend abstraction. Two implementations — sqlite (local,
// default) and supabase (neuroclaw_kb pgvector) — selected by MEMORY_BACKEND.
// `memory-service.ts` delegates to the selected store; the store owns all SQL,
// so the service never recurses back into the store.
import type {
  MemoryIndexRow, MemoryIndexInput, AttachGraphInput, MemoryRelationshipRow,
} from './memory-service';

// MemoryIndexRow.embedding is `Buffer | null`; the recall path needs a plain
// number[]. Omit the buffer field and re-add it as number[].
export type EmbeddedMemoryRow = Omit<MemoryIndexRow, 'embedding'> & { embedding: number[] };

export interface MemoryStats { total: number; lastHour: number; lastDay: number; }

export interface MemoryStore {
  // ── writes ────────────────────────────────────────────────────────────────
  indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow>;
  updateMemory(id: string, patch: Partial<Pick<MemoryIndexRow, 'type' | 'title' | 'summary' | 'salience' | 'importance'>>): Promise<void>;
  // Returns TRUE only when the delete is CONFIRMED gone. The supabase adapter
  // used to swallow its error into a logger.warn and return void, so callers
  // counted an attempt as a success — a failed delete reported as a deletion.
  // Both destructive consumers (dream-cycle dedupe/prune) tally on this value,
  // so an unconfirmed delete can no longer inflate a "merged"/"pruned" count.
  deleteMemory(id: string): Promise<boolean>;
  touchMemoryAccess(id: string): Promise<void>;
  detachSession(sessionId: string): Promise<void>;
  attachMemoryGraph(input: AttachGraphInput): Promise<{ entities: number; relationships: number }>;

  // ── reads ─────────────────────────────────────────────────────────────────
  getMemoryIndexById(id: string): Promise<MemoryIndexRow | null>;
  searchMemoryIndex(query: string, limit: number): Promise<MemoryIndexRow[]>;          // lexical / FTS
  listEmbeddedMemoryIndex(opts: { limit: number }): Promise<EmbeddedMemoryRow[]>;       // candidate set for cosine
  // order: 'desc' (default) = newest first. 'asc' = OLDEST first — required by
  // any consumer that filters for age (prune), which otherwise fetches the
  // newest N rows and then asks which of them are old. See dream-cycle prune().
  listMemoryIndex(opts: { limit?: number; type?: string; sessionId?: string; order?: 'asc' | 'desc' }): Promise<MemoryIndexRow[]>;
  matchByVector(queryVector: number[], limit: number): Promise<Array<MemoryIndexRow & { similarity: number }>>; // vector recall (raw cosine ≥0.30)

  // ── dashboard / dedup helpers (replace raw memory_index SQL elsewhere) ──────
  // No agent predicate, deliberately. Reads are NOT agent-scoped: memory-retriever
  // gives same-agent rows a soft AGENT_AFFINITY_BOOST and explicitly refuses a hard
  // agent filter, so every agent can already retrieve every row. Partitioning dedup
  // by agent therefore bought no isolation and cost real duplication — N agents each
  // kept their own copy of one shared fact (45 live copies of `[domain] software
  // development` across 10 agents). Matching on type+title alone is correct BECAUSE
  // reads are global: suppressing a second copy loses nothing but the affinity boost.
  findDuplicateId(opts: { type: string; title: string; withinHours: number }): Promise<string | null>;
  getStats(): Promise<MemoryStats>;
  countByType(): Promise<Array<{ type: string; n: number }>>;

  // ── graph queries ───────────────────────────────────────────────────────────
  findMemoriesByEntity(name: string, limit: number): Promise<MemoryIndexRow[]>;
  findRelationshipsForEntity(name: string, limit: number): Promise<MemoryRelationshipRow[]>;
  topEntities(limit: number): Promise<Array<{ name: string; mentions: number; last_seen: string }>>;
}

// TWO cache slots, not one. The obvious single-slot sketch cannot express the
// `bypassDefense` exemption at all: once the slot is warm there is nowhere to
// get the undecorated base from, and worse, a bypass call arriving FIRST would
// poison the slot and strip memory-defense fleet-wide for the process lifetime.
// Both failure modes are silent — neither throws, neither logs. Hence the split.
let cachedBase:    MemoryStore | null = null;   // raw adapter
let cachedGuarded: MemoryStore | null = null;   // adapter + memory-defense

async function resolveBase(): Promise<MemoryStore> {
  if (cachedBase) return cachedBase;
  const { config } = await import('../config');
  cachedBase = config.memory.backend === 'supabase'
    ? (await import('./memory-store-supabase')).supabaseStore
    : (await import('./memory-store-sqlite')).sqliteStore;
  return cachedBase;
}

/**
 * Resolve the active memory store (lazy, cached).
 *
 * By default the store is wrapped in the memory-defense decorator, which scans
 * `title`/`summary`/`tags[]` on `indexMemory` and `title`/`summary` on
 * `updateMemory` for credential and PII shapes (see memory-defense-store.ts).
 * This is the ONLY content scan on any memory_index write path.
 *
 * @param opts.bypassDefense Return the raw, unscanned adapter. One sanctioned
 *   caller: `broker/memoryDecorrupt.ts`, which rewrites text the scanner may
 *   already have redacted and would otherwise ping-pong against it. Greppable
 *   on purpose — every use needs a justification comment at the call site.
 */
export async function getMemoryStore(
  opts: { bypassDefense?: boolean } = {},
): Promise<MemoryStore> {
  const base = await resolveBase();
  // The bypass NEVER reads or writes the guarded slot. Reading it would hand
  // back a decorated store (exemption silently dead); writing it would strip
  // defense for every later caller.
  if (opts.bypassDefense) return base;

  const { config } = await import('../config');
  if (!config.memory.defenseEnabled) return base;

  if (!cachedGuarded) {
    const { withMemoryDefense } = await import('./memory-defense-store');
    const { configureMemoryDefense } = await import('./memory-defense');
    // Throws when enabled without MEMORY_DEFENSE_SALT — deliberately loud, and
    // at first store resolution rather than at the first write.
    configureMemoryDefense({
      enabled:    config.memory.defenseEnabled,
      dryRun:     config.memory.defenseDryRun,
      aggressive: config.memory.defenseAggressive,
      salt:       config.memory.defenseSalt,
    });
    cachedGuarded = withMemoryDefense(base);
  }
  return cachedGuarded;
}

/** Test seam / config hot-reload: drop the cached stores so the next call re-selects. */
export function resetMemoryStore(): void { cachedBase = null; cachedGuarded = null; }

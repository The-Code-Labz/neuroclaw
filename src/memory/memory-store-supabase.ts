// Supabase memory store — backs memory onto neuroclaw_kb pgvector. Reuses the
// KB's lazy getSupabase() client (same schema). Fail-soft: every method catches
// and returns empty/no-op so a Supabase blip can't crash a chat turn. Owns its
// SQL-equivalent supabase-js calls; does NOT call memory-service.
import { randomUUID } from 'crypto';
import { getSupabase } from '../db/supabase';
import { enqueueJob } from '../db';
import { config } from '../config';
import { logger } from '../utils/logger';
import { memoryEmbedSource } from './embeddings';
import type {
  MemoryIndexRow, MemoryIndexInput, AttachGraphInput, MemoryRelationshipRow,
} from './memory-service';
import type { MemoryStore, EmbeddedMemoryRow, MemoryStats } from './memory-store';

// Supabase rows: tags is jsonb (array), timestamps are ISO strings, and there
// are no vault_* columns. Coerce to the MemoryIndexRow shape callers expect
// (tags as a JSON STRING, vault fields null).
function toRow(r: Record<string, unknown>): MemoryIndexRow {
  return {
    id:            r.id as string,
    type:          r.type as string,
    title:         r.title as string,
    summary:       (r.summary as string | null) ?? null,
    tags:          r.tags == null ? null : JSON.stringify(r.tags),
    importance:    Number(r.importance ?? 0.5),
    salience:      Number(r.salience ?? 0.5),
    agent_id:      (r.agent_id as string | null) ?? null,
    session_id:    (r.session_id as string | null) ?? null,
    vault_note_id: null,
    vault_path:    null,
    created_at:    (r.created_at as string | null) ?? '',
    last_accessed: (r.last_accessed as string | null) ?? null,
    embedding_model: (r.embedding_model as string | null) ?? null,
  };
}

/**
 * D1a — backfill `created_at` on RPC rows.
 *
 * `neuroclaw_kb.match_memories` (sql/mem-schema.sql:64-67) does NOT include
 * `created_at` in its RETURNS TABLE. Without it `toRow` yields '' →
 * `new Date('')` is NaN → `timeDecayMultiplier` falls back to 1.0 → time is
 * absent from ranking entirely, and months-old memories compete with today's
 * on pure cosine. That is the root cause of agents attaching to conversations
 * from weeks or months ago.
 *
 * Changing the RPC (D1b) requires a manual Supabase SQL-editor paste — this
 * project exposes no exec_sql/migration RPC — so relief must not be blocked on
 * it. This batch-fetches the missing timestamps by primary key (~20 ids, PK
 * lookup, one round-trip).
 *
 * Guard is per-row "already carries a non-null created_at" (gate M4), so once
 * D1b lands there is nothing to hydrate, this short-circuits to a no-op, and
 * the extra query disappears with ZERO code changes. D1b is therefore a pure
 * optimisation, never a breaking change.
 */
async function hydrateCreatedAt(rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  const missing = rows.filter(r => r.created_at == null && typeof r.id === 'string');
  if (missing.length === 0) return rows;              // post-D1b fast path
  try {
    const ids = missing.map(r => r.id as string);
    const { data, error } = await getSupabase()
      .from('memory_index').select('id, created_at').in('id', ids);
    if (error) {
      logger.warn('mem: hydrateCreatedAt failed — decay will fall back to 1.0', { err: error.message });
      return rows;
    }
    const byId = new Map<string, unknown>();
    for (const r of (data ?? []) as Array<Record<string, unknown>>) byId.set(r.id as string, r.created_at);
    for (const r of missing) {
      const ts = byId.get(r.id as string);
      if (ts != null) r.created_at = ts;
    }
  } catch (err) {
    logger.warn('mem: hydrateCreatedAt threw — decay will fall back to 1.0', { err: (err as Error).message });
  }
  return rows;
}

const COLS = 'id, type, title, summary, tags, importance, salience, agent_id, session_id, created_at, last_accessed, embedding_model';

/** Warn once per process, not once per retrieval. */
let warnedNoSourceFilter = false;

/**
 * Is this PostgREST error "that function signature does not exist" rather than
 * a genuine failure?
 *
 * Matched on the CODE first because the message is human-facing text that has
 * no stability contract. PGRST202 is PostgREST's "no function matches the
 * requested name and argument list" — the exact answer for calling the 3-arg
 * match_memories on an instance that only has the 2-arg one.
 *
 * Deliberately NARROW. This predicate decides whether to retry WITHOUT the
 * metric-space filter, so anything it wrongly matches silently re-opens the
 * cross-space ranking hole the filter exists to close. A timeout, an auth
 * failure or a 500 must NOT land here — those are real errors and belong on
 * the fail-soft path that returns no rows.
 */
export function isMissingRpcOverload(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.code === 'PGRST202') return true;
  // Fallback for clients that surface the message without the code. Both
  // halves are required: "could not find the function" alone would also match
  // a genuinely absent match_memories, which is not something to paper over,
  // so the parameter name must appear too.
  const m = (err.message ?? '').toLowerCase();
  return m.includes('could not find the function') && m.includes('p_source');
}

/**
 * Normalise + BOUND a lexical query before it becomes a PostgREST URL.
 *
 * Why this lives at the STORE boundary and not in retrieve():
 *   - The constraint is a transport fact of THIS adapter. `.textSearch()` is a
 *     GET, so the query rides in the URL and an unbounded one 414s. The sqlite
 *     store has no URL at all and its own buildFtsQuery() sanitiser.
 *   - There are TWO entry points into searchMemoryIndex — searchStore() via
 *     retrieve(), and a direct call from memory-extractor.ts. Clamping here
 *     covers both and cannot be bypassed by a future caller.
 *   - The VECTOR half must NOT be clamped: match_memories is an RPC (POST), it
 *     has no URL limit, and embedText logged zero failures over 48h. Truncating
 *     the embedded text would degrade recall to fix a problem it doesn't have.
 *
 * Punctuation strip mirrors memory-extractor.ts's proven recall-query cleanup.
 * A leading '-' is additionally dropped per token because it is websearch's
 * NEGATION operator — a pasted bullet list would otherwise silently exclude its
 * own terms. Mid-word hyphens are KEPT ("claude-sonnet-5" stays one token).
 * Truncation is at a word boundary so the tail is never a half-word, which
 * websearch would match as a different lexeme.
 */
export function sanitizeLexicalQuery(raw: string, maxChars: number): { q: string; truncated: boolean } {
  const cleaned = (raw ?? '')
    .replace(/[\[\]\(\)"'`*\\,;:^+~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map(t => t.replace(/^-+/, ''))
    .filter(Boolean)
    .join(' ');
  if (cleaned.length <= maxChars) return { q: cleaned, truncated: false };
  const cut = cleaned.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return { q: (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim(), truncated: true };
}

/**
 * Has this instance's `memory_index` got the vault-integrity columns yet?
 *
 * The supabase half of that migration (sql/2026-10-25-memory-integrity-p0.sql)
 * is a MANUAL SQL-editor paste — this project exposes no exec_sql/migration RPC
 * (see hydrateCreatedAt above for the same constraint). So a code deploy can
 * and will land before the DDL does, and `indexMemory` is the one method here
 * that THROWS rather than fail-softs: sending a column that does not exist yet
 * would turn every memory write in the fleet into an error until someone pastes
 * SQL.
 *
 * Latched to false on the first 42703 ("column does not exist"), after which the
 * integrity fields are dropped from the payload and writes continue unstamped.
 * `resetIntegrityColumnProbe()` clears it once the DDL lands (or just restart).
 */
let _integrityColumns = true;

/** Does this PostgREST error mean "that column isn't there"? */
function isMissingColumnError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  if (err.code === '42703') return true;
  const m = (err.message ?? '').toLowerCase();
  return m.includes('could not find') || m.includes('does not exist') || m.includes('unknown column');
}

/** Test seam / post-migration re-probe. */
export function resetIntegrityColumnProbe(): void { _integrityColumns = true; }

export const supabaseStore: MemoryStore = {
  async indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow> {
    const id = randomUUID();
    const sb = getSupabase();
    const base = {
      id, type: input.type, title: input.title, summary: input.summary ?? null,
      tags: input.tags ?? [],                       // jsonb array
      importance: input.importance ?? 0.5, salience: input.salience ?? 0.5,
      agent_id: input.agent_id ?? null, session_id: input.session_id ?? null,
    };
    // Written in THIS insert, not a follow-up update: a row that is live and
    // retrievable but not yet stamped is, on the `procedural` path, a
    // decay-exempt unverified claim — the exact hole the Type Guard closes.
    const integrity = {
      verified_source: input.verified_source ?? null,
      // Stamped only when a source actually resolved, so null reads as "never
      // verified" rather than "verified at an unknown time".
      verified_at: input.verified_source ? new Date().toISOString() : null,
      unverified_architecture_claim: input.unverified_architecture_claim ?? false,
      related_claim_ids: input.related_claim_ids?.length ? input.related_claim_ids : null,
      degraded_reason: input.degraded_reason ?? null,
    };

    let { data, error } = _integrityColumns
      ? await sb.from('memory_index').insert({ ...base, ...integrity }).select(COLS).single()
      : await sb.from('memory_index').insert(base).select(COLS).single();

    if (error && _integrityColumns && isMissingColumnError(error)) {
      _integrityColumns = false;
      logger.warn(
        'mem: memory_index is missing the vault-integrity columns — writes will continue UNSTAMPED. ' +
        'Apply sql/2026-10-25-memory-integrity-p0.sql, then restart.',
        { err: error.message },
      );
      ({ data, error } = await sb.from('memory_index').insert(base).select(COLS).single());
    }
    if (error) throw new Error(`mem insert: ${error.message}`);
    // Lazy embedding via the job queue (target=memory → pinned 1536 vector).
    const embedSource = memoryEmbedSource(input.title, input.summary);
    if (embedSource) {
      try { enqueueJob('embedding_generate', { target: 'memory', rowId: id, text: embedSource }, 4); } catch { /* non-fatal */ }
    }
    return toRow(data as Record<string, unknown>);
  },

  async updateMemory(id, patch): Promise<void> {
    const upd: Record<string, unknown> = {};
    for (const k of ['type', 'title', 'summary', 'salience', 'importance', 'verified_source'] as const) {
      if (patch[k] !== undefined) upd[k] = patch[k];
    }
    // Stamp verified_at alongside verified_source — same pairing as indexMemory.
    if (patch.verified_source !== undefined) upd.verified_at = new Date().toISOString();
    if (!Object.keys(upd).length) return;
    const { error } = await getSupabase().from('memory_index').update(upd).eq('id', id);
    if (error) { logger.warn('mem: updateMemory failed', { id, err: error.message }); return; }

    // Re-embed when the CONTENT changed. indexMemory enqueues an embedding job;
    // updateMemory never did — so any content rewrite left the vector pointing at
    // the superseded text, and vector recall matched the row by words it no longer
    // contains. Read back rather than trusting the patch: a title-only patch must
    // still embed the row's existing summary (see memoryEmbedSource: the source
    // is title+summary, so EITHER field changing invalidates the vector).
    // Salience/importance-only updates — the dream-cycle hot path — skip this.
    if (patch.summary === undefined && patch.title === undefined) return;
    const row = await this.getMemoryIndexById(id);
    const embedSource = memoryEmbedSource(row?.title, row?.summary);
    if (embedSource) {
      try { enqueueJob('embedding_generate', { target: 'memory', rowId: id, text: embedSource }, 4); } catch { /* non-fatal */ }
    }
  },

  async deleteMemory(id): Promise<boolean> {
    const { error } = await getSupabase().from('memory_index').delete().eq('id', id);
    if (error) { logger.warn('mem: deleteMemory failed', { id, err: error.message }); return false; }
    return true;
  },

  async touchMemoryAccess(id): Promise<void> {
    const { error } = await getSupabase().from('memory_index').update({ last_accessed: new Date().toISOString() }).eq('id', id);
    if (error) logger.warn('mem: touchMemoryAccess failed', { id, err: error.message });
  },

  // ── vault integrity P0 (2026-10-25) ───────────────────────────────────────

  async reinforceMemory(id): Promise<void> {
    // Read-modify-write, because PostgREST cannot express `col = col + 1`.
    // NOT a correctness problem here: `access_count` is a reinforcement SIGNAL,
    // not a ledger. The worst case under concurrency is two simultaneous
    // reinforcements of the same claim recording one increment — which
    // understates corroboration by one and changes no decision. Taking a
    // transaction (an RPC round-trip) to protect a soft counter would cost more
    // than the inaccuracy. COALESCE-equivalent null handling: rows predating
    // the migration read null, and null+1 must not become NaN.
    const sb = getSupabase();
    const { data, error: readErr } = await sb.from('memory_index')
      .select('access_count').eq('id', id).maybeSingle();
    if (readErr) { logger.warn('mem: reinforceMemory read failed', { id, err: readErr.message }); return; }
    const current = Number((data as { access_count?: unknown } | null)?.access_count ?? 0);
    const next = (Number.isFinite(current) ? current : 0) + 1;

    const { error } = await sb.from('memory_index')
      .update({ access_count: next, last_accessed: new Date().toISOString() }).eq('id', id);
    if (error) logger.warn('mem: reinforceMemory failed', { id, err: error.message });
  },

  async linkSupersede(oldId, newId): Promise<boolean> {
    if (!oldId || !newId || oldId === newId) return false;
    const sb = getSupabase();
    // Two statements, because PostgREST has no multi-row transaction. The
    // FORWARD half goes first and is the one that actually changes behaviour
    // (it hides the stale row from recall). If the back-link then fails we
    // report FALSE and log loudly: the caller must not record a supersede it
    // cannot prove, and a set-forward/unset-back row is still SAFE — the stale
    // memory is suppressed, it merely lacks a pointer to its replacement.
    // The reverse order would be the dangerous one.
    const { error: fwd } = await sb.from('memory_index')
      .update({ superseded_by_id: newId }).eq('id', oldId);
    if (fwd) { logger.warn('mem: linkSupersede forward failed', { oldId, newId, err: fwd.message }); return false; }

    const { error: back } = await sb.from('memory_index')
      .update({ supersedes_id: oldId }).eq('id', newId);
    if (back) {
      logger.warn('mem: linkSupersede back-link failed — old row IS suppressed but unlinked', {
        oldId, newId, err: back.message,
      });
      return false;
    }
    return true;
  },

  async markDegraded(id, reason, newType): Promise<void> {
    const { error } = await getSupabase().from('memory_index')
      .update({ type: newType, degraded_reason: reason }).eq('id', id);
    if (error) logger.warn('mem: markDegraded failed', { id, err: error.message });
  },

  async linkRelatedClaims(id, relatedIds): Promise<void> {
    // text[] on the pg side; ids only, no prose.
    const { error } = await getSupabase().from('memory_index')
      .update({ related_claim_ids: relatedIds }).eq('id', id);
    if (error) logger.warn('mem: linkRelatedClaims failed', { id, err: error.message });
  },

  async listSupersededIds(limit): Promise<string[]> {
    const { data, error } = await getSupabase().from('memory_index')
      .select('id').not('superseded_by_id', 'is', null).limit(limit);
    if (error) {
      // Column absent (migration not pasted yet) — fail OPEN. Un-filtered
      // recall is a degradation; throwing would take recall down entirely.
      if (!isMissingColumnError(error)) {
        logger.warn('mem: listSupersededIds failed', { err: error.message });
      }
      return [];
    }
    return (data ?? []).map((r: Record<string, unknown>) => r.id as string);
  },

  async detachSession(sessionId): Promise<void> {
    const { error } = await getSupabase().from('memory_index').update({ session_id: null }).eq('session_id', sessionId);
    if (error) logger.warn('mem: detachSession failed', { sessionId, err: error.message });
  },

  async attachMemoryGraph(input: AttachGraphInput): Promise<{ entities: number; relationships: number }> {
    const sb = getSupabase();
    const ents = (input.entities ?? []).filter(e => e?.name)
      .map(e => ({ id: randomUUID(), memory_id: input.memoryId, name: e.name, entity_type: e.entity_type ?? null }));
    const rels = (input.relationships ?? []).filter(r => r?.subject && r?.verb && r?.object)
      .map(r => ({ id: randomUUID(), memory_id: input.memoryId, subject: r.subject, verb: r.verb, object: r.object, confidence: typeof r.confidence === 'number' ? r.confidence : 0.7 }));
    try {
      if (ents.length) { const { error } = await sb.from('memory_entities').insert(ents); if (error) throw error; }
      if (rels.length) { const { error } = await sb.from('memory_relationships').insert(rels); if (error) throw error; }
    } catch (err) {
      logger.warn('mem: attachMemoryGraph failed', { err: (err as Error).message });
    }
    return { entities: ents.length, relationships: rels.length };
  },

  async getMemoryIndexById(id): Promise<MemoryIndexRow | null> {
    const { data, error } = await getSupabase().from('memory_index').select(COLS).eq('id', id).maybeSingle();
    if (error) { logger.warn('mem: getMemoryIndexById failed', { id, err: error.message }); return null; }
    return data ? toRow(data as Record<string, unknown>) : null;
  },

  async searchMemoryIndex(query, limit): Promise<MemoryIndexRow[]> {
    const { q, truncated } = sanitizeLexicalQuery(query, config.memory.lexicalQueryMaxChars);
    if (!q) return [];
    if (truncated) {
      logger.debug('mem: lexical query truncated for URL safety', {
        rawChars: (query ?? '').length, sentChars: q.length, cap: config.memory.lexicalQueryMaxChars,
      });
    }
    try {
      const { data, error } = await getSupabase().from('memory_index')
        .select(COLS).textSearch('content_search', q, { type: 'websearch' })
        .order('salience', { ascending: false }).limit(limit);
      if (error) { logger.warn('mem: searchMemoryIndex failed', { err: error.message }); return []; }
      return (data ?? []).map(r => toRow(r as Record<string, unknown>));
    } catch (err) { logger.warn('mem: searchMemoryIndex threw', { err: (err as Error).message }); return []; }
  },

  // Not used on the supabase recall path (matchByVector goes through the RPC),
  // but implemented for interface completeness. Embeddings aren't selected here.
  async listEmbeddedMemoryIndex(opts): Promise<EmbeddedMemoryRow[]> {
    void opts;
    return [];
  },

  async listMemoryIndex(opts): Promise<MemoryIndexRow[]> {
    let q = getSupabase().from('memory_index').select(COLS).order('created_at', { ascending: opts.order === 'asc' }).limit(opts.limit ?? 50);
    if (opts.type)      q = q.eq('type', opts.type);
    if (opts.sessionId) q = q.eq('session_id', opts.sessionId);
    const { data, error } = await q;
    if (error) { logger.warn('mem: listMemoryIndex failed', { err: error.message }); return []; }
    return (data ?? []).map(r => toRow(r as Record<string, unknown>));
  },

  async matchByVector(queryVector, limit): Promise<Array<MemoryIndexRow & { similarity: number }>> {
    try {
      const args = {
        query_embedding: Array.from(queryVector),
        match_count: Math.max(limit, 20),
      };
      // ── ENGAGE THE METRIC-SPACE FILTER.
      //
      // sql/2026-11-12-embedding-provenance.sql gave match_memories an optional
      // third parameter, and nothing passed it — so the guard existed in the
      // database and was never used by the only caller. Unfiltered, the RPC
      // cosine-ranks the query against EVERY non-null vector regardless of
      // which embedder produced it. Equal width is not equal geometry: measured
      // 2026-11-12, a preceptor query against openai docs scores recall@1 0.0%
      // / MRR 0.067 (= chance), and cos(preceptor(x), openai(x)) for identical
      // text is -0.0007. Nothing errors and nothing logs; 20 confidently-ranked
      // rows come back off a meaningless score.
      //
      // corpusSource is the same value the boot interlock compares the live
      // lane against, deliberately: one source of truth for "which space the
      // stored vectors are in", so the reader cannot disagree with the gate
      // that decided it was safe to boot.
      let { data, error } = await getSupabase()
        .rpc('match_memories', { ...args, p_source: config.embeddings.corpusSource });

      // FAIL OPEN, NOT DARK, on a pre-migration instance.
      //
      // If the Nov-12 SQL has not been pasted, PostgREST answers PGRST202
      // ("could not find the function ... (p_source)") for the 3-arg shape.
      // Treating that as a normal error would return [] and take vector recall
      // SILENTLY DARK on every instance whose migration lags the deploy —
      // exactly the SQL-paste-ordering coupling memory-store.ts refuses to
      // accept elsewhere. So retry the legacy 2-arg shape instead.
      //
      // Dropping the filter is safe in precisely this case and no other: an
      // instance without the migration also has no embedding_source column, so
      // it cannot have been through a cutover, so its corpus is single-space
      // and the filter would have been a no-op anyway.
      if (error && isMissingRpcOverload(error)) {
        if (!warnedNoSourceFilter) {
          warnedNoSourceFilter = true;
          logger.warn('mem: match_memories has no p_source parameter — falling back to UNFILTERED vector recall. Apply sql/2026-11-12-embedding-provenance.sql.', { err: error.message });
        }
        ({ data, error } = await getSupabase().rpc('match_memories', args));
      }
      if (error) { logger.warn('mem: match_memories failed', { err: error.message }); return []; }
      const rows = await hydrateCreatedAt((data ?? []) as Record<string, unknown>[]);
      return rows
        .map((r: Record<string, unknown>) => ({ ...toRow(r), similarity: Number(r.similarity ?? 0) }))
        .filter((r: { similarity: number }) => r.similarity >= 0.30)   // parity with sqlite cosine threshold
        .slice(0, limit);
    } catch (err) { logger.warn('mem: matchByVector threw', { err: (err as Error).message }); return []; }
  },

  async listIntegrityAuditRows(limit): Promise<MemoryIndexRow[]> {
    // Oldest first — the audit filters on AGE, so newest-first would examine
    // exactly the rows that cannot qualify.
    const { data, error } = await getSupabase().from('memory_index')
      .select(`${COLS}, verified_source, verified_at, unverified_architecture_claim, degraded_reason, access_count, superseded_by_id`)
      .or('type.in.(procedural,preference),unverified_architecture_claim.is.true')
      .order('created_at', { ascending: true })
      .limit(limit);
    if (error) {
      if (!isMissingColumnError(error)) {
        logger.warn('mem: listIntegrityAuditRows failed', { err: error.message });
      }
      return [];   // migration not applied → audit no-ops
    }
    // Explicit field-by-field projection, NOT `{ ...toRow(raw), ...raw }`.
    // Spreading the raw row last would put supabase's native representations
    // back on top of toRow's coercions — `tags` would revert from the JSON
    // STRING that MemoryIndexRow declares to a jsonb array, and every consumer
    // doing JSON.parse(row.tags) would break on a type the compiler still
    // believes is `string | null`.
    return (data ?? []).map((r) => {
      const raw = r as Record<string, unknown>;
      return {
        ...toRow(raw),
        verified_source:               (raw.verified_source as string | null) ?? null,
        verified_at:                   (raw.verified_at as string | null) ?? null,
        unverified_architecture_claim: raw.unverified_architecture_claim ?? false,
        degraded_reason:               (raw.degraded_reason as string | null) ?? null,
        access_count:                  raw.access_count == null ? null : Number(raw.access_count),
        superseded_by_id:              (raw.superseded_by_id as string | null) ?? null,
      };
    });
  },

  async findDuplicateId(opts): Promise<string | null> {
    const cutoff = new Date(Date.now() - Math.max(1, opts.withinHours) * 3600_000).toISOString();
    // Previously also partitioned by agent via `.is('agent_id', null)` for NULL-agent
    // writes and `.eq()` otherwise — a hard split, not a COALESCE, so a NULL-agent
    // write could never match an agent-owned row or vice versa. 271 live
    // cross-partition duplicate groups traced to exactly that predicate.
    const { data, error } = await getSupabase().from('memory_index')
      .select('id').eq('type', opts.type).eq('title', opts.title)
      .gte('created_at', cutoff).limit(1);
    if (error) { logger.warn('mem: findDuplicateId failed', { err: error.message }); return null; }
    return (data && data[0]?.id) ? (data[0].id as string) : null;
  },

  async getStats(): Promise<MemoryStats> {
    const sb = getSupabase();
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    const dayAgo  = new Date(Date.now() - 86_400_000).toISOString();
    const head = async (build: (b: any) => any) => {
      const { count, error } = await build(sb.from('memory_index').select('*', { count: 'exact', head: true }));
      return error ? 0 : (count ?? 0);
    };
    const [total, lastHour, lastDay] = await Promise.all([
      head((b: any) => b),
      head((b: any) => b.gte('created_at', hourAgo)),
      head((b: any) => b.gte('created_at', dayAgo)),
    ]);
    return { total, lastHour, lastDay };
  },

  async countByType(): Promise<Array<{ type: string; n: number }>> {
    const { data, error } = await getSupabase().rpc('memory_count_by_type');
    if (error) { logger.warn('mem: countByType failed', { err: error.message }); return []; }
    return (data ?? []).map((r: Record<string, unknown>) => ({ type: r.type as string, n: Number(r.n ?? 0) }));
  },

  async findMemoriesByEntity(name, limit): Promise<MemoryIndexRow[]> {
    const sb = getSupabase();
    const { data: ents, error: e1 } = await sb.from('memory_entities').select('memory_id').ilike('name', name).limit(limit);
    if (e1 || !ents?.length) return [];
    const ids = [...new Set(ents.map((e: Record<string, unknown>) => e.memory_id as string))];
    const { data, error } = await sb.from('memory_index').select(COLS).in('id', ids)
      .order('salience', { ascending: false }).limit(limit);
    if (error) { logger.warn('mem: findMemoriesByEntity failed', { err: error.message }); return []; }
    return (data ?? []).map(r => toRow(r as Record<string, unknown>));
  },

  async findRelationshipsForEntity(name, limit): Promise<MemoryRelationshipRow[]> {
    const { data, error } = await getSupabase().from('memory_relationships')
      .select('*').or(`subject.ilike.${name},object.ilike.${name}`).is('valid_to', null)
      .order('confidence', { ascending: false }).limit(limit);
    if (error) { logger.warn('mem: findRelationshipsForEntity failed', { err: error.message }); return []; }
    return (data ?? []) as MemoryRelationshipRow[];
  },

  async topEntities(limit): Promise<Array<{ name: string; mentions: number; last_seen: string }>> {
    const { data, error } = await getSupabase().rpc('memory_top_entities', { match_count: limit });
    if (error) { logger.warn('mem: topEntities failed', { err: error.message }); return []; }
    return (data ?? []).map((r: Record<string, unknown>) => ({ name: r.name as string, mentions: Number(r.mentions ?? 0), last_seen: (r.last_seen as string) ?? '' }));
  },
};

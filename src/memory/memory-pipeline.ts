import { config } from '../config';
import { logger } from '../utils/logger';
import { logHive } from '../system/hive-mind';
import { enqueueJob } from '../db';
import {
  indexMemory, type MemoryIndexInput, type MemoryIndexRow,
} from './memory-service';
import { getMemoryStore } from './memory-store';
import {
  extract, isTransientExtractionError,
  type ExtractInput, type ExtractedMemory,
} from './memory-extractor';
import { initialSalience } from './memory-scorer';
import { withTitleLock } from './title-lock';

// Orchestrates: extractor → dedupe → memory index (+ graph).
//
// Throws ONLY TransientExtractionError, and only so the job queue can retry.
// The chat path is unaffected: it calls ingestExchangeAsync(), which merely
// enqueues — the "never throws into the chat path" guarantee is held by that
// enqueue boundary, not by swallowing faults here.

// ── Dedupe (same title + type within the window, any agent) ──────────────────
// Single source of truth for the dedupe policy. Every writer routes through here
// — the extractor path, the DLQ replay, the session archiver, the user profiler
// and the agent-facing write_vault_note tool — so the window and the match keys
// cannot drift between them. The agent predicate was removed; see
// findDuplicateId in memory-store.ts for why reads being global makes that safe.
export const DEDUPE_WINDOW_HOURS = 7 * 24;

/** Id of an existing same-type+title memory inside the window, else null. */
export async function findDuplicateMemoryId(memory: { type: string; title: string }): Promise<string | null> {
  return (await getMemoryStore()).findDuplicateId({
    type:  memory.type,
    title: memory.title,
    withinHours: DEDUPE_WINDOW_HOURS,
  });
}

export async function isDuplicateMemory(memory: { type: string; title: string }): Promise<boolean> {
  return !!(await findDuplicateMemoryId(memory));
}

// Dedupe+insert is serialised per title key — see title-lock.ts for why.

// ── Write-rate caps ──────────────────────────────────────────────────────────
// config.memory.perSessionMax / perHourMax were declared but had ZERO consumers
// anywhere in src/ (grep-verified 2026-09-27), so the auto-extractor ran
// completely unthrottled. Measured on the live store the same day: 80,616 rows
// total, 1,500 written in 24h, 422 in the last hour — against a declared
// perHourMax of 200, i.e. 2.1x over a cap that was never enforced. That growth
// rate is the bloat; these two checks are what stop it.
//
// The check runs BEFORE extract() on purpose: extraction is an LLM call, so
// refusing early saves the spend as well as the row.
//
// Scope note: perHourMax is checked against the STORE (authoritative, correct
// across processes); perSessionMax uses an in-process counter, which is exact
// because a session is handled by one process.

const _sessionWrites = new Map<string, { n: number; ts: number }>();
const SESSION_WRITE_TTL_MS = 6 * 3600_000;

/** Cached store stats — the budget check runs per ingest, the store does not
 *  need to be asked that often. Short TTL so a cap releases promptly. */
let _statsCache: { lastHour: number; ts: number } | null = null;
const STATS_TTL_MS = 30_000;

function _pruneSessionWrites(): void {
  const cutoff = Date.now() - SESSION_WRITE_TTL_MS;
  for (const [k, v] of _sessionWrites) if (v.ts < cutoff) _sessionWrites.delete(k);
}

/** Record a successful write against the session budget.
 *  Exported because the other automated writers (session-archiver, user-profiler)
 *  call indexMemory() directly instead of going through ingestExchange(). If they
 *  did not report their writes, the in-process session counter would under-count
 *  and the per-session cap would read as permanently unspent for them. */
export function recordMemoryWrite(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const e = _sessionWrites.get(sessionId);
  if (e) { e.n++; e.ts = Date.now(); }
  else _sessionWrites.set(sessionId, { n: 1, ts: Date.now() });
  if (_statsCache) _statsCache.lastHour++;   // keep the cache honest between refreshes
}

/**
 * Is there budget left to extract and store another memory?
 *
 * Fails OPEN on a stats outage — a throttle must never become an outage. A
 * refusal is logged at info (not warn): being at the cap is the system working.
 */
export async function checkMemoryWriteBudget(
  sessionId: string | null | undefined,
): Promise<{ allowed: boolean; reason?: string; observed?: number; cap?: number }> {
  const cfg = config.memory;

  if (cfg.perSessionMax > 0 && sessionId) {
    _pruneSessionWrites();
    const n = _sessionWrites.get(sessionId)?.n ?? 0;
    if (n >= cfg.perSessionMax) {
      return { allowed: false, reason: 'per_session_cap', observed: n, cap: cfg.perSessionMax };
    }
  }

  if (cfg.perHourMax > 0) {
    try {
      if (!_statsCache || Date.now() - _statsCache.ts > STATS_TTL_MS) {
        const stats = await (await getMemoryStore()).getStats();
        _statsCache = { lastHour: stats.lastHour, ts: Date.now() };
      }
      if (_statsCache.lastHour >= cfg.perHourMax) {
        return { allowed: false, reason: 'per_hour_cap', observed: _statsCache.lastHour, cap: cfg.perHourMax };
      }
    } catch {
      // Stats unavailable — do NOT block writes on a stats read failure.
    }
  }

  return { allowed: true };
}

// ── Public entry: ingest a chat exchange ─────────────────────────────────────

export interface IngestExchange {
  source:      'chat' | 'task' | 'agent_result';
  agent_id?:   string | null;
  agent_name?: string | null;
  session_id?: string | null;
  user_text?:  string;
  assistant_text: string;
  context_hint?: string;
}

export interface IngestResult {
  ok:        boolean;
  memory_id?: string;
  reason?:   string;
}

/**
 * Synchronous-style entry point. Most callers should NOT await this — the
 * `ingestExchangeAsync()` wrapper kicks it off as fire-and-forget.
 */
export async function ingestExchange(input: IngestExchange): Promise<IngestResult> {
  // Budget first — before the extractor's LLM call, so being over the cap
  // costs nothing rather than paying for a memory we then refuse to store.
  const budget = await checkMemoryWriteBudget(input.session_id);
  if (!budget.allowed) {
    logger.info('memory-pipeline: write budget exhausted — skipping extraction', {
      reason: budget.reason, observed: budget.observed, cap: budget.cap,
      agentId: input.agent_id ?? null, sessionId: input.session_id ?? null,
    });
    try {
      logHive('memory_skipped', `memory-pipeline: ${budget.reason} (${budget.observed}/${budget.cap})`,
        input.agent_id ?? undefined, { reason: budget.reason, observed: budget.observed, cap: budget.cap });
    } catch { /* best-effort */ }
    return { ok: false, reason: budget.reason };
  }

  let extracted: ExtractedMemory | null = null;
  try {
    extracted = await extract(input);
  } catch (err) {
    // Do NOT flatten a transient provider fault into {ok:false}: returning
    // normally tells job-worker the job COMPLETED, so the retry budget is never
    // spent and the exchange is lost for good. Re-throw so failJob() re-pends it.
    // Safe for the other two callers: memory-importer already catches (counts a
    // skip), and chat only ever enqueues.
    if (isTransientExtractionError(err)) {
      logger.warn('memory-pipeline: transient extractor fault — surfacing for job retry', {
        cause: err.faultCause, sessionId: input.session_id ?? null,
      });
      throw err;
    }
    logger.warn('memory-pipeline: extract threw', { error: (err as Error).message });
    return { ok: false, reason: 'extractor_error' };
  }
  if (!extracted) {
    try { logHive('memory_skipped', `memory-pipeline: extractor skipped (${input.source})`, input.agent_id ?? undefined, { source: input.source }); } catch { /* best-effort */ }
    return { ok: false, reason: 'not_memorable' };
  }
  let row: MemoryIndexRow;
  try {
    // Dedupe and insert share one lock so a concurrent writer with the same
    // title cannot slip between them. null = the check found an existing row.
    const persisted = await withTitleLock(`${extracted.type}|${extracted.title}`, async () => {
      if (await isDuplicateMemory(extracted)) return null;
      return persistExtractedMemory(extracted, input);
    });
    if (!persisted) {
      try { logHive('memory_skipped', `memory-pipeline: duplicate within 7d: ${extracted.title}`, input.agent_id ?? undefined, { reason: 'duplicate', title: extracted.title }); } catch { /* best-effort */ }
      return { ok: false, reason: 'duplicate' };
    }
    row = persisted;
  } catch (err) {
    // The store write failed — almost always the backend being unreachable
    // (Supabase down / network drop), not bad data. The expensive half (LLM
    // extraction) already succeeded, so hand the finished memory to the
    // dead-letter queue instead of dropping it on the floor.
    logger.warn('memory-pipeline: index write failed', { error: (err as Error).message });
    const queued = enqueueMemoryWriteRetry(extracted, input, 1, new Date().toISOString());
    return { ok: false, reason: queued ? 'index_error_queued' : 'index_error' };
  }

  recordMemoryWrite(input.session_id);
  try { logHive('memory_extracted', `memory-pipeline: ${extracted.type}: ${extracted.title}`, input.agent_id ?? undefined, { memory_id: row.id, importance: extracted.importance }); } catch { /* best-effort */ }
  return { ok: true, memory_id: row.id };
}

// ── Persist (index + graph) ──────────────────────────────────────────────────

/** Minimal write context — everything the persist half needs from the exchange. */
export interface PersistContext {
  agent_id?:   string | null;
  session_id?: string | null;
  source?:     string;
}

/**
 * Write an already-extracted memory to the store (+ graph). Shared by the live
 * ingest path and the dead-letter replay so a retry can never diverge from a
 * first write — and never re-invokes the extractor.
 *
 * THROWS if the index write fails; the caller owns the retry policy.
 */
export async function persistExtractedMemory(
  extracted: ExtractedMemory,
  ctx: PersistContext,
): Promise<MemoryIndexRow> {
  const indexInput: MemoryIndexInput = {
    type:       extracted.type,
    title:      extracted.title,
    summary:    extracted.summary,
    tags:       extracted.tags,
    importance: extracted.importance,
    salience:   initialSalience(extracted.importance),
    agent_id:   ctx.agent_id ?? null,
    session_id: ctx.session_id ?? null,
  };
  const row = await indexMemory(indexInput);

  // Graph-lite: persist entities + relationships extracted alongside the memory.
  // Gated on MEMORY_GRAPH_EXTRACT_ENABLED so users can disable without touching
  // the extractor prompt. Best-effort; never fails the write it belongs to —
  // a memory with no graph edges beats no memory at all.
  if (config.memoryGraph.enabled && (extracted.entities?.length || extracted.relationships?.length)) {
    try {
      const { attachMemoryGraph } = await import('./memory-service');
      const counts = await attachMemoryGraph({
        memoryId:      row.id,
        entities:      extracted.entities,
        relationships: extracted.relationships,
      });
      if (counts.entities > 0 || counts.relationships > 0) {
        try { logHive('memory_graph_attached', `memory-pipeline: ${counts.entities} entities, ${counts.relationships} rels`, ctx.agent_id ?? undefined, { memory_id: row.id, entities: counts.entities, relationships: counts.relationships }); } catch { /* best-effort */ }
      }
    } catch (err) {
      logger.warn('memory-pipeline: graph attach failed', { memory_id: row.id, error: (err as Error).message });
    }
  }
  return row;
}

// ── Dead-letter queue (store-write failures) ─────────────────────────────────

/**
 * Park a memory whose store write failed, for replay once the backend returns.
 *
 * Backoff is carried on the job's own `run_after` rather than leaning on
 * failJob()'s retry: failJob re-pends with NO delay, so a 3-attempt budget is
 * spent within seconds of an outage starting. Each replay re-enqueues itself
 * with the next (longer) delay instead.
 *
 * Returns true if the memory is safely queued. NEVER throws — this runs on the
 * failure path of a fire-and-forget pipeline, so a broken queue must degrade to
 * the old drop-and-warn behaviour, not take out the caller.
 */
export function enqueueMemoryWriteRetry(
  extracted: ExtractedMemory,
  ctx: PersistContext,
  attempt: number,
  firstFailedAt: string,
): boolean {
  if (!config.memoryWriteRetry.enabled) return false;
  const schedule = config.memoryWriteRetry.backoffMins;
  // Exhausted: every scheduled delay has been tried. Give up LOUDLY — a silent
  // drop here is the exact failure this whole mechanism exists to prevent.
  if (attempt > schedule.length) {
    logger.error('memory-pipeline: DLQ exhausted — memory permanently dropped', {
      title: extracted.title, type: extracted.type, attempts: attempt - 1, firstFailedAt,
    });
    try {
      logHive('memory_write_dropped', `memory-pipeline: dropped after ${attempt - 1} retries: ${extracted.title}`,
        ctx.agent_id ?? undefined, { title: extracted.title, firstFailedAt });
    } catch { /* best-effort */ }
    return false;
  }
  const delayMins = schedule[attempt - 1];
  try {
    enqueueJob('memory_write_retry', {
      extracted: extracted as unknown as Record<string, unknown>,
      agent_id:  ctx.agent_id ?? null,
      session_id: ctx.session_id ?? null,
      source:    ctx.source,
      attempt,
      firstFailedAt,
      // maxAttempts=1: this job never self-retries via the job layer. A failed
      // replay enqueues a NEW job with the next backoff, which is the only way
      // to get an increasing delay out of a queue whose failJob has none.
    }, 3, 1, new Date(Date.now() + delayMins * 60_000));
    logger.info('memory-pipeline: memory queued for retry', {
      title: extracted.title, attempt, retryInMins: delayMins,
    });
    return true;
  } catch (err) {
    logger.error('memory-pipeline: DLQ enqueue failed — memory lost', {
      title: extracted.title, error: (err as Error).message,
    });
    return false;
  }
}

/**
 * Replay one dead-lettered memory. Called by the job worker.
 *
 * Re-checks dedupe first: a replay can land hours after the fact, by which time
 * the same exchange may have been re-summarised through the normal path. The
 * original dedupe ran BEFORE the outage, so it cannot have seen those.
 */
export async function retryMemoryWrite(
  extracted: ExtractedMemory,
  ctx: PersistContext,
  attempt: number,
  firstFailedAt: string,
): Promise<IngestResult> {
  try {
    if (await isDuplicateMemory(extracted)) {
      logger.info('memory-pipeline: DLQ replay skipped (already present)', { title: extracted.title });
      return { ok: false, reason: 'duplicate' };
    }
  } catch { /* dedupe unavailable → fall through and let the insert decide */ }

  try {
    const row = await persistExtractedMemory(extracted, ctx);
    logger.info('memory-pipeline: DLQ replay succeeded', {
      memory_id: row.id, title: extracted.title, attempt, firstFailedAt,
    });
    try {
      logHive('memory_extracted', `memory-pipeline (recovered): ${extracted.type}: ${extracted.title}`,
        ctx.agent_id ?? undefined, { memory_id: row.id, recovered: true, attempt });
    } catch { /* best-effort */ }
    return { ok: true, memory_id: row.id };
  } catch (err) {
    // Still down — schedule the next, longer attempt.
    logger.warn('memory-pipeline: DLQ replay failed', {
      title: extracted.title, attempt, error: (err as Error).message,
    });
    const requeued = enqueueMemoryWriteRetry(extracted, ctx, attempt + 1, firstFailedAt);
    return { ok: false, reason: requeued ? 'index_error_queued' : 'index_error_dropped' };
  }
}

/**
 * Queue-based fire-and-forget wrapper — call from chat completion. Never blocks,
 * never throws upstream. Memory extraction runs in the job queue worker so it
 * does not compete with active chat threads for LLM quota / event loop time.
 */
export function ingestExchangeAsync(input: IngestExchange): void {
  enqueueJob('memory_extract', {
    source: input.source,
    agent_id: input.agent_id,
    agent_name: input.agent_name,
    session_id: input.session_id,
    user_text: input.user_text,
    assistant_text: input.assistant_text,
    context_hint: input.context_hint,
  }, 4); // slightly lower priority than TTS so voice stays snappy
}

// Re-export for convenience.
export type { ExtractInput };

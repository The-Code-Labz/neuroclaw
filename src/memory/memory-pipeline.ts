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

// Orchestrates: extractor → dedupe → memory index (+ graph).
//
// Throws ONLY TransientExtractionError, and only so the job queue can retry.
// The chat path is unaffected: it calls ingestExchangeAsync(), which merely
// enqueues — the "never throws into the chat path" guarantee is held by that
// enqueue boundary, not by swallowing faults here.

// ── Dedupe (same title + type + agent within last 7 days) ────────────────────

export async function isDuplicateMemory(memory: ExtractedMemory, agentId: string | null | undefined): Promise<boolean> {
  const dup = await (await getMemoryStore()).findDuplicateId({
    type:      memory.type,
    title:     memory.title,
    agentId:   agentId ?? null,
    withinHours: 7 * 24,
  });
  return !!dup;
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
  if (await isDuplicateMemory(extracted, input.agent_id)) {
    try { logHive('memory_skipped', `memory-pipeline: duplicate within 7d: ${extracted.title}`, input.agent_id ?? undefined, { reason: 'duplicate', title: extracted.title }); } catch { /* best-effort */ }
    return { ok: false, reason: 'duplicate' };
  }

  let row: MemoryIndexRow;
  try {
    row = await persistExtractedMemory(extracted, input);
  } catch (err) {
    // The store write failed — almost always the backend being unreachable
    // (Supabase down / network drop), not bad data. The expensive half (LLM
    // extraction) already succeeded, so hand the finished memory to the
    // dead-letter queue instead of dropping it on the floor.
    logger.warn('memory-pipeline: index write failed', { error: (err as Error).message });
    const queued = enqueueMemoryWriteRetry(extracted, input, 1, new Date().toISOString());
    return { ok: false, reason: queued ? 'index_error_queued' : 'index_error' };
  }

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
    if (await isDuplicateMemory(extracted, ctx.agent_id)) {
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

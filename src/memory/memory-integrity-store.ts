/**
 * memory-integrity-store.ts — the MemoryStore decorator carrying the vault
 * integrity P0 write guards. Spec: docs/specs/2026-10-25-memory-vault-integrity-p0.md
 * changes 1 (Replication Guard) and 2 (Type Guard).
 *
 * WHY A STORE DECORATOR AND NOT AN EXTRACTOR HOOK — this is the second time
 * this lesson has been paid for, and we are not re-deriving it a third time.
 * The extractor path (`ingestExchange()` → `persistExtractedMemory()`,
 * memory-pipeline.ts:241) is only ONE of five write paths. Four callers invoke
 * `indexMemory()` directly and would bypass a guard installed at the extractor:
 *
 *   src/memory/memory-tools.ts:238      — write_vault_note (busiest manual writer)
 *   src/memory/session-archiver.ts:222
 *   src/diagnostics/memory-check.ts:50
 *   src/system/user-profiler.ts:108
 *
 * `getMemoryStore()` is the only way to obtain a store, so decorating there
 * covers every entry point, both backends, and any caller added later —
 * identical reasoning to memory-defense-store.ts, which is this file's
 * reference pattern.
 *
 * FAIL-OPEN, DELIBERATELY. Every guard here is wrapped so that an internal
 * fault degrades to "insert the row as submitted". A write guard that fails
 * CLOSED would present as memory capture silently going dark — every consumer
 * in this tree catches and degrades (session-archiver stops advancing its
 * watermark, memory-pipeline routes to the DLQ), so there would be no 500, no
 * crash loop, and nothing anyone would notice for a day. Losing memories is a
 * worse outcome than keeping a duplicate.
 */

import type { MemoryStore } from './memory-store';
import type { MemoryIndexInput, MemoryIndexRow } from './memory-service';
import { embedText } from './embeddings';
import { logger } from '../utils/logger';
import { logHive } from '../system/hive-mind';
import {
  claimCore, classifySimilarity, novelTrigramRatio, NOVEL_TRIGRAM_MIN,
  applyTypeGuard, isImmortalType, isSuperseded,
  type DedupThresholds,
} from './memory-integrity';
import { enqueueExtractionJudge, enqueueDedupArbitrate } from './cognition/enqueue';

/* ------------------------------------------------------------------ types */

/** Exactly `embedText`'s shape — see the injection note on decideDedup. */
export type Embedder = (text: string) => Promise<{ vector: Float32Array; model: string } | null>;

export type DedupAction = 'insert' | 'insert-linked' | 'reinforce';

export interface DedupDecision {
  action:        DedupAction;
  /** Row to reinforce (action='reinforce'). */
  targetId?:     string;
  /** Neighbours to record in `related_claim_ids` (action='insert-linked'). */
  relatedIds?:   string[];
  similarity?:   number;
  neighborType?: string;
  reason:        string;
}

/* --------------------------------------------------------- the two guards */

/**
 * Change 2 — the Type Guard. Pure, cheap, no I/O beyond a cached `.env` read
 * and an `existsSync`. Returns a possibly-retyped input.
 */
function runTypeGuard(input: MemoryIndexInput, enforce: boolean): MemoryIndexInput {
  const verdict = applyTypeGuard(input.type, input.title ?? '', input.summary ?? '');

  if (verdict.downgradedFrom && !enforce) {
    // Shadow: record what WOULD have happened, change nothing.
    try {
      logHive('memory_type_guard_shadow',
        `memory-integrity: would downgrade ${verdict.downgradedFrom} → insight (unverifiable architecture claim)`,
        input.agent_id ?? undefined,
        { from: verdict.downgradedFrom, title: input.title, enforced: false });
    } catch { /* telemetry is never the reason a write changes behaviour */ }
    return input;
  }

  if (verdict.downgradedFrom) {
    try {
      logHive('memory_type_guard_downgrade',
        `memory-integrity: ${verdict.downgradedFrom} → insight (no verifiable source)`,
        input.agent_id ?? undefined,
        { from: verdict.downgradedFrom, title: input.title, enforced: true });
    } catch { /* best-effort */ }
  }

  return {
    ...input,
    type: verdict.type,
    verified_source: verdict.verifiedSource,
    unverified_architecture_claim: verdict.unverifiedArchitectureClaim,
    // Record the REQUESTED type, not just that a downgrade happened. Promotion
    // (change 4) has to restore a flagged row to `procedural` or `preference`
    // once a verifiable source shows up, and without this it would be guessing
    // which of the two. The audit parses this string — see
    // `requestedTypeFromReason` in memory-integrity-audit.ts; the two must stay
    // in step, which is why the format is asserted in the unit tests.
    degraded_reason: verdict.downgradedFrom
      ? `type_guard: unverifiable architecture claim, requested ${verdict.downgradedFrom}`
      : (input.degraded_reason ?? null),
  };
}

/**
 * Change 1 — the Replication Guard. Decides, it does not act; the caller below
 * owns the mutation so this stays testable without a store.
 */
export async function decideDedup(
  base: MemoryStore,
  input: MemoryIndexInput,
  thresholds: DedupThresholds,
  neighbors: number,
  /**
   * Embedding function. Injectable ONLY so the unit tests can drive the guard
   * with a deterministic vector instead of a live provider — same test-seam
   * precedent as `expectedMethods` on withMemoryDefense. Production callers
   * must never pass this.
   */
  embed: Embedder = embedText,
): Promise<DedupDecision> {
  const core = claimCore(input.summary ?? '');
  if (!core) return { action: 'insert', reason: 'no_summary_to_compare' };

  // Default write-side floor (MEMORY_EMBEDDING_MIN_CHARS, 30). NOT the
  // query-side floor of 1 used by the retriever: below 30 chars a claim core
  // carries too little signal, and cosine over such a stub produces confident
  // nonsense — which on this path means SUPPRESSING a legitimate write. No
  // embedding → no comparison → insert.
  const emb = await embed(core);
  if (!emb) return { action: 'insert', reason: 'no_embedding' };

  const hits = await base.matchByVector(Array.from(emb.vector), neighbors);

  // Superseded rows are not valid reinforcement targets: reinforcing one would
  // resurrect a claim that has been explicitly retired, and letting one act as
  // a dedup match would SUPPRESS the very row that replaces it. Spec change 3,
  // "the extractor is forbidden from distilling superseded rows".
  const live = hits.filter((h) => !isSuperseded(h));
  if (live.length === 0) return { action: 'insert', reason: 'no_neighbors' };

  const top = live[0];
  const klass = classifySimilarity(top.similarity, thresholds);

  if (klass === 'replication') {
    if (isImmortalType(top.type)) {
      return {
        action: 'reinforce', targetId: top.id, similarity: top.similarity,
        neighborType: top.type, reason: 'replication_of_immortal_row',
      };
    }
    // insight/semantic: an already-decaying row is a weaker reason to suppress
    // a write, so a near-duplicate that genuinely ADDS information is allowed
    // through — but it is allowed through LINKED, not orphaned, so the
    // corroboration fleet stays traceable.
    const novel = novelTrigramRatio(input.summary ?? '', top.summary ?? '');
    if (novel >= NOVEL_TRIGRAM_MIN) {
      return {
        action: 'insert-linked', relatedIds: live.map((h) => h.id),
        similarity: top.similarity, neighborType: top.type,
        reason: `materially_novel_${novel.toFixed(2)}`,
      };
    }
    return {
      action: 'reinforce', targetId: top.id, similarity: top.similarity,
      neighborType: top.type, reason: `replication_novelty_${novel.toFixed(2)}`,
    };
  }

  if (klass === 'related') {
    return {
      action: 'insert-linked',
      relatedIds: live.filter((h) => classifySimilarity(h.similarity, thresholds) !== 'distinct').map((h) => h.id),
      similarity: top.similarity, neighborType: top.type, reason: 'related_claim',
    };
  }

  return { action: 'insert', similarity: top.similarity, reason: 'distinct' };
}

/* ----------------------------------------------------------------- decorator */

/**
 * Wrap a raw store so every `indexMemory()` passes both guards.
 *
 * Only `indexMemory` is overridden. `updateMemory` is deliberately NOT guarded:
 * it rewrites an EXISTING row and cannot create a replication fleet, and
 * retyping on update would fight dream-cycle's consolidation passes, which
 * legitimately move rows between types.
 */
export function withMemoryIntegrity(
  base: MemoryStore,
  /** Test seam only — see the injection note on decideDedup. */
  deps: { embed?: Embedder } = {},
): MemoryStore {
  const embed = deps.embed ?? embedText;
  return {
    ...base,

    async indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow> {
      const { config } = await import('../config');
      const cfg = config.memory;

      // ── Cognition enqueue helpers (spec §4.4, C2/C8) ─────────────────────
      //
      // C2: the extraction_judge enqueue sits HERE, inside the INTEGRITY
      // decorator — which runs INSIDE defense (caller → defense → integrity →
      // adapter). Defense can REDACT title/summary; an enqueue at
      // getMemoryStore() (memory-store.ts:150) would see pre-redaction text
      // and defeat the C1(b) scrub's purpose. The decorrupt bypass
      // (broker/memoryDecorrupt.ts) uses bypassDefense and never reaches this
      // decorator, so it enqueues nothing — the most dangerous future
      // regression, pinned at memory-integrity.test.ts.
      //
      // Both enqueues are fail-soft by contract (a judgment is telemetry; a
      // refused write is an outage) — the try/catch around them is belt, the
      // fail-soft inside enqueue.ts is braces.
      const insertAndJudge = async (toInsert: MemoryIndexInput): Promise<MemoryIndexRow> => {
        const row = await base.indexMemory(toInsert);
        try {
          if (config.memoryCognition.enabled) {
            // Lexical top-3 near neighbours for the contradicts_existing
            // question (§9.2: reusing the guard's vector results is an open
            // question; FTS is cheap and embedding may still be queued).
            let neighbors: Array<Pick<MemoryIndexRow, 'id' | 'title' | 'summary'>> = [];
            try {
              neighbors = await base.searchMemoryIndex((row.summary ?? row.title ?? '').slice(0, 512), 4);
            } catch { /* neighbors are enrichment, never fatal */ }
            enqueueExtractionJudge(row, neighbors);
          }
        } catch { /* fail-soft by contract */ }
        return row;
      };

      // C8 restructure: the gray-zone enqueue fires for insert-LINKED decisions
      // REGARDLESS of dedupEnforce state. Previously the enqueue site lived
      // inside `if (!cfg.dedupEnforce)` — flipping dedupEnforce=true later
      // would have silently swallowed it (cognition dedup un-arms with no log
      // line). A.S.A.G.I's nuance, pinned: the filter is insert-LINKED
      // specifically (the 0.80–0.92 gray interior), not merely "non-insert" —
      // a reinforce decision is the band already doing the right thing on a
      // true duplicate. ARM_DEDUP && DEDUP_ENFORCE together remain forbidden
      // by the worker's startup assertion; that pairing is incoherent, but
      // shadow verdicts under enforce=true are harmless telemetry.
      const maybeEnqueueDedup = (row: MemoryIndexRow, decision: DedupDecision): void => {
        if (decision.action !== 'insert-linked') return;
        try {
          enqueueDedupArbitrate({
            candidate_id:      row.id,
            existing_id:       decision.relatedIds?.[0] ?? decision.targetId ?? '',
            candidate_title:   row.title ?? '',
            candidate_summary: row.summary ?? '',
            similarity:        decision.similarity ?? 0,
            agent_id:          row.agent_id ?? null,
            decision_action:   decision.action,
          });
        } catch { /* fail-soft by contract */ }
      };

      // ── Type Guard ────────────────────────────────────────────────────────
      let guarded = input;
      try {
        guarded = runTypeGuard(input, cfg.typeGuardEnforce);
      } catch (err) {
        logger.warn('memory-integrity: type guard threw — writing input unchanged', {
          err: (err as Error).message,
        });
        guarded = input;
      }

      if (!cfg.dedupEnabled) return insertAndJudge(guarded);

      // ── Replication Guard ─────────────────────────────────────────────────
      let decision: DedupDecision;
      try {
        decision = await decideDedup(
          base, guarded,
          { high: cfg.dedupThresholdHigh, link: cfg.dedupThresholdLink },
          cfg.dedupNeighbors,
          embed,
        );
      } catch (err) {
        logger.warn('memory-integrity: dedup probe failed — inserting', {
          err: (err as Error).message,
        });
        return insertAndJudge(guarded);
      }

      // SHADOW MODE. The thresholds are placeholders until calibrated against
      // the dream-cycle Jaccard corpus (dream-cycle.ts:514), so by default the
      // decision is RECORDED and the write proceeds untouched. This is what
      // produces the live similarity distribution the calibration needs; it is
      // not a disabled feature.
      if (!cfg.dedupEnforce) {
        if (decision.action !== 'insert') {
          try {
            logHive('memory_dedup_shadow',
              `memory-integrity: would ${decision.action} (${decision.reason}, sim=${decision.similarity?.toFixed(3) ?? 'n/a'})`,
              guarded.agent_id ?? undefined,
              {
                action: decision.action, reason: decision.reason,
                similarity: decision.similarity, target_id: decision.targetId,
                neighbor_type: decision.neighborType, title: guarded.title, enforced: false,
              });
          } catch { /* best-effort */ }
        }
        const row = await insertAndJudge(guarded);
        maybeEnqueueDedup(row, decision);
        return row;
      }

      if (decision.action === 'reinforce' && decision.targetId) {
        const existing = await base.getMemoryIndexById(decision.targetId);
        if (!existing) {
          // The neighbour vanished between the probe and now (dream-cycle
          // prune/dedupe runs concurrently). Nothing to reinforce — insert
          // rather than silently dropping the write.
          logger.debug('memory-integrity: reinforce target gone — inserting', { id: decision.targetId });
          return insertAndJudge(guarded);
        }
        await base.reinforceMemory(decision.targetId);
        try {
          logHive('memory_dedup_reinforced',
            `memory-integrity: reinforced existing claim instead of inserting a duplicate (sim=${decision.similarity?.toFixed(3) ?? 'n/a'})`,
            guarded.agent_id ?? undefined,
            {
              target_id: decision.targetId, reason: decision.reason,
              similarity: decision.similarity, suppressed_title: guarded.title,
            });
        } catch { /* best-effort */ }
        // Return the REINFORCED row. Callers treat the result as "the row this
        // write produced" — memory-pipeline.ts:208 logs `row.id`, memory-tools
        // reports it to the agent. Handing back the surviving row keeps those
        // consumers pointing at a real, live memory; inventing a fake row or
        // returning null would break a non-optional return contract.
        return existing;
      }

      if (decision.action === 'insert-linked') {
        const row = await insertAndJudge({ ...guarded, related_claim_ids: decision.relatedIds ?? [] });
        maybeEnqueueDedup(row, decision);
        return row;
      }

      return insertAndJudge(guarded);
    },
  };
}

// Enqueue sites for the three cognition job types.
//
// C1(b): every prose field is run through memory-defense's scrubForEgress
// BEFORE the row is written — a payload-scoped scrub that applies REGARDLESS
// of the global MEMORY_DEFENSE_DRY_RUN flag. The judge never needs the secret
// to answer "is this a durable lesson"; belt (C1a startup assertion) and
// braces (this scrub), because the assertion is one env var away from being
// undone and this is structural.
//
// C2: the extraction_judge enqueue is only invoked from the INTEGRITY
// decorator (caller → defense → integrity → adapter), i.e. AFTER defense has
// run, so the payload carries the same post-redaction text the vault stores.
// The decorrupt bypass path (broker/memoryDecorrupt.ts) uses bypassDefense and
// therefore never reaches the decorator — it enqueues nothing, which the pin
// at memory-integrity.test.ts asserts.
//
// Every function is FAIL-SOFT: an enqueue failure (db down, scrub fault) is a
// logged warning, never a failed vault write. A judgment is telemetry; a
// refused write is an outage.

import { config } from '../../config';
import { scrubForEgress } from '../memory-defense';
import { logger } from '../../utils/logger';
import { enqueueCognitionJob } from './store';
import type { CognitionJobType } from './types';
import type { MemoryIndexRow } from '../memory-service';

export interface ExtractionJudgePayload {
  memory_id: string;
  type: string;
  title: string;
  summary: string;
  agent_id: string | null;
  neighbors: Array<{ id: string; title: string; summary: string }>;
}

export interface DedupArbitratePayload {
  /** The freshly inserted candidate row — the judge arbitrates THIS against existing. */
  candidate_id: string;
  existing_id: string;
  candidate_title: string;
  candidate_summary: string;
  similarity: number;
  agent_id: string | null;
  /** The geometric band's shadow decision ('insert-linked') — context for the judge. */
  decision_action: string;
}

export interface AuditConfirmPayload {
  memory_id: string;
  claim_summary: string;
  cited_source: string | null;
  agent_id: string | null;
}

/**
 * The payload is built by a CALLBACK, inside the try, deliberately.
 *
 * It used to be built by the caller and passed in as a value — which put every
 * `scrub()` call OUTSIDE this try. scrubForEgress THROWS when defense is
 * misconfigured (that is its contract: no unscanned egress, ever), so a scrub
 * fault escaped the enqueue site entirely, contradicting both this file's
 * header and §6.11's "fail-soft at every enqueue site". The vault write
 * survived only because all three call sites happen to wrap the call in their
 * own try/catch — one unguarded future call site and a defense
 * misconfiguration would have become a failed memory write.
 *
 * Belt and braces, with the braces actually fastened: the scrub fault now
 * resolves to NO JOB — which is the correct outcome, because the alternative
 * to a scrubbed payload is not an unscrubbed one, it is none.
 */
function gateAndEnqueue(jobType: CognitionJobType,
                        buildPayload: () => Record<string, unknown>, armFlag: boolean): boolean {
  if (!config.memoryCognition.enabled) return false;
  try {
    enqueueCognitionJob(jobType, buildPayload(), !armFlag);
    return true;
  } catch (err) {
    // Fail soft — see header. Never let judgment telemetry break a vault write.
    logger.warn(`cognition: ${jobType} enqueue failed — continuing without it`, {
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Scrub one prose field for egress; a scrub fault means NO JOB, not raw prose. */
function scrub(text: string | null | undefined): string {
  return scrubForEgress(text ?? '', 'judge-payload');
}

/**
 * extraction_judge — enqueued by the integrity decorator on EVERY successful
 * new insert (Nightwing §9.1 ruling: scoping to already-exempt types would
 * blind the judge to the immortality-farming vector — rows climbing INTO the
 * exempt tier). `neighbors` is the top-3 lexical near-match set for the
 * contradicts_existing question.
 */
export function enqueueExtractionJudge(
  row: Pick<MemoryIndexRow, 'id' | 'type' | 'title' | 'summary' | 'agent_id'>,
  neighbors: Array<Pick<MemoryIndexRow, 'id' | 'title' | 'summary'>>,
): boolean {
  return gateAndEnqueue('extraction_judge', () => ({
    memory_id:    row.id,
    type:         row.type,
    title:        scrub(row.title),
    summary:      scrub(row.summary),
    agent_id:     row.agent_id ?? null,
    neighbors: neighbors
      .filter((n) => n.id !== row.id)
      .slice(0, 3)
      .map((n) => ({ id: n.id, title: scrub(n.title), summary: scrub(n.summary) })),
  } satisfies ExtractionJudgePayload as unknown as Record<string, unknown>),
    config.memoryCognition.armExtraction);
}

/**
 * dedup_arbitrate — enqueued from the Replication Guard's gray-zone branch
 * (0.80–0.92 band). A.S.A.G.I's nuance, pinned: the filter is insert-LINKED /
 * related specifically, not merely "non-insert" — a 'reinforce' decision (a
 * true duplicate) is the geometric band already doing the right thing; the
 * judge is for the ambiguous interior.
 */
export function enqueueDedupArbitrate(input: DedupArbitratePayload): boolean {
  return gateAndEnqueue('dedup_arbitrate', () => ({
    // candidate_id WAS MISSING HERE and the omission made the whole dedup arm
    // inert: worker.ts's armed path reads payload.candidate_id and returns
    // early when it is absent, so an operator could set ARM_DEDUP=true, watch
    // jobs flow through as `judged`, and get zero mutations with no error.
    // Shadow mode looked identical either way, which is exactly why no
    // existing test caught it. Pinned by the dedup behavioral-arm test.
    candidate_id:      input.candidate_id,
    existing_id:       input.existing_id,
    candidate_title:   scrub(input.candidate_title),
    candidate_summary: scrub(input.candidate_summary),
    similarity:        input.similarity,
    agent_id:          input.agent_id,
    decision_action:   input.decision_action,
  }), config.memoryCognition.armDedup);
}

/** audit_confirm — enqueued by the weekly audit's failure path for flagged rows. */
export function enqueueAuditConfirm(input: AuditConfirmPayload): boolean {
  return gateAndEnqueue('audit_confirm', () => ({
    memory_id:      input.memory_id,
    claim_summary:  scrub(input.claim_summary),
    cited_source:   input.cited_source,
    agent_id:       input.agent_id,
  }), config.memoryCognition.armAudit);
}

/**
 * backfill_verdict (Change 4, §4.6) — a legacy verdict-less row sent through
 * the same judge pass as a birth extraction, to populate the verdict cache.
 *
 * Hydration happens HERE rather than in the worker so this file stays the ONE
 * place prose enters the jobs table, and therefore the one place the C1b scrub
 * has to be remembered. That invariant is worth more than the round trip it
 * costs.
 *
 * ALWAYS SHADOW (hard-coded, not flag-derived): a backfill job exists to
 * produce a verdict row, never to mutate the legacy row it is judging. Passing
 * armExtraction here would let enabling a backfill retroactively rewrite 78k
 * rows of history as a side effect — a blast radius nobody asked for.
 */
export function enqueueVerdictBackfill(
  row: { id: string; type: string; title: string | null; summary: string | null },
): boolean {
  return gateAndEnqueue('backfill_verdict', () => ({
    memory_id: row.id,
    type:      row.type,
    title:     scrub(row.title),
    summary:   scrub(row.summary),
    agent_id:  null,
    // No neighbor fetch: contradicts_existing is not what a backfill is for,
    // and 500 extra searches a night to enrich a question we are not reading
    // is cost without a consumer. The judge answers it 'unsure' and nothing
    // acts on it — the backfill's product is inject_value.
    neighbors: [] as Array<never>,
  }), false);
}

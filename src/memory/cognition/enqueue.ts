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

function gateAndEnqueue(jobType: 'extraction_judge' | 'dedup_arbitrate' | 'audit_confirm',
                        payload: Record<string, unknown>, armFlag: boolean): boolean {
  if (!config.memoryCognition.enabled) return false;
  try {
    enqueueCognitionJob(jobType, payload, !armFlag);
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
  const payload: ExtractionJudgePayload = {
    memory_id:    row.id,
    type:         row.type,
    title:        scrub(row.title),
    summary:      scrub(row.summary),
    agent_id:     row.agent_id ?? null,
    neighbors: neighbors
      .filter((n) => n.id !== row.id)
      .slice(0, 3)
      .map((n) => ({ id: n.id, title: scrub(n.title), summary: scrub(n.summary) })),
  };
  return gateAndEnqueue('extraction_judge', payload as unknown as Record<string, unknown>,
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
  const payload = {
    existing_id:       input.existing_id,
    candidate_title:   scrub(input.candidate_title),
    candidate_summary: scrub(input.candidate_summary),
    similarity:        input.similarity,
    agent_id:          input.agent_id,
    decision_action:   input.decision_action,
  };
  return gateAndEnqueue('dedup_arbitrate', payload, config.memoryCognition.armDedup);
}

/** audit_confirm — enqueued by the weekly audit's failure path for flagged rows. */
export function enqueueAuditConfirm(input: AuditConfirmPayload): boolean {
  const payload = {
    memory_id:      input.memory_id,
    claim_summary:  scrub(input.claim_summary),
    cited_source:   input.cited_source,
    agent_id:       input.agent_id,
  };
  return gateAndEnqueue('audit_confirm', payload, config.memoryCognition.armAudit);
}

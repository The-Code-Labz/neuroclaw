// Shared types for the memory cognition worker
// (spec: docs/specs/2026-11-01-memory-cognition-worker-p0.md).

export type CognitionJobType =
  | 'extraction_judge'
  | 'dedup_arbitrate'
  | 'audit_confirm'
  // Change 4 (§4.6): the same judge pass as extraction_judge, run over legacy
  // verdict-less rows in nightly batches. A distinct type so the nightly
  // budget and the idempotency check scope cleanly without touching the live
  // insert path.
  | 'backfill_verdict';

/**
 * Change 4 (§4.6). `context_only` = vault-worthy and searchable, but ambient
 * injection adds noise. `never_inject` = actively harmful to inject. Both are
 * dropped from ambient injection at/above the confidence floor; NEITHER is
 * removed from deliberate `search_memory` recall — the verdict narrows ambient
 * forced injection only. That is a pinned design decision, not an oversight:
 * we are curating what interrupts an agent's reasoning, not censoring what it
 * may find.
 */
export type InjectValue = 'worth_injecting' | 'context_only' | 'never_inject';

export interface CognitionVerdictRow {
  memory_id: string;
  inject_value: InjectValue;
  confidence: number;
  /** §4.4: stored only in P0 — calibration data for a future router. Never acted on. */
  inject_contexts: string | null;
  judge_backend: string;
  result_id: string | null;
  judged_at: string;
}

export interface CognitionJobRow {
  id: string;
  job_type: CognitionJobType;
  payload_json: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  /** 1 = shadow (log-only), 0 = armed. Snapshotted at enqueue time. */
  shadow: number;
  attempt_count: number;
  last_error: string | null;
  result_json: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface CognitionResultRow {
  id: string;
  job_id: string;
  job_type: CognitionJobType;
  memory_id: string | null;
  arm_state: number;
  status: 'judged' | 'failed' | 'skipped';
  verdict_json: string;
  created_at: string;
}

// ── Judge contract ───────────────────────────────────────────────────────────

export interface QuestionDef {
  instructions: string;
  type: 'choice' | 'score';
  /** choice only */
  choices?: string[];
  /** per-choice rubric object (choice) or 2–10 level descriptors (score) */
  criteria?: unknown;
}

export interface JudgeSpec {
  /** dialect payload: kev calls this `state`, d1 calls it `context` */
  state: Record<string, unknown>;
  questions: Record<string, QuestionDef>;
}

export interface AnswerValue {
  value: string | number;
  probability?: number;
  confidence?: number;
}

export interface JudgeResult {
  answers: Record<string, AnswerValue>;
  /**
   * Which backend answered ('kev' | 'd1' | 'chat-fallback'). Stamped by
   * judgeWithFailover, not by the adapters — only the failover loop knows
   * which one actually won. Telemetry only; the verdict cache records it so a
   * later calibration pass can tell kev verdicts from d1 verdicts, which
   * matters because §7.1 says calibration does not transfer between judges.
   */
  backend?: string;
}

export interface JudgeBackend {
  /** 'kev' | 'd1' | 'chat-fallback' — used in telemetry */
  readonly name: string;
  judge(spec: JudgeSpec): Promise<JudgeResult>;
}

// ── Errors, classified for the circuit breaker ───────────────────────────────
// TransportError + 5xx count toward the breaker; ContractError (the server
// answered but not in any known dialect) is a job failure, not a backend-down.

export class TransportError extends Error {}
export class ContractError extends Error {}
/** Every configured backend failed or was refused. Fails soft — never throws past the worker. */
export class BackendExhaustedError extends Error {}

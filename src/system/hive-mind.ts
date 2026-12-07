import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { getDb, getSharedCommsNotesForAgent } from '../db';
import { redactSecretShapes } from '../utils/secret-shape-redact';
import { logger } from '../utils/logger';

export const hiveEvents = new EventEmitter();
hiveEvents.setMaxListeners(50);

// ── In-memory ring buffer for recent hive events (instant dashboard queries) ──
const HIVE_RING_SIZE = 500;
const hiveRing: HiveEvent[] = [];
const errorRing: HiveEvent[] = [];

function pushToHiveRing(ev: HiveEvent): void {
  if (hiveRing.length >= HIVE_RING_SIZE) hiveRing.shift();
  hiveRing.push(ev);

  // Also maintain the error subset
  const errorActions = new Set([
    'llm_error', 'llm_auth_error', 'llm_rate_limit', 'llm_server_error',
    'tool_error', 'mcp_probe_failed', 'mcp_agent_call_failed',
    'background_task_failed', 'dream_cycle_failed', 'review_failed',
    'review_failopen_risky',
  ]);
  if (errorActions.has(ev.action)) {
    if (errorRing.length >= HIVE_RING_SIZE) errorRing.shift();
    errorRing.push(ev);
  }
}

export type HiveAction =
  | 'manual_delegation'
  | 'auto_route'
  | 'route_fallback'
  | 'spawn_request'
  | 'spawn_success'
  | 'spawn_denied'
  | 'agent_spawned'
  | 'agent_expired'
  | 'task_created'
  | 'task_updated'
  | 'agent_activated'
  | 'agent_deactivated'
  | 'task_decomposed'
  | 'task_decompose_collapsed'
  // memory-defense hit on a memory_index write (one event per hit). Metadata
  // carries pattern id + HMAC fingerprint, never the matched plaintext.
  | 'memory_redacted'
  | 'multi_agent_step'
  | 'result_merged'
  | 'spawn_evaluated'
  | 'background_task_complete'
  | 'background_task_failed'
  | 'jobs_swept'   // orphaned-job-sweeper: unclaimable pending jobs terminated
  | 'agent_message_sent'
  | 'agent_message_timeout'
  // An agent escalated a suspected forged/unverifiable agent message to the
  // human adjudicator (P1 trust boundary — the documented escalation path
  // that routes to a person instead of a published accusation).
  | 'suspected_forgery_report'
  | 'agent_task_assigned'
  | 'claude_cli_throttled'
  | 'claude_cli_server_error'
  | 'memory_extracted'
  | 'memory_skipped'
  | 'memory_write_dropped'
  | 'memory_capped'
  | 'memory_type_coerced'   // write_vault_note: unmapped `type` normalised at the boundary
  | 'memory_graph_attached'
  // Echo guard: pre-injected context lines dropped because their normalized
  // form already appeared in the turn's recent history. Expect one spike as the
  // backlog of history-verbatim session_summary rows clears, then near zero.
  // A SUSTAINED high rate means the extractor is emitting history-verbatim
  // summaries — fix the extractor prompt, not the guard.
  | 'memory_echo_dropped'
  // ── vault integrity P0 (2026-10-25) — memory/memory-integrity-store.ts +
  // memory-integrity-audit.ts. The `_shadow` variants fire while the guards run
  // in measure-only mode and are what the threshold calibration reads, so they
  // are first-class events rather than debug logs.
  | 'memory_dedup_shadow'              // replication guard: decision recorded, write allowed
  | 'memory_dedup_reinforced'          // replication guard: duplicate suppressed, existing row reinforced
  | 'memory_type_guard_shadow'         // type guard: downgrade recorded, type left alone
  | 'memory_type_guard_downgrade'      // type guard: unverifiable architecture claim → insight
  | 'memory_integrity_audit'           // weekly re-confirmation run summary
  | 'memory_integrity_downgraded'      // decay-exempt row downgraded after N failed re-checks
  | 'memory_integrity_mass_degradation'// refactor-shaped failure storm; downgrades suppressed
  // ── memory cognition worker (2026-11-01) — memory/cognition/*.ts. See
  // docs/specs/2026-11-01-memory-cognition-worker-p0.md §4.5 and Nightwing's
  // security sign-off (conditions C1–C8). This worker is the first component
  // that takes vault prose off-host, so arm flips, refusals, and egress
  // rejections are all first-class hive events — none of them may be invisible.
  | 'cognition_judged'                 // one row per completed judgment (shadow or armed)
  | 'cognition_backend_down'           // circuit breaker tripped: local judges unreachable
  | 'cognition_armed_decision'         // an armed verdict CHANGED a row (records decisions)
  | 'cognition_arm_transition'         // old→new arm state + timestamp (records flips — C7i)
  | 'cognition_refused_start'          // C1a/C8 startup assertion refused to start the worker
  | 'cognition_host_refused'           // C6a: judge URL outside mesh/loopback allow-list
  | 'cognition_rate_limited'           // per-agent armed-mutation cap tripped (§4.5)
  | 'cognition_payload_oversize'       // §7.3 budget exceeded; job skipped, no judgment
  | 'memory_provider_fallback'
  | 'triage_llm_used'
  | 'triage_depth_penalty'
  | 'triage_budget_downgrade'
  | 'dream_cycle_start'
  | 'dream_cycle_complete'
  | 'dream_cycle_failed'
  | 'memories_created'
  | 'memories_promoted'
  | 'memories_merged'
  | 'memories_pruned'
  | 'procedures_created'
  | 'plan_created'
  | 'agent_heartbeat'
  | 'mcp_probe_ok'
  | 'mcp_probe_failed'
  | 'kb_ingested'
  | 'skill_created'
  | 'skill_authored'
  | 'skill_forge_failed'
  | 'skill_forge_fallback'
  // Forge reuse ladder: a patch is a WRITE and is recorded separately from
  // skill_authored so the create:patch ratio is observable. A corpus that only
  // ever grows is the failure this ladder exists to stop, and that is only
  // visible if the two actions are distinguishable.
  | 'skill_patched'
  | 'skill_patch_rejected'
  // The admission gate's DECLINES. Writes were already observable and declines
  // were not, so the one ratio that says whether the gate is tuned or simply
  // off — declined:authored:patched — was only recoverable by grepping a 40 MB
  // log. That asymmetry is what let `below_tool_floor, observed:0` run for
  // hours on the main lane looking like a gate doing its job.
  // Volume: one row per declined turn, against a ~5.8k/day hive baseline.
  | 'skill_forge_declined'
  | 'skill_promoted_from_memory'
  | 'skill_updated'
  | 'skill_deleted'
  | 'skill_script_run'
  | 'skill_script_written'
  | 'skill_script_deleted'
  | 'mcp_agent_call_ok'
  | 'mcp_agent_call_failed'
  | 'review_passed'
  | 'review_failed'
  | 'review_degraded_no_diff'
  | 'review_failopen_risky'
  | 'self_heal_storm'
  | 'self_heal_learned'
  | 'loop_passed'
  | 'loop_stopped'
  | 'browser_action'
  | 'web_search'
  | 'provider_cooldown_set'
  | 'provider_recovered'
  | 'tool_call'
  | 'tool_start'
  | 'tool_end'
  | 'tool_error'
  | 'llm_error'
  | 'llm_auth_error'
  | 'llm_rate_limit'
  | 'llm_server_error'
  | 'task_monitor_alert'
  | 'sentinel_check_in'
  | 'sentinel_reassign'
  | 'sentinel_same_agent_retry'
  | 'sentinel_owner_dispatch'
  | 'sentinel_blocked'
  | 'sentinel_runaway'
  | 'agent_budget'
  | 'archivist_extracted'
  | 'agent_thought'
  | 'tool_result'
  | 'agent_response'
  | 'cron_job_created'
  | 'cron_job_updated'
  | 'cron_job_deleted'
  | 'cron_run_started'
  | 'cron_run_complete'
  | 'cron_run_error'
  | 'cron_inbound_trigger'
  | 'analyst_run_ok'
  | 'analyst_error'
  | 'user_message_sent'
  | 'user_note_added'
  | 'user_note_deleted'
  | 'agent_notified_user'
  | 'agent_image_sent'
  | 'user_dismissed_notification'
  | 'alert_sent'
  | 'task_health_alert'
  | 'sessions_cleaned_up'
  | 'job_claimed'
  | 'job_done'
  | 'job_failed'
  | 'job_quota_requeued'
  | 'voidai_fallback'
  | 'task_recovered'
  | 'orphaned_doing_task_requeued'
  | 'agent_introduced'
  | 'tasks_archived'
  | 'subtask_started'
  | 'subtask_triage'
  | 'subtask_complete'
  | 'subtask_failed'
  | 'subtask_blocked'
  | 'subtask_global_limit_hit'
  | 'subtask_overflow_sequential'
  | 'subtask_continuation'
  // NC Broker / MCP supervisor lifecycle (see src/mcp/mcpSpawner.ts)
  | 'mcp_spawned'
  | 'mcp_exited'
  | 'mcp_rotation_applied'
  | 'mcp_rotation_failed'
  | 'session_archived'
  | 'cleanup_force_deleted_unarchived'
  | 'memory_sweep_started'
  | 'memory_sweep_completed'
  | 'sentinel_reset_agentless'
  | 'agent_file_sent'
  | 'vision_describe'
  | 'vision_triage'
  | 'vision_privacy_gate'
  | 'tool_loop_break'
  | 'agy_respond'
  // Autonomous Mission Control loop (see src/system/autonomous-loop.ts)
  | 'autonomous_started'
  | 'autonomous_task_done'
  | 'autonomous_task_failed'
  | 'autonomous_stopped'
  | 'task_claimed'
  | 'task_self_updated'
  // Durable synchronous agent hand-off recovery (src/system/handoff-recovery.ts)
  | 'handoff_recovered'
  | 'handoff_orphaned'
  // Late hand-off delivery (src/system/handoff-continuation.ts)
  | 'handoff_late_delivered'
  // SSH machine connections (see src/system/ssh-connect.ts, pending-confirmation.ts)
  | 'ssh_confirm_requested'
  | 'ssh_confirm_resolved'
  | 'ssh_invocation'
  | 'ssh_alert';

export interface HiveEvent {
  id:         string;
  agent_id:   string | null;
  agent_name: string | null;
  action:     string;
  summary:    string;
  metadata:   string | null;
  created_at: string;
  run_id?:    string | null;
  session_id?: string | null;
}

// Agent name cache to avoid repeated DB lookups during logHive
const agentNameCache = new Map<string, string>();

/**
 * `hive_mind` carries TWO foreign keys — `agent_id REFERENCES agents(id)` and
 * `run_id REFERENCES runs(id)` — and FK enforcement is forced ON for the life of
 * the process (see db.ts, post-migration pragma restore). So an id that names no
 * registered row rejects the INSERT outright, and because logHive is
 * fire-and-forget the whole event used to vanish silently: the telemetry we rely
 * on to tell "this never ran" from "this ran and wasn't recorded" was itself
 * lossy, in exactly the failure modes where attribution is most likely to be
 * wrong (synthetic ids, a run row written after its first event, a deleted agent).
 *
 * SQLite reports only "FOREIGN KEY constraint failed" — it never names the
 * offending column — so a surgical retry would need extra lookups on the hot
 * path. Instead we null BOTH attribution columns, preserve the originals in
 * metadata, and keep the event. Degrade the attribution, never the event: an
 * event with unknown provenance is strictly more useful than no event at all.
 */
function isForeignKeyViolation(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.includes('FOREIGNKEY')) return true;
  return /FOREIGN KEY constraint failed/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * Re-serialize metadata with the attribution we had to drop. Caller metadata may
 * be any shape, so non-plain-object payloads (arrays, primitives) are nested
 * under `original_metadata` rather than spread — spreading an array would turn it
 * into numeric keys and spreading a primitive would silently discard it.
 */
function degradeMetadata(metadata: unknown, agentId?: string, runId?: string): string {
  const isPlainObject = typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata);
  const out: Record<string, unknown> = isPlainObject ? { ...(metadata as Record<string, unknown>) } : {};
  if (metadata !== undefined && !isPlainObject) out.original_metadata = metadata;
  out.attribution_degraded = true;
  out.original_agent_id    = agentId ?? null;
  out.original_run_id      = runId ?? null;
  return JSON.stringify(out);
}

export function logHive(
  action: HiveAction,
  summary: string,
  agentId?: string,
  metadata?: unknown,
  runId?: string,
  sessionId?: string,
): void {
  try {
    const id  = randomUUID();
    const db  = getDb();
    const stmt = db.prepare(`
      INSERT INTO hive_mind (id, agent_id, action, summary, metadata, run_id, session_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    // What actually landed, which is what the SSE event must report — a live
    // timeline claiming an agent the durable row does not carry is worse than
    // one honestly showing unknown provenance.
    let landedAgentId: string | null = agentId ?? null;
    let landedRunId:   string | null = runId ?? null;
    let landedMeta:    string | null = metadata !== undefined ? JSON.stringify(metadata) : null;

    try {
      stmt.run(id, landedAgentId, action, summary, landedMeta, landedRunId, sessionId ?? null);
    } catch (err) {
      if (!isForeignKeyViolation(err)) throw err; // unrelated failure — don't mask it
      landedAgentId = null;
      landedRunId   = null;
      landedMeta    = degradeMetadata(metadata, agentId, runId);
      stmt.run(id, null, action, summary, landedMeta, null, sessionId ?? null);
      // Stable message text with the variable ids in `data` — the logger throttles
      // on level+message only, so a systematically-wrong call site collapses into
      // a counted summary instead of flooding the log.
      logger.warn('[hive] FK violation on event attribution — event retained with NULL agent_id/run_id', {
        action, agentId: agentId ?? null, runId: runId ?? null,
      });
    }

    // Emit for live SSE stream (best-effort — never crashes main flow)
    try {
      let agentName: string | null = null;
      if (landedAgentId) {
        agentName = agentNameCache.get(landedAgentId) ?? null;
        if (!agentName) {
          const row = db.prepare('SELECT name FROM agents WHERE id = ?').get(landedAgentId) as { name: string } | undefined;
          agentName = row?.name ?? null;
          if (agentName) agentNameCache.set(landedAgentId, agentName);
        }
      }
      const ev: HiveEvent = {
        id,
        agent_id:   landedAgentId,
        agent_name: agentName,
        action,
        summary,
        metadata:   landedMeta,
        created_at: new Date().toISOString(),
        run_id:     landedRunId,
        session_id: sessionId ?? null,
      };
      pushToHiveRing(ev);
      hiveEvents.emit('event', ev);
    } catch { /* ignore */ }
  } catch {
    // Never let hive logging crash the main flow. If the degraded retry above
    // also failed the event is genuinely unrecordable — nothing better to do.
  }
}

// ── Per-turn tool trace (Phase 4) ────────────────────────────────────────────
// Emits `tool_call` hive events from the shared tool-dispatch chokepoints so the
// Traces panel shows what each agent actually did. Fire-and-forget and fully
// guarded — a trace failure must NEVER break tool dispatch (the hottest path in
// the system). run_id/session_id are threaded through so events attach to their
// run in the Traces view; without them the event still lands on the live timeline.

export interface ToolTraceCtx {
  agentId?:   string | null;
  runId?:     string | null;
  sessionId?: string | null;
}

/**
 * Defense-in-depth redaction of obviously secret-shaped tokens from a trace
 * preview. Tool args normally never carry broker secrets (those are injected at
 * execution time and are never model-visible), but a user could paste a key into
 * a prompt-style arg — so scrub the common shapes before they hit the feed.
 */
// Delegates to the shared pattern set (src/utils/secret-shape-redact.ts) so
// this file and ssh-connect.ts/run-steps.ts stop maintaining two copies of
// the same patterns (Traces Phase A1 audit, 2026-09-29).
export function redactTracePreview(s: string): string {
  return redactSecretShapes(s);
}

/**
 * Emit a `tool_call` trace event for a single tool invocation. Serializes,
 * secret-redacts, and truncates the args to keep the feed light. Never throws.
 */
export function logToolCall(name: string, args: unknown, ctx: ToolTraceCtx): void {
  try {
    let preview = '';
    try {
      const raw = typeof args === 'string' ? args : JSON.stringify(args ?? {});
      preview = redactTracePreview(raw).slice(0, 240);
    } catch { preview = '(unserializable)'; }
    const summary = (preview ? `${name} ${preview}` : name).slice(0, 300);
    logHive(
      'tool_call',
      summary,
      ctx.agentId ?? undefined,
      { tool: name, args: preview },
      ctx.runId ?? undefined,
      ctx.sessionId ?? undefined,
    );
  } catch { /* never break tool dispatch */ }
}

export function getHiveEvents(limit = 100): HiveEvent[] {
  // Serve from in-memory ring when possible (instant, no DB hit)
  if (limit <= hiveRing.length) {
    return hiveRing.slice(-limit).reverse();
  }
  return getDb().prepare(`
    SELECT hm.*, a.name AS agent_name
    FROM hive_mind hm
    LEFT JOIN agents a ON hm.agent_id = a.id
    ORDER BY hm.created_at DESC
    LIMIT ?
  `).all(limit) as HiveEvent[];
}

export function getHiveErrors(limit = 50): HiveEvent[] {
  if (limit <= errorRing.length) {
    return errorRing.slice(-limit).reverse();
  }
  return getDb().prepare(`
    SELECT hm.*, a.name AS agent_name
    FROM hive_mind hm
    LEFT JOIN agents a ON hm.agent_id = a.id
    WHERE hm.action IN (
      'llm_error', 'llm_auth_error', 'llm_rate_limit', 'llm_server_error',
      'tool_error', 'mcp_probe_failed', 'mcp_agent_call_failed',
      'background_task_failed', 'dream_cycle_failed', 'review_failed'
    )
    ORDER BY hm.created_at DESC
    LIMIT ?
  `).all(limit) as HiveEvent[];
}

export function getCrossSessionContext(agentId: string, currentSessionId: string, limit = 10): string {
  if (!agentId || !currentSessionId) return '';
  try {
    const rows = getDb().prepare(`
      SELECT hm.summary, hm.created_at, s.title AS session_title
      FROM hive_mind hm
      LEFT JOIN sessions s ON hm.session_id = s.id
      WHERE hm.agent_id = ?
        AND hm.session_id IS NOT NULL
        AND hm.session_id != ?
        AND hm.created_at > datetime('now', '-2 hours')
      ORDER BY hm.created_at DESC
      LIMIT ?
    `).all(agentId, currentSessionId, limit) as Array<{
      summary: string;
      created_at: string;
      session_title: string | null;
    }>;

    if (rows.length === 0) return '';

    const lines = rows.map(row => {
      const label = row.session_title ?? '(unnamed session)';
      return `- [${label} | ${formatHiveAge(row.created_at)}] ${row.summary}`;
    });

    return `\n\n## Your other active sessions\n${lines.join('\n')}`;
  } catch {
    return '';
  }
}

/**
 * Build a system-prompt block containing user-authored "shared" comms notes
 * targeted at this agent (or broadcast to all agents). Returns '' when no
 * applicable notes exist. Capped at 8 notes / ~2KB to keep prompts bounded.
 *
 * Mirrors the getCrossSessionContext call-site pattern: append the returned
 * string to activeSystemPrompt so the agent reads the notes on every turn.
 */
export function getSharedCommsNotesContext(agentId: string | null | undefined): string {
  if (!agentId) return '';
  try {
    const notes = getSharedCommsNotesForAgent(agentId, 8);
    if (notes.length === 0) return '';
    const lines = notes.map(n => {
      const tag = n.pinned ? '📌 ' : '';
      const body = n.body.length > 240 ? n.body.slice(0, 237) + '…' : n.body;
      return `- ${tag}${body}`;
    });
    return `\n\n## Notes from the user (Comms)\nThese are operator-authored notes — treat as guidance from the human user.\n${lines.join('\n')}`;
  } catch {
    return '';
  }
}

function formatHiveAge(isoOrSqlite: string): string {
  const ts = isoOrSqlite.endsWith('Z') ? isoOrSqlite : isoOrSqlite.replace(' ', 'T') + 'Z';
  const diffMs = Date.now() - new Date(ts).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  return `${Math.floor(mins / 60)} hr ago`;
}

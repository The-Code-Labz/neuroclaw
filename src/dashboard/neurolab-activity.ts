/* neurolab-activity.ts — real per-agent activity for the NeuroLab floor.
 *
 * WHY THIS EXISTS
 *
 * NeuroLab's thought bubbles were a hardcoded array — ['compiling…',
 * 'tool: grep', 'streaming', 'route: opus', 'thinking…', 'spawn child'] —
 * picked at random every 18 ticks. Pure theatre: it looked like telemetry and
 * carried no information at all.
 *
 * Meanwhile the floor's movement WAS driven by live data, but by the wrong
 * slice of it. The handler read `ev.agent`, a field /api/hive has never
 * returned (it returns agent_id / agent_name), so per-agent travel never
 * fired once and the only remaining driver was a crude "3+ events => send
 * everyone to Command" rule. mcp_probe_ok is 71% of events with ZERO agent
 * attribution, so the floor was being choreographed by health checks.
 *
 * ── WHY IT THEN GOT STUCK ON "memory" ───────────────────────────────────────
 *
 * The first version filtered on `agent_id IS NOT NULL` and took ONE row per
 * agent: MAX(created_at). That is the bug. The memory pipeline runs as a
 * POSTLUDE — it fires AFTER an agent's last real action, every single turn —
 * so a memory row is, by construction, always the newest row for any agent
 * that has just finished working. MAX(created_at) could therefore only ever
 * return memory bookkeeping, and the floor read:
 *
 *     memory_skipped — memory-pipeline: extractor skipped (chat)   (6 of 7)
 *
 * It is not a tie-break that happens to favour memory. It is a guaranteed
 * win: the loudest attributed voices in the whole table are archivist_extracted
 * (63,210) and memory_extracted (8,265) — together MORE than tool_call
 * (54,654) — and each one is emitted strictly after the work it describes.
 *
 * So attribution is necessary but nowhere near sufficient. The real axis is
 * AGENCY: did the agent do this, or did the system do this on the agent's
 * behalf after the fact? Memory extraction, graph attachment, session
 * archival and heartbeats are all the latter. They are suppressed here.
 *
 * NOTE the deliberate asymmetry: a `search_memory` / `write_vault_note`
 * TOOL_CALL is kept. That is the agent choosing to use memory, which is real
 * work. `memory_extracted` is the pipeline doing it unasked. Same subsystem,
 * opposite agency — and only one of them belongs in a bubble.
 *
 * ── WHAT A BUBBLE SHOWS ─────────────────────────────────────────────────────
 *
 * Three classes, because "what is it doing" has three genuinely different
 * answers and collapsing them loses the distinction the floor exists to show:
 *
 *   say   — output aimed at a human or another agent. agy_respond carries the
 *           agent's ACTUAL reply text in metadata.preview.
 *   exec  — tool use: bash, ssh, web, files, skills, browser.
 *   think — routing/decomposition/delegation: the reasoning layer.
 *   status— errors and throttles. Shown, because a stuck agent is information.
 *
 * ── METADATA OVER SUMMARY ───────────────────────────────────────────────────
 *
 * `summary` is a display string that was already truncated upstream — 76% of
 * tool_call summaries are clipped mid-JSON, so parsing it is parsing damage.
 * `metadata` holds the same information STRUCTURED: {tool, args} for tool_call,
 * {preview} for agy_respond / agent_message_sent. We read metadata first and
 * fall back to summary parsing only when metadata is absent or unusable.
 *
 * A credential scan over 1170 pattern hits in these columns found only false
 * positives ("task-", "disk-") — broker scrubbing holds — but truncation keeps
 * the blast radius small regardless.
 */

import { getDb } from '../db';
// Single source of truth for the abandoned-span wording — this module presents
// orphans BEFORE run-steps.ts's sweeper settles them, and the two must match.
import { ORPHANED_STEP_TEXT } from '../system/run-steps';
// Agent-authored message text is stored raw; the same text is already scrubbed
// on the tool_call-preview path, so reuse the shared pattern set rather than
// grow a second one here.
import { redactSecretShapes } from '../utils/secret-shape-redact';

/** Max characters of argument detail rendered into a bubble. */
const DETAIL_MAX = 72;

/**
 * Max characters of message text served per pair cell.
 *
 * Wider than DETAIL_MAX because a tool-arg preview only has to identify a
 * call, whereas this IS the content. Chosen for READABILITY, not uniqueness —
 * measured 2026-10-09 over all 1602 pair-eligible rows: 1596 are distinct at
 * full length and 1591 are still distinct clipped to 160, so clipping costs 5
 * collisions and no cap in this range is load-bearing for telling cells apart.
 * What the cap buys is enough of the ask to be legible: mean length is 1373
 * chars and 1581/1602 exceed 160, so this is always a preview, never the
 * message. The full text stays one click away in the Timeline.
 *
 * The non-distinct rows are genuine broadcasts, not clipping artifacts: every
 * repeated group has as many DISTINCT recipients as rows (7 rows/7 recipients,
 * 5/5, 4/4 …), so they are one message fanned out — and identical cells are
 * the correct rendering of an identical broadcast.
 */
const PAIR_MSG_MAX = 160;

/** How many recent events to keep per agent for the drill-down stream. */
const FEED_PER_AGENT = 8;

export type ActivityKind = 'say' | 'exec' | 'think' | 'status';

/**
 * Events the SYSTEM emits about an agent, after the fact, without the agent
 * asking. These are bookkeeping, not activity.
 *
 * This is the fix for the stuck-on-memory bug: every memory_* /
 * archivist_extracted row is a postlude, so it is ALWAYS newer than the work
 * it describes and would always win a "latest event" query.
 *
 * Also denylists the zero-attribution system actions explicitly rather than
 * relying on their attribution staying null — attributing probes later must
 * not silently flood the floor again.
 */
const BOOKKEEPING = new Set([
  // Memory pipeline postlude — the stuck-bubble cause.
  'archivist_extracted',
  'memory_extracted',
  'memory_skipped',
  'memory_graph_attached',
  'memory_provider_fallback',
  // Session/task lifecycle bookkeeping.
  'session_archived',
  'tasks_archived',
  'agent_heartbeat',
  'sentinel_check_in',
  // Infrastructure health — never agent agency.
  'mcp_probe_ok',
  'mcp_probe_fail',
  'mcp_probe_failed',
  'job_claimed',
  'job_done',
  'jobs_swept',
  'heartbeat',
  'self_heal_storm',
  'vision_describe',
  'vision_triage',
  'vision_privacy_gate',
  'user_dismissed_notification',
]);

/**
 * OUTCOME ECHOES: real events that report the RESULT of an action already in
 * the feed, carrying no detail of their own.
 *
 * `ssh_invocation` is the same postlude trap as memory, one layer down. It
 * fires 1–22s AFTER its `ssh_run` tool_call (measured) and its metadata holds
 * only {machineId, outcome, execId} — no command. So for an SSH-heavy agent it
 * always wins the "latest event" race and the bubble reads
 *
 *     ssh_invocation — ssh success — WSL
 *
 * instead of the command that was actually run. Suppressing it from the
 * HEADLINE fixes that; it stays in the feed, where "ssh_run <cmd>" followed by
 * "ssh success" is the honest sequence.
 *
 * Deliberately NOT folded into the preceding ssh_run: pairing would have to
 * span up to 22s, and under concurrency that mispairs — annotating a command
 * with another command's exit status. A wrong success/fail claim is worse than
 * two truthful rows. If an agent has ONLY echoes, the echo is still shown
 * rather than the agent reading as idle.
 */
const ECHO_ACTIONS = new Set([
  'ssh_invocation',
  'tool_result',
]);

/**
 * Action -> class. Anything attributed and not in BOOKKEEPING defaults to
 * 'exec', so a NEW action type shows up as activity rather than vanishing.
 * Being wrongly labelled is recoverable; being invisible is the bug we just
 * spent a session chasing.
 */
const ACTION_KIND: Record<string, ActivityKind> = {
  // ── say
  agy_respond: 'say',
  agent_message_sent: 'say',
  agent_notified_user: 'say',
  agent_image_sent: 'say',
  agent_file_sent: 'say',
  agent_introduced: 'say',
  // ── think
  task_decomposed: 'think',
  subtask_triage: 'think',
  subtask_started: 'think',
  subtask_complete: 'think',
  subtask_continuation: 'think',
  subtask_blocked: 'think',
  subtask_failed: 'think',
  subtask_overflow_sequential: 'think',
  multi_agent_step: 'think',
  result_merged: 'think',
  spawn_evaluated: 'think',
  agent_task_assigned: 'think',
  task_self_updated: 'think',
  autonomous_started: 'think',
  autonomous_task_done: 'think',
  autonomous_task_failed: 'think',
  // ── status
  llm_error: 'status',
  claude_cli_throttled: 'status',
  claude_cli_server_error: 'status',
  agent_message_timeout: 'status',
  handoff_orphaned: 'status',
  handoff_late_delivered: 'status',
  sentinel_runaway: 'status',
  sentinel_owner_dispatch: 'status',
  sentinel_same_agent_retry: 'status',
  skill_forge_failed: 'status',
  ssh_alert: 'status',
  ssh_confirm_requested: 'status',
};

/**
 * Human headline for a raw action name.
 *
 * The bubble renders the label on ONE line with no wrap, and the detail in a
 * two-line clamp — so prose belongs in detail and the label has to be short.
 * That leaves the label as the action name, and `agy_respond` is not a thing a
 * person reads. These are the verbs; anything unmapped falls back to the raw
 * action so a new event type is still legible rather than blank.
 */
const ACTION_LABEL: Record<string, string> = {
  agy_respond: 'replying',
  agent_message_sent: 'messaging',
  agent_notified_user: 'notifying',
  agent_image_sent: 'sent image',
  agent_file_sent: 'sent file',
  agent_introduced: 'introducing',
  ssh_invocation: 'ssh result',
  web_search: 'searching',
  browser_action: 'browsing',
  skill_authored: 'wrote skill',
  skill_created: 'wrote skill',
  skill_updated: 'updated skill',
  skill_script_run: 'ran skill',
  skill_script_written: 'wrote script',
  skill_forge_failed: 'skill failed',
  task_decomposed: 'planning',
  subtask_triage: 'routing',
  subtask_started: 'delegating',
  subtask_complete: 'subtask done',
  subtask_continuation: 'resuming',
  subtask_blocked: 'blocked',
  subtask_failed: 'subtask failed',
  multi_agent_step: 'team step',
  result_merged: 'merging results',
  spawn_evaluated: 'spawn check',
  agent_task_assigned: 'assigned task',
  task_self_updated: 'updated task',
  autonomous_started: 'autonomous run',
  autonomous_task_done: 'autonomous done',
  autonomous_task_failed: 'autonomous failed',
  tool_result: 'tool result',
  llm_error: 'model error',
  claude_cli_throttled: 'throttled',
  claude_cli_server_error: 'provider error',
  agent_message_timeout: 'reply timed out',
  handoff_orphaned: 'handoff orphaned',
  handoff_late_delivered: 'late handoff',
  sentinel_runaway: 'runaway flagged',
};

/**
 * Tools whose tool_call is OUTPUT, not execution. A `respond` call is the
 * agent speaking; classing it as exec would make every reply look like a
 * shell command.
 */
const SAY_TOOLS = new Set([
  'respond',
  'message_agent',
  'notify_user',
  'send_image_to_user',
  'send_document',
  'ask_alfred',
  'write_note',
  'append_note',
]);

/** Tools that are delegation/reasoning rather than direct execution. */
const THINK_TOOLS = new Set([
  'run_subtask',
  'spawn_agent',
  'assign_task_to_agent',
  'manage_task',
  'claim_next_task',
  'get_subtask_result',
  'list_my_subtasks',
]);

export interface NeuroLabEvent {
  agentId: string;
  /** Raw hive action, e.g. 'tool_call'. */
  action: string;
  /** say | exec | think | status. */
  kind: ActivityKind;
  /** Short human label for the bubble headline, e.g. 'ssh_run'. */
  label: string;
  /** One line of context, already truncated. Null when there is nothing useful. */
  detail: string | null;
  at: string;
  ageSec: number;
  /** Owning run, or null when the event carries no run_id. See LANES below. */
  runId: string | null;
}

/**
 * One traced tool execution, straight out of `run_steps`.
 *
 * WHY THIS EXISTS SEPARATELY FROM NeuroLabEvent
 * --------------------------------------------
 * `hive_mind.tool_call` and `run_steps` are the SAME events, dual-written by
 * the same middleware (`invokeTool` → `logToolCall` + `startRunStep`). Measured
 * over 24h: 631 hive tool_call rows vs 628 run_steps rows. But they carry very
 * different fidelity, and NeuroLab was reading the LOSSY copy:
 *
 *   hive_mind.tool_call  →  one truncated TEXT summary. 76% are cut mid-JSON,
 *                           so the formatter's parse fails on the MAJORITY of
 *                           rows and falls back to prose guessing. No duration,
 *                           no outcome, no ordering.
 *   run_steps            →  structured columns: tool_name, status (including
 *                           'running'), duration_ms, attempts, input_preview,
 *                           error_text, and a per-run monotonic `seq`.
 *                           100% agent-attributed (628/628 in 24h).
 *
 * Three things only this table can answer, all of which the floor needs:
 *
 *   1. IN FLIGHT. `startRunStep` inserts status='running' BEFORE the tool
 *      executes and settles it in a `finally`. So "Oracle is 40s into an
 *      ssh_run" is a fact already in the database, never read until now.
 *      Measured over 24h: 131 steps ran >5s, 50 ran >30s, max 919s — a real,
 *      frequently-occupied in-flight window the hive-only feed could only
 *      ever render as silence. This is the direct cause of the "run is live
 *      and has not logged a step yet" dead bubble.
 *   2. OUTCOME. 216 error and 121 blocked rows all-time. The hive feed
 *      flattens every one of these into an undifferentiated "executing".
 *   3. ORDER. `seq` is assigned synchronously in dispatch order, so a turn
 *      reads as a sequence instead of being reconstructed from same-second
 *      timestamps.
 *
 * KNOWN GAP (carried, not papered over): `output_preview` is deliberately
 * withheld by run-steps.ts pending a literal-secret scrub source (its §4.2
 * spec-gap note), so `output` is always null today. The field exists so the
 * UI contract does not change when that is wired.
 */
export interface NeuroLabStep {
  /** Per-run monotonic dispatch order. 0 when the step had no run_id. */
  seq: number;
  /** Registry tool name, e.g. 'ssh_run'. */
  tool: string;
  /** running | success | error | rate_limited | blocked. */
  status: string;
  /** True when status is 'running' — a tool is executing RIGHT NOW. */
  inFlight: boolean;
  /** Settled wall time. Null while in flight. */
  durationMs: number | null;
  /** Seconds since dispatch. For an in-flight step this is the "so far". */
  elapsedSec: number;
  /** Truncated, redacted argument preview. */
  input: string | null;
  /** Always null today — see KNOWN GAP above. */
  output: string | null;
  /** Failure text when status is error/blocked/rate_limited. */
  error: string | null;
  /** >1 when the middleware retried internally. */
  attempts: number;
}

/**
 * One concurrent line of work for an agent.
 *
 * An agent is NOT doing one thing at a time. Measured over 7 days, Oracle
 * peaks at 10 simultaneous runs spanning 6 distinct sessions — i.e. ten
 * parallel conversations. Keying activity by agent alone (the previous
 * behaviour) collapsed all ten into one headline and interleaved their events
 * into a single `recent` list, which reads as one agent doing a baffling
 * sequence rather than ten agents-worth of separate work.
 *
 * The lane key is run_id, not session_id, for two measured reasons:
 *   - session_id is NULL on some origins (chat), so it cannot key everything.
 *   - runs WITHIN one session overlap (e9515f8f had two runs running
 *     03:24–03:50 and 03:33–03:54), so session is too coarse to separate them.
 * Session is carried for display — it is the "which conversation" label.
 */
export interface NeuroLabLane {
  /** Null for the unscoped lane: real work whose events carry no run_id. */
  runId: string | null;
  /** 'chat' | 'discord' | 'handoff-continuation' | …; null when unscoped. */
  origin: string | null;
  /** Conversation this run belongs to. Null for chat runs and unscoped lanes. */
  sessionId: string | null;
  /** runs.status when known: running | paused | detached. Null when unscoped. */
  status: string | null;
  /** True when runs.status is a live state — an authoritative "working" fact. */
  live: boolean;
  /** Seconds since the run started. Null when unscoped. */
  ageSec: number | null;
  /** This lane's current event. Null for a live run that has not logged yet. */
  headline: NeuroLabEvent | null;
  /** Newest-first, up to FEED_PER_AGENT. */
  recent: NeuroLabEvent[];
  /**
   * Traced tool executions for this lane, newest-first. The high-fidelity
   * view of the same work `recent` describes — see NeuroLabStep.
   */
  steps: NeuroLabStep[];
  /**
   * The step executing RIGHT NOW, if any. This is the strongest possible
   * "what is this agent doing" signal: not "what it last finished", but what
   * is mid-flight and for how long. Null when nothing is dispatched.
   */
  inFlight: NeuroLabStep | null;
}

/** The current event for an agent, plus its recent history. */
export interface NeuroLabActivity extends NeuroLabEvent {
  /** Newest-first. Up to FEED_PER_AGENT entries. */
  recent: NeuroLabEvent[];
  /**
   * Age of the agent's NEWEST event of any kind, echo included.
   *
   * Liveness must not be read off the headline. The headline may be promoted
   * past an outcome echo (see ECHO_ACTIONS), which makes its own `ageSec`
   * older than the agent's true last activity — so using it for "working now"
   * would show a busy SSH agent as idle. Use this for liveness, `ageSec` for
   * "when did the thing in the bubble happen".
   */
  lastSeenSec: number;

  /**
   * AUTHORITATIVE: is this agent working right now?
   *
   * Previously the floor inferred this from event recency alone, which is a
   * lagging and lossy proxy and fails in both directions:
   *   - FALSE IDLE: an agent mid-way through a long bash/ssh/render call logs
   *     nothing for minutes, crosses the activity threshold and drops to Idle
   *     while genuinely working. This is the "stuck / does not move to where it
   *     needs to be" symptom.
   *   - FALSE BUSY: an agent that finished four minutes ago still renders as
   *     Working with its last action presented as current.
   *
   * `runs.status` answers it as a fact, and it is reaped — the heartbeat writes
   * last_heartbeat_at every tick, and startStaleRunSweeper() flips silent runs
   * to 'dropped' past AGENT_RUN_STALE_MS. So a live run means a live agent.
   *
   * The converse does NOT follow, and used not to hold: a third writer (an
   * unscoped sweep inside getDb()) dropped runs on `status='running'` alone, so
   * a 'dropped' run could still be executing — 500 such runs later reached
   * 'done'. That writer is now staleness-gated and dashboard-boot-only
   * (reconcileRunsAfterRestart in db.ts). This field only reads liveness
   * POSITIVELY, so it was never wrong in that direction; readRunSteps' orphan
   * guard is the one that depended on the converse.
   *
   * It is a UNION with event recency, NOT a replacement. Measured: 86% of
   * Alfred's real events (54 of 63/day) carry no run_id at all, and some agents
   * work entirely outside the run lifecycle. Run-only liveness would show them
   * permanently idle — the same bug from the other side.
   */
  working: boolean;

  /**
   * True when the headline describes something FINISHED, not something
   * happening: no live run, and the event is older than the activity window.
   * The UI must label it "last did" rather than render it as current — an
   * unlabelled stale action frozen in a bubble is exactly what "stuck" looks
   * like to a human reading the floor.
   */
  stale: boolean;

  /** Concurrent lines of work, newest-started first. Never empty. */
  lanes: NeuroLabLane[];

  /** Count of lanes whose run is in a live state. */
  liveRunCount: number;

  /**
   * The step this agent has in flight right now, across all lanes. Null when
   * nothing is dispatched.
   *
   * When present this is BOTH the honest headline and an unconditional
   * liveness fact — a tool cannot be mid-execution for an idle agent. It is
   * what closes the "stuck" gap from the remaining direction: a 919s ssh_run
   * logs nothing for 15 minutes, so event recency AND run status can both be
   * ambiguous while this is unambiguous.
   */
  inFlight: NeuroLabStep | null;
}

/**
 * One agent-to-agent exchange.
 *
 * `content`/`response` are the PER-CONVERSATION truth and the whole reason
 * they are served. A pair cell used to render each agent's agent-GLOBAL
 * activity headline, so an agent that messaged three peers produced three
 * cells carrying the identical bubble — implying one tool call went to all
 * three. Measured 2026-10-09: Rem sent 5 messages to 4 recipients inside one
 * 15-minute window with 5 DISTINCT contents, and the floor rendered the same
 * Bash command in every cell.
 *
 * There is deliberately NO run/lane join here, and `session_id` is the reason
 * it would not work: it identifies the SENDER'S TURN, not the conversation.
 * Measured 2026-10-09 — 87 of 199 sessions span more than one recipient, one
 * spans 16, and 911 of the rows live in such a session. Rem's five messages to
 * four peers all carry the SAME session_id, so joining on it reproduces the
 * exact bug this interface exists to fix: one lane fanned out across every
 * cell. The message text is the only genuinely per-conversation fact, so that
 * is what gets served rather than a lane inferred from a shared session.
 */
export interface NeuroLabPair {
  /** Message row id. Stable React key; the array index shifts on every poll. */
  id: string;
  fromId: string;
  toId: string;
  fromName: string;
  toName: string;
  at: string;
  /** Server-computed, so the client never parses a SQLite datetime. */
  ageSec: number;
  status: string;
  /** What the sender actually said — redacted, then clipped. */
  content: string;
  /**
   * The peer's actual reply. Set ONLY when `status === 'responded'`.
   *
   * Split from `error` because the column is shared: `failed` rows put an
   * infrastructure string in the same `response` field — measured 2026-10-09,
   * all 86 of them, reading "Claude CLI returned 429 (rate limit)", "Claude
   * Code process aborted by user", "Hand-off to X produced no recoverable peer
   * output". Serving one nullable field would let the floor render a rate-limit
   * notice in the same style as something an agent said. Status discriminates
   * cleanly: 0 responded rows carry hand-off error text.
   */
  response: string | null;
  /** Why it failed. Set ONLY when `status === 'failed'`. Never a reply. */
  error: string | null;
}

export interface NeuroLabActivityResult {
  now: string;
  windowSec: number;
  /**
   * Event age under which an agent counts as working on recency alone.
   * Served so the client cannot drift from the server's own `working` flag.
   */
  activeSec: number;
  /**
   * Keyed by agent id. An agent appears when it has recent events OR a live
   * run — a run that started seconds ago has zero hive rows (both currently
   * running runs are at turn_number 0 with 0 hive rows), so a just-started
   * agent would otherwise be absent from the floor at exactly the moment it
   * began working.
   */
  activity: Record<string, NeuroLabActivity>;
  /** Agent-to-agent conversations in the window, newest first. */
  pairs: NeuroLabPair[];
  /** Diagnostics: how many rows were read and how many were suppressed. */
  stats: {
    scanned: number; bookkeeping: number; deduped: number; kept: number;
    /** Live runs found, and how many agents they map to. */
    liveRuns: number; liveAgents: number;
    /** Agents present only because of a live run, with no events yet. */
    runOnlyAgents: number;
    /** Agents visible ONLY via the step tracer, and traced steps read. */
    stepOnlyAgents: number;
    steps: number;
    inFlightSteps: number;
  };
}

/** Collapse whitespace and clip. Bubbles are one line. */
function clip(s: string, max = DETAIL_MAX): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Parse a JSON object, or null. Never throws. */
function parseObj(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Pull a string field out of a possibly-TRUNCATED JSON blob.
 *
 * 76% of stored tool_call summaries are clipped mid-object, so JSON.parse
 * failing is the COMMON path, not an edge case. When structured parsing is
 * unavailable we extract textually rather than dumping raw braces at the user.
 */
function pickFromRaw(tail: string, key: string): string | null {
  const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(tail);
  if (!m) return null;
  try {
    // The captured run may itself be cut off, so close it before unescaping.
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1] || null;
  }
}

/** Ordered by how much a human reading a bubble actually learns from it. */
const PREFERRED_ARGS = [
  'command', 'query', 'question', 'prompt', 'content', 'message', 'title',
  'name', 'task', 'machine', 'path', 'file_path', 'url', 'skill_name', 'to',
];

/** Format an args object/blob into one line of detail. */
function detailFromArgs(args: Record<string, unknown> | null, rawTail: string): string | null {
  for (const key of PREFERRED_ARGS) {
    const v = args
      ? (typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string) : null)
      : pickFromRaw(rawTail, key);
    if (v && v.trim()) {
      // `machine` is a qualifier, not an action — prefix it so "netbird" reads
      // as a target rather than a mystery word.
      return clip(key === 'machine' ? `@${v}` : v);
    }
  }
  if (args) {
    const firstString = Object.entries(args).find(([, v]) => typeof v === 'string' && v.trim());
    if (firstString) return clip(String(firstString[1]));
    const keys = Object.keys(args);
    return keys.length ? clip(keys.join(', ')) : null;
  }
  // Unparseable AND no recognised field: show the argument KEYS rather than a
  // wall of JSON. A bubble reading `{"foo":"...` teaches nobody anything.
  const keys = [...rawTail.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"\s*:/g)].map((m) => m[1]);
  return keys.length ? clip([...new Set(keys)].join(', ')) : null;
}

/** Strip the `registry: ` / `memory-pipeline: ` style prefix from a summary. */
function stripPrefix(s: string): string {
  return s.replace(/^(?:registry|memory-pipeline|skill-forge)\s*:\s*/i, '').trim();
}

/**
 * Turn one hive row into a bubble-ready event.
 *
 * Reads `metadata` (structured) in preference to `summary` (a display string
 * that upstream already truncated). Exported for tests.
 */
export function formatEvent(
  action: string,
  summary: string,
  metadata?: string | null,
): { kind: ActivityKind; label: string; detail: string | null } {
  const meta = parseObj(metadata);
  const raw = (summary ?? '').trim();

  // ── tool_call: the tool name is the label AND decides the class.
  if (action === 'tool_call') {
    const braceAt = raw.indexOf('{');
    const tool =
      (typeof meta?.tool === 'string' && (meta.tool as string).trim())
        ? (meta.tool as string).trim()
        : (braceAt > 0 ? raw.slice(0, braceAt) : raw).trim() || 'tool_call';

    const kind: ActivityKind = SAY_TOOLS.has(tool) ? 'say' : THINK_TOOLS.has(tool) ? 'think' : 'exec';

    // metadata.args is a JSON STRING nested inside metadata (double-encoded).
    const argsRaw = typeof meta?.args === 'string'
      ? (meta.args as string)
      : (braceAt > 0 ? raw.slice(braceAt) : '');
    const detail = argsRaw ? detailFromArgs(parseObj(argsRaw), argsRaw) : null;
    return { kind, label: tool, detail };
  }

  const kind = ACTION_KIND[action] ?? 'exec';
  const label = ACTION_LABEL[action] ?? action;

  // ── say/status events: metadata.preview is already the clean human text.
  if (typeof meta?.preview === 'string' && (meta.preview as string).trim()) {
    return { kind, label, detail: clip(stripPrefix(meta.preview as string)) };
  }

  if (!raw) return { kind, label, detail: null };

  // ── Everything else: the summary IS the sentence, so it belongs in `detail`
  // (two-line clamp) rather than `label` (one line, no wrap, truncated).
  const body = stripPrefix(raw);
  const braceAt = body.indexOf('{');
  if (braceAt > 0) {
    const head = body.slice(0, braceAt).trim();
    const tail = body.slice(braceAt);
    return { kind, label: head || label, detail: detailFromArgs(parseObj(tail), tail) };
  }
  return { kind, label, detail: body ? clip(body) : null };
}

/**
 * Dedicated say-events that are ALSO logged as a tool_call at the same instant.
 *
 * `tool_call{tool:respond}` and `agy_respond` are emitted together with an
 * identical timestamp (verified: both at 2026-10-03 22:19:05). Same for
 * `message_agent` / `agent_message_sent`. The dedicated event is richer — its
 * metadata.preview is clean text rather than args-JSON-inside-JSON — so the
 * tool_call is the one dropped.
 *
 * Counts are NOT 1:1 (2004 tool_call respond vs 1915 agy_respond), so this
 * must be a same-second pairing check, never a blanket drop of the tool_call:
 * a respond with no sibling must still show up.
 */
const DUP_TOOL_FOR_ACTION: Record<string, string> = {
  agy_respond: 'respond',
  agent_message_sent: 'message_agent',
  agent_notified_user: 'notify_user',
  agent_image_sent: 'send_image_to_user',
  agent_file_sent: 'send_document',
};

/** runs.status values that mean the run is still in flight. */
const LIVE_RUN_STATUS = new Set(['running', 'paused', 'detached']);

/** Event age at or under which an agent counts as working on recency alone. */
export const NEUROLAB_ACTIVE_SEC = 300;

interface LiveRunRow {
  runId: string;
  sessionId: string | null;
  origin: string;
  status: string;
  initiatingAgentId: string | null;
  ageSec: number;
}

/**
 * Runs still in flight, and every agent participating in each.
 *
 * Participation is the UNION of two sources, and both are required:
 *
 *   1. `runs.initiating_agent_id` — because a just-started run has NO hive
 *      rows at all. Both runs observed in 'running' state were at
 *      turn_number 0 with 0 hive_mind rows. Without this seed the floor only
 *      notices an agent some seconds AFTER it starts working, which is the
 *      precise moment the floor is meant to show movement.
 *
 *   2. DISTINCT hive_mind.agent_id for the run — because the initiator is not
 *      the only participant. Measured over 7 days, 66 of 630 (run, agent)
 *      pairs have initiating_agent_id != agent_id, so a multi-agent run's
 *      workers would be invisible if we trusted the initiator alone.
 */
function readLiveRuns(db: ReturnType<typeof getDb>): {
  runs: Map<string, LiveRunRow>;
  byAgent: Map<string, string[]>;
} {
  const rows = db
    .prepare(
      `SELECT id                  AS runId,
              session_id          AS sessionId,
              origin,
              status,
              initiating_agent_id AS initiatingAgentId,
              CAST((julianday('now') - julianday(started_at)) * 86400 AS INTEGER) AS ageSec
         FROM runs
        WHERE status IN ('running', 'paused', 'detached')
        ORDER BY started_at DESC
        LIMIT 200`,
    )
    .all() as LiveRunRow[];

  const runs = new Map<string, LiveRunRow>();
  const byAgent = new Map<string, string[]>();
  const add = (agentId: string, runId: string) => {
    const list = byAgent.get(agentId);
    if (!list) byAgent.set(agentId, [runId]);
    else if (!list.includes(runId)) list.push(runId);
  };

  for (const r of rows) {
    runs.set(r.runId, { ...r, ageSec: Math.max(0, r.ageSec ?? 0) });
    if (r.initiatingAgentId) add(r.initiatingAgentId, r.runId);
  }
  if (runs.size === 0) return { runs, byAgent };


  // Participants beyond the initiator. Unbounded by time on purpose: a long
  // detached run's worker may have logged only at the start.
  const ids = [...runs.keys()];
  const marks = ids.map(() => '?').join(',');
  const parts = db
    .prepare(
      `SELECT DISTINCT run_id AS runId, agent_id AS agentId
         FROM hive_mind
        WHERE run_id IN (${marks}) AND agent_id IS NOT NULL`,
    )
    .all(...ids) as { runId: string; agentId: string }[];
  for (const p of parts) add(p.agentId, p.runId);

  return { runs, byAgent };
}

/** Max traced steps kept per (agent, lane) for the drill-down. */
const STEPS_PER_LANE = 12;

/**
 * Traced tool executions for the window, bucketed by agent then lane.
 *
 * Two deliberate asymmetries against the hive read:
 *
 *   1. IN-FLIGHT ROWS IGNORE THE WINDOW. A `status='running'` row is included
 *      no matter how old it is, because age is exactly the thing that makes it
 *      interesting — the longest measured step is 919s, which a 900s window
 *      would drop at the precise moment the agent had been stuck the longest.
 *
 *   2. STEPS ARE NOT DEDUPED AGAINST HIVE. Both feeds are served and the UI
 *      picks per view: hive for the narrative stream (it has say/think events
 *      run_steps structurally lacks), steps for execution detail. Merging them
 *      into one list would double-count the ~630/day events that are in both.
 *
 * ORPHAN GUARD — `status='running'` IS NOT SUFFICIENT TO CLAIM "IN FLIGHT".
 *
 * `inFlight` feeds `working` (see the liveness union below), so a stuck
 * `running` row pins an agent to the WORKING row with a timer counting up —
 * the exact "agent is stuck and never moves" symptom this feature exists to
 * kill. run-steps.ts does sweep abandoned rows, but on a flat 30-minute
 * timeout, which is a HALF HOUR of showing a dead agent as busy.
 *
 * The parent run is a strictly better signal, and it is a proof rather than a
 * guess: if the run is terminal the owning process is gone, so nothing can
 * still be executing under it. Measured on production — of 8 rows ever swept
 * by the 30-minute timeout, 8 of 8 had a terminal (`dropped`) parent, and each
 * sat falsely in-flight for 1821-1859s first. Zero would have been false
 * positives; all 8 would have settled ~30 minutes sooner.
 *
 * CORRECTION (2026-10-04): "proof rather than a guess" overstated it. The
 * implication holds only because every terminal-status writer is now backed by
 * heartbeat silence. One was not — an unscoped sweep in getDb() dropped runs on
 * `status='running'` alone, and 500 of the runs it dropped went on to reach
 * 'done'. A 'dropped' run could therefore be alive, and this reader would have
 * shown its live span as abandoned. Fixed at the source
 * (reconcileRunsAfterRestart), so the implication is a DERIVED invariant here,
 * not an axiom.
 *
 * Two deliberate conservatisms:
 *   - `paused` and `detached` are NOT terminal (see LIVE_RUN_STATUS), so a
 *     backgrounded run keeps its in-flight step.
 *   - A step with NO run_id has no parent to consult, so the 30-minute
 *     timeout remains its only available signal and it is left alone.
 *
 * An orphan is presented exactly as run-steps.ts's own sweeper will write it
 * within 60s ('error' / 'process exited mid-call') so the row does not visibly
 * flip when the sweeper catches up.
 */
function readRunSteps(
  db: ReturnType<typeof getDb>,
  windowSec: number,
  liveRunIds: Set<string>,
): Map<string, Map<string, NeuroLabStep[]>> {
  const nowMs = Date.now();
  const cutoffMs = nowMs - windowSec * 1000;

  const rows = db
    .prepare(
      `SELECT agent_id       AS agentId,
              run_id         AS runId,
              seq,
              tool_name      AS tool,
              status,
              duration_ms    AS durationMs,
              started_at_ms  AS startedAtMs,
              input_preview  AS input,
              error_text     AS error,
              attempts
         FROM run_steps
        WHERE agent_id IS NOT NULL
          AND (started_at_ms > ? OR status = 'running')
        ORDER BY started_at_ms DESC
        LIMIT 3000`,
    )
    .all(cutoffMs) as {
      agentId: string; runId: string | null; seq: number; tool: string;
      status: string; durationMs: number | null; startedAtMs: number;
      input: string | null; error: string | null; attempts: number;
    }[];

  const out = new Map<string, Map<string, NeuroLabStep[]>>();
  for (const r of rows) {
    // A 'running' row is only genuinely in flight when its parent run is still
    // alive. No run_id → no parent to consult → trust the row (the 30-min
    // sweeper is the only signal available for those).
    const orphaned = r.status === 'running' && !!r.runId && !liveRunIds.has(r.runId);
    const step: NeuroLabStep = {
      seq: r.seq,
      tool: r.tool,
      status: orphaned ? 'error' : r.status,
      inFlight: r.status === 'running' && !orphaned,
      durationMs: r.durationMs,
      elapsedSec: Math.max(0, Math.round((nowMs - r.startedAtMs) / 1000)),
      input: r.input,
      // Withheld upstream by run-steps.ts (§4.2 scrub gap). Carried as null so
      // the UI contract is stable when the real scrub lands.
      output: null,
      // Mirror the sweeper's own wording so the row reads identically before
      // and after run-steps.ts settles it — no visible flip at the boundary.
      error: orphaned ? (r.error ?? ORPHANED_STEP_TEXT) : r.error,
      attempts: r.attempts,
    };
    let lanes = out.get(r.agentId);
    if (!lanes) { lanes = new Map(); out.set(r.agentId, lanes); }
    const key = r.runId ?? '';
    const bucket = lanes.get(key);
    if (!bucket) lanes.set(key, [step]);
    else if (bucket.length < STEPS_PER_LANE) bucket.push(step);
  }
  return out;
}

/**
 * Human label for a traced step.
 *
 * Delegates to `detailFromArgs` rather than re-deriving the preview, because
 * `input_preview` is capped at 240 chars (INPUT_PREVIEW_CAP) and a long arg
 * object therefore arrives truncated MID-JSON. Measured on live data: 37 of 40
 * `Bash` previews exceed the cap, so the unparseable branch is the DOMINANT
 * path, not an edge case.
 *
 * An earlier version handled that branch with `input.replace(/^\{"?/, '')`,
 * which strips the opening `{"` and leaves the key name behind — every long
 * command rendered as `command":"cd /home/...`. `detailFromArgs` already owns
 * the correct behaviour for both branches (`pickFromRaw` extracts the first
 * preferred key's VALUE with an open-ended pattern that tolerates a missing
 * closing quote, then unescapes it), so this must call it rather than keep a
 * second, worse implementation in step shape. Two formatters for one job is
 * how they drift.
 */
function stepLabel(step: NeuroLabStep): { label: string; detail: string | null } {
  if (step.error) return { label: step.tool, detail: clip(step.error) };
  const detail = step.input ? detailFromArgs(parseObj(step.input), step.input) : null;
  return { label: step.tool, detail };
}

/**
 * Metadata for runs that produced events in the window but are no longer live.
 *
 * Without this a finished run's lane renders with origin/session unknown, so a
 * human cannot tell WHICH conversation the lane is — which defeats the point of
 * splitting lanes out. Live runs already carry their own metadata; this fills
 * the rest in one query.
 */
function readRunMeta(
  db: ReturnType<typeof getDb>,
  runIds: string[],
): Map<string, LiveRunRow> {
  const out = new Map<string, LiveRunRow>();
  if (runIds.length === 0) return out;
  const marks = runIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id                  AS runId,
              session_id          AS sessionId,
              origin,
              status,
              initiating_agent_id AS initiatingAgentId,
              CAST((julianday('now') - julianday(started_at)) * 86400 AS INTEGER) AS ageSec
         FROM runs
        WHERE id IN (${marks})`,
    )
    .all(...runIds) as LiveRunRow[];
  for (const r of rows) out.set(r.runId, { ...r, ageSec: Math.max(0, r.ageSec ?? 0) });
  return out;
}

/**
 * Latest attributable activity per agent, plus recent agent-to-agent pairs.
 *
 * @param windowSec how far back to look. Default 15 min — long enough that a
 *   thinking agent does not blink out between tool calls, short enough that
 *   the floor reflects now rather than this morning.
 */
export function getNeuroLabActivity(windowSec = 900): NeuroLabActivityResult {
  const db = getDb();
  const safeWindow = Number.isFinite(windowSec) ? Math.min(Math.max(windowSec, 30), 86400) : 900;
  const cutoff = `-${Math.round(safeWindow)} seconds`;
  const liveRuns = readLiveRuns(db);
  // Steps must know which runs are still alive — a 'running' row under a
  // terminal run is abandoned, not in flight (see readRunSteps orphan guard).
  const stepLanes = readRunSteps(db, safeWindow, new Set(liveRuns.runs.keys()));

  // Pull the whole attributed window, newest first, and classify in JS.
  //
  // The previous version did `MAX(created_at) GROUP BY agent_id` in SQL. That
  // cannot work: the newest row for a just-finished agent is ALWAYS a memory
  // postlude, so SQL handed back bookkeeping and the filter downstream had
  // nothing left to fall back to. Suppression has to happen BEFORE "latest",
  // not after — which means reading the window and picking in code.
  //
  // LIMIT guards against an unbounded read on a 24h window.
  const rows = db
    .prepare(
      `SELECT agent_id AS agentId,
              action,
              summary,
              metadata,
              run_id AS runId,
              created_at AS at,
              CAST((julianday('now') - julianday(created_at)) * 86400 AS INTEGER) AS ageSec
         FROM hive_mind
        WHERE agent_id IS NOT NULL
          AND created_at > datetime('now', ?)
        ORDER BY created_at DESC
        LIMIT 4000`,
    )
    .all(cutoff) as {
      agentId: string; action: string; summary: string; metadata: string | null;
      runId: string | null; at: string; ageSec: number;
    }[];

  const activity: Record<string, NeuroLabActivity> = {};
  const stats = {
    scanned: rows.length, bookkeeping: 0, deduped: 0, kept: 0,
    liveRuns: liveRuns.runs.size, liveAgents: liveRuns.byAgent.size, runOnlyAgents: 0,
    stepOnlyAgents: 0,
    steps: [...stepLanes.values()].reduce((n, m) => n + [...m.values()].reduce((k, b) => k + b.length, 0), 0),
    inFlightSteps: [...stepLanes.values()].reduce((n, m) => n + [...m.values()].reduce((k, b) => k + b.filter((s) => s.inFlight).length, 0), 0),
  };

  /** Per-agent lane buckets, keyed by run id ('' for the unscoped lane). */
  const laneEvents = new Map<string, Map<string, NeuroLabEvent[]>>();

  // Same-second dedup needs to know which (agent, second, tool) slots are
  // claimed by a richer dedicated event. Rows arrive newest-first but the
  // dedicated event is not guaranteed to precede its tool_call within a
  // second, so index the window once up front rather than trusting order.
  const dedicatedSlots = new Set<string>();
  for (const r of rows) {
    const tool = DUP_TOOL_FOR_ACTION[r.action];
    if (tool) dedicatedSlots.add(`${r.agentId}|${r.at}|${tool}`);
  }

  for (const r of rows) {
    if (BOOKKEEPING.has(r.action)) { stats.bookkeeping++; continue; }

    const ev = formatEvent(r.action, r.summary, r.metadata);

    // Drop the tool_call half of a double-logged say event.
    if (r.action === 'tool_call' && dedicatedSlots.has(`${r.agentId}|${r.at}|${ev.label}`)) {
      stats.deduped++;
      continue;
    }

    stats.kept++;
    const entry: NeuroLabEvent = {
      agentId: r.agentId,
      action: r.action,
      kind: ev.kind,
      label: ev.label,
      detail: ev.detail,
      at: r.at,
      ageSec: Math.max(0, r.ageSec ?? 0),
      runId: r.runId,
    };

    // Bucket into its lane. tool_call is 93% run-attributed (590 of 634/day),
    // so the dominant exec stream lands in the right lane; the rest collect in
    // the unscoped lane rather than being dropped or misattributed.
    let lanes = laneEvents.get(r.agentId);
    if (!lanes) { lanes = new Map(); laneEvents.set(r.agentId, lanes); }
    const key = r.runId ?? '';
    const bucket = lanes.get(key);
    if (!bucket) lanes.set(key, [entry]);
    else if (bucket.length < FEED_PER_AGENT) bucket.push(entry);

    const existing = activity[r.agentId];
    if (!existing) {
      // First row for this agent is the newest, so it fixes liveness.
      activity[r.agentId] = {
        ...entry, recent: [entry], lastSeenSec: entry.ageSec,
        working: false, stale: false, lanes: [], liveRunCount: 0, inFlight: null,
      };
      continue;
    }
    if (existing.recent.length < FEED_PER_AGENT) existing.recent.push(entry);

    // Promote the first NON-echo event to the headline. Rows are newest-first,
    // so the entry already sitting there is more recent — we only overwrite it
    // when it is an uninformative outcome echo and this one is not. lastSeenSec
    // is carried over, NOT recomputed: liveness still belongs to the newest row.
    if (ECHO_ACTIONS.has(existing.action) && !ECHO_ACTIONS.has(entry.action)) {
      activity[r.agentId] = {
        ...entry,
        recent: existing.recent,
        lastSeenSec: existing.lastSeenSec,
        working: false, stale: false, lanes: [], liveRunCount: 0, inFlight: null,
      };
    }
  }

  // Fill in metadata for finished runs that still have events in the window,
  // so every lane can say which conversation it belongs to.
  const seenRunIds = new Set<string>();
  for (const lanes of laneEvents.values()) {
    for (const k of lanes.keys()) if (k && !liveRuns.runs.has(k)) seenRunIds.add(k);
  }
  const runMeta = readRunMeta(db, [...seenRunIds].slice(0, 400));
  const runInfo = (id: string) => liveRuns.runs.get(id) ?? runMeta.get(id);

  // ── Lanes + authoritative liveness ────────────────────────────────────────
  //
  // Agents with a live run but NO events must still appear: a run seconds old
  // has zero hive rows, so this is the only way the floor reflects an agent at
  // the moment it starts working rather than once it first logs.
  for (const agentId of liveRuns.byAgent.keys()) {
    if (!activity[agentId]) {
      stats.runOnlyAgents++;
      activity[agentId] = {
        agentId, action: 'run_started', kind: 'think',
        label: 'starting', detail: null,
        at: new Date().toISOString(), ageSec: 0, runId: null,
        recent: [], lastSeenSec: 0,
        working: true, stale: false, lanes: [], liveRunCount: 0, inFlight: null,
      };
    }
  }

  // Agents known ONLY from the step tracer. run_steps is 100% agent-attributed
  // where hive_mind is not, so a step can exist for an agent with no usable
  // hive row and no live run (e.g. its run already ended but a long step is
  // still the most recent truth about it). Without this they vanish from the
  // floor despite having the highest-fidelity evidence of all.
  for (const [agentId, lanes] of stepLanes) {
    if (activity[agentId]) continue;
    // In-flight wins outright; otherwise the most recent step.
    let best: NeuroLabStep | null = null;
    const rank = (s: NeuroLabStep) => (s.inFlight ? 1 : 0);
    for (const bucket of lanes.values()) {
      for (const s of bucket) {
        if (!best) { best = s; continue; }
        if (rank(s) > rank(best)) { best = s; continue; }
        if (rank(s) === rank(best) && s.elapsedSec < best.elapsedSec) best = s;
      }
    }
    if (!best) continue;
    stats.stepOnlyAgents++;
    const lbl = stepLabel(best);
    activity[agentId] = {
      agentId, action: 'tool_call', kind: 'exec',
      label: lbl.label, detail: lbl.detail,
      at: new Date(Date.now() - best.elapsedSec * 1000).toISOString(),
      ageSec: best.elapsedSec, runId: null,
      recent: [], lastSeenSec: best.elapsedSec,
      working: false, stale: false, lanes: [], liveRunCount: 0, inFlight: null,
    };
  }

  for (const [agentId, act] of Object.entries(activity)) {
    const liveIds = liveRuns.byAgent.get(agentId) ?? [];
    const buckets = laneEvents.get(agentId) ?? new Map<string, NeuroLabEvent[]>();
    const stepBuckets = stepLanes.get(agentId) ?? new Map<string, NeuroLabStep[]>();

    // Every lane we know of: live runs (even with no events), any run that
    // produced events in the window, and any run that produced a TRACED STEP.
    // The last source matters on its own: a step is 100% agent-attributed
    // where the hive row may not be, so a lane can be visible in the tracer
    // and invisible in the event feed.
    const keys = new Set<string>([...liveIds, ...buckets.keys(), ...stepBuckets.keys()]);

    // Attach unscoped events to the single live run when there is exactly one.
    // With two or more, guessing would file work under the wrong conversation —
    // a wrong attribution is worse than an honest unscoped lane.
    const unscoped = buckets.get('') ?? [];
    const soleLive = liveIds.length === 1 ? liveIds[0] : null;
    if (soleLive && unscoped.length) {
      const merged = [...(buckets.get(soleLive) ?? []), ...unscoped]
        .sort((a, b) => a.ageSec - b.ageSec)
        .slice(0, FEED_PER_AGENT);
      buckets.set(soleLive, merged);
      keys.delete('');
    }
    // Same merge for unscoped STEPS — 7% of steps carry no run_id, and the
    // single-live-run rule is the same one: attach when unambiguous, keep an
    // honest unscoped lane when not.
    const unscopedSteps = stepBuckets.get('') ?? [];
    if (soleLive && unscopedSteps.length) {
      const merged = [...(stepBuckets.get(soleLive) ?? []), ...unscopedSteps]
        .sort((a, b) => a.elapsedSec - b.elapsedSec)
        .slice(0, STEPS_PER_LANE);
      stepBuckets.set(soleLive, merged);
      keys.delete('');
    }

    const lanes: NeuroLabLane[] = [...keys].map((key) => {
      const run = key ? runInfo(key) : undefined;
      const recent = (buckets.get(key) ?? []).slice(0, FEED_PER_AGENT);
      const steps = (stepBuckets.get(key) ?? []).slice(0, STEPS_PER_LANE);
      const inFlight = steps.find((s) => s.inFlight) ?? null;

      // Headline precedence, strongest evidence first:
      //
      //   1. An IN-FLIGHT step. A tool mid-execution is not "what this lane
      //      last did", it is what the lane IS doing — and it is the only
      //      source that stays truthful through a 919s call that logs nothing.
      //      This is what replaces the "run is live and has not logged a step
      //      yet" dead bubble with the actual command.
      //   2. A real hive event (echoes skipped), which carries say/think
      //      activity the tracer structurally cannot see.
      //   3. The newest SETTLED step — reached when the hive row for this work
      //      was truncated past usefulness or carried no run_id.
      //   4. Whatever event is left, echo included.
      let headline: NeuroLabEvent | null =
        recent.find((e) => !ECHO_ACTIONS.has(e.action)) ?? null;
      if (inFlight) {
        const lbl = stepLabel(inFlight);
        headline = {
          agentId, action: 'tool_running', kind: 'exec',
          label: lbl.label, detail: lbl.detail,
          at: new Date(Date.now() - inFlight.elapsedSec * 1000).toISOString(),
          ageSec: inFlight.elapsedSec, runId: key || null,
        };
      } else if (!headline && steps.length) {
        const s = steps[0];
        const lbl = stepLabel(s);
        headline = {
          agentId, action: 'tool_call', kind: 'exec',
          label: lbl.label, detail: lbl.detail,
          at: new Date(Date.now() - s.elapsedSec * 1000).toISOString(),
          ageSec: s.elapsedSec, runId: key || null,
        };
      } else if (!headline) {
        headline = recent[0] ?? null;
      }

      return {
        runId: key || null,
        origin: run?.origin ?? null,
        sessionId: run?.sessionId ?? null,
        status: run?.status ?? null,
        live: !!run && LIVE_RUN_STATUS.has(run.status),
        ageSec: run?.ageSec ?? null,
        headline,
        recent,
        steps,
        inFlight,
      };
    });

    // Sort precedence: a lane with a tool IN FLIGHT outranks even a live lane
    // that is merely open, because that is the one actually executing right
    // now. Then live runs, then most recent activity.
    lanes.sort((a, b) => {
      const fa = a.inFlight ? 1 : 0, fb = b.inFlight ? 1 : 0;
      if (fa !== fb) return fb - fa;
      if (a.live !== b.live) return a.live ? -1 : 1;
      return (a.headline?.ageSec ?? 1e9) - (b.headline?.ageSec ?? 1e9);
    });

    act.lanes = lanes;
    act.liveRunCount = lanes.filter((l) => l.live).length;
    act.inFlight = lanes.find((l) => l.inFlight)?.inFlight ?? null;

    // The desk headline MUST come from the live-first lane, not from the raw
    // newest-row scan above. That scan predates lanes and knows nothing about
    // run status, so for an agent with a live run AND a finished one it can
    // surface the DEAD run's last action — measured in production: a dropped
    // lane 2454s old won the desk while a running lane sat at 215s. A stale
    // action presented as current is exactly what "stuck" looks like.
    //
    // Only the display fields move. lastSeenSec is liveness and still belongs
    // to the newest row (see the echo-promotion note above): adopting a lane
    // headline that was promoted backwards past an echo would otherwise age
    // liveness artificially and flip a busy agent to idle.
    const lead = lanes.find((l) => l.headline)?.headline ?? null;
    if (lead) {
      act.action = lead.action;
      act.kind = lead.kind;
      act.label = lead.label;
      act.detail = lead.detail;
      act.at = lead.at;
      act.ageSec = lead.ageSec;
      act.runId = lead.runId;
    }

    // THREE-WAY UNION, not replacement — see NeuroLabActivity.working.
    //
    // `inFlight` is the third and strongest member, and it closes the last
    // "stuck" gap. The other two can BOTH be wrong at once on a long call:
    // a 919s ssh_run logs no hive row for 15 minutes (so recency goes stale)
    // and if its parent run was already reaped or the step carried no run_id
    // (7% do not) there is no live run either. A row sitting at
    // status='running' is unambiguous — a tool cannot be mid-execution for an
    // idle agent.
    //
    // NOTE the deliberate asymmetry: inFlight feeds `working`/`stale` but
    // never `lastSeenSec`. An in-flight step's elapsed time is LARGE by
    // definition on exactly the calls that matter, so folding it into the
    // liveness clock would re-create the false-idle bug it exists to fix.
    act.working = !!act.inFlight || act.liveRunCount > 0 || act.lastSeenSec <= NEUROLAB_ACTIVE_SEC;
    act.stale = !act.inFlight && act.liveRunCount === 0 && act.lastSeenSec > NEUROLAB_ACTIVE_SEC;
  }

  // Agent-to-agent conversations drive co-location: the only honest reason to
  // put two agents in the same place. Rare by design, so a short list is the
  // whole truth, not a sample.
  const pairRows = db
    .prepare(
      `SELECT id, from_agent_id AS fromId, to_agent_id AS toId,
              from_name AS fromName, to_name AS toName,
              created_at AS at, status, content, response,
              CAST((julianday('now') - julianday(created_at)) * 86400 AS INTEGER) AS ageSec
         FROM agent_messages
        WHERE created_at > datetime('now', ?)
          AND from_agent_id IS NOT NULL
          AND to_agent_id IS NOT NULL
          AND from_agent_id != to_agent_id
        ORDER BY created_at DESC
        LIMIT 40`,
    )
    .all(cutoff) as (Omit<NeuroLabPair, 'content' | 'response' | 'error' | 'ageSec'> & {
      content: string | null; response: string | null; ageSec: number | null;
    })[];

  // Redact before clipping, never after: clipping first can sever a secret
  // mid-token so no pattern matches the surviving half, which is a redactor
  // that silently stops working on exactly the long inputs that need it.
  //
  // This text is agent-authored prose stored raw (createAgentMessage does not
  // redact), and the SAME text is already pattern-redacted when it reaches a
  // feed as a `message_agent` tool_call preview via redactTracePreview. Serving
  // it unredacted here would make one path scrub and the other not.
  const pairs: NeuroLabPair[] = pairRows.map((r) => {
    // `response` is a shared column: a reply on 'responded', an infrastructure
    // error on 'failed'. Routing it by status HERE rather than in the client
    // means a renderer cannot accidentally style "429 (rate limit)" as speech.
    const text = r.response ? clip(redactSecretShapes(r.response), PAIR_MSG_MAX) : null;
    return {
      ...r,
      ageSec: Math.max(0, r.ageSec ?? 0),
      content: clip(redactSecretShapes(r.content ?? ''), PAIR_MSG_MAX),
      response: r.status === 'responded' ? text : null,
      error: r.status === 'failed' ? text : null,
    };
  });

  return {
    now: new Date().toISOString(),
    windowSec: safeWindow,
    activeSec: NEUROLAB_ACTIVE_SEC,
    activity,
    pairs,
    stats,
  };
}

/** Back-compat alias: the old name for what is now formatEvent. */
export function formatSummary(action: string, summary: string): { label: string; detail: string | null } {
  const { label, detail } = formatEvent(action, summary, null);
  return { label, detail };
}

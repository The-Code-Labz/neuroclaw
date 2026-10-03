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

/** Max characters of argument detail rendered into a bubble. */
const DETAIL_MAX = 72;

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
}

export interface NeuroLabPair {
  fromId: string;
  toId: string;
  fromName: string;
  toName: string;
  at: string;
  status: string;
}

export interface NeuroLabActivityResult {
  now: string;
  windowSec: number;
  /** Keyed by agent id. Agents with no recent activity are simply absent. */
  activity: Record<string, NeuroLabActivity>;
  /** Agent-to-agent conversations in the window, newest first. */
  pairs: NeuroLabPair[];
  /** Diagnostics: how many rows were read and how many were suppressed. */
  stats: { scanned: number; bookkeeping: number; deduped: number; kept: number };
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
      at: string; ageSec: number;
    }[];

  const activity: Record<string, NeuroLabActivity> = {};
  const stats = { scanned: rows.length, bookkeeping: 0, deduped: 0, kept: 0 };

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
    };

    const existing = activity[r.agentId];
    if (!existing) {
      // First row for this agent is the newest, so it fixes liveness.
      activity[r.agentId] = { ...entry, recent: [entry], lastSeenSec: entry.ageSec };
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
      };
    }
  }

  // Agent-to-agent conversations drive co-location: the only honest reason to
  // put two agents in the same place. Rare by design, so a short list is the
  // whole truth, not a sample.
  const pairs = db
    .prepare(
      `SELECT from_agent_id AS fromId, to_agent_id AS toId,
              from_name AS fromName, to_name AS toName,
              created_at AS at, status
         FROM agent_messages
        WHERE created_at > datetime('now', ?)
          AND from_agent_id IS NOT NULL
          AND to_agent_id IS NOT NULL
          AND from_agent_id != to_agent_id
        ORDER BY created_at DESC
        LIMIT 40`,
    )
    .all(cutoff) as NeuroLabPair[];

  return { now: new Date().toISOString(), windowSec: safeWindow, activity, pairs, stats };
}

/** Back-compat alias: the old name for what is now formatEvent. */
export function formatSummary(action: string, summary: string): { label: string; detail: string | null } {
  const { label, detail } = formatEvent(action, summary, null);
  return { label, detail };
}

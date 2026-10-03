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
 * everyone to Command" rule. mcp_probe_ok is 2666 of 3752 events/day (71%)
 * with ZERO agent attribution, so the floor was being choreographed by health
 * checks.
 *
 * This module serves the slice that is actually attributable: 568 tool_calls
 * a day at 100% agent attribution, plus ssh_invocation, web_search,
 * skill_authored and the memory/archivist extractions. Roughly 750 genuinely
 * attributed events a day.
 *
 * DESIGN
 *
 * - Attribution is the filter. `agent_id IS NOT NULL` already excludes every
 *   probe/job event (all 0% attributed), but NOISE_ACTIONS also denylists
 *   them explicitly so that attributing probes later cannot silently flood
 *   the floor again.
 *
 * - One row per agent — the most recent. The floor shows what an agent is
 *   doing NOW, not a feed.
 *
 * - Summaries are formatted, never echoed raw. `summary` is
 *   `toolname {json args}`; raw args are long, contain newlines, and are the
 *   wrong shape for a bubble. We take the tool name plus one short hint and
 *   hard-truncate. A credential scan over 1170 pattern hits in this column
 *   found only false positives ("task-", "disk-") — broker scrubbing holds —
 *   but truncation keeps the blast radius small regardless.
 */

import { getDb } from '../db';

/** Max characters of argument detail rendered into a bubble. */
const DETAIL_MAX = 72;

/**
 * Actions that exist in volume but describe the SYSTEM, not an agent.
 * Denylisted explicitly rather than relying on their current 0% attribution.
 */
const NOISE_ACTIONS = new Set([
  'mcp_probe_ok',
  'mcp_probe_fail',
  'job_claimed',
  'job_done',
  'jobs_swept',
  'heartbeat',
]);

export interface NeuroLabActivity {
  agentId: string;
  /** Raw hive action, e.g. 'tool_call'. */
  action: string;
  /** Short human label for the bubble headline, e.g. 'ssh_run'. */
  label: string;
  /** One line of context, already truncated. Null when there is nothing useful. */
  detail: string | null;
  at: string;
  ageSec: number;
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
}

/** Collapse whitespace and clip. Bubbles are one line. */
function clip(s: string, max = DETAIL_MAX): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Turn a hive summary into {label, detail}.
 *
 * tool_call summaries look like `ssh_run {"machine":"netbird","command":"..."}`.
 * We prefer a short identifying field over the raw blob, falling back to the
 * blob only when nothing recognisable is present.
 */
export function formatSummary(action: string, summary: string): { label: string; detail: string | null } {
  const raw = (summary ?? '').trim();
  if (!raw) return { label: action, detail: null };

  // Split `name {json...}` / `name rest...`
  const brace = raw.indexOf('{');
  const head = (brace > 0 ? raw.slice(0, brace) : raw).trim();
  const tail = brace > 0 ? raw.slice(brace) : '';

  const label = head || action;

  if (!tail) return { label, detail: null };

  let args: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(tail);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    // Truncated or non-JSON tail — fall through to the raw clip below.
  }

  const pick = (key: string): string | null => {
    if (args) {
      const v = args[key];
      return typeof v === 'string' && v.trim() ? v : null;
    }
    // Truncated JSON: 76% of stored tool_call summaries are clipped mid-object
    // (434 of 571 in a representative day), so JSON.parse failing is the
    // COMMON path, not an edge case. Pull the field out textually instead of
    // dumping raw braces into a bubble.
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(tail);
    if (!m) return null;
    try {
      // The captured run may itself be cut off, so close it before unescaping.
      return JSON.parse(`"${m[1]}"`) as string;
    } catch {
      return m[1] || null;
    }
  };

  // Ordered by how much a human reading a bubble actually learns from it.
  const PREFERRED = [
    'command', 'query', 'question', 'prompt', 'title', 'name',
    'machine', 'path', 'file_path', 'url', 'skill_name', 'to', 'message',
  ];
  for (const key of PREFERRED) {
    const v = pick(key);
    if (v && v.trim()) {
      // `machine` is a qualifier, not an action — prefix it so "netbird"
      // reads as a target rather than a mystery word.
      return { label, detail: clip(key === 'machine' ? `@${v}` : v) };
    }
  }

  if (args) {
    const firstString = Object.entries(args).find(([, v]) => typeof v === 'string' && v.trim());
    if (firstString) return { label, detail: clip(String(firstString[1])) };
    const keys = Object.keys(args);
    return { label, detail: keys.length ? clip(keys.join(', ')) : null };
  }

  // Unparseable AND no recognised field: show the argument KEYS rather than a
  // wall of JSON. A bubble reading `{"foo":"...` teaches nobody anything.
  const keys = [...tail.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"\s*:/g)].map((m) => m[1]);
  return { label, detail: keys.length ? clip([...new Set(keys)].join(', ')) : null };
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

  // One row per agent: the newest non-noise, attributed event in the window.
  const rows = db
    .prepare(
      `SELECT h.agent_id AS agentId,
              h.action   AS action,
              h.summary  AS summary,
              h.created_at AS at,
              CAST((julianday('now') - julianday(h.created_at)) * 86400 AS INTEGER) AS ageSec
         FROM hive_mind h
         JOIN (
           SELECT agent_id, MAX(created_at) AS mx
             FROM hive_mind
            WHERE agent_id IS NOT NULL
              AND created_at > datetime('now', ?)
            GROUP BY agent_id
         ) latest
           ON latest.agent_id = h.agent_id AND latest.mx = h.created_at
        WHERE h.agent_id IS NOT NULL
          AND h.created_at > datetime('now', ?)`,
    )
    .all(cutoff, cutoff) as { agentId: string; action: string; summary: string; at: string; ageSec: number }[];

  const activity: Record<string, NeuroLabActivity> = {};
  for (const r of rows) {
    if (NOISE_ACTIONS.has(r.action)) continue;
    // The MAX(created_at) join can return two rows when an agent logged twice
    // in the same second. Keep the first; they are the same instant anyway.
    if (activity[r.agentId]) continue;
    const { label, detail } = formatSummary(r.action, r.summary);
    activity[r.agentId] = {
      agentId: r.agentId,
      action: r.action,
      label,
      detail,
      at: r.at,
      ageSec: Math.max(0, r.ageSec ?? 0),
    };
  }

  // Agent-to-agent conversations drive co-location: the only honest reason to
  // put two agents in the same place. Rare by design (8 in the last day), so
  // a short list is the whole truth, not a sample.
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

  return {
    now: new Date().toISOString(),
    windowSec: safeWindow,
    activity,
    pairs,
  };
}

// Dream Cycle (v1.6) — nightly memory consolidation / "washing system".
//
// Pipeline:
//   1. Gather: sessions / messages / memory_index / tasks / agent_messages
//      from the last DREAM_LOOKBACK_HOURS.
//   2. Per-session LLM analysis → { decisions, patterns, procedures, insights }.
//   3. Memory transformation: episodic → semantic when recurring; episodic →
//      procedural when recurring 3+ times; bump salience for recurring concepts.
//   4. Semantic dedupe: token Jaccard on title+summary; merge instead of discard.
//   5. Prune: low-importance, non-recurring, stale, local-only rows.
//   6. Next-day plan LLM call from aggregated outputs.
//   7. Vault writes are inline via writeVaultNoteTool (subject to per-session and
//      per-hour caps — over-cap rows stay in SQLite).
//   8. Hive Mind logs at every meaningful step.
//
// Entry points:
//   - runDreamCycle()           manual trigger; called by POST /api/dream/run.
//   - startDreamScheduler()     called from dashboard server boot. No-op if
//                               DREAM_ENABLED=false. Schedules at DREAM_RUN_TIME.
//
// Cleanly degrades to SQLite-only when MCP_ENABLED is false (writeVaultNoteTool
// already handles that case — vault mirror is skipped, local index still works).

import { config } from '../config';
import { getDb, enqueueJob } from '../db';
import { logger } from '../utils/logger';
import { archiveForDelete } from './memory-archive';
import { logHive } from '../system/hive-mind';
import { bgChatCompletion } from '../agent/openai-client';
import {
  indexMemory, listMemoryIndex, type MemoryIndexRow,
} from './memory-service';
import { getMemoryStore } from './memory-store';
import { writeVaultNoteTool } from './memory-tools';
import { initialSalience, clamp01, decayClassFor } from './memory-scorer';
import * as SkillForge from '../system/skill-forge';
import { incrementMetric } from '../system/metrics';
import { parseLlmJson } from '../utils/json-repair';
// Reused rather than re-derived: `classifyTruncation` encodes production
// evidence about which finish/token shapes mean WHICH fault, and a second copy
// here would drift from that evidence the first time either is tuned.
import { describeCompletion, classifyTruncation } from './memory-extractor';

// ── Types ────────────────────────────────────────────────────────────────────

export interface DreamCycleResult {
  ok:          boolean;
  startedAt:   string;
  completedAt: string;
  durationMs:  number;
  scope: {
    /** Sessions that actually cost an LLM call this run. */
    sessionsAnalyzed: number;
    /** Selected by the lookback window but skipped — no new content, or the
     *  call failed. The gap between this and sessionsAnalyzed is the waste the
     *  idempotency watermark removes. */
    sessionsSkipped:  number;
    /** New messages actually sent to the model (excludes context re-sends). */
    newMessagesRead:  number;
    messagesScanned:  number;
    memoriesScanned:  number;
    tasksScanned:     number;
    commsScanned:     number;
  };
  output: {
    decisionsExtracted: number;
    patternsDetected:   number;
    proceduresCreated:  number;
    insightsCreated:    number;
    plansCreated:       number;
    memoriesPromoted:   number;
    memoriesMerged:     number;
    memoriesPruned:     number;
  };
  vaultPaths: {
    procedures: string[];
    insights:   string[];
    log:        string | null;
    plan:       string | null;
  };
  errors: string[];
}

interface SessionRow { id: string; title: string | null; created_at: string }
export interface MessageRow { id: string; session_id: string; role: string; content: string; agent_id: string | null; created_at: string }
interface AnalysisOut {
  decisions:  string[];
  patterns:   string[];
  procedures: { title: string; body: string; tags?: string[] }[];
  insights:   { title: string; body: string; tags?: string[] }[];
}

const SAFE_DEFAULT_ANALYSIS: AnalysisOut = { decisions: [], patterns: [], procedures: [], insights: [] };

// ── Step 1: gather ──────────────────────────────────────────────────────────

interface GatherBundle {
  sessions: SessionRow[];
  messagesBySession: Map<string, MessageRow[]>;
  watermarks: Map<string, Watermark>;
  memories: MemoryIndexRow[];
  tasks: { id: string; title: string; status: string; agent_id: string | null; created_at: string }[];
  comms: { from_name: string; to_name: string; content: string; response: string | null; created_at: string }[];
}

// ── Per-session idempotency watermark ───────────────────────────────────────
//
// The cycle selects sessions by recency, so a session you keep using is
// re-selected EVERY night. Without a watermark its entire transcript is re-sent
// to the LLM each time, meaning a long-lived session's nightly cost grows with
// its total length rather than with what actually changed. The watermark marks
// how far analysis has already read, so each run only pays for new turns.
//
// It is advanced ONLY after a successful analysis. A failed or skipped session
// keeps its old watermark and is retried in full on the next run — never
// silently dropped.

export interface Watermark {
  last_message_id:        string | null;
  last_message_at:        string | null;
  analyzed_message_count: number;
  runs:                   number;
}

/** Messages already covered by the watermark that we resend purely as context,
 *  so the model can interpret a short new exchange that refers back. */
export const CONTEXT_TAIL_MESSAGES = 4;
/** Below this many NEW messages a session is not worth an LLM call at all. */
export const MIN_NEW_MESSAGES = 2;

function readWatermarks(sessionIds: string[]): Map<string, Watermark> {
  const out = new Map<string, Watermark>();
  if (sessionIds.length === 0) return out;
  const db = getDb();
  const placeholders = sessionIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT session_id, last_message_id, last_message_at, analyzed_message_count, runs
    FROM dream_session_analysis
    WHERE session_id IN (${placeholders})
  `).all(...sessionIds) as (Watermark & { session_id: string })[];
  for (const r of rows) {
    out.set(r.session_id, {
      last_message_id:        r.last_message_id,
      last_message_at:        r.last_message_at,
      analyzed_message_count: r.analyzed_message_count ?? 0,
      runs:                   r.runs ?? 0,
    });
  }
  return out;
}

function advanceWatermark(sessionId: string, last: MessageRow & { id?: string }, totalAnalyzed: number): void {
  try {
    getDb().prepare(`
      INSERT INTO dream_session_analysis
        (session_id, last_message_id, last_message_at, analyzed_message_count, runs, last_analyzed_at)
      VALUES (?, ?, ?, ?, 1, strftime('%Y-%m-%dT%H:%M:%SZ','now'))
      ON CONFLICT(session_id) DO UPDATE SET
        last_message_id        = excluded.last_message_id,
        last_message_at        = excluded.last_message_at,
        analyzed_message_count = excluded.analyzed_message_count,
        runs                   = dream_session_analysis.runs + 1,
        last_analyzed_at       = excluded.last_analyzed_at
    `).run(sessionId, last.id ?? null, last.created_at ?? null, totalAnalyzed);
  } catch (err) {
    // Non-fatal: worst case this session is re-analyzed next run (today's
    // behaviour). Never let bookkeeping fail the cycle.
    logger.warn('dream-cycle: failed to advance watermark', { sessionId, error: (err as Error).message });
  }
}

export interface MessageSlice {
  fresh:   MessageRow[];   // never-analyzed messages — the reason to spend a call
  context: MessageRow[];   // already-analyzed tail, resent for interpretability
}

/** Split a session's messages into already-seen context and genuinely new turns. */
export function sliceNewMessages(msgs: MessageRow[], wm: Watermark | undefined): MessageSlice {
  if (!wm || (!wm.last_message_id && !wm.last_message_at)) {
    return { fresh: msgs, context: [] };   // first ever analysis of this session
  }
  // Prefer exact id position — immune to same-second created_at collisions.
  let cut = wm.last_message_id ? msgs.findIndex(m => m.id === wm.last_message_id) : -1;
  if (cut === -1 && wm.last_message_at) {
    // Watermark message was pruned/deleted. Fall back to the timestamp; `>` may
    // drop a message sharing the boundary second, which is an acceptable loss
    // versus re-sending the whole transcript.
    cut = -1;
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].created_at <= wm.last_message_at) cut = i; else break;
    }
  }
  if (cut === -1) return { fresh: msgs, context: [] };   // nothing recognisable — re-read in full
  return {
    fresh:   msgs.slice(cut + 1),
    context: msgs.slice(Math.max(0, cut + 1 - CONTEXT_TAIL_MESSAGES), cut + 1),
  };
}

function gather(lookbackHours: number): GatherBundle {
  const db = getDb();
  const safeLookback = Number.isFinite(lookbackHours) ? Math.max(1, Math.floor(lookbackHours)) : 24;
  const cutoff = `datetime('now', '-${safeLookback} hours')`;

  const sessions = db.prepare(`
    SELECT id, title, created_at FROM sessions
    WHERE updated_at > ${cutoff} OR created_at > ${cutoff}
    ORDER BY updated_at DESC
  `).all() as SessionRow[];

  const messagesBySession = new Map<string, MessageRow[]>();
  if (sessions.length > 0) {
    const placeholders = sessions.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, session_id, role, content, agent_id, created_at
      FROM messages
      WHERE session_id IN (${placeholders})
      ORDER BY created_at ASC, rowid ASC
    `).all(...sessions.map(s => s.id)) as MessageRow[];
    for (const r of rows) {
      const arr = messagesBySession.get(r.session_id) ?? [];
      arr.push(r);
      messagesBySession.set(r.session_id, arr);
    }
  }

  const memories = db.prepare(`
    SELECT * FROM memory_index
    WHERE created_at > ${cutoff} OR last_accessed > ${cutoff}
    ORDER BY created_at DESC
  `).all() as MemoryIndexRow[];

  const tasks = db.prepare(`
    SELECT id, title, status, agent_id, created_at FROM tasks
    WHERE created_at > ${cutoff} OR updated_at > ${cutoff}
    ORDER BY created_at DESC
  `).all() as GatherBundle['tasks'];

  const comms = db.prepare(`
    SELECT from_name, to_name, content, response, created_at FROM agent_messages
    WHERE created_at > ${cutoff}
    ORDER BY created_at DESC
  `).all() as GatherBundle['comms'];

  const watermarks = readWatermarks(sessions.map(s => s.id));

  return { sessions, messagesBySession, watermarks, memories, tasks, comms };
}

// ── Step 2: per-session LLM analysis ────────────────────────────────────────

const ANALYSIS_SYSTEM = `You are the nightly memory consolidator for an AI agent system.

Read a single chat session's transcript and extract:
- decisions      = explicit choices the user or agents made (arrays of short strings)
- patterns       = recurring problems / themes / behaviors (arrays of short strings)
- procedures     = step-by-step how-tos worth saving as reusable rules (each is { title, body, tags? })
- insights       = meta-observations / heuristics worth saving (each is { title, body, tags? })

Be selective. Drop noise. If the session was just chitchat or had no durable value, return empty arrays for everything.

Output ONE JSON object exactly matching:
{
  "decisions": [string],
  "patterns": [string],
  "procedures": [{ "title": string, "body": string, "tags": [string] }],
  "insights":   [{ "title": string, "body": string, "tags": [string] }]
}

Respond with ONLY the JSON. No prose, no code fences.`;

const TRANSCRIPT_BUDGET_CHARS = 64000;
/** Output ceiling for one session analysis. Named so the truncation log can
 *  report the budget alongside the tokens actually spent — a truncation is only
 *  meaningful relative to the cap it hit.
 *
 *  RAISED 4000 -> 8000 on 2026-10-03. This caller rides MiniMax-M3, a REASONING
 *  model that draws thinking tokens from this same budget. At 4000 the first 48h
 *  on MiniMax lost 2 of 65 analyses outright — worst case `reasoningTokens 4000 /
 *  maxTokens 4000, rawLength 0`, i.e. thinking consumed 100% of the budget and the
 *  body was never emitted. A `length` finish on a reasoning model is therefore not
 *  the salvageable truncation it was on gemini-flash-lite.
 *
 *  Sized from measurement, not a guess: at an 11.4k-token transcript the model spent
 *  1108 reasoning + 2152 content = 3260, while the 16.2k-token failure needed >4000
 *  for reasoning ALONE. 8000 covers both with headroom.
 *
 *  Deliberately NOT fixed with `suppressReasoning` (the extractor's fix): suppressing
 *  thinking measurably cuts analytical YIELD — 11 findings -> 8 on the same 11.4k
 *  transcript. For a caller whose entire job is to find as much as it can, trading
 *  findings for budget safety is the wrong trade. Volume makes this cheap: ~33 calls
 *  a day on a flat-fee subscription. */
const ANALYSIS_MAX_TOKENS = 8000;

function renderMessage(m: MessageRow): string {
  return `[${m.role}${m.agent_id ? ' · ' + m.agent_id.slice(0, 8) : ''}] ${m.content}`;
}

interface AnalysisResult {
  analysis: AnalysisOut;
  /** True only when the LLM returned a parseable answer. Gates the watermark. */
  ok:       boolean;
  /** The NEW messages actually included in the prompt — the watermark advances
   *  to the last of these, never past content the model never saw. */
  covered:  MessageRow[];
}

const SKIPPED: AnalysisResult = { analysis: SAFE_DEFAULT_ANALYSIS, ok: false, covered: [] };

async function analyzeSession(session: SessionRow, slice: MessageSlice): Promise<AnalysisResult> {
  const contextRendered = slice.context.map(renderMessage);
  let budget = TRANSCRIPT_BUDGET_CHARS - contextRendered.join('\n\n').length;

  // Fit as many NEW messages as the budget allows. An over-long batch spills
  // into the next run rather than being silently dropped. The first message is
  // always admitted (truncated if huge) so a single oversized message can never
  // stall the session forever.
  const covered:        MessageRow[] = [];
  const freshRendered:  string[]     = [];
  for (const m of slice.fresh) {
    const rendered = renderMessage(m);
    if (covered.length > 0 && budget - (rendered.length + 2) < 0) break;
    budget -= rendered.length + 2;
    covered.push(m);
    freshRendered.push(rendered.slice(0, TRANSCRIPT_BUDGET_CHARS));
  }

  if (covered.length < MIN_NEW_MESSAGES) return SKIPPED;

  const transcript = (contextRendered.length > 0
    ? ['--- earlier turns, already analyzed — context only ---', ...contextRendered,
       '--- new since last analysis — extract from here ---', ...freshRendered]
    : freshRendered
  ).join('\n\n').slice(0, TRANSCRIPT_BUDGET_CHARS);

  const model = config.dream.model ?? config.background.model ?? config.voidai.model;
  const localModel = config.dream.localModel;
  try {
    const resp = await bgChatCompletion({
      model,
      max_tokens:      ANALYSIS_MAX_TOKENS,
      temperature:     0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: ANALYSIS_SYSTEM },
        { role: 'user',   content: `Session: ${session.title ?? session.id}\n\n${transcript}` },
      ],
    }, {
      // MiniMax-M3 primary (flat-fee subscription), OpenRouter gemini on failure
      // or quota cooldown. `openrouterModel` is still pinned so the FALLBACK is
      // explicit about which gemini it lands on rather than inheriting a default
      // that could drift underneath a nightly job nobody watches.
      preferMinimax: true, fallbackToGemini: true,
      openrouterModel: config.background.geminiModel, label: 'dream:analyze',
      // Local lane when DREAM_LOCAL_MODEL is set; unset = byte-identical to the
      // remote-only call above. The minimax opts stay set DELIBERATELY: that is
      // what `fallbackToRemote` degrades onto, so a local-lane outage lands on
      // the flat-fee subscription rather than on metered OpenRouter.
      preferLocal: !!localModel, localModel, fallbackToRemote: !!localModel,
      localFrequencyPenalty: config.dream.localFrequencyPenalty,
    });
    const raw = resp.choices[0]?.message?.content ?? '';
    // `transport` is the lane requested; `servedModel` reveals who answered. It
    // was hardcoded 'minimax', which becomes a LIE the moment a local lane
    // exists. This whole object is spread into the `dream_cycle.analysis.*`
    // metrics and the warn log below, so a hardcoded label files every
    // local-lane failure under minimax — and the local/remote split is exactly
    // what anyone evaluating this lane would query. (It does NOT change
    // classifyTruncation's verdict: that reads `transport` only to detect
    // 'antigravity-stream'. Observability, not misclassification.)
    const respMeta = { transport: localModel ? 'litellm' : 'minimax',
                       ...describeCompletion(resp, ANALYSIS_MAX_TOKENS) };

    // Was a bare `JSON.parse(raw)`. Truncated output ("Unterminated string in
    // JSON at position N") threw, and the catch below discarded the entire
    // analysis — ~14% of sessions nightly.
    const parsedJson = parseLlmJson(raw);
    if (!parsedJson) {
      const cause = classifyTruncation(respMeta);
      logger.warn('dream-cycle: session analysis unparseable', {
        sessionId: session.id, cause,
        rawLength: raw.length, rawTail: raw.slice(-120), ...respMeta,
      });
      incrementMetric('dream_cycle.analysis.unparseable', { cause, ...respMeta });
      return SKIPPED;
    }

    const parsed = parsedJson.value as Partial<AnalysisOut>;
    const analysis = {
      decisions:  Array.isArray(parsed.decisions)  ? parsed.decisions.slice(0, 20).map(String)  : [],
      patterns:   Array.isArray(parsed.patterns)   ? parsed.patterns.slice(0, 20).map(String)   : [],
      procedures: Array.isArray(parsed.procedures) ? parsed.procedures.slice(0, 10).filter(p => p && typeof p === 'object').map(p => ({ title: String(p.title ?? '').slice(0, 120), body: String(p.body ?? '').slice(0, 4000), tags: Array.isArray(p.tags) ? p.tags.slice(0, 6).map(String) : [] })).filter(p => p.title && p.body) : [],
      insights:   Array.isArray(parsed.insights)   ? parsed.insights.slice(0, 10).filter(p => p && typeof p === 'object').map(p => ({ title: String(p.title ?? '').slice(0, 120), body: String(p.body ?? '').slice(0, 4000), tags: Array.isArray(p.tags) ? p.tags.slice(0, 6).map(String) : [] })).filter(p => p.title && p.body) : [],
    };

    if (parsedJson.mode !== 'clean') {
      const cause     = classifyTruncation(respMeta);
      const recovered = analysis.decisions.length + analysis.patterns.length
                      + analysis.procedures.length + analysis.insights.length;

      // Nothing survived the cut. Advancing the watermark here would mark the
      // session analyzed while extracting zero findings — strictly worse than
      // the retry it replaces — so fall back to the pre-existing behaviour.
      if (recovered === 0) {
        logger.warn('dream-cycle: session analysis recovered nothing usable', {
          sessionId: session.id, mode: parsedJson.mode, cause,
          droppedChars: parsedJson.droppedChars, rawLength: raw.length, ...respMeta,
        });
        incrementMetric('dream_cycle.analysis.recovered_empty', { cause, ...respMeta });
        return SKIPPED;
      }

      // Advancing the watermark on a PARTIAL result is deliberate, and is the
      // point of the fix. The watermark's contract is "never past content the
      // model never saw" — and the model DID see every covered message; it ran
      // out of room to write its findings down. What is lost is part of the
      // OUTPUT, not unread INPUT.
      //
      // Holding it back instead re-sends the same transcript every night and
      // re-truncates at the same place. Measured over 7 days of logs that retry
      // never once succeeded (one session failed 5x, one 4x, three 3x), and
      // because the unanalyzed backlog keeps growing it gets *less* likely to.
      logger.warn('dream-cycle: session analysis recovered from truncation', {
        sessionId: session.id, mode: parsedJson.mode, cause,
        droppedChars: parsedJson.droppedChars, recovered, ...respMeta,
      });
      incrementMetric('dream_cycle.analysis.recovered', { cause, ...respMeta });
    }

    return { ok: true, covered, analysis };
  } catch (err) {
    // Now reached only when the CALL itself throws — parse failures are handled
    // above with their own diagnostics. ok:false still holds the watermark so
    // the session is retried in full: a failed call must never look like
    // "analyzed, nothing found".
    logger.warn('dream-cycle: session analysis call failed', { sessionId: session.id, error: (err as Error).message });
    return SKIPPED;
  }
}

// ── Step 3: transformation (episodic → semantic / procedural; bump salience) ─

function tokenize(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).slice(0, 60));
}
// Stable content signature used both to group episodics and to detect concepts
// that have ALREADY been promoted — the two must use the identical formula or
// the idempotency guard in transform() silently fails to match.
function memSignature(m: MemoryIndexRow): string {
  return Array.from(tokenize(m.title + ' ' + (m.summary ?? ''))).sort().join(' ').slice(0, 80);
}
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

interface TransformStats { promoted: number; bumped: number }

export async function transform(memories: MemoryIndexRow[]): Promise<TransformStats> {
  // Self-gate, same pattern as dedupe()/prune() below. Checked BEFORE
  // getMemoryStore() so disabling this step touches no store at all — not
  // just "promotes nothing" but genuinely inert, which is what Phase 2 needs
  // to hold true during its taxonomy-merge DML window.
  if (!config.dream.transformEnabled) return { promoted: 0, bumped: 0 };

  const store = await getMemoryStore();
  let promoted = 0;
  let bumped   = 0;

  // Signatures already represented by a promoted (semantic/procedural) memory.
  // Skipping these makes promotion IDEMPOTENT. Without it, a recurring episodic
  // group re-promotes a new head and re-fires SkillForge every night (the head
  // from the prior run left the episodic pool, so the siblings just re-group),
  // compounding salience and growing the index unbounded for any repeated theme.
  const promotedSigs = new Set<string>();
  for (const m of memories) {
    if (m.type === 'semantic' || m.type === 'procedural') {
      const sig = memSignature(m);
      if (sig) promotedSigs.add(sig);
    }
  }

  // Group episodic memories by signature; promote ones with 3+ occurrences.
  const episodics = memories.filter(m => m.type === 'episodic');
  const groups = new Map<string, MemoryIndexRow[]>();
  for (const m of episodics) {
    const sig = memSignature(m);
    if (!sig) continue;
    const arr = groups.get(sig) ?? [];
    arr.push(m);
    groups.set(sig, arr);
  }
  for (const [sig, group] of groups) {
    if (group.length < 2) continue;
    if (promotedSigs.has(sig)) continue;   // already consolidated — don't re-promote or re-forge
    const newType = group.length >= 3 ? 'procedural' : 'semantic';
    const head = group[0];
    const newSalience = clamp01((head.salience ?? 0) + 0.1 * group.length);
    await store.updateMemory(head.id, { type: newType, salience: newSalience });
    // Skill authoring is DECOUPLED from memory promotion as of 2026-11-11.
    // Promotion to the permanent `procedural` tier is not evidence that anyone
    // wants a skill document, and coupling them minted two pieces of permanent
    // debt from one classification. Measured before removal: 0 rows of
    // `skill_promoted_from_memory` in hive_mind over the corpus' whole history
    // — this trigger never authored a single skill, so nothing is lost. The
    // generator was entirely the per-turn SkillForge.evaluate() path.
    // SkillForge.generateFromMemory() still exists for explicit invocation and
    // is itself gated OFF by config.skillForge.fromMemory.
    promoted++;
    promotedSigs.add(sig);   // guard against a duplicate signature later in THIS run too
    // Keep the rest (they still happened) but raise salience. They leave the
    // episodic pool over time via dedupe/prune; the guard above stops them
    // re-triggering promotion in the meantime.
    for (const sib of group.slice(1)) {
      await store.updateMemory(sib.id, { salience: clamp01((sib.salience ?? 0) + 0.05) });
      bumped++;
    }
  }
  return { promoted, bumped };
}

// ── Step 4: semantic dedupe ─────────────────────────────────────────────────

interface DedupStats { merged: number; scanned: number; capped: boolean }

export interface DedupCandidate { row: MemoryIndexRow; tokens: Set<string> }

/**
 * The one merge threshold. Extracted from an inline literal because
 * `dedupPrefixLength()` DERIVES its completeness guarantee from this exact
 * value: the prefix filter is only lossless for the threshold it was sized
 * for. Two copies of 0.65 would be a silent-failure coupling — raising the
 * literal in dedupePairs() while the prefix length still assumed the old one
 * would make the prefix pass start missing true pairs, with no error and no
 * observable symptom beyond duplicates quietly surviving. Same class of trap
 * as the memSignature() note above.
 */
export const DEDUP_JACCARD = 0.65;

/**
 * Blocking key for the exact-duplicate pass: normalised title.
 *
 * WHY a blocking key exists at all. The pairwise scan below is O(n^2), which is
 * why the previous implementation had to be fed a hardcoded 1000-row slice.
 * Measured on the live corpus (2026-09-28, 81,308 rows) that slice spanned
 * **1.7 days** — dream-cycle alone writes ~370 rows/night — i.e. the nightly
 * semantic dedupe had a NARROWER reach than the 7-day write-time exact dedupe
 * it was meant to backstop. Duplicates spread over weeks were never co-resident
 * in the window, so they were structurally uncatchable. Observed consequence:
 * "[domain] software development" x42 spanning Jul 8 -> Sep 25, surviving every
 * nightly run; `memoriesMerged` logged 1 and 12 on the two runs before this fix.
 *
 * Grouping by title is O(n), so the exact channel (measured 21.3% of the corpus)
 * can be swept across a FULL type at once. Rows whose titles have DRIFTED are
 * not reachable here at all; they are handled by the prefix-block pass below.
 */
export function dedupBlockKey(m: MemoryIndexRow): string {
  return (m.title ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Prefix length that makes rare-token blocking LOSSLESS at `threshold`.
 *
 * Standard prefix-filter bound. With tokens in a fixed global order, if
 * Jaccard(A,B) >= t then |A n B| >= t*|A u B| >= t*max(|A|,|B|), so taking
 * alpha = ceil(t*n) and indexing each set's first (n - alpha + 1) tokens
 * guarantees two similar sets share at least one indexed token: if they did
 * not, every shared token would fall after that cut, leaving at most
 * alpha - 1 < alpha of them. Using each set's OWN alpha only ever makes the
 * prefix longer than the pair's binding alpha (the larger set's), and a longer
 * prefix can add candidates but never drop a true pair.
 *
 * So this is a completeness GUARANTEE, not a sampled recall figure. That
 * distinction is the whole reason for the shape: a probabilistic blocker
 * (MinHash/LSH, which the previous note here suggested) silently drops a
 * fraction of true pairs, and "duplicate survived" is invisible — exactly the
 * failure mode this step exists to fix. Measured on the live corpus
 * (2026-10-06, 81,689 rows) against brute-forced ground truth, LSH was ALSO
 * the costlier option: at equal recall it produced ~5x the candidate pairs,
 * because technical memory text carries distinctive rare tokens that a
 * general-purpose signature estimator cannot exploit.
 *
 * Cost, same measurement, per type at the 20k scanLimit: mean prefix 8.8-9.3
 * tokens of a 23-25 token median set, 0.7M-3.9M candidate pairs (vs 200M for
 * true all-pairs on procedural), largest bucket 153 rows.
 */
export function dedupPrefixLength(tokenCount: number, threshold = DEDUP_JACCARD): number {
  if (tokenCount <= 0) return 0;
  return Math.max(1, tokenCount - Math.ceil(threshold * tokenCount) + 1);
}

/**
 * Builds the prefix-block index: every candidate is filed under each of its
 * `dedupPrefixLength()` rarest tokens, rarest first by document frequency
 * WITHIN the fetched type.
 *
 * Document frequency is recomputed per call rather than cached because rarity
 * is relative to the population being swept — a token that is rare among
 * `episodic` may be common among `procedural`, and using the wrong population
 * silently degrades the ordering (and with it the block sizes, though never
 * the guarantee, which holds for ANY fixed order). Ties break on the token
 * itself so the order is total and deterministic: an unstable order between
 * two rows of a pair is the one way the guarantee CAN be lost.
 *
 * `maxBlock` drops pathologically large blocks, whose cost is quadratic. This
 * is the only lossy element, and it is inert at current scale (largest
 * observed block 153 against a 2000 default). It exists so a future corpus
 * where some token is both top-rare and ubiquitous cannot turn the nightly
 * sweep into an all-pairs scan; `blocksDropped` is returned so that stops
 * being silent if it ever fires.
 */
export function buildPrefixBlocks(
  cands: DedupCandidate[],
  maxBlock = 2000,
  threshold = DEDUP_JACCARD,
): { blocks: DedupCandidate[][]; blocksDropped: number; indexed: number } {
  const df = new Map<string, number>();
  for (const c of cands) for (const t of c.tokens) df.set(t, (df.get(t) ?? 0) + 1);

  const buckets = new Map<string, DedupCandidate[]>();
  let indexed = 0;
  for (const c of cands) {
    if (c.tokens.size === 0) continue;          // nothing to block on
    const sorted = Array.from(c.tokens)
      .sort((a, b) => ((df.get(a) ?? 0) - (df.get(b) ?? 0)) || (a < b ? -1 : a > b ? 1 : 0));
    const take = dedupPrefixLength(c.tokens.size, threshold);
    indexed++;
    for (const t of sorted.slice(0, take)) {
      const arr = buckets.get(t) ?? [];
      arr.push(c);
      buckets.set(t, arr);
    }
  }

  const blocks: DedupCandidate[][] = [];
  let blocksDropped = 0;
  for (const g of buckets.values()) {
    if (g.length < 2) continue;                 // singleton block — nothing to compare
    if (g.length > maxBlock) { blocksDropped++; continue; }
    blocks.push(g);
  }
  // Cheapest blocks first: the shared `skip` set means early merges shrink the
  // work of every later block, and small blocks are where exact duplicates
  // concentrate.
  blocks.sort((a, b) => a.length - b.length);
  return { blocks, blocksDropped, indexed };
}

/**
 * The pairwise keep/drop core, unchanged in behaviour and factored out so the
 * exact-title pass and the near-dupe window pass share one proven implementation.
 *
 * `skip` is shared ACROSS passes: a row dropped by the title pass must not be
 * revisited by the window pass, or the second pass folds rows into an already
 * deleted winner. It is a Set (was an array with .includes()) because the scan
 * is now fed whole types rather than 1000 rows — a linear membership test inside
 * a quadratic loop is what made the old scope cap load-bearing.
 */
export async function dedupePairs(
  store:   Awaited<ReturnType<typeof getMemoryStore>>,
  cands:   DedupCandidate[],
  budget:  number,
  skip:    Set<string>,
  dryRun:  boolean,
): Promise<number> {
  if (budget <= 0) return 0;
  let deleted = 0;
  for (let i = 0; i < cands.length; i++) {
    if (deleted >= budget) break;
    const a = cands[i];
    if (skip.has(a.row.id)) continue;
    for (let j = i + 1; j < cands.length; j++) {
      if (deleted >= budget) break;
      const b = cands[j];
      if (skip.has(b.row.id)) continue;
      if (a.row.type !== b.row.type) continue;
      if (jaccard(a.tokens, b.tokens) < DEDUP_JACCARD) continue;
      // Keep the row with higher (salience+importance); merge other into it.
      const aScore = (a.row.salience ?? 0) + (a.row.importance ?? 0);
      const bScore = (b.row.salience ?? 0) + (b.row.importance ?? 0);
      const keep = aScore >= bScore ? a : b;
      const drop = keep === a ? b : a;

      if (!dryRun) {
        // Archive BEFORE deleting, and treat a failed archive as a REFUSAL to
        // delete (memory-archive.ts). A merge we cannot record is a merge we
        // decline to make: the duplicate costs tokens, the lost row is
        // unrecoverable, and those are not comparable failure modes.
        if (!await archiveForDelete(drop.row, 'dedupe', `merged into ${keep.row.id}`)) {
          skip.add(drop.row.id);   // do not retry THIS row; `keep` stays eligible
          continue;
        }
        // Count only a CONFIRMED delete. deleteMemory used to return void and
        // swallow supabase errors, so a failed delete was tallied as a merge.
        if (!await store.deleteMemory(drop.row.id)) {
          skip.add(drop.row.id);
          continue;
        }

        // Bump AFTER the confirmed delete. The bump asserts "this memory was
        // re-derived", which is only true once the duplicate is actually gone —
        // bumping first credits a merge that may not have happened.
        //
        // Salience bump ONLY for types that still decay. For decay-EXEMPT types
        // (procedural/preference/user_model — 47.8% of the live corpus, and
        // `procedural` alone is 42.2%) nothing ever erodes the bump, so a
        // recurring merge target ratchets monotonically to 1.0 and can never
        // come back down. That is the same shape as a previously-fixed defect
        // where retrieval re-animated rows into immortality; widening this
        // scan's reach would have amplified it by ~50x, so the guard ships
        // WITH the widening rather than after it. Re-derivation is still
        // recorded — as the surviving row plus the merge count in telemetry —
        // just not as an unopposed monotonic channel on undecaying rows.
        if (decayClassFor(keep.row.type) !== 'exempt') {
          await store.updateMemory(keep.row.id, { salience: clamp01((keep.row.salience ?? 0) + 0.05) });
        }
      }

      skip.add(drop.row.id);
      skip.add(keep.row.id);   // protect the winner from being dropped in a later pair
      deleted++;
      // If the OUTER row (a) was the one dropped, stop comparing it against later
      // rows — it no longer exists. Continuing would fold subsequent rows into a
      // deleted winner (lost salience) or inflate the merge count via no-op deletes.
      if (drop === a) break;
    }
  }
  return deleted;
}

export const toCandidates = (rows: MemoryIndexRow[]): DedupCandidate[] =>
  rows.map(m => ({ row: m, tokens: tokenize(m.title + ' ' + (m.summary ?? '')) }));

/**
 * Splits `maxMerges` across the types that have anything to sweep, proportional
 * to each type's row count, with a per-type floor.
 *
 * WHY THIS EXISTS — the budget used to be a single global counter consumed in
 * descending type order, so the largest type took all of it and every smaller
 * type was starved. Not theoretically: measured from the delete archive, nine
 * consecutive nights (2026-10-01..09) each merged exactly 500 rows and every
 * one of 4,500 was `procedural` (one night, 444 `insight`). `semantic` (10,074
 * rows), `episodic` (8,809), `user_model` (2,804) and `preference` (2,078) had
 * never had a single memory merged — the sweep reached them on paper and could
 * not reach them in practice, because `procedural` saturates the cap on the
 * first iteration and the loop then breaks.
 *
 * Proportional-by-row-count is a proxy: duplicates are not strictly
 * proportional to size. It is deliberately a WEAK claim — the spillover lap in
 * dedupe() is what corrects a bad split, by handing unused allocation back to
 * the types that actually had work. The floor exists so a type with 2 rows is
 * not allocated 0 and starved by rounding, which would reproduce the original
 * bug at small scale.
 *
 * Returns allocations summing to AT MOST `maxMerges`; the caller still enforces
 * the global cap, so an arithmetic error here cannot widen blast radius.
 */
export function allocateMergeBudget(
  types:      Array<{ type: string; n: number }>,
  maxMerges:  number,
  minPerType: number,
  rotate = 0,
): Map<string, number> {
  const out = new Map<string, number>();
  if (maxMerges <= 0) return out;
  // A type with <2 rows cannot produce a pair, so it must not hold allocation.
  const eligible = types.filter(t => t.n >= 2);
  if (eligible.length === 0) return out;

  // Degenerate case: fewer units of budget than there are types. No split can
  // give everyone a whole unit without breaking the cap, and handing the units
  // to the biggest types would reproduce the original starvation at small
  // scale. So serve a ROTATING subset, one unit each — over successive runs
  // every type gets reached. `rotate` is the run index (days since epoch).
  if (eligible.length > maxMerges) {
    const start = ((rotate % eligible.length) + eligible.length) % eligible.length;
    for (let i = 0; i < maxMerges; i++) out.set(eligible[(start + i) % eligible.length].type, 1);
    return out;
  }

  // Past this point eligible.length <= maxMerges, so floor >= 1 AND
  // floor * eligible.length <= maxMerges — i.e. the floor is always affordable.
  // That is what makes the trim below guaranteed to resolve.
  const floor = Math.max(1, Math.min(minPerType, Math.floor(maxMerges / eligible.length)));
  const total = eligible.reduce((s, t) => s + t.n, 0);

  let assigned = 0;
  for (const t of eligible) {
    const share = Math.round((maxMerges * t.n) / total);
    const alloc = Math.min(Math.max(share, floor), maxMerges);
    out.set(t.type, alloc);
    assigned += alloc;
  }

  // Rounding up to the floor can overdraw. Trim from the LARGEST allocations
  // first: they are the ones the spillover lap reaches anyway, so trimming
  // there costs nothing, while trimming a small type would re-starve it.
  //
  // This always clears: total trimmable is `assigned - floor*count`, and
  // floor*count <= maxMerges, so trimmable >= assigned - maxMerges = over.
  // There is deliberately no further fallback — an unreachable branch would be
  // untestable, and the caller's `Math.min(share, maxMerges - merged)` is the
  // real guarantee that a miscalculation here cannot widen blast radius.
  let over = assigned - maxMerges;
  if (over > 0) {
    for (const [type, alloc] of [...out.entries()].sort((a, b) => b[1] - a[1])) {
      if (over <= 0) break;
      const take = Math.min(over, alloc - floor);
      if (take > 0) { out.set(type, alloc - take); over -= take; }
    }
  }
  return out;
}

/**
 * Sweeps ONE type: an exact-title pass across the whole fetched type, the
 * historical all-pairs near-dupe window, then the lossless prefix-block pass.
 *
 * Factored out of dedupe() so the fair-share lap and the spillover lap run the
 * SAME implementation — the same reasoning as dedupePairs() being shared by the
 * passes. Two copies of a three-pass sweep is how the passes drift apart.
 *
 * `budget` is this invocation's allowance, already min'd against the remaining
 * global cap by the caller.
 */
export async function dedupeType(
  store:  Awaited<ReturnType<typeof getMemoryStore>>,
  type:   string,
  rows:   MemoryIndexRow[],
  budget: number,
  skip:   Set<string>,
  cfg:    typeof config.dream.dedup,
): Promise<number> {
  if (budget <= 0 || rows.length < 2) return 0;
  let merged = 0;

  // Pass 1 — exact title blocks, across the whole fetched type.
  const blocks = new Map<string, MemoryIndexRow[]>();
  for (const m of rows) {
    const k = dedupBlockKey(m);
    if (!k) continue;                     // untitled rows have no usable block
    const arr = blocks.get(k) ?? [];
    arr.push(m);
    blocks.set(k, arr);
  }
  for (const group of blocks.values()) {
    if (group.length < 2) continue;       // singleton block — nothing to compare
    if (merged >= budget) return merged;
    merged += await dedupePairs(store, toCandidates(group), budget - merged, skip, cfg.dryRun);
  }

  // Pass 2 — near-dupes (drifted titles) over the newest slice only. This is
  // the quadratic pass, so its window stays bounded independently of the
  // exact-title scan above.
  //
  // Pass 3 below is provably complete over the SAME rows, so this window is
  // now strictly redundant. It is kept deliberately: it is the proven
  // implementation, it costs <1s (500k pairs), and it is the one channel that
  // does not depend on the prefix-filter derivation being right. For a step
  // whose failure mode is deleting the wrong row, a cheap independent
  // confirmation of the expensive new path is worth the second.
  if (merged < budget) {
    const window = toCandidates(rows.slice(0, Math.max(0, cfg.pairWindow)));
    merged += await dedupePairs(store, window, budget - merged, skip, cfg.dryRun);
  }

  // Pass 3 — drifted titles across the WHOLE fetched type, via lossless
  // rare-token prefix blocks. This is the channel the first two structurally
  // could not reach. Measured on the live corpus (2026-10-06) against
  // brute-forced ground truth, of the pairs at/above threshold in a sample:
  //   procedural 46/47 unreachable, insight 35/54, semantic 264/620,
  //   episodic 325/701  — i.e. pass 1+2 missed 43-98% of real duplicates.
  //
  // Confirmed in production shape on 2026-10-09 (dry run, real functions, real
  // corpus): on `procedural`, pass 1 merged 23 and pass 2 merged 0, while this
  // pass merged 477. The exact-title channel has been drained by nine nights of
  // sweeping; what remains is almost entirely drifted titles.
  //
  // Widening REACH does not widen per-night blast radius: the budget bounds
  // DELETIONS, not candidates, so this finds far more and still deletes at
  // most `budget` rows, every one archived first.
  if (cfg.prefixBlocking && merged < budget) {
    const { blocks: pBlocks, blocksDropped } = buildPrefixBlocks(toCandidates(rows), cfg.prefixMaxBlock);
    if (blocksDropped > 0) {
      // Only lossy element in the pass — must not be silent. See buildPrefixBlocks().
      logger.warn('dream: dedupe prefix blocks exceeded maxBlock — skipped', { type, blocksDropped, maxBlock: cfg.prefixMaxBlock });
    }
    for (const block of pBlocks) {
      if (merged >= budget) break;
      merged += await dedupePairs(store, block, budget - merged, skip, cfg.dryRun);
    }
  }
  return merged;
}

/**
 * Sweeps every memory type, in two laps.
 *
 * Lap 1 gives each type its fair share (see allocateMergeBudget) so no type can
 * be starved by a larger one. Lap 2 hands whatever is left over to the types
 * that exhausted their share — those are, by definition, the ones with more
 * work — so a conservative split does not waste the cap.
 *
 * Fetching per TYPE (rather than newest-N across all types) is what lets the
 * scan reach back through a type's real history: the old global slice was
 * dominated by whichever type wrote most that day.
 *
 * `maxMerges` bounds DELETIONS, not work, and is still enforced globally here —
 * the per-type allocations only ever narrow it.
 */
async function dedupe(): Promise<DedupStats> {
  const cfg = config.dream.dedup;
  if (!cfg.enabled) return { merged: 0, scanned: 0, capped: false };

  const store = await getMemoryStore();
  const skip = new Set<string>();
  let merged = 0, scanned = 0, capped = false;

  let types: Array<{ type: string; n: number }>;
  try {
    types = await store.countByType();
  } catch (err) {
    logger.warn('dream: dedupe countByType failed — skipping step', { error: (err as Error).message });
    return { merged: 0, scanned: 0, capped: false };
  }

  // Days since epoch as the rotation index: stable within a run, advances once
  // per night, so the degenerate branch in allocateMergeBudget() serves a
  // different subset each sweep instead of the same one forever.
  const runIndex = Math.floor(Date.now() / 86_400_000);
  const alloc    = allocateMergeBudget(types, cfg.maxMerges, cfg.typeMinBudget, runIndex);
  const perType  = new Map<string, number>();
  const exhausted: Array<{ type: string; rows: MemoryIndexRow[] }> = [];

  // ── Lap 1: fair share ──
  for (const { type } of types) {
    if (merged >= cfg.maxMerges) { capped = true; break; }
    const share = alloc.get(type) ?? 0;
    if (share <= 0) continue;

    let rows: MemoryIndexRow[];
    try {
      rows = await store.listMemoryIndex({ type, limit: cfg.scanLimit });
    } catch (err) {
      logger.warn('dream: dedupe fetch failed for type — skipping', { type, error: (err as Error).message });
      continue;
    }
    if (rows.length < 2) continue;
    scanned += rows.length;

    const budget = Math.min(share, cfg.maxMerges - merged);
    const got    = await dedupeType(store, type, rows, budget, skip, cfg);
    merged += got;
    if (got > 0) perType.set(type, got);
    // Hit its whole share => it still has work. Keep the fetched rows so the
    // spillover lap does not pay for a second round-trip.
    if (got >= budget) exhausted.push({ type, rows });
  }

  // ── Lap 2: spillover ──
  // Only types that used their entire share are revisited, and only with budget
  // the fair-share lap did not want. `skip` carries over, so lap 2 cannot
  // re-merge a row lap 1 already handled.
  for (const { type, rows } of exhausted) {
    if (merged >= cfg.maxMerges) { capped = true; break; }
    const got = await dedupeType(store, type, rows, cfg.maxMerges - merged, skip, cfg);
    merged += got;
    if (got > 0) perType.set(type, (perType.get(type) ?? 0) + got);
  }

  if (merged >= cfg.maxMerges) capped = true;

  // Per-type counts, not just the total. The nine-night starvation above was
  // invisible precisely because telemetry reported a single `memoriesMerged:
  // 500` — which looks like healthy convergence and is indistinguishable from
  // one type eating the entire budget. Reconstructing it required parsing the
  // delete archive by hand.
  if (merged > 0) {
    logger.info('dream: dedupe by type', {
      perType:   Object.fromEntries(perType),
      allocated: Object.fromEntries(alloc),
      merged, scanned, capped,
    });
  }
  if (cfg.dryRun && merged > 0) {
    logger.warn('dream: dedupe DRY RUN — no rows deleted', { wouldMerge: merged, scanned, capped });
  }
  return { merged, scanned, capped };
}

// ── Step 5: prune ───────────────────────────────────────────────────────────

interface PruneStats { pruned: number; scanned: number; capped: boolean }

async function prune(): Promise<PruneStats> {
  // Conservative: only delete rows that are
  //   (a) low importance (< 0.4)
  //   (b) low salience (< 0.2)
  //   (c) stale: created > 7d ago, last_accessed null or > 7d ago
  const cfg = config.dream.prune;
  if (!cfg.enabled) return { pruned: 0, scanned: 0, capped: false };

  const store = await getMemoryStore();
  const cutoffMs = Date.now() - 7 * 24 * 3_600_000;
  const isStale = (ts: string | null): boolean => {
    if (!ts) return true;
    const t = Date.parse(ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z');
    return Number.isFinite(t) ? t < cutoffMs : true;
  };

  // order:'asc' — OLDEST first. This step selects for AGE, so fetching
  // newest-first (the previous behaviour, and still the store default) handed it
  // precisely the rows least likely to qualify. Measured 2026-09-28: the newest
  // 10,000 rows spanned 2026-09-21 -> 2026-09-29, i.e. 7.77 days against a 7-day
  // staleness cutoff, so only a ~0.77-day sliver of the fetch was even ELIGIBLE
  // before the importance/salience/last_accessed filters ran. `memoriesPruned:0`
  // on every observed run. It also degraded over time: as write volume rises the
  // newest-N window covers less wall-clock, so the step drifted further from
  // ever firing. Oldest-first makes the fetch and the predicate agree.
  let rows: MemoryIndexRow[];
  try {
    rows = await store.listMemoryIndex({ limit: cfg.scanLimit, order: 'asc' });
  } catch (err) {
    logger.warn('dream: prune fetch failed — skipping step', { error: (err as Error).message });
    return { pruned: 0, scanned: 0, capped: false };
  }

  let pruned = 0, capped = false;
  for (const m of rows) {
    if (pruned >= cfg.maxPrunes) { capped = true; break; }
    if ((m.importance ?? 0) < 0.4
        && (m.salience ?? 0) < 0.2
        && isStale(m.created_at)
        && isStale(m.last_accessed)) {
      if (cfg.dryRun) { pruned++; continue; }
      // Same fail-closed archive + confirmed-delete contract as dedupe above.
      if (!await archiveForDelete(m, 'prune')) continue;
      if (await store.deleteMemory(m.id)) pruned++;
    }
  }
  if (cfg.dryRun && pruned > 0) {
    logger.warn('dream: prune DRY RUN — no rows deleted', { wouldPrune: pruned, scanned: rows.length, capped });
  }
  return { pruned, scanned: rows.length, capped };
}

// ── Step 6: next-day plan ───────────────────────────────────────────────────

const PLAN_SYSTEM = `You are NeuroClaw's nightly planner. From today's aggregated decisions, patterns, procedures, insights, and unresolved tasks, produce a focused plan for tomorrow.

Output a single JSON object:
{
  "title":  string,                 // short, punchy
  "summary": string,                // 2-3 sentences
  "priorities": [string],           // 3-7 high-leverage items for tomorrow
  "tasks": [{ "title": string, "rationale": string }],
  "unresolved": [string],           // open questions / blockers carried over
  "optimizations": [string]         // workflow / system improvements observed
}

Respond with ONLY the JSON. No prose, no code fences.`;

/** Output ceiling for plan generation. Deliberately NOT shared with
 *  ANALYSIS_MAX_TOKENS: the two calls request different budgets, and reporting
 *  a borrowed constant is how a 3000-token overrun gets diagnosed as a
 *  4000-token one.
 *
 *  RAISED 3000 -> 6000 on 2026-10-03, same cause as ANALYSIS_MAX_TOKENS. Observed
 *  `reasoningTokens 2374 / maxTokens 3000` — 79% of the budget on thinking, and the
 *  plan survived only because the recovery path salvaged a truncated body. One call
 *  per night, so the headroom costs nothing. */
const PLAN_MAX_TOKENS = 6000;

interface PlanOut {
  title:         string;
  summary:       string;
  priorities:    string[];
  tasks:         { title: string; rationale: string }[];
  unresolved:    string[];
  optimizations: string[];
}

async function generatePlan(input: { decisions: string[]; patterns: string[]; procedures: string[]; insights: string[]; openTasks: string[] }): Promise<PlanOut | null> {
  const model = config.dream.model ?? config.background.model ?? config.voidai.model;
  const localModel = config.dream.localModel;
  const userMsg = JSON.stringify(input, null, 2);
  try {
    const resp = await bgChatCompletion({
      model,
      max_tokens:      PLAN_MAX_TOKENS,
      temperature:     0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: PLAN_SYSTEM },
        { role: 'user',   content: userMsg },
      ],
      // NOTE: no `fallbackToGemini` here, unlike dream:analyze — that asymmetry
      // predates this change and is preserved. `fallbackToRemote` therefore
      // degrades onto MiniMax and stops there, which is correct for a
      // once-a-night call on a flat-fee subscription.
    }, { preferMinimax: true, label: 'dream:plan',
         preferLocal: !!localModel, localModel, fallbackToRemote: !!localModel,
         localFrequencyPenalty: config.dream.localFrequencyPenalty });
    const raw      = resp.choices[0]?.message?.content ?? '';
    const respMeta = { transport: localModel ? 'litellm' : 'minimax',
                       ...describeCompletion(resp, PLAN_MAX_TOKENS) };

    const parsedJson = parseLlmJson(raw);
    if (!parsedJson) {
      const cause = classifyTruncation(respMeta);
      logger.warn('dream-cycle: plan generation unparseable', {
        cause, rawLength: raw.length, rawTail: raw.slice(-120), ...respMeta,
      });
      incrementMetric('dream_cycle.plan.unparseable', { cause, ...respMeta });
      return null;
    }
    if (parsedJson.mode !== 'clean') {
      // No watermark gating here: every field below already falls back to a
      // default, so a partial plan is strictly better than no plan at all.
      const cause = classifyTruncation(respMeta);
      logger.warn('dream-cycle: plan generation recovered from truncation', {
        mode: parsedJson.mode, cause, droppedChars: parsedJson.droppedChars, ...respMeta,
      });
      incrementMetric('dream_cycle.plan.recovered', { cause, ...respMeta });
    }
    const p = parsedJson.value as Partial<PlanOut>;
    return {
      title:         String(p.title   ?? `Plan — ${new Date().toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' })}`).slice(0, 120),
      summary:       String(p.summary ?? '').slice(0, 600),
      priorities:    Array.isArray(p.priorities)    ? p.priorities.slice(0, 12).map(String) : [],
      tasks:         Array.isArray(p.tasks)         ? p.tasks.slice(0, 12).filter(t => t && typeof t === 'object').map(t => ({ title: String(t.title ?? '').slice(0, 200), rationale: String(t.rationale ?? '').slice(0, 400) })).filter(t => t.title) : [],
      unresolved:    Array.isArray(p.unresolved)    ? p.unresolved.slice(0, 12).map(String) : [],
      optimizations: Array.isArray(p.optimizations) ? p.optimizations.slice(0, 12).map(String) : [],
    };
  } catch (err) {
    logger.warn('dream-cycle: plan generation failed', { error: (err as Error).message });
    return null;
  }
}

function formatPlanBody(p: PlanOut): string {
  const lines: string[] = [];
  lines.push(p.summary, '');
  if (p.priorities.length)   { lines.push('## Priorities'); for (const x of p.priorities) lines.push(`- ${x}`); lines.push(''); }
  if (p.tasks.length)        { lines.push('## Suggested tasks'); for (const t of p.tasks) lines.push(`- **${t.title}** — ${t.rationale}`); lines.push(''); }
  if (p.unresolved.length)   { lines.push('## Unresolved'); for (const x of p.unresolved) lines.push(`- ${x}`); lines.push(''); }
  if (p.optimizations.length){ lines.push('## Optimizations'); for (const x of p.optimizations) lines.push(`- ${x}`); lines.push(''); }
  return lines.join('\n').trimEnd() + '\n';
}

// ── Daily log summary ───────────────────────────────────────────────────────

function formatDailyLog(scope: DreamCycleResult['scope'], output: DreamCycleResult['output']): string {
  return [
    `Sessions analyzed: ${scope.sessionsAnalyzed}`,
    `Sessions skipped (no new content): ${scope.sessionsSkipped}`,
    `New messages read: ${scope.newMessagesRead}`,
    `Messages scanned: ${scope.messagesScanned}`,
    `Memories scanned: ${scope.memoriesScanned}`,
    `Tasks scanned: ${scope.tasksScanned}`,
    `Comms scanned: ${scope.commsScanned}`,
    '',
    `Decisions extracted: ${output.decisionsExtracted}`,
    `Patterns detected: ${output.patternsDetected}`,
    `Procedures created: ${output.proceduresCreated}`,
    `Insights created: ${output.insightsCreated}`,
    `Memories promoted (episodic→semantic/procedural): ${output.memoriesPromoted}`,
    `Memories merged (semantic dedupe): ${output.memoriesMerged}`,
    `Memories pruned: ${output.memoriesPruned}`,
    `Plans created: ${output.plansCreated}`,
  ].join('\n');
}

// ── Public entry ────────────────────────────────────────────────────────────

let running = false;

export async function runDreamCycle(): Promise<DreamCycleResult> {
  if (running) {
    return {
      ok: false,
      startedAt:   new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs:  0,
      scope:  { sessionsAnalyzed: 0, sessionsSkipped: 0, newMessagesRead: 0, messagesScanned: 0, memoriesScanned: 0, tasksScanned: 0, commsScanned: 0 },
      output: { decisionsExtracted: 0, patternsDetected: 0, proceduresCreated: 0, insightsCreated: 0, plansCreated: 0, memoriesPromoted: 0, memoriesMerged: 0, memoriesPruned: 0 },
      vaultPaths: { procedures: [], insights: [], log: null, plan: null },
      errors: ['dream cycle is already running'],
    };
  }
  running = true;

  const startedAt = new Date().toISOString();
  const tStart = Date.now();
  const errors: string[] = [];
  const result: DreamCycleResult = {
    ok: true, startedAt, completedAt: '', durationMs: 0,
    scope:  { sessionsAnalyzed: 0, sessionsSkipped: 0, newMessagesRead: 0, messagesScanned: 0, memoriesScanned: 0, tasksScanned: 0, commsScanned: 0 },
    output: { decisionsExtracted: 0, patternsDetected: 0, proceduresCreated: 0, insightsCreated: 0, plansCreated: 0, memoriesPromoted: 0, memoriesMerged: 0, memoriesPruned: 0 },
    vaultPaths: { procedures: [], insights: [], log: null, plan: null },
    errors,
  };

  try { logHive('dream_cycle_start', `dream: Dream cycle started (lookback ${config.dream.lookbackHours}h)`); } catch { /* best-effort */ }
  logger.info('dream-cycle: starting', { lookbackHours: config.dream.lookbackHours });

  try {
    // ── Step 1: gather ─────────────────────────────────────────────
    const bundle = gather(config.dream.lookbackHours);
    let totalMessages = 0;
    for (const arr of bundle.messagesBySession.values()) totalMessages += arr.length;
    result.scope.messagesScanned  = totalMessages;
    result.scope.memoriesScanned  = bundle.memories.length;
    result.scope.tasksScanned     = bundle.tasks.length;
    result.scope.commsScanned     = bundle.comms.length;

    // ── Step 2: per-session analysis ───────────────────────────────
    const aggDecisions: string[] = [];
    const aggPatterns:  string[] = [];
    const aggProcedures: { title: string; body: string; tags?: string[] }[] = [];
    const aggInsights:   { title: string; body: string; tags?: string[] }[] = [];
    let analyzedSessions = 0;
    let skippedSessions  = 0;
    let newMessagesRead  = 0;
    for (const s of bundle.sessions) {
      const msgs  = bundle.messagesBySession.get(s.id) ?? [];
      const slice = sliceNewMessages(msgs, bundle.watermarks.get(s.id));

      // Nothing new since the last successful analysis — no LLM call at all.
      // This is the whole point of the guard: an idle-but-recent session used
      // to be re-summarized in full every night.
      if (slice.fresh.length < MIN_NEW_MESSAGES) { skippedSessions++; continue; }

      const r = await analyzeSession(s, slice);
      if (!r.ok) { skippedSessions++; continue; }

      aggDecisions.push(...r.analysis.decisions);
      aggPatterns.push(...r.analysis.patterns);
      aggProcedures.push(...r.analysis.procedures);
      aggInsights.push(...r.analysis.insights);

      analyzedSessions++;
      newMessagesRead += r.covered.length;
      const last = r.covered[r.covered.length - 1];
      const wm   = bundle.watermarks.get(s.id);
      if (last) advanceWatermark(s.id, last, (wm?.analyzed_message_count ?? 0) + r.covered.length);
    }
    // Report what was actually spent on, not what was merely in the window.
    result.scope.sessionsAnalyzed = analyzedSessions;
    result.scope.sessionsSkipped  = skippedSessions;
    result.scope.newMessagesRead  = newMessagesRead;
    result.output.decisionsExtracted = aggDecisions.length;
    result.output.patternsDetected   = aggPatterns.length;

    // ── Step 7 (inline write): procedures ──────────────────────────
    let createdCount = 0;
    for (const p of aggProcedures) {
      try {
        const w = await writeVaultNoteTool({
          title:      p.title,
          type:       'procedural',
          summary:    p.body.slice(0, 240),
          content:    p.body,
          tags:       (p.tags ?? []).concat(['dream-cycle']),
          importance: 0.75,
          agent_name: 'dream-cycle',
        });
        if (w.ok) {
          createdCount++;
          result.output.proceduresCreated++;
          if (w.vault_path) result.vaultPaths.procedures.push(w.vault_path);
        }
      } catch (err) {
        errors.push(`procedure write "${p.title}": ${(err as Error).message}`);
      }
    }
    if (createdCount > 0) try { logHive('procedures_created', `dream: ${createdCount} procedure(s) extracted`, undefined, { count: createdCount }); } catch { /* best-effort */ }

    let insightCreatedCount = 0;
    for (const i of aggInsights) {
      try {
        const w = await writeVaultNoteTool({
          title:      i.title,
          type:       'insight',
          summary:    i.body.slice(0, 240),
          content:    i.body,
          tags:       (i.tags ?? []).concat(['dream-cycle']),
          importance: 0.7,
          agent_name: 'dream-cycle',
        });
        if (w.ok) {
          insightCreatedCount++;
          result.output.insightsCreated++;
          if (w.vault_path) result.vaultPaths.insights.push(w.vault_path);
        }
      } catch (err) {
        errors.push(`insight write "${i.title}": ${(err as Error).message}`);
      }
    }
    if (createdCount + insightCreatedCount > 0) {
      try { logHive('memories_created', `dream: ${createdCount + insightCreatedCount} memories created from analysis`, undefined, { procedures: createdCount, insights: insightCreatedCount }); } catch { /* best-effort */ }
    }

    // Re-fetch memories after the writes so transform/dedupe see the new rows.
    const refreshed = await listMemoryIndex({ limit: 1000 });

    // ── Step 3: transformation ─────────────────────────────────────
    const trans = await transform(refreshed);
    result.output.memoriesPromoted = trans.promoted;
    if (trans.promoted > 0) try { logHive('memories_promoted', `dream: ${trans.promoted} memories promoted (episodic → semantic/procedural)`, undefined, trans); } catch { /* best-effort */ }

    // ── Step 4: dedupe ─────────────────────────────────────────────
    // Fetches per-type internally; it must NOT be handed the same newest-N
    // slice transform() uses, because that slice is exactly the 1.7-day window
    // that made this step unable to see cross-week duplicates.
    const dedup = await dedupe();
    result.output.memoriesMerged = dedup.merged;
    if (dedup.merged > 0) try { logHive('memories_merged', `dream: ${dedup.merged} duplicate memories merged (semantic Jaccard)`, undefined, dedup); } catch { /* best-effort */ }

    // ── Step 5: prune ──────────────────────────────────────────────
    const pr = await prune();
    result.output.memoriesPruned = pr.pruned;
    if (pr.pruned > 0) try { logHive('memories_pruned', `dream: ${pr.pruned} stale low-importance local memories pruned`, undefined, pr); } catch { /* best-effort */ }

    // ── Step 6: next-day plan ──────────────────────────────────────
    const openTasks = bundle.tasks.filter(t => t.status === 'todo' || t.status === 'doing').map(t => t.title);
    const plan = await generatePlan({
      decisions:  aggDecisions,
      patterns:   aggPatterns,
      procedures: aggProcedures.map(p => p.title),
      insights:   aggInsights.map(i => i.title),
      openTasks,
    });
    if (plan) {
      try {
        const w = await writeVaultNoteTool({
          title:      plan.title,
          type:       'plan',
          summary:    plan.summary,
          content:    formatPlanBody(plan),
          tags:       ['dream-cycle', 'plan', 'next-day'],
          importance: 0.65,
          agent_name: 'dream-cycle',
        });
        if (w.ok) {
          result.output.plansCreated = 1;
          if (w.vault_path) result.vaultPaths.plan = w.vault_path;
          try { logHive('plan_created', `dream: Next-day plan: ${plan.title}`, undefined, { vault_path: w.vault_path, priorities: plan.priorities.length, tasks: plan.tasks.length }); } catch { /* best-effort */ }
        }
      } catch (err) {
        errors.push(`plan write: ${(err as Error).message}`);
      }
    }

    // ── Step 7 finalize: daily log summary ─────────────────────────
    try {
      const logBody = formatDailyLog(result.scope, result.output);
      const w = await writeVaultNoteTool({
        title:      `Dream cycle — ${new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour12: true })}`,
        type:       'session_summary',
        summary:    `Consolidated ${result.scope.sessionsAnalyzed} session(s); created ${result.output.proceduresCreated} procedures, ${result.output.insightsCreated} insights, ${result.output.plansCreated} plans.`,
        content:    logBody,
        tags:       ['dream-cycle', 'daily-log'],
        importance: 0.55,
        agent_name: 'dream-cycle',
      });
      if (w.ok && w.vault_path) result.vaultPaths.log = w.vault_path;
    } catch (err) {
      errors.push(`daily log write: ${(err as Error).message}`);
    }

    // ── Step 8: completion log ─────────────────────────────────────
    result.completedAt = new Date().toISOString();
    result.durationMs  = Date.now() - tStart;
    try { logHive('dream_cycle_complete', `dream: Dream cycle complete (${result.durationMs}ms)`, undefined, result); } catch { /* best-effort */ }
    logger.info('dream-cycle: complete', {
      durationMs:        result.durationMs,
      sessionsAnalyzed:  result.scope.sessionsAnalyzed,
      sessionsSkipped:   result.scope.sessionsSkipped,
      newMessagesRead:   result.scope.newMessagesRead,
      proceduresCreated: result.output.proceduresCreated,
      insightsCreated:   result.output.insightsCreated,
      memoriesPromoted:  result.output.memoriesPromoted,
      memoriesMerged:    result.output.memoriesMerged,
      memoriesPruned:    result.output.memoriesPruned,
      plansCreated:      result.output.plansCreated,
    });
    void initialSalience; void indexMemory; // keep imports intentional for future expansion
    return result;
  } catch (err) {
    result.ok = false;
    result.completedAt = new Date().toISOString();
    result.durationMs  = Date.now() - tStart;
    errors.push((err as Error).message);
    try { logHive('dream_cycle_failed', `dream: Dream cycle failed: ${(err as Error).message}`); } catch { /* best-effort */ }
    logger.error('dream-cycle: failed', { error: (err as Error).message });
    return result;
  } finally {
    running = false;
  }
}

// ── Scheduler ───────────────────────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null;

function msUntilNext(timeOfDay: string): number {
  const m = timeOfDay.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 24 * 3_600_000;
  const hour = Math.max(0, Math.min(23, parseInt(m[1], 10)));
  const min  = Math.max(0, Math.min(59, parseInt(m[2], 10)));
  const now  = new Date();
  const next = new Date(now);
  next.setHours(hour, min, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function scheduleNext(): void {
  const ms = msUntilNext(config.dream.runTime);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      enqueueJob('dream_cycle', { triggeredBy: 'schedule' }, 3, 3, new Date(Date.now() + 5_000));
    } catch (err) { logger.warn('dream-cycle: failed to enqueue', { error: (err as Error).message }); }
    scheduleNext();
  }, ms);
  logger.info('dream-cycle: scheduled next run', {
    runTime: config.dream.runTime,
    inMinutes: Math.round(ms / 60000),
  });
}

export function startDreamScheduler(): void {
  if (!config.dream.enabled) {
    logger.info('dream: disabled (DREAM_ENABLED=false)');
    return;
  }
  scheduleNext();
}

export function stopDreamScheduler(): void {
  if (timer) { clearTimeout(timer); timer = null; }
}

/**
 * Session Archiver — shared memory-extraction engine.
 *
 * Pulls a session's complete message history, replays every exchange through
 * the memory extractor, and indexes + vault-mirrors every resulting memory.
 * Used by:
 *   - the Curator (nightly sweep across all sessions)
 *   - session-cleanup (inline, immediately before deleting a bloat session)
 *
 * No transcript truncation and no vault caps — this is the fix for the Dream
 * Cycle's 64k cutoff and the during-chat per-session mirror cap.
 */

import { getDb } from '../db';
import { logHive } from '../system/hive-mind';
import { logger } from '../utils/logger';
import { config } from '../config';
import { extract, type ExtractInput } from './memory-extractor';
import { indexMemory, attachMemoryGraph } from './memory-service';
import { initialSalience } from './memory-scorer';
import { isDuplicateMemory, checkMemoryWriteBudget, recordMemoryWrite } from './memory-pipeline';
import { isIncompleteTurnText } from './incomplete-turn';

/** Matches extract()'s internal assistant_text slice — windowing wider loses content. */
const ASSISTANT_WINDOW = 6000;

export interface SessionRow {
  id:                     string;
  title:                  string | null;
  agent_id:               string | null;
  source:                 string | null;
  message_count:          number;
  archived_at:            string | null;
  archived_message_count: number;
  archived_message_id:    string | null;
}

export interface MessageRow {
  id:         string;
  role:       string;
  content:    string | null;
  agent_id:   string | null;
  created_at: string;
}

/**
 * Split a transcript into the turns already extracted and the ones that are new.
 *
 * Positioning is by message id, not by timestamp: `created_at` has second
 * resolution, so a burst of messages sharing one second would otherwise land on
 * the wrong side of the cut. `archived_message_count` is accepted as a
 * positional fallback only when no id has been recorded yet — that is the
 * one-time state right after this column is added, when nothing has been
 * deleted and the count is still exactly right. Any other unrecognisable
 * watermark falls back to a full re-read: costs one sweep, never loses a memory.
 */
export function sliceUnarchived(
  msgs: MessageRow[],
  wm: { id: string | null; count: number },
): { fresh: MessageRow[]; seedUser: string; full: boolean } {
  let cut = -1;                                        // index of last archived message

  if (wm.id) {
    cut = msgs.findIndex(m => m.id === wm.id);
  } else if (wm.count > 0 && wm.count <= msgs.length) {
    cut = wm.count - 1;                                // pre-watermark migration case
  }

  if (cut === -1) return { fresh: msgs, seedUser: '', full: true };

  // The first new assistant turn still needs the user turn it is answering,
  // which may sit before the cut. Carry that text forward as context — it costs
  // nothing extra, since it rides inside an exchange we were paying for anyway.
  let seedUser = '';
  for (let i = cut; i >= 0; i--) {
    if (msgs[i].role !== 'assistant') { seedUser = (msgs[i].content ?? '').slice(0, 4000); break; }
  }

  return { fresh: msgs.slice(cut + 1), seedUser, full: false };
}

export interface ArchiveResult {
  ok:        boolean;   // false = at least one exchange failed extraction
  skipped:   boolean;   // true = no work done (already archived / no session)
  extracted: number;    // memories indexed
  exchanges: number;    // exchanges fed to the extractor
  reason?:   string;
}

// Per-session in-process lock. Prevents the Curator and cleanup (same Node
// process) from double-extracting one session concurrently. A restart
// mid-archive simply leaves archived_at unstamped → retried next sweep.
const inFlight = new Map<string, Promise<ArchiveResult>>();

/**
 * Archive every memory from a session. Idempotent: a no-op when the session is
 * already archived and unchanged (unless `opts.force`).
 *
 * `opts.budgeted` subjects this archive to config.memory's write caps. It is OFF
 * by default, deliberately: session-cleanup calls this as the last chance to
 * capture a transcript it is about to delete, and a `force` verdict there deletes
 * the session even when archiving failed (session-cleanup.ts:168-171). Capping
 * that path would turn a throttle into permanent memory loss. Only the Curator's
 * background sweep passes `budgeted: true` — it has no deadline, and the
 * watermark makes a mid-session stop resumable rather than lossy.
 */
export function archiveSessionMemories(
  sessionId: string,
  opts: { force?: boolean; budgeted?: boolean } = {},
): Promise<ArchiveResult> {
  const existing = inFlight.get(sessionId);
  if (existing) return existing;
  const p = doArchive(sessionId, opts).finally(() => inFlight.delete(sessionId));
  inFlight.set(sessionId, p);
  return p;
}

async function doArchive(
  sessionId: string,
  opts: { force?: boolean; budgeted?: boolean },
): Promise<ArchiveResult> {
  const db = getDb();
  const session = db.prepare(`
    SELECT id, title, agent_id, source, message_count, archived_at,
           archived_message_count, archived_message_id
    FROM sessions WHERE id = ?
  `).get(sessionId) as SessionRow | undefined;

  if (!session) {
    return { ok: false, skipped: true, extracted: 0, exchanges: 0, reason: 'no_such_session' };
  }

  // rowid tiebreaks created_at, which is only second-resolution — without it the
  // order of a same-second burst is undefined and the watermark cut is unstable.
  const messages = db.prepare(`
    SELECT id, role, content, agent_id, created_at
    FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC
  `).all(sessionId) as MessageRow[];

  // Empty session — nothing to extract; stamp it so cleanup can proceed.
  if (messages.length === 0) {
    stampArchived(sessionId, session.message_count, null);
    return { ok: true, skipped: false, extracted: 0, exchanges: 0 };
  }

  const slice = opts.force
    ? { fresh: messages, seedUser: '', full: true }
    : sliceUnarchived(messages, {
        id:    session.archived_message_id,
        count: session.archived_message_count ?? 0,
      });

  // Everything already extracted. Re-stamp so the Curator's dirty clause
  // (message_count > archived_message_count) stops re-selecting this session.
  if (slice.fresh.length === 0) {
    stampArchived(sessionId, session.message_count, messages[messages.length - 1].id);
    return { ok: true, skipped: true, extracted: 0, exchanges: 0, reason: 'already_archived' };
  }

  const inputs = buildExchangeInputs(session, slice.fresh, slice.seedUser);

  // New turns, but no assistant content among them → nothing to extract. Stamp
  // so we never pay to look at these same messages again.
  if (inputs.length === 0) {
    stampArchived(sessionId, session.message_count, messages[messages.length - 1].id);
    return { ok: true, skipped: false, extracted: 0, exchanges: 0 };
  }

  // Budget gate for the background sweep. Checked before the first extract() so
  // an exhausted budget costs one DB read instead of an LLM call per exchange.
  // Returns skipped:true so the Curator counts it as "not reached this run"
  // rather than a failure, and leaves archived_message_count untouched so the
  // session stays dirty and is picked up again next sweep.
  if (opts.budgeted) {
    const b = await checkMemoryWriteBudget(sessionId);
    if (!b.allowed) {
      logger.info('session-archiver: write budget exhausted — deferring session', {
        sessionId, reason: b.reason, observed: b.observed, cap: b.cap,
      });
      return {
        ok: true, skipped: true, extracted: 0, exchanges: 0, reason: 'write_budget',
      };
    }
  }

  let extracted = 0;
  let failed = false;
  // Budget ran out partway through this transcript. Distinct from `failed`: the
  // run was clean, it simply stopped early, so it must not be logged as a
  // failure — but it must not stamp the session archived either.
  let budgetStopped = false;
  // Last message whose every window extracted cleanly, with no failure before
  // it. Advancing to this on a PARTIAL failure turns a retry from "re-read the
  // whole transcript" into "resume where it broke".
  let lastGood: string | null = null;
  // A long assistant turn becomes several windows. A message only counts as
  // archived once ALL of its windows are done, so commit it at the boundary.
  let curId: string | null = null;
  let curOk = true;

  for (const { messageId, input } of inputs) {
    if (messageId !== curId) {
      if (curId && curOk && !failed) lastGood = curId;
      curId = messageId;
      curOk  = true;
    }
    if (opts.budgeted) {
      const b = await checkMemoryWriteBudget(sessionId);
      if (!b.allowed) {
        budgetStopped = true;
        logger.info('session-archiver: write budget exhausted mid-transcript — resuming next sweep', {
          sessionId, extracted, reason: b.reason, observed: b.observed, cap: b.cap,
        });
        break;
      }
    }
    try {
      const memory = await extract(input);
      if (!memory) continue;                                  // not memorable / below threshold
      if (await isDuplicateMemory(memory)) continue;          // already captured

      const row = await indexMemory({
        type:       memory.type,
        title:      memory.title,
        summary:    memory.summary,
        tags:       memory.tags,
        importance: memory.importance,
        salience:   initialSalience(memory.importance),
        agent_id:   input.agent_id ?? null,
        session_id: sessionId,
      });

      // Graph-lite: attach entities + relationships extracted alongside the memory.
      // Mirrors ingestExchange() logic — best-effort, must not affect failed flag.
      if (config.memoryGraph.enabled && (memory.entities?.length || memory.relationships?.length)) {
        try {
          await attachMemoryGraph({
            memoryId:      row.id,
            entities:      memory.entities,
            relationships: memory.relationships,
          });
        } catch (err) {
          logger.warn('session-archiver: graph attach failed', {
            sessionId, error: (err as Error).message,
          });
        }
      }

      extracted++;
      recordMemoryWrite(sessionId);
    } catch (err) {
      curOk  = false;
      failed = true;
      logger.warn('session-archiver: exchange extraction failed', {
        sessionId, error: (err as Error).message,
      });
    }
  }
  // `budgetStopped` excludes curId on purpose: the break can land between two
  // windows of the same message, and a message only counts as archived once all
  // of its windows are done. Worst case we re-read one message next sweep, which
  // the duplicate check absorbs.
  if (curId && curOk && !failed && !budgetStopped) lastGood = curId;

  if (!failed && !budgetStopped) {
    // Clean run: the watermark is the last message we read, assistant or not —
    // re-reading a trailing user turn would buy nothing.
    stampArchived(sessionId, session.message_count, slice.fresh[slice.fresh.length - 1].id);
  } else if (lastGood) {
    // Partial failure: advance the watermark over the clean prefix but leave
    // archived_message_count alone, so the Curator still sees the session as
    // dirty and resumes from the break instead of restarting the transcript.
    advanceWatermarkOnly(sessionId, lastGood);
  }

  try {
    logHive(
      'session_archived',
      `session-archiver: ${extracted} memory(ies) from session ${sessionId}`,
      session.agent_id ?? undefined,
      {
        session_id: sessionId, source: session.source, extracted,
        exchanges: inputs.length, complete: !failed,
        messages_read: slice.fresh.length, full_reread: slice.full,
      },
    );
  } catch { /* best-effort */ }

  return {
    ok: !failed,
    skipped: false,
    extracted,
    exchanges: inputs.length,
    // `failed` wins the label: a partial failure is the more actionable fact,
    // and it already leaves the session dirty for the same retry path.
    reason: failed ? 'partial_failure' : budgetStopped ? 'write_budget' : undefined,
  };
}

function stampArchived(sessionId: string, messageCount: number, lastMessageId: string | null): void {
  getDb().prepare(`
    UPDATE sessions
    SET archived_at            = strftime('%Y-%m-%dT%H:%M:%SZ','now'),
        archived_message_count = ?,
        archived_message_id    = COALESCE(?, archived_message_id)
    WHERE id = ?
  `).run(messageCount, lastMessageId, sessionId);
}

/** Move the resume point forward without declaring the session archived. */
function advanceWatermarkOnly(sessionId: string, lastMessageId: string): void {
  try {
    getDb().prepare('UPDATE sessions SET archived_message_id = ? WHERE id = ?')
      .run(lastMessageId, sessionId);
  } catch (err) {
    // Non-fatal: worst case the next sweep re-reads from the old point, which
    // is today's behaviour. Bookkeeping must never fail an archive run.
    logger.warn('session-archiver: failed to advance watermark', {
      sessionId, error: (err as Error).message,
    });
  }
}

/**
 * Walk the message list and produce one ExtractInput per assistant turn,
 * paired with the nearest preceding user turn. An over-long single assistant
 * message is split into ASSISTANT_WINDOW-sized windows so no content is lost.
 */
export function buildExchangeInputs(
  session: SessionRow,
  messages: MessageRow[],
  seedUser = '',
): Array<{ messageId: string; input: ExtractInput }> {
  const inputs: Array<{ messageId: string; input: ExtractInput }> = [];
  let lastUser = seedUser;
  for (const m of messages) {
    if (m.role === 'assistant') {
      const content = (m.content ?? '').trim();
      if (!content) continue;
      // Incomplete-turn provenance is computed on the WHOLE message and then
      // carried onto every window derived from it. The bail marker is appended
      // by the provider, so it lands in the LAST window only — letting extract()
      // self-detect per window would leave 18 of 19 windows on a 113KB turn
      // (the largest observed) looking like a completed answer. See
      // memory/incomplete-turn.ts.
      const turnIncomplete = isIncompleteTurnText(content);
      for (let off = 0; off < content.length; off += ASSISTANT_WINDOW) {
        inputs.push({ messageId: m.id, input: {
          source:         'chat',
          agent_id:       m.agent_id ?? session.agent_id ?? null,
          agent_name:     null,
          session_id:     session.id,
          user_text:      lastUser,
          assistant_text: content.slice(off, off + ASSISTANT_WINDOW),
          context_hint:   `archived session: ${session.title ?? session.id}`,
          turn_incomplete: turnIncomplete,
        } });
      }
    } else {
      // user / system turn — remember as context for the next assistant turn
      lastUser = (m.content ?? '').slice(0, 4000);
    }
  }
  return inputs;
}

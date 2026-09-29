// Late delivery for synchronous agent hand-offs that outran their await.
//
// The gap this closes — measured on the live corpus 2026-09-29, 30-day window:
//   173 `agent_message_sent`, 24 `agent_message_timeout` (13.9%).
//   Of those 24 timeouts, 21 LATER COMPLETED SUCCESSFULLY with real answers
//   (1,053-17,201 chars); only 3 genuinely failed.
// So the peer did the work, `message_agent`'s `persisted` promise wrote the
// answer to agent_messages... and nothing ever handed it back to the caller.
// The caller's turn had already returned `timedOut:true` and ended. The result
// sat in the DB unread.
//
// Downstream symptoms that traced back here:
//   * "agents go dark"  — the answer exists but never reaches the caller.
//   * "they repeat a loop" — the caller, having received nothing, re-sends the
//     same question on its next turn, spawning a duplicate overlapping peer
//     turn (exactly what the timeout `hint` warns against, but the hint only
//     helps if the caller gets another turn AND remembers the messageId).
//
// run-continuation.ts covers a backgrounded MAIN turn; subtask-continuation.ts
// covers run_subtask. Neither fires for message_agent / execute_now — those
// settle on a promise inside the caller's turn, not on run:terminal or
// taskEvents — so this is the third, missing leg.
//
// Distinct from handoff-recovery.ts: that module handles PROCESS RESTART (the
// in-memory promise evaporated, so it harvests the peer's session read-only).
// This module handles the far more common case where the process is alive and
// the promise DOES resolve — just after the caller stopped listening. The two
// share the `handoff_deliveries` ledger so they can never both deliver.

import {
  getRun, getLatestRunForSession, getAgentById, saveMessage,
  sessionHasActiveRun, startRun, endRun, markHandoffDelivered,
  type RunRecord,
} from '../db';
import { runEvents, type RunTerminalEvent } from './event-bus';
import type { MetaEvent } from '../agent/alfred';
import { logger } from '../utils/logger';
import { logHive } from './hive-mind';

// Opt-out, not opt-in: a late answer that is silently dropped is strictly worse
// than one delivered a few minutes late, which is the behaviour being replaced.
const ENABLED = process.env.HANDOFF_CONTINUATION_ENABLED !== 'false';

// A peer answer this short is a stub/error echo, not something worth waking the
// caller for. Matches the spirit of subtask-continuation's PRODUCTIVE_MIN_CHARS.
const MIN_USEFUL_CHARS = 40;

export interface LateHandoffInput {
  /** agent_messages row id — also the idempotency key for the delivery ledger. */
  messageId:        string;
  callerSessionId:  string | null;
  callerAgentId:    string | null;
  callerRunId:      string | null;
  /** Agent that produced the answer (attribution for the saved message). */
  peerAgentId:      string | null;
  peerName:         string;
  /** The peer's answer, or the failure text when ok=false. */
  response:         string;
  ok:               boolean;
}

// Namespaced so a message id can never collide with a handoff_recovery id in
// the shared `handoff_deliveries` ledger.
const ledgerKey = (messageId: string) => `late-handoff:${messageId}`;

// Callers whose session had a live run when the answer landed. Firing a second
// chatStream into a session that is mid-turn interleaves two assistant streams
// in one transcript, so we park and flush on run:terminal instead — the same
// approach subtask-continuation uses for the identical collision.
const parked = new Map<string, LateHandoffInput>();

function parseDeliveryTarget(run: RunRecord | null | undefined) {
  if (!run?.delivery_target) return null;
  try {
    const t = JSON.parse(run.delivery_target) as Record<string, unknown>;
    if (typeof t.channelId !== 'string') return null;
    return {
      botId:     typeof t.botId  === 'string' ? t.botId  : undefined,
      channelId: t.channelId,
      userId:    typeof t.userId === 'string' ? t.userId : undefined,
    };
  } catch {
    return null;
  }
}

function collectMedia() {
  const images: Array<{ url: string; alt: string; caption?: string }> = [];
  const files:  Array<{ url: string; filename: string; mime: string; size: number; caption?: string }> = [];
  const onMeta = (e: MetaEvent) => {
    if (e.type === 'agent_image') images.push({ url: e.url, alt: e.alt, caption: e.caption });
    else if (e.type === 'agent_file') files.push({ url: e.url, filename: e.filename, mime: e.mime, size: e.size, caption: e.caption });
  };
  return { images, files, onMeta };
}

/**
 * Deliver a hand-off answer that arrived after the caller's await gave up.
 *
 * Ordering is deliberate and non-negotiable: the peer's answer is PERSISTED to
 * the caller's session BEFORE the continuation turn is attempted. Persisting is
 * the part that actually repairs context — it puts the answer back where the
 * caller's next turn will read it, so even if the continuation turn fails (model
 * down, Discord 500, process restart) the work is never lost and the caller
 * cannot re-ask blind. The continuation turn is the nice-to-have on top.
 *
 * Best-effort throughout: this runs detached off a settled promise, so throwing
 * here would surface as an unhandled rejection with no caller to catch it.
 */
export async function deliverLateHandoff(input: LateHandoffInput): Promise<void> {
  if (!ENABLED) return;
  if (!input.callerSessionId) return;           // nowhere to deliver
  if (!input.response?.trim()) return;

  // Atomic once-only claim. INSERT OR IGNORE returns false if another path
  // (handoff-recovery after a restart, or a duplicate settle) already delivered.
  if (!markHandoffDelivered(ledgerKey(input.messageId), input.callerSessionId)) {
    logger.debug('handoff-continuation: already delivered, skipping', { messageId: input.messageId });
    return;
  }

  // 1) Repair context first — unconditionally, even for failures. A caller that
  //    knows the hand-off failed will not re-send it; a caller that knows
  //    nothing will.
  const body = input.ok
    ? `[Late hand-off result from ${input.peerName}]\n\n${input.response}`
    : `[Hand-off to ${input.peerName} failed]\n\n${input.response}`;
  try {
    saveMessage(input.callerSessionId, 'assistant', body, input.peerAgentId ?? undefined);
  } catch (err) {
    logger.warn('handoff-continuation: failed to persist late result', {
      messageId: input.messageId, error: (err as Error).message,
    });
  }

  logHive('handoff_late_delivered',
    `handoff-continuation: ${input.peerName} answered after the caller's await timed out (${input.response.length} chars, ok=${input.ok})`,
    input.callerAgentId ?? undefined,
    { messageId: input.messageId, sessionId: input.callerSessionId, ok: input.ok });

  // A stub or short error echo is already captured in the transcript above;
  // waking the caller for it just burns a turn.
  if (!input.ok || input.response.trim().length < MIN_USEFUL_CHARS) return;

  // 2) Park if the caller is mid-turn — flushed by the run:terminal listener.
  if (sessionHasActiveRun(input.callerSessionId)) {
    parked.set(input.callerSessionId, input);
    logger.debug('handoff-continuation: caller session busy, parked', { sessionId: input.callerSessionId });
    return;
  }

  await fireContinuation(input);
}

async function fireContinuation(input: LateHandoffInput): Promise<void> {
  const sessionId = input.callerSessionId;
  if (!sessionId || !input.callerAgentId) return;

  const agentRecord = getAgentById(input.callerAgentId);
  if (!agentRecord || agentRecord.status !== 'active') return;
  if (agentRecord.provider === 'mcp') return;   // proxies externally

  const sourceRun = (input.callerRunId ? getRun(input.callerRunId) : null)
    ?? getLatestRunForSession(sessionId);

  const continuationRunId = startRun({
    origin:            'handoff-continuation',
    sessionId,
    initiatingAgentId: input.callerAgentId,
    parentRunId:       sourceRun?.id ?? null,
    userMessage:       '[handoff-late-result]',
    deliveryTarget:    parseDeliveryTarget(sourceRun) as unknown as Record<string, unknown> | null,
  });

  const continuationContext =
    `[HAND-OFF ANSWER ARRIVED LATE] You previously called message_agent on ${input.peerName} and the call ` +
    `returned timedOut — but ${input.peerName} was never cancelled and has now finished. Their answer is saved ` +
    `as the most recent message in this conversation. Do NOT message ${input.peerName} again about this; you ` +
    `already have the answer. The user is waiting and has NOT sent a new message, so deliver the actual result ` +
    `now, using ${input.peerName}'s answer plus your own knowledge. Be concise.`;

  // Lazy: alfred pulls in tools/adapters/openai -> tools/registry, and registry
  // is what calls INTO this module. A static import would close that cycle at
  // module-eval time. It also keeps this file cheap enough to load in a unit
  // test without booting the whole agent stack.
  const { chatStream } = await import('../agent/alfred');

  let output = '';
  const media = collectMedia();
  try {
    await chatStream(
      '[handoff-late-result]',
      sessionId,
      (chunk) => { output += chunk; },
      agentRecord.system_prompt ?? '',
      input.callerAgentId,
      media.onMeta,
      undefined,               // attachments
      continuationContext,     // extraSystemContext
      continuationRunId,
      undefined,               // signal
      true,                    // suppressUserMessage — don't persist the synthetic prompt
    );
    endRun(continuationRunId, { status: 'done', final_output: output });
  } catch (err) {
    // endRun is itself DB work and can throw (SQLITE_BUSY under concurrent
    // agents); swallow it so a bookkeeping failure cannot mask the real error.
    try { endRun(continuationRunId, { status: 'error', error_text: String(err) }); } catch { /* best-effort */ }
    logger.warn('handoff-continuation: chatStream failed', { sessionId, continuationRunId, err: String(err) });
    return;
  }

  if (sourceRun?.origin === 'discord') {
    const target = parseDeliveryTarget(sourceRun);
    if (target) {
      const { postToChannel, postMediaToChannel } = await import('../integrations/discord-bot');
      if (media.images.length || media.files.length) {
        const res = await postMediaToChannel(target.botId, target.channelId, media.images, media.files);
        if (!res.ok) logger.warn('handoff-continuation: discord media delivery failed', { sessionId, err: res.error });
      }
      if (output.trim()) {
        const res = await postToChannel(target.botId, target.channelId, output, { mentionUserId: target.userId });
        if (!res.ok) logger.warn('handoff-continuation: discord post failed', { sessionId, err: res.error });
      }
    }
  }
}

/**
 * Flush hand-off answers that landed while the caller was mid-turn.
 * Call once from server startup alongside startRunContinuation().
 */
export function startHandoffContinuation(): void {
  if (!ENABLED) {
    logger.info('handoff-continuation: disabled via HANDOFF_CONTINUATION_ENABLED=false');
    return;
  }
  runEvents.on('run:terminal', (e: RunTerminalEvent) => {
    // RunTerminalEvent carries only runId/status — resolve the session ourselves.
    const sessionId = getRun(e.runId)?.session_id ?? null;
    if (!sessionId) return;
    const pending = parked.get(sessionId);
    if (!pending) return;
    // Never let the continuation turn re-trigger its own flush.
    if (getRun(e.runId)?.origin === 'handoff-continuation') return;
    parked.delete(sessionId);
    // Its own turn just ended; a sibling may still be live.
    if (sessionHasActiveRun(sessionId)) { parked.set(sessionId, pending); return; }
    fireContinuation(pending).catch(err =>
      logger.warn('handoff-continuation: parked flush threw', { sessionId, err: String(err) }));
  });
  logger.info('handoff-continuation: subscribed to run:terminal');
}

/** Test seam — inspect parked state without exporting the Map itself. */
export function _parkedCountForTest(): number { return parked.size; }

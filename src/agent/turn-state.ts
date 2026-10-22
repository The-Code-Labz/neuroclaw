// Per-session turn state — pure in-memory bookkeeping for the dashboard
// chat reliability overhaul (v3.2). Tracks whether an agent's current turn is
// still running, what it's currently doing, and which turn (loop iteration)
// it's on. The heartbeat emitter (heartbeat.ts) reads this; the compactor
// gates on isTurnFinished() so it never fires mid-loop; the route's stop
// handler calls markTurnDone(... 'stopped' ...).
//
// One entry per session — multiple parallel sessions are independent. There
// is no on-disk projection; persistence lives in the runs table (the
// heartbeat writes current_activity / partial_output / turn_number there).
//
// Lifecycle:
//   startTurn()       — at the top of chatStream / orchestrateMultiAgent
//   updateActivity()  — before each LLM call / before each tool dispatch
//   bumpTurn()        — at the bottom of each loop iteration
//   markTurnDone()    — when the loop exits cleanly OR on soft/hard cap OR
//                       on explicit /stop OR on error
//   clearTurn()       — in the `finally` block, so a stale state doesn't
//                       block the next turn's compactor

export type TurnSignal = 'done' | 'paused' | 'stopped';

export interface TurnState {
  sessionId:       string;
  runId:           string;
  agentId:         string;
  signal:          TurnSignal | null;     // null while still running
  reason?:         string;                // 'no_tool_calls' | 'soft_cap' | 'hard_cap' | 'user_stop' | 'error' | …
  turnNumber:      number;                // bumped per loop iteration
  startedAt:       number;                // Date.now()
  lastActivityAt:  number;                // Date.now() of most recent updateActivity()
  currentActivity: string;                // 'thinking' | 'tool: <name>' | 'waiting_llm' | …
  /**
   * Date.now() of the one history compaction allowed per registered turn.
   * undefined until the compactor passes its gate. See isCompactionSafe().
   */
  compactionGateUsedAt?: number;
}

const active = new Map<string, TurnState>();

export interface StartTurnInput {
  sessionId:       string;
  runId:           string;
  agentId:         string;
  turnNumber?:     number;
  startedAt?:      number;
  currentActivity?: string;
}

/** Register a new turn. Replaces any stale entry for the same session. */
export function startTurn(input: StartTurnInput): void {
  const now = Date.now();
  active.set(input.sessionId, {
    sessionId:       input.sessionId,
    runId:           input.runId,
    agentId:         input.agentId,
    signal:          null,
    turnNumber:      input.turnNumber ?? 0,
    startedAt:       input.startedAt ?? now,
    lastActivityAt:  now,
    currentActivity: input.currentActivity ?? 'thinking',
  });
}

/** Mark the turn finished. Subsequent isTurnFinished() returns true. */
export function markTurnDone(
  sessionId: string,
  signal: TurnSignal,
  reason?: string,
): void {
  const s = active.get(sessionId);
  if (!s) return;
  s.signal = signal;
  if (reason !== undefined) s.reason = reason;
  s.lastActivityAt = Date.now();
}

/**
 * True iff the turn has been explicitly marked done/paused/stopped, OR no
 * turn is registered at all (so the compactor can run on a freshly-loaded
 * session that has no active work). False while a turn is mid-flight.
 */
export function isTurnFinished(sessionId: string): boolean {
  const s = active.get(sessionId);
  if (!s) return true;            // no active turn → safe to run compactor
  return s.signal !== null;
}

/**
 * True when it is safe to splice this session's history array.
 *
 * WHY THIS IS NOT isTurnFinished(): the compactor runs ONCE per turn, from the
 * top of each chatStream* variant — after getOrCreateHistory(), before the
 * prompt build, before the agent `while` loop. But routes.ts calls startTurn()
 * before invoking the agent at all, so by the time the compactor asks, a turn
 * is always registered with signal === null. isTurnFinished() therefore
 * returned false on every single production call and compaction never ran —
 * 0 events with a real session_id in hive_mind, against 279 skip lines in three
 * days. The gate was defending against a mid-loop call site that does not exist.
 *
 * What the guard actually needs to prevent is a SECOND splice while the agent
 * loop holds a reference to the array. So: allow the first compaction of a
 * registered turn, refuse every later one until the turn is cleared or
 * restarted. A finished turn, or no turn at all (post-turn callback, Discord
 * path, diagnostics), stays permitted as before.
 *
 * Fails closed: an unrecognised second call is refused, not allowed.
 */
export function isCompactionSafe(sessionId: string): boolean {
  const s = active.get(sessionId);
  if (!s) return true;                        // no turn → safe (unchanged)
  if (s.signal !== null) return true;         // turn finished → safe (unchanged)
  return s.compactionGateUsedAt === undefined; // running → only the first call
}

/**
 * Record that the one permitted compaction for this turn has been taken.
 * Called the moment the compactor passes the gate — NOT on success — because
 * the hazard is the splice attempt itself, and a pass that produced no plan
 * must still consume the budget. No-op when no turn is registered.
 */
export function markCompactionGateUsed(sessionId: string): void {
  const s = active.get(sessionId);
  if (!s) return;
  s.compactionGateUsedAt = Date.now();
}

export function getTurnState(sessionId: string): TurnState | undefined {
  return active.get(sessionId);
}

/** Update what the agent is currently doing. No-op if no turn registered. */
export function updateActivity(sessionId: string, activity: string): void {
  const s = active.get(sessionId);
  if (!s) return;
  s.currentActivity = activity;
  s.lastActivityAt = Date.now();
}

/** Increment the per-turn loop iteration counter. */
export function bumpTurn(sessionId: string): void {
  const s = active.get(sessionId);
  if (!s) return;
  s.turnNumber += 1;
  s.lastActivityAt = Date.now();
}

/**
 * Drop the entry entirely. Call from the chatStream / orchestrate `finally`
 * block so a crashed turn doesn't leave a stale "thinking" state behind.
 *
 * If `runId` is provided, the entry is only deleted when it still belongs to
 * this run. This prevents A's cleanup from evicting B's state when two
 * requests for the same session are queued concurrently — without the guard,
 * B's heartbeat auto-stops (sees no state → isTurnFinished → true) and run B
 * gets swept as stale by the stale-run-sweeper even though it's still in-flight.
 */
export function clearTurn(sessionId: string, runId?: string): void {
  if (runId !== undefined) {
    const s = active.get(sessionId);
    if (s && s.runId !== runId) return; // another run already registered; leave it alone
  }
  active.delete(sessionId);
}

// ── Test / introspection helpers (not used in production code paths) ────────
/** Internal — for tests only. Wipes every entry. */
export function _resetAllTurns(): void {
  active.clear();
}
/** Internal — for diagnostics. Snapshot of live turns. */
export function _listActiveTurns(): TurnState[] {
  return [...active.values()];
}

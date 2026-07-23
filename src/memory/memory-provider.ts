// MemoryProvider abstraction (Hermes-inspired, P0 of the memory-provider
// refactor — see .planning/specs/2026-07-13-memory-provider-abstraction-and-curator.md).
//
// A MemoryProvider is a *memory* abstraction, not a *storage* abstraction. The
// low-level `MemoryStore` (sqlite/supabase) remains the DAO; a provider wraps it
// with a clean per-turn lifecycle:
//
//   initialize()   once per session (lazy)   → ok-to-use gate
//   prefetch()     before prompt build       → warm recall in the background
//   buildContextBlock() during prompt build  → formatted prompt block
//   syncTurn()     after the assistant reply → fire-and-forget extraction
//
// Exactly ONE external provider runs per agent turn (selected by
// `agents.memory_provider`), which prevents multi-backend write contention.

/** Everything a provider needs to know about the current turn. */
export interface MemoryContext {
  sessionId: string;
  agentId?: string;
  agentName?: string;
  userMessage: string;
}

/** One tool invocation captured from the completed turn. */
export interface ToolCallSnapshot {
  name: string;
  args?: unknown;
  ok?: boolean;
}

/** The completed turn handed to `syncTurn` for extraction. */
export interface TurnSnapshot {
  userText?: string;
  assistantText?: string;
  toolCalls?: ToolCallSnapshot[];
  source: 'chat' | 'task' | 'agent_result';
}

export interface MemoryProvider {
  /** Stable registry key (e.g. 'semantic', 'none'). */
  readonly name: string;

  /**
   * Called once per agent session (lazy). Returns whether the provider is
   * usable — a `false` return makes callers behave as if `none` were selected
   * for this turn (graceful degradation, never throws into chat).
   */
  initialize(ctx: MemoryContext): Promise<boolean>;

  /**
   * Warm anything the provider wants hot before the turn's prompt is built.
   * Fire-and-forget friendly — must not throw.
   */
  prefetch(ctx: MemoryContext): Promise<void>;

  /**
   * Return a prompt block (already formatted) for this turn, or '' when there is
   * nothing to inject. Must not throw.
   */
  buildContextBlock(ctx: MemoryContext): Promise<string>;

  /**
   * Persist the just-completed turn. Explicitly fire-and-forget: implementers
   * MUST NOT await heavy LLM extraction here — enqueue a background job
   * instead (mirrors the existing `ingestExchangeAsync` behavior). Must not
   * throw.
   */
  syncTurn(ctx: MemoryContext, turn: TurnSnapshot): Promise<void>;
}

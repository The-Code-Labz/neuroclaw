// SemanticMemoryProvider — the migrated default provider. It wraps the existing
// hybrid vector+FTS memory store (sqlite locally, `neuroclaw_kb` pgvector when
// MEMORY_BACKEND=supabase) behind the MemoryProvider lifecycle. It does NOT
// replace the low-level `MemoryStore` DAO — it reuses the exact same retrieval
// (`buildMemoryContextBlock`) and extraction (`ingestExchangeAsync`) paths that
// alfred.ts calls today, so behavior is byte-identical for existing agents.
//
// Backward compatibility: `MEMORY_BACKEND=supabase` continues to select the
// inner store via `getMemoryStore()`. This provider is a *type* selector, not a
// *backend* selector — the backend flag still drives the DAO underneath.

import type {
  MemoryProvider, MemoryContext, TurnSnapshot,
} from '../memory-provider';
import { getMemoryStore } from '../memory-store';
import {
  buildMemoryContextBlock, prefetchMemoryContext,
} from '../memory-tools';
import { ingestExchangeAsync } from '../memory-pipeline';

export class SemanticMemoryProvider implements MemoryProvider {
  readonly name = 'semantic';

  /** Lazy readiness check — resolving the store proves the backend is wired. */
  async initialize(_ctx: MemoryContext): Promise<boolean> {
    try {
      await getMemoryStore();
      return true;
    } catch {
      return false;
    }
  }

  /** Kick off recall in the background so it overlaps routing/setup. */
  async prefetch(ctx: MemoryContext): Promise<void> {
    try {
      if (!ctx.userMessage?.trim()) return;
      prefetchMemoryContext({ query: ctx.userMessage, agentId: ctx.agentId ?? null });
    } catch { /* best-effort — recall must never break the turn */ }
  }

  /**
   * Reuse the existing retrieval→markdown path. Returns the formatted block or
   * an empty string when there is nothing relevant to recall.
   */
  async buildContextBlock(ctx: MemoryContext): Promise<string> {
    try {
      if (!ctx.userMessage?.trim()) return '';
      const content = await buildMemoryContextBlock({
        query: ctx.userMessage,
        agentId: ctx.agentId ?? null,
      });
      return content.trim();
    } catch {
      return '';
    }
  }

  /** Fire-and-forget: enqueue the completed turn for background extraction. */
  async syncTurn(ctx: MemoryContext, turn: TurnSnapshot): Promise<void> {
    try {
      const assistantText = turn.assistantText ?? '';
      if (!assistantText.trim()) return;   // nothing meaningful to remember
      ingestExchangeAsync({
        source: turn.source,
        agent_id: ctx.agentId ?? null,
        agent_name: ctx.agentName ?? null,
        session_id: ctx.sessionId,
        user_text: turn.userText,
        assistant_text: assistantText,
      });
    } catch { /* best-effort */ }
  }
}

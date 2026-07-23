// NoneMemoryProvider — a no-op provider for agents that must not recall or
// persist memory (chat-mode, security-isolated / air-gapped sub-agents). Every
// hook is inert: zero recall, zero extraction, zero prompt injection.

import type {
  MemoryProvider, MemoryContext, TurnSnapshot,
} from '../memory-provider';

export class NoneMemoryProvider implements MemoryProvider {
  readonly name = 'none';
  async initialize(_ctx: MemoryContext): Promise<boolean> { return true; }
  async prefetch(_ctx: MemoryContext): Promise<void> { /* no-op */ }
  async buildContextBlock(_ctx: MemoryContext): Promise<string> { return ''; }
  async syncTurn(_ctx: MemoryContext, _turn: TurnSnapshot): Promise<void> { /* no-op */ }
}

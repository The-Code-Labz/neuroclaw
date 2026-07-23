// Tests for the MemoryProvider abstraction: registry resolution, the `none`
// no-op provider, and a DB-free lifecycle round-trip via a mock provider.
//   npx tsx --test src/memory/memory-provider.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  MemoryProvider, MemoryContext, TurnSnapshot,
} from './memory-provider';
import {
  getMemoryProvider, listMemoryProviderNames, DEFAULT_MEMORY_PROVIDER, MEMORY_PROVIDERS,
  fleetDefaultProvider,
} from './providers';
import { NoneMemoryProvider } from './providers/none-memory-provider';

const CTX: MemoryContext = { sessionId: 's1', agentId: 'a1', agentName: 'Tester', userMessage: 'what did we decide?' };

test('registry: exposes semantic + none, semantic is the default', () => {
  const names = listMemoryProviderNames();
  assert.ok(names.includes('semantic'));
  assert.ok(names.includes('none'));
  assert.equal(DEFAULT_MEMORY_PROVIDER, 'semantic');
});

test('getMemoryProvider: exact match, case-insensitive, and unknown fallback', () => {
  assert.equal(getMemoryProvider('none').name, 'none');
  assert.equal(getMemoryProvider('SEMANTIC').name, 'semantic');
  assert.equal(getMemoryProvider(undefined).name, DEFAULT_MEMORY_PROVIDER);
  assert.equal(getMemoryProvider('does-not-exist').name, DEFAULT_MEMORY_PROVIDER, 'unknown → fallback, never throws');
});

test('fleetDefaultProvider: honors MEMORY_PROVIDER env, empty name resolves to it', () => {
  const prev = process.env.MEMORY_PROVIDER;
  try {
    process.env.MEMORY_PROVIDER = 'none';
    assert.equal(fleetDefaultProvider(), 'none');
    assert.equal(getMemoryProvider(undefined).name, 'none', 'empty agent name follows fleet default');
    assert.equal(getMemoryProvider('semantic').name, 'semantic', 'explicit agent choice still wins');

    process.env.MEMORY_PROVIDER = 'bogus-value';
    assert.equal(fleetDefaultProvider(), DEFAULT_MEMORY_PROVIDER, 'bogus fleet default → hard floor');
  } finally {
    if (prev === undefined) delete process.env.MEMORY_PROVIDER;
    else process.env.MEMORY_PROVIDER = prev;
  }
});

test('none provider: inert across the whole lifecycle', async () => {
  const none = new NoneMemoryProvider();
  assert.equal(await none.initialize(CTX), true);
  await none.prefetch(CTX);                                   // no throw
  assert.equal(await none.buildContextBlock(CTX), '');         // zero recall
  await none.syncTurn(CTX, { source: 'chat', assistantText: 'x' }); // zero extraction
});

test('registry instances are shared singletons (stateless wrappers)', () => {
  assert.equal(getMemoryProvider('none'), MEMORY_PROVIDERS.none);
  assert.equal(getMemoryProvider('semantic'), MEMORY_PROVIDERS.semantic);
});

// ── DB-free lifecycle round-trip via a mock provider ────────────────────────
// Validates the MemoryProvider *contract* without a live Supabase/SQLite store:
// prefetch warms, buildContextBlock returns formatted text, and syncTurn
// records the completed turn.

class FakeSemanticProvider implements MemoryProvider {
  readonly name = 'fake';
  store: Array<{ userText?: string; assistantText?: string }> = [];
  prefetched = false;
  async initialize(_ctx: MemoryContext): Promise<boolean> { return true; }
  async prefetch(_ctx: MemoryContext): Promise<void> { this.prefetched = true; }
  async buildContextBlock(_ctx: MemoryContext): Promise<string> {
    // Echo back what we "remembered" so the round-trip is observable.
    const recalled = this.store.map((t) => t.assistantText).filter(Boolean).join('; ');
    if (!recalled) return '';
    return `## Recall\n${recalled}`;
  }
  async syncTurn(_ctx: MemoryContext, turn: TurnSnapshot): Promise<void> {
    this.store.push({ userText: turn.userText, assistantText: turn.assistantText });
  }
}

test('lifecycle round-trip: prefetch → syncTurn → buildContextBlock recalls it', async () => {
  const p = new FakeSemanticProvider();

  // Turn 1 — nothing remembered yet.
  assert.equal(await p.initialize(CTX), true);
  await p.prefetch(CTX);
  assert.equal(p.prefetched, true);
  assert.equal(await p.buildContextBlock(CTX), '', 'cold: no recall');

  // Persist a turn.
  await p.syncTurn(CTX, { source: 'chat', userText: 'remember X', assistantText: 'noted: X' });

  // Turn 2 — the block now surfaces the persisted fact.
  const block = await p.buildContextBlock(CTX);
  assert.ok(block, 'warm: recall present');
  assert.match(block, /noted: X/);
});

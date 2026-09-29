/**
 * Guard: the LIVE (catalog) context-window tier and its precedence rules.
 *
 * Why this exists — resolveContextWindow() now has four tiers, and the two
 * failure modes are silent in opposite directions:
 *
 *   - A live window that does NOT win means we keep compacting against a static
 *     guess. MEASURED on this fleet: bumblebee/qwen3-8b guessed 128,000 via the
 *     'qwen' catch-all against a real 12,288 window, so the 70% trigger sat at
 *     89,600 tokens — past the wall, i.e. compaction could never fire at all.
 *
 *   - A live window that wins TOO EAGERLY (e.g. by prefix-matching like the
 *     static table does) asserts a wrong number on a model nobody declared one
 *     for. On the gateway lane that value becomes CLAUDE_CODE_MAX_CONTEXT_TOKENS
 *     with autocompact disabled, converting a soft compaction into a hard 400.
 *
 * These run WITHOUT a database: the tier is injected, so the precedence logic is
 * testable in isolation from whatever the live catalog happens to hold.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveContextWindow, classifyContextWindow,
  setCatalogContextWindows, getCatalogContextWindowCount,
} from './context-compactor';

const FALLBACK = 4242;

beforeEach(() => setCatalogContextWindows([]));   // always start from "no live data"

test('empty catalog is a no-op — static table behaviour is unchanged', () => {
  assert.equal(getCatalogContextWindowCount(), 0);
  assert.equal(resolveContextWindow('claude-sonnet-5', FALLBACK), 1_000_000);
  assert.equal(resolveContextWindow('totally-unknown', FALLBACK), FALLBACK);
  assert.equal(classifyContextWindow('claude-sonnet-5', FALLBACK).kind, 'specific');
});

test('a live window beats the static catch-all (the qwen3-8b bug)', () => {
  // Real values: the 'qwen' catch-all guesses 128k; the backend declares 12,288.
  assert.equal(resolveContextWindow('bumblebee/qwen3-8b', FALLBACK), 128_000);
  setCatalogContextWindows([['bumblebee/qwen3-8b', 12_288]]);
  assert.equal(resolveContextWindow('bumblebee/qwen3-8b', FALLBACK), 12_288);
  assert.equal(classifyContextWindow('bumblebee/qwen3-8b', FALLBACK).kind, 'catalog');
});

test('a live window beats even a model-SPECIFIC static row', () => {
  // The backend's own number outranks our hand-maintained table, always.
  setCatalogContextWindows([['claude-sonnet-5', 250_000]]);
  assert.equal(resolveContextWindow('claude-sonnet-5', FALLBACK), 250_000);
});

test('provider prefix is stripped on BOTH sides of the lookup', () => {
  setCatalogContextWindows([['bumblebee/qwen-abliterated', 49_152]]);
  assert.equal(resolveContextWindow('bumblebee/qwen-abliterated', FALLBACK), 49_152);
  assert.equal(resolveContextWindow('qwen-abliterated', FALLBACK), 49_152);
  assert.equal(resolveContextWindow('OTHER/Qwen-Abliterated', FALLBACK), 49_152);  // case-insensitive
});

test('catalog matching is EXACT — never prefix-extended', () => {
  // The static table prefix-matches, and that is exactly how grok-4.7 silently
  // ran on the 256k 'grok-4' row. The live tier must not repeat it: a declared
  // window is a claim about ONE id, so a longer id falls through to the static
  // path rather than inheriting a number nobody declared for it.
  setCatalogContextWindows([['qwen3-8b', 12_288]]);
  assert.equal(resolveContextWindow('qwen3-8b-instruct', FALLBACK), 128_000); // 'qwen' catch-all, not 12_288
  assert.notEqual(classifyContextWindow('qwen3-8b-instruct', FALLBACK).kind, 'catalog');
});

test('garbage windows are rejected, not stored', () => {
  setCatalogContextWindows([
    ['a', 0], ['b', -1], ['c', NaN], ['d', Infinity], ['', 100], ['e', 8_192],
  ]);
  assert.equal(getCatalogContextWindowCount(), 1);            // only 'e' survived
  assert.equal(resolveContextWindow('a', FALLBACK), FALLBACK); // 0 must not assert "no window"
  assert.equal(resolveContextWindow('e', FALLBACK), 8_192);
});

test('setCatalogContextWindows REPLACES, so a shrunk window propagates', () => {
  // A backend reconfigured DOWN is the dangerous direction: keeping the old,
  // larger value would push the trigger past the new wall.
  setCatalogContextWindows([['m', 49_152]]);
  assert.equal(resolveContextWindow('m', FALLBACK), 49_152);
  setCatalogContextWindows([['m', 16_384]]);
  assert.equal(resolveContextWindow('m', FALLBACK), 16_384);
  setCatalogContextWindows([]);
  assert.equal(resolveContextWindow('m', FALLBACK), FALLBACK); // back to static/fallback
});

test('a catalog hit is NOT recorded as a weak resolution', async () => {
  // 'catalog' is the strongest tier. If it were recorded, the fleet-drift
  // detector would warn loudest about the models it just resolved correctly.
  const { getWeakCtxResolutions } = await import('./context-compactor');
  setCatalogContextWindows([['bumblebee/qwen3-8b', 12_288]]);
  const before = getWeakCtxResolutions().find(r => r.model === 'qwen3-8b')?.count ?? 0;
  resolveContextWindow('bumblebee/qwen3-8b', FALLBACK);
  const after = getWeakCtxResolutions().find(r => r.model === 'qwen3-8b')?.count ?? 0;
  assert.equal(after, before);
});

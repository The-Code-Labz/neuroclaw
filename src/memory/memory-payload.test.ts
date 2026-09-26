/**
 * Payload-shape tests for `search_memory`.
 *
 * WHY THIS FILE EXISTS
 * `search_memory` is in COMPRESSION_EXEMPT_TOOLS — its result reaches the model
 * byte-identical, so payload SHAPE is the only lever on its token cost. A
 * measured call was 10,280–11,711 tokens, more than the entire 32-tool schema
 * array. Over half was the same data serialised twice.
 *
 * The de-duplication is only SAFE because of one invariant: every hit appears
 * in exactly one of the four category arrays, so the union of the four IS
 * `raw`. If that ever stops holding, dropping `raw` starts silently hiding
 * memories from the model. That invariant is pinned first, because it is the
 * load-bearing one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  categorize, toAgentFacing,
  type RetrievalHit, type CategorizedRetrieval,
} from './memory-retriever';

function hit(type: string, title: string): RetrievalHit {
  return { source: 'supabase', type, title, summary: `s-${title}`, score: 0.5, memory_id: `id-${title}` };
}

// Every type the switch names, plus two it does NOT, to exercise `default`.
const MIXED: RetrievalHit[] = [
  hit('procedural', 'a'), hit('procedure', 'b'),
  hit('insight', 'c'),    hit('semantic', 'd'),
  hit('preference', 'e'),
  hit('episodic', 'f'),   hit('working', 'g'),
  hit('project', 'h'),    hit('totally-novel-type', 'i'),
];

// ── THE load-bearing invariant ───────────────────────────────────────────────

test('INVARIANT: union of the four categories === raw (no hit is exclusive to raw)', () => {
  const c = categorize('q', MIXED);
  const union = [...c.memory, ...c.procedures, ...c.insights, ...c.preferences];

  assert.equal(union.length, c.raw.length,
    'a hit exists in raw but in NO category — dropping raw would hide it from the model');

  const unionIds = new Set(union.map(h => h.memory_id));
  for (const h of c.raw) {
    assert.ok(unionIds.has(h.memory_id), `hit ${h.memory_id} is in raw but in no category`);
  }
  assert.equal(unionIds.size, MIXED.length, 'a hit was duplicated across categories');
});

test('INVARIANT: an unrecognised type still lands in a category (default branch)', () => {
  const c = categorize('q', [hit('a-type-nobody-has-seen', 'x')]);
  const union = [...c.memory, ...c.procedures, ...c.insights, ...c.preferences];
  assert.equal(union.length, 1, 'novel type fell through every branch and was lost');
  assert.equal(union[0].title, 'x');
});

test('categorize routes each known type to its documented bucket', () => {
  const c = categorize('q', MIXED);
  assert.deepEqual(c.procedures.map(h => h.title),  ['a', 'b']);
  assert.deepEqual(c.insights.map(h => h.title),    ['c', 'd']);
  assert.deepEqual(c.preferences.map(h => h.title), ['e']);
  assert.deepEqual(c.memory.map(h => h.title),      ['f', 'g', 'h', 'i']);
});

// ── toAgentFacing projection ─────────────────────────────────────────────────

test('toAgentFacing drops raw', () => {
  const lean = toAgentFacing(categorize('q', MIXED));
  assert.equal('raw' in lean, false, 'raw survived into the agent-facing payload');
});

test('toAgentFacing preserves every category, the query and the total', () => {
  const c = categorize('my-query', MIXED);
  const lean = toAgentFacing(c);
  assert.equal(lean.query, 'my-query');
  assert.equal(lean.total, MIXED.length);
  assert.deepEqual(lean.memory,      c.memory);
  assert.deepEqual(lean.procedures,  c.procedures);
  assert.deepEqual(lean.insights,    c.insights);
  assert.deepEqual(lean.preferences, c.preferences);
});

test('toAgentFacing loses no hit — lean payload still carries all of them', () => {
  const lean = toAgentFacing(categorize('q', MIXED));
  const n = lean.memory.length + lean.procedures.length + lean.insights.length + lean.preferences.length;
  assert.equal(n, MIXED.length, 'the lean payload shows the model fewer memories than were retrieved');
});

// ── the actual saving ────────────────────────────────────────────────────────

test('lean payload is materially smaller than the full one', () => {
  const c = categorize('q', MIXED);
  const full = JSON.stringify(c).length;
  const lean = JSON.stringify(toAgentFacing(c)).length;
  assert.ok(lean < full * 0.6,
    `expected >40% reduction, got ${full} -> ${lean} (${Math.round((1 - lean / full) * 100)}%)`);
});

// ── regression guard: the per-hit DB row must not come back ──────────────────

test('RetrievalHit carries no per-hit raw DB row', () => {
  // Structural: the field had zero consumers and was the single largest slice
  // of the payload (a full memory_index row x20 hits). Re-adding it silently
  // restores the cost, and no behavioural test would notice.
  const src = readFileSync('src/memory/memory-retriever.ts', 'utf8');
  const iface = src.slice(src.indexOf('export interface RetrievalHit'));
  const body  = iface.slice(0, iface.indexOf('\n}'));
  const code  = body.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/\braw\s*[?:]/.test(code),
    'a per-hit `raw` field was re-added to RetrievalHit — see the note in that interface');
});

test('searchMemoryTool returns the lean projection, not the raw-bearing one', () => {
  const src = readFileSync('src/memory/memory-tools.ts', 'utf8');
  const i = src.indexOf('export async function searchMemoryTool');
  assert.ok(i > -1, 'searchMemoryTool not found');
  // Seek PAST the parameter object before slicing. A naive indexOf('\n}', i)
  // stops at `}): Promise<...>` — the param close — so it inspects only the
  // signature and can never see the body. (Same trap caught in the
  // drift-wiring suite.)
  const bodyStart = src.indexOf('{', src.indexOf('): Promise', i));
  const body = src.slice(bodyStart, src.indexOf('\n}', bodyStart));
  assert.ok(body.includes('return'), 'body slice missed the function body — fix the slicing, not the assertion');
  const code = body.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.ok(code.includes('toAgentFacing('),
    'searchMemoryTool no longer projects through toAgentFacing — the duplicate payload is back');
});

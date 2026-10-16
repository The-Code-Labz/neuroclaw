/**
 * Regression tests for the INCOMPLETE-TURN memory leak.
 *
 * THE DEFECT
 * ----------
 * Every bail path completes the turn instead of throwing — it appends a
 * report-back note to whatever narration already streamed and returns normally.
 * By the time the exchange reaches memory extraction there is no signal that the
 * work was abandoned, so a 45-minute dead-end investigation is extracted exactly
 * like a finished answer. Measured on 79,451 live rows (2026-10-16): 49 memories
 * carry unambiguous give-up language and 32 are typed `procedural`, which is
 * decay-EXEMPT. Real examples that are permanent in the store right now:
 *   "Handle file modification errors in NeuroClaw"  procedural 0.65
 *   "Fix SQLite table creation error"               procedural 0.575
 *   "MCP tools testing and blocker resolution"      procedural 0.58
 *
 * WHY BEHAVIOURAL TESTS ALONE CANNOT COVER THIS
 * ---------------------------------------------
 * The leak produces a well-formed, plausible, correctly-scored memory. There is
 * no error, no empty field, no failing counter — the only symptom is that it
 * never ages out. So the guard needs SOURCE-level completeness checks too: one
 * that every marker it matches is really emitted somewhere, and one that every
 * bail emission in the tree is really covered by a marker. The second is what
 * catches a NEW bail path added later, which is the way this regresses.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  INCOMPLETE_TURN_MARKERS,
  INCOMPLETE_TURN_TAG,
  INCOMPLETE_TURN_FALLBACK_TYPE,
  isIncompleteTurnText,
  demoteIncompleteTurnMemory,
} from './incomplete-turn';
import { decayClassFor } from './memory-scorer';
import type { ExtractedMemory, ExtractedMemoryType } from './memory-extractor';

// __dirname-anchored so the suite is independent of the caller's cwd.
const SRC = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

/** Minimal valid ExtractedMemory; `type` is the only axis under test. */
function mem(type: string, tags: string[] = ['alpha']): ExtractedMemory {
  return {
    type:       type as ExtractedMemoryType,
    title:      'Handle file modification errors in NeuroClaw',
    summary:    'Encountered a file modification error. The agent stopped early to report this blocker.',
    content:    'body',
    tags,
    importance: 0.65,
    confidence: 0.6,
    components: {} as ExtractedMemory['components'],
    entities:   [],
    relationships: [],
  };
}

// ── detection ────────────────────────────────────────────────────────────────

test('detects every marker it declares', () => {
  for (const m of INCOMPLETE_TURN_MARKERS) {
    assert.equal(isIncompleteTurnText(`some narration\n\n---\n${m} rest of note`), true,
      `marker not detected: ${m}`);
  }
});

test('a completed turn is not flagged', () => {
  assert.equal(isIncompleteTurnText('Done — merged to main as abc1234. Verified on the deploy tree.'), false);
  assert.equal(isIncompleteTurnText(''), false);
  assert.equal(isIncompleteTurnText(undefined), false);
  assert.equal(isIncompleteTurnText(null), false);
});

test('does not fire on ordinary prose that merely mentions stopping', () => {
  // The guard must key on the EMITTED marker, not on the topic. An agent
  // discussing a bail is not itself a bail.
  assert.equal(isIncompleteTurnText('I am stopping early to report back on the budget.'), false);
  assert.equal(isIncompleteTurnText('That request got interrupted last week, per the logs.'), false);
});

// ── source completeness: markers are real ────────────────────────────────────

test('SOURCE: every declared marker is actually emitted somewhere in the tree', () => {
  const files = [
    'providers/claude-cli.ts', 'providers/codex-cli.ts', 'providers/claude-interactive.ts',
    'agent/openai-agents-backbone.ts', 'agent/alfred.ts',
    'system/run-delivery.ts', 'system/discord-placeholder-monitor.ts',
  ];
  const tree = files.map(read).join('\n');
  for (const m of INCOMPLETE_TURN_MARKERS) {
    assert.ok(tree.includes(m),
      `marker "${m}" is matched by the guard but emitted by nothing — dead pattern, or the wording drifted`);
  }
});

test('SOURCE: every bail emission in the tree is covered by a declared marker', () => {
  // This is the test that catches a NEW bail path. Find each emitted stop /
  // interrupt string and assert some declared marker is a prefix of it.
  const files = [
    'providers/claude-cli.ts', 'providers/codex-cli.ts', 'providers/claude-interactive.ts',
    'agent/openai-agents-backbone.ts', 'agent/alfred.ts',
    'system/run-delivery.ts', 'system/discord-placeholder-monitor.ts',
  ];
  const emissions: string[] = [];
  for (const f of files) {
    for (const line of read(f).split('\n')) {
      if (line.trimStart().startsWith('//')) continue;          // prose about a marker, not a marker
      for (const re of [/🛑 \*\*[^`$\n]{0,40}/g, /⚠️ That[^`$\n]{0,40}/g]) {
        for (const hit of line.match(re) ?? []) emissions.push(hit);
      }
    }
  }
  assert.ok(emissions.length >= 10,
    `expected to find the known bail emissions; found ${emissions.length} — the scan regex has gone stale`);
  const uncovered = [...new Set(emissions)]
    .filter(e => !INCOMPLETE_TURN_MARKERS.some(m => e.startsWith(m)));
  assert.deepEqual(uncovered, [],
    'bail emissions not covered by INCOMPLETE_TURN_MARKERS — a new bail path will leak permanent memories');
});

// ── demotion ─────────────────────────────────────────────────────────────────

test('PIN: every decay-EXEMPT type in the scorer is demoted', () => {
  // The guard derives permanence from decayClassFor rather than keeping its own
  // list. This asserts that derivation actually covers the full exempt set —
  // including the three ('procedure', 'user_model', 'agent') that a literal
  // ['procedural','preference'] would have missed. Both of the first two were
  // found carrying give-up language in the live corpus.
  const exempt = ['procedural', 'procedure', 'preference', 'user_model', 'agent'];
  for (const t of exempt) {
    assert.equal(decayClassFor(t), 'exempt', `${t} must be exempt for this test to mean anything`);
    const { memory, demoted } = demoteIncompleteTurnMemory(mem(t), true);
    assert.equal(demoted, true, `${t} was not demoted — it would be permanent`);
    assert.equal(memory.type, INCOMPLETE_TURN_FALLBACK_TYPE);
    assert.notEqual(decayClassFor(memory.type), 'exempt', `${t} demoted to another exempt type`);
  }
});

test('decaying types are left exactly as the extractor judged them', () => {
  for (const t of ['episodic', 'semantic', 'insight', 'project', 'session_summary']) {
    assert.notEqual(decayClassFor(t), 'exempt', `${t} must not be exempt for this contrast to hold`);
    const { memory, demoted } = demoteIncompleteTurnMemory(mem(t), true);
    assert.equal(demoted, false, `${t} should not count as a demotion`);
    assert.equal(memory.type, t, `${t} was rewritten; demotion must only remove immortality`);
  }
});

test('a complete turn is returned untouched, same object', () => {
  const m = mem('procedural');
  const { memory, demoted } = demoteIncompleteTurnMemory(m, false);
  assert.equal(demoted, false);
  assert.equal(memory, m, 'complete turns must not be copied or rewritten at all');
  assert.equal(memory.type, 'procedural');
  assert.deepEqual(memory.tags, ['alpha']);
});

test('importance is NOT damped — demotion only touches type and tags', () => {
  const { memory } = demoteIncompleteTurnMemory(mem('procedural'), true);
  assert.equal(memory.importance, 0.65);
  assert.equal(memory.confidence, 0.6);
  assert.equal(memory.title, 'Handle file modification errors in NeuroClaw');
  assert.equal(memory.summary, mem('procedural').summary);
});

// ── provenance tag ───────────────────────────────────────────────────────────

test('provenance tag is prepended and survives a full tag budget', () => {
  const full = Array.from({ length: 10 }, (_, i) => `t${i}`);
  const { memory } = demoteIncompleteTurnMemory(mem('procedural', full), true);
  assert.equal(memory.tags[0], INCOMPLETE_TURN_TAG, 'provenance must survive the 10-tag cap');
  assert.equal(memory.tags.length, 10, 'tag cap must still hold');
});

test('provenance tag is not duplicated on re-application', () => {
  const once = demoteIncompleteTurnMemory(mem('procedural', ['alpha']), true).memory;
  const twice = demoteIncompleteTurnMemory(once, true).memory;
  assert.equal(twice.tags.filter(t => t === INCOMPLETE_TURN_TAG).length, 1);
});

// ── windowing: the archiver case ─────────────────────────────────────────────

test('windowed extraction loses the marker — which is why the caller must pass it', () => {
  // Sized to the LARGEST REAL bail turn measured in the store: 37,628 chars,
  // which session-archiver splits into 7 windows at ASSISTANT_WINDOW = 6000.
  // Across every multi-window bail turn in the store the marker is invisible in
  // 10 of 14 windows — that is the leak this fixture reproduces.
  const WINDOW = 6000;
  const narration = 'tool narration. '.repeat(2350);              // ~37.6KB
  const full = `${narration}\n\n---\n🛑 **Stopping early to report back** instead of running out the 45-minute limit.`;
  const windows: string[] = [];
  for (let off = 0; off < full.length; off += WINDOW) windows.push(full.slice(off, off + WINDOW));

  assert.ok(windows.length >= 7, `expected a multi-window turn, got ${windows.length}`);
  const detecting = windows.filter(w => isIncompleteTurnText(w));
  assert.equal(detecting.length, 1, 'the marker should live in exactly one window');
  assert.equal(isIncompleteTurnText(windows[0]), false,
    'the first window must NOT self-detect — this is the hole turn_incomplete closes');
  assert.equal(isIncompleteTurnText(full), true, 'detection over the whole message must succeed');
});

test('a user pasting a bail transcript is NOT an incomplete turn', () => {
  // Measured: 21 of 32 user-role messages containing bail language are the user
  // pasting an agent transcript for review (markdown often stripped, so no
  // '**'). Those exchanges COMPLETED — the agent answered about the paste — and
  // demoting their memories would destroy real judgements. Keying on the exact
  // emitted marker is what keeps them out.
  assert.equal(isIncompleteTurnText('because its causing errors\n\n🛑 Stopping early to report back instead of'), false);
  assert.equal(isIncompleteTurnText('workflow with:\n\n"That request got interrupted before it finished (Claude CLI)"'), false);
  assert.equal(isIncompleteTurnText('# ⚠️ Important — Pausing Before I Mess Something Up'), false);
});

// ── source wiring ────────────────────────────────────────────────────────────

test('SOURCE: extract() applies the guard and returns the GUARDED memory', () => {
  const src = read('memory/memory-extractor.ts');
  assert.match(src, /input\.turn_incomplete\s*\?\?\s*isIncompleteTurnText\(text\)/,
    'extract() must prefer the caller flag and fall back to self-detection over the FULL text');
  assert.match(src, /demoteIncompleteTurnMemory\(memory,\s*turnIncomplete\)/,
    'extract() must run the demotion');
  assert.match(src, /return guarded\.memory;/,
    'extract() must return the guarded memory — returning `memory` makes the whole guard inert');
  assert.doesNotMatch(src, /\n\s*return memory;/,
    'an unguarded `return memory` remains in extract()');
});

test('SOURCE: extract() self-detects over the full text, not the prompted slice', () => {
  const src = read('memory/memory-extractor.ts');
  // asstBlock is text.slice(0, 6000) and feeds the PROMPT. Detecting on it would
  // reproduce the bug: the appended note is outside that slice on long turns.
  assert.doesNotMatch(src, /isIncompleteTurnText\(asstBlock\)/,
    'detection must not run on the 6000-char prompt slice');
});

test('SOURCE: archiver computes provenance from the WHOLE message, not the window', () => {
  const src = read('memory/session-archiver.ts');
  assert.match(src, /const turnIncomplete = isIncompleteTurnText\(content\)/,
    'archiver must evaluate the full message content');
  assert.match(src, /turn_incomplete:\s*turnIncomplete/,
    'archiver must thread the verdict onto every window');
  // The flag must be hoisted ABOVE the window loop; computing it inside would
  // re-derive per window and reintroduce the 18-of-19 miss.
  const hoisted = src.indexOf('const turnIncomplete = isIncompleteTurnText(content)');
  const loop    = src.indexOf('off += ASSISTANT_WINDOW');
  assert.ok(hoisted > 0 && loop > 0 && hoisted < loop,
    'provenance must be computed before the window loop, not inside it');
});

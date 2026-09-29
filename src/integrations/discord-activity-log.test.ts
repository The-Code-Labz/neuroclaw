// Activity-log behaviour for the Discord live bubble.
//
// These assert the parts with real edge cases — parallel invocations, repeat
// collapsing, unbounded turns, and Discord's hard message ceiling. The log is
// pure data so all of it is assertable without a Discord client, an agent, or
// a database.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activityStart, activityDone, renderActivity, prettyToolName,
  type ActivityEntry,
} from './discord-stream-pacing';

const OPTS = { maxLines: 6, maxChars: 1200 };

// ── name prettification ──────────────────────────────────────────────────────

test('prettyToolName strips the mcp transport prefix', () => {
  assert.equal(prettyToolName('mcp__neuroclaw__search_memory'), 'search_memory');
  assert.equal(prettyToolName('mcp__perplexity__perplexity_search'), 'perplexity_search');
});

test('prettyToolName leaves plain tool names alone', () => {
  assert.equal(prettyToolName('web_search'), 'web_search');
  assert.equal(prettyToolName('bash_run'), 'bash_run');
});

test('prettyToolName caps pathological names so one row cannot dominate', () => {
  const out = prettyToolName('x'.repeat(200));
  assert.ok(out.length <= 40, `expected <=40, got ${out.length}`);
  assert.ok(out.endsWith('…'));
});

// ── lifecycle ────────────────────────────────────────────────────────────────

test('start then done marks the row finished', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'web_search');
  assert.equal(log[0].running, 1);
  activityDone(log, 'tool', 'web_search');
  assert.equal(log[0].running, 0);
  assert.equal(log.length, 1);
});

test('consecutive repeats collapse into one row with a count', () => {
  const log: ActivityEntry[] = [];
  for (let i = 0; i < 4; i++) {
    activityStart(log, 'tool', 'web_search');
    activityDone(log, 'tool', 'web_search');
  }
  assert.equal(log.length, 1, 'a looping tool must not push everything else out of view');
  assert.equal(log[0].total, 4);
  assert.equal(log[0].running, 0);
});

test('non-adjacent repeats stay separate so ordering is not misrepresented', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'A');
  activityStart(log, 'tool', 'B');
  activityStart(log, 'tool', 'A');
  assert.equal(log.length, 3);
  assert.deepEqual(log.map(e => e.label), ['A', 'B', 'A']);
});

test('parallel invocations resolve one completion at a time', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'web_search');
  activityStart(log, 'tool', 'web_search');
  activityStart(log, 'tool', 'web_search');
  assert.equal(log[0].running, 3);
  assert.equal(log[0].total, 3);

  activityDone(log, 'tool', 'web_search');
  assert.equal(log[0].running, 2, 'still running — two calls outstanding');
  activityDone(log, 'tool', 'web_search');
  activityDone(log, 'tool', 'web_search');
  assert.equal(log[0].running, 0);
});

test('completion targets the most recent running row, not an older finished one', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'A');
  activityDone(log, 'tool', 'A');     // row 0 finished
  activityStart(log, 'tool', 'B');
  activityStart(log, 'tool', 'A');    // row 2 running
  activityDone(log, 'tool', 'A');
  assert.equal(log[0].running, 0);
  assert.equal(log[2].running, 0, 'the newer A resolved');
  assert.equal(log[1].running, 1, 'B untouched');
});

test('a done with no matching start is ignored, never inventing a row', () => {
  const log: ActivityEntry[] = [];
  activityDone(log, 'tool', 'ghost');
  assert.equal(log.length, 0, 'a dropped/reconnected stream must not fabricate a ✓');
});

test('tool and step of the same label are distinct identities', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'x');
  activityStart(log, 'step', 'x');
  assert.equal(log.length, 2);
  activityDone(log, 'step', 'x');
  assert.equal(log[0].running, 1, 'the tool row must not be closed by a step completion');
  assert.equal(log[1].running, 0);
});

test('the backing array stays bounded across a long agentic run', () => {
  const log: ActivityEntry[] = [];
  for (let i = 0; i < 500; i++) activityStart(log, 'tool', `t${i}`);
  assert.ok(log.length <= 40, `expected bounded log, got ${log.length}`);
  assert.equal(log[log.length - 1].label, 't499', 'the tail is what the user sees');
});

// ── rendering ────────────────────────────────────────────────────────────────

test('an empty log falls back to the plain thinking indicator', () => {
  const out = renderActivity([], 3000, OPTS);
  assert.match(out, /thinking/);
  assert.doesNotMatch(out, /◌ `/);
});

test('render marks running and finished rows distinctly', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'search_memory');
  activityDone(log, 'tool', 'search_memory');
  activityStart(log, 'tool', 'web_search');
  const out = renderActivity(log, 5000, OPTS);
  assert.match(out, /✓ `search_memory`/);
  assert.match(out, /◌ `web_search`/);
});

test('render carries elapsed seconds so a slow turn visibly advances', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'a');
  assert.match(renderActivity(log, 4000, OPTS),  /4s/);
  assert.match(renderActivity(log, 12000, OPTS), /12s/);
});

test('render shows a ×N suffix only when a row collapsed repeats', () => {
  const log: ActivityEntry[] = [];
  activityStart(log, 'tool', 'once');
  assert.doesNotMatch(renderActivity(log, 0, OPTS), /×/);
  activityStart(log, 'tool', 'once');
  assert.match(renderActivity(log, 0, OPTS), /×2/);
});

test('render caps visible rows and summarises the remainder', () => {
  const log: ActivityEntry[] = [];
  for (let i = 0; i < 20; i++) activityStart(log, 'tool', `t${i}`);
  const out = renderActivity(log, 0, OPTS);
  const rows = out.split('\n').filter(l => l.startsWith('◌') || l.startsWith('✓'));
  assert.equal(rows.length, 6, 'must not render a 20-row wall');
  assert.match(out, /earlier steps/);
  assert.match(out, /t19/, 'the newest work stays visible');
});

test('render never exceeds the char budget — an over-length edit is rejected by Discord', () => {
  const log: ActivityEntry[] = [];
  for (let i = 0; i < 40; i++) activityStart(log, 'tool', 'x'.repeat(40) + i);
  const tight = { maxLines: 30, maxChars: 300 };
  const out = renderActivity(log, 0, tight);
  assert.ok(out.length <= tight.maxChars, `expected <=${tight.maxChars}, got ${out.length}`);
  assert.match(out, /working…/, 'the header must survive so elapsed time still ticks');
});

test('char-budget trimming never leaves a half-written row', () => {
  const log: ActivityEntry[] = [];
  for (let i = 0; i < 20; i++) activityStart(log, 'tool', `tool_number_${i}`);
  const out = renderActivity(log, 0, { maxLines: 30, maxChars: 120 });
  for (const line of out.split('\n')) {
    if (line.startsWith('◌') || line.startsWith('✓')) {
      assert.equal((line.match(/`/g) || []).length, 2, `row not cleanly terminated: ${line}`);
    }
  }
});

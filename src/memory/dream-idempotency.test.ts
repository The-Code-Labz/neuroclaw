// Dream-cycle idempotency guard. The failure this prevents: a session you keep
// using is re-selected by the lookback window every night, and without a
// watermark its ENTIRE transcript is re-sent to the LLM each time — so a
// long-lived session's nightly cost grows with its length, forever.

// Run with:  npx tsx --test src/memory/dream-idempotency.test.ts
// node:test + node:assert, matching this repo's convention (vitest is not a
// dependency here — importing it breaks `tsc --noEmit` project-wide).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  sliceNewMessages, CONTEXT_TAIL_MESSAGES, MIN_NEW_MESSAGES,
  type MessageRow, type Watermark,
} from './dream-cycle';

function msg(n: number, at?: string): MessageRow {
  return {
    id:         `m${n}`,
    session_id: 's1',
    role:       n % 2 === 0 ? 'assistant' : 'user',
    content:    `message ${n}`,
    agent_id:   null,
    created_at: at ?? `2026-09-${String(10 + n).padStart(2, '0')}T00:00:00Z`,
  };
}

function wm(over: Partial<Watermark> = {}): Watermark {
  return { last_message_id: null, last_message_at: null, analyzed_message_count: 0, runs: 1, ...over };
}

describe('sliceNewMessages', () => {
  it('analyzes everything on the first ever run', () => {
    const msgs = [msg(1), msg(2), msg(3)];
    const s = sliceNewMessages(msgs, undefined);
    assert.equal((s.fresh).length, 3);
    assert.equal((s.context).length, 0);
  });

  it('returns nothing fresh when the session has not moved — the whole point', () => {
    const msgs = [msg(1), msg(2), msg(3)];
    const s = sliceNewMessages(msgs, wm({ last_message_id: 'm3', last_message_at: msgs[2].created_at }));
    assert.equal((s.fresh).length, 0);
    // Caller skips the LLM call entirely below MIN_NEW_MESSAGES.
    assert.ok(s.fresh.length < MIN_NEW_MESSAGES);
  });

  it('returns only the new turns, plus a bounded context tail', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => msg(i + 1));
    const s = sliceNewMessages(msgs, wm({ last_message_id: 'm7', last_message_at: msgs[6].created_at }));
    assert.deepEqual(s.fresh.map(m => m.id), ['m8', 'm9', 'm10']);
    assert.equal((s.context).length, CONTEXT_TAIL_MESSAGES);
    assert.deepEqual(s.context.map(m => m.id), ['m4', 'm5', 'm6', 'm7']);
  });

  it('is exact across same-second timestamps (id position, not timestamp)', () => {
    const t = '2026-09-26T03:00:00Z';
    const msgs = [msg(1, t), msg(2, t), msg(3, t), msg(4, t)];
    const s = sliceNewMessages(msgs, wm({ last_message_id: 'm2', last_message_at: t }));
    // A `created_at > watermark` filter would have returned nothing here.
    assert.deepEqual(s.fresh.map(m => m.id), ['m3', 'm4']);
  });

  it('falls back to the timestamp when the watermark message was pruned', () => {
    const msgs = [msg(3), msg(4), msg(5)];   // m1/m2 deleted since last run
    const s = sliceNewMessages(msgs, wm({ last_message_id: 'm-gone', last_message_at: msg(3).created_at }));
    assert.deepEqual(s.fresh.map(m => m.id), ['m4', 'm5']);
  });

  it('re-reads in full when nothing in the watermark is recognisable', () => {
    const msgs = [msg(5), msg(6)];
    // Watermark predates every surviving message — cannot locate a cut point.
    const s = sliceNewMessages(msgs, wm({ last_message_id: 'm-gone', last_message_at: '2020-01-01T00:00:00Z' }));
    assert.equal((s.fresh).length, 2);
    assert.equal((s.context).length, 0);
  });

  it('does not inflate the context tail on a short session', () => {
    const msgs = [msg(1), msg(2), msg(3)];
    const s = sliceNewMessages(msgs, wm({ last_message_id: 'm1', last_message_at: msgs[0].created_at }));
    assert.deepEqual(s.fresh.map(m => m.id), ['m2', 'm3']);
    assert.deepEqual(s.context.map(m => m.id), ['m1']);
  });

  it('cost shape: a growing session pays for the delta, not the whole history', () => {
    // 200-message session; 3 new turns arrive before tonight's run.
    const msgs = Array.from({ length: 203 }, (_, i) => msg(i + 1));
    const s = sliceNewMessages(msgs, wm({ last_message_id: 'm200', last_message_at: msgs[199].created_at }));
    assert.equal((s.fresh).length, 3);
    assert.ok((s.fresh.length + s.context.length) < (msgs.length / 10));
  });
});

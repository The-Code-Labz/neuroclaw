/**
 * token-guard-cap.test.ts — byte-budget capping of conversation history.
 *
 * Pins the two distinct pathologies measured in the live corpus:
 *   1. ONE oversized message (819,546 chars at rank 2 from newest) — the
 *      count-based protected tail in `truncateOldest` protected it whole, so
 *      the budget could never be met.
 *   2. MANY normal messages (535 messages / 1.38 MB, no oversized message) —
 *      a per-message cap alone changes nothing for this shape.
 *
 * Both passes must be load-bearing. Each assertion group below has a matching
 * note on which mutation reds it, so none of them can pass vacuously.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capHistoryByBytes } from './token-guard';

type Msg = { role?: string; content?: unknown };

const filler = (n: number, c = 'x') => c.repeat(n);

test('clips an oversized message sitting INSIDE the protected tail (the 819k case)', () => {
  // Reproduces live session 04574dff: a 819,546-char user message with exactly
  // one newer message after it, i.e. rank 2 from the end. Any count-based tail
  // rule keeps it — even "preserve last 2" — which is why the old budget could
  // never be met. Reds if pass 1 is removed or moved after the drop pass.
  const history: Msg[] = [
    { role: 'user', content: 'earlier question' },
    { role: 'user', content: filler(819_546) },
    { role: 'assistant', content: 'latest reply' },
  ];

  const r = capHistoryByBytes(history, { maxTotalChars: 480_000, maxMessageChars: 60_000 });

  assert.equal(r.clipped, 1, 'the oversized message must be clipped');
  assert.equal(r.dropped, 0, 'clipping alone should suffice — nothing need be dropped');
  assert.equal(history.length, 3, 'no message is lost');
  const clippedLen = (history[1]!.content as string).length;
  assert.ok(clippedLen < 61_500, `clipped to ~cap, got ${clippedLen}`);
  assert.ok(r.charsAfter < 480_000, 'under budget after capping');
});

test('clipped content keeps head and tail, and says how much was elided', () => {
  const body = 'HEAD-MARKER' + filler(200_000) + 'TAIL-MARKER';
  const history: Msg[] = [{ role: 'user', content: body }];
  capHistoryByBytes(history, { maxTotalChars: Number.MAX_SAFE_INTEGER, maxMessageChars: 10_000 });
  const out = history[0]!.content as string;
  assert.ok(out.startsWith('HEAD-MARKER'), 'head preserved (the request usually leads)');
  assert.ok(out.endsWith('TAIL-MARKER'), 'tail preserved (a closing ask often trails)');
  assert.ok(/elided by history cap/.test(out), 'elision is disclosed, not silent');
});

test('drops oldest for a LONG history of normal-sized messages', () => {
  // Reproduces live session 25c1b16c: 535 messages, 1.38 MB, max message well
  // under any per-message cap — so pass 1 is a no-op and pass 2 must carry it.
  // Reds if the drop pass is removed.
  const history: Msg[] = Array.from({ length: 535 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: filler(2_600, String(i % 10)),
  }));

  const r = capHistoryByBytes(history, { maxTotalChars: 480_000, maxMessageChars: 60_000 });

  assert.equal(r.clipped, 0, 'no single message is oversized here');
  assert.ok(r.dropped > 0, 'must drop oldest to get under budget');
  assert.ok(r.charsAfter <= 480_000, `got ${r.charsAfter}`);
  assert.equal(
    history[history.length - 1]!.content,
    filler(2_600, String(534 % 10)),
    'the newest message survives',
  );
});

test('preserves the system message at index 0 while dropping around it', () => {
  // The system message holds the persona / stable prefix. Dropping it would
  // change who the agent IS, not merely how much it remembers.
  const history: Msg[] = [
    { role: 'system', content: 'PERSONA-PREFIX' },
    ...Array.from({ length: 300 }, (_, i) => ({ role: 'user', content: filler(3_000, String(i % 7)) })),
  ];

  capHistoryByBytes(history, { maxTotalChars: 100_000, maxMessageChars: 60_000 });

  assert.equal(history[0]!.role, 'system', 'system message still first');
  assert.equal(history[0]!.content, 'PERSONA-PREFIX', 'system content untouched');
});

test('always keeps the newest message even when it alone exceeds the budget', () => {
  // A turn with no current message is useless. Pass 1 has already bounded any
  // string content it carries, so keeping it is safe.
  const history: Msg[] = [
    { role: 'user', content: filler(5_000) },
    { role: 'user', content: filler(90_000) },
  ];
  capHistoryByBytes(history, { maxTotalChars: 20_000, maxMessageChars: 90_000 });
  assert.ok(history.length >= 1, 'history is never emptied');
  assert.equal((history[history.length - 1]!.content as string).length, 90_000);
});

test('never rewrites ARRAY content — tool_use/tool_result ids stay intact', () => {
  // Rewriting a block's text risks desyncing tool ids, and the provider rejects
  // the turn with "tool_use ids must have corresponding tool_result blocks".
  const bigBlocks = [
    { type: 'tool_use', id: 'toolu_abc123', name: 'bash', input: { command: filler(200_000) } },
  ];
  const history: Msg[] = [{ role: 'assistant', content: bigBlocks }];

  const r = capHistoryByBytes(history, { maxTotalChars: Number.MAX_SAFE_INTEGER, maxMessageChars: 1_000 });

  assert.equal(r.clipped, 0, 'array content must not be clipped');
  assert.deepEqual(history[0]!.content, bigBlocks, 'blocks byte-identical');
});

test('does not leave an orphaned tool_result at the head after dropping', () => {
  // If the drop lands between an assistant tool_use and its user tool_result,
  // the surviving tool_result has no partner and the API 400s.
  //
  // FIXTURE NOTE: the tool_use message must be EXPENSIVE, so the backward walk
  // can afford the cheap tool_result but not its partner — that is the only
  // arrangement that actually produces an orphan. A first draft used a cheap
  // tool_use (61 chars); the cut then landed on an ordinary user message, no
  // orphan was ever created, and the test passed with the guard disabled.
  const history: Msg[] = [
    ...Array.from({ length: 20 }, () => ({ role: 'user', content: filler(10_000) })),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_x', name: 'bash', input: { command: filler(50_000) } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'ok' }] },
    { role: 'assistant', content: 'done' },
  ];

  capHistoryByBytes(history, { maxTotalChars: 10_000, maxMessageChars: 60_000 });

  const first = history[0]!;
  const isOrphan =
    Array.isArray(first.content)
    && (first.content as Array<{ type?: string }>).some((b) => b?.type === 'tool_result');
  assert.equal(isOrphan, false, 'head must not be a bare tool_result');
});

test('OpenAI role:tool is also treated as a tool result', () => {
  // Same expensive-partner arrangement: the assistant tool_calls message must
  // be too big to afford, so the cut would otherwise land on the role:tool
  // message and orphan it.
  const history: Msg[] = [
    ...Array.from({ length: 20 }, () => ({ role: 'user', content: filler(10_000) })),
    { role: 'assistant', content: filler(50_000) },
    { role: 'tool', content: 'tool output' },
    { role: 'assistant', content: 'done' },
  ];
  capHistoryByBytes(history, { maxTotalChars: 10_000, maxMessageChars: 60_000 });
  assert.notEqual(history[0]!.role, 'tool', 'head must not be a bare tool message');
});

test('CONTROL: an under-budget history is left completely untouched', () => {
  // Guards against the cap firing on the 98.5% of sessions that are healthy.
  // Live p50 session is ~6k chars; p90 ~66k.
  const history: Msg[] = [
    { role: 'system', content: 'persona' },
    { role: 'user', content: filler(3_000) },
    { role: 'assistant', content: filler(4_000) },
  ];
  const snapshot = JSON.stringify(history);

  const r = capHistoryByBytes(history, { maxTotalChars: 480_000, maxMessageChars: 60_000 });

  assert.equal(r.clipped, 0);
  assert.equal(r.dropped, 0);
  assert.equal(JSON.stringify(history), snapshot, 'byte-identical — no false positive');
});

test('mutates the caller array in place so the reduction is not re-paid each turn', () => {
  // The history maps hand out the same array reference every turn. If the cap
  // returned a copy, the cached array would stay huge and the clip would be
  // recomputed (and re-sent) forever.
  const history: Msg[] = Array.from({ length: 400 }, () => ({ role: 'user', content: filler(3_000) }));
  const sameRef = history;

  capHistoryByBytes(history, { maxTotalChars: 60_000, maxMessageChars: 60_000 });

  assert.ok(sameRef.length < 400, 'the caller-held reference itself shrank');
  assert.equal(sameRef, history);
  // Second call is a no-op: already under budget.
  const r2 = capHistoryByBytes(history, { maxTotalChars: 60_000, maxMessageChars: 60_000 });
  assert.equal(r2.dropped, 0);
  assert.equal(r2.clipped, 0);
});

test('clipping converges in one pass — the elision notice is charged against the cap', () => {
  // REGRESSION: the first implementation sized head+tail to maxMsg and then
  // appended the notice on top, so the clipped result was maxMsg + notice.length
  // — still over the limit. Since the cap runs every turn, that message was
  // re-clipped forever: a fixed point 111 chars above the cap, re-chewing the
  // same string and logging a spurious [HISTORY CAP] warning on every turn.
  // Observed in production as clipped=1 with charsBefore === charsAfter.
  const history: Msg[] = [{ role: 'user', content: filler(70_000) }];

  const r1 = capHistoryByBytes(history, { maxTotalChars: 480_000, maxMessageChars: 60_000 });
  assert.equal(r1.clipped, 1, 'first pass clips');
  const len1 = (history[0]!.content as string).length;
  assert.ok(len1 <= 60_000, `clipped result must be within the cap, got ${len1}`);

  // The whole point: the SECOND pass must be a no-op, or every later turn pays
  // the clip again and the metric stops meaning anything.
  const r2 = capHistoryByBytes(history, { maxTotalChars: 480_000, maxMessageChars: 60_000 });
  assert.equal(r2.clipped, 0, 'second pass must not re-clip');
  assert.equal(r2.charsBefore, r2.charsAfter);
  assert.equal((history[0]!.content as string).length, len1, 'content stable across turns');
});

test('clip still preserves head and tail after the notice is charged', () => {
  // Sensitivity guard: the convergence test above would also pass if the clip
  // degenerated to an empty string, so pin that real content survives on both
  // ends and the elided middle is actually gone.
  const body = 'H'.repeat(40_000) + 'M'.repeat(30_000) + 'T'.repeat(10_000);
  const history: Msg[] = [{ role: 'user', content: body }];

  capHistoryByBytes(history, { maxTotalChars: 480_000, maxMessageChars: 60_000 });
  const out = history[0]!.content as string;

  assert.ok(out.startsWith('H'.repeat(1_000)), 'head preserved');
  assert.ok(out.endsWith('T'.repeat(1_000)), 'tail preserved');
  assert.ok(out.includes('elided by history cap'), 'notice present');
  assert.ok(out.length <= 60_000);
  assert.ok(out.length > 50_000, 'did not degenerate to near-empty');
});

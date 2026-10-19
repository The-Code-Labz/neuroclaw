/**
 * bound-error-text — one provider error must never become a wall of messages.
 *
 * REPRODUCES THE MEASURED INCIDENT (2026-10-19 09:58:29, agent Yui): a local
 * model entered an unbounded self-correction loop while reproducing a 36-char
 * UUID inside a tool-call argument. LiteLLM rejected the call and returned its
 * parse error with the whole ~24KB offending argument embedded. The relay sent
 * that verbatim to Discord, which split it across ~13 messages for ONE failure.
 *
 * The structural guard at the bottom is the one that matters most: there are
 * THREE relay sites for this string and only one of them was bounded. A fix
 * applied to a subset is bypassable by taking a different path (chat mode
 * instead of agent mode), which is the same "guarded 1 of N doors" shape
 * id-alias-args.ts already records for the notebook-delete family.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { boundErrorText, ERROR_RELAY_MAX_CHARS } from './bound-error-text';

/** The real shape: diagnosis first, pathological payload last. */
function yuiError(): string {
  const head =
    "500 litellm.InternalServerError: InternalServerError: OpenAIException - " +
    "Failed to parse tool call arguments as JSON: [json.exception.parse_error.101] " +
    "parse error at line 1, column 23977: syntax error while parsing value - " +
    "invalid string: missing closing quote; last read: '\"4cfdecf5-";
  // The degenerate tail the model actually emitted: repeating digits and dashes.
  let tail = '';
  while (tail.length < 24000) tail += '3443445-34554-4434545345534-5-34435445344-';
  return head + tail + "'";
}

test('a short error passes through unchanged', () => {
  assert.equal(boundErrorText('backbone error'), 'backbone error');
  assert.equal(boundErrorText('  spaced  '), 'spaced');
});

test('nullish and non-string input never throws and never yields "undefined"', () => {
  // The call sites pass `result.error ?? fallback`, but result.error is typed
  // loosely enough that an Error object or null can reach here. Stringifying to
  // the literal "undefined" would put that word in front of the user.
  assert.equal(boundErrorText(undefined), '');
  assert.equal(boundErrorText(null), '');
  assert.equal(boundErrorText(new Error('boom')), 'Error: boom');
  assert.equal(boundErrorText(''), '');
});

test('whitespace is collapsed so a multi-line provider dump becomes one line', () => {
  const out = boundErrorText('line one\n\nline two\n\tline three');
  assert.equal(out, 'line one line two line three');
  assert.equal(out.includes('\n'), false, 'a newline survives as a Discord line break');
});

test('THE INCIDENT: a 24KB degenerate error fits in ONE Discord message', () => {
  const raw = yuiError();
  assert.ok(raw.length > 20000, `fixture must reproduce the real scale, got ${raw.length}`);

  const out = boundErrorText(raw);
  // The prefix the relay actually prepends, plus Discord's hard 2000 limit.
  const PREFIX = '⚠️ That turn failed before I could answer — ';
  assert.ok(PREFIX.length + out.length < 2000,
    `relayed notice must fit one message, got ${PREFIX.length + out.length}`);
  assert.ok(out.length < raw.length / 10, 'must actually shrink, not nibble');
});

test('TRUNCATION IS HEAD-PRESERVING — the diagnosis survives, the payload does not', () => {
  // Head, not tail or middle: provider errors put the error class and the parse
  // position first and the offending value last. A tail-preserving clip would
  // hand the operator 600 characters of "-3-4-5" and nothing else.
  const out = boundErrorText(yuiError());
  assert.match(out, /Failed to parse tool call arguments as JSON/, 'error class must survive');
  assert.match(out, /column 23977/, 'parse position must survive');
  assert.match(out, /4cfdecf5-/, 'the leading fragment identifies WHICH id the model choked on');
  // And the reader must be able to tell a clip from a naturally short message.
  assert.match(out, /truncated \d+ chars/, 'truncation must be explicit');
  assert.match(out, /full error in logs/, 'and must say where the complete record is');
});

test('the cap is respected exactly, and a per-site cap is honoured', () => {
  const long = 'x'.repeat(5000);
  const dflt = boundErrorText(long);
  assert.ok(dflt.startsWith('x'.repeat(ERROR_RELAY_MAX_CHARS)));
  assert.equal(dflt.includes('x'.repeat(ERROR_RELAY_MAX_CHARS + 1)), false, 'must not exceed the cap');

  // db.ts's interrupted-run marker deliberately uses a tighter 200.
  const tight = boundErrorText(long, 200);
  assert.ok(tight.startsWith('x'.repeat(200)));
  assert.equal(tight.includes('x'.repeat(201)), false);
  assert.ok(tight.length < dflt.length, 'a smaller cap must actually bind');
});

test('a message exactly at the cap is NOT marked truncated', () => {
  // Off-by-one here would stamp "[truncated 0 chars]" onto a complete message.
  const exact = 'y'.repeat(ERROR_RELAY_MAX_CHARS);
  assert.equal(boundErrorText(exact), exact);
  assert.match(boundErrorText('y'.repeat(ERROR_RELAY_MAX_CHARS + 1)), /truncated 1 chars/);
});

// ───────────────────────── drift guard: all three doors ────────────────────

test('THE DASHBOARD CHAT STREAM is bounded too — found at review, not by me', () => {
  // A.S.A.G.I's review finding. My "three relay sites" framing undercounted:
  // the primary /api/chat SSE stream interpolated the raw message straight to
  // the user-facing client, with a comment deliberately keeping it raw. Three
  // further readers (the resume snapshot relay, the reconnect poll, and the
  // agentBus 'error' emit that feeds them) read error_text back off the row.
  //
  // Those four are now covered by TWO changes, not four: bounding inside
  // endRun() — the single writer of runs.error_text — covers every reader by
  // construction, and only this one site needed its own call because it builds
  // the frame from a LOCAL variable rather than reading the row back.
  const root = path.join(__dirname, '..');
  const routes = readFileSync(path.join(root, 'dashboard/routes.ts'), 'utf8');
  const code = routes.split('\n')
    .filter(l => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
    .join('\n');

  assert.match(code, /type: 'error', message: boundErrorText\(msg\)/,
    'the /api/chat SSE error frame must be bounded');
  assert.doesNotMatch(code, /type: 'error', message: msg \}/,
    'the raw interpolation must not come back');
  assert.match(code, /import \{ boundErrorText \} from '\.\.\/utils\/bound-error-text'/,
    'and must import the shared helper rather than re-deriving a bound');
});

test('ALL THREE relay sites bound the error — a subset fix is bypassable', () => {
  // alfred.ts holds two (agent-mode turn failure, chat-mode error) and db.ts
  // holds the interrupted-run marker. The chat-mode one was unbounded even
  // though its sibling fifteen hundred lines up carried a comment explaining
  // the hazard — so this asserts the set, not any one member.
  const root = path.join(__dirname, '..');
  const alfred = readFileSync(path.join(root, 'agent/alfred.ts'), 'utf8');
  const db     = readFileSync(path.join(root, 'db.ts'), 'utf8');

  const code = (src: string) =>
    src.split('\n').filter(l => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*')).join('\n');

  const alfredCode = code(alfred);
  const dbCode     = code(db);

  // Each relay must route through the helper.
  assert.match(alfredCode, /failReason = boundErrorText\(/, 'agent-mode turn failure must be bounded');
  assert.match(alfredCode, /chatErr = boundErrorText\(/,    'chat-mode error must be bounded');
  assert.match(dbCode,     /why = boundErrorText\(/,        'interrupted-run marker must use the shared helper');

  // And the raw interpolations must be gone — a site that reads the unbounded
  // value straight into the notice is the regression.
  assert.doesNotMatch(alfredCode, /answer — \$\{result\.error/,
    'agent-mode notice must not interpolate result.error directly');
  assert.doesNotMatch(alfredCode, /Chat mode error: \$\{lastErr/,
    'chat-mode notice must not interpolate lastErr directly');
  assert.doesNotMatch(dbCode, /\(reason \?\? ''\)\.trim\(\)\.replace/,
    'the inline copy in db.ts must not come back alongside the helper');
});

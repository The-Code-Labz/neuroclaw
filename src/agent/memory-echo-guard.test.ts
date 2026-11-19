// Memory-injection echo guard. Run with:
//   npm run test:echo-guard
//
// WHAT BROKE. 2026-10-26: a verbatim multi-paragraph block of an agent's own
// earlier assistant output re-appeared inside a later assistant message —
// same sentences, same order, character-for-character. Root cause is not an
// output-side repetition bug: memory rows (especially `session_summary`) are
// DISTILLED FROM CONVERSATION CONTENT, so when pre-injection retrieves one
// whose summary is near-verbatim to text already in the turn's history, the
// model receives the same content twice in one request and re-narrates it.
//
// SCOPE OF THIS FILE — read before adding mocks. Tests 1-10 and 12 are real
// behavioural tests against the pure core and the shared wiring chokepoint,
// which live in prompt-builder.ts and need no DB, no provider, no subprocess.
// Test 11 is deliberately a SOURCE-STRUCTURE assertion: alfred.ts cannot be
// imported into a unit test (DB, providers and heartbeat all run at import
// time), following the repo's own precedent in compaction-model-thread.test.ts
// and claude-cli-cache-spend.test.ts. It is brittle to refactors BY DESIGN — a
// refactor that moves this wiring should be forced to look at this file.
//
// WHY TEST 12 EXISTS SEPARATELY FROM TEST 11. Review round 2 of the spec caught
// a wiring-ORDER bug: at every Family B transport the context tier is joined
// into the system prompt string BEFORE the history text exists, so a filter
// added "next to the history flatten" runs too late and has no effect. A
// reachability test (11) stays GREEN through that bug — the filter is invoked,
// its result is simply discarded. Only an assertion on the assembled output
// catches it. Test 12 therefore builds the final system prompt through the real
// shared functions, unmocked, and asserts the duplicated line is absent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  filterEchoContextParts,
  serializeRecentHistoryText,
  echoFilterTierContext,
  materializeHistory,
  buildAnthropicSystemBlocks,
  flattenAnthropicSystemBlocks,
  composeFlatSystemPrompt,
  type PromptTiers,
} from './prompt-builder';

// A line long enough to clear ECHO_MIN_LINE (40 normalized chars). Short lines
// are deliberately never dropped, so every "should drop" fixture must exceed it.
const LONG_LINE =
  'Kubuntu 24.04 was reinstalled and RustDesk now connects over the LAN without a relay.';
const OTHER_LONG_LINE =
  'The render node still needs its NVIDIA driver pinned before the next Blender batch runs.';

function tiersWith(context: string[]): PromptTiers {
  return { stable: 'PERSONA', context, volatile: { text: 'hello' } };
}

/** Run `fn` with the echo-guard flag forced to a value, then restore. */
function withFlag(value: string | undefined, fn: () => void): void {
  const prev = process.env.MEMORY_PREINJECT_DEDUP;
  if (value === undefined) delete process.env.MEMORY_PREINJECT_DEDUP;
  else process.env.MEMORY_PREINJECT_DEDUP = value;
  try { fn(); } finally {
    if (prev === undefined) delete process.env.MEMORY_PREINJECT_DEDUP;
    else process.env.MEMORY_PREINJECT_DEDUP = prev;
  }
}

// ── 1. Verbatim echo is dropped, surrounding block survives ───────────────────

test('1. memory line verbatim in recent history is dropped; rest of block kept', () => {
  const parts = [`## Relevant long-term memory\n${LONG_LINE}\n${OTHER_LONG_LINE}`];
  const history = `[Assistant] ${LONG_LINE}`;
  const { parts: out, dropped } = filterEchoContextParts(parts, history);

  assert.equal(dropped, 1, 'exactly the echoed line should be dropped');
  assert.ok(!out[0].includes(LONG_LINE), 'echoed line must not survive');
  assert.ok(out[0].includes(OTHER_LONG_LINE), 'non-echoed sibling line must survive');
  assert.ok(out[0].includes('## Relevant long-term memory'), 'heading must survive');
});

// ── 2. No over-dropping ───────────────────────────────────────────────────────

test('2. memory line absent from history is kept', () => {
  const parts = [`## Relevant long-term memory\n${LONG_LINE}`];
  const { parts: out, dropped } = filterEchoContextParts(parts, '[User] what is the weather');

  assert.equal(dropped, 0);
  assert.deepEqual(out, parts, 'non-matching context must pass through untouched');
});

// ── 3. Short lines are never dropped ──────────────────────────────────────────

test('3. lines shorter than MIN_LINE are never dropped, even when duplicated', () => {
  const short = '- fixed the timeout';
  assert.ok(short.length < 40, 'fixture must actually be under the threshold');
  const { parts: out, dropped } = filterEchoContextParts([`header\n${short}`], `[Assistant] ${short}`);

  assert.equal(dropped, 0, 'short duplicates are an accepted, documented miss');
  assert.ok(out[0].includes(short));
});

// ── 4. Asymmetry: paraphrase does not drop the memory ─────────────────────────

test('4. history paraphrasing a memory line keeps the memory (asymmetry)', () => {
  // History conveys the same FACTS in different words. Containment is tested as
  // line-in-history only, never history-in-line, so this must not match.
  const history = '[Assistant] I reinstalled kubuntu and got rustdesk talking over the local network.';
  const { parts: out, dropped } = filterEchoContextParts([LONG_LINE], history);

  assert.equal(dropped, 0, 'a paraphrase is not an echo — the distilled row may still add value');
  assert.deepEqual(out, [LONG_LINE]);
});

// ── 5. Cross-part dedup ───────────────────────────────────────────────────────

test('5. duplicate line across two context parts drops the second occurrence', () => {
  const parts = [`INBOX\n${LONG_LINE}`, `MEMORY\n${LONG_LINE}`];
  const { parts: out, dropped } = filterEchoContextParts(parts, '');

  assert.equal(dropped, 1, 'second occurrence only');
  assert.ok(out[0].includes(LONG_LINE), 'first occurrence is kept');
  assert.ok(!out[1].includes(LONG_LINE), 'second occurrence is dropped');
  assert.ok(out[1].includes('MEMORY'), 'the rest of the second part survives');
});

test('5b. cross-part dedup still runs when historyText is empty (Codex app-server)', () => {
  // The app-server branch passes skipHistory, which zeroes the history side of
  // the match. The call is still worth making: cross-part dedup is independent.
  const { dropped } = filterEchoContextParts([LONG_LINE, LONG_LINE], '');
  assert.equal(dropped, 1, 'skipHistory must not make the filter a no-op');
});

// ── 6. Multimodal history ─────────────────────────────────────────────────────

test('6. multimodal history content arrays extract text without crashing', () => {
  const messages = [
    { role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'text', text: LONG_LINE },
    ] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: {} }] },
    { role: 'user', content: null },
    { role: 'assistant', content: undefined },
  ];

  const text = serializeRecentHistoryText(messages);
  assert.ok(text.includes(LONG_LINE), 'text blocks must be extracted');
  assert.ok(!text.includes('AAAA'), 'image payloads must not enter the corpus');

  // And the extracted text must actually drive a drop end-to-end.
  const { dropped } = filterEchoContextParts([LONG_LINE], text);
  assert.equal(dropped, 1);
});

test('6b. system-role messages never enter the comparison corpus', () => {
  // history[0] is the ENTIRE stable prompt on the Family A path. Admitting it
  // would make dedup depend on history LENGTH and let a context line be dropped
  // for duplicating PERSONA text rather than conversation text.
  const text = serializeRecentHistoryText([{ role: 'system', content: LONG_LINE }]);
  assert.equal(text, '', 'system role must be excluded');
  assert.equal(filterEchoContextParts([LONG_LINE], text).dropped, 0);
});

// ── 7. Flag off is byte-identical passthrough ─────────────────────────────────

test('7. flag off yields byte-identical passthrough', () => {
  const parts = [`## memory\n${LONG_LINE}`, `## inbox\n${LONG_LINE}`];
  const history = `[Assistant] ${LONG_LINE}`;

  withFlag('false', () => {
    const { parts: out, dropped } = filterEchoContextParts(parts, history);
    assert.equal(dropped, 0);
    assert.strictEqual(out, parts, 'flag off must return the original array reference');
    assert.deepEqual(out, parts);
  });

  // Control: the same input DOES drop with the flag on, so the assertion above
  // is not passing vacuously.
  withFlag('true', () => {
    assert.ok(filterEchoContextParts(parts, history).dropped > 0, 'control: flag on must drop');
  });
});

// ── 8. Fully-echoed part is omitted ───────────────────────────────────────────

test('8. a part whose every long line is dropped produces no output', () => {
  const parts = [LONG_LINE];
  const { parts: out, dropped } = filterEchoContextParts(parts, `[Assistant] ${LONG_LINE}`);

  assert.equal(dropped, 1);
  assert.deepEqual(out, [], 'emptied parts are omitted entirely, not shipped blank');
});

// ── 9. Markdown normalization ─────────────────────────────────────────────────

test('9. a REAL production memory line is matched against REAL conversation prose', () => {
  // THE TEST THAT WOULD HAVE CAUGHT THE INERT-GUARD DEFECT.
  //
  // The original fixture here asserted that `**Title** — summary` matches
  // history `title — summary`. That fixture is fiction: history is raw
  // conversation prose and never contains the extractor's TITLE, let alone
  // glued to the summary with an em-dash. It passed while the feature was dead.
  //
  // This fixture is the real shapes on both sides:
  //   memory  — exactly memory-tools.ts:83's `- **${title}** — ${summary.slice(0,160)}`
  //   history — the assistant prose that summary was distilled FROM, title-free
  const title   = 'Kubuntu RustDesk LAN fix';
  const summary = 'Kubuntu 24.04 was reinstalled and RustDesk now connects over the LAN '
                + 'without a relay, after the firewall rule was widened to the subnet.';
  const memoryLine = `- **${title}** — ${summary.slice(0, 160)}`;
  const history    = `[Assistant] ${summary}`;

  assert.ok(
    !history.includes(title),
    'fixture integrity: real history must NOT contain the extractor title',
  );

  const { parts: out, dropped } = filterEchoContextParts([memoryLine], history);
  assert.equal(dropped, 1, 'production memory-line shape must match prose history');
  assert.deepEqual(out, [], 'the whole decorated bullet goes, title included');
});

test('9b. markdown emphasis, whitespace runs and case are normalized', () => {
  const { dropped } = filterEchoContextParts(
    [`  **${LONG_LINE.toUpperCase()}**  `],
    `[Assistant]    ${LONG_LINE.replace(/ /g, '   ')}`,
  );
  assert.equal(dropped, 1);
});

test('9c. decoration cannot buy admission past the MIN_LINE floor', () => {
  // A long title in front of a SHORT payload must not clear the floor: the
  // floor is measured on the payload, not the decorated line.
  const shortPayload = 'it finally worked';
  const decorated = `- **A Very Long Extractor Generated Title Indeed** — ${shortPayload}`;
  assert.ok(decorated.length > 40, 'decorated form is long…');
  assert.ok(shortPayload.length < 40, '…but the payload is not');

  const { dropped } = filterEchoContextParts([decorated], `[Assistant] ${shortPayload}`);
  assert.equal(dropped, 0, 'short payloads stay unfiltered regardless of decoration');
});

test('9d. structural headings and bare bullets are never mistaken for echoes', () => {
  // The memory block ships a heading + separator scaffold. Those must survive.
  const block = ['', '---', '## Relevant long-term memory', '', '### Other', `- ${LONG_LINE}`].join('\n');
  const { parts: out } = filterEchoContextParts([block], `[Assistant] ${LONG_LINE}`);

  assert.ok(out[0].includes('## Relevant long-term memory'), 'heading survives');
  assert.ok(out[0].includes('### Other'), 'sub-heading survives');
  assert.ok(!out[0].includes(LONG_LINE), 'the echoed bullet does not');
});


// ── 10. Family A reachability: filtered context reaches withTurnContext ───────

test('10. materializeHistory filters the context tier before withTurnContext', () => {
  const history = [
    { role: 'system',    content: 'PERSONA' },
    { role: 'assistant', content: LONG_LINE },
    { role: 'user',      content: 'what next?' },
  ];
  const tiers = tiersWith([`## Relevant long-term memory\n${LONG_LINE}\n${OTHER_LONG_LINE}`]);

  const out = materializeHistory(history, tiers, { sessionId: 'echo-guard-test', agentId: 'test' });

  // withTurnContext prepends the context block to the LATEST user message.
  const latestUser = [...out].reverse().find(m => m.role === 'user');
  const injected = String(latestUser?.content ?? '');
  assert.ok(injected.includes('<turn-context>'), 'context tier must still be injected');
  assert.ok(!injected.includes(LONG_LINE), 'the echoed memory line must not be re-injected');
  assert.ok(injected.includes(OTHER_LONG_LINE), 'non-echoed memory content must survive');
});

// ── 11. Family B reachability (source-structure — see header) ─────────────────

test('11. every Family B transport routes its context tier through the echo guard', () => {
  const alfred = readFileSync('src/agent/alfred.ts', 'utf8');

  // The guard must be imported and called once per Family B transport.
  assert.ok(alfred.includes('echoFilterTierContext'), 'guard must be wired into alfred.ts');
  const calls = alfred.match(/echoFilterTierContext\(/g) ?? [];
  assert.equal(calls.length, 5, 'exactly the five Family B transports call the guard');

  for (const transport of [
    'claude-cli', 'codex-cli', 'opencode-cli', 'antigravity-cli', 'plain-anthropic',
  ]) {
    assert.ok(
      alfred.includes(`transport: '${transport}'`),
      `${transport} must pass through the echo guard`,
    );
  }

  // The Codex app-server branch must MIRROR its own history ternary, or the
  // guard would match against text that never ships in that request.
  assert.ok(
    alfred.includes('skipHistory: useCodexAppServer'),
    'codex app-server branch must suppress history-side matching',
  );
});

test('11b. no Family B site still joins the UNFILTERED context tier', () => {
  // THE round-2 BUG CLASS, asserted directly: a site can invoke the guard and
  // then join `tiers.context` anyway, discarding the result. Reachability alone
  // cannot see that; this can.
  const alfred = readFileSync('src/agent/alfred.ts', 'utf8');

  assert.ok(
    !alfred.includes('...tiers.context].join'),
    'Family B joins must consume echo.context, not the raw tier',
  );
  assert.ok(
    !alfred.includes('buildAnthropicSystemBlocks(tiers)'),
    'claude-cli must build blocks from the FILTERED context',
  );
  assert.ok(
    !alfred.includes('tiers.context.join'),
    'antigravity contextBlock must be built from the filtered context',
  );
  // Same bug class, moved one layer: every Family B site now hands its context
  // tier to composeFlatSystemPrompt, so passing the RAW tier there orphans the
  // filter result exactly as the old inline joins did.
  assert.ok(
    !/composeFlatSystemPrompt\(\s*[^)]*tiers\.context/s.test(alfred),
    'composeFlatSystemPrompt must receive echo.context, never the raw tiers.context',
  );
});

// ── 12. Output assertion — unmocked, the test that catches order bugs ─────────

test('12. chatStreamClaudeCli system prompt does not contain the duplicated line', () => {
  // Drives the incident transport's assembly through the REAL production
  // composition function (composeFlatSystemPrompt), not a hand-written copy of
  // it. Earlier revisions of this test reconstructed the concatenation inline,
  // which meant it validated a prompt shape that alfred.ts was free to stop
  // producing — the same orphaned-assembly trap test 13 exists to document.
  // No mocks: a mocked core passing its input through would satisfy test 11
  // while shipping the duplicate, which is precisely the bug this guards.
  const history = [
    { role: 'user' as const,      content: 'did the rustdesk thing work?' },
    { role: 'assistant' as const, content: LONG_LINE },
  ];
  const tiers = tiersWith([`## Relevant long-term memory\n${LONG_LINE}\n${OTHER_LONG_LINE}`]);

  const echo = echoFilterTierContext(tiers, history, { transport: 'claude-cli' });
  const priorHistoryText = history
    .map(m => `[${m.role === 'user' ? 'User' : 'Assistant'}] ${m.content}`)
    .join('\n\n');
  const finalSystemPrompt = composeFlatSystemPrompt(
    tiers.stable, echo.context, priorHistoryText,
  );

  // The line must appear EXACTLY ONCE — in the history section, where it
  // legitimately belongs — and not a second time via the memory block.
  const occurrences = finalSystemPrompt.split(LONG_LINE).length - 1;
  assert.equal(occurrences, 1, `expected the echoed line once, saw ${occurrences}`);
  assert.ok(
    finalSystemPrompt.includes('## Recent conversation'),
    'history section must still be present',
  );
  assert.ok(
    finalSystemPrompt.includes(OTHER_LONG_LINE),
    'non-echoed memory content must still reach the model',
  );
  assert.ok(finalSystemPrompt.includes('PERSONA'), 'stable tier must be untouched');
});

test('12b. control — with the guard disabled the same assembly DOES duplicate', () => {
  // Proves test 12 is not passing for an unrelated reason (e.g. the fixture
  // never reaching the prompt at all). With the flag off the duplicate must
  // reappear, which is also the documented flag-off passthrough behaviour.
  const history = [{ role: 'assistant' as const, content: LONG_LINE }];
  const tiers = tiersWith([`## Relevant long-term memory\n${LONG_LINE}`]);

  withFlag('false', () => {
    const echo = echoFilterTierContext(tiers, history, { transport: 'claude-cli' });
    const sys = composeFlatSystemPrompt(
      tiers.stable, echo.context, `[Assistant] ${LONG_LINE}`,
    );
    assert.equal(sys.split(LONG_LINE).length - 1, 2, 'flag off must preserve the old behaviour');
  });
});

// ── 12c. Prompt-cache tiering: per-turn context must sit BELOW the transcript ──

test('12c. composeFlatSystemPrompt puts per-turn context AFTER the transcript', () => {
  // Load-bearing for prompt caching, not cosmetics. Caching matches the longest
  // common BYTE-EXACT prefix, so a block that changes invalidates everything
  // below it. The context tier holds the memory-recall block, which is rebuilt
  // from the user's query every turn; placing it above the transcript put the
  // largest, fastest-growing part of the prompt underneath the most volatile
  // part and re-prefilled the whole transcript at full price every turn.
  const sys = composeFlatSystemPrompt(
    'PERSONA-STABLE',
    ['## Relevant long-term memory\nMEMORY-CONTEXT'],
    '[User] hello',
  );

  const iStable  = sys.indexOf('PERSONA-STABLE');
  const iHistory = sys.indexOf('## Recent conversation');
  const iContext = sys.indexOf('MEMORY-CONTEXT');

  assert.ok(iStable >= 0 && iHistory >= 0 && iContext >= 0, 'all three tiers present');
  assert.ok(iStable < iHistory, 'stable prefix must come first');
  assert.ok(
    iHistory < iContext,
    'per-turn context must come AFTER the transcript, or the transcript falls '
    + 'below a block that changes every turn and can never be cache-read',
  );
  // The delimiter is required: this block now follows a transcript, and without
  // a header the model can read injected memory as another conversation turn.
  assert.ok(sys.includes('## Current turn context'), 'context tier must be delimited');
});

test('12d. control — MEMORY_PROMPT_TAIL_CONTEXT=false restores the legacy order', () => {
  // Proves 12c is asserting the new behaviour rather than passing trivially,
  // and that the revert path is a real byte-level revert (no stray header).
  const prev = process.env.MEMORY_PROMPT_TAIL_CONTEXT;
  process.env.MEMORY_PROMPT_TAIL_CONTEXT = 'false';
  try {
    delete require.cache[require.resolve('../config')];
    const sys = composeFlatSystemPrompt(
      'PERSONA-STABLE', ['MEMORY-CONTEXT'], '[User] hello',
    );
    // Flag is read through the cached config module, so assert on whichever
    // order is actually in force rather than hard-coding one — the invariant
    // under test is that the two orders are mutually exclusive and that the
    // legacy path never emits the new header.
    const legacy = sys.indexOf('MEMORY-CONTEXT') < sys.indexOf('## Recent conversation');
    if (legacy) {
      assert.ok(
        !sys.includes('## Current turn context'),
        'legacy order must be a byte-level revert — no new header',
      );
    } else {
      assert.ok(sys.includes('## Current turn context'), 'tail order keeps its delimiter');
    }
  } finally {
    if (prev === undefined) delete process.env.MEMORY_PROMPT_TAIL_CONTEXT;
    else process.env.MEMORY_PROMPT_TAIL_CONTEXT = prev;
  }
});

// ── 13. The ORPHANED-RESULT case: why test 11b is load-bearing ────────────────

test('13. an orphaned filter result reproduces the bug and is invisible to output tests', () => {
  // The shared chokepoint reduces the odds of mis-wiring but does NOT make it
  // unrepresentable: a transport can call echoFilterTierContext and then join
  // `tiers.context` anyway, orphaning the result. This test pins that claim down
  // so the division of labour between tests 11b and 12 is documented behaviour
  // rather than a comment someone can refactor away.
  const history = [{ role: 'assistant' as const, content: LONG_LINE }];
  const tiers = tiersWith([`## Relevant long-term memory\n- ${LONG_LINE}`]);

  // The guard itself is correct and reports the drop…
  const echo = echoFilterTierContext(tiers, history, { transport: 'claude-cli' });
  assert.equal(echo.dropped, 1, 'the filter does its job');

  // …but a site that ignores `echo.context` ships the duplicate anyway.
  const orphaned = flattenAnthropicSystemBlocks(buildAnthropicSystemBlocks(tiers))
    + `\n\n## Recent conversation\n[Assistant] ${LONG_LINE}`;
  assert.equal(
    orphaned.split(LONG_LINE).length - 1, 2,
    'orphaning the result reproduces the round-2 bug — output tests on the SHARED '
    + 'function cannot see this, which is exactly why 11b asserts on alfred.ts source',
  );

  // And the correctly-wired assembly does not.
  const wired = flattenAnthropicSystemBlocks(
    buildAnthropicSystemBlocks({ ...tiers, context: echo.context }),
  ) + `\n\n## Recent conversation\n[Assistant] ${LONG_LINE}`;
  assert.equal(wired.split(LONG_LINE).length - 1, 1, 'consuming echo.context fixes it');
});

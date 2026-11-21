/**
 * Guard: Kev-4B's search_tools shortlist assist (v3 spec Feature 2, Notepad
 * `dc6a0090` + `§12` correction, plus Oracle's 2026-11-20 merged-code stress
 * test) may only REORDER the already-deterministic lexical shortlist — never
 * introduce a candidate, never drop one to fit the token budget, never change
 * what the agent actually receives, and never fire outside the margin gate.
 *
 * THE INVARIANTS UNDER TEST
 * -------------------------
 * 1. §12's measured regression: on the 4 retained decisive fixtures, the
 *    re-rank changes the top entry in 3 of 4 — NOT the 3-of-4-agree figure an
 *    earlier draft wrongly claimed before Oracle corrected it. Pin the REAL
 *    number so nobody "fixes" this back to matching lexical order.
 * 2. Abstaining (margin < 0.5) never reorders — the lexical-first entry is the
 *    status-quo fallback, not a feature of this module.
 * 3. The menu-fit bug Oracle caught porting router.ts's "drop the tail to fit"
 *    policy must not exist here: an over-budget menu is fit by shrinking
 *    DESCRIPTION LENGTH only. Every original candidate name must still reach
 *    Kev-4B.
 * 4. If even the floor description length cannot fit the budget, skip Kev-4B
 *    entirely (no HTTP call) rather than drop a candidate.
 * 5. The call site is capped to 4 concurrent Kev-4B calls.
 * 6. A prior, unrelated, successful call through this module must not leave
 *    any state that disarms or alphabetizes a later ambiguous call — the same
 *    "one successful unrelated call silently disarmed the guard" shape as the
 *    fabrication-guard regressions (src/agent/fabrication-guard-wiring.test.ts).
 * 7. BLOCKER (2026-11-20 review): a decisive pick outside the caller's `limit`
 *    window must not be able to introduce a tool the agent would never have
 *    seen, nor evict the true lexical entry at that position.
 * 8. BLOCKER (2026-11-20 review): every outcome — decisive, abstain, no-opinion
 *    (any skip reason), breaker-open — is logged at INFO with `query`
 *    attached, mirroring `classifyMemoryType`'s onSkip wiring. A dead lane must
 *    never be indistinguishable from "lexical was already right".
 * 9. A consecutive-run of transient (box-health) failures opens a breaker that
 *    skips the network entirely until it cools down.
 */

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { SearchToolCandidate } from './kev4b-tool-rerank';
import { logger } from '../utils/logger';

/** Default menu window for fixtures below — matches KEV4B_MAX_OPTIONS so existing behaviour is unaffected by the limit clamp. */
const DEFAULT_LIMIT = 10;

/** Stub endpoint returning a canned answers payload; records every request body received. */
async function withStub(
  payload: unknown,
  fn: (hits: () => unknown[]) => Promise<void>,
  opts: { status?: number; delayMs?: number } = {},
): Promise<void> {
  const bodies: unknown[] = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const server = http.createServer((req, res) => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      bodies.push(JSON.parse(raw || '{}'));
      const finish = () => {
        concurrent--;
        res.writeHead(opts.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (opts.delayMs) setTimeout(finish, opts.delayMs);
      else finish();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;

  const prevEnabled = process.env.KEV4B_ENABLED;
  const prevUrl = process.env.KEV4B_URL;
  process.env.KEV4B_ENABLED = 'true';
  process.env.KEV4B_URL = `http://127.0.0.1:${port}`;
  try {
    await fn(() => bodies);
  } finally {
    if (prevEnabled === undefined) delete process.env.KEV4B_ENABLED;
    else process.env.KEV4B_ENABLED = prevEnabled;
    if (prevUrl === undefined) delete process.env.KEV4B_URL;
    else process.env.KEV4B_URL = prevUrl;
    await new Promise<void>(r => server.close(() => r()));
  }
  (withStub as unknown as { lastMaxConcurrent?: number }).lastMaxConcurrent = maxConcurrent;
}

function maxConcurrentSeen(): number {
  return (withStub as unknown as { lastMaxConcurrent?: number }).lastMaxConcurrent ?? 0;
}

/** Monkeypatch logger.info for the duration of fn; logger is a plain exported object so this needs no mock-loader flag. */
async function captureInfoLogs(fn: () => Promise<void>): Promise<Array<{ message: string; data: unknown }>> {
  const calls: Array<{ message: string; data: unknown }> = [];
  const orig = logger.info;
  logger.info = ((message: string, data?: unknown) => { calls.push({ message, data }); }) as typeof logger.info;
  try {
    await fn();
  } finally {
    logger.info = orig;
  }
  return calls;
}

const okAnswer = (choice: string, probabilities: Record<string, number>) => ({
  answers: { TOOL_PICK: { type: 'choice', choice, probabilities, confidence: 0.9 } },
});

const names = (cands: SearchToolCandidate[]) => cands.map(c => c.name);

// Breaker state is module-level and must not leak between tests — every test
// below gets a clean slate, matching the reset discipline used elsewhere in
// this repo for module-level test state.
beforeEach(async () => {
  const { _resetKev4bRerankBreakerForTest } = await import('./kev4b-tool-rerank');
  _resetKev4bRerankBreakerForTest();
});

// ── §12 regression fixtures — the 4 decisive + 2 abstain cases Oracle's ────
// stress test retained. Menu order below IS the lexical order (already
// deterministic, exactly as handleSearchTools would hand it off).

const SEND_MESSAGE: SearchToolCandidate[] = [
  { name: 'discord_react', description: 'React to a Discord message with an emoji.', score: 50 },
  { name: 'write_note', description: 'Write a Markdown note to the shared Notepad.', score: 40 },
  { name: 'notify_user', description: 'Send a notification message directly to the human user.', score: 30 },
  { name: 'send_image_to_user', description: 'Display an image inline in the current chat reply.', score: 20 },
];

const SHELL_COMMAND: SearchToolCandidate[] = [
  { name: 'bash_run', description: 'Executes a given bash command and returns its output.', score: 50 },
  { name: 'ssh_run', description: 'Run a shell command on a remote host.', score: 40 },
  { name: 'fs_write', description: 'Write to a file on the host.', score: 30 },
  { name: 'run_skill_script', description: 'Invoke any registered tool by name.', score: 20 },
];

const SSH_MACHINE: SearchToolCandidate[] = [
  { name: 'ssh_list_machines', description: 'List registered SSH machines.', score: 50 },
  { name: 'ssh_run', description: 'Run a shell command on a remote host via SSH.', score: 40 },
  { name: 'ssh_upload', description: 'Upload a file to a remote host via SSH.', score: 30 },
  { name: 'bash_run', description: 'Executes a given bash command locally.', score: 20 },
];

const UPLOAD_FILE: SearchToolCandidate[] = [
  { name: 'get_attachment', description: 'Retrieve a document the user uploaded in this chat session.', score: 70 },
  { name: 'list_attachments', description: 'List all documents the user has uploaded.', score: 60 },
  { name: 'list_uploads', description: 'List every file the user uploaded in this session.', score: 50 },
  { name: 'get_upload', description: 'Get one uploaded file by its id.', score: 40 },
  { name: 'analyze_image', description: 'Look at an uploaded image and describe it.', score: 30 },
  { name: 'send_document', description: 'Send a file from disk to the user as a downloadable attachment.', score: 20 },
  { name: 'ssh_upload', description: 'Upload a file from the local host to a remote machine via SSH.', score: 10 },
];

const SEARCH_WEB: SearchToolCandidate[] = [
  { name: 'web_search', description: 'Search the live web via SearXNG metasearch.', score: 50 },
  { name: 'mcp__gemini_web__gemini_search', description: 'Search using Gemini web grounding.', score: 40 },
];

const GENERATE_IMAGE: SearchToolCandidate[] = [
  { name: 'generate_image', description: 'Generate an image from a prompt.', score: 50 },
  { name: 'mcp__canva__generate-design', description: 'Generate a design in Canva.', score: 40 },
];

// ── 1. the pinned §12 number: 3 of 4 decisive cases PROMOTE, 1 of 4 agrees ──

test('decisive: lexical-first-misleading cases are promoted (3 of 4, the measured figure)', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');

  await withStub(okAnswer('notify_user', { notify_user: 0.9, discord_react: 0.05, write_note: 0.03, send_image_to_user: 0.02 }), async () => {
    const out = await rerankSearchResults('send message to user', SEND_MESSAGE, DEFAULT_LIMIT);
    assert.equal(out[0].name, 'notify_user', 'must promote notify_user over the misleading lexical-first discord_react');
    assert.notDeepEqual(names(out), names(SEND_MESSAGE), 'order must have changed');
  });

  await withStub(okAnswer('ssh_run', { ssh_run: 0.9, ssh_list_machines: 0.05, ssh_upload: 0.03, bash_run: 0.02 }), async () => {
    const out = await rerankSearchResults('ssh to a machine', SSH_MACHINE, DEFAULT_LIMIT);
    assert.equal(out[0].name, 'ssh_run', 'must promote ssh_run over the misleading lexical-first ssh_list_machines');
    assert.notDeepEqual(names(out), names(SSH_MACHINE));
  });

  await withStub(okAnswer('ssh_upload', { ssh_upload: 0.9, get_attachment: 0.05, list_attachments: 0.02, list_uploads: 0.01, get_upload: 0.01, analyze_image: 0.005, send_document: 0.005 }), async () => {
    const out = await rerankSearchResults('upload a file', UPLOAD_FILE, DEFAULT_LIMIT);
    assert.equal(out[0].name, 'ssh_upload', 'must promote the real upload tool over the misleading lexical-first get_attachment (a read)');
    assert.notDeepEqual(names(out), names(UPLOAD_FILE));
  });
});

test('decisive: the 1-of-4 case where the pick already agrees with lexical-first is a no-op', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  await withStub(okAnswer('bash_run', { bash_run: 0.9, ssh_run: 0.05, fs_write: 0.03, run_skill_script: 0.02 }), async () => {
    const out = await rerankSearchResults('run a shell command', SHELL_COMMAND, DEFAULT_LIMIT);
    assert.equal(out[0].name, 'bash_run');
    assert.deepEqual(names(out), names(SHELL_COMMAND), 'already-agreeing pick must leave order unchanged');
  });
});

// ── 2. abstain never reorders, and is logged at INFO (not debug) ───────────

test('abstain (margin < 0.5) leaves lexical order untouched, even when Kev has a top pick', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');

  // margin = 0.5065 - 0.4935 = 0.013
  await withStub(okAnswer('web_search', { web_search: 0.5065, 'mcp__gemini_web__gemini_search': 0.4935 }), async () => {
    const out = await rerankSearchResults('search the web', SEARCH_WEB, DEFAULT_LIMIT);
    assert.deepEqual(names(out), names(SEARCH_WEB));
  });

  // margin = 0.54 - 0.46 = 0.08
  await withStub(okAnswer('generate_image', { generate_image: 0.54, 'mcp__canva__generate-design': 0.46 }), async () => {
    const out = await rerankSearchResults('generate an image', GENERATE_IMAGE, DEFAULT_LIMIT);
    assert.deepEqual(names(out), names(GENERATE_IMAGE));
  });
});

test('abstain is logged at INFO with margin, kevTopPick and lexicalFirst (2026-11-20 review item 3)', async () => {
  let calls: Array<{ message: string; data: unknown }> = [];
  await withStub(okAnswer('web_search', { web_search: 0.5065, 'mcp__gemini_web__gemini_search': 0.4935 }), async () => {
    calls = await captureInfoLogs(async () => {
      const { rerankSearchResults } = await import('./kev4b-tool-rerank');
      await rerankSearchResults('search the web', SEARCH_WEB, DEFAULT_LIMIT);
    });
  });
  const abstainLog = calls.find(c => c.message === 'search_tools: kev4b below margin gate, keeping lexical order');
  assert.ok(abstainLog, 'abstain outcome must be logged at INFO, not left at debug');
  const data = abstainLog!.data as Record<string, unknown>;
  assert.equal(data.kevTopPick, 'web_search');
  assert.equal(data.lexicalFirst, 'web_search');
  assert.ok(typeof data.descriptionChars === 'number', 'descriptionChars must be reported (review item 4)');
});

// ── 3. never drop a candidate to fit the token budget ──────────────────────

test('an over-budget menu is fit by shrinking descriptions, never by dropping a candidate', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  const longDescription = 'x'.repeat(400); // forces the first fitMenu attempt(s) over budget
  // Realistic-length namespaced names so even the FIRST shrink step (110 chars)
  // is still over the 360-token ceiling — this exercises the loop across more
  // than one iteration, not just the initial truncation.
  const bigMenu: SearchToolCandidate[] = Array.from({ length: 10 }, (_, i) => ({
    name: `mcp__toolkit_namespace__something_tool_${i}`,
    description: longDescription,
    score: 80 - i,
  }));
  const probs = Object.fromEntries(bigMenu.map((c, i) => [c.name, i === 0 ? 0.9 : 0.1 / 9]));

  await withStub(okAnswer(bigMenu[0].name, probs), async (hits) => {
    const out = await rerankSearchResults('do a thing', bigMenu, DEFAULT_LIMIT);
    assert.equal(out.length, bigMenu.length, 'no candidate may be dropped');
    const [body] = hits() as Array<{ questions: Record<string, { criteria: Record<string, string> }> }>;
    const sentCriteria = body.questions.TOOL_PICK.criteria;
    assert.deepEqual(
      Object.keys(sentCriteria).sort(),
      bigMenu.map(c => c.name).sort(),
      'every original candidate name must still reach Kev-4B after shrinking',
    );
  });
});

test('when even the floor description length cannot fit the budget, Kev-4B is skipped (not dropped-from) and logged at INFO', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  // Long NAMES (never shrunk) alone blow the budget regardless of description
  // length — even at the MIN_DESCRIPTION_CHARS floor this is ~460 tokens of
  // names alone, well over the 360-token ceiling.
  const namePad = 'x'.repeat(100);
  const pathologicalMenu: SearchToolCandidate[] = Array.from({ length: 10 }, (_, i) => ({
    name: `mcp__some_long_toolkit_namespace__an_extremely_long_tool_name_${namePad}_${i}`,
    description: 'short',
    score: 10 - i,
  }));

  let calls: Array<{ message: string; data: unknown }> = [];
  await withStub(okAnswer(pathologicalMenu[0].name, { [pathologicalMenu[0].name]: 0.9 }), async (hits) => {
    calls = await captureInfoLogs(async () => {
      const out = await rerankSearchResults('do a thing', pathologicalMenu, DEFAULT_LIMIT);
      assert.deepEqual(names(out), names(pathologicalMenu), 'must fall back to lexical order untouched');
    });
    assert.equal(hits().length, 0, 'must not even reach the network when the floor cannot fit');
  });
  const skipLog = calls.find(c => c.message === 'search_tools: kev4b no opinion');
  assert.ok(skipLog, 'the floor-does-not-fit skip must be logged at INFO, not silently dropped');
  assert.equal((skipLog!.data as Record<string, unknown>).reason, 'menu-does-not-fit-budget');
});

// ── 4. concurrency cap ──────────────────────────────────────────────────────

test('concurrent calls through this call site are capped at 4', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  await withStub(
    okAnswer('bash_run', { bash_run: 0.9, ssh_run: 0.05, fs_write: 0.03, run_skill_script: 0.02 }),
    async () => {
      await Promise.all(
        Array.from({ length: 8 }, () => rerankSearchResults('run a shell command', SHELL_COMMAND, DEFAULT_LIMIT)),
      );
    },
    { delayMs: 30 },
  );
  assert.ok(maxConcurrentSeen() <= 4, `expected max 4 concurrent, saw ${maxConcurrentSeen()}`);
  assert.ok(maxConcurrentSeen() >= 1, 'sanity: the stub must have actually been hit');
});

// ── 5. fabrication-guard-shaped regression: one prior unrelated success ────
// must not disarm a later ambiguous call (same shape as
// src/agent/fabrication-guard-wiring.test.ts's "one successful unrelated
// call silently disarmed the guard" class of bug).

test('a prior successful unrelated call does not disarm a later ambiguous rerank', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');

  // "one successful unrelated tool call" stand-in: a trivial single-candidate
  // search that short-circuits before ever reaching the network.
  const unrelated = await rerankSearchResults('list my uploads', [
    { name: 'list_uploads', description: 'List every file the user uploaded.', score: 50 },
  ], DEFAULT_LIMIT);
  assert.equal(unrelated.length, 1);

  // The ambiguous call immediately after must still promote correctly — not
  // silently fall back to alphabetical/lexical order because of state the
  // first call left behind.
  await withStub(okAnswer('notify_user', { notify_user: 0.9, discord_react: 0.05, write_note: 0.03, send_image_to_user: 0.02 }), async () => {
    const out = await rerankSearchResults('send message to user', SEND_MESSAGE, DEFAULT_LIMIT);
    assert.equal(out[0].name, 'notify_user', 'later ambiguous call must still resolve correctly, not alphabetically');
  });
});

// ── 6. basic gates ───────────────────────────────────────────────────────────

test('disabled config is a total no-op (same lexical order back)', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  const prev = process.env.KEV4B_ENABLED;
  delete process.env.KEV4B_ENABLED;
  const out = await rerankSearchResults('run a shell command', SHELL_COMMAND, DEFAULT_LIMIT);
  assert.deepEqual(names(out), names(SHELL_COMMAND));
  if (prev !== undefined) process.env.KEV4B_ENABLED = prev;
});

test('fewer than two candidates is a no-op', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  const solo: SearchToolCandidate[] = [{ name: 'only_tool', description: 'the only match', score: 1 }];
  const out = await rerankSearchResults('anything', solo, DEFAULT_LIMIT);
  assert.deepEqual(out, solo);
});

// ── 7. BLOCKER regression: the limit-window composition bug ────────────────
// Oracle's merged-code stress test: at limit < KEV4B_MAX_OPTIONS, a decisive
// pick at lexical index 7 could introduce tool_7 into the output and evict the
// true lexical entry at the limit boundary. The fix clamps the menu window to
// Math.min(KEV4B_MAX_OPTIONS, limit) so Kev-4B is never even OFFERED a
// candidate outside that window.

const TEN_TOOLS: SearchToolCandidate[] = Array.from({ length: 10 }, (_, i) => ({
  name: `tool_${i}`,
  description: `tool number ${i}, does a thing`,
  score: 100 - i,
}));

test('a decisive pick outside the limit window cannot be offered, introduced, or evict anything', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  // Kev "wants" tool_7, but at limit=5 the window is only tool_0..tool_4 —
  // tool_7 must never even reach the menu sent to Kev-4B.
  await withStub(okAnswer('tool_7', { tool_7: 0.9, tool_0: 0.1 }), async (hits) => {
    const out = await rerankSearchResults('do a thing', TEN_TOOLS, 5);
    assert.deepEqual(names(out), names(TEN_TOOLS), 'an off-window choice must be rejected as off-menu, order unchanged');
    const [body] = hits() as Array<{ questions: Record<string, { criteria: Record<string, string> }> }>;
    const sentNames = Object.keys(body.questions.TOOL_PICK.criteria).sort();
    assert.deepEqual(
      sentNames,
      ['tool_0', 'tool_1', 'tool_2', 'tool_3', 'tool_4'],
      'tool_7 (outside the limit=5 window) must never be offered to Kev-4B',
    );
  });
});

test('promotion still works correctly within a clamped limit window', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  await withStub(okAnswer('tool_2', { tool_2: 0.9, tool_0: 0.1 }), async () => {
    const out = await rerankSearchResults('do a thing', TEN_TOOLS, 5);
    assert.equal(out[0].name, 'tool_2', 'an in-window pick must still be promotable');
    assert.equal(out.length, 10, 'rerankSearchResults returns the full array; the caller slices to limit separately');
  });
});

// ── 8. BLOCKER regression: every outcome is logged at INFO, onSkip is wired ─
// Mirrors classifyMemoryType's reference shape (kev-type-classifier.ts) and
// its test 17. This is the THIRD call site to independently rediscover the
// same "dead lane is indistinguishable from unanimous agreement" bug.

test('onSkip is wired: a malformed answer is logged at INFO with its real reason and the query attached', async () => {
  let calls: Array<{ message: string; data: unknown }> = [];
  // `noul`-shaped body -> askChoice's own validation rejects it -> skip('malformed-answer').
  await withStub({ answers: { TOOL_PICK: { type: 'noul', noul: 0.9 } } }, async () => {
    calls = await captureInfoLogs(async () => {
      const { rerankSearchResults } = await import('./kev4b-tool-rerank');
      const out = await rerankSearchResults('weird query', SHELL_COMMAND, DEFAULT_LIMIT);
      assert.deepEqual(names(out), names(SHELL_COMMAND));
    });
  });
  const noOpinion = calls.find(c => c.message === 'search_tools: kev4b no opinion');
  assert.ok(noOpinion, 'no-opinion outcome must be logged at INFO — this is blocker 1 from the 2026-11-20 review');
  const data = noOpinion!.data as Record<string, unknown>;
  assert.equal(data.reason, 'malformed-answer', 'the REAL skip reason must be captured via onSkip, not left as "unknown"');
  assert.equal(data.query, 'weird query', 'the query must be attached so dead-lane events can be correlated to what they cost');
});

test('an HTTP error is logged at INFO with reason "http-error" and the status detail', async () => {
  let calls: Array<{ message: string; data: unknown }> = [];
  await withStub({ error: 'boom' }, async () => {
    calls = await captureInfoLogs(async () => {
      const { rerankSearchResults } = await import('./kev4b-tool-rerank');
      await rerankSearchResults('q', SHELL_COMMAND, DEFAULT_LIMIT);
    });
  }, { status: 500 });
  const noOpinion = calls.find(c => c.message === 'search_tools: kev4b no opinion');
  assert.ok(noOpinion);
  assert.equal((noOpinion!.data as Record<string, unknown>).reason, 'http-error');
  assert.equal((noOpinion!.data as Record<string, unknown>).status, 500);
});

// ── 9. breaker: consecutive transient failures skip the network entirely ───

test('breaker trips after 3 consecutive transient (box-health) failures and skips the network until reset', async () => {
  const { rerankSearchResults } = await import('./kev4b-tool-rerank');
  await withStub({ error: 'boom' }, async (hits) => {
    await rerankSearchResults('q1', SHELL_COMMAND, DEFAULT_LIMIT);
    await rerankSearchResults('q2', SHELL_COMMAND, DEFAULT_LIMIT);
    await rerankSearchResults('q3', SHELL_COMMAND, DEFAULT_LIMIT);
    assert.equal(hits().length, 3, 'sanity: three real attempts should have reached the network');

    let calls: Array<{ message: string; data: unknown }> = [];
    calls = await captureInfoLogs(async () => {
      await rerankSearchResults('q4', SHELL_COMMAND, DEFAULT_LIMIT);
    });
    assert.equal(hits().length, 3, 'the breaker must skip the 4th call without hitting the network');
    const breakerLog = calls.find(c => c.message === 'search_tools: kev4b no opinion');
    assert.ok(breakerLog);
    assert.equal((breakerLog!.data as Record<string, unknown>).reason, 'breaker-open');
  }, { status: 500 });
});

test('a decisive answer resets the consecutive-failure counter (one good call re-arms the lane)', async () => {
  const { rerankSearchResults, _resetKev4bRerankBreakerForTest } = await import('./kev4b-tool-rerank');
  _resetKev4bRerankBreakerForTest();

  // Two transient failures (under the threshold of 3)...
  await withStub({ error: 'boom' }, async () => {
    await rerankSearchResults('q1', SHELL_COMMAND, DEFAULT_LIMIT);
    await rerankSearchResults('q2', SHELL_COMMAND, DEFAULT_LIMIT);
  }, { status: 500 });

  // ...then a real decisive answer, which must reset the counter rather than
  // carry the 2 failures forward toward the threshold.
  await withStub(okAnswer('bash_run', { bash_run: 0.9, ssh_run: 0.05, fs_write: 0.03, run_skill_script: 0.02 }), async () => {
    const out = await rerankSearchResults('q3', SHELL_COMMAND, DEFAULT_LIMIT);
    assert.equal(out[0].name, 'bash_run');
  });

  // Two more failures should NOT trip the breaker (counter was reset, this is only 2 of 3).
  await withStub({ error: 'boom' }, async (hits) => {
    await rerankSearchResults('q4', SHELL_COMMAND, DEFAULT_LIMIT);
    await rerankSearchResults('q5', SHELL_COMMAND, DEFAULT_LIMIT);
    assert.equal(hits().length, 2, 'both calls must have actually reached the network -- breaker must not be open yet');
  }, { status: 500 });
});

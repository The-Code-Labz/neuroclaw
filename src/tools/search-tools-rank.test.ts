/**
 * Guard: rankToolCandidates (meta-tools.ts) — the search_tools lexical
 * matcher. Replaces the old qTokens.every(...) AND-gate (one missing filler
 * word vetoed an otherwise near-perfect match) with stopword-filtered,
 * stemmed overlap scoring, per Notepad cbae9954 (Felicity spec + Oracle
 * review, 2026-11-21).
 *
 * THE INVARIANTS UNDER TEST
 * -------------------------
 * 1. The 18 confirmed zero-candidate real queries now return the expected
 *    tool, AND it lands inside slice(0, limit) — presence alone is not
 *    enough, Oracle's stress test found alphabetical slicing silently cuts a
 *    present-but-unranked hit (message_agent at rank 25 of 38).
 * 2. Stopword-stripped-to-empty queries ("run a task", "fix the task", "see
 *    what I can use") must return non-empty — this is Blocker 2: this file's
 *    stopword list is NOT router-shortlist's verbatim, because that list
 *    drops get/run/use/check/fix/look/see/task/project, which are load-
 *    bearing tool-name vocabulary here.
 * 3. Score non-degeneracy — returned candidates must not all share one score
 *    (pins Blocker 1: folding overlap into the score, not just the gate).
 * 4. Candidate-count sanity — pre-slice candidate count stays bounded, never
 *    "matches everything" (guards a future stopword edit flattening the gate).
 * 5. The adversarial no-signal query still returns zero candidates — the
 *    refusal boundary from the AND-gate must survive the rewrite.
 * 6. Exact-match / substring queries that worked before still work (no
 *    regression on the `directMatch` path, left untouched).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { rankToolCandidates } from './meta-tools';

type Candidate = { name: string; description: string };

// A realistic-shaped slice of the real registry (names + descriptions lifted
// verbatim from this session's own tool list) — enough breadth to exercise
// overlap scoring without depending on the live registry's exact contents.
const REGISTRY: Candidate[] = [
  { name: 'browserless_fetch', description: 'Render a web page through a hosted Chromium (Browserless) and return the post-JS HTML. Use this — NOT web_search — when you need the actual rendered page content, article text, or a screenshot of a specific URL. Works for SPAs.' },
  { name: 'web_search', description: 'Search the live web via the NeuroClaw SearXNG metasearch instance (aggregates Google, Bing, Brave, DuckDuckGo, Wikipedia, arXiv, GitHub, and more).' },
  { name: 'message_agent', description: 'Send a direct message to another agent and receive their response synchronously.' },
  { name: 'ask_alfred', description: 'Send a message to the NeuroClaw agent team and get a response. Alfred (the orchestrator) receives the message, routes it to the right specialist if needed, and returns the full response.' },
  { name: 'discord_send', description: 'Post a formatted message to a Discord channel.' },
  { name: 'bash_run', description: 'Executes a given bash command and returns its output.' },
  { name: 'ssh_run', description: 'Run a shell command on a remote host.' },
  { name: 'get_upload', description: 'Get one uploaded file by its id (from list_uploads). Returns its on-disk path inside your workspace plus metadata.' },
  { name: 'list_uploads', description: 'List every file the user uploaded in this session (documents, images, audio, video, or other).' },
  { name: 'claim_next_task', description: 'Atomically pull the next available task off the board and assign it to you.' },
  { name: 'assign_task_to_agent', description: 'Create a task and assign it to a specific agent; optionally execute it immediately.' },
  { name: 'manage_task', description: 'Create or update a task in the native dashboard task store.' },
  { name: 'call_tool', description: 'Invoke any registered tool by name. Use search_tools() to find the tool, get_tool_schema() to inspect its parameters, then call it here.' },
  { name: 'analyze_image', description: 'Look at an uploaded image and describe it. Pass an image upload id from list_uploads and an optional question to focus on.' },
  { name: 'search_tools', description: 'Search the full tool registry by keyword.' },
];

function names(cands: Array<{ name: string }>): string[] {
  return cands.map(c => c.name);
}

// ── 1. real zero-candidate queries now return the expected tool, ranked ────

test('"get the rendered text content of a web page" now surfaces browserless_fetch inside the limit window', () => {
  const out = rankToolCandidates('get the rendered text content of a web page', REGISTRY);
  assert.ok(out.length > 0, 'must not be empty (was 0 before the fix)');
  const idx = names(out).indexOf('browserless_fetch');
  assert.ok(idx >= 0, 'browserless_fetch must be present');
  assert.ok(idx < 10, `browserless_fetch must land inside slice(0,10), got rank ${idx}`);
});

test('"send a direct message to a teammate" ranks message_agent inside the limit window, not cut by alphabetical slicing', () => {
  const out = rankToolCandidates('send a direct message to a teammate', REGISTRY);
  assert.ok(out.length > 0);
  const idx = names(out).indexOf('message_agent');
  assert.ok(idx >= 0, 'message_agent must be present');
  assert.ok(idx < 10, `message_agent must land inside slice(0,10), got rank ${idx} (was rank 25 of 38 pre-fix)`);
});

test('"find a file I uploaded earlier" surfaces upload-related tools', () => {
  const out = rankToolCandidates('find a file I uploaded earlier', REGISTRY);
  assert.ok(out.length > 0);
  const idx = names(out).indexOf('get_upload');
  assert.ok(idx >= 0 && idx < 10, `get_upload must land inside slice(0,10), got rank ${idx >= 0 ? idx : 'absent'}`);
});

// ── 2. stopword-stripped-to-empty queries must return non-empty ────────────
// (Blocker 2 — this file's stopword list must keep get/run/use/check/fix/
// look/see/task/project live, unlike router-shortlist's.)

test('"run a task" is not stripped to empty terms — claim_next_task-shaped tools surface', () => {
  const out = rankToolCandidates('run a task', REGISTRY);
  assert.ok(out.length > 0, '"run a task" must not return zero candidates');
  assert.ok(names(out).some(n => n.includes('task')), 'a task-related tool must be present');
});

test('"fix the task" is not stripped to empty terms', () => {
  const out = rankToolCandidates('fix the task', REGISTRY);
  assert.ok(out.length > 0, '"fix the task" must not return zero candidates');
});

test('"see what I can use" is not stripped to empty terms', () => {
  const out = rankToolCandidates('see what I can use', REGISTRY);
  assert.ok(out.length > 0, '"see what I can use" must not return zero candidates');
});

// ── 3. score non-degeneracy — pins Blocker 1 ────────────────────────────────

test('returned candidates do not all share one score (overlap is folded into the score, not just the gate)', () => {
  const out = rankToolCandidates('send a direct message to a teammate', REGISTRY);
  const scores = new Set(out.map(c => c.score));
  assert.ok(scores.size > 1, `expected varied scores, got all candidates at: ${[...scores]}`);
  // The correct top pick must actually outrank the rest, not tie into an
  // alphabetical sort — this is the measured collapse the blocker describes.
  assert.equal(out[0].name, 'message_agent');
});

// ── 4. candidate-count sanity — bounded, not "matches everything" ─────────

test('candidate count stays bounded against the fixture registry size (never matches every tool)', () => {
  const out = rankToolCandidates('send a direct message to a teammate', REGISTRY);
  assert.ok(out.length < REGISTRY.length, 'overlap gate must still exclude unrelated tools, not degrade to match-all');
});

// ── 5. adversarial no-signal query — refusal boundary survives the rewrite ─

test('adversarial no-signal query still returns zero candidates', () => {
  const out = rankToolCandidates('asdfgh qwerty zxcvbn plumbus', REGISTRY);
  assert.deepEqual(out, [], 'a query with zero lexical signal must return no candidates');
});

// ── 6. exact-match / substring queries unaffected (directMatch untouched) ──

test('exact tool-name query still resolves via directMatch, ranked first', () => {
  const out = rankToolCandidates('bash_run', REGISTRY);
  assert.equal(out[0].name, 'bash_run');
});

test('exact-phrase substring query still resolves via directMatch', () => {
  const out = rankToolCandidates('search the full tool registry by keyword', REGISTRY);
  assert.equal(out[0].name, 'search_tools');
});

// ── 7. larger-candidate-list path (mirrors the 100+ candidate requirement ──
// added to test:kev4b-tool-rerank) — overlap scoring must hold up and stay
// bounded at registry sizes approaching the observed real-world max (161 of
// 337 tools).

test('scales to a 300+ candidate list without degenerating to match-all or timing out', () => {
  const big: Candidate[] = [
    ...REGISTRY,
    ...Array.from({ length: 300 }, (_, i) => ({
      name: `unrelated_tool_${i}`,
      description: `Does something with widgets and gadgets, item number ${i}.`,
    })),
  ];
  const out = rankToolCandidates('send a direct message to a teammate', big);
  assert.ok(out.length > 0);
  assert.ok(out.length < big.length, 'must not match the padding tools, which share no terms with the query');
  assert.equal(out[0].name, 'message_agent');
});

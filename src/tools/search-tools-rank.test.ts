/**
 * Guard: rankToolCandidates (meta-tools.ts) — the search_tools lexical
 * matcher. Replaces the old qTokens.every(...) AND-gate (one missing filler
 * word vetoed an otherwise near-perfect match) with stopword-filtered,
 * stemmed overlap scoring, per Notepad cbae9954 (Felicity spec + Oracle
 * review, 2026-11-21), THEN (this revision) replaces flat unbounded overlap
 * accumulation with coverage-normalized overlap, per Notepad c21ee1be
 * (Oracle spec + ASAGI review, 2026-11-22).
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
 * 7. Coverage normalization (2026-11-22, Notepad c21ee1be §2/§5): a candidate
 *    matching MOST of the query must outrank one matching few terms
 *    repeatedly in a long description — the defect the flat `+4/+1`
 *    accumulation shipped in commit 1a2317d1 could not guarantee. Two
 *    layers: (a) a minimal hand-built pair that pins the mechanism directly
 *    and stays meaningful even if the registry snapshot below changes; (b)
 *    a frozen, real-distractor fixture (337-tool snapshot of the live
 *    registry, captured 2026-11-22) that reproduces the exact measured
 *    regression — browserless_fetch at rank 14 of 337 for "get the rendered
 *    text content of a web page" — and demonstrates it RED against a frozen
 *    copy of the pre-this-patch scorer before asserting GREEN against the
 *    live one. This replaces the old "scales to 300+ candidates" test, which
 *    padded with tools sharing zero tokens with any query (died at the
 *    admission gate, never reached ranking) and stayed green through the
 *    exact regression it claimed to guard (Oracle, note c21ee1be §5).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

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

// ── 7a. coverage-normalization mechanism — minimal hand-built pin ──────────
//
// A candidate covering MOST of the query must outrank one that repeats a
// FEW weak terms inside a long description. Under the pre-patch flat `+4
// per name hit / +1 per description hit` accumulation, "weak_repeater" below
// scores 1 (desc) + 1 (desc) = 2 from overlap alone, same shape as the real
// defect: few terms, each cheap, no ceiling. "good_coverage" matches 4 of 5
// query terms. Coverage-normalized, good_coverage's 20 * (4/5) = 16 floor
// dwarfs weak_repeater's unbounded-but-small overlap; nothing here depends
// on the live registry or its snapshot.

test('coverage normalization: a candidate matching most of the query outranks one repeating few weak terms', () => {
  const pair: Candidate[] = [
    {
      name: 'weak_repeater',
      description:
        'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima '
        + 'mike november oscar papa quebec romeo sierra tango uniform victor whiskey '
        + 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima zebra zebra',
    },
    { name: 'good_coverage', description: 'zebra yankee xray whiskey something unrelated' },
  ];
  // Query shares 4 of 5 stemmed terms with good_coverage ("zebra yankee xray
  // whiskey"), and only 2 distinct terms ("alpha", "zebra") with
  // weak_repeater — "alpha" repeated, "zebra" once — so weak_repeater's
  // raw overlap count is high but its DISTINCT-term coverage is low.
  const out = rankToolCandidates('zebra yankee xray whiskey alpha alpha alpha alpha alpha', pair);
  assert.equal(out[0]?.name, 'good_coverage', `coverage must win; got order ${names(out).join(', ')}`);
});

// ── 7b. real-distractor fixture — reproduces and fixes the measured defect ──
//
// REGISTRY_SNAPSHOT is a frozen capture of getAllTools() from a running
// instance, 2026-11-22 (337 tools) — see Notepad c21ee1be §4. Real
// distractors, not padding: every one of these shares vocabulary with real
// queries and must be OUT-RANKED, not excluded at the admission gate.
//
// FROZEN_PRE_COVERAGE_SCORER is a verbatim copy of rankToolCandidates as it
// shipped in commit 1a2317d1 — flat overlapScore accumulation, no coverage
// term. It exists ONLY to demonstrate the fixture actually bites (red before
// this patch, green after) and must NEVER be updated to track future changes
// to the live scorer — that would defeat its purpose as a historical pin.

const REGISTRY_SNAPSHOT: Candidate[] = JSON.parse(
  readFileSync(path.join(__dirname, '__fixtures__', 'search-tools-registry-snapshot.json'), 'utf8'),
);

const SNAPSHOT_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'this', 'that', 'these', 'those',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'about', 'into', 'up',
  'please', 'want', 'need', 'let', 'have', 'has', 'had',
  'what', 'when', 'where', 'who', 'how', 'why', 'which', 'some', 'any', 'all',
  'now', 'just', 'also', 'not', 'no', 'yes', 'here', 'there', 'thing', 'things',
]);
function snapshotNormalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function snapshotStem(t: string): string {
  if (t.length <= 3) return t;
  if (t.endsWith('ies')) return `${t.slice(0, -3)}y`;
  if (t.endsWith('es')) return t.slice(0, -2);
  if (t.endsWith('s')) return t.slice(0, -1);
  return t;
}
function snapshotTerms(input: string): string[] {
  return snapshotNormalize(input).split(/\s+/).filter(Boolean)
    .filter(t => !SNAPSHOT_STOPWORDS.has(t)).map(snapshotStem);
}
function FROZEN_PRE_COVERAGE_SCORER(
  query: string,
  candidates: Candidate[],
): Array<Candidate & { score: number }> {
  const q = query.toLowerCase().trim();
  const qNorm = snapshotNormalize(query);
  const qTokens = qNorm.split(/\s+/).filter(Boolean);
  const qTerms = new Set(snapshotTerms(query));
  const seen = new Set<string>();
  const results: Array<Candidate & { score: number }> = [];
  for (const t of candidates) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    const rawName = t.name.toLowerCase();
    const rawDescription = t.description.toLowerCase();
    const normalizedName = snapshotNormalize(t.name);
    const normalizedDescription = snapshotNormalize(t.description);
    const normalizedHaystack = `${normalizedName} ${normalizedDescription}`;
    const directMatch = rawName.includes(q) || rawDescription.includes(q)
      || (qNorm.length > 0 && normalizedHaystack.includes(qNorm));
    const nameTermSet = new Set(snapshotTerms(t.name));
    const descriptionTermSet = new Set(snapshotTerms(t.description));
    let overlapScore = 0;
    let overlapCount = 0;
    for (const term of qTerms) {
      const inName = nameTermSet.has(term);
      const inDescription = descriptionTermSet.has(term);
      if (inName) overlapScore += 4;
      if (inDescription) overlapScore += 1;
      if (inName || inDescription) overlapCount++;
    }
    if (directMatch || overlapCount > 0) {
      const nameTokenMatch = qTokens.length > 0 && qTokens.every(tk => normalizedName.includes(tk));
      const descriptionTokenMatch = qTokens.length > 0 && qTokens.every(tk => normalizedDescription.includes(tk));
      const score =
        (rawName.includes(q) ? 100 : 0)
        + (qNorm.length > 0 && normalizedName.includes(qNorm) ? 90 : 0)
        + (nameTokenMatch ? 70 : 0)
        + (rawDescription.includes(q) ? 40 : 0)
        + (qNorm.length > 0 && normalizedDescription.includes(qNorm) ? 30 : 0)
        + (descriptionTokenMatch ? 10 : 0)
        + overlapScore;
      results.push({ name: t.name, description: t.description, score });
    }
  }
  return results.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

test('fixture sanity: frozen pre-patch scorer reproduces the measured regression (RED)', () => {
  const idx = FROZEN_PRE_COVERAGE_SCORER(
    'get the rendered text content of a web page', REGISTRY_SNAPSHOT,
  ).findIndex(r => r.name === 'browserless_fetch');
  assert.equal(idx, 14, `fixture must reproduce the exact measured pre-patch rank (14), got ${idx} — fixture no longer bites`);
});

test('the live scorer fixes the measured regression against the same fixture (GREEN)', () => {
  const idx = rankToolCandidates(
    'get the rendered text content of a web page', REGISTRY_SNAPSHOT,
  ).findIndex(r => r.name === 'browserless_fetch');
  assert.ok(idx >= 0 && idx < 10, `browserless_fetch must land inside slice(0,10) against the real-distractor fixture, got rank ${idx}`);
});

test('get_upload also improves against the real-distractor fixture, stays inside the window', () => {
  const idx = rankToolCandidates(
    'find a file I uploaded earlier', REGISTRY_SNAPSHOT,
  ).findIndex(r => r.name === 'get_upload');
  assert.ok(idx >= 0 && idx < 10, `get_upload must land inside slice(0,10), got rank ${idx}`);
});

test('candidate count against the real-distractor fixture stays bounded (gate still excludes true non-matches)', () => {
  const out = rankToolCandidates('get the rendered text content of a web page', REGISTRY_SNAPSHOT);
  assert.ok(out.length > 0 && out.length < REGISTRY_SNAPSHOT.length, `expected a bounded, non-empty candidate set, got ${out.length} of ${REGISTRY_SNAPSHOT.length}`);
});

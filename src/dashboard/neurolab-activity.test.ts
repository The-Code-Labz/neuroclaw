/* neurolab-activity.test.ts — guards the NeuroLab activity feed.
 *
 * Run: npx tsx --test src/dashboard/neurolab-activity.test.ts
 *
 * The formatter is the risky part. 76% of stored tool_call summaries are
 * truncated mid-JSON (434 of 571 in a representative day), so the "JSON.parse
 * succeeds" path is the MINORITY case. A formatter that only handles valid
 * JSON looks correct in review and renders raw `{"title":"...` into three
 * quarters of the bubbles on the floor.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { formatSummary } from './neurolab-activity';

// ── well-formed summaries ─────────────────────────────────────────────────

test('splits a tool_call summary into tool name and argument detail', () => {
  const r = formatSummary('tool_call', 'ssh_run {"machine":"netbird","command":"docker logs traefik"}');
  assert.equal(r.label, 'ssh_run');
  // `command` outranks `machine` — it is what a human actually learns from.
  assert.equal(r.detail, 'docker logs traefik');
});

test('prefixes a bare machine target so it reads as a target', () => {
  const r = formatSummary('tool_call', 'ssh_upload {"machine":"netbird"}');
  assert.equal(r.label, 'ssh_upload');
  assert.equal(r.detail, '@netbird');
});

test('falls back to the first string arg when no preferred key is present', () => {
  const r = formatSummary('tool_call', 'odd_tool {"zzz":"something useful"}');
  assert.equal(r.label, 'odd_tool');
  assert.equal(r.detail, 'something useful');
});

/*
 * BEHAVIOUR CHANGED DELIBERATELY. This previously asserted that a prose summary
 * became the LABEL with a null detail. That renders badly: the bubble draws the
 * label on one line with `white-space: nowrap`, so a sentence was truncated with
 * no wrap while the two-line clamp below it sat empty. Prose now goes to
 * `detail`, and the label is a short human verb.
 */
test('a prose summary goes to detail, with a human verb as the label', () => {
  const r = formatSummary('ssh_invocation', 'ssh success — netbird');
  assert.equal(r.label, 'ssh result', 'raw action names are not readable headlines');
  assert.equal(r.detail, 'ssh success — netbird');
});

test('an unmapped action still produces a legible label rather than a blank', () => {
  const r = formatSummary('some_brand_new_action', 'it did a thing');
  assert.equal(r.label, 'some_brand_new_action');
  assert.equal(r.detail, 'it did a thing');
});

test('empty summary degrades to the raw action', () => {
  assert.deepEqual(formatSummary('memory_extracted', ''), { label: 'memory_extracted', detail: null });
});

// ── truncated summaries: the COMMON case ──────────────────────────────────

test('extracts a field from JSON truncated mid-object', () => {
  // Verbatim shape from the live table — note the missing closing brace.
  const raw = 'write_vault_note {"title":"Avatar thumbnails: jimp can\'t do WebP either way","type":"seman';
  const r = formatSummary('tool_call', raw);
  assert.equal(r.label, 'write_vault_note');
  assert.equal(r.detail, "Avatar thumbnails: jimp can't do WebP either way");
  assert.ok(!r.detail!.includes('{'), 'must never render raw JSON braces into a bubble');
  assert.ok(!r.detail!.includes('"type"'), 'must not bleed the next key into the detail');
});

test('extracts a field whose own value is cut off mid-string', () => {
  const raw = 'ssh_run {"machine":"WSL","command":"find / -xdev -iname \'config.ini\' 2>/dev/null | grep';
  const r = formatSummary('tool_call', raw);
  assert.equal(r.label, 'ssh_run');
  assert.ok(r.detail!.startsWith('find / -xdev'), `unexpected detail: ${r.detail}`);
  assert.ok(!r.detail!.includes('"machine"'));
});

test('unparseable JSON with no known key shows argument KEYS, not a JSON wall', () => {
  const r = formatSummary('tool_call', 'weird {"alpha":123,"beta":456,"alpha":789');
  assert.equal(r.label, 'weird');
  // Keys, de-duplicated — a bubble reading `{"alpha":123,...` teaches nobody anything.
  assert.equal(r.detail, 'alpha, beta');
});

test('escaped characters in a truncated value are unescaped', () => {
  const r = formatSummary('tool_call', 'bash_run {"command":"echo \\"hi\\" && ls","cwd":"/tmp');
  assert.equal(r.detail, 'echo "hi" && ls');
});

// ── bubble hygiene ────────────────────────────────────────────────────────

test('detail is single-line and hard-truncated', () => {
  const long = 'x'.repeat(400);
  const r = formatSummary('tool_call', `bash_run {"command":"${long}"}`);
  assert.ok(r.detail!.length <= 72, `detail was ${r.detail!.length} chars`);
  assert.ok(r.detail!.endsWith('…'), 'truncation must be visible');
});

test('newlines and runs of whitespace are collapsed', () => {
  const r = formatSummary('tool_call', 'bash_run {"command":"line one\\n\\n   line two"}');
  assert.ok(!r.detail!.includes('\n'), 'bubbles are one line');
  assert.equal(r.detail, 'line one line two');
});

// ── cross-file invariants ─────────────────────────────────────────────────

const REPO_ROOT = process.cwd();
function readSrc(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

/** Source with block and line comments removed, so assertions test CODE. */
function readCode(rel: string): string {
  return readSrc(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

test('the frontend no longer renders hardcoded fake thoughts', () => {
  // The whole point of this change: these strings were picked at random every
  // 18 ticks and presented as telemetry. Checked against code only — the file
  // header legitimately names them while explaining what was removed.
  const code = readCode('src/dashboard/v2/src/page-neurolab.jsx');
  for (const fake of ['WORK_BUBBLES', 'IDLE_BUBBLES', 'route: opus', 'tool: grep', 'compiling…', 'spawn child']) {
    assert.ok(!code.includes(fake), `page-neurolab.jsx still contains fake activity in code: ${fake}`);
  }
});

test('the frontend reads the activity endpoint, not the probe-dominated hive feed', () => {
  const page = readSrc('src/dashboard/v2/src/page-neurolab.jsx');
  assert.match(page, /\/api\/neurolab\/activity/, 'must consume the focused activity endpoint');
  // /api/hive is 71% mcp_probe_ok with zero attribution — consuming it here is
  // what produced the all-agents-to-Command stampede.
  assert.ok(!/NC_API\.get\(['"`]\/api\/hive/.test(page),
    'must not poll /api/hive — it is 71% unattributed probe noise');
});

test('liveness is never computed from the headline age', () => {
  // The headline may be PROMOTED past an outcome echo, which makes its own
  // ageSec older than the agent's true last activity. `act.ageSec <= ACTIVE`
  // would therefore read a busy SSH agent as idle. Liveness must go through
  // nlLiveSec, which prefers lastSeenSec.
  const code = readCode('src/dashboard/v2/src/page-neurolab.jsx');
  assert.ok(!/\.ageSec\s*<=\s*NL_ACTIVE_SEC/.test(code),
    'liveness must use nlLiveSec(act), not act.ageSec — see ECHO_ACTIONS in neurolab-activity.ts');
  assert.match(code, /lastSeenSec/, 'the page must consume lastSeenSec');
});

test('the backend exposes liveness separately from the headline', () => {
  const code = readCode('src/dashboard/neurolab-activity.ts');
  assert.match(code, /lastSeenSec/, 'promoting past an echo requires a separate liveness field');
});

test('the frontend distinguishes saying from executing from thinking', () => {
  const code = readCode('src/dashboard/v2/src/page-neurolab.jsx');
  assert.match(code, /NL_KIND/, 'activity classes must be rendered, not collapsed to one accent');
  for (const kind of ['say', 'exec', 'think', 'status']) {
    assert.ok(new RegExp(`\\b${kind}\\s*:`).test(code), `NL_KIND must cover '${kind}'`);
  }
  assert.match(code, /act\?\.recent|act\.recent/, 'the detail panel must render the recent stream');
});

test('memory pipeline postludes are suppressed, not merely deprioritised', () => {
  // The stuck-on-memory bug: these fire AFTER the work they describe, so any
  // "latest event" query that does not suppress them returns bookkeeping.
  const code = readCode('src/dashboard/neurolab-activity.ts');
  for (const action of ['archivist_extracted', 'memory_extracted', 'memory_skipped', 'memory_graph_attached']) {
    assert.ok(code.includes(`'${action}'`), `${action} must be denylisted as bookkeeping`);
  }
  // And the suppression must not be a SQL MAX() that picks before filtering.
  assert.ok(!/MAX\(created_at\)/.test(code),
    'picking the latest row in SQL happens BEFORE suppression and always returns a postlude');
});

test('the backend route for the activity endpoint exists', () => {
  const routes = readSrc('src/dashboard/routes.ts');
  assert.match(routes, /['"]\/api\/neurolab\/activity['"]/,
    'routes.ts must register /api/neurolab/activity or the floor shows an error banner');
});

test('the floor is no longer a fixed-size canvas', () => {
  const page = readSrc('src/dashboard/v2/src/page-neurolab.jsx');
  // 1100x490 regardless of viewport gave ~1.9x sprite overdraw at 82 agents.
  assert.ok(!/FLOOR_W\s*=\s*1100/.test(page), 'fixed floor width must be gone');
  assert.ok(!/FLOOR_H\s*=\s*490/.test(page), 'fixed floor height must be gone');
  assert.match(page, /auto-fill/, 'layout must be a responsive auto-fill grid');
});

test('agents are not seeded into rooms by role', () => {
  // 78 of 82 agents have role 'specialist', so role-based rooms were
  // structurally incapable of distributing anyone — the real reason one room
  // held everybody.
  const page = readSrc('src/dashboard/v2/src/page-neurolab.jsx');
  assert.ok(!/ROLE_ROOM_MAP/.test(page), 'role-to-room seeding must be gone');
  assert.ok(!/seedAgentRoom/.test(page), 'room seeding must be gone');
});

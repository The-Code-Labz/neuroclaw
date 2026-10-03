/* neurolab-ui.test.ts — structural guards on the Agent Activity frontend.
 *
 * Run: npx tsx --test src/dashboard/neurolab-ui.test.ts
 *
 * These parse SOURCE rather than render React, because the regressions they
 * protect against are all silent-by-construction: a wrong tab parent, a
 * dropped prop, or a reintroduced fallback produces a clean screen with no
 * error, which is the hardest kind of breakage to notice or report.
 *
 * WHAT THEY GUARD
 *
 * 1. THE MOVE. NeuroLab was the only non-creative entry among Studio's
 *    seventeen creative sub-tabs; Hive Mind was mounted in TWO parents at once
 *    (agents/hivemind AND tasks/hivemind) so the same log appeared under two
 *    nav groups with nothing saying they were the same screen. Both now live
 *    in Mission Control → Agent Activity.
 *
 * 2. DEEP LINKS. Four paths reached the old tabs. A moved sub-tab does NOT
 *    404 — SubTabs falls back to tabs[0] — so without redirects an old
 *    bookmark silently lands on Canvas or the Agents roster.
 *
 * 3. THE TRACER WIRING. The floor must read `inFlight`/`steps` from the server
 *    rather than re-deriving liveness, and must never relabel an in-flight
 *    step with "ago" — "running 4m" and "4m ago" mean opposite things, and
 *    conflating them is what made long calls read as abandoned work.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const V2 = path.join(__dirname, 'v2', 'src');
const read = (f: string) => fs.readFileSync(path.join(V2, f), 'utf8');

/** Strip comments so a guard asserts CODE, never prose that describes it. */
function code(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ── 1. the move ─────────────────────────────────────────────────────────────

test('Studio no longer mounts NeuroLab', () => {
  const src = code(read('page-studio.jsx'));
  assert.ok(!src.includes('<NeuroLab'), 'NeuroLab must not render inside Studio');
  assert.ok(!src.includes('page-neurolab.jsx'),
    'Studio must not import NeuroLab — a stray import re-bundles it into the Studio chunk');
  // Everything still in Studio is a creative tool; Canvas proves the file is
  // intact rather than emptied.
  assert.ok(src.includes('<Canvas'), 'the rest of Studio must survive the move');
});

test('the Agents hub no longer mounts Hive Mind', () => {
  const src = code(read('page-agents-hub.jsx'));
  assert.ok(!src.includes('<HiveMind'),
    'Hive Mind was mounted in two parents at once — the duplicate must stay gone');
  assert.ok(!src.includes('page-hivemind.jsx'), 'and must not be imported here');
  assert.ok(src.includes('<Agents') && src.includes('<Comms'), 'the real tabs must survive');
});

test('Mission Control mounts Agent Activity and not a bare Hive Mind tab', () => {
  const src = code(read('page-tasks-hub.jsx'));
  assert.ok(src.includes('<AgentActivity'), 'the merged view must be mounted here');
  assert.ok(src.includes("id: 'activity'"), 'under a stable sub-tab id');
  assert.ok(!src.includes('<HiveMind'),
    'Hive Mind is a lens INSIDE Agent Activity now, not a sibling tab');
});

test('Agent Activity mounts both lenses and nothing else', () => {
  const src = code(read('page-agent-activity.jsx'));
  assert.ok(src.includes('<NeuroLab'), 'the spatial floor');
  assert.ok(src.includes('<HiveMind'), 'and the chronological log');
  // Both must be imported locally — relying on another hub having imported
  // them first makes this component silently depend on tab visit order.
  assert.ok(src.includes('page-neurolab.jsx') && src.includes('page-hivemind.jsx'),
    'both sub-views must be statically imported so they bundle into this chunk');
});

// ── 2. deep links ───────────────────────────────────────────────────────────

test('all four retired paths redirect to Agent Activity', () => {
  const src = code(read('app.jsx'));
  for (const p of ['hivemind', 'neurolab', 'agents/hivemind', 'studio/neurolab']) {
    const re = new RegExp(`['"]?${p.replace('/', '\\/')}['"]?\\s*:\\s*'tasks\\/activity'`);
    assert.ok(re.test(src), `#${p} must redirect to tasks/activity, not fall through`);
  }
});

test('the hash resolver matches full paths, not just the first segment', () => {
  const src = code(read('app.jsx'));
  // `#studio/neurolab` has a VALID first segment, so a first-segment-only
  // resolver never consults the redirect map and the user lands on Canvas.
  assert.ok(/REDIRECTS\[raw\]/.test(src),
    'resolvePage must try the full path before the bare first segment');
  assert.ok(/target !== raw/.test(src),
    'an identity mapping must not loop replaceState');
});

test('SubTabs supports aliases and Mission Control uses one', () => {
  const shell = code(read('shell.jsx'));
  assert.ok(/aliases/.test(shell), 'SubTabs must accept an alias map');
  assert.ok(/aliases\s*&&\s*aliases\[raw\]/.test(shell),
    'and apply it before validating against the tab list');
  const hub = code(read('page-tasks-hub.jsx'));
  assert.ok(/hivemind:\s*'activity'/.test(hub),
    'the retired in-page sub-tab id must alias forward');
});

// ── 3. tracer wiring ────────────────────────────────────────────────────────

test('the floor reads inFlight and steps from the server payload', () => {
  const src = code(read('page-neurolab.jsx'));
  assert.ok(/function nlInFlight/.test(src), 'in-flight accessor must exist');
  assert.ok(/act\?\.inFlight/.test(src), 'and read the server field');
  assert.ok(/function nlSteps/.test(src), 'traced steps accessor must exist');
  assert.ok(/lane\?\.steps/.test(src), 'and read the lane field');
});

test('in-flight time is never labelled "ago"', () => {
  const src = code(read('page-neurolab.jsx'));
  // An in-flight step counts UP from dispatch. Rendering it as "4m ago" says
  // the work is in the past — the exact misreading that made long silent calls
  // look abandoned.
  assert.ok(/running · \$\{nlAgo\(inFlight\.elapsedSec\)\}/.test(src),
    'an in-flight desk must read "running · <elapsed>"');
  assert.ok(/so far/.test(src), 'and a step row must say "so far", not "ago"');
});

test('step outcomes are distinguishable, not flattened to one colour', () => {
  const src = code(read('page-neurolab.jsx'));
  // 216 error + 121 blocked rows all-time were indistinguishable from success
  // in the hive feed. Separating them is most of the value of the tracer.
  for (const s of ['running', 'success', 'error', 'blocked', 'rate_limited']) {
    assert.ok(new RegExp(`${s}\\s*:\\s*\\{`).test(src), `${s} must have its own style`);
  }
});

test('liveness still comes from the server, not re-derived in the browser', () => {
  const src = code(read('page-neurolab.jsx'));
  // Re-deriving from recency was the original stuck bug. The server now unions
  // three sources (in-flight step OR live run OR recent event); any client-side
  // recomputation drifts from it by construction.
  assert.ok(/typeof act\.working === 'boolean'/.test(src),
    'nlWorking must prefer the server field');
  assert.ok(/act\.lastSeenSec \?\? act\.ageSec/.test(src),
    'and the recency fallback must read lastSeenSec, never the promoted headline age');
});

test('the dead "has not logged a step" bubble is gone', () => {
  const src = code(read('page-neurolab.jsx'));
  // That message used to appear whenever a tool was merely mid-execution,
  // which is the common case on any call over a few seconds. The run was
  // logging fine — we were reading the wrong table.
  assert.ok(!/has not logged a step yet/.test(src),
    'the old wording claimed nothing was logged when a step was in flight');
  assert.ok(/has not dispatched a tool yet/.test(src),
    'the replacement must describe the genuinely-empty case only');
});

test('the cross-view handoff passes a name both ways', () => {
  const floor = code(read('page-neurolab.jsx'));
  assert.ok(/onInspectAgent/.test(floor), 'the floor must publish its selection');
  // Deselecting must publish null, or the timeline stays filtered to an agent
  // the floor no longer has selected.
  assert.ok(/onInspectAgent\(null\)/.test(floor),
    'closing the detail panel must clear the handoff');

  const log = code(read('page-hivemind.jsx'));
  assert.ok(/agentFocus/.test(log), 'the timeline must accept the handoff');
  // Seeded, not shadowed: driving the input from the prop makes it unusable.
  assert.ok(/lastFocus/.test(log),
    'the handoff must re-seed only on change, or typing is clobbered every render');
});

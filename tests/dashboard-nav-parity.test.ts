/**
 * Dashboard nav parity guard.
 *
 * The dashboard keeps its routing in TWO separate registries that must agree:
 *
 *   1. PAGES  (src/dashboard/v2/src/app.jsx)  — id -> lazy component.
 *      Drives the #hash router, the command palette and the Tweak "Page" select.
 *   2. NAV    (src/dashboard/v2/src/data.jsx) — grouped {id,label,icon} items.
 *      Drives the visible SIDEBAR (shell.jsx reads window.NC_DATA.NAV).
 *
 * A page registered ONLY in PAGES is reachable by URL but INVISIBLE in the
 * sidebar — which is exactly how the Library tab shipped "done" yet could not
 * be found. A page listed ONLY in NAV renders a dead link.
 *
 * v4 shares this same data.jsx (no v4/src/data.jsx exists) and its shell.jsx
 * also reads window.NC_DATA.NAV, so this one guard covers both dashboards.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(__dirname, '..');
const APP_JSX = path.join(ROOT, 'src/dashboard/v2/src/app.jsx');
const DATA_JSX = path.join(ROOT, 'src/dashboard/v2/src/data.jsx');

/** Slice out `const <name> = <open> ... <close>;` at top level. */
function sliceBlock(src: string, decl: string, open: '{' | '[' ): string {
  const start = src.indexOf(decl);
  assert.ok(start !== -1, `could not locate "${decl}" — registry structure changed, update this guard`);
  const from = src.indexOf(open, start);
  assert.ok(from !== -1, `no ${open} after "${decl}"`);
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close) {
      depth--;
      if (depth === 0) return src.slice(from, i + 1);
    }
  }
  throw new Error(`unbalanced ${open}${close} for "${decl}"`);
}

/** Strip // line comments so commented-out entries are not counted. */
function stripLineComments(s: string): string {
  return s.replace(/^\s*\/\/.*$/gm, '');
}

function pagesKeys(): string[] {
  const block = stripLineComments(sliceBlock(fs.readFileSync(APP_JSX, 'utf8'), 'const PAGES', '{'));
  // Only top-level `key:` entries (depth 1 inside the PAGES object).
  const keys: string[] = [];
  let depth = 0;
  for (const line of block.split('\n')) {
    const before = depth;
    for (const ch of line) {
      if (ch === '{' || ch === '(') depth++;
      else if (ch === '}' || ch === ')') depth--;
    }
    if (before === 1) {
      const m = line.match(/^\s*([a-zA-Z_$][\w$]*)\s*:/);
      if (m) keys.push(m[1]);
    }
  }
  return keys;
}

function navIds(): string[] {
  const block = stripLineComments(sliceBlock(fs.readFileSync(DATA_JSX, 'utf8'), 'const NAV', '['));
  return [...block.matchAll(/\bid:\s*'([^']+)'/g)].map(m => m[1]);
}

test('every NAV sidebar item resolves to a real PAGES route (no dead links)', () => {
  const pages = new Set(pagesKeys());
  const orphans = navIds().filter(id => !pages.has(id));
  assert.deepStrictEqual(orphans, [], `NAV items with no PAGES route (dead sidebar links): ${orphans.join(', ')}`);
});

test('every PAGES route appears in the NAV sidebar (no invisible tabs)', () => {
  const nav = new Set(navIds());
  const invisible = pagesKeys().filter(id => !nav.has(id));
  assert.deepStrictEqual(
    invisible,
    [],
    `PAGES registered but MISSING from the sidebar (reachable only by #hash): ${invisible.join(', ')}. ` +
    `Add them to NAV in src/dashboard/v2/src/data.jsx.`,
  );
});

/* ── Library: a SUB-TAB of Memory, not a top-level page ─────────────────────
 * Library moved from a top-level tab to #memory/library. That swaps which
 * registries must mention it, and adds a NEW divergence axis: the v2 and v4
 * Memory hubs each declare their own sub-tab list, so a sub-tab added to one
 * and not the other is invisible in that dashboard — the same class of bug as
 * the original PAGES/NAV split, one level down. Pin all four facts. */
const V2_HUB = path.join(ROOT, 'src/dashboard/v2/src/page-memory-hub.jsx');
const V4_HUB = path.join(ROOT, 'src/dashboard/v4/src/page-memory-hub.jsx');
const V4_APP = path.join(ROOT, 'src/dashboard/v4/src/app.jsx');

/** Sub-tab ids declared in a hub's `<SubTabs tabs={[ ... ]}/>` list. */
function hubSubTabIds(file: string): string[] {
  const src = stripLineComments(fs.readFileSync(file, 'utf8'));
  return [...src.matchAll(/\{\s*id:\s*'([^']+)'\s*,\s*label:/g)].map(m => m[1]);
}

test('Library is NOT registered as a top-level page', () => {
  assert.ok(
    !pagesKeys().includes('library'),
    'library is back in PAGES (v2 app.jsx) — it is a sub-tab of Memory, so a top-level ' +
    'entry would render it twice and re-trip the invisible-tab guard.',
  );
  assert.ok(!navIds().includes('library'), 'library is back in NAV (data.jsx) — sub-tabs never appear in the sidebar.');
});

test('Library IS a sub-tab of the Memory hub in BOTH dashboards', () => {
  for (const [name, file] of [['v2', V2_HUB], ['v4', V4_HUB]] as const) {
    const ids = hubSubTabIds(file);
    assert.ok(
      ids.includes('library'),
      `library missing from the ${name} Memory hub sub-tabs (${file}) — found: ${ids.join(', ')}. ` +
      `It will be unreachable in the ${name} dashboard.`,
    );
  }
});

test('#library still redirects to #memory/library in BOTH dashboards', () => {
  // Back-compat: bookmarks, nc-goto events and saved links used the old hash.
  for (const [name, file] of [['v2', APP_JSX], ['v4', V4_APP]] as const) {
    const redirects = stripLineComments(sliceBlock(fs.readFileSync(file, 'utf8'), 'const REDIRECTS', '{'));
    assert.match(
      redirects,
      /\blibrary:\s*'memory\/library'/,
      `${name} REDIRECTS is missing library -> memory/library (${file}); old #library links will dead-end.`,
    );
  }
});

test('NAV has no duplicate ids', () => {
  const ids = navIds();
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepStrictEqual(dupes, [], `duplicate NAV ids: ${dupes.join(', ')}`);
});

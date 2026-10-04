/* dashboard-entry.test.ts — guards the HTML entry points of the v2 dashboard.
 *
 * Run: npx tsx --test src/dashboard/dashboard-entry.test.ts
 *
 * THE BUG
 *
 * `app.get('/dashboard', ...)` was the ONLY registered HTML route. Hono treats
 * `/dashboard` and `/dashboard/` as different paths, so the trailing-slash form
 * fell THROUGH to the `/dashboard/*` source-tree static handler, which resolved
 * the directory to `src/dashboard/v2/index.html` — the raw dev document whose
 * `<script type="module" src="./entry.jsx">` a browser cannot execute (bare
 * "react" specifier). Result: HTTP 200 and a completely blank page.
 *
 * Measured on the public edge, not just locally:
 *     GET /dashboard   -> 200, dist/index.html  (works)
 *     GET /dashboard/  -> 200, source index.html (white screen)
 *
 * No 404, no 5xx, nothing in the logs — the single worst failure shape. And a
 * trailing slash is not exotic input: browsers add it, PWA start_urls carry
 * it, and any link written as a directory has it.
 *
 * WHY THIS IS A SOURCE GUARD RATHER THAN A REQUEST TEST
 *
 * server.ts exports nothing and binds a port on import, so it cannot be loaded
 * into a test process without starting a real server. The structural property
 * is what actually matters anyway: ORDER. Hono matches in registration order,
 * so an HTML route declared AFTER the static middleware is dead code and the
 * bug returns silently.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * server.ts as CODE lines only — guards must read code, not prose.
 *
 * Deliberately line-based rather than the usual `/\/\*[\s\S]*?\*\//g` strip:
 * this file registers `app.use('/dashboard/assets/*', ...)`, and that string
 * literal ENDS IN `/*`. A regex stripper reads that as a block-comment opener
 * and swallows everything up to the next `*&#47;` — measured, it deleted 26KB
 * of the 43KB file and made the order assertion below silently unfindable.
 * A guard that cannot see the code it guards is worse than no guard.
 */
const CODE_LINES = readFileSync('src/dashboard/server.ts', 'utf8')
  .split('\n')
  .map((l, i) => ({ n: i + 1, text: l }))
  .filter(({ text }) => {
    const t = text.trim();
    return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
  });

/** 1-based line number of the first CODE line containing `needle`, or -1. */
const codeLineOf = (needle: string): number =>
  CODE_LINES.find(({ text }) => text.includes(needle))?.n ?? -1;

const SRC = CODE_LINES.map(({ text }) => text).join('\n');

const ENTRY_PATHS = ['/dashboard', '/dashboard/', '/dashboard/index.html'];

test('every HTML entry point routes to the shared dashboard handler', () => {
  for (const p of ENTRY_PATHS) {
    const re = new RegExp(`app\\.get\\(\\s*'${p.replace(/\//g, '\\/')}'\\s*,\\s*serveDashboardHtml\\s*\\)`);
    assert.ok(re.test(SRC), `'${p}' must be served by serveDashboardHtml — without it the request falls through to the source-tree static handler and renders a blank page`);
  }
});

test('the handler is defined ONCE — no second copy to drift', () => {
  const defs = SRC.match(/const serveDashboardHtml\s*=/g) ?? [];
  assert.equal(defs.length, 1, 'exactly one definition of the dashboard HTML handler');

  // The built-vs-source decision must live inside that one handler. Scoped to
  // its body on purpose: the v4 dashboard has its OWN, unrelated dist check
  // further down the file, and counting across the whole file would flag that
  // legitimate second handler as a duplicate.
  const start = SRC.indexOf('const serveDashboardHtml');
  const body = SRC.slice(start, SRC.indexOf('app.get(\'/dashboard\', serveDashboardHtml)'));
  const distChecks = body.match(/fs\.existsSync\(distHtml\)/g) ?? [];
  assert.equal(distChecks.length, 1,
    'the v2 built-vs-source decision is made exactly once, inside the shared handler');
});

test('HTML routes are registered BEFORE the /dashboard/* static middleware', () => {
  // Hono matches in registration order. If the static handler is declared
  // first it wins for '/dashboard/' and the white screen is back — with no
  // error anywhere, because serving a directory index is a 200.
  const staticLine = codeLineOf(`app.use('/dashboard/*'`);
  assert.ok(staticLine > 0, 'the source-tree static fallback is still present');
  for (const p of ENTRY_PATHS) {
    const line = codeLineOf(`app.get('${p}', serveDashboardHtml)`);
    assert.ok(line > 0, `'${p}' is registered`);
    assert.ok(
      line < staticLine,
      `'${p}' is registered at line ${line}, AFTER app.use('/dashboard/*') at line ${staticLine} — it is dead code there, and the static handler serves the raw source document instead (HTTP 200, blank page)`,
    );
  }
});

test('the source index.html is the one that white-screens — fixture sanity', () => {
  // Pins WHY the fallback is dangerous, so this guard cannot be "fixed" by
  // deleting it if someone later assumes the source doc is harmless.
  const srcDoc = readFileSync('src/dashboard/v2/index.html', 'utf8');
  assert.ok(
    /<script type="module" src="\.\/entry\.jsx">/.test(srcDoc),
    'source index.html still ships a raw .jsx module the browser cannot resolve',
  );
});

// ── auth parity across the entry points ─────────────────────────────────────
//
// THE SECOND BUG, found while verifying the first. Hono's `app.use(path, ...)`
// is an EXACT match, so a guard registered on '/dashboard' alone left
// '/dashboard/' and '/dashboard/index.html' ungated. Measured on the running
// server before the fix:
//     GET /dashboard   -> 302 /login?next=%2Fdashboard
//     GET /dashboard/  -> 200, full shell
// Adding one character walked past the gate.
//
// Nothing leaked — the built document carries no bootstrap state (its inline
// script blocks are ≤1 KB, and NC_DATA / system_prompt / avatar_url / api_key
// are all absent; every datum arrives over the separately-gated /api/*
// surface). So this was an inconsistent gate, not an exposure. It is guarded
// anyway: a gate bypassable by a trailing slash is not a gate, and the first
// person to inline state into that shell would silently turn it into one.

test('every HTML entry point is behind the token guard, not just the bare path', () => {
  for (const p of ENTRY_PATHS) {
    assert.ok(
      SRC.includes(`'${p}'`),
      `'${p}' must appear in the guard's path list`,
    );
  }
  // The guard must be applied by iterating the SAME list the routes use, so a
  // fourth entry point cannot be added to one and forgotten in the other.
  const guardLoop = /for\s*\(const\s+\w+\s+of\s*\[([^\]]*)\]\s*\)\s*\{\s*app\.use\(\s*\w+\s*,\s*dashboardTokenGuard\s*\)/.exec(SRC);
  assert.ok(guardLoop, 'the token guard must be registered over a list of paths, not a single one');
  for (const p of ENTRY_PATHS) {
    assert.ok(guardLoop[1].includes(`'${p}'`),
      `'${p}' is served but NOT token-guarded — add it to the guard list`);
  }
});

test('the guard is registered BEFORE the routes it protects', () => {
  const guard = codeLineOf('app.use(p, dashboardTokenGuard)');
  const firstRoute = codeLineOf("app.get('/dashboard', serveDashboardHtml)");
  assert.ok(guard > 0, 'token guard registration must exist');
  assert.ok(firstRoute > 0, 'dashboard HTML route must exist');
  // Hono runs middleware in registration order; a guard declared after the
  // route it guards never executes.
  assert.ok(guard < firstRoute,
    `guard at line ${guard} must precede the HTML routes at line ${firstRoute}`);
});

test('the guard is NOT applied to /dashboard/* — assets must not redirect to HTML', () => {
  // Redirecting a .js request to the login page yields a MIME failure the
  // browser reports as a syntax error, which is far harder to diagnose than
  // an honest 401. Assets are inert; the API they talk to is gated separately.
  assert.ok(!/app\.use\(\s*'\/dashboard\/\*'\s*,\s*dashboardTokenGuard/.test(SRC),
    'the token guard must not cover the static asset mount');
});

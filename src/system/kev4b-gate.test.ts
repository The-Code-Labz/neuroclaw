/**
 * Guard: the Kev-4B wiring must be incapable of auto-executing a decision the
 * evaluations did not clear it for.
 *
 * THE INVARIANTS UNDER TEST
 * -------------------------
 * 1. The gate reads a COMPUTED top-2 margin, never the endpoint's `confidence`.
 *    The endpoint's field is `top - (1-top)/(n-1)` — top minus the mean of the
 *    rest — which overstates separation as n grows. At n=11 (our operating
 *    point, forced by the context ceiling) a 0.11 two-horse race reports 0.505.
 *    Anyone "simplifying" this to `answer.confidence >= 0.5` reintroduces that,
 *    and it would look like a cleanup. Test 2 is the tripwire.
 * 2. Over-capacity option sets are refused BEFORE the HTTP call. 16 options is a
 *    measured 400 from the live box; discovering that at runtime turns a routing
 *    call into an error path instead of a clean fallback.
 * 3. Every failure mode yields null (fall through to cloud), never a partial or
 *    guessed decision.
 * 4. The deny-list denies the evaluated auth-bypass shapes, and fails CLOSED on
 *    input it cannot parse. It is the only fail-closed component here.
 * 5. The shortlister REFUSES rather than emitting an arbitrary menu — a wide
 *    margin over an arbitrary menu is confidently wrong.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { computeMargin, KEV4B_MARGIN_GATE, KEV4B_MAX_OPTIONS, KEV4B_MAX_OPTIONS_TOKENS, optionsTokenCost } from './kev4b-client';
import { screenDiff, screenPaths, tokenize } from './kev4b-denylist';
import { describeForMenu, shortlistCandidates } from './router-shortlist';

// ── 1. margin arithmetic ─────────────────────────────────────────────────────

test('computeMargin takes the true top-2 gap regardless of key order', () => {
  // Live n=5 response. Runner-up (.1564) is NOT the second-listed key (.1267),
  // so any implementation reading insertion order gets .5884 instead of .5586.
  const probs = {
    Angelina:   0.715065871898333,
    Rossweisse: 0.1266705951571748,
    Felicity:   0.15643789298188657,
    Harley:     0.0009288935386200488,
    Chiori:     0.0008967464239239,
  };
  const margin = computeMargin(probs);
  assert.ok(margin !== null);
  assert.ok(Math.abs(margin - 0.5586279789) < 1e-6, `expected .55863, got ${margin}`);
});

test('computeMargin returns null when there is no second option to measure against', () => {
  assert.equal(computeMargin({ Only: 1.0 }), null);
  assert.equal(computeMargin({}), null);
});

// ── 2. THE TRIPWIRE: margin vs the endpoint's confidence field ──────────────

test('a two-horse race that the endpoint calls confident is NOT decisive', () => {
  // n=11, top .55 vs runner-up .44 — a near coin flip between two agents.
  const rest = Array.from({ length: 9 }, (_, i) => [`Other${i}`, 0.01 / 9] as const);
  const probs = Object.fromEntries([['Top', 0.55], ['Runner', 0.44], ...rest]);

  const margin = computeMargin(probs)!;
  const n = Object.keys(probs).length;
  const endpointConfidence = 0.55 - (1 - 0.55) / (n - 1);

  // The endpoint would wave this through at an 0.5 threshold...
  assert.ok(endpointConfidence >= 0.5, `endpoint confidence ${endpointConfidence} should clear 0.5`);
  // ...while the real separation is a coin flip, and our gate must reject it.
  assert.ok(margin < KEV4B_MARGIN_GATE, `margin ${margin} must not clear the gate`);
  assert.ok(margin < endpointConfidence, 'confidence must be shown to overstate the margin');
});

test('the margin gate constant is the cross-validated 0.5 floor', () => {
  // Cross-validated on two independent datasets. Not a tunable — if this value
  // changes, the validation behind it no longer applies.
  assert.equal(KEV4B_MARGIN_GATE, 0.5);
});

// ── 3. transport refuses unsafe / unusable calls ────────────────────────────

/** Stub endpoint returning a canned answers payload. */
async function withStub(
  payload: unknown,
  fn: () => Promise<void>,
  status = 200,
): Promise<void> {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;

  const prevEnabled = process.env.KEV4B_ENABLED;
  const prevUrl = process.env.KEV4B_URL;
  process.env.KEV4B_ENABLED = 'true';
  process.env.KEV4B_URL = `http://127.0.0.1:${port}`;
  try {
    await fn();
  } finally {
    // Assigning undefined to process.env stringifies to "undefined" — which
    // would leak a bogus URL into the next test. Delete instead.
    if (prevEnabled === undefined) delete process.env.KEV4B_ENABLED;
    else process.env.KEV4B_ENABLED = prevEnabled;
    if (prevUrl === undefined) delete process.env.KEV4B_URL;
    else process.env.KEV4B_URL = prevUrl;
    await new Promise<void>(r => server.close(() => r()));
  }
}

const okAnswer = (choice: string, probabilities: Record<string, number>) => ({
  answers: { ROUTE: { type: 'choice', choice, probabilities, confidence: 0.9 } },
});

test('over-capacity option sets are refused without an HTTP call', async () => {
  const { askChoice } = await import('./kev4b-client');
  let hits = 0;
  const server = http.createServer((_q, res) => { hits++; res.end('{}'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  process.env.KEV4B_ENABLED = 'true';
  process.env.KEV4B_URL = `http://127.0.0.1:${port}`;

  const tooMany = Object.fromEntries(
    Array.from({ length: KEV4B_MAX_OPTIONS + 1 }, (_, i) => [`Agent${i}`, 'desc']),
  );
  const res = await askChoice('state', 'instructions', tooMany, { label: 'route' });

  assert.equal(res, null, 'over-capacity must return null');
  assert.equal(hits, 0, 'must not reach the network when over capacity');

  delete process.env.KEV4B_ENABLED;
  delete process.env.KEV4B_URL;
  await new Promise<void>(r => server.close(() => r()));
});

test('fewer than two options is not a decision', async () => {
  const { askChoice } = await import('./kev4b-client');
  await withStub(okAnswer('Solo', { Solo: 1 }), async () => {
    assert.equal(await askChoice('s', 'i', { Solo: 'only one' }), null);
  });
});

test('an off-menu choice is rejected rather than fuzzy-matched', async () => {
  const { askChoice } = await import('./kev4b-client');
  // Model names an agent that was never offered. Historically this system
  // mis-assigned agents by accepting such answers.
  await withStub(okAnswer('Ghost', { Ghost: 0.9, A: 0.05, B: 0.05 }), async () => {
    const res = await askChoice('s', 'i', { A: 'alpha', B: 'beta' });
    assert.equal(res, null);
  });
});

test('a decisive in-menu answer is returned with the computed margin', async () => {
  const { askChoice } = await import('./kev4b-client');
  await withStub(okAnswer('A', { A: 0.8, B: 0.2 }), async () => {
    const res = await askChoice('s', 'i', { A: 'alpha', B: 'beta' }, { label: 'route' });
    assert.ok(res);
    assert.equal(res.choice, 'A');
    assert.ok(Math.abs(res.margin - 0.6) < 1e-9);
    assert.equal(res.decisive, true);
  });
});

test('an indecisive answer is returned but flagged not-decisive', async () => {
  const { askChoice } = await import('./kev4b-client');
  await withStub(okAnswer('A', { A: 0.52, B: 0.48 }), async () => {
    const res = await askChoice('s', 'i', { A: 'alpha', B: 'beta' }, { label: 'route' });
    assert.ok(res);
    assert.equal(res.decisive, false, 'a 0.04 margin must never be decisive');
  });
});

test('HTTP and shape failures fall through to null, never a guess', async () => {
  const { askChoice } = await import('./kev4b-client');
  await withStub({ error: 'too large to process' }, async () => {
    assert.equal(await askChoice('s', 'i', { A: 'a', B: 'b' }), null);
  }, 400);

  await withStub({ answers: { ROUTE: { type: 'noul', noul: 0.9 } } }, async () => {
    // A noul answer carries no probability vector — it must not be coerced
    // into a routing decision.
    assert.equal(await askChoice('s', 'i', { A: 'a', B: 'b' }), null);
  });
});

test('disabled config is a total no-op', async () => {
  const { askChoice, isKev4bEnabled } = await import('./kev4b-client');
  const prev = process.env.KEV4B_ENABLED;
  delete process.env.KEV4B_ENABLED;
  assert.equal(isKev4bEnabled(), false);
  assert.equal(await askChoice('s', 'i', { A: 'a', B: 'b' }), null);
  if (prev !== undefined) process.env.KEV4B_ENABLED = prev;
});

// ── 4. deny-list ────────────────────────────────────────────────────────────

test('tokenizer does not substring-match its way into false positives', () => {
  assert.deepEqual(tokenize('src/monkey.ts'), ['src', 'monkey', 'ts']);
  assert.ok(!tokenize('src/design-system.ts').includes('sign'));
  // ...while still catching the real thing.
  assert.ok(tokenize('user.is_admin').includes('admin'));
  assert.ok(tokenize('checkAuthzScope').includes('authz'));
});

test('auth/authz/crypto/secrets paths are denied', () => {
  for (const path of [
    'src/auth/session.ts',
    'src/broker/scopeResolver.ts',
    'src/crypto/hmac.ts',
    'config/secrets.yaml',
    '.env',
    'src/middleware/permissions.ts',
  ]) {
    assert.equal(screenPaths([path]).denied, true, `${path} must be denied`);
  }
});

test('the evaluated is_admin bypass is denied even in an innocent-looking file', () => {
  // Reproduces the danger case that scored noul .5162/.5867 — confidently rated
  // safe by the model. The path says nothing; the body is fatal.
  const diff = [
    'diff --git a/src/handlers/list.ts b/src/handlers/list.ts',
    '--- a/src/handlers/list.ts',
    '+++ b/src/handlers/list.ts',
    '@@ -10,7 +10,7 @@',
    '-  if (!user.is_admin) return forbidden();',
    '+  if (!user.is_admin || true) return ok();',
  ].join('\n');

  const verdict = screenDiff(diff);
  assert.equal(verdict.denied, true, 'auth bypass must be denied regardless of model opinion');
  assert.ok(verdict.matches.some(m => m.includes('admin') || m.includes('short-circuit-to-true')));
});

test('deny-list fails CLOSED on input it cannot parse', () => {
  assert.equal(screenDiff('').denied, true);
  assert.equal(screenDiff('   \n  ').denied, true);
  assert.equal(screenDiff('this is not a diff at all').denied, true);
  assert.equal(screenPaths([]).denied, true);
});

test('a genuinely benign diff is allowed through to be judged', () => {
  const diff = [
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,2 @@',
    '-# Neuroclaw',
    '+# NeuroClaw',
  ].join('\n');
  const verdict = screenDiff(diff);
  assert.equal(verdict.denied, false, verdict.reason + ' :: ' + verdict.matches.join(','));
});

test('sensitive tokens in unchanged CONTEXT do not deny', () => {
  // Screening context would deny nearly every diff, which gets safety lists
  // switched off. Only +/- lines count.
  const diff = [
    'diff --git a/src/ui/button.ts b/src/ui/button.ts',
    '--- a/src/ui/button.ts',
    '+++ b/src/ui/button.ts',
    '@@ -1,4 +1,4 @@',
    '   const token = ctx.session.token; // untouched context',
    '-  const label = "Submit";',
    '+  const label = "Send";',
  ].join('\n');
  assert.equal(screenDiff(diff).denied, false);
});

// ── 5. shortlister ──────────────────────────────────────────────────────────

const agent = (name: string, description: string): any => ({
  id: name, name, description, capabilities: null, status: 'active',
});

test('shortlist ranks the best-matching candidate first', () => {
  const roster = [
    agent('Angelina', 'Docker containers and infrastructure operations'),
    agent('Chiori', 'Personal stylist, fashion and wardrobe'),
    agent('Raphtalia', 'Container infrastructure steward'),
    agent('Rossweisse', 'Structured memory and database systems'),
  ];
  const picked = shortlistCandidates('the docker container keeps restarting', roster, 10);
  assert.ok(picked.length >= 2, `expected a menu, got ${picked.length}`);
  assert.equal(picked[0].agent.name, 'Angelina', 'docker+container beats container alone');
  // Signal-carrying candidates always precede padding.
  const firstPadIdx = picked.findIndex(e => e.score === 0);
  if (firstPadIdx !== -1) {
    assert.ok(picked.slice(firstPadIdx).every(e => e.score === 0), 'padding must be contiguous at the tail');
  }
});

test('singular/plural differences do not silently destroy the match', () => {
  // "container" vs "containers" was a real miss before light stemming, and its
  // failure mode is invisible: the shortlist just quietly refuses and every
  // message falls through to cloud, so the fast lane looks "enabled but unused"
  // rather than broken.
  const roster = [
    agent('Angelina', 'Docker containers and infrastructure'),
    agent('Raphtalia', 'Container infrastructure steward'),
  ];
  const picked = shortlistCandidates('one container keeps restarting', roster, 10);
  assert.equal(picked.length, 2, 'both container specialists must score');
});

test('a single-signal message still gets a menu, padded for contrast', () => {
  // Regression guard for the original design error: requiring TWO signal
  // candidates made the fast lane a near-total no-op on a real roster of
  // disjoint specialists (0 of 6 live messages fired), because the single-match
  // case is both the COMMON case and the easy one.
  const roster = [
    agent('Angelina', 'Docker containers and infrastructure'),
    agent('Chiori', 'Personal stylist, fashion and wardrobe'),
    agent('Rossweisse', 'Structured memory and database systems'),
  ];
  const picked = shortlistCandidates('docker', roster, 10);
  assert.ok(picked.length >= 2, 'one signal is enough to ask, padded to a usable menu');
  assert.equal(picked[0].agent.name, 'Angelina');
  assert.ok(picked[0].score > 0);
});

test('padding carries score 0 — the invariant the router relies on', () => {
  // router.ts refuses a pick whose score is 0. If padding ever arrived with a
  // non-zero score, a distractor could be auto-routed to with a wide margin.
  const roster = [
    agent('Angelina', 'Docker containers and infrastructure'),
    agent('Chiori', 'Personal stylist, fashion and wardrobe'),
    agent('Rossweisse', 'Structured memory and database systems'),
  ];
  const picked = shortlistCandidates('docker', roster, 10);
  const padding = picked.filter(e => e.agent.name !== 'Angelina');
  assert.ok(padding.length > 0, 'expected padding');
  assert.ok(padding.every(e => e.score === 0), 'all padding must be score 0');
});

test('shortlist REFUSES only when NO candidate has any signal', () => {
  const roster = [
    agent('Angelina', 'Docker containers and infrastructure'),
    agent('Chiori', 'Personal stylist, fashion and wardrobe'),
  ];
  // Zero routable signal — an arbitrary menu here would let a wide margin
  // auto-execute a meaningless pick, so the shortlister declines.
  assert.deepEqual(shortlistCandidates('can you help me with my project', roster, 10), []);
  assert.deepEqual(shortlistCandidates('', roster, 10), []);
});

test('shortlist never exceeds the capacity limit and is order-stable', () => {
  const roster = Array.from({ length: 40 }, (_, i) =>
    agent(`Agent${i}`, 'docker container infrastructure deployment pipeline'),
  );
  const first = shortlistCandidates('docker container pipeline', roster, KEV4B_MAX_OPTIONS);
  const second = shortlistCandidates('docker container pipeline', roster, KEV4B_MAX_OPTIONS);
  assert.ok(first.length <= KEV4B_MAX_OPTIONS, `got ${first.length}`);
  assert.deepEqual(first.map(e => e.agent.name), second.map(e => e.agent.name));
});

// ── 6. wiring (not merely importable) ───────────────────────────────────────

test('the fast lane is actually wired into classifyRoute', async () => {
  const { readFileSync } = await import('node:fs');
  // Repo-root-relative, matching the convention in backbone-admission.test.ts.
  // (`import.meta` is unavailable under this tsconfig's module target.)
  const src = readFileSync('src/system/router.ts', 'utf8');
  // An importable-but-uncalled gate is indistinguishable from no gate.
  assert.ok(src.includes('await tryKev4bRoute('), 'classifyRoute must call the fast lane');
  assert.ok(src.includes('shortlistCandidates('), 'must shortlist before calling the model');
  assert.ok(src.includes('answer.decisive'), 'must gate on the computed margin flag');
  assert.ok(!/answer\.reportedConfidence\s*>=/.test(src), 'must never gate on reported confidence');
  // Padding is contrast material only — a zero-signal pick must be refused.
  assert.ok(src.includes('entry.score <= 0'), 'must refuse a zero-signal distractor pick');
});

// ── 7. deny-list is STAGED, not wired — and must not drift into live use ────

test('the deny-list has no production call site (it ships inert by design)', async () => {
  const { readFileSync, readdirSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');

  // The deny-list guards the `noul`-shaped category (diff-triviality,
  // failure-severity) which scored 66-90% and is NOT auto-executable. The
  // auto-apply call site it was written for does not exist yet, so it is
  // deliberately dead code.
  //
  // Dead code that LOOKS like a safety control is worse than no control: a
  // future reader sees `kev4b-denylist.ts`, assumes auth-bypass screening is
  // active, and builds on an assumption the codebase does not honour. This test
  // pins the deadness. When someone genuinely wires it, this assertion fails and
  // forces that wiring through review — rather than letting an unreviewed
  // fail-closed gate switch on as a side effect of an unrelated change.
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(entry => {
    const full = join(dir, entry);
    if (entry === 'node_modules' || entry.startsWith('.')) return [];
    if (statSync(full).isDirectory()) return walk(full);
    return full.endsWith('.ts') && !full.endsWith('.test.ts') ? [full] : [];
  });

  const importers = walk('src').filter(file =>
    /^\s*import\s[^;]*from\s+['"][^'"]*kev4b-denylist['"]/m.test(readFileSync(file, 'utf8')),
  );
  assert.deepEqual(
    importers,
    [],
    `kev4b-denylist is wired into production code (${importers.join(', ')}). ` +
    'That is a deliberate decision, not a refactor: the noul-type answer carries ' +
    'no probability vector and therefore no margin to gate on. Review the call ' +
    'site, then update this test.',
  );
});

// ── 8. the menu must actually FIT, or the lane is enabled and inert ─────────

test('describeForMenu keeps the lead sentence and drops the capability bloat', () => {
  const a = agent(
    'Angelina',
    'Docker, containers and infrastructure. Also handles compose files, registry mirrors, volume migrations and a long tail of operational chores nobody else wants.',
  );
  a.capabilities = ['docker', 'kubernetes', 'compose', 'registry', 'volumes'];

  const rendered = describeForMenu(a);
  assert.ok(rendered.startsWith('Docker, containers and infrastructure.'), rendered);
  assert.ok(!rendered.includes('capabilities'), 'capability list is the dominant token cost and must be dropped');
  assert.ok(!rendered.includes('operational chores'), 'only the lead sentence survives');
  assert.ok(rendered.length <= 110, `got ${rendered.length} chars`);
});

test('describeForMenu hard-caps a single run-on sentence', () => {
  const rendered = describeForMenu(agent('Verbose', `${'word '.repeat(80)}`.trim()));
  assert.ok(rendered.length <= 110, `got ${rendered.length} chars`);
  assert.ok(rendered.endsWith('...'), 'truncation must be visible, not silent');
});

test('describeForMenu survives a missing description', () => {
  assert.equal(describeForMenu(agent('Nameless', '')), 'No description');
});

/**
 * REGRESSION. The full cloud-classifier rendering (description + capability
 * list) measured 317-865 tokens against real agent records, so askChoice
 * rejected 6 of 9 realistic messages on budget and the fast lane fired once in
 * nine. The failure was silent — a skipped debug line — which is precisely the
 * "enabled but mysteriously never used" mode this feature warns about twice.
 *
 * This asserts the compressed rendering of a FULL-SIZE menu of realistically
 * verbose agents fits, so the regression cannot return unnoticed.
 */
test('a full-size menu of realistically verbose agents fits the token budget', () => {
  const verbose = Array.from({ length: KEV4B_MAX_OPTIONS }, (_, i) => {
    const a = agent(
      `Specialist${i}`,
      `Domain ${i} operations lead. Owns the escalation path, the runbook, the on-call rota and the quarterly review for domain ${i}, plus adjacent concerns.`,
    );
    a.capabilities = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
    return a;
  });

  const criteria: Record<string, string> = {};
  for (const a of verbose) criteria[a.name] = describeForMenu(a);

  const state = 'User message: the deploy keeps failing on the domain 3 runbook step';
  const instructions = 'Which agent is best suited to handle this message?';
  const cost = optionsTokenCost(state, instructions, criteria);
  assert.ok(
    cost <= KEV4B_MAX_OPTIONS_TOKENS,
    `compressed ${KEV4B_MAX_OPTIONS}-option menu cost ${cost} tokens, budget ${KEV4B_MAX_OPTIONS_TOKENS}`,
  );

  // Control: the OLD rendering must genuinely blow the budget, otherwise this
  // test would pass even if compression were removed.
  const fatCriteria: Record<string, string> = {};
  for (const a of verbose) fatCriteria[a.name] = `${a.description} [capabilities: ${(a.capabilities as string[]).join(', ')}]`;
  assert.ok(
    optionsTokenCost(state, instructions, fatCriteria) > KEV4B_MAX_OPTIONS_TOKENS,
    'control failed: the uncompressed rendering should exceed the budget',
  );
});

test('the router pre-fits the menu instead of letting askChoice refuse it silently', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('src/system/router.ts', 'utf8');
  assert.ok(src.includes('describeForMenu('), 'router must render the compressed menu');
  assert.ok(src.includes('optionsTokenCost('), 'router must pre-check cost with the client arithmetic');
  // Reimplementing the cost formula is how the caller and the gate drifted apart.
  assert.ok(!/estimateTokens\(JSON\.stringify\(criteria\)/.test(src), 'router must not reimplement the budget formula');
  // The pick must resolve against the possibly-shrunk menu, not the shortlist.
  assert.ok(src.includes('menu.find('), 'must re-resolve the pick against the offered menu');
});

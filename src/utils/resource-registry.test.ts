/**
 * resource-registry — admission control keyed by PHYSICAL resource.
 *
 * REPRODUCES THE MEASURED DEFECT (2026-11-19): the vision privacy gate capped
 * d1 at 2 concurrent while /face, /ocr and /anime_tags went through postFile()
 * UNBOUNDED — at the same 6-core kubuntu box, for exactly the reason that
 * module's own comment named. The cap guarded one door and left three open.
 * Measured: 7 signal errors / 30 on a 3-gate fan-out.
 *
 * This is the same "guarded 1 of N doors" shape bound-error-text.test.ts
 * already records for the relay sites, and id-alias-args.ts for the
 * notebook-delete family. The structural test at the bottom is the one that
 * matters most: the fix is only a fix while BOTH paths draw from ONE key.
 * Give them separate keys again and the original bug returns intact, with
 * every behavioural test below still green.
 *
 * The two subtle properties (T4/T5) are the ones a reimplementation breaks:
 * the retired bespoke gate got both right, and they are the reason it was
 * worth porting the mechanism verbatim rather than writing a fresh counter.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  acquireResource,
  withResource,
  resourceStats,
  limitFor,
  ResourceShedError,
  UNLIMITED,
  activeResourceKeys,
  __resetResourceRegistryForTests,
} from './resource-registry';

const KEY = 'kubuntu-classifiers';

function setLimit(n: number | undefined): void {
  if (n === undefined) delete process.env.RESOURCE_LIMIT_KUBUNTU_CLASSIFIERS;
  else process.env.RESOURCE_LIMIT_KUBUNTU_CLASSIFIERS = String(n);
}

function reset(limit = 2): void {
  __resetResourceRegistryForTests();
  setLimit(limit);
}

// ── T1: admits up to the limit ────────────────────────────────────────────
test('admits exactly up to the configured limit', async () => {
  reset(3);
  const a = await acquireResource(KEY, 50);
  const b = await acquireResource(KEY, 50);
  const c = await acquireResource(KEY, 50);
  assert.ok(a && b && c, 'first three acquires must be granted');
  assert.equal(resourceStats(KEY).inFlight, 3);
  a!.release(); b!.release(); c!.release();
});

// ── T2: blocks past the limit ─────────────────────────────────────────────
test('a caller past the limit does NOT get a slot immediately', async () => {
  reset(2);
  const a = await acquireResource(KEY, 1000);
  const b = await acquireResource(KEY, 1000);
  let granted = false;
  const pending = acquireResource(KEY, 1000).then(p => { granted = !!p; return p; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(granted, false, 'third acquire must still be waiting, not admitted');
  assert.equal(resourceStats(KEY).queued, 1, 'the blocked caller must be queued');
  a!.release();
  const c = await pending;
  assert.ok(c, 'release must hand the slot to the waiter');
  b!.release(); c!.release();
});

// ── T3: no over-admission (slot HANDOFF, not decrement-then-increment) ────
// Probes the WINDOW, not just the settled state. A protocol that decrements
// and lets the woken waiter re-increment opens a gap in which a fresh acquire
// sees a free slot — so two holders end up on one slot. Checking inFlight only
// after awaiting the handoff misses it entirely, because the window has closed
// by then. The intruder below therefore fires in the SAME tick as the release.
test('release hands the slot over without ever exceeding the limit', async () => {
  reset(1);
  const a = await acquireResource(KEY, 1000);
  const w1 = acquireResource(KEY, 1000);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(resourceStats(KEY).queued, 1);

  const peaks: number[] = [resourceStats(KEY).inFlight];
  a!.release();                                  // hands the slot to w1
  peaks.push(resourceStats(KEY).inFlight);       // sampled INSIDE the window
  const intruder = acquireResource(KEY, 30);     // races for a decremented slot
  peaks.push(resourceStats(KEY).inFlight);

  const p1 = await w1;
  peaks.push(resourceStats(KEY).inFlight);
  assert.ok(p1, 'the queued waiter must receive the slot');

  const stolen = await intruder;
  assert.equal(stolen, null,
    'a fresh acquire must NOT be admitted while the handed-over slot is held — ' +
    'a grant here means the slot was credited twice');

  const peak = Math.max(...peaks);
  assert.equal(peak, 1, `in-flight must never exceed the limit of 1, saw ${peak} across ${peaks.join(',')}`);
  p1!.release();
});

// ── T4: timeout de-queues, so release cannot double-grant ─────────────────
// SUBTLE AND LOAD-BEARING. If a timed-out waiter stays in the queue, the next
// release() hands it a slot nobody is holding -> the count says busy forever.
test('a timed-out waiter de-queues itself so release cannot double-grant', async () => {
  reset(1);
  const a = await acquireResource(KEY, 1000);
  const shed = await acquireResource(KEY, 20);
  assert.equal(shed, null, 'the waiter must time out and return null');
  assert.equal(resourceStats(KEY).queued, 0, 'timed-out waiter must be removed from the queue');

  a!.release();
  assert.equal(resourceStats(KEY).inFlight, 0,
    'after release with no live waiters the pool must be fully free — a stale ' +
    'queued waiter would have absorbed the slot and pinned inFlight at 1');

  const next = await acquireResource(KEY, 50);
  assert.ok(next, 'pool must still be usable after a timed-out waiter');
  next!.release();
});

// ── T5: the pool survives a release/timeout race in EITHER ordering ───────
//
// HONEST SCOPE NOTE — read before trusting this test.
// This does NOT cover the `if (settled) { releaseSlot(key); return; }` branch
// inside grant(). I attempted to, and mutation-testing proved I could not:
// deleting that branch leaves this suite fully green. The reason is that the
// branch is UNREACHABLE BY CONSTRUCTION today. The timeout handler and grant()
// are both fully synchronous with no await between their `settled` check and
// their mutation, so they are atomic with respect to each other, and the
// timeout handler DE-QUEUES before resolving. So either the timer wins (the
// waiter is gone, release decrements normally, grant is never called) or
// release wins (the waiter is still queued, so settled is false). There is no
// interleaving that reaches it.
//
// The branch is retained deliberately as cheap insurance: if anyone later makes
// the timeout path async — an await anywhere before the splice — it becomes
// live and is the only thing standing between that change and a permanently
// leaked slot. But claiming test coverage for a branch no test can reach is
// precisely the toothless-assertion failure this codebase keeps producing, so
// this test asserts only what it genuinely proves: pool soundness under the
// race, whichever side wins.
test('the pool is sound after a release/timeout race, in either ordering', async () => {
  for (const offsetMs of [10, 25, 40]) {   // release before / at / after the timeout
    reset(1);
    const a = await acquireResource(KEY, 1000);
    const shedPromise = acquireResource(KEY, 25);
    await new Promise(r => setTimeout(r, offsetMs));
    a!.release();
    // The waiter may legitimately WIN here: at offset 10 the release lands
    // before the 25ms timeout, so it is handed the slot and must then release
    // it. Asserting a shed at every offset was wrong — the invariant under test
    // is that the pool ends up sound EITHER WAY, not which side wins.
    const outcome = await shedPromise;
    if (outcome) outcome.release();
    await new Promise(r => setTimeout(r, 10));

    assert.equal(resourceStats(KEY).queued, 0, `offset ${offsetMs}: no waiter may be stranded`);
    assert.equal(resourceStats(KEY).inFlight, 0,
      `offset ${offsetMs}: the slot must be reclaimed — a dropped grant leaks it permanently`);
    const next = await acquireResource(KEY, 50);
    assert.ok(next, `offset ${offsetMs}: pool must be usable after the race`);
    next!.release();
  }
});

// ── T6: double release is idempotent ──────────────────────────────────────
// NOTE ON LIMIT 2: at limit 1 this test passes VACUOUSLY. The last release
// prunes the key from the state map, so a second release hits `if (!s) return`
// and the empty-state cleanup masks a missing idempotence guard entirely
// (verified: removing the guard leaves a limit-1 version fully green). The
// defect is only observable while the state SURVIVES — i.e. another holder is
// still live — so this keeps a second permit held throughout.
test('releasing the same permit twice does not over-credit the pool', async () => {
  reset(2);
  const a = await acquireResource(KEY, 50);
  const keepAlive = await acquireResource(KEY, 50);  // keeps the state un-pruned
  assert.equal(resourceStats(KEY).inFlight, 2);

  a!.release();
  assert.equal(resourceStats(KEY).inFlight, 1, 'one release frees exactly one slot');
  a!.release();   // must be a no-op
  assert.equal(resourceStats(KEY).inFlight, 1,
    'a double release must not credit a slot twice — that admits two holders ' +
    'for one slot, which is silent over-admission of the physical resource');

  keepAlive!.release();
});

// ── T7: unknown key fails OPEN and warns once ─────────────────────────────
test('an unknown key admits UNLIMITED and warns exactly once', async () => {
  __resetResourceRegistryForTests();
  const lines: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  // logger writes to process.stderr, NOT console.warn — capturing the wrong
  // sink is how an alarm test passes while the alarm is dead.
  (process.stderr as unknown as { write: unknown }).write = (chunk: unknown) => {
    lines.push(String(chunk)); return true;
  };
  try {
    assert.equal(limitFor('not-a-real-host'), UNLIMITED,
      'unknown keys must fail OPEN — silently throttling previously-uncapped ' +
      'work on a typo is worse than not protecting it');
    limitFor('not-a-real-host');
    limitFor('not-a-real-host');
  } finally {
    (process.stderr as unknown as { write: unknown }).write = orig;
  }
  const warns = lines.filter(l => l.includes('no limit configured'));
  assert.equal(warns.length, 1, `must warn exactly once per key, saw ${warns.length}`);
});

// ── T8: limit is resolved LIVE, not captured at construction ──────────────
test('a config change takes effect without re-creating the registry', async () => {
  reset(1);
  assert.equal(limitFor(KEY), 1);
  setLimit(4);
  assert.equal(limitFor(KEY), 4,
    'limits must be resolved per-acquire so the config watcher applies ' +
    'without a restart');
  const held = [];
  for (let i = 0; i < 4; i++) held.push(await acquireResource(KEY, 50));
  assert.ok(held.every(Boolean), 'all four must be admitted under the new limit');
  held.forEach(p => p!.release());
});

// ── T9/T10: withResource ──────────────────────────────────────────────────
test('withResource throws a typed ResourceShedError when no slot frees up', async () => {
  reset(1);
  const a = await acquireResource(KEY, 1000);
  await assert.rejects(
    () => withResource(KEY, 20, async () => 'never'),
    (e: Error) => e instanceof ResourceShedError && e.name === 'ResourceShedError',
    'a shed must be a typed error, not a falsy value a caller can forget to check',
  );
  a!.release();
});

test('withResource releases the slot even when the body throws', async () => {
  reset(1);
  await assert.rejects(() => withResource(KEY, 50, async () => { throw new Error('boom'); }));
  assert.equal(resourceStats(KEY).inFlight, 0, 'a throwing body must not leak its slot');
  const next = await acquireResource(KEY, 50);
  assert.ok(next, 'pool must be usable after a throwing body');
  next!.release();
});

// ── T12: idle keys are pruned, so the map cannot grow without bound ───────
// Not a correctness property — a behavioural suite stays green without the
// prune. But the registry is keyed by caller-supplied strings, so without it
// the map grows forever across hosts/sessions. Caught only by asserting the
// map, which is why activeResourceKeys() is exported.
test('fully-released keys are pruned from the state map', async () => {
  __resetResourceRegistryForTests();
  setLimit(2);
  assert.deepEqual(activeResourceKeys(), [], 'registry starts empty');
  const a = await acquireResource(KEY, 50);
  assert.deepEqual(activeResourceKeys(), [KEY], 'an active key is tracked');
  a!.release();
  assert.deepEqual(activeResourceKeys(), [],
    'a fully-released key must be dropped — the map is keyed by caller-supplied ' +
    'strings, so retaining idle entries grows it without bound');
});

// ── T11: THE INVARIANT THAT IS THE ACTUAL FIX ─────────────────────────────
// Everything above passes with d1 and the multipart signals on SEPARATE keys —
// which is precisely the original bug. The fix only holds while both paths
// draw from ONE budget.
test('privacy-gate draws BOTH the multipart signals and d1 from ONE key', () => {
  const src = readFileSync(path.join('src', 'vision', 'privacy-gate.ts'), 'utf8');
  // Strip comments FIRST: the explanatory comments in that file quote the old
  // split ("capped d1 at 2 while /face ... unbounded"), so an unstripped
  // assertion would read the prose about the fix instead of the fix.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');

  const keys = [...code.matchAll(/withResource\(\s*([A-Za-z_$][\w$]*)/g)].map(m => m[1]);
  assert.ok(keys.length >= 2,
    `expected at least 2 withResource call sites (postFile + d1Signal), found ${keys.length}`);
  assert.equal(new Set(keys).size, 1,
    `all withResource call sites in privacy-gate must share ONE physical-resource ` +
    `key, or the "capped one door, left three open" bug returns. Saw: ${keys.join(', ')}`);

  // And the shared identifier must actually name the host budget.
  assert.match(code, /const\s+KUBUNTU\s*=\s*'kubuntu-classifiers'/,
    'the shared key must resolve to the configured physical-resource key');

  // The bespoke counter must stay retired — a reintroduced local counter would
  // silently reinstate a second, blind budget.
  assert.doesNotMatch(code, /let\s+d1Active\s*=/,
    'the bespoke d1 counter must not be reintroduced alongside the registry');
});

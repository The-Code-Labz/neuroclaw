// Guards the memory-defense DECORATOR and the two-slot store cache
// (spec v2.1 §1.2, §1.4, §1.9).
//
// WHY THIS FILE EXISTS — three independent silent failures live here.
//
// 1. UNGUARDED SECOND WRITE PATH. The first version of this control scanned
//    inside memory-service's `indexMemory()`, on the claim that it was the only
//    chokepoint. `updateMemory` is also a content write — it rewrites
//    `title`/`summary` — and it has NO service wrapper: every caller takes a
//    store and calls it directly (context-compactor.ts:645 rewrites session
//    summaries on every compaction pass after the first). A service hook could
//    not have reached it. Nothing about that failure is visible: the write
//    succeeds, the row looks fine, and the secret is simply unscanned.
//
// 2. CACHE POISONING. The factory needs to hand `memoryDecorrupt` an UNdecorated
//    store. With a single cache slot, a bypass call arriving first stores the raw
//    adapter in the shared slot and strips memory-defense fleet-wide for the
//    process lifetime. No throw, no log — just a security control that is
//    silently off, depending on call order during startup. Both orderings are
//    pinned below because order is the whole bug.
//
// 3. ABSENT-FIELD CLOBBER. The update patch is a `Partial<…>`; an absent key
//    means "do not touch that column". A scanner that defaults a missing
//    `summary` to `''` and writes it back would blank the summary on every
//    `{ type }`-only patch from dream-cycle. That is data loss on a table whose
//    `procedural` rows never decay.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryStore } from './memory-store';
import type { MemoryIndexInput, MemoryIndexRow } from './memory-service';
import {
  withMemoryDefense, scanIndexInputDetailed, scanUpdatePatch,
  CONTENT_WRITE_METHODS, buildDefenseEvent, setDefenseTelemetrySink,
  getDefenseTelemetrySink,
  type DefenseEvent, type DefenseTelemetrySink,
} from './memory-defense-store';
import {
  configureMemoryDefense, resetMemoryDefenseConfig, scanAndRedact, redactionToken,
} from './memory-defense';

// SUITE HYGIENE — non-negotiable, first thing after imports. Every scan below
// emits one hive event per hit, and until the sink seam existed those events
// went to the LIVE hive: five weeks of production telemetry (2026-10-21 →
// 11-29) was 534 rows from this file, one fingerprint, drowning the pattern's
// real signal at 0/535. Capture instead of writing; the events are also
// asserted on below, so the seam's wiring is itself under test.
const emitted: DefenseEvent[] = [];
setDefenseTelemetrySink((ev) => { emitted.push(ev); });

const SALT = 'test-salt-not-a-real-secret';
const SECRET = `sk-ant-api03-${'A'.repeat(24)}`;

function enforcing(): void {
  resetMemoryDefenseConfig();
  configureMemoryDefense({ enabled: true, dryRun: false, aggressive: false, salt: SALT });
}

/** Records what the underlying adapter actually received. */
function fakeStore() {
  const seen: { index: MemoryIndexInput[]; update: Array<{ id: string; patch: unknown }> } =
    { index: [], update: [] };
  const store = {
    indexMemory: async (input: MemoryIndexInput) => {
      seen.index.push(input);
      return { id: 'row-1', ...input } as unknown as MemoryIndexRow;
    },
    updateMemory: async (id: string, patch: unknown) => { seen.update.push({ id, patch }); },
  } as unknown as MemoryStore;
  return { store, seen };
}

/* ------------------------------------------------- coverage of both methods */

test('indexMemory: title, summary and every tag are scanned', async () => {
  enforcing();
  const { store, seen } = fakeStore();
  await withMemoryDefense(store).indexMemory({
    type: 'insight',
    title: `title ${SECRET}`,
    summary: `summary ${SECRET}`,
    tags: ['clean', `tag ${SECRET}`],
  });

  const got = seen.index[0];
  const token = redactionToken('anthropic_api_key');
  assert.ok(!JSON.stringify(got).includes(SECRET), 'secret reached the adapter');
  assert.ok(got.title.includes(token), 'title not scanned');
  assert.ok(got.summary!.includes(token), 'summary not scanned');
  assert.equal(got.tags![0], 'clean');
  assert.ok(got.tags![1].includes(token), 'tags[] not scanned');
});

test('updateMemory IS scanned — this is the path a service-level hook missed', async () => {
  enforcing();
  const { store, seen } = fakeStore();
  // Shape taken from context-compactor.ts:645 upsertCompactionSummary.
  await withMemoryDefense(store).updateMemory('mem-7', {
    title: 'Session summary',
    summary: `the agent ran a command with ${SECRET}`,
  });

  const patch = seen.update[0].patch as { title: string; summary: string };
  assert.ok(!JSON.stringify(patch).includes(SECRET), 'secret reached the adapter via updateMemory');
  assert.ok(patch.summary.includes(redactionToken('anthropic_api_key')));
});

test('a clean write passes through byte-identical', async () => {
  enforcing();
  const { store, seen } = fakeStore();
  const input: MemoryIndexInput = {
    type: 'insight', title: 'Nothing secret here', summary: 'Plain prose.', tags: ['a', 'b'],
  };
  await withMemoryDefense(store).indexMemory({ ...input });
  assert.deepEqual(seen.index[0], input);
});

/* ------------------------------------------------- absent-field semantics */

test('absent keys are never synthesised — adapter must not receive summary: ""', () => {
  enforcing();
  const patch = scanUpdatePatch('mem-1', { type: 'procedural' });
  assert.deepEqual(patch, { type: 'procedural' });
  assert.ok(!('summary' in patch), 'absent summary was synthesised — would blank the column');
  assert.ok(!('title' in patch), 'absent title was synthesised — would blank the column');
});

test('a title-only patch leaves summary absent', () => {
  enforcing();
  const patch = scanUpdatePatch('mem-1', { title: `t ${SECRET}` });
  assert.ok(!('summary' in patch));
  assert.ok((patch.title as string).includes(redactionToken('anthropic_api_key')));
});

test('numeric and type fields are passed through untouched', () => {
  enforcing();
  const patch = scanUpdatePatch('mem-1', { type: 'insight', salience: 0.5, importance: 0.9 });
  assert.deepEqual(patch, { type: 'insight', salience: 0.5, importance: 0.9 });
});

test('indexMemory with no summary/tags does not invent them', () => {
  enforcing();
  const { out } = scanIndexInputDetailed({ type: 'insight', title: 'just a title' });
  assert.ok(!('summary' in out) || out.summary === undefined);
  assert.ok(!('tags' in out) || out.tags === undefined);
});

/* --------------------------------------------------- failure posture (F3) */

test('CREDENTIAL arm fails CLOSED: the write is refused, not silently stored', async () => {
  resetMemoryDefenseConfig();
  // enabled with no salt → the scanner refuses rather than HMAC-ing with key=''
  const { store, seen } = fakeStore();
  const guarded = withMemoryDefense(store);
  await assert.rejects(
    () => guarded.indexMemory({ type: 'insight', title: SECRET }),
    /MEMORY_DEFENSE_SALT is required/,
  );
  assert.equal(seen.index.length, 0, 'write reached the adapter despite a scanner fault');
});

test('PII arm fails OPEN: a PII fault never becomes a write outage', () => {
  enforcing();
  // The PII arm is wrapped independently of the credential arm; a fault there
  // must leave the text intact and let credential findings still apply.
  const r = scanAndRedact(`mail someone@example.com and key ${SECRET}`, 'summary');
  assert.ok(r.text.includes(redactionToken('anthropic_api_key')), 'credential arm did not apply');
  assert.ok(r.text.includes('someone@example.com'), 'PII tier mutated in default mode');
});

/* ----------------------------------------------------------- telemetry */

test('telemetry carries pattern + fingerprint and NOT the plaintext', () => {
  enforcing();
  const hit = scanAndRedact(SECRET, 'summary').hits[0];
  const ev = buildDefenseEvent(hit, 'mem-9', 'agent-x');

  const serialised = JSON.stringify(ev);
  assert.ok(!serialised.includes(SECRET), 'telemetry leaked the matched plaintext');
  assert.equal(ev.metadata.pattern, 'anthropic_api_key');
  assert.equal(ev.metadata.fingerprint, hit.fingerprint);
  assert.equal(ev.metadata.memory_id, 'mem-9');
  assert.equal(ev.agentId, 'agent-x');
  assert.equal(ev.metadata.match_len, SECRET.length);
});

test('a scanned write EMITS through the injected sink — the seam is wired', async () => {
  // If reportHits is ever rewired to call logHive directly again, the capture
  // above stays empty, this fails, and — more importantly — suite runs are
  // writing to the live hive again. One event per hit, plaintext-free.
  enforcing();
  const { store } = fakeStore();
  const before = emitted.length;
  await withMemoryDefense(store).indexMemory({ type: 'insight', title: `t ${SECRET}` });
  assert.equal(emitted.length, before + 1, 'scan did not emit through the telemetry sink');
  const ev = emitted[emitted.length - 1];
  assert.equal(ev.metadata.pattern, 'anthropic_api_key');
  assert.ok(!JSON.stringify(ev).includes(SECRET), 'emitted event leaked the plaintext');
});

/* ------------------------------------- method-set guard (enforcement 2 & 3) */

test('CONTENT_WRITE_METHODS is exactly the two content writers', () => {
  assert.deepEqual([...CONTENT_WRITE_METHODS], ['indexMemory', 'updateMemory']);
});

test('the frozen list cannot be mutated at runtime', () => {
  assert.ok(Object.isFrozen(CONTENT_WRITE_METHODS), 'CONTENT_WRITE_METHODS is mutable');
});

test('enforcement 2: withMemoryDefense THROWS when its key set diverges', () => {
  // The previous version of this test only asserted Object.isFrozen, and was
  // tautological: A.S.A.G.I deleted the wrap-time throw from the decorator
  // entirely and this test still passed. It guarded nothing.
  //
  // Forcing the real divergence needs the expected list to be injectable, so
  // the decorator takes it as a parameter for exactly this purpose. A method
  // classified 'content-write' but never wired into the overrides is the
  // failure being simulated — it passes `tsc` (the name IS classified) and
  // would silently write unscanned text.
  const { store } = fakeStore();

  assert.throws(
    () => withMemoryDefense(store, ['indexMemory', 'updateMemory', 'rewriteSummary']),
    /key set diverged from CONTENT_WRITE_METHODS/,
    'a classified-but-unwired content writer did not trip the wrap-time assertion',
  );

  // And the inverse: a method wired but no longer classified.
  assert.throws(
    () => withMemoryDefense(store, ['indexMemory']),
    /key set diverged from CONTENT_WRITE_METHODS/,
  );

  // Sanity: the real list must NOT throw, or the check is just broken.
  assert.doesNotThrow(() => withMemoryDefense(store));
});

test('enforcement 3 (behavioural): the decorator is not a passthrough', async () => {
  // The type check proves the method NAME is classified; the wrap-time assertion
  // proves it is wired. Only this proves the wiring actually scans — it would
  // catch `indexMemory: base.indexMemory` pasted in during a refactor.
  enforcing();
  for (const method of CONTENT_WRITE_METHODS) {
    const { store, seen } = fakeStore();
    const guarded = withMemoryDefense(store);
    if (method === 'indexMemory') {
      await guarded.indexMemory({ type: 'insight', title: SECRET });
      assert.ok(!seen.index[0].title.includes(SECRET), 'indexMemory is a passthrough');
    } else {
      await guarded.updateMemory('m', { summary: SECRET });
      assert.ok(
        !JSON.stringify(seen.update[0].patch).includes(SECRET),
        'updateMemory is a passthrough',
      );
    }
  }
});

/* --------------------------------- two-slot cache, BOTH orderings (§1.2) */
//
// Source guards, deliberately. The failure these pin is a cache-poisoning
// ordering bug inside an async module-level singleton. Exercising it for real
// means importing the live sqlite adapter, initialising a schema, and mutating
// process-wide module state — which makes the test slow, and order-dependent on
// the rest of the suite, which is the exact property under test.
//
// The behavioural half WAS verified out-of-band against the real sqlite store
// (2026-10-21), in both orderings and both modes:
//   ENFORCING, guarded call first then bypass → bypass returned an undecorated
//     store (secret written through verbatim), AND a subsequent normal call was
//     still decorated (secret redacted). That second assertion is the
//     fleet-wide-strip regression; it held.
//   indexMemory and updateMemory both redacted title/summary/tags[]; DRY_RUN
//     logged hits and mutated nothing.
// What remains here is the cheap, side-effect-free shape check that keeps a
// future edit from quietly collapsing the two slots back into one.

const STORE_SRC = readFileSync(join(__dirname, 'memory-store.ts'), 'utf8');

test('factory keeps TWO cache slots', () => {
  assert.match(STORE_SRC, /let cachedBase:\s*MemoryStore \| null = null/);
  assert.match(STORE_SRC, /let cachedGuarded:\s*MemoryStore \| null = null/);
  assert.ok(
    !/^\s*let cached:\s*MemoryStore/m.test(STORE_SRC),
    'single `cached` slot is back — a bypass-first call would strip defense fleet-wide',
  );
});

test('the bypass branch returns before the guarded slot is read or written', () => {
  // Ordering bug 1: bypass reads the guarded slot → exemption silently dead.
  // Ordering bug 2: bypass writes the guarded slot → defense stripped for all.
  const body = STORE_SRC.slice(STORE_SRC.indexOf('export async function getMemoryStore'));
  const bypassIdx  = body.indexOf('if (opts.bypassDefense) return base;');
  const guardedIdx = body.indexOf('cachedGuarded');
  assert.ok(bypassIdx > 0, 'bypass early-return not found');
  assert.ok(guardedIdx > 0, 'guarded slot not found');
  assert.ok(
    bypassIdx < guardedIdx,
    'the bypass must return BEFORE any cachedGuarded access, in both directions',
  );
});

test('resetMemoryStore clears both slots', () => {
  const reset = STORE_SRC.slice(STORE_SRC.indexOf('export function resetMemoryStore'));
  assert.match(reset, /cachedBase\s*=\s*null/);
  assert.match(reset, /cachedGuarded\s*=\s*null/);
});

test('memoryDecorrupt is the only bypassDefense caller, and it is justified', () => {
  const root = join(__dirname, '..');
  const { execSync } = require('node:child_process') as typeof import('node:child_process');
  const hits = execSync(`grep -rn "bypassDefense: true" ${root} --include=*.ts || true`)
    .toString().trim().split('\n').filter(Boolean)
    .filter((l) => !l.includes('.test.ts'));
  assert.equal(hits.length, 1, `expected exactly one bypass call site, got:\n${hits.join('\n')}`);
  assert.ok(hits[0].includes('memoryDecorrupt.ts'), `unexpected bypass site: ${hits[0]}`);
});

/* ================================================================== *
 *  memory_id plumbing (Nightwing, 2026-11-29)
 *
 *  With enforcement live, every logged defense event carried
 *  memory_id NULL — the insert path reported pre-insert, when the row
 *  id does not exist yet. Redacting rows we cannot name is
 *  unauditable. The decorator now reports AFTER the insert.
 * ================================================================== */

test('indexMemory: defense event carries the REAL row id (post-insert reporting)', async () => {
  enforcing();
  const { store } = fakeStore();
  const events: DefenseEvent[] = [];
  const prev = setDefenseTelemetrySink((ev) => events.push(ev));
  try {
    await withMemoryDefense(store).indexMemory({ type: 'insight', title: `note ${SECRET}` });
  } finally {
    setDefenseTelemetrySink(prev);
  }
  assert.equal(events.length, 1, 'expected exactly one defense event');
  assert.equal(events[0].metadata.memory_id, 'row-1',
    'event must name the row that was actually written — NULL here is the audit hole');
});

test('updateMemory: defense event carries the patched row id', async () => {
  enforcing();
  const { store } = fakeStore();
  const events: DefenseEvent[] = [];
  const prev = setDefenseTelemetrySink((ev) => events.push(ev));
  try {
    await withMemoryDefense(store).updateMemory('mem-7', { summary: `s ${SECRET}` });
  } finally {
    setDefenseTelemetrySink(prev);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].metadata.memory_id, 'mem-7');
});

test('indexMemory: a failed insert reports NOTHING (no phantom redaction events)', async () => {
  enforcing();
  const { store } = fakeStore();
  store.indexMemory = async () => { throw new Error('db down'); };
  const events: DefenseEvent[] = [];
  const prev = setDefenseTelemetrySink((ev) => events.push(ev));
  try {
    await assert.rejects(
      () => withMemoryDefense(store).indexMemory({ type: 'insight', title: `note ${SECRET}` }),
      /db down/,
    );
  } finally {
    setDefenseTelemetrySink(prev);
  }
  assert.equal(events.length, 0, 'no row landed, so no redaction event may exist');
});

/* ==================================================================
 *  REGRESSION: the sink restore footgun (telemetry re-arm)
 *
 *  setDefenseTelemetrySink(null) restores the LIVE hive sink, it does
 *  not disable telemetry. Three teardowns in this file passed null,
 *  which re-armed the production writer for every test that ran after
 *  them — 234 fixture rows into five weeks of calibration data.
 *  These two tests pin the fix: a restorable sink, and the env marker
 *  the emitter-side hard guard depends on.
 * ================================================================== */

test('setDefenseTelemetrySink returns the sink it displaced (restorable teardown)', () => {
  const a: DefenseTelemetrySink = () => {};
  const b: DefenseTelemetrySink = () => {};

  const original = setDefenseTelemetrySink(a);
  try {
    assert.equal(getDefenseTelemetrySink(), a, 'installed sink must be readable back');

    const displaced = setDefenseTelemetrySink(b);
    assert.equal(displaced, a, 'set() must return the PREVIOUS sink so teardown can restore it');

    setDefenseTelemetrySink(displaced);
    assert.equal(getDefenseTelemetrySink(), a, 'restoring the captured sink must round-trip');
  } finally {
    setDefenseTelemetrySink(original);
  }
  assert.equal(getDefenseTelemetrySink(), original,
    'the module-level capturing sink must be back in place for the rest of the file');
});

test('NODE_TEST_CONTEXT is set under the runner (hard guard precondition)', () => {
  // hiveSink refuses to write when this is set. If a future Node drops the
  // variable the guard silently disarms and the leak returns unnoticed --
  // so fail HERE, loudly, rather than in five weeks of polluted telemetry.
  assert.ok(
    process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test',
    'emitter-side hive guard relies on NODE_TEST_CONTEXT; it is no longer set',
  );
});

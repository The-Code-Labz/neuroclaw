// Guards the check-then-act race in memory writes.
//
// The failure this prevents: `isDuplicateMemory()` and the insert are two
// separate round-trips. Concurrent writers producing the same title both pass
// the duplicate check before either has inserted, so both insert. Observed in
// the live corpus as duplicate clusters sharing identical minute-level
// timestamps, produced by the multi-worker memory importer.
//
// Run with:  npx tsx --test src/memory/memory-dedupe-race.test.ts
// node:test + node:assert, matching this repo's convention (vitest is not a
// dependency here — importing it breaks `tsc --noEmit` project-wide).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { withTitleLock, _heldLockCount } from './title-lock';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/**
 * Models the real write path: look for an existing row, await a round-trip, then
 * insert if nothing was found. The await between check and insert is the race
 * window — it exists in production because both halves hit the store.
 */
function makeStore() {
  const rows: string[] = [];
  return {
    rows,
    async checkThenInsert(title: string) {
      const exists = rows.includes(title);
      await tick(5);                       // ← the race window
      if (exists) return false;
      rows.push(title);
      return true;
    },
  };
}

describe('dedupe+insert race', () => {
  it('is REAL without the lock (sensitivity check — guards against a vacuous test)', async () => {
    const store = makeStore();
    await Promise.all([1, 2, 3, 4, 5, 6].map(() => store.checkThenInsert('same title')));
    // Six concurrent writers, six inserts of one title. If this ever returns 1,
    // the model no longer reproduces the bug and the test below proves nothing.
    assert.strictEqual(store.rows.length, 6, 'unlocked path should duplicate');
  });

  it('collapses to exactly one insert under the lock', async () => {
    const store = makeStore();
    await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() =>
        withTitleLock('procedural|same title', () => store.checkThenInsert('same title'))),
    );
    assert.strictEqual(store.rows.length, 1, 'locked path must insert once');
  });

  it('does not serialise different keys', async () => {
    const order: string[] = [];
    const slow = async (k: string) => { await tick(k === 'a' ? 20 : 1); order.push(k); };
    await Promise.all([withTitleLock('a', () => slow('a')), withTitleLock('b', () => slow('b'))]);
    // 'b' holds a different key, so it must not wait behind the slower 'a'.
    assert.deepStrictEqual(order, ['b', 'a'], 'different keys must run in parallel');
  });

  it('runs same-key callers in arrival order', async () => {
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((n) =>
      withTitleLock('k', async () => { await tick(6 - n); order.push(n); })));
    assert.deepStrictEqual(order, [1, 2, 3], 'same key must be FIFO');
  });

  it('a throwing holder does not reject the writers queued behind it', async () => {
    const results: string[] = [];
    const boom = withTitleLock('k2', async () => { throw new Error('store down'); })
      .catch(() => results.push('rejected'));
    const after = withTitleLock('k2', async () => { results.push('ran'); });
    await Promise.all([boom, after]);
    // The failure must be delivered to its OWN caller and to nobody else.
    assert.deepStrictEqual(results, ['rejected', 'ran']);
  });

  it('releases keys — the map must not grow unbounded', async () => {
    const before = _heldLockCount();
    await Promise.all(Array.from({ length: 50 }, (_, i) =>
      withTitleLock(`key-${i}`, async () => { await tick(1); })));
    assert.strictEqual(_heldLockCount(), before, 'every key should be released');
  });

  it('still releases the key after a failure', async () => {
    const before = _heldLockCount();
    await withTitleLock('k3', async () => { throw new Error('x'); }).catch(() => {});
    assert.strictEqual(_heldLockCount(), before, 'a throw must not leak the key');
  });
});

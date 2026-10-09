// Serialises dedupe+insert for memory writes that share a key.
//
// The problem it solves: the duplicate check and the insert are two separate
// round-trips, so concurrent writers producing the same title BOTH pass the
// check and BOTH insert. Not theoretical — the memory importer runs several
// workers over one batch, and the live corpus carries duplicate clusters
// sharing identical minute-level timestamps (e.g. "OODA Loop and Detective
// Work" x5, written inside the same import batch).
//
// Deliberately dependency-free: no config, no db, no logger. That keeps it
// importable from a test process without opening the production database, and
// it has no reason to know what it is guarding.
//
// SCOPE — in-process only. There is a single dashboard process today, so this
// closes the observed race, but it is NOT a substitute for a uniqueness
// constraint if a second writer process is ever introduced. A cross-process
// race would still slip through and must be fixed in the store.

const _locks = new Map<string, Promise<unknown>>();

/**
 * Run `fn` with exclusive access to `key`. Same-key callers are serialised in
 * arrival order; different-key callers run fully in parallel.
 */
export async function withTitleLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = _locks.get(key) ?? Promise.resolve();
  // Swallow the predecessor's outcome before chaining: one writer throwing must
  // not reject every writer queued behind it.
  const run = prev.catch(() => undefined).then(fn);
  _locks.set(key, run);
  try {
    return await run;
  } finally {
    // Only the current tail clears the slot. Deleting unconditionally would drop
    // an in-flight chain and let the next caller run unserialised — which is the
    // exact bug this module exists to prevent.
    if (_locks.get(key) === run) _locks.delete(key);
  }
}

/** Exported for the concurrency test — asserts the map does not leak keys. */
export function _heldLockCount(): number {
  return _locks.size;
}

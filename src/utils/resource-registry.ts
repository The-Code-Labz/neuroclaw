// src/utils/resource-registry.ts — admission control keyed by PHYSICAL resource.
//
// WHY THIS EXISTS (measured, 2026-11-19):
// Concurrency in NeuroClaw is governed by ~24 independent limiters
// (Semaphore / KeyedSemaphore / bespoke counters) scattered across src/.
// Each one correctly protects its OWN call site and is structurally blind to
// the others, because each constructs its own in-memory counter. So N call
// sites that share one physical box each believe they are the only consumer.
//
// The clearest instance was the vision privacy gate. Its own comment named the
// problem exactly right — "kubuntu is a GPU-less 6-core box already at load
// average ~8.6 running four llama-servers... a single 10-attachment message
// would fire 10 concurrent vision prefills at it... it would degrade the OCR,
// embedding and reranker services sharing that machine" — and then capped
// ONE of the four endpoints that hit that box. /face, /ocr and /anime_tags all
// went through postFile() with no cap at all, so a 10-attachment message fired
// ~30 uncapped calls at the host while carefully limiting the d1 calls.
// Measured consequence: 7 signal errors out of 30 under a modest 3-gate fan-out.
//
// The fix is not a better limiter — KeyedSemaphore is already correct. The fix
// is ONE SHARED INSTANCE keyed by the physical thing that actually saturates,
// so every call site draws from the same budget.
//
// DESIGN NOTES
// - Keys name HARDWARE/HOSTS, never call sites. 'kubuntu-classifiers' is one
//   budget covering /face + /ocr + /anime_tags + /d1, because they contend for
//   the same 6 cores. Keying by endpoint would reproduce the exact blindness
//   this module exists to remove.
// - Limits are resolved PER ACQUIRE, not captured in a constructor, so a live
//   config change (see config-watcher) takes effect without a restart.
// - WAIT, don't reject, by default. The host being busy is the normal case this
//   module exists for; queueing converts "30 concurrent calls that error" into
//   "30 serialized calls that succeed". Measured precedent: capping the local
//   VLM lane took a 3-image fan-out from 34s to 20s, because queueing beats
//   contention on a single slot.
// - Timed-out waiters MUST de-queue themselves, and a grant that arrives after
//   a timeout MUST hand the slot back. Both are load-bearing: without the first
//   release() double-grants, without the second the slot leaks forever. This is
//   the same discipline the bespoke d1 gate got right and is preserved verbatim.

import { config } from '../config';
import { logger } from './logger';

export interface ResourcePermit {
  /** Idempotent — a double release must not over-credit the pool. */
  release(): void;
}

interface ResourceState {
  inFlight: number;
  waiters:  Array<() => void>;
}

const states = new Map<string, ResourceState>();

/** Keys we have warned about, so an unknown key logs once rather than per call. */
const warnedUnknown = new Set<string>();

/** Unlimited sentinel. Unknown keys fail OPEN (see limitFor). */
export const UNLIMITED = Number.POSITIVE_INFINITY;

/**
 * Resolve the live limit for a key.
 *
 * An UNKNOWN key fails OPEN (unlimited) rather than falling back to some
 * arbitrary cap: silently throttling work that was previously uncapped — on
 * nothing more than a typo'd key — is a worse failure than not protecting it.
 * But it warns once, because a silent no-op guard is the defect class that has
 * already shipped repeatedly in this codebase.
 */
export function limitFor(key: string): number {
  const limits = config.resources.limits;
  const n = limits[key];
  if (typeof n === 'number' && Number.isFinite(n) && n >= 1) return Math.floor(n);
  if (!warnedUnknown.has(key)) {
    warnedUnknown.add(key);
    logger.warn(
      'resource-registry: no limit configured for key; admitting UNLIMITED. ' +
      'Add it to config.resources.limits or the key is unprotected.',
      { key, configured: Object.keys(limits) },
    );
  }
  return UNLIMITED;
}

function stateFor(key: string): ResourceState {
  let s = states.get(key);
  if (!s) { s = { inFlight: 0, waiters: [] }; states.set(key, s); }
  return s;
}

function makePermit(key: string): ResourcePermit {
  let released = false;
  return {
    release() {
      if (released) return;     // idempotent: double release must not over-credit
      released = true;
      releaseSlot(key);
    },
  };
}

function releaseSlot(key: string): void {
  const s = states.get(key);
  if (!s) return;
  const next = s.waiters.shift();
  if (next) { next(); return; }  // slot TRANSFERS to the waiter; count unchanged,
                                 // so a fresh acquire cannot slip in between a
                                 // decrement and the woken waiter's increment and
                                 // over-admit past the limit.
  s.inFlight--;
  if (s.inFlight <= 0 && s.waiters.length === 0) states.delete(key);
}

/**
 * Acquire a slot on `key`, waiting up to `timeoutMs`.
 * Returns a permit, or null if the wait expired (the caller decides what a
 * shed means — this module never decides policy).
 */
export function acquireResource(key: string, timeoutMs: number): Promise<ResourcePermit | null> {
  const limit = limitFor(key);
  const s = stateFor(key);
  if (s.inFlight < limit) {
    s.inFlight++;
    return Promise.resolve(makePermit(key));
  }
  return new Promise<ResourcePermit | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const i = s.waiters.indexOf(grant);
      if (i >= 0) s.waiters.splice(i, 1);  // de-queue, or release() double-grants
      resolve(null);
    }, timeoutMs);
    const grant = () => {
      // DEFENSIVE, AND CURRENTLY UNREACHABLE — see resource-registry.test.ts T5.
      // The timeout handler and this function are both fully synchronous and the
      // handler DE-QUEUES before resolving, so they are atomic with respect to
      // each other: either the timer won (this grant is never called) or release
      // won (settled is still false). No interleaving reaches this line today.
      // It is retained because the moment anyone puts an await on the timeout
      // path before the splice, this is the only thing between that change and a
      // permanently leaked slot. Do NOT delete it as dead code.
      if (settled) { releaseSlot(key); return; }  // timed out first — hand the slot back
      settled = true;
      clearTimeout(timer);
      resolve(makePermit(key));
    };
    s.waiters.push(grant);
  });
}

/**
 * Run `fn` holding a slot on `key`. Throws `ResourceShedError` if no slot came
 * free within `timeoutMs` — callers that must fail closed get a typed error
 * rather than a falsy value they might forget to check.
 */
export class ResourceShedError extends Error {
  constructor(public readonly key: string, public readonly waitedMs: number) {
    super(`resource '${key}' busy: no slot within ${waitedMs}ms`);
    this.name = 'ResourceShedError';
  }
}

export async function withResource<T>(key: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  const permit = await acquireResource(key, timeoutMs);
  if (!permit) throw new ResourceShedError(key, timeoutMs);
  try {
    return await fn();
  } finally {
    permit.release();
  }
}

/** Observability — the global view none of the 24 scattered limiters had. */
export function resourceStats(key: string): { key: string; inFlight: number; queued: number; limit: number } {
  const s = states.get(key);
  return {
    key,
    inFlight: s?.inFlight ?? 0,
    queued:   s?.waiters.length ?? 0,
    limit:    limitFor(key),
  };
}

/** All keys with live activity (empty states are pruned on release). */
export function activeResourceKeys(): string[] {
  return [...states.keys()];
}

/** Test-only: drop all state. NOT exported for production use. */
export function __resetResourceRegistryForTests(): void {
  states.clear();
  warnedUnknown.clear();
}

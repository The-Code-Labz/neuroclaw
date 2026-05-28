# Chatterbox TTS Semaphore

**Date:** 2026-05-28
**Status:** Approved
**Scope:** `src/audio/tts.ts` only — no schema changes, no job worker changes

---

## Problem

The job worker polls every 200ms and fires jobs concurrently. Multiple `tts_synthesize`
jobs can be in-flight simultaneously, all calling Chatterbox's `/api/generate` endpoint
at the same time. Chatterbox is a real-time speech model — it takes up to 120 seconds per
request. Concurrent requests overwhelm the service, causing:

- HTTP 422 rejections (text > 5000 chars — already fixed separately)
- 120s timeouts under load (AbortController fires in `fetchRetry`)
- The same job retried 3× with the same failure

Other providers (VoidAI, ElevenLabs, Kokoro, Hermes) respond in 1–5s and are not affected.

---

## Solution

An in-process `AsyncSemaphore` with `limit=1`, defined at module scope in `tts.ts`.
`synthesizeChatterbox()` acquires the semaphore before any HTTP call and releases it in
a `finally` block after the full two-step synthesis (generate + audio fetch) completes
or fails. This serializes all Chatterbox work across every concurrent job worker tick
without touching the job queue, scheduler, or any other component.

---

## Architecture

```
Job tick 1 → synthesizeChatterbox() → acquire() → [runs immediately] → release()
Job tick 2 → synthesizeChatterbox() → acquire() → [waits in queue]  → [runs] → release()
Job tick 3 → synthesizeChatterbox() → acquire() → [waits in queue]  ────────────────────► ...
```

The queue is FIFO — requests are served in arrival order.

---

## Implementation

### `AsyncSemaphore` class

Added at module scope in `src/audio/tts.ts`, above `synthesizeChatterbox()`:

```typescript
class AsyncSemaphore {
  private queue: Array<() => void> = [];
  private active = 0;

  constructor(private readonly limit: number) {}

  get queueDepth(): number { return this.queue.length; }

  acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise(resolve =>
      this.queue.push(() => { this.active++; resolve(); })
    );
  }

  release(): void {
    this.active--;
    this.queue.shift()?.();
  }
}

const chatterboxSem = new AsyncSemaphore(1);
```

### Guard in `synthesizeChatterbox()`

Wraps the existing two-step HTTP sequence:

```typescript
if (chatterboxSem.queueDepth > 0) {
  logger.info('tts (chatterbox): semaphore busy, queued', { depth: chatterboxSem.queueDepth });
}
await chatterboxSem.acquire();
try {
  // Step 1: POST /api/generate
  // Step 2: GET audio bytes
  // (existing code, unchanged)
} finally {
  chatterboxSem.release();
}
```

The `finally` guarantees the slot is released even on timeout, 422, or any other error.

### Queue depth visibility

`AsyncSemaphore` exposes a `queueDepth` getter (`this.queue.length`) so the log line
can report how many callers are waiting. This makes backpressure visible in logs without
any external instrumentation.

---

## What doesn't change

| Component | Change |
|---|---|
| Job worker poll interval (200ms) | None |
| `claimNextJob()` / SQLite queue | None |
| VoidAI, ElevenLabs, Kokoro, Hermes | None |
| Retry logic / max attempts | None |
| Error handling / `translateClaudeError` | None |
| Database schema | None |

---

## Error handling

- If `synthesizeChatterbox()` throws (timeout, 422, network error), the `finally` block
  releases the semaphore before the error propagates. The next waiting caller immediately
  gets its turn. The failed job follows its existing retry path in the job worker.
- If the server restarts while callers are waiting in the semaphore queue, those in-memory
  waiters drop. Their jobs are still in the SQLite queue with `status='pending'` and will
  be re-claimed by the next worker poll after restart.

---

## Files changed

| File | Change |
|---|---|
| `src/audio/tts.ts` | Add `AsyncSemaphore` class + `chatterboxSem` instance; wrap `synthesizeChatterbox()` body |

---

## Success criteria

1. Multiple concurrent `tts_synthesize` (chatterbox) jobs no longer fire HTTP requests to
   Chatterbox simultaneously — confirmed by log: only one `tts (chatterbox): synthesizing`
   at a time.
2. When one finishes, the next immediately starts — no artificial delay between jobs.
3. All other TTS providers continue to operate concurrently and are unaffected.
4. TypeScript compiles cleanly (`npx tsc --noEmit`).

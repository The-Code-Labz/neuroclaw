# Chatterbox TTS Semaphore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serialize all Chatterbox TTS HTTP calls so only one request runs at a time, preventing concurrent requests from overwhelming the service.

**Architecture:** A module-level `AsyncSemaphore` with `limit=1` in `src/audio/tts.ts` gates the two-step HTTP sequence inside `synthesizeChatterbox()`. All other TTS providers are untouched. No schema changes, no job worker changes.

**Tech Stack:** TypeScript, Node.js (single-process — semaphore is shared across all concurrent job worker ticks). No new dependencies.

**Spec:** `docs/superpowers/specs/2026-05-28-chatterbox-tts-semaphore-design.md`

**Note — no test suite:** This project has no test suite. TypeScript type checking (`npx tsc --noEmit`) is the correctness gate. Manual log verification confirms runtime behavior.

---

### Task 1: Add AsyncSemaphore class and module-level instance to tts.ts

**Files:**
- Modify: `src/audio/tts.ts` (above `synthesizeChatterbox()`)

- [ ] **Step 1: Read the file to find the right insertion point**

Open `src/audio/tts.ts`. Find the line that reads:

```typescript
// Chatterbox TTS — internal service at chatterbox.internal.neurolearninglabs.com.
```

This comment block sits just above `async function synthesizeChatterbox(`. The class and instance go immediately before this comment block.

- [ ] **Step 2: Insert AsyncSemaphore class and instance**

Add the following block immediately before the `// Chatterbox TTS —` comment:

```typescript
// ── Chatterbox concurrency gate ────────────────────────────────────────────
// Chatterbox generates audio in real time (up to 120s per request). Running
// multiple requests concurrently overwhelms the service. The semaphore limits
// in-flight calls to 1 and queues the rest in FIFO order.
//
// All callers (job worker ticks, Discord voice path, dashboard /api/audio/speak)
// share this module-level instance because the whole app is one Node.js process.
class AsyncSemaphore {
  private queue: Array<() => void> = [];
  private active = 0;

  constructor(private readonly limit: number) {}

  /** Number of callers waiting for the slot (excludes the active caller). */
  get queueDepth(): number { return this.queue.length; }

  /** Number of callers currently holding the slot (0 or 1 for limit=1). */
  get activeCount(): number { return this.active; }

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

- [ ] **Step 3: Verify TypeScript compiles**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no output (clean compile).

- [ ] **Step 4: Commit**

```bash
git add src/audio/tts.ts
git commit -m "feat(tts): add AsyncSemaphore class for chatterbox serialization"
```

---

### Task 2: Wire semaphore into synthesizeChatterbox()

**Files:**
- Modify: `src/audio/tts.ts` — `synthesizeChatterbox()` function body

The function currently looks like this after the `safeText` computation:

```typescript
  const voiceKey  = req.voiceId?.trim() || cb.defaultVoice || undefined;
  const modelType = req.model?.trim()   || cb.modelType;

  // ── Step 1: generate ──────────────────────────────────────────────────
  const genBody: Record<string, unknown> = {
    text: safeText,
    ...
  };
  ...
  const genRes = await fetchRetry(...);
  ...
  // ── Step 2: fetch audio ───────────────────────────────────────────────
  ...
  const audioRes = await fetchRetry(audioUrl, ...);
  ...
  const buf = Buffer.from(await audioRes.arrayBuffer());
  ...
  return { buffer: buf, mimeType, provider: 'chatterbox', voiceId: voiceKey ?? '', model: modelType };
}
```

- [ ] **Step 1: Locate the exact line where HTTP work begins**

Inside `synthesizeChatterbox()`, find the line:

```typescript
  const voiceKey  = req.voiceId?.trim() || cb.defaultVoice || undefined;
```

The semaphore acquire goes **before** this line (after `safeText` is computed but before any HTTP work starts).

- [ ] **Step 2: Add acquire guard and wrap HTTP body in try/finally**

Replace the section from `const voiceKey` to the end of the function (the closing `}`) with:

```typescript
  // Log when a caller has to wait. activeCount > 0 means the slot is held,
  // so this caller will enter the queue. queueDepth is pre-enqueue (callers
  // already waiting before this one), so the actual queue after enqueue is
  // queueDepth + 1.
  if (chatterboxSem.activeCount > 0) {
    logger.info('tts (chatterbox): semaphore busy, queued', { depth: chatterboxSem.queueDepth + 1 });
  }
  await chatterboxSem.acquire();
  try {
    const voiceKey  = req.voiceId?.trim() || cb.defaultVoice || undefined;
    const modelType = req.model?.trim()   || cb.modelType;

    // ── Step 1: generate ──────────────────────────────────────────────────
    const genBody: Record<string, unknown> = {
      text: safeText,
      model_type:  modelType,
      exaggeration: cb.exaggeration,
      cfg_weight:   cb.cfgWeight,
      seed:         0,
    };
    if (voiceKey) genBody.voice_key = voiceKey;

    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    if (cb.apiKey) headers['Authorization'] = `Bearer ${cb.apiKey}`;

    const genRes = await fetchRetry(`${cb.baseURL}/api/generate`, {
      method:    'POST',
      headers,
      body:      JSON.stringify(genBody),
      timeoutMs: 120_000,  // model generates in real time — give it room
    });

    if (!genRes.ok) {
      const detail = await safeReadError(genRes);
      throw new Error(`tts (chatterbox): generate HTTP ${genRes.status} ${detail}`);
    }

    const genJson = await genRes.json().catch(() => null) as Record<string, unknown> | null;
    if (!genJson) throw new Error('tts (chatterbox): generate returned non-JSON body');

    // ── Step 2: fetch audio ───────────────────────────────────────────────
    // The response schema is undocumented — try common field names in priority order.
    const rawUrl =
      (genJson.audio_url   as string | undefined) ||
      (genJson.url         as string | undefined) ||
      (genJson.file_url    as string | undefined);

    let audioUrl: string;
    if (rawUrl) {
      // Relative paths are relative to the service root (e.g. "/api/audio/abc.wav").
      audioUrl = rawUrl.startsWith('http') ? rawUrl : `${cb.baseURL}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
    } else {
      // Fall back to constructing the URL from the filename / generation_id field.
      const filename =
        (genJson.filename      as string | undefined) ||
        (genJson.generation_id as string | undefined);
      if (!filename) throw new Error('tts (chatterbox): generate response missing audio URL or filename field');
      audioUrl = `${cb.baseURL}/api/audio/${encodeURIComponent(filename)}`;
    }

    const fetchHeaders: Record<string, string> = {};
    if (cb.apiKey) fetchHeaders['Authorization'] = `Bearer ${cb.apiKey}`;

    const audioRes = await fetchRetry(audioUrl, { headers: fetchHeaders, timeoutMs: 30_000 });
    if (!audioRes.ok) {
      const detail = await safeReadError(audioRes);
      throw new Error(`tts (chatterbox): audio fetch HTTP ${audioRes.status} ${detail}`);
    }

    const buf = Buffer.from(await audioRes.arrayBuffer());

    // Detect mime type from Content-Type; fall back to caller's requested format.
    const ct = audioRes.headers.get('content-type') ?? '';
    const mimeType =
      ct.includes('wav')  ? 'audio/wav'
      : ct.includes('ogg')  ? 'audio/ogg'
      : ct.includes('mpeg') || ct.includes('mp3') ? 'audio/mpeg'
      : FORMAT_MIME[format];

    return { buffer: buf, mimeType, provider: 'chatterbox', voiceId: voiceKey ?? '', model: modelType };
  } finally {
    chatterboxSem.release();
  }
}
```

**Important:** The `voiceKey` and `modelType` declarations move inside the `try` block. This is intentional — they were previously computed before HTTP but are only needed in the HTTP section, so co-locating them inside `try` keeps scope clean and makes the semaphore boundary clear.

- [ ] **Step 3: Verify TypeScript compiles**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no output (clean compile).

- [ ] **Step 4: Commit**

```bash
git add src/audio/tts.ts
git commit -m "feat(tts): serialize chatterbox requests with AsyncSemaphore

Only one Chatterbox HTTP request runs at a time. Concurrent callers
queue and are served FIFO. Other providers (VoidAI, ElevenLabs,
Kokoro, Hermes) are unaffected.

Fixes: tts_synthesize jobs hammering Chatterbox concurrently,
causing 120s timeouts and HTTP 422 retries."
```

---

### Task 3: Manual log verification

No automated test suite exists. Verify the semaphore is working via log output.

- [ ] **Step 1: Confirm what the log looks like at idle**

With one Chatterbox TTS request and no contention, the `"semaphore busy, queued"` log line should NOT appear. Normal synthesis logs should still appear.

Check logs for absence of `"semaphore busy"` on a single request.

- [ ] **Step 2: Confirm queue depth log fires with contention**

Trigger two concurrent Chatterbox TTS requests (e.g., two simultaneous Discord messages to a Chatterbox-voiced agent). The second request should log:

```
tts (chatterbox): semaphore busy, queued {"depth":1}
```

The first request gets the slot immediately (no log). The second waits and logs depth=1. If a third arrives while both are pending, it logs depth=2.

- [ ] **Step 3: Verify other providers are unaffected**

Send a TTS request to a VoidAI or ElevenLabs agent while a Chatterbox request is in progress. The non-Chatterbox request should complete without waiting (no semaphore log).

---

## Completion Criteria

- [ ] `npx tsc --noEmit` passes cleanly
- [ ] `AsyncSemaphore` class is in `tts.ts` with `queueDepth`, `activeCount` getters
- [ ] `chatterboxSem` is module-level, `limit=1`
- [ ] `synthesizeChatterbox()` acquires before first HTTP call, releases in `finally`
- [ ] Log guard uses `activeCount > 0` (catches first waiter — ASAGI review fix)
- [ ] Other providers (VoidAI, ElevenLabs, Kokoro, Hermes) compile and run unchanged
- [ ] Two commits: class addition, then wiring

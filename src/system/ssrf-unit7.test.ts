/**
 * SSRF unit 7 — the image-archive source fetch.
 *
 * `archiveGeneratedImage()` fetched `input.sourceUrl` with a bare `fetch()`:
 *   - no SSRF validation
 *   - NO AbortSignal at all (a hung host left a pending request forever, and
 *     because archiving is fire-and-forget nothing upstream ever observed it)
 *   - MAX_BYTES checked AFTER `arrayBuffer()`, so the ceiling bounded nothing —
 *     an oversized body was fully resident in memory before being rejected.
 *
 * REACHABILITY (corrected by Wing at the gate): sourceUrl arrives from a provider
 * response, but abacus-media.ts:118-121 regex-scrapes a URL out of the model's
 * TEXT when Abacus returns no structured image — and abacus_image's prompt is
 * caller-supplied. That is ONE MODEL-ECHO HOP, so treat this as NEAR-FIRST-ORDER
 * rather than the "materially harder to reach" this comment originally claimed.
 *
 * SAFETY: SUPABASE_URL points at a closed port, so even on the vulnerable tree
 * the upload leg fails at connect and neither Supabase storage nor the SQLite
 * index is ever written. (The ACL work shipped a suite that wrote 6 rows to the
 * live DB; that is the trap being avoided here.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';

// Must be set BEFORE importing image-archive: the timeout is read at module
// load via parseBoundedEnvInt, so a later mutation cannot take effect.
process.env.IMAGE_ARCHIVE_URL_TIMEOUT = '1500';
process.env.SUPABASE_URL = 'http://127.0.0.1:1';       // closed port → upload never lands
process.env.SUPABASE_SERVICE_KEY = 'unit7-not-a-real-key';
process.env.IMAGE_ARCHIVE_ENABLED = 'true';

// Lazy import (not top-level await — tsconfig forbids it here). The env above is
// already set by the time the first test runs, so the module-load-time reads of
// IMAGE_ARCHIVE_URL_TIMEOUT / SUPABASE_* see the test values.
let _mod: typeof import('../image/image-archive.js') | null = null;
async function archiveGeneratedImage(input: never): Promise<void> {
  if (!_mod) _mod = await import('../image/image-archive.js');
  return _mod.archiveGeneratedImage(input);
}

/** An address routable to this host but NOT inside any blocked range. */
function findPublicBindAddress(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const o = a.address.split('.').map(Number);
      if (o[0] === 10) continue;
      if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) continue;
      if (o[0] === 192 && o[1] === 168) continue;
      if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) continue;
      if (o[0] === 127 || o[0] === 169) continue;
      return a.address;
    }
  }
  return null;
}

function listen(server: http.Server, host: string): Promise<number> {
  return new Promise((resolve) => server.listen(0, host, () => resolve((server.address() as AddressInfo).port)));
}
function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function baseInput(sourceUrl: string) {
  return {
    source: 'unit7-test', prompt: 'unit7', alt: '', caption: null,
    base64: null, sourceUrl, mime: 'image/png',
    agentId: null, agentName: 'unit7', sessionId: 'unit7-session', runId: null,
  };
}

// ── 1. SSRF wiring: the loopback canary must never be contacted ─────────────
test('unit7: image-archive source fetch does NOT contact a loopback service', async () => {
  let hits = 0;
  const canary = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('INTERNAL-ONLY-UNIT7');
  });
  const port = await listen(canary, '127.0.0.1');

  try {
    // archiveGeneratedImage never throws by contract — the canary hit count is
    // the only observable, which is exactly what makes it a wiring proof.
    await archiveGeneratedImage(baseInput(`http://127.0.0.1:${port}/x.png`) as never);
    assert.equal(hits, 0, 'loopback canary WAS contacted — SSRF guard not wired into image-archive');
  } finally {
    await close(canary);
  }
});

// ── 2. Streaming cap: an oversized body must be cut off mid-transfer ────────
// On the vulnerable tree arrayBuffer() drains the whole response before the
// size check runs, so the server successfully writes every chunk. With
// readCapped the response is cancelled once the ceiling is crossed, so the
// server's writes start failing well before the body is finished.
test('unit7: oversized response is cancelled mid-stream, not fully buffered', { timeout: 60_000 }, async () => {
  const pub = findPublicBindAddress();
  if (!pub) { console.log('  (skipped — no public bind address on this host)'); return; }

  const CHUNK = Buffer.alloc(1024 * 1024, 0x41);   // 1 MB
  const TOTAL_CHUNKS = 60;                         // 60 MB >> MAX_BYTES (25 MB)
  let written = 0;

  const big = http.createServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    for (let i = 0; i < TOTAL_CHUNKS; i++) {
      if (res.destroyed || res.writableEnded) break;
      const ok = res.write(CHUNK);
      written += 1;
      if (!ok) await new Promise<void>((r) => res.once('drain', () => r()));
    }
    if (!res.destroyed) res.end();
  });
  const port = await listen(big, pub);

  try {
    await archiveGeneratedImage(baseInput(`http://${pub}:${port}/big.png`) as never);
    // Allow the socket teardown to settle before sampling the counter.
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(
      written < TOTAL_CHUNKS,
      `server wrote all ${TOTAL_CHUNKS} chunks — body was fully buffered, streaming cap not wired`,
    );
  } finally {
    await close(big);
  }
});

// ── 3. Timeout: a hanging host must not stall forever ──────────────────────
// The bare fetch() carried no AbortSignal. With IMAGE_ARCHIVE_URL_TIMEOUT=1500
// this returns in ~1.5s; on the vulnerable tree it hangs until the OS gives up,
// so node:test's own timeout fails the case.
test('unit7: hanging host is abandoned at the timeout, not held open', { timeout: 15_000 }, async () => {
  const pub = findPublicBindAddress();
  if (!pub) { console.log('  (skipped — no public bind address on this host)'); return; }

  const hang = http.createServer(() => { /* deliberately never respond */ });
  const port = await listen(hang, pub);

  try {
    const t0 = Date.now();
    await archiveGeneratedImage(baseInput(`http://${pub}:${port}/hang.png`) as never);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 10_000, `took ${elapsed}ms — no timeout is bounding the archive fetch`);
  } finally {
    hang.closeAllConnections?.();
    await close(hang);
  }
});

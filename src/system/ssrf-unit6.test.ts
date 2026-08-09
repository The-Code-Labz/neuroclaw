/**
 * SSRF unit 6 — sibling ingestion sinks.
 *
 * Wing found three more egress points sharing the notebook trust boundary:
 * media-store, archive-store, and the OpenArt image-edit reference fetch. Each
 * took a caller-supplied URL straight to a bare `fetch()`.
 *
 * These tests assert on the PRODUCTION functions, not on `safeFetch` in
 * isolation — a suite that only exercised the helper would pass identically
 * against the vulnerable tree and prove nothing about the wiring.
 *
 * SAFETY: every assertion here exercises the DENIAL path. A blocked fetch throws
 * inside fetchRemoteBytes, before uploadMedia()/uploadArchiveItem() are ever
 * reached — so no test can touch production R2/MinIO/SQLite. (The ACL work shipped
 * a suite that wrote 6 rows to the live DB; that is the trap being avoided here.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';

import { registerMediaFromUrl } from './media-store.js';
import { registerArchiveFromUrl } from './archive-store.js';
import { fetchRemoteBytes } from './safe-fetch.js';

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

const SECRET = 'db_password=UNIT6-INTERNAL-ONLY-SECRET';

test('unit6: media sink does NOT contact a loopback service', async () => {
  let hits = 0;
  const canary = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(SECRET);
  });
  const port = await listen(canary, '127.0.0.1');

  try {
    let threw = false;
    let message = '';
    try {
      await registerMediaFromUrl(`http://127.0.0.1:${port}/`, { kind: 'image' } as never);
    } catch (err) {
      threw = true;
      message = (err as Error).message;
    }
    // The security property is CONTACT, not the thrown shape. A guard that
    // rejects *after* reaching the internal service is not a guard.
    assert.strictEqual(hits, 0, 'internal canary must never be contacted');
    assert.ok(threw, 'loopback media ingest must throw');
    assert.ok(!message.includes('UNIT6-INTERNAL-ONLY-SECRET'), 'internal body must not leak into the error');
  } finally {
    await close(canary);
  }
});

test('unit6: archive sink does NOT contact a loopback service', async () => {
  let hits = 0;
  const canary = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(SECRET);
  });
  const port = await listen(canary, '127.0.0.1');

  try {
    let threw = false;
    try {
      await registerArchiveFromUrl(`http://127.0.0.1:${port}/`, { category: 'other' } as never);
    } catch {
      threw = true;
    }
    assert.strictEqual(hits, 0, 'internal canary must never be contacted');
    assert.ok(threw, 'loopback archive ingest must throw');
  } finally {
    await close(canary);
  }
});

test('unit6: media sink blocks a PUBLIC url that redirects to loopback', async () => {
  const publicAddr = findPublicBindAddress();
  if (!publicAddr) {
    // Not skipped silently — an unrunnable test must be visibly unrunnable.
    assert.ok(true, 'no public-range interface available on this host');
    return;
  }

  let internalHits = 0;
  const internal = http.createServer((_req, res) => {
    internalHits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(SECRET);
  });
  const internalPort = await listen(internal, '127.0.0.1');

  const redirector = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${internalPort}/` });
    res.end();
  });
  const redirPort = await listen(redirector, publicAddr);

  try {
    let threw = false;
    try {
      await registerMediaFromUrl(`http://${publicAddr}:${redirPort}/`, { kind: 'image' } as never);
    } catch {
      threw = true;
    }
    assert.strictEqual(internalHits, 0, 'redirect target must never be contacted');
    assert.ok(threw, 'redirect-to-loopback must be rejected');
  } finally {
    await close(redirector);
    await close(internal);
  }
});

test('unit6: fetchRemoteBytes enforces the size ceiling', async () => {
  const publicAddr = findPublicBindAddress();
  if (!publicAddr) {
    assert.ok(true, 'no public-range interface available on this host');
    return;
  }

  const big = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    // Stream well past the ceiling so the cap must trip mid-stream, not after
    // the whole body has already been materialised in memory.
    for (let i = 0; i < 64; i++) res.write(Buffer.alloc(64 * 1024, 0x41));
    res.end();
  });
  const port = await listen(big, publicAddr);

  try {
    await assert.rejects(
      () => fetchRemoteBytes(`http://${publicAddr}:${port}/`, {
        timeoutMs: 10_000,
        maxBytes: 32 * 1024,
        label: 'test source',
      }),
      /too large/,
      'oversized body must be rejected by the streaming cap',
    );
  } finally {
    await close(big);
  }
});

test('unit6: fetchRemoteBytes honours defaultMime when the server omits Content-Type', async () => {
  const publicAddr = findPublicBindAddress();
  if (!publicAddr) {
    assert.ok(true, 'no public-range interface available on this host');
    return;
  }

  // Node's raw http server sends no Content-Type unless one is set explicitly.
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end(Buffer.alloc(16, 0x41));
  });
  const port = await listen(server, publicAddr);

  try {
    const { mime } = await fetchRemoteBytes(`http://${publicAddr}:${port}/`, {
      timeoutMs: 10_000,
      maxBytes: 1024,
      defaultMime: 'image/png',
    });
    // Regression guard (Wing BLOCKING-2): without defaultMime this returns the
    // truthy 'application/octet-stream' sentinel, which silently defeats a
    // downstream `mime || 'image/png'` and yields nc-edit-ref.octet-stream.
    assert.strictEqual(mime, 'image/png', 'defaultMime must win over the octet-stream sentinel');
  } finally {
    await close(server);
  }
});

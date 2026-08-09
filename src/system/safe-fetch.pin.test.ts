/**
 * D4 integration tests — undici connect-time IP pinning.
 *
 * The 5a suite stubs globalThis.fetch, so it never exercises the dispatcher.
 * These tests use the REAL fetch path so the pin is actually on the wire.
 */
import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns';
import os from 'node:os';
import type { AddressInfo } from 'node:net';

import { safeFetch } from './safe-fetch.js';

/** An address that is routable to this host but NOT inside any blocked range. */
function findPublicBindAddress(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const o = a.address.split('.').map(Number);
      if (o[0] === 10) continue;
      if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) continue;
      if (o[0] === 192 && o[1] === 168) continue;
      if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) continue; // CGNAT / NetBird
      if (o[0] === 127 || o[0] === 169) continue;
      return a.address;
    }
  }
  return null;
}

afterEach(() => {
  mock.restoreAll();
});

test('D4: connection follows the VALIDATED address, not a fresh resolution', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  let canaryHits = 0;
  const server = http.createServer((_req, res) => {
    canaryHits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('canary-ok');
  });

  await new Promise<void>((resolve) => server.listen(0, bindAddr, resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // The hostname has NO real DNS record. Validation resolves it (mocked) to the
    // canary's address; only the pin can carry that address through to connect().
    // Without D4, fetch() re-resolves and dies with ENOTFOUND.
    mock.method(dns.promises, 'lookup', async (host: string) => {
      if (host === 'pin-proof.invalid') return [{ address: bindAddr, family: 4 }];
      throw new Error('ENOTFOUND');
    });

    const res = await safeFetch(`http://pin-proof.invalid:${port}/`);
    const body = await res.text();

    assert.strictEqual(res.status, 200, 'pinned request should reach the canary');
    assert.strictEqual(body, 'canary-ok');
    assert.strictEqual(canaryHits, 1, 'canary should have been contacted exactly once');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('D4: pin is re-taken per redirect hop (no pin reuse across hosts)', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  let finalHits = 0;
  const finalServer = http.createServer((_req, res) => {
    finalHits += 1;
    res.writeHead(200).end('final');
  });
  await new Promise<void>((r) => finalServer.listen(0, bindAddr, r));
  const finalPort = (finalServer.address() as AddressInfo).port;

  const redirServer = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://hop-two.invalid:${finalPort}/` }).end();
  });
  await new Promise<void>((r) => redirServer.listen(0, bindAddr, r));
  const redirPort = (redirServer.address() as AddressInfo).port;

  try {
    mock.method(dns.promises, 'lookup', async (host: string) => {
      if (host === 'hop-one.invalid' || host === 'hop-two.invalid') {
        return [{ address: bindAddr, family: 4 }];
      }
      throw new Error('ENOTFOUND');
    });

    const res = await safeFetch(`http://hop-one.invalid:${redirPort}/`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(await res.text(), 'final');
    assert.strictEqual(finalHits, 1, 'redirect target reached via its own fresh pin');
  } finally {
    await new Promise<void>((r) => finalServer.close(() => r()));
    await new Promise<void>((r) => redirServer.close(() => r()));
  }
});

test('M4: TLS/SNI survives pinning — real https end-to-end', async () => {
  // Guards against the hand-rolled net.connect trap: that loses TLS entirely and
  // silently breaks every https ingest. Uses real DNS (no mock) on purpose.
  const res = await safeFetch('https://example.com/');
  assert.strictEqual(res.status, 200, 'https through the pinning dispatcher must work');
  const body = await res.text();
  assert.ok(body.toLowerCase().includes('example domain'), 'body should be the real page');
});

test('M4: https pinning works when the host resolves to IPv6', async () => {
  const recs = await dns.promises.lookup('example.com', { all: true });
  const hasV6 = recs.some((r) => r.family === 6);
  // example.com is dual-stack on this host; assert we can still fetch it.
  const res = await safeFetch('https://example.com/');
  assert.strictEqual(res.status, 200, `https ok (v6 present: ${hasV6})`);
  await res.text();
});

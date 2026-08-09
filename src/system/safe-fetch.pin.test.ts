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

test('M4: https pinning works when the pinned address is IPv6', async (t) => {
  // Non-vacuous: assert we actually pinned a v6 address, then that https worked.
  const recs = await dns.promises.lookup('example.com', { all: true });
  if (recs.length === 0 || recs[0].family !== 6) {
    return t.skip(`first resolved address is not IPv6 (got ${recs[0]?.address})`);
  }
  const res = await safeFetch('https://example.com/');
  assert.strictEqual(res.status, 200, 'https over a pinned IPv6 address must work');
  await res.text();
});

// --- HIGH-1 / MED-2: the blocklist must FAIL CLOSED -------------------------
// Regression guards for the 5a defect: parse failure returned "not blocked",
// so isIP()-valid-but-unparseable addresses escaped the block ranges.

const failClosedCases: Array<[string, string]> = [
  ['fe80::1%eth0', 'link-local with a zone id (isIP=6, parseIPv6 fails)'],
  ['not-an-ip-at-all', 'unparseable garbage (isIP=0)'],
  ['64:ff9b::7f00:1', 'NAT64-embedded loopback'],
  ['2002:7f00:1::', '6to4-embedded loopback'],
  ['192.88.99.1', '6to4 relay anycast'],
];

for (const [addr, why] of failClosedCases) {
  test(`fail-closed: DNS answer ${addr} is rejected — ${why}`, async () => {
    mock.method(dns.promises, 'lookup', async () => [
      { address: addr, family: addr.includes(':') ? 6 : 4 },
    ]);
    await assert.rejects(
      () => safeFetch('http://attacker.test/'),
      (err: Error) => err.name === 'SafeFetchError',
      `${addr} must be blocked`,
    );
  });
}

test('fail-closed: literal zone-id host in the URL is rejected', async () => {
  await assert.rejects(
    () => safeFetch('http://[fe80::1%25eth0]/'),
    (err: Error) => err.name === 'SafeFetchError',
  );
});

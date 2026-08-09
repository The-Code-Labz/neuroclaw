/**
 * Fast-follows from Nightwing's 5c gate (session f7d79452).
 *
 *  MED-1  pinRegistry grew unbounded, keyed by caller-supplied hostname. Not an
 *         SSRF bypass (every stored address passed validation) but 5c made it
 *         reachable from an ingest path -> memory-exhaustion vector.
 *  MED-2  dns.promises.lookup() takes no AbortSignal, so it sat OUTSIDE the
 *         caller's timeout budget. A black-holing NS stalls getaddrinfo ~40s
 *         per hop, overrunning a 20s ingest budget to minutes.
 */
import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import os from 'node:os';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { safeFetch, SafeFetchError, __pinRegistryStats } from './safe-fetch.js';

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

afterEach(() => {
  mock.restoreAll();
});

test('MED-2: a hanging DNS resolution is bounded, not waited on indefinitely', async () => {
  // Simulates a black-holing nameserver: the lookup never settles.
  mock.method(dns.promises, 'lookup', () => new Promise(() => {}));

  process.env.NOTEBOOK_URL_DNS_TIMEOUT = '400';
  const started = Date.now();
  await assert.rejects(
    () => safeFetch('http://black-hole.invalid/', { signal: AbortSignal.timeout(30_000) }),
    (err: unknown) => err instanceof SafeFetchError,
    'a stalled lookup must surface as the generic error',
  );
  const elapsed = Date.now() - started;

  // Without the budget this hangs until the OS resolver gives up (~40s).
  assert.ok(elapsed < 5_000, `DNS wait must be bounded, took ${elapsed}ms`);
});

test('MED-2: the caller signal aborts a stalled DNS lookup', async () => {
  mock.method(dns.promises, 'lookup', () => new Promise(() => {}));

  // DNS ceiling deliberately far above the caller budget — the signal must win,
  // proving DNS now shares the caller's budget rather than sitting outside it.
  process.env.NOTEBOOK_URL_DNS_TIMEOUT = '60000';
  const started = Date.now();
  await assert.rejects(
    () => safeFetch('http://black-hole.invalid/', { signal: AbortSignal.timeout(300) }),
    (err: unknown) => err instanceof SafeFetchError,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5_000, `caller signal must abort the lookup, took ${elapsed}ms`);
  delete process.env.NOTEBOOK_URL_DNS_TIMEOUT;
});

test('MED-1: pinRegistry stays bounded under many distinct hostnames', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, bindAddr, resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // Every distinct hostname resolves to the same allowed address, so each one
    // inserts its own pin entry — this is the growth vector.
    mock.method(dns.promises, 'lookup', async () => [{ address: bindAddr, family: 4 }]);

    const { max } = __pinRegistryStats();
    const overflow = max + 50;
    for (let i = 0; i < overflow; i += 1) {
      const res = await safeFetch(`http://host-${i}.invalid:${port}/`);
      await res.text();
    }

    const { size } = __pinRegistryStats();
    assert.ok(size <= max, `pinRegistry must stay bounded: ${size} > ${max}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/**
 * SSRF unit 5c — call-site wiring regression suite.
 *
 * 5a/5b built `safeFetch` but left it with ZERO production callers, so the SSRF
 * remained fully exploitable. These tests assert on the actual ingest egress
 * point (`fetchUrlSource`) rather than on `safeFetch` in isolation — a suite
 * that only exercises the helper would pass identically against the vulnerable
 * tree, and therefore proves nothing about the wiring.
 *
 * The canary asserts on CONTACT, not on the return value: a guard that returns
 * an error *after* the internal service was already reached is not a guard.
 */
import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns';
import os from 'node:os';
import type { AddressInfo } from 'node:net';

import { fetchUrlSource } from './doc-notebooks.js';
import { readCapped, safeFetch } from './safe-fetch.js';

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

afterEach(() => {
  mock.restoreAll();
});

test('5c: ingest egress does NOT contact a loopback service', async () => {
  let hits = 0;
  const canary = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('db_password=INTERNAL-ONLY-SECRET');
  });
  const port = await listen(canary, '127.0.0.1');

  try {
    const r = await fetchUrlSource(`http://127.0.0.1:${port}/`);
    // The security property is CONTACT, not the return shape.
    assert.strictEqual(hits, 0, 'internal canary must never be contacted');
    assert.strictEqual(r.ok, false, 'loopback ingest must fail');
    assert.ok(
      !JSON.stringify(r).includes('INTERNAL-ONLY-SECRET'),
      'internal response body must not be returned to the caller',
    );
  } finally {
    await close(canary);
  }
});

test('5c: ingest egress does NOT follow a public 302 into loopback', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  let canaryHits = 0;
  const canary = http.createServer((_req, res) => {
    canaryHits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('INTERNAL-ONLY-SECRET');
  });
  const canaryPort = await listen(canary, '127.0.0.1');

  const redirector = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${canaryPort}/` });
    res.end();
  });
  const redirPort = await listen(redirector, bindAddr);

  try {
    const r = await fetchUrlSource(`http://${bindAddr}:${redirPort}/`);
    assert.strictEqual(canaryHits, 0, 'redirect into loopback must not be followed');
    assert.strictEqual(r.ok, false, 'redirect-to-internal ingest must fail');
  } finally {
    await close(canary);
    await close(redirector);
  }
});

test('5c: readCapped aborts an oversized body instead of buffering it', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  // Declares nothing; streams far more than the cap. arrayBuffer() would
  // materialise all of it before any size check could run.
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    const chunk = Buffer.alloc(64 * 1024, 0x41);
    for (let i = 0; i < 64; i += 1) res.write(chunk); // 4 MB
    res.end();
  });
  const port = await listen(server, bindAddr);

  try {
    const res = await safeFetch(`http://${bindAddr}:${port}/`);
    const capped = await readCapped(res, 256 * 1024); // 256 KB ceiling
    assert.strictEqual(capped, null, 'oversized body must be rejected, not buffered');
  } finally {
    await close(server);
  }
});

test('5c: readCapped returns a body that fits under the cap', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('small-body');
  });
  const port = await listen(server, bindAddr);

  try {
    const res = await safeFetch(`http://${bindAddr}:${port}/`);
    const capped = await readCapped(res, 1024 * 1024);
    assert.ok(capped, 'under-cap body must be returned');
    assert.strictEqual(capped!.toString(), 'small-body');
  } finally {
    await close(server);
  }
});

test('5c: credentials are stripped on a CROSS-origin redirect', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  let receivedAuth: string | undefined = 'NOT-CALLED';
  const target = http.createServer((req, res) => {
    receivedAuth = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const targetPort = await listen(target, bindAddr);

  const redirector = http.createServer((_req, res) => {
    // Different origin (distinct port) — credentials must not follow.
    res.writeHead(302, { location: `http://${bindAddr}:${targetPort}/` });
    res.end();
  });
  const redirPort = await listen(redirector, bindAddr);

  try {
    await safeFetch(`http://${bindAddr}:${redirPort}/`, {
      headers: { authorization: 'Bearer SUPER-SECRET-TOKEN' },
    });
    assert.strictEqual(receivedAuth, undefined, 'Authorization must not survive a cross-origin redirect');
  } finally {
    await close(target);
    await close(redirector);
  }
});

test('5c: credentials SURVIVE a same-origin redirect', async (t) => {
  const bindAddr = findPublicBindAddress();
  if (!bindAddr) return t.skip('no non-blocked bindable address on this host');

  let receivedAuth: string | undefined;
  // Same server, same origin — only the path changes.
  const server = http.createServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/end' });
      res.end();
      return;
    }
    receivedAuth = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  const port = await listen(server, bindAddr);

  try {
    await safeFetch(`http://${bindAddr}:${port}/start`, {
      headers: { authorization: 'Bearer SUPER-SECRET-TOKEN' },
    });
    // Regression guard: over-stripping would silently break authenticated
    // same-origin fetches, which is a functional outage dressed as a fix.
    assert.strictEqual(receivedAuth, 'Bearer SUPER-SECRET-TOKEN', 'same-origin redirect must keep credentials');
  } finally {
    await close(server);
  }
});
